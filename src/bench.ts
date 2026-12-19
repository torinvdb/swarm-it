/**
 * Paired evaluation: the same tasks, run once per arm (for example --mode single and --mode auto),
 * scored pair by pair. Claims come only out of claimFrom(), which refuses to word one without the
 * cohort, the comparator, an interval and the results file it was computed from.
 */

export interface ArmResult {
  status: string;
  tokens: number;
  seconds: number;
}

export interface Pair {
  task: string;
  a: ArmResult;
  b: ArmResult;
}

export interface Interval {
  estimate: number;
  low: number;
  high: number;
}

export interface Comparison {
  n: number;
  arms: [string, string];
  /** Met rate of b minus met rate of a. */
  metDiff: Interval;
  /** Geometric mean of b tokens over a tokens. Below 1 means b is cheaper. */
  tokenRatio: Interval;
  secondsRatio: Interval;
  metA: number;
  metB: number;
}

export interface Decision {
  verdict: "pilot" | "b_better" | "a_better" | "inconclusive";
  /** What to do. Inconclusive keeps the simpler arm. */
  action: string;
}

export const MIN_TASKS = 60;
const RESAMPLES = 10_000;

/** Small seeded generator so the same results file always gives the same interval. */
function rng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 2 ** 32;
  };
}

function bootstrap(values: number[], stat: (xs: number[]) => number, seed = 7): Interval {
  const estimate = stat(values);
  if (values.length < 2) return { estimate, low: estimate, high: estimate };
  const r = rng(seed);
  const stats: number[] = [];
  for (let i = 0; i < RESAMPLES; i++) {
    const sample = values.map(() => values[Math.floor(r() * values.length)]);
    stats.push(stat(sample));
  }
  stats.sort((x, y) => x - y);
  return { estimate, low: stats[Math.floor(0.025 * RESAMPLES)], high: stats[Math.ceil(0.975 * RESAMPLES) - 1] };
}

const mean = (xs: number[]) => xs.reduce((s, x) => s + x, 0) / xs.length;
const met = (r: ArmResult) => (r.status === "met" ? 1 : 0);

export function compare(pairs: Pair[], arms: [string, string]): Comparison {
  if (!pairs.length) throw new Error("no paired results");
  const logRatio = (f: (r: ArmResult) => number) => pairs.map((p) => Math.log(Math.max(1, f(p.b)) / Math.max(1, f(p.a))));
  const geo = (xs: number[]) => Math.exp(mean(xs));
  const tokens = bootstrap(logRatio((r) => r.tokens), mean, 11);
  const seconds = bootstrap(logRatio((r) => r.seconds), mean, 13);
  return {
    n: pairs.length,
    arms,
    metDiff: bootstrap(pairs.map((p) => met(p.b) - met(p.a)), mean),
    tokenRatio: { estimate: geo([tokens.estimate]), low: Math.exp(tokens.low), high: Math.exp(tokens.high) },
    secondsRatio: { estimate: geo([seconds.estimate]), low: Math.exp(seconds.low), high: Math.exp(seconds.high) },
    metA: mean(pairs.map((p) => met(p.a))),
    metB: mean(pairs.map((p) => met(p.b))),
  };
}

/** The preregistered rule in docs/evaluation.md. */
export function decide(c: Comparison, minTasks = MIN_TASKS): Decision {
  const [a, b] = c.arms;
  if (c.n < minTasks) return { verdict: "pilot", action: `Only ${c.n} paired tasks (the rule needs ${minTasks}). Checks the plumbing; supports no claim.` };
  if (c.metDiff.low > 0) return { verdict: "b_better", action: `${b} completes more tasks than ${a}. Weigh it against the token ratio before changing a default.` };
  if (c.metDiff.high < 0) return { verdict: "a_better", action: `${a} completes more tasks than ${b}. Prefer ${a}.` };
  return { verdict: "inconclusive", action: `No difference shown. Keep the simpler arm, ${a}.` };
}

export interface Claim {
  cohort: string;
  comparator: string;
  metric: string;
  interval: Interval;
  n: number;
  artifact: string;
}

/** Word a result. Refuses when any part a reader needs to check it is missing. */
export function claimFrom(c: Partial<Claim>): string {
  const missing = (["cohort", "comparator", "metric", "interval", "n", "artifact"] as const).filter((k) => c[k] === undefined || c[k] === "");
  if (missing.length) throw new Error(`a claim needs ${missing.join(", ")}`);
  const i = c.interval!;
  const f = (x: number) => (Math.abs(x) < 10 ? x.toFixed(2) : x.toFixed(0));
  return `On ${c.cohort} (n=${c.n}), ${c.metric} versus ${c.comparator}: ${f(i.estimate)} (95% interval ${f(i.low)} to ${f(i.high)}). Data: ${c.artifact}.`;
}
