import { existsSync } from "node:fs";
import { basename, relative } from "node:path";
import { runChecks } from "./checks.js";
import { resolveProvider, type Settings } from "./config.js";
import { SwarmError } from "./errors.js";
import * as log from "./log.js";
import { BudgetExhausted, Meter } from "./meter.js";
import { loadObjective, makeObjective } from "./objective.js";
import { decide, loadSubtasks, planFixups, planSubtasks } from "./planner.js";
import type { Provider } from "./providers/types.js";
import { blindReview, synthesize, type ReviewOutcome } from "./review.js";
import { newRunId, RunLog } from "./runlog.js";
import { traceToOtlp } from "./otel.js";
import { runProcess } from "./proc.js";
import { DockerSandbox, resolveSandbox, type Sandbox } from "./sandbox.js";
import { measuredWidth, readStats, recordStat } from "./stats.js";
import type { Budget, CheckResult, Fault, LedgerEntry, Objective, Plan, RunStatus, Subtask, WorkerResult } from "./types.js";
import { runWorker } from "./worker.js";
import { commandTools, loadExtensions, mcpTools, type AgentTool, type Extensions, type RoleDef } from "./extensions.js";
import { addWorkspace, applyPatch, commitAll, diffBetween, headCommit, inventory, parseTarget, prepareBase } from "./workspace.js";

export interface RunRequest {
  ask: string;
  target?: string;
  objectiveFile?: string;
  /** Subtasks from a harness. Skips the planner model call; decide() still sets waves and width. */
  subtasksFile?: string;
  /** Use this run id (set by `start` so the caller knows it before the run begins). */
  runId?: string;
  settings: Settings;
  /** Show the objective and ask for a go-ahead. Return false to stop. */
  confirm: (objective: Objective, rendered: Plan | undefined) => Promise<boolean>;
  /** Stop after planning. */
  planOnly?: boolean;
  /** Injected for tests. */
  provider?: Provider;
  reviewProvider?: Provider;
  sandbox?: Sandbox;
  /** Roles and tools. Defaults to loading them from the project and settings. */
  extensions?: Extensions;
  /** Extra tools for every agent, for library users. Role allowlists still apply. */
  tools?: AgentTool[];
}

export interface RoundReport {
  round: number;
  plan: { mode: Plan["mode"]; width: number; reason: string; subtasks: string[] };
  workers: {
    id: string;
    subtask: string;
    role?: string;
    status: WorkerResult["status"];
    steps: number;
    files: string[];
    summary: string;
    error?: string;
    /** Best-of-N: every candidate with the checks it passed. */
    attempts?: { id: string; status: WorkerResult["status"]; passed: number; files: number; picked: boolean }[];
  }[];
  conflicts: { worker: string; detail: string }[];
  checks: CheckResult[];
  review?: { verdict: "pass" | "fail"; adjudicated: boolean; faults: Fault[]; reviewers: string[] };
  met: boolean;
}

export interface RunReport {
  run: string;
  dir: string;
  status: RunStatus;
  reason: string;
  ask: string;
  target: string;
  /** Absolute path of a folder target, used by `apply`. */
  targetPath?: string;
  /** HEAD of the target's git repo when the run started. `apply --branch` starts from it. */
  targetCommit?: string;
  /** The target had uncommitted changes when it was copied. */
  targetDirty?: boolean;
  provider: string;
  reviewProvider: string;
  sandbox: string;
  objective?: Objective;
  plan?: Plan;
  rounds: RoundReport[];
  tokens: { input: number; output: number; total: number; estimated: boolean; budget: number };
  calls: number;
  seconds: number;
  outputs: { patch?: string; answer?: string };
  ledger: LedgerEntry[];
}

