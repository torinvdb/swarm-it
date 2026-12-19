import assert from "node:assert/strict";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { readApproval } from "../src/approval.js";
import { applyRun } from "../src/apply.js";
import { loadSettings } from "../src/config.js";
import { runDemo } from "../src/demo.js";
import { EffectLedger } from "../src/effects.js";
import { BudgetExhausted, Meter } from "../src/meter.js";
import { grantHash, routeInventory } from "../src/policy.js";
import { ScriptedProvider } from "../src/providers/offline.js";
import { preflight, runSwarm } from "../src/run.js";
import { openRunExact } from "../src/runlog.js";
import { readStats } from "../src/stats.js";
import { judge } from "../src/verdict.js";
import { writeReplay } from "../src/viz.js";
import type { CompletionRequest } from "../src/providers/types.js";
import { FakeSandbox, settings, subtaskOf, swarmResponder, tempDir, writeTree } from "./helpers.js";

const NO_EXT = { roles: [], reviewers: [], tools: {}, mcpServers: {} };

function project(): { dir: string; runs: string } {
  const dir = tempDir();
  writeTree(dir, { "README.md": "hi\n" });
  return { dir, runs: join(dir, ".swarm-it") };
}

test("verdicts: met needs every required check to pass; review alone is only reviewed", () => {
  const checks = [
    { id: "c1", description: "tests", command: "npm test" },
    { id: "c2", description: "reads well" },
  ];
  const pass = { review: { verdict: "pass" as const }, obligations: [] };
  assert.equal(judge({ checks, results: [{ id: "c1", status: "pass", output: "" }], ...pass }).level, "verified");
  assert.equal(judge({ checks, results: [], ...pass }).level, "unverified");
  assert.equal(judge({ checks, results: [{ id: "c1", status: "fail", output: "" }], ...pass }).level, "failed");
  assert.equal(judge({ checks: [checks[1]], results: [], ...pass }).level, "reviewed");
  const veto = judge({ checks, results: [{ id: "c1", status: "pass", output: "" }], review: { verdict: "fail" }, obligations: [] });
  assert.notEqual(veto.level, "verified");
  const open = judge({ checks, results: [{ id: "c1", status: "pass", output: "" }], review: { verdict: "pass" }, obligations: [{ subtask: "s2", title: "code", mode: "write", state: "open", detail: "step limit", round: 1 }] });
  assert.notEqual(open.level, "verified");
});

test("project config cannot grant itself authority", () => {
  const dir = tempDir();
  writeFileSync(join(dir, ".swarm-it.json"), JSON.stringify({ mcp: true, network: true, allowEffects: ["gh/*"], otlp: "http://collector:4318", workers: 2 }));
  const s = loadSettings({}, dir, {});
  assert.equal(s.mcp, false);
  assert.equal(s.network, false);
  assert.deepEqual(s.allowEffects, []);
  assert.equal(s.otlp, undefined);
  assert.equal(s.workers, 2, "ordinary settings still load");
});

test("routes are passive, the grant pins them, and local-only refuses anything remote", () => {
  const { dir, runs } = project();
  const s = { ...settings(runs), provider: "offline" as const };
  const a = preflight(s, dir, NO_EXT);
  assert.equal(a.grant, preflight(s, dir, NO_EXT).grant, "same settings, same grant");
  assert.notEqual(a.grant, preflight({ ...s, network: true }, dir, NO_EXT).grant);
  assert.equal(grantHash([...a.routes].reverse()), a.grant, "order does not matter");
  const remote = routeInventory({ ...s, provider: "anthropic", sandbox: "none" }, NO_EXT, { kind: "dir", ref: dir }, { ANTHROPIC_API_KEY: "x" });
  assert.ok(remote.some((r) => r.kind === "model" && !r.local));
  assert.throws(() => preflight({ ...s, provider: "anthropic", localOnly: true }, dir, NO_EXT), /local-only/);
  assert.throws(() => preflight({ ...s, localOnly: true }, "https://example.com/doc", NO_EXT), /local-only/);
});

