#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { applyRun, renderApply } from "./apply.js";
import { cancelRun, runStatus, startDetached, waitFor, type RunStatusInfo } from "./background.js";
import { loadSettings, type ProviderName, type SandboxName, type Settings } from "./config.js";
import { doctor, renderDoctor } from "./doctor.js";
import { asSwarmError, exitCodeFor, SwarmError } from "./errors.js";
import * as log from "./log.js";
import { renderObjective } from "./objective.js";
import { render, renderPlan, type Format } from "./report.js";
import { ensureAsk, runSwarm, type RunReport } from "./run.js";
import { buildHandoff, renderHandoff } from "./handoff.js";
import { serveStdio } from "./mcp.js";
import { listRuns, onEvent, openRun, readJson } from "./runlog.js";
import { VERSION } from "./version.js";
import { writeReplay } from "./viz.js";

const HELP = `swarm-it ${VERSION}
Run a task with one agent or a sandboxed swarm. The task decides which.

Usage:
  swarm-it run "<task>" [target]     Do the task. Target is a folder (default: .), file, URL, git URL or none.
  swarm-it plan "<task>" [target]    Show the objective and plan, then stop. No workers run.
  swarm-it doctor [--deep]           Check node, git, Docker sandbox and model provider.
  swarm-it runs                      List past runs.
  swarm-it inspect [run]             Show a run (default: latest).
  swarm-it apply [run] [--to dir]    Apply a run's patch to the target folder. --check to dry run.
  swarm-it viz [run]                 Write an animated replay of a run as one HTML file.

For harnesses (Claude Code, Codex, Cursor, scripts):
  swarm-it mcp                       MCP server on stdio. See docs/harness.md.
  swarm-it start "<task>" [target]   Same as run, in the background. Prints the run id and returns.
  swarm-it status [run]              running, done, cancelled or crashed, with stage and tokens.
  swarm-it wait [run] [--timeout s]  Block until the run ends. Exit 0 if met.
  swarm-it cancel <run>              Stop a background run and its containers.
  swarm-it handoff [run]             Result bundle: patch, answer, checks, open faults, merge commands.
  swarm-it apply [run] --branch <b>  Commit the patch on a new branch from the run's start commit.

Model:
  --provider <name>        anthropic, openai, ollama, lmstudio or offline (default: detected)
  --model <id>             Model id (anthropic default: claude-opus-5-5)
  --base-url <url>         OpenAI-compatible server URL
  --review-provider, --review-model, --review-base-url
                           Use a different model for blind review

Budget and shape:
  --tokens <n>             Token budget for the whole run (default 1000000)
  --minutes <n>            Time budget (default 30)
  --workers <n>            Most agents at once (default 4)
  --rounds <n>             Most fix rounds (default 3)
  --steps <n>              Most tool calls per agent (default 30)
  --reviewers <n>          Blind reviewers, 0 to 3 (default 2)
  --attempts <n>           Candidates per write subtask; the one passing the most checks wins (default 1)

Extensions (see docs/extending.md):
  --mcp                    Start the MCP servers listed in .swarm-it.json (they run on the host)
  --otlp <url>             Send traces to an OpenTelemetry collector (OTLP/HTTP, e.g. http://localhost:4318)

Sandbox:
  --sandbox <mode>         auto, docker or none (default auto)
  --image <name>           Sandbox image (default node:22-trixie-slim)
  --network                Give agents network access (default off)
  --cpus <n>  --memory <size>  --command-timeout <seconds>

Output:
  -y, --yes                Skip the objective confirmation
  --objective <file>       Use a saved objective (from plan --json) instead of generating one
  --subtasks <file>        Use your own subtasks instead of the planner (JSON, same fields as plan --json)
  --events                 Stream run events to stdout as JSON lines, then the report as the last line
  --format <f>             summary, md or json (default summary)
  --json                   Same as --format json, and errors as JSON
  -q, --quiet              No progress output
  --runs-dir <dir>         Where runs are stored (default .swarm-it)

Examples:
  swarm-it doctor
  swarm-it run "make the failing tests in src/date pass" --yes
  swarm-it run "compare the three auth libraries in docs/ and recommend one" docs/
  swarm-it run "try it" --provider offline --yes
`;