export async function runSwarm(req: RunRequest): Promise<RunReport> {
  const s = req.settings;
  // Resolve everything that can fail on setup before a run folder exists.
  const target = parseTarget(req.target);
  const ext = req.extensions ?? loadExtensions(s);
  const provider = req.provider ?? (await resolveProvider(s)).provider;
  const reviewProvider = req.reviewProvider ?? (await reviewProviderFor(s, provider));
  const roleProviders = await resolveRoleProviders([...ext.roles, ...ext.reviewers], s, req.provider ? undefined : provider);
  const sandbox = req.sandbox ?? (await resolveSandbox({ mode: s.sandbox, image: s.image, network: s.network, cpus: s.cpus, memory: s.memory }));
  const subtasksFromHarness = req.subtasksFile ? loadSubtasks(req.subtasksFile, ext.roles) : undefined;
  const servers = Object.keys(ext.mcpServers);
  if (servers.length && !s.mcp) log.warn(`Not starting MCP servers ${servers.join(", ")}: pass --mcp to allow them (they run on the host).`);
  const mcp = s.mcp ? await mcpTools(ext.mcpServers) : { tools: [], clients: [] };
  const runId = req.runId ?? newRunId();
  const flushTrace = s.otlp ? traceToOtlp(s.otlp, runId) : undefined;
  try {
    return await execute({ ...req, runId }, { target, ext, provider, reviewProvider, roleProviders, sandbox, subtasksFromHarness, tools: [...commandTools(ext.tools), ...mcp.tools, ...(req.tools ?? [])] });
  } finally {
    for (const c of mcp.clients) c.close();
    const problem = await flushTrace?.();
    if (problem) log.warn(problem);
  }
}

interface Setup {
  target: ReturnType<typeof parseTarget>;
  ext: Extensions;
  provider: Provider;
  reviewProvider: Provider;
  roleProviders: Map<string, Provider>;
  sandbox: Sandbox;
  subtasksFromHarness?: Subtask[];
  tools: AgentTool[];
}

