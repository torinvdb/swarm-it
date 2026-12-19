import { existsSync, readFileSync } from "node:fs";
import { basename, join, relative } from "node:path";
import { approvalChanges, budgetOf, capabilitiesOf, writeApproval, type Approval } from "./approval.js";
import { writeCheckpoint, type Checkpoint } from "./checkpoint.js";
import { runChecks } from "./checks.js";
import { resolveProvider, type Settings } from "./config.js";
import { EffectLedger } from "./effects.js";
import { SwarmError } from "./errors.js";
import { commandTools, loadExtensions, mcpTools, type AgentTool, type Extensions, type RoleDef } from "./extensions.js";
import * as log from "./log.js";
import { checksDigest, sha256, writeManifest, type Contribution, type ContributionOutcome } from "./manifest.js";
import { BudgetExhausted, Cancelled, Meter } from "./meter.js";
import { loadObjective, makeObjective } from "./objective.js";
import { traceToOtlp } from "./otel.js";
import { decide, loadSubtasks, planFixups, planSubtasks, singlePlan } from "./planner.js";
import { assertLocalOnly, grantHash, routeInventory, type Route } from "./policy.js";
import { runProcess } from "./proc.js";
import type { Provider } from "./providers/types.js";
import { blindReview, synthesize, type ReviewOutcome } from "./review.js";
import { newRunId, RunLog } from "./runlog.js";
import { DockerSandbox, resolveSandbox, type Sandbox } from "./sandbox.js";
import { measuredWidth, readStats, recordStat } from "./stats.js";
import type { Budget, CheckResult, Fault, LedgerEntry, Objective, Obligation, Plan, RunStatus, Subtask, Verification, WorkerResult } from "./types.js";
import { judge } from "./verdict.js";
import { runWorker } from "./worker.js";
import { addWorkspace, applyPatch, commitAll, diffBetween, git, headCommit, inventory, matchGlob, parseTarget, prepareBase, snapshotTree, treeOf } from "./workspace.js";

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
  /** Stop after planning and write an approval that `--plan <run>` can execute unchanged. */
  planOnly?: boolean;
  /**
   * Called with everything the run may reach before anything active starts: no provider, network or
   * subprocess runs until it returns true. Default: approve (library use).
   */
  approveRoutes?: (routes: Route[], grant: string) => Promise<boolean>;
  /** A grant from an earlier approval (MCP preflight, background start). The routes must hash to it. */
  grant?: string;
  /** Execute an approved plan as is: no objective or planner calls. */
  approval?: Approval;
  /** Continue from an earlier run's checkpoint. */
  resume?: { parent: RunLog; checkpoint: Checkpoint };
  /** Aborting it cancels the run. */
  signal?: AbortSignal;
  /** Demo: nothing real runs, and the result is never counted or delivered. */
  simulated?: boolean;
  /** Injected for tests. */
  provider?: Provider;
  reviewProvider?: Provider;
  sandbox?: Sandbox;
  /** Roles and tools. Defaults to loading them from the project and settings. */
  extensions?: Extensions;
  /** Extra tools for every agent, for library users. Role allowlists still apply. */
  tools?: AgentTool[];
}

export interface WorkerReport {
  id: string;
  subtask: string;
  role?: string;
  status: WorkerResult["status"];
  /** What happened to the worker's output. Only "integrated" and "read" count as delivered. */
  outcome: ContributionOutcome;
  steps: number;
  files: string[];
  excluded?: string[];
  summary: string;
  error?: string;
  /** Best-of-N: every candidate with the checks it passed. */
  attempts?: { id: string; status: WorkerResult["status"]; passed: number; files: number; picked: boolean }[];
}

export interface RoundReport {
  round: number;
  plan: { mode: Plan["mode"]; width: number; reason: string; subtasks: string[] };
  workers: WorkerReport[];
  conflicts: { worker: string; detail: string }[];
  checks: CheckResult[];
  review?: { verdict: "pass" | "fail"; adjudicated: boolean; faults: Fault[]; reviewers: string[]; truncated?: { patch: boolean; answer: boolean } };
  verification?: Verification;
  /** True only when this round's evidence verified the end state. */
  met: boolean;
}

export interface RunReport {
  run: string;
  dir: string;
  status: RunStatus;
  reason: string;
  /** What the evidence supports, separate from how the run ended. Older reports lack it: read them as legacy. */
  verification?: Verification;
  obligations?: Obligation[];
  ask: string;
  target: string;
  /** Absolute path of a folder target, used by `apply`. */
  targetPath?: string;
  /** HEAD of the target's git repo when the run started. `apply --branch` starts from it. */
  targetCommit?: string;
  /** The target had uncommitted changes when it was copied. */
  targetDirty?: boolean;
  mode?: Settings["mode"];
  provider: string;
  reviewProvider: string;
  sandbox: string;
  /** Hash of the approved route list. */
  grant?: string;
  /** Run this one resumed. */
  parent?: string;
  /** Approved plan this run executed. */
  fromPlan?: string;
  simulated?: boolean;
  objective?: Objective;
  plan?: Plan;
  rounds: RoundReport[];
  tokens: { input: number; output: number; total: number; estimated: boolean; budget: number };
  usage?: {
    byStage: Record<string, { calls: number; input: number; output: number; estimated: boolean }>;
    attempts: number;
    unknownCharges: number;
    unknownTokens: number;
    peakInFlight: number;
  };
  calls: number;
  seconds: number;
  outputs: { patch?: string; answer?: string };
  /** The delivered tree: integration tree hash and the files that differ from the input. */
  final?: { tree: string; files: string[] };
  /** Digest of manifest.json. */
  manifest?: string;
  ledger: LedgerEntry[];
}