const OPTIONS = {
  provider: { type: "string" },
  model: { type: "string" },
  "base-url": { type: "string" },
  "review-provider": { type: "string" },
  "review-model": { type: "string" },
  "review-base-url": { type: "string" },
  tokens: { type: "string" },
  minutes: { type: "string" },
  workers: { type: "string" },
  rounds: { type: "string" },
  steps: { type: "string" },
  reviewers: { type: "string" },
  attempts: { type: "string" },
  mcp: { type: "boolean" },
  otlp: { type: "string" },
  sandbox: { type: "string" },
  image: { type: "string" },
  network: { type: "boolean" },
  cpus: { type: "string" },
  memory: { type: "string" },
  "command-timeout": { type: "string" },
  "runs-dir": { type: "string" },
  objective: { type: "string" },
  format: { type: "string" },
  json: { type: "boolean" },
  yes: { type: "boolean", short: "y" },
  quiet: { type: "boolean", short: "q" },
  deep: { type: "boolean" },
  to: { type: "string" },
  branch: { type: "string" },
  base: { type: "string" },
  subtasks: { type: "string" },
  events: { type: "boolean" },
  "run-id": { type: "string" },
  timeout: { type: "string" },
  out: { type: "string" },
  "no-patch": { type: "boolean" },
  check: { type: "boolean" },
  help: { type: "boolean", short: "h" },
  version: { type: "boolean", short: "v" },
} as const;

type Values = ReturnType<typeof parse>["values"];

function parse(argv: string[]) {
  try {
    return parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true });
  } catch (err) {
    throw new SwarmError("usage", (err as Error).message, "Run `swarm-it --help` for the list of options.");
  }
}

