import { relative } from "node:path";
import { renderObjective } from "./objective.js";
import { formatFault } from "./planner.js";
import type { RunReport } from "./run.js";
import type { Plan } from "./types.js";

export type Format = "summary" | "md" | "json";

export function render(r: RunReport, format: Format): string {
  if (format === "json") return JSON.stringify(r, null, 2);
  if (format === "md") return markdown(r);
  return summary(r);
}

export const STATUS_TEXT: Record<RunReport["status"], string> = {
  met: "MET (verified)",
  reviewed: "REVIEWED (not executed)",
  not_met: "NOT MET",
  partial: "PARTIAL",
  blocked: "BLOCKED",
  budget_exhausted: "BUDGET EXHAUSTED",
  cancelled: "CANCELLED",
  aborted: "STOPPED",
  planned: "PLANNED",
  failed: "FAILED",
  simulated: "SIMULATION",
};

/** Older reports have no verification. They read as legacy and are never treated as verified. */
export function verificationOf(r: RunReport): NonNullable<RunReport["verification"]> {
  return r.verification ?? { level: "legacy", reasons: ["Made by an older swarm-it that did not record verification."], requiredPassed: 0, requiredTotal: 0 };
}

export function deliverable(r: RunReport): boolean {
  return r.status === "met" && verificationOf(r).level === "verified" && !r.simulated;
}

function rel(path: string | undefined): string | undefined {
  return path ? relative(process.cwd(), path) || path : undefined;
}

export function summary(r: RunReport): string {
  const v = verificationOf(r);
  const lines = [`${STATUS_TEXT[r.status]}  ${r.reason}`, `run ${r.run}`];
  lines.push(`evidence: ${v.level}${v.requiredTotal ? `, ${v.requiredPassed}/${v.requiredTotal} required checks passed` : ""}`);
  for (const reason of v.level === "verified" ? [] : v.reasons.slice(0, 4)) lines.push(`  - ${reason}`);
  if (r.objective) lines.push(`goal: ${r.objective.goal}`);
  for (const round of r.rounds) {
    const checks = round.checks.map((c) => `${c.id}:${c.status}`).join(" ");
    const review = round.review ? ` review:${round.review.verdict}${round.review.adjudicated ? "(adjudicated)" : ""}${round.review.truncated?.patch ? "(diff truncated)" : ""}` : "";
    const set = (round.workers ?? []).filter((w) => w.outcome && w.outcome !== "integrated" && w.outcome !== "read").length;
    lines.push(`round ${round.round}: ${round.plan.mode} x${round.plan.width}, ${round.workers.length} workers${set ? ` (${set} not merged)` : ""}, ${round.conflicts.length} conflicts, ${checks}${review}`);
  }
  const last = r.rounds[r.rounds.length - 1];
  if (last?.review?.faults.length) {
    lines.push("open faults:");
    lines.push(...last.review.faults.slice(0, 8).map(formatFault));
  }
  lines.push(`tokens ${r.tokens.total.toLocaleString("en-US")}${r.tokens.estimated ? " (estimated)" : ""} of ${r.tokens.budget.toLocaleString("en-US")}, ${r.calls} calls, ${r.seconds}s`);
  if (r.simulated) {
    if (r.outputs.patch) lines.push(`patch:  ${r.outputs.patch}`);
    return lines.join("\n");
  }
  if (r.outputs.patch) {
    lines.push(
      deliverable(r)
        ? `patch:  ${rel(r.outputs.patch)}   deliver with: swarm-it apply ${r.run} --branch swarm-it/${r.run}`
        : `patch:  ${rel(r.outputs.patch)}   not verified, so not deliverable; inspect with: swarm-it apply ${r.run} --export partial.patch`,
    );
  }
  if (r.outputs.answer) lines.push(`answer: ${rel(r.outputs.answer)}`);
  lines.push(`details: swarm-it inspect ${r.run}`);
  return lines.join("\n");
}

export function renderPlan(plan: Plan): string {
  const lines = [`Mode:       ${plan.mode === "single" ? "one agent" : `swarm, width ${plan.width}`} (${plan.widthBasis === "measured" ? "measured" : "rule"})`, `Why:        ${plan.reason}`];
  const tasks = plan.mode === "single" ? plan.checklist : plan.waves.flat();
  if (tasks.length) {
    lines.push("Subtasks:");
    plan.waves.forEach((wave, i) => {
      if (plan.mode === "single") return;
      for (const t of wave) lines.push(`  wave ${i + 1}  ${t.id} [${t.mode}] ${t.title}${t.scope.length ? `  (${t.scope.join(", ")})` : ""}`);
    });
    if (plan.mode === "single") for (const t of tasks) lines.push(`  - ${t.title}`);
  }
  return lines.join("\n");
}

