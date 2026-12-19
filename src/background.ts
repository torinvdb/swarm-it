import { spawn } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { SwarmError } from "./errors.js";
import { runProcess } from "./proc.js";
import { newRunId, readJson, RunLog, writeAtomic } from "./runlog.js";
import type { RunReport } from "./run.js";

export type RunState = "running" | "done" | "cancelled" | "crashed";

export interface RunStatusInfo {
  run: string;
  state: RunState;
  /** Final status once done: met, not_met, budget_exhausted, aborted, planned or failed. */
  status?: RunReport["status"];
  reason?: string;
  /** Type of the last event, for example plan, worker_start, checks, review. */
  stage: string;
  round: number;
  workers: { started: number; done: number };
  tokens: number;
  updated: string;
  pid?: number;
  /** Last lines of the background process stderr, when it crashed. */
  error?: string;
  /** A cancel was asked for. */
  cancelRequested?: boolean;
  /** Containers of this run may still exist; remove them with the command in `error`. */
  cleanupRequired?: boolean;
}

/**
 * Start `swarm-it run` as a detached process and return its run id at once.
 * argv is the option list for `run`, without the command name. --yes and --run-id are added here.
 */
export function startDetached(argv: string[], runsDir: string, cwd = process.cwd()): { run: string; dir: string; pid: number } {
  const id = newRunId();
  const log = new RunLog(runsDir, id);
  const cli = fileURLToPath(new URL("./cli.js", import.meta.url));
  const out = openSync(log.path("stdout.log"), "a");
  const err = openSync(log.path("stderr.log"), "a");
  const child = spawn(process.execPath, [cli, "run", "--yes", "--run-id", id, ...argv], {
    cwd,
    detached: true,
    stdio: ["ignore", out, err],
    env: process.env,
  });
  closeSync(out);
  closeSync(err);
  if (child.pid === undefined) throw new SwarmError("workspace", "Could not start the background run.", "Check that node can spawn processes here, or use `swarm-it run`.");
  writeFileSync(log.path("pid"), String(child.pid));
  log.event("queued", { pid: child.pid });
  child.unref();
  return { run: id, dir: log.dir, pid: child.pid };
}

export function runStatus(run: RunLog): RunStatusInfo {
  const events = readEvents(run);
  const last = events[events.length - 1];
  const info: RunStatusInfo = {
    run: run.id,
    state: "running",
    stage: String(last?.type ?? "queued"),
    round: 0,
    workers: { started: 0, done: 0 },
    tokens: 0,
    updated: String(last?.at ?? ""),
  };
  for (const e of events) {
    if (e.type === "round") info.round = Number(e.round);
    if (e.type === "worker_start") info.workers.started++;
    if (e.type === "worker_done") info.workers.done++;
    if (e.type === "model_call") info.tokens += Number(e.input_tokens ?? 0) + Number(e.output_tokens ?? 0);
  }
  const pid = readPid(run);
  if (pid) info.pid = pid;
  const report = readJson<RunReport>(run.path("report.json"));
  if (report && events.some((e) => e.type === "finish")) {
    info.state = "done";
    info.status = report.status;
    info.reason = report.reason;
    info.tokens = report.tokens.total;
    return info;
  }
  info.cancelRequested = existsSync(run.path("cancel-request.json"));
  const cancelled = events.find((e) => e.type === "cancelled");
  if (cancelled) {
    info.state = "cancelled";
    if (cancelled.cleanup_required) {
      info.cleanupRequired = true;
      info.error = `Containers may remain. Remove them with: docker rm -f $(docker ps -aq --filter label=swarm-it.run=${run.id})`;
    }
    return info;
  }
  if (pid !== undefined && !alive(pid)) {
    info.state = "crashed";
    info.error = tailFile(run.path("stderr.log"), 20);
  }
  return info;
}