async function main(argv: string[]): Promise<number> {
  const wantsJson = argv.includes("--json");
  try {
    const { values, positionals } = parse(argv);
    if (values.version) {
      process.stdout.write(`${VERSION}\n`);
      return 0;
    }
    const [command, ...rest] = positionals;
    if (values.help || !command || command === "help") {
      process.stdout.write(HELP);
      return 0;
    }
    log.setQuiet(Boolean(values.quiet || values.json));
    const format = formatOf(values);
    const settings = loadSettings(settingsFrom(values));

    switch (command) {
      case "run":
      case "plan":
        return await runCommand(command, rest, values, settings, format);
      case "doctor": {
        const checks = await doctor(settings, { deep: Boolean(values.deep) });
        process.stdout.write((format === "json" ? JSON.stringify({ checks }, null, 2) : renderDoctor(checks)) + "\n");
        return checks.some((c) => c.status === "fail") ? 1 : 0;
      }
      case "runs":
        return listCommand(settings, format);
      case "inspect": {
        const run = openRun(settings.runsDir, rest[0] ?? "latest");
        const report = readJson<RunReport>(run.path("report.json"));
        if (!report) throw new SwarmError("not_found", `Run ${run.id} has no report yet.`, `It may still be running. Events: ${run.path("events.jsonl")}`);
        process.stdout.write(render(report, format === "summary" ? "md" : format) + "\n");
        return 0;
      }
      case "viz": {
        const run = openRun(settings.runsDir, rest[0] ?? "latest");
        const out = writeReplay(run);
        process.stdout.write(format === "json" ? JSON.stringify({ replay: out }) + "\n" : `${out}\nOpen it in a browser.\n`);
        return 0;
      }
      case "apply": {
        const run = openRun(settings.runsDir, rest[0] ?? "latest");
        const res = await applyRun(run, { to: values.to, check: Boolean(values.check), branch: values.branch, base: values.base });
        process.stdout.write((format === "json" ? JSON.stringify(res, null, 2) : renderApply(res)) + "\n");
        return 0;
      }
      case "start": {
        const [ask, target] = rest;
        const task = ask === "-" || (ask === undefined && !process.stdin.isTTY && !values.objective) ? readFileSync(0, "utf8") : ask;
        ensureAsk(task, values.objective);
        const argv = [...passThrough(values, settings), "--", task ?? "", target ?? "."];
        const started = startDetached(argv, settings.runsDir);
        process.stdout.write(format === "json" ? JSON.stringify(started, null, 2) + "\n" : `${started.run}\n`);
        return 0;
      }
      case "status": {
        const info = runStatus(openRun(settings.runsDir, rest[0] ?? "latest"));
        process.stdout.write((format === "json" ? JSON.stringify(info, null, 2) : renderStatus(info)) + "\n");
        return 0;
      }
      case "wait": {
        const info = await waitFor(openRun(settings.runsDir, rest[0] ?? "latest"), int(values.timeout, "timeout") ?? 3600);
        process.stdout.write((format === "json" ? JSON.stringify(info, null, 2) : renderStatus(info)) + "\n");
        return info.state === "done" && info.status === "met" ? 0 : info.state === "running" ? 124 : 1;
      }
      case "cancel": {
        if (!rest[0]) throw new SwarmError("usage", "Name the run to cancel.", "Run `swarm-it cancel <run>`. List runs with `swarm-it runs`.");
        const info = await cancelRun(openRun(settings.runsDir, rest[0]));
        process.stdout.write((format === "json" ? JSON.stringify(info, null, 2) : renderStatus(info)) + "\n");
        return 0;
      }
      case "handoff": {
        const bundle = buildHandoff(openRun(settings.runsDir, rest[0] ?? "latest"), !values["no-patch"]);
        const text = format === "json" || values.out ? JSON.stringify(bundle, null, 2) + "\n" : renderHandoff(bundle) + "\n";
        if (values.out) {
          writeFileSync(values.out, text);
          process.stdout.write(`${resolve(values.out)}\n`);
        } else process.stdout.write(text);
        return 0;
      }
      case "mcp":
        await serveStdio(settings);
        return 0;
      default:
        throw new SwarmError("usage", `Unknown command "${command}".`, "Run `swarm-it --help`.");
    }
  } catch (err) {
    const e = asSwarmError(err);
    if (wantsJson) process.stdout.write(JSON.stringify(e.toJSON(), null, 2) + "\n");
    else process.stderr.write(`error: ${e.message}\nfix: ${e.fix}\n`);
    return exitCodeFor(e.code);
  }
}

async function runCommand(command: "run" | "plan", rest: string[], values: Values, settings: Settings, format: Format): Promise<number> {
  let [ask, target] = rest;
  if ((ask === undefined || ask === "-") && !process.stdin.isTTY && !values.objective) ask = readFileSync(0, "utf8");
  const task = ensureAsk(ask, values.objective);
  const interactive = Boolean(process.stdin.isTTY && process.stderr.isTTY);
  const planOnly = command === "plan";

  let stopEvents = () => {};
  if (values.events) {
    log.setQuiet(true);
    stopEvents = onEvent((e) => process.stdout.write(JSON.stringify(e) + "\n"));
  }
  process.once("SIGTERM", () => process.exit(143));

  const report = await runSwarm({
    ask: task,
    target,
    objectiveFile: values.objective,
    subtasksFile: values.subtasks,
    runId: values["run-id"],
    settings,
    planOnly,
    confirm: async (objective, plan) => {
      if (planOnly) return true;
      if (values.yes) return true;
      if (!interactive) {
        throw new SwarmError("usage", "Need confirmation, but there is no terminal to ask in.", "Pass --yes to start without confirming.");
      }
      process.stderr.write(`\n${renderObjective(objective)}\n${plan ? renderPlan(plan) : ""}\n\n`);
      const rl = createInterface({ input: process.stdin, output: process.stderr });
      const answer = (await rl.question("Start? [Y/n] ")).trim().toLowerCase();
      rl.close();
      return answer === "" || answer === "y" || answer === "yes";
    },
  });

  stopEvents();
  if (values.events) {
    process.stdout.write(JSON.stringify({ run: report.run, type: "report", report }) + "\n");
    return report.status === "met" || planOnly ? 0 : report.status === "aborted" ? 130 : 1;
  }
  if (planOnly) {
    if (format === "json") process.stdout.write(JSON.stringify({ objective: report.objective, plan: report.plan, run: report.run }, null, 2) + "\n");
    else if (report.objective && report.plan) process.stdout.write(`${renderObjective(report.objective)}\n${renderPlan(report.plan)}\n`);
    return 0;
  }
  process.stdout.write(render(report, format) + "\n");
  return report.status === "met" ? 0 : report.status === "aborted" ? 130 : 1;
}