async function execute(req: RunRequest, setup: Setup): Promise<RunReport> {
  const s = req.settings;
  const { target, ext, provider, reviewProvider, roleProviders, sandbox, subtasksFromHarness, tools } = setup;
  const roleNamed = (name?: string): RoleDef | undefined => (name ? ext.roles.find((r) => r.name === name) : undefined);
  const runLog = new RunLog(s.runsDir, req.runId);
  if (sandbox instanceof DockerSandbox) sandbox.runLabel = runLog.id;
  runLog.event("start", { ask: req.ask, target: target.ref, kind: target.kind });
  const budget: Budget = { tokens: s.tokens, minutes: s.minutes, maxWorkers: s.workers, maxRounds: s.rounds };
  const meter = new Meter(budget.tokens, budget.minutes);
  log.step("run", `${runLog.id}  provider ${provider.name}/${provider.model}  sandbox ${sandbox.describe()}`);

  const report: RunReport = {
    run: runLog.id,
    dir: runLog.dir,
    status: "not_met",
    reason: "",
    ask: req.ask,
    target: target.kind === "dir" || target.kind === "file" ? relative(process.cwd(), target.ref) || "." : target.ref,
    ...(target.kind === "dir" ? { targetPath: target.ref } : {}),
    provider: `${provider.name}/${provider.model}`,
    reviewProvider: `${reviewProvider.name}/${reviewProvider.model}`,
    sandbox: sandbox.describe(),
    rounds: [],
    tokens: { input: 0, output: 0, total: 0, estimated: false, budget: budget.tokens },
    calls: 0,
    seconds: 0,
    outputs: {},
    ledger: [],
  };

  const base = runLog.path("base");
  let baseSha = "";

  try {
    log.step("workspace", `copying ${report.target}`);
    if (target.kind === "dir") Object.assign(report, await repoState(target.ref));
    await prepareBase(target, base);
    baseSha = await headCommit(base);
    const files = inventory(base);
    const objective = req.objectiveFile ? loadObjective(req.objectiveFile, budget) : await makeObjective(req.ask, files, budget, sandbox.canExec, provider, meter, runLog);
    report.objective = objective;
    if (req.objectiveFile) report.ask = objective.goal;
    runLog.writeJson("objective.json", objective);
    runLog.event("objective", { goal: objective.goal, checks: objective.checks.map((c) => c.id) });

    const measured = measuredWidth(readStats(s.runsDir));
    log.step("plan", subtasksFromHarness ? `${subtasksFromHarness.length} subtasks from ${req.subtasksFile}` : "splitting into subtasks");
    let plan = decide(subtasksFromHarness ?? (await planSubtasks(objective, files, provider, meter, runLog, ext.roles)), budget, measured);
    report.plan = plan;
    runLog.writeJson("plan.json", plan);
    runLog.event("plan", { mode: plan.mode, width: plan.width, reason: plan.reason, subtasks: plan.waves.flat().map((t) => t.id), source: subtasksFromHarness ? "harness" : "planner" });

    if (!(await req.confirm(objective, plan))) {
      report.status = "aborted";
      report.reason = "Stopped before work started.";
      return finish(report, runLog, meter, s, provider);
    }
    if (req.planOnly) {
      report.status = "planned";
      report.reason = "Plan only.";
      return finish(report, runLog, meter, s, provider);
    }

    const integ = runLog.path("ws", "integration");
    await addWorkspace(base, integ, baseSha);
    const allClaims: string[] = [];
    let answer: string | undefined;

    for (let round = 1; round <= budget.maxRounds; round++) {
      log.step(`round ${round}`, `${plan.mode}, width ${plan.width}: ${plan.reason}`);
      const roundReport: RoundReport = {
        round,
        plan: { mode: plan.mode, width: plan.width, reason: plan.reason, subtasks: plan.waves.flat().map((t) => `${t.id} (${t.mode}): ${t.title}`) },
        workers: [],
        conflicts: [],
        checks: [],
        met: false,
      };
      report.rounds.push(roundReport);
      runLog.event("round", { round, mode: plan.mode, width: plan.width });
      const findings: { id: string; summary: string; claims: string[] }[] = [];

      for (const [w, wave] of plan.waves.entries()) {
        const startSha = await headCommit(integ);
        const runOne = async (subtask: Subtask, id: string): Promise<WorkerResult & { workspace: string }> => {
          const ws = runLog.path("ws", id);
          await addWorkspace(base, ws, startSha);
          const role = roleNamed(subtask.role);
          log.step(id, `${subtask.mode}${role ? ` as ${role.name}` : ""}: ${subtask.title}`);
          runLog.event("worker_start", { worker: id, subtask: subtask.id, mode: subtask.mode, title: subtask.title, ...(role ? { role: role.name } : {}) });
          const result = await runWorker({
            id,
            subtask,
            objective,
            workspace: ws,
            inventory: inventory(ws),
            provider: (role && roleProviders.get(role.name)) ?? provider,
            meter,
            log: runLog,
            sandbox,
            maxSteps: s.steps,
            commandTimeout: s.commandTimeout,
            checklist: plan.mode === "single" ? plan.checklist : undefined,
            role,
            extraTools: tools,
          });
          return { ...result, workspace: ws };
        };
        const attempts = new Map<string, NonNullable<RoundReport["workers"][number]["attempts"]>>();
        const results = await pool(wave, plan.width, async (subtask) => {
          const id = `r${round}-${subtask.id}`;
          if (s.attempts <= 1 || subtask.mode !== "write") return runOne(subtask, id);
          const candidates = await Promise.all(Array.from({ length: s.attempts }, (_, k) => runOne(subtask, `${id}.a${k + 1}`)));
          const scored = await scoreCandidates(candidates, objective, sandbox, s.commandTimeout, runLog);
          attempts.set(subtask.id, scored.map((c) => ({ id: c.id, status: c.result.status, passed: c.passed, files: c.result.filesChanged.length, picked: c.picked })));
          runLog.event("attempts", { worker: id, candidates: scored.map((c) => ({ id: c.id, passed: c.passed, picked: c.picked })) });
          return scored.find((c) => c.picked)!.result;
        });
        for (const r of results) {
          const id = `r${round}-${r.subtaskId}`;
          const role = wave.find((t) => t.id === r.subtaskId)?.role;
          log.step(id, `${r.status} in ${r.steps} steps, ${r.filesChanged.length} files changed`);
          runLog.event("worker_done", { worker: id, status: r.status, steps: r.steps, files: r.filesChanged });
          roundReport.workers.push({
            id,
            subtask: r.subtaskId,
            ...(role ? { role } : {}),
            status: r.status,
            steps: r.steps,
            files: r.filesChanged,
            summary: r.summary,
            error: r.error,
            ...(attempts.has(r.subtaskId) ? { attempts: attempts.get(r.subtaskId) } : {}),
          });
          allClaims.push(...r.claims.map((c) => `${id}: ${c}`));
          if (r.summary) findings.push({ id, summary: r.summary, claims: r.claims });
          const applied = await applyPatch(integ, r.patch);
          if (!applied.ok) {
            roundReport.conflicts.push({ worker: id, detail: applied.detail });
            runLog.event("conflict", { worker: id, detail: applied.detail });
          }
        }
        await commitAll(integ, `round ${round} wave ${w + 1}`);
      }

      const patch = await diffBetween(integ, baseSha, await headCommit(integ));
      const wroteFiles = patch.trim() !== "";
      if (findings.length && (!wroteFiles || plan.waves.flat().some((t) => t.mode === "read"))) {
        answer = await synthesize(objective, findings, provider, meter, runLog);
      }

      const checkDir = runLog.path("ws", `checks-r${round}`);
      await addWorkspace(base, checkDir, await headCommit(integ));
      log.step("checks", `round ${round}`);
      roundReport.checks = await runChecks(objective.checks, checkDir, sandbox, s.commandTimeout, runLog);
      runLog.event("checks", { round, results: roundReport.checks.map((c) => ({ id: c.id, status: c.status })) });

      let review: ReviewOutcome | undefined;
      if (s.reviewers > 0) {
        log.step("review", `${s.reviewers} blind reviewer(s)`);
        const lenses = ext.reviewers.map((r) => ({ name: r.name, instructions: r.instructions, provider: roleProviders.get(r.name) }));
        review = await blindReview({ objective, patch, answer, claims: allClaims, checks: roundReport.checks }, s.reviewers, reviewProvider, meter, runLog, round, lenses);
        roundReport.review = { verdict: review.verdict, adjudicated: review.adjudicated, faults: review.faults, reviewers: review.reviews.map((r) => r.reviewer) };
        runLog.writeJson(`reviews/round-${round}.json`, review.reviews);
        runLog.event("review", { round, verdict: review.verdict, adjudicated: review.adjudicated, faults: review.faults.length });
      }

      const failedChecks = roundReport.checks.some((c) => c.status === "fail");
      const unjudged = roundReport.checks.some((c) => c.status === "skipped");
      roundReport.met = !failedChecks && (review ? review.verdict === "pass" : !unjudged);
      log.step("round " + round, roundReport.met ? "end state met" : "end state not met");
      runLog.event("round_done", { round, met: roundReport.met });
      if (roundReport.met) {
        report.status = "met";
        report.reason = `End state met in round ${round}.`;
        break;
      }
      if (round === budget.maxRounds) {
        report.reason = `Not met after ${round} rounds.`;
        break;
      }
      const exhausted = meter.exhausted();
      if (exhausted) throw new BudgetExhausted(exhausted);
      const fixups = await planFixups(objective, inventory(integ), roundReport.checks, review?.faults ?? [], provider, meter, runLog, ext.roles);
      plan = decide(fixups, budget, measured);
      runLog.writeJson(`plan-round-${round + 1}.json`, plan);
    }

    if (answer) {
      runLog.writeText("answer.md", answer.endsWith("\n") ? answer : answer + "\n");
      report.outputs.answer = runLog.path("answer.md");
    }
    const finalPatch = await diffBetween(integ, baseSha, await headCommit(integ));
    if (finalPatch.trim()) {
      runLog.writeText("result.patch", finalPatch);
      report.outputs.patch = runLog.path("result.patch");
    }
  } catch (err) {
    if (err instanceof BudgetExhausted) {
      report.status = "budget_exhausted";
      report.reason = err.message;
      const integ = runLog.path("ws", "integration");
      if (existsSync(integ)) {
        const partial = await diffBetween(integ, baseSha, await headCommit(integ)).catch(() => "");
        if (partial.trim()) {
          runLog.writeText("result.patch", partial);
          report.outputs.patch = runLog.path("result.patch");
        }
      }
    } else {
      const message = err instanceof Error ? err.message : String(err);
      runLog.event("error", { message });
      report.status = "failed";
      report.reason = message;
      finish(report, runLog, meter, s, provider);
      throw err;
    }
  }
  return finish(report, runLog, meter, s, provider);
}

