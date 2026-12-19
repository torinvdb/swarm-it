import { readFileSync } from "node:fs";
import { SwarmError } from "./errors.js";
import { arr, extractJson, obj, optStr, str } from "./json.js";
import { callModel, type Meter } from "./meter.js";
import { OBJECTIVE_SYSTEM } from "./prompts.js";
import type { Provider } from "./providers/types.js";
import type { RunLog } from "./runlog.js";
import type { Budget, Check, Objective } from "./types.js";

/** Objective pre-hook: rewrite any ask into a SMART objective with checks and a budget. */
export async function makeObjective(
  ask: string,
  inventory: string,
  budget: Budget,
  canRun: boolean,
  provider: Provider,
  meter: Meter,
  log: RunLog,
): Promise<Objective> {
  const content = [
    `REQUEST:\n${ask}\n`,
    `COMMANDS: ${canRun ? "checks with a command will run in the sandbox" : "no sandbox, so command checks will be skipped; prefer checks a reviewer can judge"}`,
    `WORKSPACE FILES:\n${inventory}`,
  ].join("\n\n");
  const text = await callModel(provider, meter, log, { role: "objective", system: OBJECTIVE_SYSTEM, messages: [{ role: "user", content }], maxTokens: 4000 }, "objective");
  return parseObjective(extractJson(text), budget);
}

export function parseObjective(value: unknown, budget: Budget): Objective {
  const o = obj(value, "objective");
  const checks: Check[] = arr(o.checks, "checks").map((raw, i) => {
    const c = obj(raw, `checks[${i}]`);
    const command = optStr(c.command, `checks[${i}].command`)?.trim();
    const id = optStr(c.id, `checks[${i}].id`) || `c${i + 1}`;
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/.test(id)) throw new SwarmError("provider_output", `Check id "${id}" is not a short identifier.`, "Use letters, digits, - and _.");
    return {
      id,
      description: str(c.description, `checks[${i}].description`),
      ...(command ? { command } : {}),
      ...(c.required === false ? { required: false } : {}),
    };
  });
  if (new Set(checks.map((c) => c.id.toLowerCase())).size !== checks.length) {
    throw new SwarmError("provider_output", "Two checks share an id.", "Give every check its own id.");
  }
  if (checks.length === 0) {
    throw new SwarmError("provider_output", "The objective has no checks, so it is not measurable.", "Retry, or write the objective yourself and pass it with --objective.");
  }
  return {
    goal: str(o.goal, "goal"),
    endState: str(o.end_state ?? o.endState, "end_state"),
    checks: checks.slice(0, 5),
    assumptions: strings(o.assumptions),
    outOfScope: strings(o.out_of_scope ?? o.outOfScope),
    budget,
  };
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string" && v.trim() !== "") : [];
}

/** Load a hand-written or edited objective file. The budget always comes from settings. */
export function loadObjective(path: string, budget: Budget): Objective {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    throw new SwarmError("usage", `Cannot read objective file ${path}: ${(err as Error).message}`, "Pass a JSON file made by `swarm-it plan --json`.");
  }
  const o = obj(raw, "objective file");
  return parseObjective(o.objective ?? o, budget);
}

export function renderObjective(o: Objective): string {
  const lines = [
    `Goal:       ${o.goal}`,
    `End state:  ${o.endState}`,
    "Checks:",
    ...o.checks.map((c) => `  ${c.id}  ${c.description}${c.command ? `\n      $ ${c.command}${c.required === false ? "  (optional)" : "  (required)"}` : "  (reviewed only, cannot verify)"}`),
  ];
  if (o.assumptions.length) lines.push("Assumptions:", ...o.assumptions.map((a) => `  - ${a}`));
  if (o.outOfScope.length) lines.push("Out of scope:", ...o.outOfScope.map((a) => `  - ${a}`));
  lines.push(
    `Budget:     ${o.budget.tokens.toLocaleString("en-US")} tokens, ${o.budget.minutes} min, up to ${o.budget.maxWorkers} workers, ${o.budget.maxRounds} rounds`,
  );
  return lines.join("\n");
}
