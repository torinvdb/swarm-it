import { readFileSync } from "node:fs";
import { SwarmError } from "./errors.js";
import { arr, extractJson, obj, optStr, str } from "./json.js";
import { callModel, type Meter } from "./meter.js";
import { FIXUP_SYSTEM, PLANNER_SYSTEM, rolesPrompt } from "./prompts.js";
import type { Provider } from "./providers/types.js";
import type { RunLog } from "./runlog.js";
import type { WidthAdvice } from "./stats.js";
import type { Budget, CheckResult, Fault, Objective, Obligation, Plan, Subtask } from "./types.js";

/** Rough floor of tokens one worker needs to do anything useful. Caps width on small budgets. */
export const TOKENS_PER_WORKER = 60_000;
const MAX_SUBTASKS = 8;

export async function planSubtasks(objective: Objective, inventory: string, provider: Provider, meter: Meter, log: RunLog, roles: RoleInfo[] = []): Promise<Subtask[]> {
  const content = [
    `GOAL: ${objective.goal}`,
    `END STATE: ${objective.endState}`,
    `CHECKS:\n${objective.checks.map((c) => `- ${c.id}: ${c.description}`).join("\n")}`,
    `WORKSPACE FILES:\n${inventory}`,
  ].join("\n\n");
  const text = await callModel(provider, meter, log, { role: "planner", system: PLANNER_SYSTEM + rolesPrompt(roles), messages: [{ role: "user", content }], maxTokens: 8000 }, "planner");
  return modelSubtasks(text, roles);
}

export async function planFixups(
  objective: Objective,
  inventory: string,
  checks: CheckResult[],
  faults: Fault[],
  provider: Provider,
  meter: Meter,
  log: RunLog,
  roles: RoleInfo[] = [],
  open: Obligation[] = [],
): Promise<Subtask[]> {
  const failed = checks.filter((c) => c.status !== "pass");
  const content = [
    `GOAL: ${objective.goal}`,
    `END STATE: ${objective.endState}`,
    failed.length ? `FAILED CHECKS:\n${failed.map((c) => `- ${c.id} ${c.status}${c.command ? ` ($ ${c.command}) exit ${c.exitCode ?? "n/a"}` : ""}${c.reason ? ` ${c.reason}` : ""}\n${c.output.slice(-2000)}`).join("\n")}` : "",
    open.length ? `UNMET OBLIGATIONS (each needs a subtask that lists its id in "resolves"):\n${open.map((o) => `- ${o.subtask} (${o.mode}): ${o.title}. ${o.detail}`).join("\n")}` : "",
    faults.length ? `REVIEW FAULTS:\n${faults.map(formatFault).join("\n")}` : "",
    `WORKSPACE FILES:\n${inventory}`,
  ]
    .filter(Boolean)
    .join("\n\n");
  const text = await callModel(provider, meter, log, { role: "planner", system: FIXUP_SYSTEM + rolesPrompt(roles), messages: [{ role: "user", content }], maxTokens: 8000 }, "fixup");
  return assignObligations(modelSubtasks(text, roles), open);
}

function modelSubtasks(text: string, roles: RoleInfo[]): Subtask[] {
  try {
    return parseSubtasks(extractJson(text), roles);
  } catch (err) {
    if (err instanceof SwarmError) throw err;
    throw new SwarmError("provider_output", `The planner returned an invalid plan: ${(err as Error).message}.`, "Retry, or pass your own split with --subtasks.");
  }
}

/**
 * Every open obligation needs a named replacement. The planner can say which subtask resolves which;
 * the rest go to the first write subtask whose scope covers the old scope, else the first write subtask.
 */
export function assignObligations(fixups: Subtask[], open: Obligation[]): Subtask[] {
  const writers = fixups.filter((t) => t.mode === "write");
  const readers = fixups.filter((t) => t.mode === "read");
  for (const o of open) {
    if (fixups.some((t) => t.resolves?.includes(o.subtask))) continue;
    const pool = o.mode === "write" ? writers : readers.length ? readers : writers;
    const pick = pool[0];
    if (pick) pick.resolves = [...(pick.resolves ?? []), o.subtask];
  }
  return fixups;
}

