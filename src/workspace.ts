import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { SwarmError } from "./errors.js";
import { runProcess } from "./proc.js";

/** Never copied into agent workspaces: version control, dependencies, and files that usually hold secrets. */
export const DEFAULT_EXCLUDES = [
  ".git",
  ".hg",
  ".svn",
  "node_modules",
  ".venv",
  "venv",
  "__pycache__",
  ".swarm-it",
  ".env",
  ".env.*",
  "*.pem",
  "*.key",
  "id_rsa*",
  "id_ed25519*",
  ".npmrc",
  ".pypirc",
  ".netrc",
  ".aws",
  ".ssh",
  ".docker",
];

const GIT = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "commit.gpgsign=false", "-c", "user.name=swarm-it", "-c", "user.email=swarm-it@localhost"];

export type TargetKind = "dir" | "file" | "url" | "git" | "none";

export interface Target {
  kind: TargetKind;
  ref: string;
}

export function parseTarget(ref: string | undefined, cwd = process.cwd()): Target {
  if (!ref) return { kind: "dir", ref: cwd };
  if (/^(https?:\/\/(github\.com|gitlab\.com|codeberg\.org)\/[^/]+\/[^/]+?)(\.git)?\/?$/.test(ref) || ref.startsWith("git@") || ref.endsWith(".git")) {
    return { kind: "git", ref };
  }
  if (/^https?:\/\//.test(ref)) return { kind: "url", ref };
  if (ref === "none") return { kind: "none", ref };
  const abs = resolve(cwd, ref);
  if (!existsSync(abs)) {
    throw new SwarmError("usage", `Target ${ref} does not exist.`, "Pass a folder, a file, a URL, a git URL, or `none`.");
  }
  return { kind: statSync(abs).isDirectory() ? "dir" : "file", ref: abs };
}

export async function git(cwd: string, args: string[], input?: string): Promise<string> {
  const res = await runProcess("git", [...GIT, ...args], { cwd, input, timeoutMs: 120_000 });
  if (res.code !== 0) {
    throw new SwarmError("workspace", `git ${args[0]} failed: ${res.stderr.trim().slice(0, 400)}`, "Run `swarm-it doctor` to check git.");
  }
  return res.stdout;
}

function excluded(name: string, patterns: string[]): boolean {
  return patterns.some((p) => {
    if (!p.includes("*")) return name === p;
    const re = new RegExp("^" + p.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*") + "$");
    return re.test(name);
  });
}

/** Build the base snapshot: a fresh git repo with one commit, no history and no hooks from the source. */
export async function prepareBase(target: Target, baseDir: string, excludes: string[] = DEFAULT_EXCLUDES): Promise<void> {
  mkdirSync(baseDir, { recursive: true });
  switch (target.kind) {
    case "dir":
      copyTree(target.ref, baseDir, excludes);
      break;
    case "file":
      cpSync(target.ref, join(baseDir, basename(target.ref)));
      break;
    case "url":
      await fetchUrlInto(target.ref, baseDir);
      break;
    case "git": {
      const res = await runProcess("git", [...GIT, "clone", "--depth", "1", "--no-tags", target.ref, baseDir], { timeoutMs: 300_000 });
      if (res.code !== 0) {
        throw new SwarmError("workspace", `Could not clone ${target.ref}: ${res.stderr.trim().slice(0, 300)}`, "Check the URL and your git access.");
      }
      rmSync(join(baseDir, ".git"), { recursive: true, force: true });
      break;
    }
    case "none":
      writeFileSync(join(baseDir, ".keep"), "");
      break;
  }
  await git(baseDir, ["init", "-q", "-b", "base"]);
  await git(baseDir, ["add", "-A"]);
  await git(baseDir, ["commit", "-q", "--allow-empty", "-m", "base"]);
}

/**
 * Copy a folder, skipping excluded names and all symlinks (so no agent can reach outside its copy).
 * Written by hand because cpSync refuses to copy a folder into its own subfolder (.swarm-it/runs).
 */
function copyTree(src: string, dst: string, excludes: string[]): void {
  mkdirSync(dst, { recursive: true });
  for (const entry of readdirSync(src, { withFileTypes: true })) {
    if (excluded(entry.name, excludes) || entry.isSymbolicLink()) continue;
    const from = join(src, entry.name);
    const to = join(dst, entry.name);
    if (entry.isDirectory()) copyTree(from, to, excludes);
    else if (entry.isFile()) copyFileSync(from, to);
  }
}

async function fetchUrlInto(url: string, dir: string): Promise<void> {
  let res: Response;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(30_000), redirect: "follow" });
  } catch (err) {
    throw new SwarmError("workspace", `Could not fetch ${url}: ${err instanceof Error ? err.message : String(err)}`, "Check the URL and your network.");
  }
  if (!res.ok) throw new SwarmError("workspace", `${url} returned HTTP ${res.status}.`, "Check the URL.");
  const body = await res.text();
  const limited = body.slice(0, 2_000_000);
  const name = (new URL(url).pathname.split("/").filter(Boolean).pop() ?? "index").replace(/[^\w.-]/g, "_") || "index";
  mkdirSync(join(dir, "source"), { recursive: true });
  writeFileSync(join(dir, "source", name.includes(".") ? name : `${name}.txt`), limited);
  writeFileSync(join(dir, "source", "URL"), `${url}\n`);
}

