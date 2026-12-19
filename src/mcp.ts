import { mkdirSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { applyRun } from "./apply.js";
import { cancelRun, runStatus, startDetached, waitFor } from "./background.js";
import { loadSettings, type Settings } from "./config.js";
import { asSwarmError } from "./errors.js";
import { buildHandoff } from "./handoff.js";
import { runSwarm } from "./run.js";
import { listRuns, openRun, readJson } from "./runlog.js";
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
Flow: swarm_plan (optional, to review or edit the objective and subtasks) -> swarm_start -> swarm_status with wait_seconds until state is done -> swarm_result -> swarm_apply with a branch name to merge back.
Pass your own subtasks to swarm_start to delegate a split you already made. Runs never change the target folder; only swarm_apply does.`;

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
    name: "swarm_plan",
    title: "Plan a task",
    description: "Turn a task into a measurable objective and a subtask plan, without running workers. Edit the result and pass it to swarm_start.",
    inputSchema: {
      type: "object",
      properties: { task: str, target: { type: "string", description: "Folder, file, URL, git URL or none. Default: current folder." }, options },
      required: ["task"],
    },
    annotations: { readOnlyHint: true },
    call: async (a, ctx) => {
      const report = await runSwarm({
        ask: String(a.task),
        target: optString(a.target),
        settings: merge(ctx.settings, a.options),
        planOnly: true,
        confirm: async () => true,
      });
      return {
        run: report.run,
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
      "Start a run in the background and return its id at once. Give a task, or an objective from swarm_plan. Give subtasks to use your own split instead of the planner; swarm-it still orders them into waves and keeps writers on separate files.",
    inputSchema: {
      type: "object",
      properties: { task: str, target: { type: "string", description: "Default: current folder." }, objective: objectiveSchema, subtasks: { type: "array", items: subtaskSchema, minItems: 1 }, options },
    },
    call: async (a, ctx) => {
      const s = merge(ctx.settings, a.options);
      const argv = flagsFor(a.options);
      argv.push("--runs-dir", s.runsDir);
      if (a.objective !== undefined) argv.push("--objective", writeInput(s, "objective", { objective: a.objective }));
      if (a.subtasks !== undefined) argv.push("--subtasks", writeInput(s, "subtasks", { subtasks: a.subtasks }));
      const task = optString(a.task);
      if (!task && a.objective === undefined) throw new Error("Give a task or an objective.");
      argv.push("--", task ?? "", optString(a.target) ?? ".");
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
    title: "Merge a run back",
    description:
      "Apply a run's patch. With branch, commit it on a new branch that starts at the commit the run started from, without touching the checkout. Without branch, change the working tree. check does a dry run.",
    inputSchema: { type: "object", properties: { run: runArg, branch: str, base: str, to: str, check: { type: "boolean" } } },
    annotations: { destructiveHint: false },
    call: async (a, ctx) =>
      applyRun(openRun(ctx.settings.runsDir, optString(a.run) ?? "latest"), {
        to: optString(a.to) && resolve(ctx.cwd, String(a.to)),
        branch: optString(a.branch),
        base: optString(a.base),
        check: a.check === true,
      }),
  },
  {
    name: "swarm_cancel",
    title: "Cancel a run",
    description: "Stop a background run and remove its sandbox containers.",
    inputSchema: { type: "object", properties: { run: { type: "string" } }, required: ["run"] },
    call: async (a, ctx) => cancelRun(openRun(ctx.settings.runsDir, String(a.run))),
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
};

function flagsFor(opts: unknown): string[] {
  const out: string[] = [];
  if (!opts || typeof opts !== "object") return out;
  for (const [k, v] of Object.entries(opts as Json)) {
    if (k === "network") {
      if (v === true) out.push("--network");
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
  return loadSettings({ ...base, ...flags });
}

function writeInput(s: Settings, kind: string, value: unknown): string {
  const dir = resolve(s.runsDir, "inputs");
  mkdirSync(dir, { recursive: true });
  const file = resolve(dir, `${kind}-${randomBytes(4).toString("hex")}.json`);
  writeFileSync(file, JSON.stringify(value, null, 2) + "\n");
  return file;
}
