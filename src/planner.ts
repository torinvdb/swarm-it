import { readFileSync } from "node:fs";
import { SwarmError } from "./errors.js";
import { arr, extractJson, obj, optStr, str } from "./json.js";
import { callModel, type Meter } from "./meter.js";
import { FIXUP_SYSTEM, PLANNER_SYSTEM, rolesPrompt } from "./prompts.js";
import type { Provider } from "./providers/types.js";
import type { RunLog } from "./runlog.js";
import type { WidthAdvice } from "./stats.js";
import type { Budget, CheckResult, Fault, Objective, Plan, Subtask } from "./types.js";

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
  return parseSubtasks(extractJson(text), roles);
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
): Promise<Subtask[]> {
  const failed = checks.filter((c) => c.status === "fail");
  const content = [
    `GOAL: ${objective.goal}`,
    `END STATE: ${objective.endState}`,
    failed.length ? `FAILED CHECKS:\n${failed.map((c) => `- ${c.id} ($ ${c.command}) exit ${c.exitCode}\n${c.output.slice(-2000)}`).join("\n")}` : "",
    faults.length ? `REVIEW FAULTS:\n${faults.map(formatFault).join("\n")}` : "",
    `WORKSPACE FILES:\n${inventory}`,
  ]
    .filter(Boolean)
    .join("\n\n");
  const text = await callModel(provider, meter, log, { role: "planner", system: FIXUP_SYSTEM + rolesPrompt(roles), messages: [{ role: "user", content }], maxTokens: 8000 }, "fixup");
  return parseSubtasks(extractJson(text), roles);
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
    const raw = Array.isArray(value) ? value : (value as { subtasks?: unknown })?.subtasks;
    for (const t of Array.isArray(raw) ? raw : []) {
      const role = (t as { role?: unknown })?.role;
      if (typeof role === "string" && role && !roles?.some((r) => r.name === role)) {
        throw new Error(`unknown role "${role}"${roles?.length ? `; roles are ${roles.map((r) => r.name).join(", ")}` : "; no roles are defined in .swarm-it/roles"}`);
      }
    }
    const subtasks = parseSubtasks(Array.isArray(value) ? { subtasks: value } : value, roles);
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

/** Parse subtasks. A role that is not in `roles` is dropped, so a made-up role falls back to a general agent. */
export function parseSubtasks(value: unknown, roles?: RoleInfo[]): Subtask[] {
  const o = obj(value, "plan");
  const seen = new Set<string>();
  const subtasks = arr(o.subtasks, "subtasks")
    .slice(0, MAX_SUBTASKS)
    .map((raw, i) => {
      const s = obj(raw, `subtasks[${i}]`);
      let id = (optStr(s.id, `subtasks[${i}].id`) ?? `s${i + 1}`).trim() || `s${i + 1}`;
      while (seen.has(id)) id = `${id}x`;
      seen.add(id);
      const role = typeof s.role === "string" && s.role.trim() && (!roles || roles.some((r) => r.name === s.role)) ? s.role.trim() : undefined;
      return {
        id,
        ...(role ? { role } : {}),
        title: str(s.title, `subtasks[${i}].title`),
        instructions: str(s.instructions, `subtasks[${i}].instructions`),
        mode: s.mode === "write" ? "write" : "read",
        scope: stringList(s.scope),
        dependsOn: stringList(s.depends_on ?? s.dependsOn),
      } satisfies Subtask;
    });
  for (const s of subtasks) s.dependsOn = s.dependsOn.filter((d) => seen.has(d) && d !== s.id);
  return subtasks;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string" && v.trim() !== "").map((v) => v.trim()) : [];
}

/**
 * Swarm or not. The model proposes subtasks; this code decides, using rules from published results:
 * parallel agents help when parts are independent and hurt on sequential work, and parallel writers
 * conflict unless their files are disjoint.
 */
export function decide(subtasks: Subtask[], budget: Budget, measured?: WidthAdvice): Plan {
  const waves = layer(subtasks);
  const maxWave = waves === undefined ? 1 : Math.max(...waves.map((w) => w.length));
  const budgetWidth = Math.max(1, Math.floor(budget.tokens / TOKENS_PER_WORKER));
  const single = (reason: string, basis: Plan["widthBasis"] = "rule"): Plan => ({
    mode: "single",
    reason,
    width: 1,
    widthBasis: basis,
    waves: [[mergeIntoOne(subtasks)]],
    checklist: subtasks,
  });

  if (subtasks.length <= 1) return single("The planner found one subtask.");
  if (waves === undefined) return single("Subtask dependencies form a cycle, so they run as one chain.");
  if (maxWave < 2) return single("Every subtask depends on the one before it. Sequential work does worse when split across agents.");
  if (measured && measured.width <= 1) return single(`Past runs favour one agent: ${measured.detail}.`, "measured");

  const caps: [number, string][] = [
    [maxWave, `${maxWave} subtasks can run at once`],
    [budget.maxWorkers, `--workers is ${budget.maxWorkers}`],
    [budgetWidth, `the token budget covers about ${budgetWidth} workers`],
  ];
  if (measured) caps.push([measured.width, measured.detail]);
  const [width, why] = caps.reduce((a, b) => (b[0] < a[0] ? b : a));
  if (width < 2) return single(`Only one worker fits: ${why}.`);
  return {
    mode: "swarm",
    reason: `${maxWave} independent subtasks. Width ${width} because ${why}.`,
    width,
    widthBasis: measured && measured.width === width ? "measured" : "rule",
    waves,
    checklist: [],
  };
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
  if (subtasks.length === 1) return { ...subtasks[0], scope: [], dependsOn: [] };
  return {
    id: "main",
    title: "Complete the objective",
    instructions: subtasks.length
      ? "Work through the steps listed below in order, then verify the end state."
      : "Complete the objective, then verify the end state.",
    mode: subtasks.length === 0 || subtasks.some((s) => s.mode === "write") ? "write" : "read",
    scope: [],
    dependsOn: [],
  };
}
