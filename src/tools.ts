import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { isInside } from "./workspace.js";
import type { Sandbox } from "./sandbox.js";
import type { AgentTool } from "./extensions.js";

export const MAX_RESULT_CHARS = 12_000;

export interface ToolContext {
  root: string;
  canWrite: boolean;
  /** Paths the agent may change. Empty means anywhere in the workspace. */
  scope: string[];
  sandbox: Sandbox;
  commandTimeout: number;
  onExec?: (command: string, exitCode: number) => void;
  /** Extension tools this agent may call, by name. */
  extra?: Map<string, AgentTool>;
  /** Read subtasks: commands see /work read-only with a scratch folder. */
  readOnly?: boolean;
  signal?: AbortSignal;
}

export type Action = { tool: string } & Record<string, unknown>;

export class ToolError extends Error {}

/** Execute one agent tool call. File tools run on the host against the agent's copy; commands run in the sandbox. */
export async function runTool(ctx: ToolContext, action: Action): Promise<string> {
  switch (action.tool) {
    case "list":
      return listDir(ctx, strArg(action, "path", "."));
    case "read":
      return readFile(ctx, strArg(action, "path"), numArg(action, "start"), numArg(action, "end"));
    case "search":
      return search(ctx, strArg(action, "pattern"), strArg(action, "path", "."));
    case "write":
      return writeTo(ctx, strArg(action, "path"), rawStrArg(action, "content"));
    case "edit":
      return edit(ctx, strArg(action, "path"), rawStrArg(action, "old"), rawStrArg(action, "new"));
    case "run":
      return run(ctx, strArg(action, "command"));
    default: {
      const tool = ctx.extra?.get(action.tool);
      if (!tool) throw new ToolError(`Unknown tool "${action.tool}".`);
      try {
        return await tool.call(action, { root: ctx.root, sandbox: ctx.sandbox, timeoutSec: ctx.commandTimeout, readOnly: ctx.readOnly, signal: ctx.signal });
      } catch (err) {
        throw new ToolError(err instanceof Error ? err.message : String(err));
      }
    }
  }
}

function strArg(action: Action, name: string, fallback?: string): string {
  const value = action[name] ?? fallback;
  if (typeof value !== "string" || value === "") throw new ToolError(`"${name}" must be a non-empty string.`);
  return value;
}

function rawStrArg(action: Action, name: string): string {
  const value = action[name];
  if (typeof value !== "string") throw new ToolError(`"${name}" must be a string.`);
  return value;
}

function numArg(action: Action, name: string): number | undefined {
  const value = action[name];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) throw new ToolError(`"${name}" must be a whole number from 1.`);
  return value;
}

/**
 * Resolve a path inside the workspace. Rejects escapes, the .git entry, and symlinks
 * that point outside (a sandboxed command could have created one).
 */
function safePath(ctx: ToolContext, path: string): string {
  const abs = resolve(ctx.root, path);
  if (!isInside(abs, ctx.root)) throw new ToolError(`Path ${path} is outside the workspace.`);
  const rel = relative(ctx.root, abs);
  if (rel === ".git" || rel.startsWith(".git/")) throw new ToolError("The .git entry is off limits.");
  let probe = abs;
  while (!existsSync(probe) && probe !== ctx.root) probe = dirname(probe);
  const real = realpathSync(probe);
  if (!isInside(real, realpathSync(ctx.root))) throw new ToolError(`Path ${path} resolves outside the workspace.`);
  return abs;
}