/**
 * Best-of-N: run the objective's command checks in each candidate's workspace and keep the one that
 * passes the most. Ties go to a finished worker, then fewer changed files, then fewer steps.
 */
async function scoreCandidates(
  candidates: (WorkerResult & { workspace: string })[],
  objective: Objective,
  sandbox: Sandbox,
  timeoutSec: number,
  runLog: RunLog,
): Promise<{ id: string; result: WorkerResult; passed: number; picked: boolean }[]> {
  const scored: { id: string; k: number; result: WorkerResult; passed: number; picked: boolean }[] = [];
  for (const [k, c] of candidates.entries()) {
    const id = basename(c.workspace);
    let passed = 0;
    if (c.status !== "failed" && c.patch.trim()) {
      const results = await runChecks(objective.checks, c.workspace, sandbox, timeoutSec, runLog);
      passed = results.filter((r) => r.status === "pass").length;
    }
    scored.push({ id, k, result: c as WorkerResult, passed, picked: false });
  }
  const rank = (x: (typeof scored)[number]) => [-x.passed, x.result.status === "done" ? 0 : 1, x.result.patch.trim() ? 0 : 1, x.result.filesChanged.length, x.result.steps, x.k];
  const best = [...scored].sort((a, b) => {
    const ra = rank(a);
    const rb = rank(b);
    for (let i = 0; i < ra.length; i++) if (ra[i] !== rb[i]) return ra[i] - rb[i];
    return 0;
  })[0];
  best.picked = true;
  return scored.map(({ id, result, passed, picked }) => ({ id, result, passed, picked }));
}

