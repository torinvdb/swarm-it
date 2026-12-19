import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { applyRun } from "../src/apply.js";
import { buildHandoff } from "../src/handoff.js";
import { McpServer, SUPPORTED_VERSIONS, TOOLS } from "../src/mcp.js";
import { ScriptedProvider } from "../src/providers/offline.js";
import { runSwarm } from "../src/run.js";
import { openRun, openRunExact } from "../src/runlog.js";
import { FakeSandbox, settings, swarmResponder, tempDir, writeTree } from "./helpers.js";

const CLI = fileURLToPath(new URL("../src/cli.js", import.meta.url));

function gitRepo(files: Record<string, string>): string {
  const dir = tempDir();
  writeTree(dir, files);
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: dir });
  git("init", "--quiet", "-b", "main");
  // Repo-local identity: CI runners have no global git config, and apply --branch commits with the repo's config.
  git("config", "user.name", "t");
  git("config", "user.email", "t@example.com");
  git("config", "commit.gpgsign", "false");
  git("add", "-A");
  git("commit", "--quiet", "-m", "init");
  return dir;
}

function git(dir: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: dir, encoding: "utf8" }).trim();
}

const HARNESS_SUBTASKS = {
  subtasks: [
    { id: "s1", title: "docs", instructions: "write docs/a.md", mode: "write", scope: ["docs"] },
    { id: "s2", title: "code", instructions: "write src/b.ts", mode: "write", scope: ["src"] },
  ],
};

test("harness subtasks skip the planner, and the result merges back on a branch from the start commit", async () => {
  const repo = gitRepo({ "README.md": "hi\n", ".gitignore": ".swarm-it/\n" });
  const start = git(repo, "rev-parse", "HEAD");
  const runs = join(repo, ".swarm-it");
  const subtasksFile = join(tempDir(), "subtasks.json");
  writeFileSync(subtasksFile, JSON.stringify(HARNESS_SUBTASKS));
  const provider = new ScriptedProvider(swarmResponder());
  const report = await runSwarm({ ask: "add docs and code", target: repo, subtasksFile, settings: settings(runs), confirm: async () => true, provider, reviewProvider: provider, sandbox: new FakeSandbox() });

  assert.equal(report.status, "met");
  assert.equal(provider.calls.filter((c) => c.role === "planner").length, 0, "planner must not run when subtasks are given");
  assert.equal(report.plan?.mode, "swarm");
  assert.equal(report.targetCommit, start);
  assert.equal(report.targetDirty, false);
  assert.equal(report.verification?.level, "verified");

  // The harness moves on before merging back.
  writeTree(repo, { "other.txt": "later\n" });
  git(repo, "add", "other.txt");
  git(repo, "commit", "--quiet", "-m", "later");

  const handoff = buildHandoff(openRun(runs, "latest"));
  assert.equal(handoff.format, "swarm-it.handoff/2");
  assert.equal(handoff.deliverable, true);
  assert.deepEqual(handoff.changedFiles, ["docs/a.md", "src/b.ts"]);
  assert.deepEqual(handoff.openFaults, []);
  assert.ok(handoff.merge[0].includes("--branch"));

  const exact = () => openRunExact(runs, report.run, "apply");
  const res = await applyRun(exact(), { branch: "swarm-it/test" });
  assert.equal(res.mode, "branch");
  assert.equal(res.base, start);
  assert.equal(git(repo, "rev-parse", "swarm-it/test^"), start);
  assert.equal(git(repo, "show", "swarm-it/test:src/b.ts"), "export const b = 2;");
  assert.equal(git(repo, "branch", "--show-current"), "main", "checkout is not switched");
  assert.equal(git(repo, "status", "--porcelain", "--", "src", "docs"), "", "working tree is not touched");
  assert.equal(git(repo, "worktree", "list").split("\n").length, 1, "temporary worktree is removed");
  // Delivering the same thing again changes nothing; other content under that name is refused.
  const again = await applyRun(exact(), { branch: "swarm-it/test" });
  assert.equal(again.already, true);
  assert.equal(again.commit, res.commit);
  git(repo, "branch", "swarm-it/taken", "main");
  await assert.rejects(applyRun(exact(), { branch: "swarm-it/taken" }), /already exists/);

  const dry = await applyRun(exact(), { branch: "swarm-it/dry", check: true });
  assert.equal(dry.mode, "check");
  assert.throws(() => git(repo, "rev-parse", "--verify", "--quiet", "refs/heads/swarm-it/dry"));

  // Onto the moved checkout: refused until the approved checks run again on it.
  await assert.rejects(applyRun(exact(), { branch: "swarm-it/now", base: "main" }), /not the commit the run started from/);
  const re = await applyRun(exact(), { branch: "swarm-it/now", base: "main", reverify: true, sandbox: new FakeSandbox() });
  assert.equal(re.reverified, true);
  assert.equal(git(repo, "show", "swarm-it/now:other.txt"), "later");
});