function inScope(ctx: ToolContext, abs: string): boolean {
  if (ctx.scope.length === 0) return true;
  const rel = relative(ctx.root, abs);
  return ctx.scope.some((s) => {
    const clean = s.replace(/^\.\//, "").replace(/\/+$/, "");
    return clean === "" || clean === "." || rel === clean || rel.startsWith(clean + "/");
  });
}

function listDir(ctx: ToolContext, path: string): string {
  const abs = safePath(ctx, path);
  if (!existsSync(abs) || !statSync(abs).isDirectory()) throw new ToolError(`${path} is not a directory.`);
  const entries = readdirSync(abs, { withFileTypes: true })
    .filter((e) => e.name !== ".git")
    .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
    .sort();
  return entries.join("\n") || "(empty)";
}

function readFile(ctx: ToolContext, path: string, start?: number, end?: number): string {
  const abs = safePath(ctx, path);
  if (!existsSync(abs) || !statSync(abs).isFile()) throw new ToolError(`${path} is not a file.`);
  const buf = readFileSync(abs);
  if (buf.includes(0)) return `${path} is binary (${buf.length} bytes).`;
  const lines = buf.toString("utf8").split("\n");
  const from = start ?? 1;
  const to = Math.min(end ?? lines.length, lines.length);
  const body = lines
    .slice(from - 1, to)
    .map((line, i) => `${from + i}\t${line}`)
    .join("\n");
  return `${path} lines ${from}-${to} of ${lines.length}\n${body}`;
}

function search(ctx: ToolContext, pattern: string, path: string): string {
  let re: RegExp;
  try {
    re = new RegExp(pattern);
  } catch {
    throw new ToolError(`Invalid regular expression: ${pattern}`);
  }
  const root = safePath(ctx, path);
  const hits: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (hits.length >= 100) return;
      if (entry.name === ".git" || entry.name === "node_modules") continue;
      const full = join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (statSync(full).size > 1_000_000) continue;
      const buf = readFileSync(full);
      if (buf.includes(0)) continue;
      const lines = buf.toString("utf8").split("\n");
      for (let i = 0; i < lines.length && hits.length < 100; i++) {
        const line = lines[i].slice(0, 1000);
        if (re.test(line)) hits.push(`${relative(ctx.root, full)}:${i + 1}: ${line.trim()}`);
      }
    }
  };
  if (statSync(root).isDirectory()) walk(root);
  else throw new ToolError(`${path} is not a directory.`);
  return hits.length ? hits.join("\n") : "No matches.";
}

function guardWrite(ctx: ToolContext, path: string): string {
  if (!ctx.canWrite) throw new ToolError("This subtask is read-only.");
  const abs = safePath(ctx, path);
  if (!inScope(ctx, abs)) throw new ToolError(`${path} is outside this subtask's scope: ${ctx.scope.join(", ")}.`);
  if (existsSync(abs) && lstatSync(abs).isSymbolicLink()) throw new ToolError(`${path} is a symlink; write the real file.`);
  return abs;
}

function writeTo(ctx: ToolContext, path: string, content: string): string {
  const abs = guardWrite(ctx, path);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content);
  return `Wrote ${path} (${content.split("\n").length} lines).`;
}

function edit(ctx: ToolContext, path: string, oldText: string, newText: string): string {
  const abs = guardWrite(ctx, path);
  if (!existsSync(abs)) throw new ToolError(`${path} does not exist.`);
  if (oldText === "") throw new ToolError('"old" must not be empty.');
  const text = readFileSync(abs, "utf8");
  const count = text.split(oldText).length - 1;
  if (count === 0) throw new ToolError(`"old" text not found in ${path}. Read the file and copy the text exactly.`);
  if (count > 1) throw new ToolError(`"old" text appears ${count} times in ${path}. Include more context so it is unique.`);
  writeFileSync(abs, text.replace(oldText, () => newText));
  return `Edited ${path}.`;
}

async function run(ctx: ToolContext, command: string): Promise<string> {
  if (!ctx.sandbox.canExec) throw new ToolError("Commands are disabled: no sandbox is available.");
  const res = await ctx.sandbox.exec(ctx.root, command, ctx.commandTimeout, { readOnly: ctx.readOnly, signal: ctx.signal });
  ctx.onExec?.(command, res.exitCode);
  const status = res.timedOut ? `timed out after ${ctx.commandTimeout}s` : `exit ${res.exitCode}`;
  return `${status}\n${tail(res.output, MAX_RESULT_CHARS - 100)}`;
}

export function tail(text: string, max: number): string {
  return text.length > max ? `[... ${text.length - max} chars cut]\n${text.slice(-max)}` : text;
}

export function clip(text: string, max = MAX_RESULT_CHARS): string {
  return text.length > max ? `${text.slice(0, max)}\n[... ${text.length - max} chars cut]` : text;
}
