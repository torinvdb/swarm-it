import { spawn } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { SwarmError } from "./errors.js";
import { runProcess } from "./proc.js";
import { newRunId, readJson, RunLog } from "./runlog.js";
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
  if (events.some((e) => e.type === "cancelled")) {
    info.state = "cancelled";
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

/** Stop a background run and remove its sandbox containers. */
export async function cancelRun(run: RunLog): Promise<RunStatusInfo> {
  const before = runStatus(run);
  if (before.state !== "running") return before;
  if (before.pid !== undefined) {
    try {
      process.kill(-before.pid, "SIGTERM");
    } catch {
      try {
        process.kill(before.pid, "SIGTERM");
      } catch {
        // already gone
      }
    }
  }
  const ids = await runProcess("docker", ["ps", "-q", "--filter", `label=swarm-it.run=${run.id}`], { timeoutMs: 15_000 }).catch(() => undefined);
  const containers = ids && ids.code === 0 ? ids.stdout.split("\n").filter(Boolean) : [];
  if (containers.length) await runProcess("docker", ["rm", "-f", ...containers], { timeoutMs: 30_000 }).catch(() => undefined);
  run.event("cancelled", { containers: containers.length });
  return runStatus(run);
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
