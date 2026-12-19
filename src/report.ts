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

const STATUS_TEXT: Record<RunReport["status"], string> = {
  met: "MET",
  not_met: "NOT MET",
  budget_exhausted: "BUDGET EXHAUSTED",
  aborted: "STOPPED",
  planned: "PLANNED",
  failed: "FAILED",
};

function rel(path: string | undefined): string | undefined {
  return path ? relative(process.cwd(), path) || path : undefined;
}

export function summary(r: RunReport): string {
  const lines = [`${STATUS_TEXT[r.status]}  ${r.reason}`, `run ${r.run}`];
  if (r.objective) lines.push(`goal: ${r.objective.goal}`);
  for (const round of r.rounds) {
    const checks = round.checks.map((c) => `${c.id}:${c.status}`).join(" ");
    const review = round.review ? ` review:${round.review.verdict}${round.review.adjudicated ? "(adjudicated)" : ""}` : "";
    lines.push(`round ${round.round}: ${round.plan.mode} x${round.plan.width}, ${round.workers.length} workers, ${round.conflicts.length} conflicts, ${checks}${review}`);
  }
  const last = r.rounds[r.rounds.length - 1];
  if (last?.review?.faults.length) {
    lines.push("open faults:");
    lines.push(...last.review.faults.slice(0, 8).map(formatFault));
  }
  lines.push(`tokens ${r.tokens.total.toLocaleString("en-US")}${r.tokens.estimated ? " (estimated)" : ""} of ${r.tokens.budget.toLocaleString("en-US")}, ${r.calls} calls, ${r.seconds}s`);
  if (r.outputs.patch) lines.push(`patch:  ${rel(r.outputs.patch)}   apply with: swarm-it apply ${r.run}`);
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
  const out: string[] = [`# swarm-it run ${r.run}`, "", `**${STATUS_TEXT[r.status]}**: ${r.reason}`, ""];
  out.push("| Field | Value |", "| --- | --- |");
  out.push(`| Task | ${cell(r.ask)} |`, `| Target | ${cell(r.target)} |`, `| Provider | ${r.provider} |`, `| Reviewer | ${r.reviewProvider} |`, `| Sandbox | ${cell(r.sandbox)} |`);
  out.push(`| Tokens | ${r.tokens.total.toLocaleString("en-US")}${r.tokens.estimated ? " (estimated)" : ""} of ${r.tokens.budget.toLocaleString("en-US")} |`, `| Model calls | ${r.calls} |`, `| Time | ${r.seconds}s |`, "");
  if (r.objective) out.push("## Objective", "", "```", renderObjective(r.objective), "```", "");
  if (r.plan) out.push("## Plan", "", "```", renderPlan(r.plan), "```", "");
  for (const round of r.rounds) {
    out.push(`## Round ${round.round}`, "", `${round.plan.mode}, width ${round.plan.width}. ${round.plan.reason}`, "");
    out.push("| Worker | Status | Steps | Files |", "| --- | --- | --- | --- |");
    for (const w of round.workers) out.push(`| ${w.id} | ${w.status} | ${w.steps} | ${w.files.length} |`);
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