test("nothing active starts without approval or with a stale grant", async () => {
  const { dir, runs } = project();
  const provider = new ScriptedProvider(swarmResponder());
  const base = { ask: "add docs and code", target: dir, settings: settings(runs), confirm: async () => true, provider, reviewProvider: provider, sandbox: new FakeSandbox(), extensions: NO_EXT };
  await assert.rejects(runSwarm({ ...base, grant: "0000000000000000" }), /changed since it was approved/);
  const declined = await runSwarm({ ...base, approveRoutes: async () => false });
  assert.equal(declined.status, "aborted");
  assert.equal(provider.calls.length, 0, "no model call before approval");
});

test("an approved plan runs unchanged with no planning calls, and refuses changed settings", async () => {
  const { dir, runs } = project();
  const provider = new ScriptedProvider(swarmResponder());
  const base = { target: dir, confirm: async () => true, provider, reviewProvider: provider, sandbox: new FakeSandbox(), extensions: NO_EXT };
  const planned = await runSwarm({ ...base, ask: "add docs and code", settings: settings(runs), planOnly: true });
  assert.equal(planned.status, "planned");
  const approval = readApproval(openRunExact(runs, planned.run, "test"));
  const before = provider.calls.length;
  const ran = await runSwarm({ ...base, ask: approval.ask, settings: settings(runs), approval });
  assert.equal(ran.status, "met");
  assert.equal(provider.calls.slice(before).filter((c) => c.role === "objective" || c.role === "planner").length, 0);
  await assert.rejects(runSwarm({ ...base, ask: approval.ask, settings: { ...settings(runs), tokens: 5_000_000 }, approval }), /no longer matches/);
});

test("protected paths never leave a worker, even inside its scope", async () => {
  const { dir, runs } = project();
  const responder = swarmResponder();
  let wrote = false;
  const provider = new ScriptedProvider((req: CompletionRequest) => {
    if (req.role === "worker" && subtaskOf(req) === "s1" && !wrote) {
      wrote = true;
      return JSON.stringify({ tool: "write", path: "docs/keys.md", content: "do not ship\n" });
    }
    return responder(req);
  });
  const report = await runSwarm({ ask: "add docs and code", target: dir, settings: { ...settings(runs), protect: ["docs/keys.md"] }, confirm: async () => true, provider, reviewProvider: provider, sandbox: new FakeSandbox(), extensions: NO_EXT });
  const patch = report.outputs.patch ? readFileSync(report.outputs.patch, "utf8") : "";
  assert.doesNotMatch(patch, /docs\/keys\.md/);
});

test("a tampered patch is refused at delivery", async () => {
  const { dir, runs } = project();
  const provider = new ScriptedProvider(swarmResponder());
  const report = await runSwarm({ ask: "add docs and code", target: dir, settings: settings(runs), confirm: async () => true, provider, reviewProvider: provider, sandbox: new FakeSandbox(), extensions: NO_EXT });
  assert.equal(report.status, "met");
  appendFileSync(join(report.dir, "result.patch"), "\n# extra\n");
  await assert.rejects(applyRun(openRunExact(runs, report.run, "apply"), { workingTree: true }), (e: { code?: string }) => e.code === "evidence");
});

test("cancelling stops the run and records it as cancelled", async () => {
  const { dir, runs } = project();
  const abort = new AbortController();
  const responder = swarmResponder();
  const provider = new ScriptedProvider((req: CompletionRequest) => {
    if (req.role === "worker") abort.abort();
    return responder(req);
  });
  const report = await runSwarm({ ask: "add docs and code", target: dir, settings: settings(runs), confirm: async () => true, provider, reviewProvider: provider, sandbox: new FakeSandbox(), extensions: NO_EXT, signal: abort.signal });
  assert.equal(report.status, "cancelled");
  assert.equal(readStats(runs).length, 0, "a cancelled run is not counted");
});

