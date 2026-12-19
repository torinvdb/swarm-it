import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

export interface RunStat {
  at: string;
  run: string;
  mode: "single" | "swarm";
  width: number;
  met: boolean;
  tokens: number;
  seconds: number;
}

export const MIN_SAMPLES = 3;

function statsFile(runsRoot: string): string {
  return join(resolve(runsRoot), "stats.jsonl");
}

export function recordStat(runsRoot: string, stat: RunStat): void {
  mkdirSync(resolve(runsRoot), { recursive: true });
  appendFileSync(statsFile(runsRoot), JSON.stringify(stat) + "\n");
}

export function readStats(runsRoot: string): RunStat[] {
  const file = statsFile(runsRoot);
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as RunStat];
      } catch {
        return [];
      }
    });
}

export interface WidthAdvice {
  width: number;
  detail: string;
}

/**
 * Pick a fan-out width from this project's own past runs.
 * Only widths with at least MIN_SAMPLES runs count. Highest success rate wins; ties go to fewer tokens per run.
 * Returns undefined until there is enough data.
 */
export function measuredWidth(stats: RunStat[]): WidthAdvice | undefined {
  const byWidth = new Map<number, RunStat[]>();
  for (const s of stats) byWidth.set(s.width, [...(byWidth.get(s.width) ?? []), s]);
  let best: { width: number; rate: number; tokens: number; n: number } | undefined;
  for (const [width, runs] of byWidth) {
    if (runs.length < MIN_SAMPLES) continue;
    const rate = runs.filter((r) => r.met).length / runs.length;
    const tokens = runs.reduce((sum, r) => sum + r.tokens, 0) / runs.length;
    if (!best || rate > best.rate || (rate === best.rate && tokens < best.tokens)) best = { width, rate, tokens, n: runs.length };
  }
  if (!best) return undefined;
  return {
    width: best.width,
    detail: `width ${best.width} met the objective in ${Math.round(best.rate * 100)}% of ${best.n} past runs, ${Math.round(best.tokens).toLocaleString("en-US")} tokens on average`,
  };
}
