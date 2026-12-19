import type { Sandbox } from "./sandbox.js";
import type { RunLog } from "./runlog.js";
import type { Check, CheckResult } from "./types.js";
import { tail } from "./tools.js";

/**
 * Run command checks in the sandbox, in a fresh copy of the integrated tree. Workers never run these:
 * the commands come from the approved objective, and files they name are protected from workers.
 * Checks without a command are left to review.
 */
export async function runChecks(checks: Check[], dir: string, sandbox: Sandbox, timeoutSec: number, log: RunLog, signal?: AbortSignal): Promise<CheckResult[]> {
  const results: CheckResult[] = [];
  for (const check of checks) {
    if (!check.command) {
      results.push({ id: check.id, status: "skipped", output: "", reason: "no command; judged by review" });
      continue;
    }
    if (!sandbox.canExec) {
      results.push({ id: check.id, command: check.command, status: "skipped", output: "", reason: "no sandbox; install Docker to run it" });
      continue;
    }
    if (signal?.aborted) {
      results.push({ id: check.id, command: check.command, status: "skipped", output: "", reason: "run stopped before this check" });
      continue;
    }
    const res = await sandbox.exec(dir, check.command, timeoutSec, { signal });
    log.event("exec", { who: `check ${check.id}`, command: check.command, exit_code: res.exitCode });
    results.push({
      id: check.id,
      command: check.command,
      status: res.exitCode === 0 ? "pass" : "fail",
      exitCode: res.exitCode,
      output: tail(res.output, 4000),
      ...(res.timedOut ? { reason: `timed out after ${timeoutSec}s` } : {}),
    });
  }
  return results;
}