function markdown(r: RunReport): string {
  const v = verificationOf(r);
  const out: string[] = [`# swarm-it run ${r.run}`, "", ...(r.simulated ? ["> SIMULATION: scripted model, nothing ran.", ""] : []), `**${STATUS_TEXT[r.status]}**: ${r.reason}`, "", `Evidence: **${v.level}**${v.requiredTotal ? `, ${v.requiredPassed} of ${v.requiredTotal} required checks passed` : ""}`, ...v.reasons.map((x) => `- ${cell(x)}`), ""];
  out.push("| Field | Value |", "| --- | --- |");
  out.push(`| Task | ${cell(r.ask)} |`, `| Target | ${cell(r.target)} |`, `| Provider | ${r.provider} |`, `| Reviewer | ${r.reviewProvider} |`, `| Sandbox | ${cell(r.sandbox)} |`);
  out.push(`| Tokens | ${r.tokens.total.toLocaleString("en-US")}${r.tokens.estimated ? " (estimated)" : ""} of ${r.tokens.budget.toLocaleString("en-US")} |`, `| Model calls | ${r.calls} |`, `| Time | ${r.seconds}s |`, "");
  if (r.objective) out.push("## Objective", "", "```", renderObjective(r.objective), "```", "");
  if (r.plan) out.push("## Plan", "", "```", renderPlan(r.plan), "```", "");
  for (const round of r.rounds) {
    out.push(`## Round ${round.round}`, "", `${round.plan.mode}, width ${round.plan.width}. ${round.plan.reason}`, "");
    out.push("| Worker | Status | Output | Steps | Files |", "| --- | --- | --- | --- | --- |");
    for (const w of round.workers) out.push(`| ${w.id} | ${w.status} | ${w.outcome ?? ""}${w.excluded?.length ? ` (${w.excluded.length} dropped)` : ""} | ${w.steps} | ${w.files.length} |`);
    out.push("");
    if (round.conflicts.length) out.push("Conflicts:", ...round.conflicts.map((c) => `- ${c.worker}: ${cell(c.detail)}`), "");
    out.push("| Check | Status | Command |", "| --- | --- | --- |");
    for (const c of round.checks) out.push(`| ${c.id} | ${c.status}${c.reason ? ` (${cell(c.reason)})` : ""} | ${c.command ? `\`${cell(c.command)}\`` : ""} |`);
    out.push("");
    if (round.review) {
      out.push(`Review: **${round.review.verdict}**${round.review.adjudicated ? " (reviewers split, adjudicated)" : ""}`, "");
      if (round.review.faults.length) out.push(...round.review.faults.map(formatFault), "");
    }
  }
  if (r.usage) {
    out.push("## Usage by stage", "", "| Stage | Calls | Input | Output |", "| --- | --- | --- | --- |");
    for (const [stage, u] of Object.entries(r.usage.byStage)) out.push(`| ${stage} | ${u.calls} | ${u.input} | ${u.output}${u.estimated ? " (est.)" : ""} |`);
    out.push("", `Attempts ${r.usage.attempts}, unknown-cost calls ${r.usage.unknownCharges}, most calls at once ${r.usage.peakInFlight}.`, "");
  }
  if (r.final) out.push(`Final tree \`${r.final.tree.slice(0, 12)}\`, ${r.final.files.length} files changed.`, "");
  out.push("## Evidence ledger", "", "| Claim | Basis | Source |", "| --- | --- | --- |");
  for (const e of r.ledger) out.push(`| ${cell(e.claim)} | ${e.basis} | ${cell(e.source)} |`);
  out.push("");
  if (r.outputs.patch || r.outputs.answer) {
    out.push("## Outputs", "");
    if (r.outputs.patch) out.push(`- Patch: \`${rel(r.outputs.patch)}\``);
    if (r.outputs.answer) out.push(`- Answer: \`${rel(r.outputs.answer)}\``);
    out.push("");
  }
  return out.join("\n");
}

function cell(text: string): string {
  return text.replace(/\|/g, "\\|").replace(/\n+/g, " ");
}