const REVIEW_TOKENS = 24_000;

/**
 * Everything a run with these settings may reach, worked out without starting anything: no provider
 * call, no network, no subprocess. The grant is the hash a later run must match.
 */
export function preflight(s: Settings, targetRef: string | undefined, ext: Extensions = loadExtensions(s)): { routes: Route[]; grant: string; target: string } {
  const target = parseTarget(targetRef);
  const routes = routeInventory(s, ext, target);
  if (s.localOnly) assertLocalOnly(routes);
  return { routes, grant: grantHash(routes), target: target.ref };
}

export async function runSwarm(req: RunRequest): Promise<RunReport> {
  const s = req.settings;
  // Passive first: work out the routes without starting anything, and stop here unless approved.
  const target = req.resume ? parseTarget(req.resume.checkpoint.target) : parseTarget(req.target);
  const ext = req.extensions ?? loadExtensions(s);
  const { routes, grant } = preflight(s, target.ref, ext);
  if (req.grant !== undefined && req.grant !== grant) {
    throw new SwarmError("usage", `What this run may reach changed since it was approved (approval ${req.grant}, now ${grant}).`, "Approve again: run swarm_preflight or `swarm-it plan` and confirm the new list.");
  }
  if (req.resume && req.resume.checkpoint.grant !== grant) {
    throw new SwarmError("usage", "What this run may reach differs from the run being resumed.", "Resume with the same provider, sandbox and tool settings, or start the task again.");
  }
  if (req.approval && req.approval.capabilities.grant !== grant) {
    throw new SwarmError("usage", "What this run may reach differs from the approved plan.", "Plan again with the settings you want.");
  }
  if (req.approveRoutes && !(await req.approveRoutes(routes, grant))) return declined(req, target, grant);

  // Active setup, now approved.
  const provider = req.provider ?? (await resolveProvider({ ...s, localOnly: s.localOnly })).provider;
  const reviewProvider = req.reviewProvider ?? (await reviewProviderFor(s, provider));
  const roleProviders = await resolveRoleProviders([...ext.roles, ...ext.reviewers], s, req.provider ? undefined : provider);
  const sandbox = req.sandbox ?? (await resolveSandbox({ mode: s.sandbox, image: s.image, network: s.network, cpus: s.cpus, memory: s.memory, pull: !s.localOnly }));
  const subtasksFromHarness = req.subtasksFile ? loadSubtasks(req.subtasksFile, ext.roles) : undefined;
  const servers = Object.keys(ext.mcpServers);
  if (servers.length && !s.mcp) log.warn(`Not starting MCP servers ${servers.join(", ")}: pass --mcp to allow them (they run on the host).`);
  const runLog = new RunLog(s.runsDir, req.runId ?? newRunId());
  const ledger = new EffectLedger(runLog.path("effects.jsonl"), req.resume ? [req.resume.parent.path("effects.jsonl")] : [], runLog.id);
  if (req.resume && ledger.unknown().length) {
    throw new SwarmError("aborted", `Run ${req.resume.parent.id} left external actions with unknown outcomes: ${ledger.unknown().join(", ")}.`, "Check them by hand. Resume is refused so they are not sent twice; start the task again.");
  }
  const mcp = s.mcp ? await mcpTools(ext.mcpServers, { allowEffects: s.allowEffects, ledger }) : { tools: [], clients: [] };
  const flushTrace = s.otlp ? traceToOtlp(s.otlp, runLog.id) : undefined;
  try {
    return await execute(req, { target, ext, provider, reviewProvider, roleProviders, sandbox, subtasksFromHarness, tools: [...commandTools(ext.tools), ...mcp.tools, ...(req.tools ?? [])], runLog, grant });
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
  runLog: RunLog;
  grant: string;
}

function emptyReport(runLog: RunLog, req: RunRequest, target: ReturnType<typeof parseTarget>, budget: Budget): RunReport {
  return {
    run: runLog.id,
    dir: runLog.dir,
    status: "not_met",
    reason: "",
    ask: req.ask,
    target: target.kind === "dir" || target.kind === "file" ? relative(process.cwd(), target.ref) || "." : target.ref,
    ...(target.kind === "dir" ? { targetPath: target.ref } : {}),
    mode: req.settings.mode,
    provider: "",
    reviewProvider: "",
    sandbox: "",
    rounds: [],
    tokens: { input: 0, output: 0, total: 0, estimated: false, budget: budget.tokens },
    calls: 0,
    seconds: 0,
    outputs: {},
    ledger: [],
  };
}

/** The person said no to the routes. Nothing was started; the record says so. */
function declined(req: RunRequest, target: ReturnType<typeof parseTarget>, grant: string): RunReport {
  const s = req.settings;
  const runLog = new RunLog(s.runsDir, req.runId ?? newRunId());
  const meter = new Meter(s.tokens, s.minutes);
  const report = emptyReport(runLog, req, target, budgetOf(s));
  report.status = "aborted";
  report.reason = "Routes not approved. Nothing was started.";
  report.grant = grant;
  runLog.event("start", { ask: req.ask, target: target.ref, kind: target.kind });
  return finish(report, runLog, meter, s, undefined);
}

/** Paths workers may never change: swarm-it's own config, the user's list, and files the checks name. */
export function protectedPaths(s: Settings, objective: Objective, baseDir: string): (path: string) => boolean {
  const patterns = [".swarm-it.json", ".swarm-it/", ...s.protect];
  for (const c of objective.checks) {
    for (const token of (c.command ?? "").split(/[\s"'`;|&()<>=]+/)) {
      const t = token.replace(/^\.\//, "").replace(/[,:]+$/, "");
      if (!t || t.startsWith("-") || t.startsWith("/") || t.includes("..") || !/[./]/.test(t)) continue;
      if (existsSync(join(baseDir, t))) patterns.push(t);
    }
  }
  return (path) => patterns.some((p) => matchGlob(p, path));
}

interface Claim {
  worker: string;
  files: string[];
  claim: string;
}

async function execute(req: RunRequest, setup: Setup): Promise<RunReport> {
  const s = req.settings;
  const { target, ext, provider, reviewProvider, roleProviders, sandbox, subtasksFromHarness, tools, runLog, grant } = setup;
  const roleNamed = (name?: string): RoleDef | undefined => (name ? ext.roles.find((r) => r.name === name) : undefined);
  if (sandbox instanceof DockerSandbox) sandbox.runLabel = runLog.id;
  runLog.event("start", { ask: req.ask, target: target.ref, kind: target.kind, ...(req.resume ? { parent: req.resume.parent.id } : {}), ...(req.approval ? { plan: req.approval.run } : {}) });
  const budget = budgetOf(s);
  const mode = s.mode;
  const reviewers = mode === "single" ? 0 : mode === "verify" ? 1 : s.reviewers;
  const attempts = mode === "auto" ? s.attempts : 1;
  const meter = new Meter({
    tokens: budget.tokens,
    minutes: budget.minutes,
    concurrency: budget.maxWorkers,
    verifyReserve: reviewers * REVIEW_TOKENS + (reviewers > 1 ? REVIEW_TOKENS : 0),
    spent: req.resume?.checkpoint.spent,
  });
  const onAbort = () => meter.stop("cancelled");
  req.signal?.addEventListener("abort", onAbort, { once: true });
  if (req.signal?.aborted) onAbort();
  // `swarm-it cancel` writes this file first, then signals. Polling it also covers a lost signal.
  const poll = setInterval(() => {
    if (existsSync(runLog.path("cancel-request.json"))) meter.stop("cancelled");
  }, 300);
  poll.unref();
  log.step("run", `${runLog.id}  provider ${provider.name}/${provider.model}  sandbox ${sandbox.describe()}  mode ${mode}`);

  const report = emptyReport(runLog, req, target, budget);
  Object.assign(report, {
    provider: `${provider.name}/${provider.model}`,
    reviewProvider: `${reviewProvider.name}/${reviewProvider.model}`,
    sandbox: sandbox.describe(),
    grant,
    ...(req.resume ? { parent: req.resume.parent.id } : {}),
    ...(req.approval ? { fromPlan: req.approval.run } : {}),
    ...(req.simulated ? { simulated: true } : {}),
  });
  if (req.resume) report.ask = req.resume.checkpoint.ask;

  const base = runLog.path("base");
  const integ = runLog.path("ws", "integration");
  let baseSha = "";
  let snapshot = "";
  const obligations = new Map<string, Obligation>();
  const contributions: Contribution[] = [];
  let objective: Objective | undefined;

  try {
    log.step("workspace", `copying ${report.target}`);
    if (target.kind === "dir") Object.assign(report, await repoState(target.ref));
    const cp = req.resume?.checkpoint;
    if (cp) {
      const now = await snapshotTree(target);
      if (now !== cp.snapshotTree) throw new SwarmError("workspace", "The target's files changed since the run being resumed started.", "Start the task again so the work matches the files.");
      const parentBase = req.resume!.parent.path("base");
      await git(runLog.dir, ["clone", "-q", "-b", "base", parentBase, base]);
      await git(base, ["fetch", "-q", parentBase, "refs/swarm-it/checkpoint:refs/swarm-it/checkpoint"]);
      baseSha = cp.baseCommit;
      snapshot = cp.snapshotTree;
    } else {
      await prepareBase(target, base);
      baseSha = await headCommit(base);
      snapshot = await treeOf(base);
    }
    const files = inventory(base);

    let plan: Plan;
    if (cp) {
      objective = cp.objective;
      plan = cp.plan;
      for (const o of cp.obligations) obligations.set(o.subtask, o);
    } else if (req.approval) {
      const a = req.approval;
      const changes = approvalChanges(a, { budget, capabilities: capabilitiesOf(s, grant), target: target.ref });
      if (a.snapshotTree !== snapshot) changes.push("the target's files changed");
      if (changes.length) throw new SwarmError("usage", `The approved plan ${a.run} no longer matches: ${changes.join("; ")}.`, "Plan again and approve the new plan, or run with the approved settings.");
      objective = a.objective;
      plan = a.plan;
      log.step("plan", `approved plan ${a.run}, no new planning`);
    } else {
      objective = req.objectiveFile ? loadObjective(req.objectiveFile, budget) : await makeObjective(req.ask, files, budget, sandbox.canExec, provider, meter, runLog);
      if (req.objectiveFile) report.ask = objective.goal;
      let subtasks: Subtask[];
      if (subtasksFromHarness) subtasks = subtasksFromHarness;
      else if (mode !== "auto") subtasks = [SYNTHETIC_MAIN];
      else {
        log.step("plan", "splitting into subtasks");
        subtasks = await planSubtasks(objective, files, provider, meter, runLog, ext.roles);
      }
      plan =
        mode === "auto"
          ? decide(subtasks, budget, measuredWidth(readStats(s.runsDir)), meter.remaining)
          : singlePlan(subtasks, mode === "single" ? "--mode single: one agent and the checks." : "--mode verify: one agent, then a fresh reviewer.");
      if (req.planOnly) {
        writeApproval(runLog, { run: runLog.id, ask: req.ask, target: target.ref, objective, subtasks, plan, snapshotTree: snapshot, budget, capabilities: capabilitiesOf(s, grant) });
      }
    }
    report.objective = objective;
    report.plan = plan;
    runLog.writeJson("objective.json", objective);
    runLog.writeJson("plan.json", plan);
    runLog.event("objective", { goal: objective.goal, checks: objective.checks.map((c) => c.id) });
    runLog.event("plan", { mode: plan.mode, width: plan.width, reason: plan.reason, subtasks: plan.waves.flat().map((t) => t.id), source: cp ? "checkpoint" : req.approval ? "approval" : subtasksFromHarness ? "harness" : mode === "auto" ? "planner" : "mode" });

    if (!(await req.confirm(objective, plan))) {
      report.status = "aborted";
      report.reason = "Stopped before work started.";
      cleanup(meter, poll, req, onAbort);
      return finish(report, runLog, meter, s, provider);
    }
    if (req.planOnly) {
      report.status = "planned";
      report.reason = `Plan only. Run it unchanged with: swarm-it run --plan ${runLog.id}`;
      cleanup(meter, poll, req, onAbort);
      return finish(report, runLog, meter, s, provider);
    }

    const isProtected = protectedPaths(s, objective, base);
    await addWorkspace(base, integ, cp ? cp.integrationCommit : baseSha);
    let claims: Claim[] = cp ? cp.claims : [];
    let findings: { id: string; summary: string; claims: string[] }[] = cp ? cp.findings : [];
    if (cp) report.rounds = cp.rounds;
    let answer: string | undefined;
    const synthetic = new Set(plan.waves.flat().filter((t) => t.id === SYNTHETIC_MAIN.id && t.instructions === SYNTHETIC_MAIN.instructions).map((t) => t.id));
    const startRound = cp ? cp.round : 1;

    for (let round = startRound; round <= budget.maxRounds; round++) {
      const resuming = cp !== undefined && round === cp.round;
      log.step(`round ${round}`, `${plan.mode}, width ${plan.width}: ${plan.reason}`);
      let roundReport: RoundReport;
      const lastRound = report.rounds[report.rounds.length - 1];
      if (resuming && lastRound?.round === round) roundReport = lastRound;
      else {
        roundReport = {
          round,
          plan: { mode: plan.mode, width: plan.width, reason: plan.reason, subtasks: plan.waves.flat().map((t) => `${t.id} (${t.mode}): ${t.title}`) },
          workers: [],
          conflicts: [],
          checks: [],
          met: false,
        };
        report.rounds.push(roundReport);
        for (const t of plan.waves.flat()) {
          obligations.set(t.id, { subtask: t.id, title: t.title, mode: t.mode, state: "open", detail: "not run yet", round });
        }
      }
      runLog.event("round", { round, mode: plan.mode, width: plan.width });

      for (let w = resuming ? cp.nextWave : 0; w < plan.waves.length; w++) {
        const wave = plan.waves[w];
        meter.assertBudget("worker");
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
            objective: objective!,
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
            isProtected,
          });
          return { ...result, workspace: ws };
        };
        const attemptLog = new Map<string, NonNullable<WorkerReport["attempts"]>>();
        const results = await pool(
          wave,
          plan.width,
          async (subtask) => {
            const id = `r${round}-${subtask.id}`;
            if (attempts <= 1 || subtask.mode !== "write") return runOne(subtask, id);
            // Candidates run one after another inside this lane, under the shared concurrency ceiling.
            const candidates: (WorkerResult & { workspace: string })[] = [];
            for (let k = 0; k < attempts; k++) {
              if (meter.exhausted("worker")) break;
              candidates.push(await runOne(subtask, `${id}.a${k + 1}`));
            }
            if (!candidates.length) throw new BudgetExhausted(meter.exhausted("worker") ?? "no budget for a candidate");
            const scored = await scoreCandidates(candidates, objective!, sandbox, s.commandTimeout, runLog, meter.signal);
            attemptLog.set(subtask.id, scored.map((c) => ({ id: c.id, status: c.result.status, passed: c.passed, files: c.result.filesChanged.length, picked: c.picked })));
            runLog.event("attempts", { worker: id, candidates: scored.map((c) => ({ id: c.id, passed: c.passed, picked: c.picked })) });
            return scored.find((c) => c.picked)!.result;
          },
          () => meter.stop("stopped after an error in a parallel worker"),
        );

        for (const r of results) {
          const subtask = wave.find((t) => t.id === r.subtaskId)!;
          const id = `r${round}-${r.subtaskId}`;
          log.step(id, `${r.status} in ${r.steps} steps, ${r.filesChanged.length} files changed`);
          runLog.event("worker_done", { worker: id, status: r.status, steps: r.steps, files: r.filesChanged, excluded: r.excluded ?? [] });
          const ob = obligations.get(subtask.id)!;
          let outcome: ContributionOutcome;
          const answerOnly = synthetic.has(subtask.id) && !r.patch.trim() && !r.excluded?.length;
          if (subtask.mode === "read" || answerOnly) {
            outcome = r.status === "done" && r.summary.trim() ? "read" : "failed";
            if (outcome === "read") {
              ob.state = "delivered";
              ob.detail = `findings from ${id}`;
              findings = [...findings.filter((f) => f.id !== id), { id, summary: r.summary, claims: r.claims }];
              claims.push(...r.claims.map((c) => ({ worker: id, files: [], claim: c })));
            } else ob.detail = `${id} ${r.status}${r.error ? `: ${r.error}` : ""}`;
          } else if (r.status !== "done") {
            outcome = r.patch.trim() ? "quarantined" : "failed";
            ob.detail = r.patch.trim()
              ? `${id} ${r.status}; its changes to ${r.filesChanged.length} files were set aside, not merged`
              : `${id} ${r.status}${r.error ? `: ${r.error}` : ""}`;
            if (r.patch.trim()) runLog.writeText(join("workers", id, "quarantined.patch"), r.patch);
          } else if (!r.patch.trim()) {
            outcome = r.excluded?.length ? "excluded" : "empty";
            ob.detail = r.excluded?.length ? `every change from ${id} was outside its scope or protected: ${r.excluded.join(", ")}` : `${id} finished without changing any file`;
          } else {
            const applied = await applyPatch(integ, r.patch);
            if (applied.ok) {
              outcome = "integrated";
              ob.state = "delivered";
              ob.detail = `changes from ${id}`;
              // A newer change to the same files makes older claims about them stale.
              claims = claims.filter((c) => !c.files.some((f) => r.filesChanged.includes(f)));
              claims.push(...r.claims.map((c) => ({ worker: id, files: r.filesChanged, claim: c })));
            } else {
              outcome = "conflict";
              ob.detail = `changes from ${id} conflicted and were dropped`;
              roundReport.conflicts.push({ worker: id, detail: applied.detail });
              runLog.event("conflict", { worker: id, detail: applied.detail });
            }
          }
          if (outcome !== "integrated" && outcome !== "read") runLog.event("obligation_open", { subtask: subtask.id, detail: ob.detail });
          contributions.push({
            worker: id,
            subtask: subtask.id,
            round,
            ...(subtask.role ? { role: subtask.role } : {}),
            status: r.status,
            outcome,
            files: outcome === "integrated" ? r.filesChanged : [],
            excluded: r.excluded ?? [],
            patchSha256: sha256(r.patch),
          });
          roundReport.workers.push({
            id,
            subtask: r.subtaskId,
            ...(subtask.role ? { role: subtask.role } : {}),
            status: r.status,
            outcome,
            steps: r.steps,
            files: r.filesChanged,
            ...(r.excluded?.length ? { excluded: r.excluded } : {}),
            summary: r.summary,
            error: r.error,
            ...(attemptLog.has(r.subtaskId) ? { attempts: attemptLog.get(r.subtaskId) } : {}),
          });
        }
        // A wave cut short by a cancel or the budget is not finished: no checkpoint, so a resume redoes it whole.
        if (meter.stopped) throw meter.stopError();
        const sha = await commitAll(integ, `round ${round} wave ${w + 1}`);
        await git(base, ["update-ref", "refs/swarm-it/checkpoint", sha]);
        writeCheckpoint(runLog, {
          run: runLog.id,
          ask: report.ask,
          target: target.ref,
          round,
          nextWave: w + 1,
          plan,
          objective,
          integrationCommit: sha,
          baseCommit: baseSha,
          snapshotTree: snapshot,
          grant,
          obligations: [...obligations.values()],
          rounds: report.rounds,
          claims,
          findings,
          spent: { tokens: meter.tokens, seconds: meter.priorSeconds + meter.seconds },
        });
        runLog.event("checkpoint", { round, wave: w + 1, commit: sha });
      }

      const head = await headCommit(integ);
      const patch = await diffBetween(integ, baseSha, head);
      const wroteFiles = patch.trim() !== "";
      if (findings.length && (!wroteFiles || plan.waves.flat().some((t) => t.mode === "read") || synthetic.size)) {
        answer = await synthesize(objective, findings, provider, meter, runLog);
      }

      const checkDir = runLog.path("ws", `checks-r${round}`);
      await addWorkspace(base, checkDir, head);
      log.step("checks", `round ${round}`);
      roundReport.checks = await runChecks(objective.checks, checkDir, sandbox, s.commandTimeout, runLog, meter.signal);
      runLog.event("checks", { round, results: roundReport.checks.map((c) => ({ id: c.id, status: c.status })) });

      let review: ReviewOutcome | undefined;
      if (reviewers > 0) {
        log.step("review", `${reviewers} blind reviewer(s)`);
        const lenses = ext.reviewers.map((r) => ({ name: r.name, instructions: r.instructions, provider: roleProviders.get(r.name) }));
        review = await blindReview({ objective, patch, answer, claims: claims.map((c) => `${c.worker}: ${c.claim}`), checks: roundReport.checks }, reviewers, reviewProvider, meter, runLog, round, lenses);
        roundReport.review = { verdict: review.verdict, adjudicated: review.adjudicated, faults: review.faults, reviewers: review.reviews.map((r) => r.reviewer), truncated: review.truncated };
        runLog.writeJson(`reviews/round-${round}.json`, review.reviews);
        runLog.event("review", { round, verdict: review.verdict, adjudicated: review.adjudicated, faults: review.faults.length, truncated: review.truncated });
      }

      // A replacement clears the obligation it took over only once its round's checks did not fail.
      const checksFailed = roundReport.checks.some((c) => c.status === "fail");
      for (const t of plan.waves.flat()) {
        if (obligations.get(t.id)?.state !== "delivered") continue;
        for (const old of t.resolves ?? []) {
          const o = obligations.get(old);
          if (!o || o.state !== "open" || checksFailed) continue;
          o.state = "cleared";
          o.detail = `replaced by r${round}-${t.id}, checked in round ${round}`;
        }
      }
      const verification = judge({ checks: objective.checks, results: roundReport.checks, review: review && { verdict: review.verdict }, obligations: [...obligations.values()] });
      roundReport.verification = verification;
      roundReport.met = verification.level === "verified";
      log.step(`round ${round}`, req.simulated ? "simulated checks passed (nothing was executed)" : `${verification.level}${verification.reasons.length ? `: ${verification.reasons[0]}` : ""}`);
      runLog.event("round_done", { round, met: roundReport.met, verification: verification.level });

      const open = [...obligations.values()].filter((o) => o.state === "open");
      const actionable = verification.level === "failed" || open.length > 0;
      if (verification.level === "verified" || verification.level === "reviewed" || !actionable || round === budget.maxRounds) {
        Object.assign(report, outcomeOf(verification, open, round, roundReport.checks));
        break;
      }
      meter.assertBudget("planner");
      const fixups = await planFixups(objective, inventory(integ), roundReport.checks, review?.faults ?? [], provider, meter, runLog, ext.roles, open);
      plan = mode === "auto" ? decide(fixups, budget, measuredWidth(readStats(s.runsDir)), meter.remaining) : singlePlan(fixups, `--mode ${mode}: fixes run as one agent.`);
      runLog.writeJson(`plan-round-${round + 1}.json`, plan);
    }

    if (answer) {
      runLog.writeText("answer.md", answer.endsWith("\n") ? answer : answer + "\n");
      report.outputs.answer = runLog.path("answer.md");
    }
  } catch (err) {
    if (err instanceof BudgetExhausted || err instanceof Cancelled) {
      report.status = err instanceof Cancelled ? "cancelled" : "budget_exhausted";
      report.reason = err.message;
    } else {
      const message = err instanceof Error ? err.message : String(err);
      runLog.event("error", { message });
      report.status = "failed";
      report.reason = message;
      await seal(report, runLog, integ, baseSha, snapshot, objective, obligations, contributions).catch(() => undefined);
      cleanup(meter, poll, req, onAbort);
      finish(report, runLog, meter, s, provider);
      throw err;
    }
  }
  if (req.simulated) {
    report.status = "simulated";
    report.reason = "Simulation: scripted model, nothing executed. Not counted and not deliverable.";
    report.verification = { level: "simulated", reasons: ["Demo run: scripted model and simulated checks."], requiredPassed: 0, requiredTotal: 0 };
  }
  await seal(report, runLog, integ, baseSha, snapshot, objective, obligations, contributions);
  cleanup(meter, poll, req, onAbort);
  return finish(report, runLog, meter, s, provider);
}

function cleanup(meter: Meter, poll: NodeJS.Timeout, req: RunRequest, onAbort: () => void): void {
  clearInterval(poll);
  meter.dispose();
  req.signal?.removeEventListener("abort", onAbort);
}

/** Single mode without a planner call: one subtask covering the objective. */
export const SYNTHETIC_MAIN: Subtask = {
  id: "main",
  title: "Complete the objective",
  instructions: "Complete the objective and make the checks pass. If the task asks a question, answer it in the done summary.",
  mode: "write",
  scope: [],
  dependsOn: [],
};

function outcomeOf(v: Verification, open: Obligation[], round: number, checks: CheckResult[]): { status: RunStatus; reason: string } {
  switch (v.level) {
    case "verified":
      return { status: "met", reason: `Verified in round ${round}: ${v.requiredPassed} of ${v.requiredTotal} required checks ran and passed.` };
    case "reviewed":
      return { status: "reviewed", reason: "Review passed, but no required command check ran, so nothing was verified by execution." };
    case "failed":
      return { status: "not_met", reason: `Not met after ${round} round${round > 1 ? "s" : ""}: ${v.reasons[0] ?? "checks failed"}` };
    default: {
      if (open.length) return { status: "partial", reason: `${open.length} subtask${open.length > 1 ? "s" : ""} not accounted for: ${open[0].detail}` };
      const skipped = checks.filter((c) => c.status === "skipped" && c.command);
      if (skipped.length) return { status: "blocked", reason: `Required checks could not run (${skipped[0].reason}). The result is unverified.` };
      return { status: "not_met", reason: v.reasons[0] ?? "Not verified." };
    }
  }
}

/** Write result.patch, the verification and the manifest that binds them. Runs on every ending with a workspace. */
async function seal(
  report: RunReport,
  runLog: RunLog,
  integ: string,
  baseSha: string,
  snapshot: string,
  objective: Objective | undefined,
  obligations: Map<string, Obligation>,
  contributions: Contribution[],
): Promise<void> {
  report.obligations = [...obligations.values()];
  const last = report.rounds[report.rounds.length - 1];
  if (!report.verification) {
    const v: Verification = last?.verification ?? { level: "unverified", reasons: ["The run ended before its checks ran."], requiredPassed: 0, requiredTotal: 0 };
    // Anything but a clean finish keeps the evidence from counting.
    report.verification =
      report.status === "met" || report.status === "reviewed"
        ? v
        : { ...v, level: v.level === "failed" ? "failed" : "unverified", reasons: [`Run ended ${report.status}.`, ...v.reasons.filter((r) => !r.startsWith("Run ended"))] };
  }
  if (!existsSync(integ) || !baseSha || !objective) return;
  const head = await headCommit(integ);
  const patch = await diffBetween(integ, baseSha, head);
  const files = (await git(integ, ["-c", "core.quotePath=false", "diff", "--name-only", "--no-renames", baseSha, head])).split("\n").filter(Boolean);
  if (patch.trim()) {
    runLog.writeText("result.patch", patch);
    report.outputs.patch = runLog.path("result.patch");
  }
  const tree = await treeOf(integ);
  report.final = { tree, files };
  const answerFile = runLog.path("answer.md");
  const manifest = writeManifest(runLog, {
    format: "swarm-it.manifest/1",
    run: report.run,
    created: new Date().toISOString(),
    status: report.status,
    verification: report.verification,
    snapshot: { tree: snapshot, commit: baseSha, target: report.targetPath ?? report.target, ...(report.targetCommit ? { targetCommit: report.targetCommit, targetDirty: report.targetDirty } : {}) },
    checks: { digest: checksDigest(objective.checks), approved: objective.checks, results: (last?.checks ?? []).map((c) => ({ id: c.id, status: c.status, ...(c.exitCode !== undefined ? { exitCode: c.exitCode } : {}) })) },
    integration: { commit: head, tree },
    ...(patch.trim() ? { patch: { file: "result.patch" as const, sha256: sha256(Buffer.from(patch)), bytes: Buffer.byteLength(patch) } } : {}),
    ...(existsSync(answerFile) ? { answer: { file: "answer.md" as const, sha256: sha256(readFileSync(answerFile)) } } : {}),
    contributions,
    obligations: [...obligations.values()],
    ...(report.parent ? { parent: report.parent } : {}),
  });
  report.manifest = manifest.digest;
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
  signal: AbortSignal,
): Promise<{ id: string; result: WorkerResult; passed: number; picked: boolean }[]> {
  const scored: { id: string; k: number; result: WorkerResult; passed: number; picked: boolean }[] = [];
  for (const [k, c] of candidates.entries()) {
    const id = basename(c.workspace);
    let passed = 0;
    if (c.status === "done" && c.patch.trim()) {
      const results = await runChecks(objective.checks, c.workspace, sandbox, timeoutSec, runLog, signal);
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
      localOnly: s.localOnly,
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
      localOnly: s.localOnly,
    })
  ).provider;
}

