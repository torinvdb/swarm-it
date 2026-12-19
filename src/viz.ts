import { readFileSync, writeFileSync } from "node:fs";
import { SwarmError } from "./errors.js";
import { readJson, type RunLog } from "./runlog.js";
import type { RunReport } from "./run.js";

const MARKER = "<!--RUN-->";

/** Write a self-contained replay.html for a run: the 3D grid page with the run's report embedded. */
export function writeReplay(run: RunLog): string {
  const report = readJson<RunReport>(run.path("report.json"));
  if (!report) throw new SwarmError("not_found", `Run ${run.id} has no report yet.`, "Wait for the run to finish, then retry.");
  let template: string;
  try {
    template = readFileSync(new URL("../../assets/replay.html", import.meta.url), "utf8");
  } catch {
    throw new SwarmError("internal", "The replay template is missing from this install.", "Reinstall swarm-it.");
  }
  if (!template.includes(MARKER)) throw new SwarmError("internal", "The replay template has no data marker.", "Reinstall swarm-it.");
  // Only what the replay draws. Paths and file names stay out of the page.
  const slim = {
    ask: report.ask,
    status: report.status,
    reason: report.reason,
    tokens: { total: report.tokens.total, budget: report.tokens.budget },
    rounds: report.rounds.map((r) => ({
      round: r.round,
      plan: { mode: r.plan.mode, width: r.plan.width, reason: r.plan.reason },
      workers: r.workers.map((w) => ({ id: w.id, status: w.status, files: w.files.map(() => "") })),
      conflicts: r.conflicts.map(() => ({})),
      checks: r.checks.map((c) => ({ id: c.id, status: c.status })),
      review: r.review ? { verdict: r.review.verdict, adjudicated: r.review.adjudicated, faults: r.review.faults.map((f) => ({ severity: f.severity, claim: f.claim })) } : undefined,
      met: r.met,
    })),
  };
  const json = JSON.stringify(slim).replace(/</g, "\\u003c");
  const out = run.path("replay.html");
  writeFileSync(out, template.replace(MARKER, `<script>window.SWARM_RUN = ${json};</script>`));
  return out;
}