/** Providers for roles that set their own provider or model. Roles without one use the main provider. */
async function resolveRoleProviders(roles: RoleDef[], s: Settings, main: Provider | undefined): Promise<Map<string, Provider>> {
  const out = new Map<string, Provider>();
  const cache = new Map<string, Provider>();
  for (const role of roles) {
    if (!role.provider && !role.model) continue;
    const choice = {
      provider: role.provider ?? s.provider,
      model: role.model ?? (role.provider ? undefined : s.model),
      baseUrl: role.provider ? undefined : s.baseUrl,
    };
    const key = JSON.stringify(choice);
    if (!cache.has(key)) {
      if (!main && !role.provider) continue; // injected provider in tests; keep it
      cache.set(key, (await resolveProvider(choice)).provider);
    }
    out.set(role.name, cache.get(key)!);
  }
  return out;
}

/** Commit and dirty state of the git repo that holds `dir`, if any. */
async function repoState(dir: string): Promise<{ targetCommit?: string; targetDirty?: boolean }> {
  const head = await runProcess("git", ["rev-parse", "--verify", "HEAD"], { cwd: dir });
  if (head.code !== 0) return {};
  const status = await runProcess("git", ["status", "--porcelain", "--", "."], { cwd: dir });
  return { targetCommit: head.stdout.trim(), targetDirty: status.stdout.trim() !== "" };
}

async function reviewProviderFor(s: Settings, main: Provider): Promise<Provider> {
  if (!s.reviewProvider && !s.reviewModel && !s.reviewBaseUrl) return main;
  return (
    await resolveProvider({
      provider: s.reviewProvider ?? s.provider,
      model: s.reviewModel ?? (s.reviewProvider ? undefined : s.model),
      baseUrl: s.reviewBaseUrl ?? (s.reviewProvider ? undefined : s.baseUrl),
    })
  ).provider;
}