/** Statuses that say something about how well a width works. Simulated, offline and stopped runs never count. */
const COUNTED: RunStatus[] = ["met", "reviewed", "not_met", "partial", "blocked", "budget_exhausted"];

function finish(report: RunReport, runLog: RunLog, meter: Meter, s: Settings, provider: Provider | undefined): RunReport {
  report.tokens = { input: meter.inputTokens, output: meter.outputTokens, total: meter.tokens, estimated: meter.estimated || meter.unknownCharges > 0, budget: report.tokens.budget };
  report.usage = { byStage: meter.stages(), attempts: meter.attempts, unknownCharges: meter.unknownCharges, unknownTokens: meter.unknownTokens, peakInFlight: meter.peakInFlight };
  report.calls = meter.calls;
  report.seconds = meter.priorSeconds + meter.seconds;
  report.ledger = buildLedger(report);
  runLog.writeJson("report.json", report);
  runLog.event("finish", { status: report.status, reason: report.reason, verification: report.verification?.level, tokens: meter.tokens, seconds: report.seconds });
  meter.dispose();
  if (COUNTED.includes(report.status) && provider && provider.name !== "offline" && !report.simulated && report.plan) {
    const last = report.rounds[report.rounds.length - 1];
    recordStat(s.runsDir, {
      at: new Date().toISOString(),
      run: report.run,
      mode: last?.plan.mode ?? report.plan.mode,
      width: last?.plan.width ?? report.plan.width,
      met: report.status === "met",
      tokens: meter.tokens,
      seconds: report.seconds,
    });
  }
  return report;
}