test("mcp server answers discover, legacy initialize and lists tools in a fixed order", async () => {
  const dir = tempDir();
  const server = new McpServer(settings(join(dir, ".swarm-it")), dir);
  const meta = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} };

  const discover = (await server.handle({ jsonrpc: "2.0", id: 1, method: "server/discover", params: { _meta: meta } })) as any;
  assert.equal(discover.result.resultType, "complete");
  assert.deepEqual(discover.result.supportedVersions, SUPPORTED_VERSIONS);
  assert.equal(discover.result._meta["io.modelcontextprotocol/serverInfo"].name, "swarm-it");
  assert.ok(discover.result.ttlMs > 0);

  const list = (await server.handle({ jsonrpc: "2.0", id: 2, method: "tools/list", params: { _meta: meta } })) as any;
  assert.deepEqual(list.result.tools.map((t: { name: string }) => t.name), TOOLS.map((t) => t.name));
  assert.equal(list.result.cacheScope, "public");
  assert.ok(list.result.tools.every((t: Record<string, unknown>) => !("call" in t)));

  const bad = (await server.handle({ jsonrpc: "2.0", id: 3, method: "tools/list", params: { _meta: { "io.modelcontextprotocol/protocolVersion": "1999-01-01" } } })) as any;
  assert.equal(bad.error.code, -32022);

  const legacy = new McpServer(settings(join(dir, ".swarm-it")), dir);
  const init = (await legacy.handle({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } })) as any;
  assert.equal(init.result.protocolVersion, "2025-06-18");
  assert.equal(await legacy.handle({ jsonrpc: "2.0", method: "notifications/initialized" }), undefined);
  const legacyList = (await legacy.handle({ jsonrpc: "2.0", id: 2, method: "tools/list" })) as any;
  assert.equal(legacyList.result.resultType, undefined);

  const missing = (await server.handle({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { _meta: meta, name: "swarm_result", arguments: {} } })) as any;
  assert.equal(missing.result.isError, true);
  assert.match(missing.result.content[0].text, /fix:/);

  // Preflight starts nothing and returns a grant; start refuses without one.
  const pf = (await server.handle({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { _meta: meta, name: "swarm_preflight", arguments: { options: { provider: "offline" } } } })) as any;
  assert.equal(pf.result.isError, false);
  assert.match(pf.result.structuredContent.grant, /^[0-9a-f]{16}$/);
  assert.ok(pf.result.structuredContent.routes.some((r: { kind: string }) => r.kind === "model"));
  const start = TOOLS.find((t) => t.name === "swarm_start");
  assert.deepEqual((start?.inputSchema as { required: string[] }).required, ["grant"]);
  const apply = TOOLS.find((t) => t.name === "swarm_apply");
  assert.deepEqual((apply?.inputSchema as { required: string[] }).required, ["run"]);
});

test("cli start, wait, handoff and the mcp server over stdio work end to end offline", async () => {
  const dir = gitRepo({ "README.md": "hi\n", "src/x.ts": "export {};\n" });
  const env = { ...process.env, SWARM_IT_PROVIDER: "offline", SWARM_IT_SANDBOX: "none" };
  const run = (...args: string[]) => execFileSync(process.execPath, [CLI, ...args], { cwd: dir, env, encoding: "utf8" });
  // Exit status 1 means "finished, not met"; the output is still the answer.
  const out = (...args: string[]) => {
    try {
      return run(...args);
    } catch (err) {
      return String((err as { stdout?: string }).stdout ?? "");
    }
  };

  // No terminal and no --yes: nothing starts.
  assert.throws(() => run("start", "survey the repo"), /approval/);
  const preflight = JSON.parse(run("preflight", "--json"));
  const id = run("start", "survey the repo", "--grant", preflight.grant).trim();
  assert.match(id, /^\d{8}-\d{6}-[0-9a-f]{4}$/);
  const waited = JSON.parse(out("wait", id, "--timeout", "60", "--json"));
  assert.equal(waited.state, "done");
  // Offline answers are reviewed, not verified: no check ran.
  assert.equal(waited.status, "reviewed");
  const handoff = JSON.parse(run("handoff", id, "--json"));
  assert.equal(handoff.status, "reviewed");
  assert.equal(handoff.deliverable, false);
  assert.ok(handoff.answer.length > 0);

  const events = out("run", "survey again", "--yes", "--events").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(events[0].type, "start");
  assert.ok(events.some((e) => e.type === "plan"));
  assert.equal(events[events.length - 1].type, "report");
  assert.ok(events.every((e) => e.run === events[0].run));

  const child = spawn(process.execPath, [CLI, "mcp"], { cwd: dir, env, stdio: ["pipe", "pipe", "ignore"] });
  const replies = new Map<number, any>();
  let buf = "";
  child.stdout.on("data", (d: Buffer) => {
    buf += d.toString();
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const msg = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      replies.set(msg.id, msg);
    }
  });
  const meta = { "io.modelcontextprotocol/protocolVersion": "2026-07-28" };
  let next = 1;
  const call = async (name: string, args: object) => {
    const id = next++;
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { _meta: meta, name, arguments: args } }) + "\n");
    for (let t = 0; t < 600 && !replies.has(id); t++) await new Promise((r) => setTimeout(r, 100));
    const reply = replies.get(id);
    assert.ok(reply, `no reply to ${name}`);
    assert.equal(reply.result.isError, false, reply.result.content?.[0]?.text);
    return reply.result.structuredContent;
  };
  try {
    const pf = await call("swarm_preflight", {});
    const started = await call("swarm_start", { task: "list the files", grant: pf.grant, subtasks: [{ id: "s1", title: "list", instructions: "list files", mode: "read" }] });
    const status = await call("swarm_status", { run: started.run, wait_seconds: 50 });
    assert.equal(status.state, "done");
    const result = await call("swarm_result", { run: started.run });
    assert.equal(result.run, started.run);
    const runs = await call("swarm_runs", {});
    assert.ok(runs.runs.length >= 3);
  } finally {
    child.stdin.end();
    child.kill();
  }
  assert.equal(readFileSync(join(dir, "README.md"), "utf8"), "hi\n");
});