export async function headCommit(dir: string): Promise<string> {
  return (await git(dir, ["rev-parse", "HEAD"])).trim();
}

// `git worktree add` takes locks in the shared repo, so parallel workers create copies one at a time.
let worktreeLock: Promise<unknown> = Promise.resolve();

/** A new working copy of `commit`, linked to the base repo so diffs and merges are cheap. */
export function addWorkspace(baseDir: string, path: string, commit: string): Promise<void> {
  const next = worktreeLock.then(() => git(baseDir, ["worktree", "add", "-q", "--detach", path, commit]));
  worktreeLock = next.catch(() => undefined);
  return next.then(() => undefined);
}

/** Stage everything and return the binary diff against HEAD plus the changed paths. */
export async function collectPatch(dir: string): Promise<{ patch: string; files: string[] }> {
  await git(dir, ["add", "-A"]);
  const patch = await git(dir, ["diff", "--cached", "--binary", "HEAD"]);
  const files = (await git(dir, ["diff", "--cached", "--name-only", "HEAD"])).split("\n").filter(Boolean);
  return { patch, files };
}

/** Apply a worker patch to the integration copy. Returns false on conflict and leaves the copy unchanged. */
export async function applyPatch(dir: string, patch: string): Promise<{ ok: boolean; detail: string }> {
  if (!patch.trim()) return { ok: true, detail: "empty" };
  const res = await runProcess("git", [...GIT, "apply", "--index", "--3way", "--whitespace=nowarn", "-"], { cwd: dir, input: patch });
  if (res.code === 0) return { ok: true, detail: "applied" };
  await runProcess("git", [...GIT, "reset", "-q", "--hard", "HEAD"], { cwd: dir });
  return { ok: false, detail: res.stderr.trim().slice(0, 600) };
}

export async function commitAll(dir: string, message: string): Promise<string> {
  await git(dir, ["add", "-A"]);
  await git(dir, ["commit", "-q", "--allow-empty", "-m", message]);
  return headCommit(dir);
}

export async function diffBetween(dir: string, from: string, to: string): Promise<string> {
  return git(dir, ["diff", "--binary", from, to]);
}

/** Short file inventory for prompts. */
export function inventory(dir: string, limit = 300): string {
  const out: string[] = [];
  const walk = (current: string) => {
    if (out.length >= limit) return;
    for (const entry of readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (out.length >= limit) return;
      if (entry.name === ".git") continue;
      const full = join(current, entry.name);
      const rel = relative(dir, full);
      if (entry.isDirectory()) {
        out.push(rel + "/");
        walk(full);
      } else {
        out.push(rel);
      }
    }
  };
  walk(dir);
  if (out.length >= limit) out.push(`... (truncated at ${limit} entries)`);
  return out.join("\n") || "(empty)";
}

export function isInside(path: string, root: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel));
}
