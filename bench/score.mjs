#!/usr/bin/env node
// Score a results file from run.mjs with the preregistered rule in docs/evaluation.md.
//   node bench/score.mjs bench/results/<file>.jsonl [--arms single,auto]
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { claimFrom, compare, decide } from "../dist/src/bench.js";

const { values, positionals } = parseArgs({ options: { arms: { type: "string", default: "single,auto" } }, allowPositionals: true });
const file = positionals[0];
if (!file) {
  process.stderr.write("Usage: node bench/score.mjs <results.jsonl> [--arms a,b]\n");
  process.exit(2);
}
const [a, b] = values.arms.split(",");
const rows = readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
const byTask = new Map();
for (const r of rows) byTask.set(r.task, { ...byTask.get(r.task), [r.arm]: r });
const pairs = [...byTask.entries()].filter(([, v]) => v[a] && v[b]).map(([task, v]) => ({ task, a: v[a], b: v[b] }));
const c = compare(pairs, [a, b]);
const d = decide(c);
const pct = (x) => `${(x * 100).toFixed(0)}%`;
process.stdout.write(`${c.n} paired tasks. Met: ${a} ${pct(c.metA)}, ${b} ${pct(c.metB)}.\n`);
process.stdout.write(`Verdict: ${d.verdict}. ${d.action}\n`);
if (d.verdict !== "pilot") {
  process.stdout.write(claimFrom({ cohort: "the swarm-it evaluation set", comparator: `--mode ${a}`, metric: `met-rate difference for --mode ${b}`, interval: c.metDiff, n: c.n, artifact: file }) + "\n");
  process.stdout.write(claimFrom({ cohort: "the swarm-it evaluation set", comparator: `--mode ${a}`, metric: `token ratio for --mode ${b}`, interval: c.tokenRatio, n: c.n, artifact: file }) + "\n");
}
