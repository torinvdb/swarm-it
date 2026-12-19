import { mkdirSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { applyRun } from "./apply.js";
import { cancelRun, runStatus, startDetached, waitFor } from "./background.js";
import { loadSettings, type Settings } from "./config.js";
import { asSwarmError } from "./errors.js";
import { buildHandoff } from "./handoff.js";
import { preflight, runSwarm } from "./run.js";
import { renderRoutes } from "./policy.js";
import { listRuns, openRun, openRunExact, readJson } from "./runlog.js";
import type { RunReport } from "./run.js";
import { VERSION } from "./version.js";

/**
 * MCP server over stdio. One JSON-RPC message per line.
 * Speaks the stateless 2026-07-28 revision (server/discover, per-request _meta)
 * and the older initialize handshake, so current and older clients both work.
 */

export const SUPPORTED_VERSIONS = ["2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26"];
const SERVER_INFO = { name: "swarm-it", version: VERSION };
const TTL_MS = 3_600_000;
const MAX_WAIT_SEC = 50;

const INSTRUCTIONS = `swarm-it runs a coding or research task with one agent or a sandboxed swarm and returns a patch plus evidence.
Flow: swarm_preflight -> show the routes to the user and get their OK -> swarm_start with that grant (or swarm_plan, then swarm_start with plan_id) -> swarm_status with wait_seconds until state is done -> swarm_result -> swarm_apply with the full run id and a destination.
swarm_preflight starts nothing. The grant pins the run to the routes the user saw; if settings change, the run refuses.
Status "met" means every required check passed in the sandbox and review found nothing blocking. "reviewed" means review only, nothing was executed. Only met runs can be applied.
Runs never change the target folder; only swarm_apply does. Runs keep going if this server disconnects; use swarm_cancel to stop one.`;

type Json = Record<string, unknown>;

interface Tool {
  name: string;
  title: string;
  description: string;
  inputSchema: Json;
  annotations?: Json;
  call: (args: Json, ctx: Context) => Promise<unknown>;
}

interface Context {
  settings: Settings;
  cwd: string;
}

const str = { type: "string" };
const runArg = { type: "string", description: "Run id or unique prefix. Default: latest run." };
const exactRun = { type: "string", description: "Full run id, as swarm_start or swarm_runs returned it. No prefixes." };
const grantArg = { type: "string", description: "The grant swarm_preflight returned, after the user approved its routes." };
const options = {
  type: "object",
  description: "Overrides for this run. Same meaning as the CLI flags.",
  properties: {
    provider: { type: "string", enum: ["anthropic", "openai", "ollama", "lmstudio", "offline"] },
    model: str,
    base_url: str,
    tokens: { type: "integer", minimum: 1 },
    minutes: { type: "integer", minimum: 1 },
    workers: { type: "integer", minimum: 1 },
    rounds: { type: "integer", minimum: 1 },
    steps: { type: "integer", minimum: 1 },
    reviewers: { type: "integer", minimum: 0, maximum: 3 },
    attempts: { type: "integer", minimum: 1, maximum: 5, description: "Candidates per write subtask; the one that passes the most checks is kept." },
    network: { type: "boolean" },
    sandbox: { type: "string", enum: ["auto", "docker", "none"] },
    mode: { type: "string", enum: ["auto", "single", "verify"], description: "auto picks one agent or a swarm; single is one agent with no review; verify is one agent and one reviewer." },
    local_only: { type: "boolean", description: "Only model servers on this machine; refuse everything remote." },
  },
  additionalProperties: false,
};
const subtaskSchema = {
  type: "object",
  properties: {
    id: str,
    title: str,
    instructions: str,
    mode: { type: "string", enum: ["read", "write"] },
    scope: { type: "array", items: str, description: "Paths this subtask may write. Empty means anywhere." },
    depends_on: { type: "array", items: str },
    role: { type: "string", description: "A role from the project's .swarm-it/roles folder." },
  },
  required: ["title", "instructions"],
};
const objectiveSchema = {
  type: "object",
  description: "Skip objective generation. Same shape swarm_plan returns.",
  properties: {
    goal: str,
    end_state: str,
    checks: { type: "array", items: { type: "object", properties: { id: str, description: str, command: str }, required: ["description"] }, minItems: 1 },
    assumptions: { type: "array", items: str },
    out_of_scope: { type: "array", items: str },
  },
  required: ["goal", "end_state", "checks"],
};

export const TOOLS: Tool[] = [
  {
    name: "swarm_preflight",
    title: "What a run may reach",
    description:
      "List every place a run with these options may reach (model servers, image pulls, host tools, telemetry, agent network) and the grant that pins it. Starts nothing and calls nothing. Show the list to the user before swarm_plan or swarm_start.",
    inputSchema: { type: "object", properties: { target: { type: "string", description: "Folder, file, URL, git URL or none. Default: current folder." }, options } },
    annotations: { readOnlyHint: true },
    call: async (a, ctx) => {
      const pf = preflight(merge(ctx.settings, a.options), optString(a.target) && resolveTarget(ctx, String(a.target)));
      return { ...pf, summary: renderRoutes(pf.routes, pf.grant) };
    },
  },
  {
    name: "swarm_plan",
    title: "Plan a task",
    description: "Turn a task into a measurable objective and a subtask plan, without running workers. Edit the result and pass it to swarm_start.",
    inputSchema: {
      type: "object",
      properties: { task: str, target: { type: "string", description: "Folder, file, URL, git URL or none. Default: current folder." }, grant: grantArg, options },
      required: ["task", "grant"],
    },
    annotations: { readOnlyHint: true },
    call: async (a, ctx) => {
      const report = await runSwarm({
        ask: String(a.task),
        target: optString(a.target) && resolveTarget(ctx, String(a.target)),
        settings: merge(ctx.settings, a.options),
        planOnly: true,
        grant: String(a.grant ?? ""),
        confirm: async () => true,
      });
      if (report.status !== "planned") return { run: report.run, status: report.status, reason: report.reason };
      return {
        run: report.run,
        plan_id: report.run,
        grant: report.grant,
        objective: report.objective && {
          goal: report.objective.goal,
          end_state: report.objective.endState,
          checks: report.objective.checks,
          assumptions: report.objective.assumptions,
          out_of_scope: report.objective.outOfScope,
        },
        plan: report.plan && {
          mode: report.plan.mode,
          width: report.plan.width,
          reason: report.plan.reason,
          subtasks: report.plan.waves.flat().map((t) => ({ id: t.id, title: t.title, instructions: t.instructions, mode: t.mode, scope: t.scope, depends_on: t.dependsOn, ...(t.role ? { role: t.role } : {}) })),
        },
      };
    },
  },
  {
    name: "swarm_start",
    title: "Start a run",
    description:
      "Start a run in the background and return its id at once. Give a task, or plan_id from swarm_plan to run that plan unchanged. Give subtasks to use your own split instead of the planner; swarm-it still orders them into waves and keeps writers on separate files. Needs the grant from swarm_preflight.",
    inputSchema: {
      type: "object",
      properties: {
        task: str,
        target: { type: "string", description: "Default: current folder." },
        grant: grantArg,
        plan_id: { type: "string", description: "Run an approved plan from swarm_plan as is: no new planning calls." },
        objective: objectiveSchema,
        subtasks: { type: "array", items: subtaskSchema, minItems: 1 },
        options,
      },
      required: ["grant"],
    },
    call: async (a, ctx) => {
      const s = merge(ctx.settings, a.options);
      const argv = flagsFor(a.options);
      argv.push("--runs-dir", s.runsDir, "--grant", String(a.grant ?? ""), ...authorityFlags(s));
      const planId = optString(a.plan_id);
      if (planId) {
        openRunExact(s.runsDir, planId, "swarm_start plan_id");
        argv.push("--plan", planId, "--");
        const started = startDetached(argv, s.runsDir, ctx.cwd);
        return { run: started.run, state: "running", next: `swarm_status {"run": "${started.run}", "wait_seconds": ${MAX_WAIT_SEC}}` };
      }
      if (a.objective !== undefined) argv.push("--objective", writeInput(s, "objective", { objective: a.objective }));
      if (a.subtasks !== undefined) argv.push("--subtasks", writeInput(s, "subtasks", { subtasks: a.subtasks }));
      const task = optString(a.task);
      if (!task && a.objective === undefined) throw new Error("Give a task, an objective or a plan_id.");
      argv.push("--", task ?? "", optString(a.target) ? resolveTarget(ctx, String(a.target)) : ctx.cwd);
      const started = startDetached(argv, s.runsDir, ctx.cwd);
      return { run: started.run, state: "running", next: `swarm_status {"run": "${started.run}", "wait_seconds": ${MAX_WAIT_SEC}}` };
    },
  },
  {
    name: "swarm_status",
    title: "Run status",
    description: `State of a run: running, done, cancelled or crashed, plus stage, round, workers and tokens. wait_seconds (up to ${MAX_WAIT_SEC}) holds the call until the run ends.`,
    inputSchema: { type: "object", properties: { run: runArg, wait_seconds: { type: "integer", minimum: 0, maximum: MAX_WAIT_SEC } } },
    annotations: { readOnlyHint: true },
    call: async (a, ctx) => {
      const run = openRun(ctx.settings.runsDir, optString(a.run) ?? "latest");
      const wait = Math.min(Number(a.wait_seconds ?? 0) || 0, MAX_WAIT_SEC);
      return wait > 0 ? waitFor(run, wait) : runStatus(run);
    },
  },
  {
    name: "swarm_result",
    title: "Run result",
    description: "Handoff bundle of a finished run: status, changed files, patch, answer, check results, open review faults, evidence ledger and merge commands.",
    inputSchema: { type: "object", properties: { run: runArg, include_patch: { type: "boolean", description: "Default true." } } },
    annotations: { readOnlyHint: true },
    call: async (a, ctx) => buildHandoff(openRun(ctx.settings.runsDir, optString(a.run) ?? "latest"), a.include_patch !== false),
  },
  {
    name: "swarm_apply",
    title: "Deliver a verified run",
    description:
      "Deliver a met run. Name the run by its full id and one destination: branch (new branch from the commit the run started from; the checkout is not touched), working_tree (change the files in the folder), or export (write the patch to a file for reading; delivers nothing). check builds and verifies without delivering. reverify applies to a target that moved since the run, after running the approved checks again.",
    inputSchema: {
      type: "object",
      properties: { run: exactRun, branch: str, working_tree: { type: "boolean" }, export: str, base: str, to: str, check: { type: "boolean" }, reverify: { type: "boolean" } },
      required: ["run"],
    },
    annotations: { destructiveHint: false },
    call: async (a, ctx) =>
      applyRun(openRunExact(ctx.settings.runsDir, optString(a.run), "apply"), {
        to: optString(a.to) && resolve(ctx.cwd, String(a.to)),
        branch: optString(a.branch),
        workingTree: a.working_tree === true,
        export: optString(a.export) && resolve(ctx.cwd, String(a.export)),
        base: optString(a.base),
        check: a.check === true,
        reverify: a.reverify === true,
        timeoutSec: ctx.settings.commandTimeout,
      }),
  },
  {
    name: "swarm_cancel",
    title: "Cancel a run",
    description: "Stop a background run and remove its sandbox containers. Returns once the run has stopped, or says what still needs cleaning up.",
    inputSchema: { type: "object", properties: { run: exactRun }, required: ["run"] },
    call: async (a, ctx) => cancelRun(openRunExact(ctx.settings.runsDir, optString(a.run), "cancel")),
  },
  {
    name: "swarm_runs",
    title: "List runs",
    description: "Past and current runs, newest last.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
    call: async (_a, ctx) => ({
      runs: listRuns(ctx.settings.runsDir).map((id) => {
        const run = openRun(ctx.settings.runsDir, id);
        const r = readJson<RunReport>(run.path("report.json"));
        return { run: id, state: runStatus(run).state, status: r?.status, task: r?.ask.split("\n")[0].slice(0, 120) };
      }),
    }),
  },
];

export class McpServer {
  private readonly ctx: Context;
  private legacyVersion: string | undefined;

  constructor(settings: Settings, cwd = process.cwd()) {
    this.ctx = { settings: { ...settings, runsDir: resolve(cwd, settings.runsDir) }, cwd };
  }

  /** Handle one parsed JSON-RPC message. Returns the response, or undefined for notifications. */
  async handle(msg: Json): Promise<Json | undefined> {
    const id = msg.id as string | number | undefined;
    const method = typeof msg.method === "string" ? msg.method : undefined;
    if (msg.jsonrpc !== "2.0" || !method) return id === undefined ? undefined : error(id, -32600, "Invalid request");
    if (id === undefined) return undefined; // notifications: initialized, cancelled, ...
    const params = (msg.params ?? {}) as Json;
    const meta = (params._meta ?? {}) as Json;
    const requested = meta["io.modelcontextprotocol/protocolVersion"];
    if (typeof requested === "string" && !SUPPORTED_VERSIONS.includes(requested)) {
      return error(id, -32022, "Unsupported protocol version", { supported: SUPPORTED_VERSIONS, requested });
    }
    const modern = typeof requested === "string" || this.legacyVersion === undefined;
    try {
      switch (method) {
        case "server/discover":
          return ok(id, {
            supportedVersions: SUPPORTED_VERSIONS,
            capabilities: { tools: {} },
            instructions: INSTRUCTIONS,
            ttlMs: TTL_MS,
            cacheScope: "public",
          }, true);
        case "initialize": {
          const asked = String(params.protocolVersion ?? "");
          this.legacyVersion = SUPPORTED_VERSIONS.includes(asked) ? asked : SUPPORTED_VERSIONS[1];
          return ok(id, { protocolVersion: this.legacyVersion, capabilities: { tools: {} }, serverInfo: SERVER_INFO, instructions: INSTRUCTIONS }, false);
        }
        case "ping":
          return ok(id, {}, modern);
        case "tools/list":
          return ok(
            id,
            { tools: TOOLS.map(({ call: _call, ...t }) => t), ...(modern ? { ttlMs: TTL_MS, cacheScope: "public" } : {}) },
            modern,
          );
        case "tools/call": {
          const tool = TOOLS.find((t) => t.name === params.name);
          if (!tool) return error(id, -32602, `Unknown tool: ${String(params.name)}`);
          return ok(id, await this.callTool(tool, (params.arguments ?? {}) as Json), modern);
        }
        default:
          return error(id, -32601, `Method not found: ${method}`);
      }
    } catch (err) {
      return error(id, -32603, err instanceof Error ? err.message : String(err));
    }
  }

  private async callTool(tool: Tool, args: Json): Promise<Json> {
    try {
      const value = await tool.call(args, this.ctx);
      return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }], structuredContent: value as Json, isError: false };
    } catch (err) {
      const e = asSwarmError(err);
      return { content: [{ type: "text", text: `${e.message}\nfix: ${e.fix}` }], structuredContent: e.toJSON(), isError: true };
    }
  }
}

