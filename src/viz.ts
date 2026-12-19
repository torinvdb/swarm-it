import { readFileSync, writeFileSync } from "node:fs";
import { SwarmError } from "./errors.js";
import { readJson, type RunLog } from "./runlog.js";
import type { RunReport } from "./run.js";

const MARKER = "<!--RUN-->";

/**
 * Write a self-contained replay.html for a run. It only draws stored data and makes no calls. By default
 * it is safe to share: no task text, paths, file names, fault text or worker summaries, only shapes,
 * statuses, check ids and counts. `includeText` adds the task and fault text back.
 */
export function writeReplay(run: RunLog, opts: { includeText?: boolean } = {}): string {
  const report = readJson<RunReport>(run.path("report.json"));
  if (!report) throw new SwarmError("not_found", `Run ${run.id} has no report yet.`, "Wait for the run to finish, then retry.");
  let template: string;
  try {
    template = readFileSync(new URL("../../assets/replay.html", import.meta.url), "utf8");
  } catch {
    throw new SwarmError("internal", "The replay template is missing from this install.", "Reinstall swarm-it.");
  }
  if (!template.includes(MARKER)) throw new SwarmError("internal", "The replay template has no data marker.", "Reinstall swarm-it.");
  const text = Boolean(opts.includeText);
  const safeId = (id: string) => (/^[A-Za-z0-9._-]{1,48}$/.test(id) ? id : "x");
  const slim = {
    ask: text ? report.ask : "",
    status: report.status,
    simulated: Boolean(report.simulated),
    verification: report.verification?.level ?? "legacy",
    tokens: { total: report.tokens.total, budget: report.tokens.budget },
    usage: report.usage ? Object.fromEntries(Object.entries(report.usage.byStage).map(([k, u]) => [safeId(k), { calls: u.calls, tokens: u.input + u.output }])) : undefined,
    rounds: report.rounds.map((r) => ({
      round: r.round,
      plan: { mode: r.plan.mode, width: r.plan.width },
      workers: r.workers.map((w) => ({ id: safeId(w.id), status: w.status, outcome: w.outcome ?? "integrated", files: w.files.map(() => ""), excluded: (w.excluded ?? []).length })),
      conflicts: r.conflicts.map(() => ({})),
      checks: r.checks.map((c) => ({ id: safeId(c.id), status: c.status })),
      review: r.review
        ? { verdict: r.review.verdict, adjudicated: r.review.adjudicated, truncated: Boolean(r.review.truncated?.patch), faults: r.review.faults.map((f) => ({ severity: f.severity, claim: text ? f.claim : "" })) }
        : undefined,
      met: r.met,
    })),
  };
  const json = JSON.stringify(slim).replace(/</g, "\\u003c");
  const out = run.path("replay.html");
  writeFileSync(out, template.replace(MARKER, `<script>window.SWARM_RUN = ${json};</script>`));
  return out;
}
