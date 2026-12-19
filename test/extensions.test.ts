import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { commandTools, loadExtensions, mcpTools, parseFrontMatter, parseRole, type Extensions } from "../src/extensions.js";
import { loadSubtasks, parseSubtasks } from "../src/planner.js";
import { ScriptedProvider } from "../src/providers/offline.js";
import { runSwarm } from "../src/run.js";
import { onEvent } from "../src/runlog.js";
import { TraceRecorder, traceToOtlp, parseHeaders } from "../src/otel.js";
import { FakeSandbox, settings, subtaskOf, swarmResponder, tempDir, writeTree } from "./helpers.js";

const noExtensions: Extensions = { roles: [], reviewers: [], tools: {}, mcpServers: {} };

test("roles load from user and project folders, project wins", () => {
  const home = tempDir();
  const cwd = tempDir();
  writeTree(home, {
    ".config/swarm-it/roles/tester.md": "---\ndescription: user tester\n---\nUser version.\n",
    ".config/swarm-it/roles/security.md": "---\nkind: reviewer\ntools: [read, search]\n---\nLook for injection and leaked secrets.\n",
  });
  writeTree(cwd, {
    ".swarm-it/roles/tester.md": "---\ndescription: Writes and runs tests\ntools:\n  - read\n  - write\n  - run\nmodel: claude-sonnet-5-5\n---\nWrite tests first. Run them.\n",
  });
  const ext = loadExtensions({}, cwd, home);
  assert.deepEqual(ext.roles.map((r) => r.name), ["tester"]);
  assert.equal(ext.roles[0].description, "Writes and runs tests");
  assert.deepEqual(ext.roles[0].tools, ["read", "write", "run"]);
  assert.equal(ext.roles[0].model, "claude-sonnet-5-5");
  assert.equal(ext.roles[0].instructions, "Write tests first. Run them.");
  assert.deepEqual(ext.reviewers.map((r) => r.name), ["security"]);
});

test("front matter and role validation", () => {
  assert.deepEqual(parseFrontMatter('name: "a"\nlist: [x, y]\nother:\n  - z # note\n'), { name: "a", list: ["x", "y"], other: ["z"] });
  assert.throws(() => parseRole("---\nname: Bad Name\n---\nx", "r.md"), /not allowed/);
  assert.throws(() => parseRole("---\nname: ok\n---\n", "r.md"), /no instructions/);
  assert.throws(() => loadExtensions({ tools: { run: { description: "x", command: "y" } } }, tempDir(), tempDir()), /not allowed/);
  assert.throws(() => loadExtensions({ mcpServers: { gh: { command: "x", tools: [] } } }, tempDir(), tempDir()), /tools/);
});

test("planner roles: known roles stick, unknown roles are refused", () => {
  const roles = [{ name: "tester", description: "tests" }];
  const parsed = parseSubtasks({ subtasks: [{ title: "a", instructions: "a", role: "tester" }, { title: "b", instructions: "b" }] }, roles);
  assert.equal(parsed[0].role, "tester");
  assert.equal(parsed[1].role, undefined);
  assert.throws(() => parseSubtasks({ subtasks: [{ title: "b", instructions: "b", role: "wizard" }] }, roles), /unknown role "wizard"/);
  const file = join(tempDir(), "subtasks.json");
  writeFileSync(file, JSON.stringify([{ title: "a", instructions: "a", role: "wizard" }]));
  assert.throws(() => loadSubtasks(file, roles), /unknown role "wizard"; roles are tester/);
});

test("command tools run their fixed command in the sandbox with quoted arguments", async () => {
  const [tool] = commandTools({ grep_todo: { description: "Find TODOs", command: 'grep -rn "$ARG_WORD" .', args: { word: "word to find" } } });
  assert.match(tool.usage, /"tool":"grep_todo","word":"\.\.\."/);
  const sandbox = new FakeSandbox();
  await tool.call({ tool: "grep_todo", word: "it's; rm -rf /" }, { root: tempDir(), sandbox, timeoutSec: 5 });
  assert.equal(sandbox.commands[0], `export ARG_WORD='it'\\''s; rm -rf /'; grep -rn "$ARG_WORD" .`);
});

