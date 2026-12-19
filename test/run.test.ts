import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { applyRun } from "../src/apply.js";
import { ScriptedProvider } from "../src/providers/offline.js";
import { runSwarm } from "../src/run.js";
import { openRunExact } from "../src/runlog.js";
import { readStats } from "../src/stats.js";
import { FakeSandbox, settings, subtaskOf, swarmResponder, tempDir, writeTree } from "./helpers.js";

test("independent writers run as a swarm, merge, pass checks and apply", async () => {
  const project = tempDir();
  writeTree(project, { "README.md": "hi\n", ".env": "KEY=secret\n" });
  const runs = join(project, ".swarm-it");
  const provider = new ScriptedProvider(swarmResponder());
  const sandbox = new FakeSandbox();
  const report = await runSwarm({ ask: "add docs and code", target: project, settings: settings(runs), confirm: async () => true, provider, reviewProvider: provider, sandbox });

  assert.equal(report.status, "met");
  assert.equal(report.rounds.length, 1);
  assert.equal(report.rounds[0].plan.mode, "swarm");
  assert.equal(report.rounds[0].plan.width, 2);
  assert.deepEqual(sandbox.commands, ["test -f docs/a.md", "test -f src/b.ts"]);
  assert.ok(report.outputs.patch);
  const patch = readFileSync(report.outputs.patch, "utf8");
  assert.match(patch, /docs\/a.md/);
  assert.match(patch, /src\/b.ts/);
  assert.equal(existsSync(join(report.dir, "base", ".env")), false, ".env must not be copied into workspaces");
  assert.ok(report.ledger.some((e) => e.basis === "measured" && /Check c1 passed/.test(e.claim)));
  assert.ok(report.ledger.some((e) => e.basis === "guessed"));
  assert.equal(readStats(runs).length, 1);

  // Workers never see each other's transcripts; reviewers never see transcripts at all.
  for (const call of provider.calls.filter((c) => c.role === "reviewer")) assert.doesNotMatch(call.messages[0].content, /RESULT:/);

  await assert.rejects(applyRun(openRunExact(runs, report.run, "apply")), /where to deliver/);
  assert.throws(() => openRunExact(runs, "latest", "apply"), /full run id/);
  const checked = await applyRun(openRunExact(runs, report.run, "apply"), { workingTree: true, check: true });
  assert.equal(checked.mode, "check");
  assert.equal(existsSync(join(project, "src/b.ts")), false, "check must not change files");
  const applied = await applyRun(openRunExact(runs, report.run, "apply"), { workingTree: true });
  assert.equal(applied.mode, "working-tree");
  assert.deepEqual(applied.files, ["docs/a.md", "src/b.ts"]);
  assert.equal(readFileSync(join(project, "src/b.ts"), "utf8"), "export const b = 2;\n");
});

test("a failed check triggers a fix round", async () => {
  const project = tempDir();
  writeTree(project, { "README.md": "hi\n" });
  let call = 0;
  const base = swarmResponder();
  const provider = new ScriptedProvider((req) => {
    // First round: the code worker reports done without writing.
    if (req.role === "worker" && subtaskOf(req) === "s2" && req.messages.length === 1 && call++ === 0) {
      return JSON.stringify({ tool: "done", summary: "skipped", claims: [] });
    }
    return base(req);
  });
  const report = await runSwarm({ ask: "x", target: project, settings: settings(join(project, ".swarm-it")), confirm: async () => true, provider, reviewProvider: provider, sandbox: new FakeSandbox() });
  assert.equal(report.rounds.length, 2);
  assert.equal(report.rounds[0].met, false);
  assert.equal(report.rounds[1].plan.mode, "single");
  assert.equal(report.status, "met");
});

test("stops when the token budget runs out", async () => {
  const project = tempDir();
  writeTree(project, { "README.md": "hi\n" });
  const provider = new ScriptedProvider(swarmResponder());
  const report = await runSwarm({
    ask: "x",
    target: project,
    settings: settings(join(project, ".swarm-it"), { tokens: 1200 }),
    confirm: async () => true,
    provider,
    reviewProvider: provider,
    sandbox: new FakeSandbox(),
  });
  assert.equal(report.status, "budget_exhausted");
});

test("declining the objective stops before any worker runs", async () => {
  const project = tempDir();
  writeTree(project, { "README.md": "hi\n" });
  const provider = new ScriptedProvider(swarmResponder());
  const report = await runSwarm({ ask: "x", target: project, settings: settings(join(project, ".swarm-it")), confirm: async () => false, provider, reviewProvider: provider, sandbox: new FakeSandbox() });
  assert.equal(report.status, "aborted");
  assert.equal(provider.calls.filter((c) => c.role === "worker").length, 0);
});