/** Read subtasks a harness wrote: {"subtasks": [...]} or a bare array, same fields the planner returns. */
export function loadSubtasks(file: string, roles?: RoleInfo[]): Subtask[] {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    throw new SwarmError("usage", `Cannot read subtasks from ${file}: ${(err as Error).message}`, 'Pass a JSON file like {"subtasks": [{"id": "a", "title": "...", "instructions": "...", "mode": "write", "scope": ["src/a"]}]}.');
  }
  try {
    const subtasks = parseSubtasks(Array.isArray(value) ? { subtasks: value } : value, roles ?? []);
    if (subtasks.length === 0) throw new Error("no subtasks");
    return subtasks;
  } catch (err) {
    throw new SwarmError("usage", `Bad subtasks in ${file}: ${(err as Error).message}`, "Each subtask needs title and instructions. mode is read or write, scope and depends_on are lists.");
  }
}

export function formatFault(f: Fault): string {
  const where = [f.file, f.line].filter((x) => x !== undefined && x !== null).join(":");
  return `- [${f.severity}]${f.check ? ` ${f.check}` : ""}${where ? ` ${where}` : ""}: ${f.claim} Evidence: ${f.evidence} Fix: ${f.fix}`;
}

export interface RoleInfo {
  name: string;
  description: string;
}

/** Subtask ids become folder names and event keys, so they are kept short and plain. */
export const SUBTASK_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;

/**
 * Parse and validate subtasks. Invalid plans are rejected before any worker directory exists:
 * unsafe or duplicate ids, unknown or self dependencies, and roles the project does not define.
 * An unknown role is an error, not a fallback, so a made-up role never runs with general permissions.
 */
export function parseSubtasks(value: unknown, roles?: RoleInfo[]): Subtask[] {
  const o = obj(value, "plan");
  const raw = arr(o.subtasks, "subtasks");
  if (raw.length > MAX_SUBTASKS) throw new Error(`${raw.length} subtasks; at most ${MAX_SUBTASKS}`);
  const seen = new Set<string>();
  const subtasks = raw.map((item, i) => {
    const s = obj(item, `subtasks[${i}]`);
    const id = (optStr(s.id, `subtasks[${i}].id`) ?? `s${i + 1}`).trim() || `s${i + 1}`;
    if (!SUBTASK_ID.test(id)) throw new Error(`subtask id "${id}" must be letters, digits, - or _ (at most 32)`);
    if (seen.has(id.toLowerCase())) throw new Error(`duplicate subtask id "${id}"`);
    seen.add(id.toLowerCase());
    const roleName = typeof s.role === "string" && s.role.trim() ? s.role.trim() : undefined;
    if (roleName && roles && !roles.some((r) => r.name === roleName)) {
      throw new Error(`unknown role "${roleName}"${roles.length ? `; roles are ${roles.map((r) => r.name).join(", ")}` : "; no roles are defined in .swarm-it/roles"}`);
    }
    const resolves = stringList(s.resolves);
    return {
      id,
      ...(roleName ? { role: roleName } : {}),
      title: str(s.title, `subtasks[${i}].title`),
      instructions: str(s.instructions, `subtasks[${i}].instructions`),
      mode: s.mode === "write" ? "write" : "read",
      scope: stringList(s.scope),
      dependsOn: stringList(s.depends_on ?? s.dependsOn),
      ...(resolves.length ? { resolves } : {}),
    } satisfies Subtask;
  });
  const ids = new Set(subtasks.map((s) => s.id));
  for (const s of subtasks) {
    for (const d of s.dependsOn) {
      if (d === s.id) throw new Error(`subtask ${s.id} depends on itself`);
      if (!ids.has(d)) throw new Error(`subtask ${s.id} depends on unknown subtask "${d}"`);
    }
  }
  return subtasks;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string" && v.trim() !== "").map((v) => v.trim()) : [];
}

/**
 * Swarm or not. The model proposes subtasks; this code decides, using rules from published results:
 * parallel agents help when parts are independent and hurt on sequential work, and parallel writers
 * conflict unless their files are disjoint. Past runs are shown as advice and never change the route:
 * they pool different tasks, models and checks, so a few wins prove little.
 */
export function decide(subtasks: Subtask[], budget: Budget, advice?: WidthAdvice, remainingTokens = budget.tokens): Plan {
  const waves = layer(subtasks);
  const maxWave = waves === undefined ? 1 : Math.max(...waves.map((w) => w.length));
  const budgetWidth = Math.max(1, Math.floor(remainingTokens / TOKENS_PER_WORKER));
  const note = advice ? ` History (advice only): ${advice.detail}.` : "";
  const single = (reason: string): Plan => ({ ...oneWorker(subtasks, waves), reason: reason + note, widthBasis: "rule" });

  if (subtasks.length <= 1) return single("The planner found one subtask.");
  if (waves === undefined) return single("Subtask dependencies form a cycle, so they run as one chain.");
  if (maxWave < 2) return single("Every subtask depends on the one before it. Sequential work does worse when split across agents.");

  const caps: [number, string][] = [
    [maxWave, `${maxWave} subtasks can run at once`],
    [budget.maxWorkers, `--workers is ${budget.maxWorkers}`],
    [budgetWidth, `the remaining ${remainingTokens.toLocaleString("en-US")} tokens cover about ${budgetWidth} workers`],
  ];
  const [width, why] = caps.reduce((a, b) => (b[0] < a[0] ? b : a));
  if (width < 2) return single(`Only one worker fits: ${why}.`);
  return {
    mode: "swarm",
    reason: `${maxWave} independent subtasks. Width ${width} because ${why}.${note}`,
    width,
    widthBasis: "rule",
    waves,
    checklist: [],
  };
}