test("MCP tools: client falls back to initialize, allowlist applies, calls go through", async () => {
  const dir = tempDir();
  const server = join(dir, "server.mjs");
  // A minimal older MCP server: no server/discover, only initialize.
  writeFileSync(
    server,
    `import { createInterface } from "node:readline";
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  if (m.id === undefined) return;
  if (m.method === "initialize") return send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "t", version: "1" } } });
  if (m.method === "tools/list") return send({ jsonrpc: "2.0", id: m.id, result: { tools: [
    { name: "echo", description: "Echo text", annotations: { readOnlyHint: true }, inputSchema: { type: "object", properties: { text: { type: "string" } } } },
    { name: "post", description: "Posts somewhere", inputSchema: { type: "object", properties: { text: { type: "string" } } } },
    { name: "delete_all", description: "Dangerous", inputSchema: { type: "object" } } ] } });
  if (m.method === "tools/call") return send({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: "echo: " + m.params.arguments.text }] } });
  send({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "Method not found" } });
});`,
  );
  const { tools, clients } = await mcpTools({ t: { command: process.execPath, args: [server], tools: ["echo"] } });
  try {
    assert.deepEqual(tools.map((t) => t.name), ["mcp__t__echo"]);
    assert.match(tools[0].usage, /"args": \{"text": \.\.\.\}/);
    assert.equal(await tools[0].call({ tool: "mcp__t__echo", args: { text: "hi" } }, { root: dir, sandbox: new FakeSandbox(), timeoutSec: 5 }), "echo: hi");
  } finally {
    for (const c of clients) c.close();
  }
  await assert.rejects(mcpTools({ t: { command: process.execPath, args: [server], tools: ["nope"] } }), /no tool named nope/);
  // A tool that may change things is only offered when the person allows that effect by name.
  const hidden = await mcpTools({ t: { command: process.execPath, args: [server], tools: ["echo", "post"] } });
  for (const c of hidden.clients) c.close();
  assert.deepEqual(hidden.tools.map((t) => t.name), ["mcp__t__echo"]);
  const allowed = await mcpTools({ t: { command: process.execPath, args: [server], tools: ["echo", "post"] } }, { allowEffects: ["t/post"] });
  for (const c of allowed.clients) c.close();
  assert.deepEqual(allowed.tools.map((t) => t.name), ["mcp__t__echo", "mcp__t__post"]);
});

test("roles, role allowlists and extension tools reach the worker", async () => {
  const project = tempDir();
  writeTree(project, { "README.md": "hi\n" });
  const ext: Extensions = {
    roles: [{ name: "docs", description: "Writes docs", kind: "worker", instructions: "Plain words only.", tools: ["read", "write", "lint"], source: "test" }],
    reviewers: [{ name: "security", description: "sec", kind: "reviewer", instructions: "Focus: secrets and injection.", tools: [], source: "test" }],
    tools: { lint: { description: "Run the linter", command: "test -f docs/a.md" } },
    mcpServers: {},
  };
  const base = swarmResponder();
  const provider = new ScriptedProvider((req) => {
    if (req.role === "planner") {
      return JSON.stringify({
        subtasks: [
          { id: "s1", title: "docs", instructions: "write docs/a.md", mode: "write", scope: ["docs"], role: "docs" },
          { id: "s2", title: "code", instructions: "write src/b.ts", mode: "write", scope: ["src"] },
        ],
      });
    }
    if (req.role === "worker" && subtaskOf(req) === "s1") {
      const n = req.messages.length;
      if (n === 1) return JSON.stringify({ tool: "run", command: "ls" }); // not allowed for this role
      if (n === 3) return JSON.stringify({ tool: "write", path: "docs/a.md", content: "# A\n" });
      if (n === 5) return JSON.stringify({ tool: "lint" });
      return JSON.stringify({ tool: "done", summary: "docs written", claims: [] });
    }
    return base(req);
  });
  const sandbox = new FakeSandbox();
  const report = await runSwarm({ ask: "x", target: project, settings: settings(join(project, ".swarm-it")), confirm: async () => true, provider, reviewProvider: provider, sandbox, extensions: ext });
  assert.equal(report.status, "met");
  assert.equal(report.rounds[0].workers.find((w) => w.subtask === "s1")?.role, "docs");

  const docsCalls = provider.calls.filter((c) => c.role === "worker" && subtaskOf(c) === "s1");
  assert.match(docsCalls[0].system ?? "", /YOUR ROLE: docs\nPlain words only\./);
  assert.match(docsCalls[0].system ?? "", /"tool":"lint"/);
  assert.doesNotMatch(docsCalls[0].system ?? "", /"tool": "run"/);
  assert.match(docsCalls[1].messages[2].content, /role does not allow the run tool/);
  assert.match(docsCalls[3].messages[6].content, /exit 0/);
  const codeCall = provider.calls.find((c) => c.role === "worker" && subtaskOf(c) === "s2");
  assert.doesNotMatch(codeCall?.system ?? "", /YOUR ROLE/);

  const planner = provider.calls.find((c) => c.role === "planner");
  assert.match(planner?.system ?? "", /- docs: Writes docs/);
  const reviewers = provider.calls.filter((c) => c.role === "reviewer");
  assert.match(reviewers[0].system ?? "", /Focus: secrets and injection\./);
  assert.doesNotMatch(reviewers[1].system ?? "", /secrets and injection/);
});

