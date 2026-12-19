import type { Check, CheckResult, Obligation, Verification } from "./types.js";

/** A check is required unless it says otherwise. Checks without a command can only be judged by review. */
export function isRequired(c: Pick<Check, "command" | "required">): boolean {
  return Boolean(c.command) && c.required !== false;
}

export interface VerdictInput {
  checks: Check[];
  results: CheckResult[];
  /** Undefined when review is off. */
  review?: { verdict: "pass" | "fail" };
  obligations: Obligation[];
}

/**
 * Decide what the evidence supports. Fails closed: a required check that did not run, a review veto,
 * or an open obligation keeps the run from counting as verified, whatever else passed.
 */
export function judge(input: VerdictInput): Verification {
  const reasons: string[] = [];
  const byId = new Map(input.results.map((r) => [r.id, r]));
  const required = input.checks.filter(isRequired);
  let passed = 0;
  let failed = false;
  for (const c of required) {
    const r = byId.get(c.id);
    if (!r) reasons.push(`Required check ${c.id} has no result.`);
    else if (r.status === "pass") passed++;
    else if (r.status === "fail") {
      failed = true;
      reasons.push(`Required check ${c.id} failed${r.exitCode !== undefined ? ` (exit ${r.exitCode})` : ""}.`);
    } else reasons.push(`Required check ${c.id} did not run: ${r.reason ?? "skipped"}.`);
  }
  for (const r of input.results) {
    const c = input.checks.find((x) => x.id === r.id);
    if (c && !isRequired(c) && r.status === "fail") reasons.push(`Optional check ${r.id} failed.`);
  }
  if (input.review?.verdict === "fail") {
    failed = true;
    reasons.push("Review found blocking faults.");
  }
  const open = input.obligations.filter((o) => o.state === "open");
  for (const o of open) reasons.push(`Subtask ${o.subtask} is not accounted for: ${o.detail}`);

  const base = { reasons, requiredPassed: passed, requiredTotal: required.length };
  if (failed) return { level: "failed", ...base };
  if (open.length || reasons.length) return { level: "unverified", ...base };
  if (required.length === 0) {
    // Nothing ran. A passing review is the only evidence, and it is not the same as a passing test.
    if (input.review?.verdict === "pass") return { level: "reviewed", ...base, reasons: ["No required command checks; a review passed, nothing was executed."] };
    return { level: "unverified", ...base, reasons: ["No required command checks and no review."] };
  }
  return { level: "verified", ...base };
}