/** Poll until the run leaves the running state or the timeout passes. */
export async function waitFor(run: RunLog, timeoutSec: number, intervalMs = 1000): Promise<RunStatusInfo> {
  const deadline = Date.now() + timeoutSec * 1000;
  for (;;) {
    const info = runStatus(run);
    if (info.state !== "running" || Date.now() >= deadline) return info;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

/**
 * Cancel a background run. The request is written first, so the run stops admitting work even if the
 * signal is lost. The signal only goes to the process if it is still the swarm-it run with this id
 * (a reused pid is left alone). The run then records one terminal outcome itself; if it is gone
 * without one, cancel records it. Containers labelled with the run id are removed, and when that cannot
 * be confirmed the result says cleanupRequired.
 */
export async function cancelRun(run: RunLog, opts: { graceMs?: number } = {}): Promise<RunStatusInfo> {
  const before = runStatus(run);
  if (before.state !== "running") return before;
  const requestFile = run.path("cancel-request.json");
  const first = !existsSync(requestFile);
  if (first) writeAtomic(requestFile, JSON.stringify({ at: new Date().toISOString(), by: process.pid }) + "\n");
  const pid = before.pid;
  const ours = pid !== undefined && alive(pid) && (await isRunProcess(pid, run.id));
  if (ours && first) signal(pid, "SIGTERM");

  const deadline = Date.now() + (opts.graceMs ?? 20_000);
  while (ours && alive(pid!) && !finished(run) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 200));
  if (ours && alive(pid!) && !finished(run) && (await isRunProcess(pid!, run.id))) {
    signal(pid!, "SIGKILL");
    await new Promise((r) => setTimeout(r, 300));
  }

  const cleanup = await removeContainers(run.id);
  if (!finished(run) && !readEvents(run).some((e) => e.type === "cancelled")) {
    run.event("cancelled", { containers: cleanup.removed, cleanup_required: cleanup.uncertain });
  }
  const info = runStatus(run);
  if (cleanup.uncertain) {
    info.cleanupRequired = true;
    info.error = `Could not confirm container cleanup. Run: docker rm -f $(docker ps -aq --filter label=swarm-it.run=${run.id})`;
  }
  return info;
}

function finished(run: RunLog): boolean {
  return readEvents(run).some((e) => e.type === "finish");
}

function signal(pid: number, sig: NodeJS.Signals): void {
  try {
    process.kill(-pid, sig);
  } catch {
    try {
      process.kill(pid, sig);
    } catch {
      // already gone
    }
  }
}

/** True only when `pid` is a node process running swarm-it with this run id on its command line. */
export async function isRunProcess(pid: number, runId: string): Promise<boolean> {
  if (process.platform === "win32") return false;
  const res = await runProcess("ps", ["-o", "args=", "-p", String(pid)], { timeoutMs: 5000 }).catch(() => undefined);
  return Boolean(res && res.code === 0 && res.stdout.includes(runId) && res.stdout.includes("cli.js"));
}

async function removeContainers(runId: string): Promise<{ removed: number; uncertain: boolean }> {
  const list = await runProcess("docker", ["ps", "-aq", "--filter", `label=swarm-it.run=${runId}`], { timeoutMs: 15_000 }).catch(() => undefined);
  if (!list || list.code === 127) return { removed: 0, uncertain: false }; // no docker: nothing could have run in it
  if (list.code !== 0) return { removed: 0, uncertain: true };
  const ids = list.stdout.split("\n").filter(Boolean);
  if (!ids.length) return { removed: 0, uncertain: false };
  const rm = await runProcess("docker", ["rm", "-f", ...ids], { timeoutMs: 30_000 }).catch(() => undefined);
  const again = await runProcess("docker", ["ps", "-aq", "--filter", `label=swarm-it.run=${runId}`], { timeoutMs: 15_000 }).catch(() => undefined);
  return { removed: ids.length, uncertain: !rm || rm.code !== 0 || !again || again.code !== 0 || again.stdout.trim() !== "" };
}

function readEvents(run: RunLog): Record<string, unknown>[] {
  const file = run.path("events.jsonl");
  if (!existsSync(file)) return [];
  const out: Record<string, unknown>[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as Record<string, unknown>);
    } catch {
      // a line being written right now
    }
  }
  return out;
}

function readPid(run: RunLog): number | undefined {
  const file = run.path("pid");
  if (!existsSync(file)) return undefined;
  const n = Number(readFileSync(file, "utf8").trim());
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function tailFile(file: string, lines: number): string {
  if (!existsSync(file)) return "";
  return readFileSync(file, "utf8").trimEnd().split("\n").slice(-lines).join("\n");
}