/** Serve on stdin/stdout until stdin closes. Progress and logs go to stderr. */
export async function serveStdio(settings: Settings): Promise<void> {
  const server = new McpServer(settings);
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const pending = new Set<Promise<void>>();
  for await (const line of rl) {
    if (!line.trim()) continue;
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      write(error(null, -32700, "Parse error"));
      continue;
    }
    const batch = Array.isArray(msg) ? msg : [msg];
    for (const m of batch) {
      const p = server.handle(m as Json).then((res) => {
        if (res) write(res);
      });
      pending.add(p);
      void p.finally(() => pending.delete(p));
    }
  }
  await Promise.all(pending);
}

function write(msg: Json): void {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

function ok(id: string | number, result: Json, modern: boolean): Json {
  return { jsonrpc: "2.0", id, result: modern ? { resultType: "complete", ...result, _meta: { "io.modelcontextprotocol/serverInfo": SERVER_INFO } } : result };
}

function error(id: string | number | null, code: number, message: string, data?: unknown): Json {
  return { jsonrpc: "2.0", id, error: { code, message, ...(data === undefined ? {} : { data }) } };
}

function optString(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

const FLAG: Record<string, string> = {
  provider: "provider",
  model: "model",
  base_url: "base-url",
  tokens: "tokens",
  minutes: "minutes",
  workers: "workers",
  attempts: "attempts",
  rounds: "rounds",
  steps: "steps",
  reviewers: "reviewers",
  sandbox: "sandbox",
  mode: "mode",
};

function flagsFor(opts: unknown): string[] {
  const out: string[] = [];
  if (!opts || typeof opts !== "object") return out;
  for (const [k, v] of Object.entries(opts as Json)) {
    if (k === "network" || k === "local_only") {
      if (v === true) out.push(k === "network" ? "--network" : "--local-only");
    } else if (FLAG[k] && v !== undefined && v !== null) out.push(`--${FLAG[k]}`, String(v));
  }
  return out;
}

function merge(base: Settings, opts: unknown): Settings {
  const o = (opts ?? {}) as Json;
  const flags: Partial<Settings> = {};
  if (o.provider) flags.provider = o.provider as Settings["provider"];
  if (o.model) flags.model = String(o.model);
  if (o.base_url) flags.baseUrl = String(o.base_url);
  for (const k of ["tokens", "minutes", "workers", "rounds", "steps", "reviewers", "attempts"] as const) if (o[k] !== undefined) flags[k] = Number(o[k]);
  if (o.network !== undefined) flags.network = Boolean(o.network);
  if (o.sandbox) flags.sandbox = o.sandbox as Settings["sandbox"];
  if (o.mode) flags.mode = o.mode as Settings["mode"];
  if (o.local_only !== undefined) flags.localOnly = Boolean(o.local_only);
  return loadSettings({ ...base, ...flags });
}

/** Settings the server itself was started with that change what a run may reach. The child must match them or the grant check refuses. */
function authorityFlags(s: Settings): string[] {
  const out = ["--mode", s.mode, "--sandbox", s.sandbox];
  if (s.mcp) out.push("--mcp");
  if (s.network) out.push("--network");
  if (s.localOnly) out.push("--local-only");
  if (s.otlp) out.push("--otlp", s.otlp);
  for (const e of s.allowEffects) out.push("--allow-effect", e);
  for (const p of s.protect) out.push("--protect", p);
  if (s.provider) out.push("--provider", s.provider);
  if (s.model) out.push("--model", s.model);
  if (s.baseUrl) out.push("--base-url", s.baseUrl);
  if (s.reviewProvider) out.push("--review-provider", s.reviewProvider);
  if (s.reviewModel) out.push("--review-model", s.reviewModel);
  if (s.reviewBaseUrl) out.push("--review-base-url", s.reviewBaseUrl);
  if (s.image) out.push("--image", s.image);
  return out;
}

function resolveTarget(ctx: Context, target: string): string {
  return /^(https?:\/\/|git@)/.test(target) || target === "none" || target.endsWith(".git") ? target : resolve(ctx.cwd, target);
}

function writeInput(s: Settings, kind: string, value: unknown): string {
  const dir = resolve(s.runsDir, "inputs");
  mkdirSync(dir, { recursive: true });
  const file = resolve(dir, `${kind}-${randomBytes(4).toString("hex")}.json`);
  writeFileSync(file, JSON.stringify(value, null, 2) + "\n");
  return file;
}
