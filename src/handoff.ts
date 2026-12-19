import { existsSync, readFileSync } from "node:fs";
import { SwarmError } from "./errors.js";
import { readJson, type RunLog } from "./runlog.js";
import type { RunReport } from "./run.js";
import type { Fault, LedgerEntry, Objective } from "./types.js";

/** Everything a harness needs to take a run's work back: result, evidence, open faults and how to merge. */
export interface Handoff {
  format: "swarm-it.handoff/1";
  run: string;
  status: RunReport["status"];
  reason: string;
  objective?: Objective;
  target: string;
  targetPath?: string;
  targetCommit?: string;
  targetDirty?: boolean;
  changedFiles: string[];
  patchFile?: string;
  patch?: string;
  answer?: string;
  checks: { id: string; status: string; command?: string; exitCode?: number }[];
  /** Faults from the last review. Empty when the end state was met. */
  openFaults: Fault[];
  ledger: LedgerEntry[];
  tokens: number;
  seconds: number;
  /** Commands that merge the work back. */
  merge: string[];
}

export function buildHandoff(run: RunLog, includePatch = true): Handoff {
  const report = readJson<RunReport>(run.path("report.json"));
  if (!report) throw new SwarmError("not_found", `Run ${run.id} has not finished.`, "Check it with `swarm-it status`, or wait with `swarm-it wait`.");
  const patchFile = run.path("result.patch");
  const patch = existsSync(patchFile) ? readFileSync(patchFile, "utf8") : undefined;
  const answerFile = run.path("answer.md");
  const last = report.rounds[report.rounds.length - 1];
  const merge: string[] = [];
  if (patch) {
    merge.push(`swarm-it apply ${run.id} --branch swarm-it/${run.id}`);
    merge.push(`swarm-it apply ${run.id}`);
    merge.push(`git apply --3way ${patchFile}`);
  }
  return {
    format: "swarm-it.handoff/1",
    run: report.run,
    status: report.status,
    reason: report.reason,
    objective: report.objective,
    target: report.target,
    ...(report.targetPath ? { targetPath: report.targetPath } : {}),
    ...(report.targetCommit ? { targetCommit: report.targetCommit, targetDirty: report.targetDirty } : {}),
    changedFiles: patch ? changedFiles(patch) : [],
    ...(patch ? { patchFile } : {}),
    ...(patch && includePatch ? { patch } : {}),
    ...(existsSync(answerFile) ? { answer: readFileSync(answerFile, "utf8") } : {}),
    checks: (last?.checks ?? []).map((c) => ({ id: c.id, status: c.status, command: c.command, exitCode: c.exitCode })),
    openFaults: report.status === "met" ? [] : (last?.review?.faults ?? []),
    ledger: report.ledger,
    tokens: report.tokens.total,
    seconds: report.seconds,
    merge,
  };
}

export function changedFiles(patch: string): string[] {
  const files = new Set<string>();
  for (const m of patch.matchAll(/^diff --git a\/(.+?) b\/(.+)$/gm)) files.add(m[2]);
  return [...files].sort();
}

export function renderHandoff(h: Handoff): string {
  const lines = [`run ${h.run}: ${h.status}. ${h.reason}`];
  if (h.objective) lines.push(`goal: ${h.objective.goal}`);
  if (h.changedFiles.length) lines.push(`changed: ${h.changedFiles.join(", ")}`);
  for (const c of h.checks) lines.push(`check ${c.id}: ${c.status}`);
  for (const f of h.openFaults) lines.push(`open [${f.severity}] ${f.file ?? ""} ${f.claim}`.replace(/\s+/g, " "));
  if (h.answer) lines.push("", h.answer.trim());
  if (h.merge.length) lines.push("", "merge back:", ...h.merge.map((m) => `  ${m}`));
  return lines.join("\n");
}