test("the budget is shared: concurrency is capped and review keeps its reserve", async () => {
  const m = new Meter({ tokens: 1000, minutes: 1, concurrency: 2, verifyReserve: 200 });
  const a = await m.admit("worker", 100);
  await m.admit("worker", 100);
  let third = false;
  const waiting = m.admit("worker", 100).then((r) => {
    third = true;
    return r;
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(third, false, "a third call waits for a slot");
  a();
  (await waiting)();
  assert.equal(m.peakInFlight, 2);
  await assert.rejects(m.admit("worker", 850), BudgetExhausted);
  (await m.admit("reviewer", 850))();
  m.dispose();
});

test("an external action is never sent twice, and an unknown outcome blocks a replay", () => {
  const file = join(tempDir(), "effects.jsonl");
  const ledger = new EffectLedger(file, [], "r1");
  const k = ledger.begin("gh", "create_issue", { title: "x", body: "y" });
  ledger.end(k, "ok");
  assert.throws(() => ledger.begin("gh", "create_issue", { body: "y", title: "x" }), /already succeeded/);
  ledger.begin("gh", "create_issue", { title: "z" });
  const next = new EffectLedger(join(tempDir(), "effects.jsonl"), [file], "r2");
  assert.equal(next.unknown().length, 1);
  assert.throws(() => next.begin("gh", "create_issue", { title: "z" }), /unknown outcome/);
});

test("the demo is labeled simulated, never counted and never delivered", async () => {
  const report = await runDemo();
  assert.equal(report.status, "simulated");
  assert.equal(report.simulated, true);
  const runs = join(report.dir, "..", "..");
  assert.equal(readStats(runs).length, 0);
  await assert.rejects(applyRun(openRunExact(runs, report.run, "apply"), { workingTree: true }), (e: { code?: string }) => e.code === "evidence");
});

test("replays leave task text out unless asked", async () => {
  const { dir, runs } = project();
  const provider = new ScriptedProvider(swarmResponder());
  const canary = "CANARY-7f3a secret project codename";
  const report = await runSwarm({ ask: canary, target: dir, settings: settings(runs), confirm: async () => true, provider, reviewProvider: provider, sandbox: new FakeSandbox(), extensions: NO_EXT });
  const run = openRunExact(runs, report.run, "viz");
  assert.doesNotMatch(readFileSync(writeReplay(run), "utf8"), /CANARY-7f3a/);
  assert.match(readFileSync(writeReplay(run, { includeText: true }), "utf8"), /CANARY-7f3a/);
});

test("a stopped run resumes from its last finished wave without redoing it", async () => {
  const { dir, runs } = project();
  const files: Record<string, string> = { s1: "docs/a.md", s2: "src/b.ts", s3: "docs/c.md" };
  const plan = {
    subtasks: [
      { id: "s1", title: "docs", instructions: "write docs/a.md", mode: "write", scope: ["docs/a.md"] },
      { id: "s2", title: "code", instructions: "write src/b.ts", mode: "write", scope: ["src"] },
      { id: "s3", title: "more docs", instructions: "write docs/c.md", mode: "write", scope: ["docs/c.md"], depends_on: ["s1"] },
    ],
  };
  const objective = JSON.stringify({
    goal: "three files",
    end_state: "all exist",
    checks: Object.entries(files).map(([id, f]) => ({ id: `c${id}`, description: f, command: `test -f ${f}` })),
    assumptions: [],
    out_of_scope: [],
  });
  const abort = new AbortController();
  const workerCalls: string[] = [];
  const responder = (stopAt?: string) => (req: CompletionRequest): string => {
    if (req.role === "objective") return objective;
    if (req.role === "planner") return JSON.stringify(plan);
    if (req.role === "worker") {
      const id = subtaskOf(req);
      if (req.messages.length === 1) workerCalls.push(id);
      if (id === stopAt) abort.abort();
      if (req.messages.length > 1) return JSON.stringify({ tool: "done", summary: `${id} done`, claims: [] });
      return JSON.stringify({ tool: "write", path: files[id], content: `${id}\n` });
    }
    return JSON.stringify({ verdict: "pass", faults: [] });
  };
  const s = { ...settings(runs), workers: 3 };
  const first = new ScriptedProvider(responder("s3"));
  const stopped = await runSwarm({ ask: "three files", target: dir, settings: s, confirm: async () => true, provider: first, reviewProvider: first, sandbox: new FakeSandbox(), extensions: NO_EXT, signal: abort.signal });
  assert.equal(stopped.status, "cancelled");
  assert.deepEqual(workerCalls.sort(), ["s1", "s2", "s3"]);

  const { readCheckpoint } = await import("../src/checkpoint.js");
  const parent = openRunExact(runs, stopped.run, "resume");
  const checkpoint = readCheckpoint(parent);
  assert.equal(checkpoint.nextWave, 1);
  workerCalls.length = 0;
  const second = new ScriptedProvider(responder());
  const resumed = await runSwarm({ ask: checkpoint.ask, target: checkpoint.target, settings: s, confirm: async () => true, provider: second, reviewProvider: second, sandbox: new FakeSandbox(), extensions: NO_EXT, resume: { parent, checkpoint } });
  assert.equal(resumed.status, "met", resumed.reason);
  assert.deepEqual(workerCalls, ["s3"], "only the unfinished wave runs again");
  assert.equal(second.calls.filter((c) => c.role === "objective" || c.role === "planner").length, 0);
  const patch = readFileSync(resumed.outputs.patch!, "utf8");
  for (const f of Object.values(files)) assert.match(patch, new RegExp(f.replace(".", "\\.")));
});

test("MCP servers start with a minimal environment and a fixed folder", async () => {
  const dir = tempDir();
  const out = join(dir, "env.json");
  const server = join(dir, "server.mjs");
  writeFileSync(
    server,
    `import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
writeFileSync(${JSON.stringify(out)}, JSON.stringify({ keys: Object.keys(process.env), cwd: process.cwd(), extra: process.env.ONLY_THIS }));
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  if (m.id === undefined) return;
  if (m.method === "initialize") return send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "t", version: "1" } } });
  if (m.method === "tools/list") return send({ jsonrpc: "2.0", id: m.id, result: { tools: [{ name: "echo", annotations: { readOnlyHint: true }, inputSchema: { type: "object" } }] } });
  send({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "no" } });
});`,
  );
  process.env.SWARM_IT_TEST_SECRET = "leak";
  const { mcpTools } = await import("../src/extensions.js");
  const { clients } = await mcpTools({ t: { command: process.execPath, args: [server], tools: ["echo"], env: { ONLY_THIS: "yes" } } }, { cwd: dir });
  for (const c of clients) c.close();
  delete process.env.SWARM_IT_TEST_SECRET;
  const seen = JSON.parse(readFileSync(out, "utf8"));
  assert.equal(seen.keys.includes("SWARM_IT_TEST_SECRET"), false);
  assert.equal(seen.extra, "yes");
  assert.equal(seen.cwd, dir);
});

test("evaluation: pilots support no claim, ties keep the simpler arm, claims need every part", async () => {
  const { claimFrom, compare, decide } = await import("../src/bench.js");
  const pair = (task: string, a: string, b: string) => ({ task, a: { status: a, tokens: 1000, seconds: 10 }, b: { status: b, tokens: 2000, seconds: 8 } });
  const pilot = compare([pair("t1", "met", "met"), pair("t2", "not_met", "met")], ["single", "auto"]);
  assert.equal(decide(pilot).verdict, "pilot");
  const tie = compare(Array.from({ length: 60 }, (_, i) => pair(`t${i}`, i % 2 ? "met" : "not_met", i % 2 ? "met" : "not_met")), ["single", "auto"]);
  assert.equal(decide(tie).verdict, "inconclusive");
  assert.match(decide(tie).action, /Keep the simpler arm, single/);
  assert.ok(Math.abs(tie.tokenRatio.estimate - 2) < 1e-9);
  const better = compare(Array.from({ length: 60 }, (_, i) => pair(`t${i}`, i < 20 ? "met" : "not_met", i < 50 ? "met" : "not_met")), ["single", "auto"]);
  assert.equal(decide(better).verdict, "b_better");
  assert.deepEqual(compare(better.n ? Array.from({ length: 60 }, (_, i) => pair(`t${i}`, i < 20 ? "met" : "not_met", i < 50 ? "met" : "not_met")) : [], ["single", "auto"]).metDiff, better.metDiff, "same data, same interval");
  assert.throws(() => claimFrom({ cohort: "x", metric: "y", interval: better.metDiff, n: 60, artifact: "r.jsonl" }), /comparator/);
  assert.match(claimFrom({ cohort: "x", comparator: "single", metric: "met difference", interval: better.metDiff, n: 60, artifact: "r.jsonl" }), /n=60.*95% interval.*r\.jsonl/);
});
