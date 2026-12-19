import assert from "node:assert/strict";
import { symlinkSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { NoSandbox } from "../src/sandbox.js";
import { runTool, type ToolContext } from "../src/tools.js";
import { tempDir, writeTree } from "./helpers.js";

function ctx(root: string, extra: Partial<ToolContext> = {}): ToolContext {
  return { root, canWrite: true, scope: [], sandbox: new NoSandbox(), commandTimeout: 10, ...extra };
}

test("reads with line numbers and lists directories", async () => {
  const root = tempDir();
  writeTree(root, { "src/a.ts": "one\ntwo\nthree" });
  assert.match(await runTool(ctx(root), { tool: "read", path: "src/a.ts", start: 2, end: 3 }), /2\ttwo\n3\tthree/);
  assert.equal(await runTool(ctx(root), { tool: "list", path: "." }), "src/");
});

test("rejects paths outside the workspace", async () => {
  const root = tempDir();
  await assert.rejects(runTool(ctx(root), { tool: "read", path: "../../etc/passwd" }), /outside the workspace/);
  await assert.rejects(runTool(ctx(root), { tool: "write", path: "/tmp/x", content: "x" }), /outside the workspace/);
});

test("rejects symlinks that point outside", async () => {
  const root = tempDir();
  const outside = tempDir();
  writeTree(outside, { "secret.txt": "s3cret" });
  symlinkSync(join(outside, "secret.txt"), join(root, "link.txt"));
  symlinkSync(outside, join(root, "dir"));
  await assert.rejects(runTool(ctx(root), { tool: "read", path: "link.txt" }), /resolves outside/);
  await assert.rejects(runTool(ctx(root), { tool: "write", path: "dir/new.txt", content: "x" }), /resolves outside/);
});

test("blocks .git and enforces scope and read-only mode", async () => {
  const root = tempDir();
  writeTree(root, { ".git": "gitdir: x", "docs/a.md": "a" });
  await assert.rejects(runTool(ctx(root), { tool: "read", path: ".git" }), /off limits/);
  await assert.rejects(runTool(ctx(root, { scope: ["src"] }), { tool: "write", path: "docs/b.md", content: "b" }), /outside this subtask's scope/);
  await assert.rejects(runTool(ctx(root, { canWrite: false }), { tool: "write", path: "x", content: "b" }), /read-only/);
  assert.match(await runTool(ctx(root, { scope: ["src"] }), { tool: "write", path: "src/new.ts", content: "ok" }), /Wrote/);
});

test("edit needs one exact match", async () => {
  const root = tempDir();
  writeTree(root, { "a.txt": "x = 1\nx = 1\ny = $1" });
  await assert.rejects(runTool(ctx(root), { tool: "edit", path: "a.txt", old: "x = 1", new: "x = 2" }), /appears 2 times/);
  await runTool(ctx(root), { tool: "edit", path: "a.txt", old: "y = $1", new: "y = $&2" });
  assert.equal(readFileSync(join(root, "a.txt"), "utf8"), "x = 1\nx = 1\ny = $&2");
});

test("search finds matches and run is refused without a sandbox", async () => {
  const root = tempDir();
  writeTree(root, { "src/a.ts": "const answer = 42;", "src/b.ts": "nothing" });
  assert.match(await runTool(ctx(root), { tool: "search", pattern: "answer\\s=", path: "." }), /src\/a.ts:1:/);
  await assert.rejects(runTool(ctx(root), { tool: "run", command: "ls" }), /no sandbox/);
});