function finish(report: RunReport, runLog: RunLog, meter: Meter, s: Settings, provider: Provider): RunReport {
  report.tokens = { input: meter.inputTokens, output: meter.outputTokens, total: meter.tokens, estimated: meter.estimated, budget: report.tokens.budget };
  report.calls = meter.calls;
  report.seconds = meter.seconds;
  report.ledger = buildLedger(report);
  runLog.writeJson("report.json", report);
  runLog.event("finish", { status: report.status, reason: report.reason, tokens: meter.tokens, seconds: meter.seconds });
  const counts = report.status === "met" || report.status === "not_met" || report.status === "budget_exhausted";
  if (counts && provider.name !== "offline" && report.plan) {
    const last = report.rounds[report.rounds.length - 1];
    recordStat(s.runsDir, {
      at: new Date().toISOString(),
      run: report.run,
      mode: last?.plan.mode ?? report.plan.mode,
      width: last?.plan.width ?? report.plan.width,
      met: report.status === "met",
      tokens: meter.tokens,
      seconds: meter.seconds,
    });
  }
  return report;
}

/** Evidence ledger: every claim in the report, tagged measured, estimated or guessed. */
export function buildLedger(r: RunReport): LedgerEntry[] {
  const out: LedgerEntry[] = [];
  out.push({
    claim: `${r.tokens.total.toLocaleString("en-US")} tokens used over ${r.calls} model calls`,
    basis: r.tokens.estimated ? "estimated" : "measured",
    source: r.tokens.estimated ? "text length / 4, provider reported no usage" : "provider usage fields",
  });
  if (r.plan) {
    out.push({
      claim: `${r.plan.mode === "single" ? "One agent" : `Swarm of width ${r.plan.width}`}: ${r.plan.reason}`,
      basis: r.plan.widthBasis === "measured" ? "measured" : "estimated",
      source: r.plan.widthBasis === "measured" ? "this project's past runs (.swarm-it/stats.jsonl)" : "planner subtasks plus fixed rules from published multi-agent results",
    });
  }
  const last = r.rounds[r.rounds.length - 1];
  if (last) {
    for (const c of last.checks) {
      if (c.status === "skipped") {
        out.push({ claim: `Check ${c.id} not run: ${c.reason}`, basis: "measured", source: "swarm-it" });
      } else {
        out.push({ claim: `Check ${c.id} ${c.status === "pass" ? "passed" : "failed"} ($ ${c.command}, exit ${c.exitCode})`, basis: "measured", source: "sandbox run" });
      }
    }
    if (last.review) {
      out.push({
        claim: `Blind review verdict: ${last.review.verdict}${last.review.faults.length ? `, ${last.review.faults.length} faults` : ""}`,
        basis: "estimated",
        source: `${last.review.reviewers.join(", ")}${last.review.adjudicated ? " (split, adjudicated)" : ""}`,
      });
    }
    for (const c of last.conflicts) out.push({ claim: `Patch from ${c.worker} conflicted and was dropped`, basis: "measured", source: "git apply" });
  }
  for (const round of r.rounds) {
    for (const w of round.workers) {
      if (w.summary) out.push({ claim: `${w.id}: ${firstLine(w.summary)}`, basis: "guessed", source: "worker self-report, not verified on its own" });
    }
  }
  return out;
}

function firstLine(text: string): string {
  const line = text.split("\n").find((l) => l.trim()) ?? "";
  return line.length > 160 ? line.slice(0, 157) + "..." : line;
}

async function pool<T, R>(items: T[], width: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const lanes = Array.from({ length: Math.min(width, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]);
    }
  });
  await Promise.all(lanes);
  return results;
}

export function ensureAsk(ask: string | undefined, objectiveFile: string | undefined): string {
  if (ask && ask.trim()) return ask.trim();
  if (objectiveFile) return `(objective from ${objectiveFile})`;
  throw new SwarmError("usage", "No task given.", 'Run `swarm-it run "describe the task"`, or pass --objective <file>.');
}