/** Evidence ledger: every claim in the report, tagged measured, estimated or guessed. */
export function buildLedger(r: RunReport): LedgerEntry[] {
  const out: LedgerEntry[] = [];
  out.push({
    claim: `${r.tokens.total.toLocaleString("en-US")} tokens used over ${r.calls} model calls${r.usage?.unknownCharges ? `, ${r.usage.unknownCharges} with unknown cost counted at their reservation` : ""}`,
    basis: r.tokens.estimated ? "estimated" : "measured",
    source: r.tokens.estimated ? "text length / 4 or reservations where the provider reported no usage" : "provider usage fields",
  });
  if (r.simulated) out.push({ claim: "Simulation: scripted model output and simulated checks", basis: "measured", source: "swarm-it demo" });
  if (r.plan) {
    out.push({ claim: `${r.plan.mode === "single" ? "One agent" : `Swarm of width ${r.plan.width}`}: ${r.plan.reason}`, basis: "estimated", source: "planner subtasks plus fixed rules; past runs are advice only" });
  }
  if (r.verification) out.push({ claim: `Verification: ${r.verification.level}${r.verification.reasons.length ? ` (${r.verification.reasons[0]})` : ""}`, basis: "measured", source: "swarm-it verdict over checks, review and obligations" });
  const last = r.rounds[r.rounds.length - 1];
  if (last) {
    for (const c of last.checks) {
      if (c.status === "skipped") out.push({ claim: `Check ${c.id} not run: ${c.reason}`, basis: "measured", source: "swarm-it" });
      else out.push({ claim: `Check ${c.id} ${c.status === "pass" ? "passed" : "failed"} ($ ${c.command}, exit ${c.exitCode})`, basis: "measured", source: r.simulated ? "simulated sandbox" : "sandbox run" });
    }
    if (last.review) {
      out.push({
        claim: `Blind review verdict: ${last.review.verdict}${last.review.faults.length ? `, ${last.review.faults.length} faults` : ""}${last.review.truncated?.patch ? " (diff was truncated for review)" : ""}`,
        basis: "estimated",
        source: `${last.review.reviewers.join(", ")}${last.review.adjudicated ? " (split, adjudicated)" : ""}`,
      });
    }
    for (const c of last.conflicts) out.push({ claim: `Patch from ${c.worker} conflicted and was dropped`, basis: "measured", source: "git apply" });
  }
  for (const round of r.rounds) {
    for (const w of round.workers) {
      if (w.outcome === "quarantined") out.push({ claim: `${w.id} ended ${w.status}; its changes were set aside`, basis: "measured", source: "swarm-it" });
      if (w.excluded?.length) out.push({ claim: `${w.id} changed files outside its scope or protected: ${w.excluded.join(", ")} (dropped)`, basis: "measured", source: "staged path check" });
      if (w.summary && (w.outcome === "integrated" || w.outcome === "read")) out.push({ claim: `${w.id}: ${firstLine(w.summary)}`, basis: "guessed", source: "worker self-report, not verified on its own" });
    }
  }
  for (const o of r.obligations ?? []) if (o.state === "open") out.push({ claim: `Subtask ${o.subtask} not accounted for: ${o.detail}`, basis: "measured", source: "swarm-it" });
  return out;
}

