import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runChecks } from "./checks.js";
import { SwarmError } from "./errors.js";
import { changedFiles } from "./handoff.js";
import { readManifest, type Manifest } from "./manifest.js";
import { runProcess } from "./proc.js";
import { deliverable, verificationOf } from "./report.js";
import { readJson, writeAtomic, type RunLog } from "./runlog.js";
import type { RunReport } from "./run.js";
import type { Sandbox } from "./sandbox.js";
import { isRequired } from "./verdict.js";
import { git, parseTarget, prepareBase, snapshotTree } from "./workspace.js";

export interface ApplyOptions {
  /** Folder to deliver to. Default: the run's target folder. */
  to?: string;
  /** Destination: commit on this new branch, starting at the run's start commit. The checkout is not touched. */
  branch?: string;
  /** Destination: change the files in the folder. */
  workingTree?: boolean;
  /** Write the patch to this file for inspection, verified or not. Delivers nothing. */
  export?: string;
  /** Dry run: build and verify the candidate, then throw it away. No ref, no file changes. */
  check?: boolean;
  /** Commit the branch starts from. Default: the target's HEAD when the run started. */
  base?: string;
  /** The target moved since the run: apply to it anyway and run the approved checks again first. */
  reverify?: boolean;
  /** Needed for reverify. */
  sandbox?: Sandbox;
  timeoutSec?: number;
}

export interface ApplyResult {
  run: string;
  dir: string;
  mode: "check" | "working-tree" | "branch" | "export";
  files: string[];
  branch?: string;
  base?: string;
  commit?: string;
  /** Tree of the delivered content. */
  tree?: string;
  reverified?: boolean;
  /** The same delivery was already done; nothing changed. */
  already?: boolean;
  file?: string;
}

/**
 * Deliver a verified run. Only file changes and git; nothing from the run is executed (except the
 * approved checks, in the sandbox, with --reverify). Refuses anything not verified, a patch that does
 * not match its manifest, and a target that changed since the run, and builds and compares the
 * candidate before any ref or file changes.
 */
export async function applyRun(run: RunLog, opts: ApplyOptions = {}): Promise<ApplyResult> {
  const report = readJson<RunReport>(run.path("report.json"));
  if (!report) throw new SwarmError("not_found", `Run ${run.id} has not finished.`, "Wait for it with `swarm-it wait <run>`.");
  const patchFile = run.path("result.patch");

  if (opts.export) {
    if (!existsSync(patchFile)) throw new SwarmError("not_found", `Run ${run.id} has no patch.`, "Only runs that changed files have one. See `swarm-it inspect`.");
    const v = verificationOf(report);
    const header = [
      `swarm-it export of run ${run.id}: status ${report.status}, evidence ${v.level}.`,
      v.level === "verified" ? "Verified by the run's required checks." : "NOT VERIFIED. For inspection only.",
      ...v.reasons.map((r) => `- ${r}`),
      "",
    ].join("\n");
    const out = resolve(opts.export);
    writeFileSync(out, header + readFileSync(patchFile, "utf8"));
    return { run: run.id, dir: out, mode: "export", files: changedFiles(readFileSync(patchFile, "utf8")), file: out };
  }

  if (!opts.branch && !opts.workingTree) {
    throw new SwarmError("usage", "Choose where to deliver.", `Pass --branch <name> to commit on a new branch (checkout untouched), or --working-tree to change the folder. To only look: --export <file>.`);
  }
  if (opts.branch && opts.workingTree) throw new SwarmError("usage", "Pick one destination.", "Pass either --branch or --working-tree.");

  const manifest = readManifest(run);
  if (!manifest) {
    throw new SwarmError("evidence", `Run ${run.id} was made before swarm-it recorded evidence, so it is historical only.`, `Look at it with \`swarm-it apply ${run.id} --export run.patch\`, or run the task again.`);
  }
  if (!deliverable(report) || manifest.status !== "met" || manifest.verification.level !== "verified") {
    const v = verificationOf(report);
    throw new SwarmError(
      "evidence",
      `Run ${run.id} is ${report.status} with evidence ${v.level}, so it is not delivered.${v.reasons.length ? ` ${v.reasons[0]}` : ""}`,
      `Look at the work with \`swarm-it apply ${run.id} --export partial.patch\`, or fix and run again.`,
    );
  }
  if (!manifest.patch) throw new SwarmError("not_found", `Run ${run.id} changed no files.`, "Read its answer with `swarm-it handoff`.");
  const files = changedFiles(readFileSync(patchFile, "utf8"));
  const dir = opts.to ? resolve(opts.to) : report.targetPath;
  if (!dir) throw new SwarmError("usage", `Run ${run.id} did not target a local folder.`, "Pass --to <folder> to choose where to deliver.");
  if (opts.reverify && (!opts.sandbox || !opts.sandbox.canExec)) {
    throw new SwarmError("sandbox", "--reverify runs the approved checks again and needs the Docker sandbox.", "Start Docker, then retry.");
  }

  const prefix = await runProcess("git", ["rev-parse", "--show-prefix"], { cwd: dir });
  const inRepo = prefix.code === 0;
  const top = inRepo ? (await runProcess("git", ["rev-parse", "--show-toplevel"], { cwd: dir })).stdout.trim() : dir;
  const sub = inRepo ? prefix.stdout.trim().replace(/\/+$/, "") : "";
  const ctx: Ctx = { run, report, manifest, patchFile, files, dir, top, sub, opts };

  const result = opts.branch ? (inRepo ? await toBranch(ctx, opts.branch) : notRepo(dir)) : await toWorkingTree(ctx, inRepo);
  if (result.mode !== "check") receipt(run, result);
  return result;
}

