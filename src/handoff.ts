import { existsSync, readFileSync } from "node:fs";
import { SwarmError } from "./errors.js";
import { readManifest, type Contribution } from "./manifest.js";
import { deliverable, verificationOf } from "./report.js";
import { readJson, type RunLog } from "./runlog.js";
import type { RunReport } from "./run.js";
import type { Fault, LedgerEntry, Objective, Obligation, Verification } from "./types.js";

/**
 * Everything a harness needs to take a run's work back: result, evidence, open faults and, only for a
 * verified run, how to merge. Runs made before manifests read as historical and get no merge commands.
 */
export interface Handoff {
  format: "swarm-it.handoff/2";
  run: string;
  status: RunReport["status"];
  reason: string;
  verification: Verification;
  /** True when apply will accept this run. */
  deliverable: boolean;
  objective?: Objective;
  target: string;
  targetPath?: string;
  targetCommit?: string;
  targetDirty?: boolean;
  changedFiles: string[];
  patchFile?: string;
  patch?: string;
  answer?: string;
  checks: { id: string; status: string; command?: string; exitCode?: number; required: boolean }[];
  /** Per worker: what it produced and whether it was merged. */
  contributions: Contribution[];
  obligations: Obligation[];
  /** Faults from the last review. Empty when deliverable. */
  openFaults: Fault[];
  ledger: LedgerEntry[];
  tokens: number;
  seconds: number;
  manifest?: { digest: string; integrationTree: string; patchSha256?: string };
  /** Commands that merge the work back. Empty unless deliverable. */
  merge: string[];
  /** For runs that are not deliverable: how to look at the work anyway. */
  inspect: string[];
}

export function buildHandoff(run: RunLog, includePatch = true): Handoff {
  const report = readJson<RunReport>(run.path("report.json"));
  if (!report) throw new SwarmError("not_found", `Run ${run.id} has not finished.`, "Check it with `swarm-it status`, or wait with `swarm-it wait`.");
  const manifest = readManifest(run);
  const patchFile = run.path("result.patch");
  const patch = existsSync(patchFile) ? readFileSync(patchFile, "utf8") : undefined;
  const answerFile = run.path("answer.md");
  const last = report.rounds[report.rounds.length - 1];
  const verification = verificationOf(report);
  const ok = deliverable(report) && manifest !== undefined;
  const merge: string[] = [];
  const inspect: string[] = [];
  if (patch && ok) {
    merge.push(`swarm-it apply ${run.id} --branch swarm-it/${run.id}`);
    merge.push(`swarm-it apply ${run.id} --working-tree`);
  } else if (patch) {
    inspect.push(`swarm-it apply ${run.id} --export swarm-it-${run.id}.patch`);
  }
  const approved = manifest?.checks.approved ?? report.objective?.checks ?? [];
  return {
    format: "swarm-it.handoff/2",
    run: report.run,
    status: report.status,
    reason: report.reason,
    verification,
    deliverable: ok,
    objective: report.objective,
    target: report.target,
    ...(report.targetPath ? { targetPath: report.targetPath } : {}),
    ...(report.targetCommit ? { targetCommit: report.targetCommit, targetDirty: report.targetDirty } : {}),
    changedFiles: patch ? changedFiles(patch) : [],
    ...(patch ? { patchFile } : {}),
    ...(patch && includePatch ? { patch } : {}),
    ...(existsSync(answerFile) ? { answer: readFileSync(answerFile, "utf8") } : {}),
    checks: (last?.checks ?? []).map((c) => ({ id: c.id, status: c.status, command: c.command, exitCode: c.exitCode, required: Boolean(c.command) && approved.find((a) => a.id === c.id)?.required !== false })),
    contributions: manifest?.contributions ?? [],
    obligations: report.obligations ?? [],
    openFaults: ok ? [] : (last?.review?.faults ?? []),
    ledger: report.ledger,
    tokens: report.tokens.total,
    seconds: report.seconds,
    ...(manifest ? { manifest: { digest: manifest.digest, integrationTree: manifest.integration.tree, ...(manifest.patch ? { patchSha256: manifest.patch.sha256 } : {}) } } : {}),
    merge,
    inspect,
  };
}

export function changedFiles(patch: string): string[] {
  const files = new Set<string>();
  for (const m of patch.matchAll(/^diff --git a\/(.+?) b\/(.+)$/gm)) files.add(m[2]);
  return [...files].sort();
}

export function renderHandoff(h: Handoff): string {
  const lines = [`run ${h.run}: ${h.status}. ${h.reason}`, `evidence: ${h.verification.level}${h.deliverable ? " (deliverable)" : " (not deliverable)"}`];
  if (h.objective) lines.push(`goal: ${h.objective.goal}`);
  if (h.changedFiles.length) lines.push(`changed: ${h.changedFiles.join(", ")}`);
  for (const c of h.checks) lines.push(`check ${c.id}: ${c.status}${c.required ? "" : " (optional)"}`);
  for (const o of h.obligations.filter((o) => o.state === "open")) lines.push(`open subtask ${o.subtask}: ${o.detail}`);
  for (const f of h.openFaults) lines.push(`open [${f.severity}] ${f.file ?? ""} ${f.claim}`.replace(/\s+/g, " "));
  if (h.answer) lines.push("", h.answer.trim());
  if (h.merge.length) lines.push("", "merge back:", ...h.merge.map((m) => `  ${m}`));
  if (h.inspect.length) lines.push("", "not verified; to look at the work:", ...h.inspect.map((m) => `  ${m}`));
  return lines.join("\n");
}