test("a worker that repeats the same call is warned, then stopped", async () => {
  const project = tempDir();
  writeTree(project, { "README.md": "hi\n" });
  const base = swarmResponder();
  const provider = new ScriptedProvider((req) => {
    if (req.role === "planner") return JSON.stringify({ subtasks: [{ id: "s1", title: "read", instructions: "read README", mode: "read" }] });
    if (req.role === "worker") return JSON.stringify({ tool: "read", path: "README.md" });
    return base(req);
  });
  const report = await runSwarm({
    ask: "x",
    target: project,
    settings: settings(join(project, ".swarm-it"), { rounds: 1, reviewers: 0 }),
    confirm: async () => true,
    provider,
    reviewProvider: provider,
    sandbox: new FakeSandbox(),
    extensions: noExtensions,
  });
  const w = report.rounds[0].workers[0];
  assert.equal(w.status, "failed");
  assert.match(w.error ?? "", /same read call 4 times/);
  const calls = provider.calls.filter((c) => c.role === "worker");
  assert.equal(calls.length, 4);
  assert.ok(calls[3].messages.some((m) => /exact call 3 times/.test(m.content)));
});

test("best of N keeps the candidate that passes the most checks", async () => {
  const project = tempDir();
  writeTree(project, { "README.md": "hi\n" });
  let attempt = 0;
  const provider = new ScriptedProvider((req) => {
    switch (req.role) {
      case "objective":
        return JSON.stringify({ goal: "g", end_state: "e", checks: [{ id: "c1", description: "good file", command: "test -f good.txt" }], assumptions: [], out_of_scope: [] });
      case "planner":
        return JSON.stringify({ subtasks: [{ id: "s1", title: "write", instructions: "write it", mode: "write" }] });
      case "worker": {
        if (req.messages.length > 1) return JSON.stringify({ tool: "done", summary: "ok", claims: [] });
        // First candidate writes the wrong file, second the right one.
        return JSON.stringify({ tool: "write", path: attempt++ === 0 ? "bad.txt" : "good.txt", content: "x\n" });
      }
      default:
        return JSON.stringify({ verdict: "pass", faults: [] });
    }
  });
  const report = await runSwarm({
    ask: "x",
    target: project,
    settings: settings(join(project, ".swarm-it"), { attempts: 2 }),
    confirm: async () => true,
    provider,
    reviewProvider: provider,
    sandbox: new FakeSandbox(),
    extensions: noExtensions,
  });
  assert.equal(report.status, "met");
  const w = report.rounds[0].workers[0];
  assert.deepEqual(w.files, ["good.txt"]);
  assert.deepEqual(
    w.attempts?.map((a) => [a.id, a.passed, a.picked]),
    [
      ["r1-s1.a1", 0, false],
      ["r1-s1.a2", 1, true],
    ],
  );
  assert.doesNotMatch(readFileSync(report.outputs.patch!, "utf8"), /bad\.txt/);
});