interface Ctx {
  run: RunLog;
  report: RunReport;
  manifest: Manifest;
  patchFile: string;
  files: string[];
  dir: string;
  top: string;
  sub: string;
  opts: ApplyOptions;
}

function notRepo(dir: string): never {
  throw new SwarmError("usage", `${dir} is not in a git repo.`, "Use --working-tree, or run `git init` first.");
}

async function g(cwd: string, args: string[]): Promise<{ code: number; out: string; err: string }> {
  const r = await runProcess("git", args, { cwd, timeoutMs: 120_000 });
  return { code: r.code, out: r.stdout.trim(), err: r.stderr.trim() };
}

/** Blob ids of the changed files as the run verified them, from the integration commit. */
async function verifiedBlobs(c: Ctx): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const base = c.run.path("base");
  for (const f of c.files) {
    const r = await g(base, ["rev-parse", "--verify", "--quiet", `${c.manifest.integration.commit}:${f}`]);
    out.set(f, r.code === 0 ? r.out : "");
  }
  return out;
}

/** Compare the candidate's changed files with what the run verified. Lists every difference. */
async function drift(c: Ctx, blobOf: (f: string) => Promise<string>): Promise<string[]> {
  const want = await verifiedBlobs(c);
  const bad: string[] = [];
  for (const [f, blob] of want) if ((await blobOf(f)) !== blob) bad.push(f);
  return bad;
}

async function reverify(c: Ctx, dir: string): Promise<void> {
  const fake = { event: () => {}, path: (...p: string[]) => join(c.run.dir, ...p) } as unknown as RunLog;
  const results = await runChecks(c.manifest.checks.approved, dir, c.opts.sandbox!, c.opts.timeoutSec ?? 300, fake);
  const required = c.manifest.checks.approved.filter(isRequired);
  const failed = required.filter((r) => results.find((x) => x.id === r.id)?.status !== "pass");
  if (failed.length) {
    throw new SwarmError("evidence", `On the new base, required checks did not pass: ${failed.map((f) => f.id).join(", ")}. Nothing was delivered.`, "Run the task again against the current files.");
  }
}

