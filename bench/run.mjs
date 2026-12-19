#!/usr/bin/env node
// Paired evaluation runner. Every task runs once per arm on a fresh copy of its fixture, with the same
// objective and checks, so the only difference between a pair is the arm. Results go to a JSONL file
// that score.mjs reads. It calls real models and spends real tokens: it does nothing without --yes.
//
//   node bench/run.mjs --provider anthropic --arms single,auto --yes
//   node bench/run.mjs --provider offline --yes        (plumbing check, no model)
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const here = dirname(fileURLToPath(import.meta.url));
const cli = resolve(here, "../dist/src/cli.js");
const { values } = parseArgs({
  options: {
    provider: { type: "string" },
    model: { type: "string" },
    arms: { type: "string", default: "single,auto" },
    tasks: { type: "string" },
    out: { type: "string" },
    tokens: { type: "string", default: "300000" },
    yes: { type: "boolean" },
  },
});
if (!values.provider || !values.yes) {
  process.stderr.write("Needs --provider and --yes. Every task runs once per arm and calls the model each time.\n");
  process.exit(2);
}
const set = JSON.parse(readFileSync(join(here, "tasks.json"), "utf8"));
const pick = values.tasks ? new Set(values.tasks.split(",")) : undefined;
const tasks = set.tasks.filter((t) => !pick || pick.has(t.id));
const arms = values.arms.split(",").map((a) => a.trim());
const out = resolve(values.out ?? join(here, "results", `${new Date().toISOString().replace(/[:.]/g, "-")}.jsonl`));
mkdirSync(dirname(out), { recursive: true });

for (const task of tasks) {
  for (const arm of arms) {
    const root = mkdtempSync(join(tmpdir(), `swarm-it-bench-${task.id}-`));
    const project = join(root, "project");
    for (const [path, text] of Object.entries(task.files)) {
      mkdirSync(dirname(join(project, path)), { recursive: true });
      writeFileSync(join(project, path), text);
    }
    const objective = join(root, "objective.json");
    writeFileSync(objective, JSON.stringify({ objective: { goal: task.task, end_state: "Every check passes.", checks: task.checks, assumptions: [], out_of_scope: [] } }));
    const args = [cli, "run", task.task, project, "--mode", arm, "--objective", objective, "--yes", "--json", "--provider", values.provider, "--tokens", values.tokens, "--runs-dir", join(root, ".swarm-it")];
    if (values.model) args.push("--model", values.model);
    let report;
    try {
      report = JSON.parse(execFileSync(process.execPath, args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }));
    } catch (err) {
      try {
        report = JSON.parse(String(err.stdout ?? ""));
      } catch {
        report = { status: "crashed", tokens: { total: 0 }, seconds: 0, reason: String(err.message).slice(0, 200) };
      }
    }
    const row = { task: task.id, kind: task.kind, arm, status: report.status, tokens: report.tokens?.total ?? 0, seconds: report.seconds ?? 0, run: report.run, dir: root };
    appendFileSync(out, JSON.stringify(row) + "\n");
    process.stdout.write(`${task.id.padEnd(16)} ${arm.padEnd(8)} ${String(row.status).padEnd(16)} ${String(row.tokens).padStart(9)} tokens ${String(row.seconds).padStart(5)} s\n`);
  }
}
process.stdout.write(`\nResults: ${out}\nScore them: node bench/score.mjs ${out}\n`);