function listCommand(settings: Settings, format: Format): number {
  const rows = listRuns(settings.runsDir).map((id) => {
    const run = openRun(settings.runsDir, id);
    const r = readJson<RunReport>(run.path("report.json"));
    return { run: id, status: r?.status ?? "running", tokens: r?.tokens.total ?? 0, task: r?.ask ?? "" };
  });
  if (format === "json") process.stdout.write(JSON.stringify({ runs: rows }, null, 2) + "\n");
  else if (rows.length === 0) process.stdout.write("No runs yet.\n");
  else for (const r of rows) process.stdout.write(`${r.run}  ${r.status.padEnd(16)}  ${String(r.tokens).padStart(9)}  ${r.task.split("\n")[0].slice(0, 70)}\n`);
  return 0;
}

function formatOf(values: Values): Format {
  if (values.json) return "json";
  const f = values.format ?? "summary";
  if (f !== "summary" && f !== "md" && f !== "json") throw new SwarmError("usage", `Unknown format "${f}".`, "Use summary, md or json.");
  return f;
}

function settingsFrom(v: Values): Partial<Settings> {
  return {
    provider: v.provider as ProviderName | undefined,
    model: v.model,
    baseUrl: v["base-url"],
    reviewProvider: v["review-provider"] as ProviderName | undefined,
    reviewModel: v["review-model"],
    reviewBaseUrl: v["review-base-url"],
    tokens: int(v.tokens, "tokens"),
    minutes: int(v.minutes, "minutes"),
    workers: int(v.workers, "workers"),
    rounds: int(v.rounds, "rounds"),
    steps: int(v.steps, "steps"),
    reviewers: int(v.reviewers, "reviewers"),
    attempts: int(v.attempts, "attempts"),
    mcp: v.mcp,
    otlp: v.otlp,
    sandbox: v.sandbox as SandboxName | undefined,
    image: v.image,
    network: v.network,
    cpus: v.cpus,
    memory: v.memory,
    commandTimeout: int(v["command-timeout"], "command-timeout"),
    runsDir: v["runs-dir"],
  };
}

function int(value: string | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value.replace(/[_,]/g, ""));
  if (!Number.isInteger(n)) throw new SwarmError("usage", `--${name} must be a whole number, got "${value}".`, `Pass a number, for example --${name} 2.`);
  return n;
}

/** Options a background `start` hands to its `run` process. */
function passThrough(values: Values, settings: Settings): string[] {
  const skip = new Set(["yes", "run-id", "help", "version", "json", "format", "events", "quiet", "deep", "to", "check", "branch", "base", "timeout", "out", "no-patch", "runs-dir"]);
  const out: string[] = ["--runs-dir", resolve(settings.runsDir)];
  for (const [key, value] of Object.entries(values)) {
    if (skip.has(key) || value === undefined || value === false) continue;
    if (value === true) out.push(`--${key}`);
    else if (key === "objective" || key === "subtasks") out.push(`--${key}`, resolve(String(value)));
    else out.push(`--${key}`, String(value));
  }
  return out;
}

function renderStatus(i: RunStatusInfo): string {
  const head = i.state === "done" ? `${i.run}  done: ${i.status}. ${i.reason ?? ""}` : `${i.run}  ${i.state}, stage ${i.stage}`;
  const lines = [head.trim(), `round ${i.round}, workers ${i.workers.done}/${i.workers.started} done, ${i.tokens.toLocaleString("en-US")} tokens`];
  if (i.error) lines.push(i.error);
  return lines.join("\n");
}

main(process.argv.slice(2)).then((code) => {
  process.exitCode = code;
});
