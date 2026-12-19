import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SwarmError } from "./errors.js";
import { changedFiles } from "./handoff.js";
import { runProcess } from "./proc.js";
import { readJson, type RunLog } from "./runlog.js";
import type { RunReport } from "./run.js";


export interface ApplyOptions {
  /** Folder to apply to. Default: the run's target folder. */
  to?: string;
  /** Dry run. */
  check?: boolean;
  /** Commit the patch on a new branch instead of changing the working tree. */
  branch?: string;
  /** Commit the branch starts from. Default: the target's HEAD when the run started. */
  base?: string;
}

export interface ApplyResult {
  run: string;
  dir: string;
  mode: "check" | "working-tree" | "branch";
  files: string[];
  branch?: string;
  base?: string;
  commit?: string;
}

/** Apply a run's result.patch. Only file changes and git; nothing from the run is executed. */
export async function applyRun(run: RunLog, opts: ApplyOptions = {}): Promise<ApplyResult> {
  const report = readJson<RunReport>(run.path("report.json"));
  const patchFile = run.path("result.patch");
  if (!report || !existsSync(patchFile)) {
    throw new SwarmError("not_found", `Run ${run.id} has no patch.`, "Only runs that changed files have a patch. See `swarm-it inspect`.");
  }
  const dir = opts.to ?? report.targetPath;
  if (!dir) {
    throw new SwarmError("usage", `Run ${run.id} did not target a local folder.`, "Pass --to <folder> to choose where to apply the patch.");
  }
  const files = changedFiles(readFileSync(patchFile, "utf8"));
  const prefix = await runProcess("git", ["rev-parse", "--show-prefix"], { cwd: dir });
  const inRepo = prefix.code === 0;
  const top = inRepo ? (await runProcess("git", ["rev-parse", "--show-toplevel"], { cwd: dir })).stdout.trim() : dir;
  const args = ["apply", "--whitespace=nowarn"];
  if (inRepo && prefix.stdout.trim()) args.push(`--directory=${prefix.stdout.trim().replace(/\/+$/, "")}`);

  if (opts.branch) {
    if (!inRepo) throw new SwarmError("usage", `${dir} is not in a git repo.`, "Use `swarm-it apply` without --branch, or run `git init` first.");
    return applyToBranch(run, report, top, args, patchFile, files, opts.branch, opts.base ?? report.targetCommit ?? "HEAD", opts.check);
  }

  const dry = await runProcess("git", [...args, "--check", patchFile], { cwd: top });
  if (dry.code !== 0) {
    throw new SwarmError(
      "workspace",
      `Patch does not apply cleanly to ${dir}: ${dry.stderr.trim().slice(0, 400)}`,
      `The folder changed since the run. Use \`swarm-it apply ${run.id} --branch swarm-it/${run.id}\` to commit it on a branch from the run's start commit, then merge.`,
    );
  }
  if (opts.check) return { run: run.id, dir, mode: "check", files };
  const res = await runProcess("git", [...args, patchFile], { cwd: top });
  if (res.code !== 0) throw new SwarmError("workspace", `git apply failed: ${res.stderr.trim()}`, "Apply by hand with `git apply --3way`.");
  return { run: run.id, dir, mode: "working-tree", files };
}

/** Commit the patch on a new branch through a temporary worktree. The caller's checkout is not touched. */
async function applyToBranch(
  run: RunLog,
  report: RunReport,
  top: string,
  applyArgs: string[],
  patchFile: string,
  files: string[],
  branch: string,
  base: string,
  check?: boolean,
): Promise<ApplyResult> {
  const valid = await runProcess("git", ["check-ref-format", "--branch", branch], { cwd: top });
  if (valid.code !== 0) throw new SwarmError("usage", `"${branch}" is not a valid branch name.`, "Use letters, digits, / and -, for example swarm-it/fix-dates.");
  const exists = await runProcess("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], { cwd: top });
  if (exists.code === 0) throw new SwarmError("usage", `Branch ${branch} already exists.`, "Pick another name with --branch.");
  const baseSha = await runProcess("git", ["rev-parse", "--verify", `${base}^{commit}`], { cwd: top });
  if (baseSha.code !== 0) throw new SwarmError("usage", `Base ${base} is not a commit in ${top}.`, "Pass --base <commit or branch>.");

  const tree = mkdtempSync(join(tmpdir(), "swarm-it-apply-"));
  rmSync(tree, { recursive: true, force: true });
  const add = await runProcess("git", ["worktree", "add", "--quiet", "-b", branch, tree, baseSha.stdout.trim()], { cwd: top });
  if (add.code !== 0) throw new SwarmError("workspace", `git worktree add failed: ${add.stderr.trim()}`, "Check that the repo is not locked and the base commit exists.");
  try {
    const applied = await runProcess("git", [...applyArgs, "--index", "--3way", patchFile], { cwd: tree });
    if (applied.code !== 0) {
      throw new SwarmError("workspace", `Patch does not apply to ${base}: ${applied.stderr.trim().slice(0, 400)}`, "Pass --base with the commit the run started from.");
    }
    if (check) return { run: run.id, dir: top, mode: "check", files, branch, base: baseSha.stdout.trim() };
    const goal = (report.objective?.goal ?? report.ask).split("\n")[0].slice(0, 72);
    const commit = await runProcess("git", ["commit", "--quiet", "-m", `swarm-it: ${goal}`, "-m", `Run ${run.id}, status ${report.status}.`], { cwd: tree });
    if (commit.code !== 0) {
      throw new SwarmError("workspace", `git commit failed: ${(commit.stderr || commit.stdout).trim().slice(0, 400)}`, "Fix the git setup (user.name, user.email, signing key), then run apply again.");
    }
    const sha = (await runProcess("git", ["rev-parse", "HEAD"], { cwd: tree })).stdout.trim();
    return { run: run.id, dir: top, mode: "branch", files, branch, base: baseSha.stdout.trim(), commit: sha };
  } catch (err) {
    await runProcess("git", ["worktree", "remove", "--force", tree], { cwd: top });
    await runProcess("git", ["branch", "-D", branch], { cwd: top });
    throw err;
  } finally {
    if (existsSync(tree)) await runProcess("git", ["worktree", "remove", "--force", tree], { cwd: top });
    if (check) await runProcess("git", ["branch", "-D", branch], { cwd: top });
  }
}

export function renderApply(r: ApplyResult): string {
  const list = r.files.map((f) => `  ${f}`).join("\n");
  if (r.mode === "branch") return `Committed ${r.files.length} files on branch ${r.branch} (${r.commit?.slice(0, 12)}, from ${r.base?.slice(0, 12)}).\n${list}\nMerge with: git merge ${r.branch}`;
  if (r.mode === "check") return `Patch applies cleanly${r.branch ? ` on ${r.base?.slice(0, 12)}` : ` to ${r.dir}`}.\n${list}`;
  return `Applied to ${r.dir}\n${list}`;
}