async function toBranch(c: Ctx, branch: string): Promise<ApplyResult> {
  const { top, sub, manifest, opts } = c;
  const valid = await g(top, ["check-ref-format", "--branch", branch]);
  if (valid.code !== 0) throw new SwarmError("usage", `"${branch}" is not a valid branch name.`, "Use letters, digits, / and -, for example swarm-it/fix-dates.");
  const baseRef = opts.base ?? manifest.snapshot.targetCommit;
  if (!baseRef) throw new SwarmError("usage", "The run did not record a start commit.", "Pass --base <commit> and --reverify.");
  const baseSha = await g(top, ["rev-parse", "--verify", `${baseRef}^{commit}`]);
  if (baseSha.code !== 0) throw new SwarmError("usage", `Base ${baseRef} is not a commit in ${top}.`, "Pass --base <commit or branch>.");
  const fresh = baseSha.out === manifest.snapshot.targetCommit && !manifest.snapshot.targetDirty;
  if (!fresh && !opts.reverify) {
    const why = manifest.snapshot.targetDirty ? "the run started from uncommitted changes, so no commit matches what it checked" : `${baseRef} is not the commit the run started from`;
    throw new SwarmError("evidence", `Not delivered: ${why}.`, "Commit or stash first and run again, or pass --reverify to run the approved checks on this base before delivering.");
  }

  const tree = mkdtempSync(join(tmpdir(), "swarm-it-apply-"));
  rmSync(tree, { recursive: true, force: true });
  const add = await g(top, ["worktree", "add", "--quiet", "--detach", tree, baseSha.out]);
  if (add.code !== 0) throw new SwarmError("workspace", `git worktree add failed: ${add.err}`, "Check that the repo is not locked and the base commit exists.");
  try {
    const args = ["apply", "--index", "--whitespace=nowarn", ...(sub ? [`--directory=${sub}`] : []), c.patchFile];
    const applied = await g(tree, args);
    if (applied.code !== 0) throw new SwarmError("evidence", `The patch does not apply to ${baseRef}: ${applied.err.slice(0, 400)}`, "Run the task again against the current files.");
    if (fresh) {
      const bad = await drift(c, async (f) => (await g(tree, ["rev-parse", "--verify", "--quiet", `:${sub ? `${sub}/` : ""}${f}`])).out);
      if (bad.length) throw new SwarmError("evidence", `The candidate differs from what the run verified: ${bad.join(", ")}.`, "Do not deliver. Run the task again.");
    } else await reverify(c, sub ? join(tree, sub) : tree);
    const want = (await g(tree, ["write-tree"])).out;

    const existing = await g(top, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
    if (existing.code === 0) {
      const sameTree = (await g(top, ["rev-parse", `${existing.out}^{tree}`])).out === want;
      const sameParent = (await g(top, ["rev-parse", `${existing.out}^`])).out === baseSha.out;
      if (sameTree && sameParent) return { run: c.run.id, dir: top, mode: opts.check ? "check" : "branch", files: c.files, branch, base: baseSha.out, commit: existing.out, tree: want, already: true, reverified: !fresh };
      throw new SwarmError("usage", `Branch ${branch} already exists with other content.`, "Pick another name with --branch.");
    }
    if (opts.check) return { run: c.run.id, dir: top, mode: "check", files: c.files, branch, base: baseSha.out, tree: want, reverified: !fresh };

    const goal = (c.report.objective?.goal ?? c.report.ask).split("\n")[0].slice(0, 72);
    const commit = await g(tree, ["commit", "--quiet", "-m", `swarm-it: ${goal}`, "-m", `Run ${c.run.id}, verified (${manifest.verification.requiredPassed}/${manifest.verification.requiredTotal} required checks). Manifest ${manifest.digest.slice(0, 16)}.`]);
    if (commit.code !== 0) throw new SwarmError("workspace", `git commit failed: ${(commit.err || commit.out).slice(0, 400)}`, "Fix the git setup (user.name, user.email, signing key), then run apply again.");
    const sha = (await g(tree, ["rev-parse", "HEAD"])).out;
    // Publish last, and only if the branch still does not exist.
    const ref = await g(top, ["update-ref", `refs/heads/${branch}`, sha, ""]);
    if (ref.code !== 0) throw new SwarmError("workspace", `Could not create branch ${branch}: ${ref.err}`, "Another process may have created it; run apply again.");
    return { run: c.run.id, dir: top, mode: "branch", files: c.files, branch, base: baseSha.out, commit: sha, tree: want, reverified: !fresh };
  } finally {
    await g(top, ["worktree", "remove", "--force", tree]);
    if (existsSync(tree)) rmSync(tree, { recursive: true, force: true });
    await g(top, ["worktree", "prune"]);
  }
}

async function toWorkingTree(c: Ctx, inRepo: boolean): Promise<ApplyResult> {
  const { manifest, opts, dir } = c;
  const current = await snapshotTree(parseTarget(dir));
  if (current === manifest.integration.tree) return { run: c.run.id, dir, mode: opts.check ? "check" : "working-tree", files: c.files, tree: current, already: true };
  const fresh = current === manifest.snapshot.tree;
  if (!fresh && !opts.reverify) {
    throw new SwarmError("evidence", `Not delivered: the files in ${dir} changed since the run read them.`, "Run the task again, use --branch to commit from the run's start commit, or pass --reverify to run the approved checks on the current files first.");
  }
  // Build the candidate from the folder as it is now, outside it.
  const cand = mkdtempSync(join(tmpdir(), "swarm-it-cand-"));
  try {
    await prepareBase(parseTarget(dir), cand);
    const applied = await g(cand, ["apply", "--index", "--whitespace=nowarn", c.patchFile]);
    if (applied.code !== 0) throw new SwarmError("evidence", `The patch does not apply to ${dir}: ${applied.err.slice(0, 400)}`, "Run the task again against the current files.");
    if (fresh) {
      const bad = await drift(c, async (f) => (await g(cand, ["rev-parse", "--verify", "--quiet", `:${f}`])).out);
      if (bad.length) throw new SwarmError("evidence", `The candidate differs from what the run verified: ${bad.join(", ")}.`, "Do not deliver. Run the task again.");
    } else await reverify(c, cand);
    const want = (await git(cand, ["write-tree"])).trim();
    if (opts.check) return { run: c.run.id, dir, mode: "check", files: c.files, tree: want, reverified: !fresh };

    const args = ["apply", "--whitespace=nowarn", ...(inRepo && c.sub ? [`--directory=${c.sub}`] : []), c.patchFile];
    const res = await g(inRepo ? c.top : dir, args);
    if (res.code !== 0) throw new SwarmError("workspace", `git apply failed: ${res.err}`, "The folder changed during apply. Check `git status` and run apply again.");
    // Confirm the folder now holds the verified bytes.
    const blobs = await verifiedBlobs(c);
    const bad: string[] = [];
    for (const [f, blob] of blobs) {
      const path = join(dir, f);
      const have = existsSync(path) ? (await g(dir, ["hash-object", "--no-filters", path])).out : "";
      if (have !== blob && fresh) bad.push(f);
    }
    if (bad.length) throw new SwarmError("evidence", `After apply, these files differ from what the run verified: ${bad.join(", ")}.`, "Check the folder by hand; something changed it during apply.");
    return { run: c.run.id, dir, mode: "working-tree", files: c.files, tree: want, reverified: !fresh };
  } finally {
    rmSync(cand, { recursive: true, force: true });
  }
}

function receipt(run: RunLog, r: ApplyResult): void {
  const file = run.path("delivery.json");
  const prior = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as unknown[]) : [];
  writeAtomic(file, JSON.stringify([...prior, { at: new Date().toISOString(), ...r }], null, 2) + "\n");
}

export function renderApply(r: ApplyResult): string {
  const list = r.files.map((f) => `  ${f}`).join("\n");
  if (r.mode === "export") return `Wrote ${r.file} for inspection. Nothing was delivered.\n${list}`;
  const note = r.already ? " (already delivered; nothing changed)" : r.reverified ? " (approved checks passed again on the new base)" : "";
  if (r.mode === "branch") return `Committed ${r.files.length} files on branch ${r.branch} (${r.commit?.slice(0, 12)}, from ${r.base?.slice(0, 12)})${note}.\n${list}\nMerge with: git merge ${r.branch}`;
  if (r.mode === "check") return `Verified candidate builds${r.branch ? ` on ${r.base?.slice(0, 12)}` : ` from ${r.dir}`}; nothing was changed${note}.\n${list}`;
  return `Applied to ${r.dir}${note}\n${list}`;
}
