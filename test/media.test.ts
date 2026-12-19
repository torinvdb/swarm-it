import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { decide, hero, labelled, LABELS, pipeline, sandbox, still } from "../scripts/media.js";
import { RunLog } from "../src/runlog.js";
import { writeReplay } from "../src/viz.js";
import { tempDir } from "./helpers.js";

test("diagrams are deterministic, animated, and free of scripts", () => {
  for (const make of [hero, pipeline, decide, sandbox]) {
    const a = make();
    assert.equal(a, make(), "same output every time");
    assert.match(a, /^<svg xmlns="http:\/\/www.w3.org\/2000\/svg"/);
    assert.match(a, /<animate/);
    assert.doesNotMatch(a, /<script|href="http|NaN|undefined/);
    assert.equal((a.match(/<svg/g) ?? []).length, 1);
  }
});

test("diagrams are labelled for screen readers and have a still version for reduced motion", () => {
  for (const name of Object.keys(LABELS)) {
    const full = labelled(name);
    assert.match(full, new RegExp(`^<svg role="img" aria-labelledby="${name}-title"`));
    assert.match(full, new RegExp(`<title id="${name}-title">[^<]{20,}</title>`));
    const frozen = still(full);
    assert.doesNotMatch(frozen, /<animate/);
    assert.doesNotMatch(frozen, /NaN|undefined/);
    assert.match(frozen, /<\/svg>\s*$/);
    // No speed or endorsement claims in the pictures.
    assert.doesNotMatch(full, /faster|cheaper|\d+x\b|endorsed|official/i);
  }
});

test("viz embeds a slim report without paths and escapes markup", () => {
  const log = new RunLog(tempDir());
  log.writeJson("report.json", {
    ask: "close </script> tag",
    status: "met",
    reason: "ok",
    targetPath: "/private/path",
    tokens: { input: 1, output: 1, total: 2, estimated: false, budget: 10 },
    rounds: [
      {
        round: 1,
        plan: { mode: "single", width: 1, reason: "r", subtasks: [] },
        workers: [{ id: "r1-main", subtask: "main", status: "done", steps: 2, files: ["secret/file.ts"], summary: "s" }],
        conflicts: [],
        checks: [{ id: "c1", status: "pass", output: "" }],
        review: { verdict: "pass", adjudicated: false, faults: [], reviewers: ["r1.1"] },
        met: true,
      },
    ],
  });
  const html = readFileSync(writeReplay(log), "utf8");
  assert.match(html, /window\.SWARM_RUN = /);
  assert.doesNotMatch(html, /<\/script> tag/);
  assert.doesNotMatch(html, /private\/path|secret\/file/);
});

test("package, server.json and plugin versions match", () => {
  const root = new URL("../../", import.meta.url);
  const read = (p: string) => JSON.parse(readFileSync(new URL(p, root), "utf8"));
  const pkg = read("package.json");
  const server = read("server.json");
  const plugin = read("plugin/.claude-plugin/plugin.json");
  assert.equal(server.name, pkg.mcpName);
  assert.equal(server.version, pkg.version);
  assert.equal(server.packages[0].identifier, pkg.name);
  assert.equal(server.packages[0].version, pkg.version);
  assert.equal(plugin.version, pkg.version);
  assert.deepEqual(plugin.mcpServers["swarm-it"].args, ["-y", pkg.name, "mcp"]);
});