function firstLine(text: string): string {
  const line = text.split("\n").find((l) => l.trim()) ?? "";
  return line.length > 160 ? line.slice(0, 157) + "..." : line;
}

/**
 * Run `fn` over items with at most `width` at once. On the first error, `onError` stops new admissions
 * and aborts work in flight; every lane is drained before the error is rethrown, so nothing finishes
 * the run while siblings still run.
 */
export async function pool<T, R>(items: T[], width: number, fn: (item: T) => Promise<R>, onError: () => void = () => {}): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  let failure: { err: unknown } | undefined;
  const lanes = Array.from({ length: Math.min(width, items.length) }, async () => {
    while (next < items.length && !failure) {
      const i = next++;
      try {
        results[i] = await fn(items[i]);
      } catch (err) {
        if (!failure) {
          failure = { err };
          onError();
        }
      }
    }
  });
  await Promise.all(lanes);
  if (failure) throw failure.err;
  return results;
}

export function ensureAsk(ask: string | undefined, objectiveFile: string | undefined): string {
  if (ask && ask.trim()) return ask.trim();
  if (objectiveFile) return `(objective from ${objectiveFile})`;
  throw new SwarmError("usage", "No task given.", 'Run `swarm-it run "describe the task"`, or pass --objective <file>.');
}