test("traces: spans nest worker model calls and use gen_ai attributes", () => {
  const rec = new TraceRecorder("run1");
  const at = (s: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, s)).toISOString();
  rec.handle({ run: "run1", at: at(0), type: "start", kind: "dir" });
  rec.handle({ run: "run1", at: at(1), type: "worker_start", worker: "r1-s1", subtask: "s1", mode: "write", role: "docs" });
  rec.handle({ run: "run1", at: at(3), type: "model_call", who: "r1-s1", role: "worker", provider: "anthropic", model: "claude-opus-5-5", input_tokens: 10, output_tokens: 5, duration_ms: 1500 });
  rec.handle({ run: "other", at: at(3), type: "model_call", who: "x", model: "m" });
  rec.handle({ run: "run1", at: at(4), type: "worker_done", worker: "r1-s1", status: "done", steps: 2 });
  rec.handle({ run: "run1", at: at(5), type: "model_call", who: "r1.1", role: "reviewer", provider: "anthropic", model: "claude-opus-5-5", input_tokens: 1, output_tokens: 1, duration_ms: 100 });
  rec.handle({ run: "run1", at: at(6), type: "finish", status: "met", tokens: 17 });
  const body = rec.body() as { resourceSpans: { scopeSpans: { spans: { name: string; spanId: string; parentSpanId?: string; startTimeUnixNano: string; attributes: { key: string; value: Record<string, unknown> }[] }[] }[] }[] };
  const spans = body.resourceSpans[0].scopeSpans[0].spans;
  assert.deepEqual(spans.map((s) => s.name), ["chat claude-opus-5-5", "worker r1-s1", "chat claude-opus-5-5", "swarm-it run"]);
  const [chat, worker, review, root] = spans;
  assert.equal(chat.parentSpanId, worker.spanId);
  assert.equal(worker.parentSpanId, root.spanId);
  assert.equal(review.parentSpanId, root.spanId);
  assert.equal(root.parentSpanId, undefined);
  assert.equal(chat.startTimeUnixNano, String(BigInt(Date.parse(at(3)) - 1500) * 1_000_000n));
  assert.deepEqual(chat.attributes.find((a) => a.key === "gen_ai.usage.input_tokens")?.value, { intValue: "10" });
  assert.deepEqual(parseHeaders("a=1, b=x%20y"), { a: "1", b: "x y" });
});

test("traces export to an OTLP endpoint after a run", async () => {
  const bodies: { url?: string; json: unknown }[] = [];
  const server = createServer((req, res) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => {
      bodies.push({ url: req.url, json: JSON.parse(data) });
      res.end("{}");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    const port = (server.address() as { port: number }).port;
    const project = tempDir();
    writeTree(project, { "README.md": "hi\n" });
    const provider = new ScriptedProvider(swarmResponder());
    const seen: string[] = [];
    const off = onEvent((e) => seen.push(String(e.type)));
    await runSwarm({
      ask: "x",
      target: project,
      settings: settings(join(project, ".swarm-it"), { otlp: `http://127.0.0.1:${port}` }),
      confirm: async () => true,
      provider,
      reviewProvider: provider,
      sandbox: new FakeSandbox(),
      extensions: noExtensions,
    });
    off();
    assert.equal(bodies.length, 1);
    assert.equal(bodies[0].url, "/v1/traces");
    const spans = (bodies[0].json as { resourceSpans: { scopeSpans: { spans: { name: string }[] }[] }[] }).resourceSpans[0].scopeSpans[0].spans;
    assert.equal(spans.filter((s) => s.name.startsWith("worker ")).length, 2);
    assert.equal(spans.at(-1)?.name, "swarm-it run");
    assert.ok(seen.includes("finish"));
  } finally {
    server.close();
  }
  // A dead collector never fails the run.
  const flush = traceToOtlp("http://127.0.0.1:9", "nothing");
  assert.equal(await flush(), undefined);
});

test("clone setup: project MCP configs point at the launcher, the skill has front matter", () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const mcp = JSON.parse(readFileSync(join(root, ".mcp.json"), "utf8"));
  assert.deepEqual(mcp, JSON.parse(readFileSync(join(root, ".cursor", "mcp.json"), "utf8")));
  assert.ok(existsSync(join(root, mcp.mcpServers["swarm-it"].args[0])));
  assert.match(readFileSync(join(root, ".claude", "skills", "swarm-it", "SKILL.md"), "utf8"), /^---\nname: swarm-it\ndescription: .+\n---\n/);
});
