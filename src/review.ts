import { arr, extractJson, obj, optNum, optStr, str } from "./json.js";
import { callModel, type Meter } from "./meter.js";
import { ADJUDICATOR_SYSTEM, REVIEWER_SYSTEM, SYNTHESIS_SYSTEM } from "./prompts.js";
import type { Provider } from "./providers/types.js";
import type { RunLog } from "./runlog.js";
import { clip } from "./tools.js";
import type { CheckResult, Fault, Objective, Review, Severity } from "./types.js";

const LENSES = [
  "Focus: does the output meet each check and the end state exactly?",
  "Focus: what is missing, broken or wrong that the checks would not catch?",
  "Focus: would a careful maintainer accept this output as is?",
];

export interface ReviewOutcome {
  verdict: "pass" | "fail";
  faults: Fault[];
  reviews: Review[];
  adjudicated: boolean;
  /** What reviewers saw was cut to fit. A pass on a truncated diff covers only what they saw. */
  truncated: { patch: boolean; answer: boolean };
}

export const REVIEW_PATCH_CHARS = 60_000;
export const REVIEW_ANSWER_CHARS = 30_000;

export interface ReviewInput {
  objective: Objective;
  patch: string;
  answer?: string;
  claims: string[];
  checks: CheckResult[];
}

/**
 * Blind review. Reviewers see the objective, the output and check results.
 * They never see worker transcripts or reasoning. Split verdicts go to an adjudicator.
 */
export async function blindReview(
  input: ReviewInput,
  count: number,
  provider: Provider,
  meter: Meter,
  log: RunLog,
  round: number,
  /** Project reviewer roles. Each replaces one default lens, in order. */
  lenses: { name: string; instructions: string; provider?: Provider }[] = [],
): Promise<ReviewOutcome> {
  const material = reviewMaterial(input);
  const truncated = { patch: input.patch.length > REVIEW_PATCH_CHARS, answer: (input.answer?.length ?? 0) > REVIEW_ANSWER_CHARS };
  const lensFor = (i: number) => lenses[i] ?? { name: "", instructions: LENSES[i % LENSES.length], provider: undefined };
  const reviews = await Promise.all(
    Array.from({ length: count }, async (_, i) => {
      const lens = lensFor(i);
      const name = `r${round}.${i + 1}${lens.name ? `-${lens.name}` : ""}`;
      const text = await callModel(
        lens.provider ?? provider,
        meter,
        log,
        { role: "reviewer", system: `${REVIEWER_SYSTEM}\n\n${lens.instructions}`, messages: [{ role: "user", content: material }], maxTokens: 8000 },
        name,
      );
      return { reviewer: name, ...parseReview(extractJson(text)) } satisfies Review;
    }),
  );
  const verdicts = new Set(reviews.map((r) => r.verdict));
  if (verdicts.size <= 1) {
    const verdict = reviews[0]?.verdict ?? "pass";
    return { verdict, faults: dedupe(reviews.flatMap((r) => r.faults)), reviews, adjudicated: false, truncated };
  }
  const reviewText = reviews.map((r) => `REVIEW ${r.reviewer}: ${JSON.stringify({ verdict: r.verdict, faults: r.faults })}`).join("\n\n");
  const text = await callModel(
    provider,
    meter,
    log,
    { role: "adjudicator", system: ADJUDICATOR_SYSTEM, messages: [{ role: "user", content: `${material}\n\n${reviewText}` }], maxTokens: 8000 },
    `adjudicator${round}`,
  );
  const ruling = parseReview(extractJson(text));
  return { verdict: ruling.verdict, faults: dedupe(ruling.faults), reviews: [...reviews, { reviewer: `adjudicator${round}`, ...ruling }], adjudicated: true, truncated };
}

function reviewMaterial(input: ReviewInput): string {
  const o = input.objective;
  return [
    `GOAL: ${o.goal}`,
    `END STATE: ${o.endState}`,
    `CHECKS:\n${o.checks.map((c) => `- ${c.id}: ${c.description}`).join("\n")}`,
    `CHECK RESULTS:\n${input.checks.map((c) => `- ${c.id}: ${c.status}${c.command ? ` ($ ${c.command}, exit ${c.exitCode ?? "n/a"})` : ""}${c.reason ? ` ${c.reason}` : ""}${c.output ? `\n${clip(c.output, 1500)}` : ""}`).join("\n")}`,
    input.answer ? `ANSWER:\n${clip(input.answer, REVIEW_ANSWER_CHARS)}` : "",
    `CHANGES (unified diff):\n${input.patch.trim() ? clip(input.patch, REVIEW_PATCH_CHARS) : "(no file changes)"}`,
    input.claims.length ? `CLAIMS BY THE AUTHORS (unverified, check them against the output):\n${input.claims.map((c) => `- ${c}`).join("\n")}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

export function parseReview(value: unknown): { verdict: "pass" | "fail"; faults: Fault[] } {
  const o = obj(value, "review");
  const verdict = o.verdict === "pass" ? "pass" : "fail";
  const faults = (o.faults === undefined ? [] : arr(o.faults, "faults")).map((raw, i) => {
    const f = obj(raw, `faults[${i}]`);
    const severity: Severity = f.severity === "blocker" || f.severity === "minor" ? f.severity : "major";
    const fault: Fault = {
      severity,
      claim: str(f.claim, `faults[${i}].claim`),
      evidence: optStr(f.evidence, `faults[${i}].evidence`) ?? "",
      fix: optStr(f.fix, `faults[${i}].fix`) ?? "",
    };
    const check = optStr(f.check, `faults[${i}].check`);
    const file = optStr(f.file, `faults[${i}].file`);
    const line = optNum(f.line, `faults[${i}].line`);
    if (check) fault.check = check;
    if (file) fault.file = file;
    if (line !== undefined) fault.line = line;
    return fault;
  });
  // A pass with blocker faults is a contradiction; trust the faults.
  const effective = verdict === "pass" && faults.some((f) => f.severity === "blocker") ? "fail" : verdict;
  return { verdict: effective, faults };
}

function dedupe(faults: Fault[]): Fault[] {
  const seen = new Set<string>();
  return faults.filter((f) => {
    const key = `${f.file ?? ""}:${f.line ?? ""}:${f.claim.toLowerCase().slice(0, 80)}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Merge read-only findings into one answer. */
export async function synthesize(objective: Objective, findings: { id: string; summary: string; claims: string[] }[], provider: Provider, meter: Meter, log: RunLog): Promise<string> {
  if (findings.length === 1) return findings[0].summary;
  const content = [
    `GOAL: ${objective.goal}`,
    `END STATE: ${objective.endState}`,
    ...findings.map((f) => `FINDINGS ${f.id}:\n${f.summary}${f.claims.length ? `\nClaims:\n${f.claims.map((c) => `- ${c}`).join("\n")}` : ""}`),
  ].join("\n\n");
  const text = await callModel(provider, meter, log, { role: "synthesis", system: SYNTHESIS_SYSTEM, messages: [{ role: "user", content }], maxTokens: 16_000 }, "synthesis");
  const o = obj(extractJson(text), "synthesis");
  return str(o.answer, "answer");
}