/** One agent, whatever the subtasks look like. Used by --mode single and verify. Scope rules as in decide(). */
export function singlePlan(subtasks: Subtask[], reason: string): Plan {
  return { ...oneWorker(subtasks, layer(subtasks)), reason, widthBasis: "rule" };
}

/**
 * One worker at a time. Subtasks that share a role (or have none) merge into one agent whose write
 * scope is the union of theirs, so falling back never widens what an agent may touch. Subtasks with
 * different roles stay separate and run one after another under their own roles.
 */
function oneWorker(subtasks: Subtask[], waves: Subtask[][] | undefined): Omit<Plan, "reason" | "widthBasis"> {
  const roles = new Set(subtasks.map((t) => t.role ?? ""));
  if (subtasks.length > 1 && roles.size > 1) {
    const order = waves ? waves.flat() : subtasks;
    return { mode: "single", width: 1, waves: order.map((t) => [t]), checklist: subtasks };
  }
  return { mode: "single", width: 1, waves: [[mergeIntoOne(subtasks)]], checklist: subtasks };
}

/**
 * Order subtasks into waves. A subtask goes in the first wave after all its dependencies
 * where no other write subtask in that wave touches overlapping paths.
 * Returns undefined on a dependency cycle.
 */
export function layer(subtasks: Subtask[]): Subtask[][] | undefined {
  const byId = new Map(subtasks.map((s) => [s.id, s]));
  const order: Subtask[] = [];
  const state = new Map<string, "visiting" | "done">();
  const visit = (s: Subtask): boolean => {
    const st = state.get(s.id);
    if (st === "done") return true;
    if (st === "visiting") return false;
    state.set(s.id, "visiting");
    for (const d of s.dependsOn) {
      const dep = byId.get(d);
      if (dep && !visit(dep)) return false;
    }
    state.set(s.id, "done");
    order.push(s);
    return true;
  };
  for (const s of subtasks) if (!visit(s)) return undefined;

  const waveOf = new Map<string, number>();
  const waves: Subtask[][] = [];
  for (const s of order) {
    let w = Math.max(0, ...s.dependsOn.map((d) => (waveOf.get(d) ?? -1) + 1));
    while (waves[w]?.some((other) => writeConflict(s, other))) w++;
    (waves[w] ??= []).push(s);
    waveOf.set(s.id, w);
  }
  return waves.filter((w) => w && w.length > 0);
}

export function writeConflict(a: Subtask, b: Subtask): boolean {
  if (a.mode !== "write" || b.mode !== "write") return false;
  if (a.scope.length === 0 || b.scope.length === 0) return true;
  const norm = (p: string) => p.replace(/^\.\//, "").replace(/\/+$/, "");
  return a.scope.some((x) =>
    b.scope.some((y) => {
      const p = norm(x);
      const q = norm(y);
      return p === "" || q === "" || p === "." || q === "." || p === q || p.startsWith(q + "/") || q.startsWith(p + "/");
    }),
  );
}

function mergeIntoOne(subtasks: Subtask[]): Subtask {
  if (subtasks.length === 1) return { ...subtasks[0], dependsOn: [] };
  const writers = subtasks.filter((s) => s.mode === "write");
  // Union of write scopes. One unscoped writer means the whole workspace was already allowed.
  const scope = writers.some((w) => w.scope.length === 0) ? [] : [...new Set(writers.flatMap((w) => w.scope))];
  const role = subtasks[0]?.role;
  return {
    id: "main",
    title: "Complete the objective",
    instructions: subtasks.length
      ? "Work through the steps listed below in order, then verify the end state."
      : "Complete the objective, then verify the end state.",
    mode: subtasks.length === 0 || writers.length > 0 ? "write" : "read",
    scope: subtasks.length === 0 ? [] : scope,
    dependsOn: [],
    ...(role ? { role } : {}),
    resolves: [...new Set(subtasks.flatMap((s) => s.resolves ?? []))],
  };
}
