import { existsSync, readFileSync } from "node:fs";
import { SwarmError } from "./errors.js";
import { sha256 } from "./manifest.js";
import { writeAtomic, type RunLog } from "./runlog.js";
import type { Settings } from "./config.js";
import type { Budget, Objective, Plan, Subtask } from "./types.js";

/**
 * A plan the person approved. `swarm-it run --plan <id>` and MCP swarm_start {plan_id} execute it as is:
 * no new objective or planner calls. Anything material that changed since (the target's files, the
 * plan file, the budget, the routes or the powers) is refused until the person plans again.
 */
export const APPROVAL_FORMAT = "swarm-it.approval/1";

export interface Capabilities {
  mode: Settings["mode"];
  sandbox: Settings["sandbox"];
  image: string;
  network: boolean;
  mcp: boolean;
  allowEffects: string[];
  localOnly: boolean;
  reviewers: number;
  attempts: number;
  steps: number;
  protect: string[];
  /** Hash of the route list the person approved. */
  grant: string;
}

export interface Approval {
  format: typeof APPROVAL_FORMAT;
  run: string;
  ask: string;
  target: string;
  objective: Objective;
  subtasks: Subtask[];
  plan: Plan;
  snapshotTree: string;
  budget: Budget;
  capabilities: Capabilities;
  digest: string;
}

export function capabilitiesOf(s: Settings, grant: string): Capabilities {
  return {
    mode: s.mode,
    sandbox: s.sandbox,
    image: s.image,
    network: s.network,
    mcp: s.mcp,
    allowEffects: [...s.allowEffects].sort(),
    localOnly: s.localOnly,
    reviewers: s.reviewers,
    attempts: s.attempts,
    steps: s.steps,
    protect: [...s.protect].sort(),
    grant,
  };
}

export function budgetOf(s: Settings): Budget {
  return { tokens: s.tokens, minutes: s.minutes, maxWorkers: s.workers, maxRounds: s.rounds };
}

export function writeApproval(run: RunLog, body: Omit<Approval, "digest" | "format">): Approval {
  const full = { format: APPROVAL_FORMAT, ...body } as Omit<Approval, "digest">;
  const approval: Approval = { ...full, digest: sha256(JSON.stringify(full)) };
  writeAtomic(run.path("approval.json"), JSON.stringify(approval, null, 2) + "\n");
  return approval;
}

export function readApproval(run: RunLog): Approval {
  const file = run.path("approval.json");
  if (!existsSync(file)) throw new SwarmError("not_found", `Run ${run.id} has no approved plan.`, "Make one with `swarm-it plan \"<task>\"`, then pass its id to --plan.");
  let a: Approval;
  try {
    a = JSON.parse(readFileSync(file, "utf8")) as Approval;
  } catch (err) {
    throw new SwarmError("evidence", `The approved plan of run ${run.id} is damaged: ${(err as Error).message}.`, "Plan again.");
  }
  const { digest, ...body } = a;
  if (a.format !== APPROVAL_FORMAT || digest !== sha256(JSON.stringify(body))) {
    throw new SwarmError("evidence", `The approved plan of run ${run.id} was edited after approval.`, "Plan again; an edited plan needs a fresh approval.");
  }
  return a;
}

/** Material differences between what was approved and what would run now. */
export function approvalChanges(a: Approval, now: { budget: Budget; capabilities: Capabilities; target: string }): string[] {
  const out: string[] = [];
  if (a.target !== now.target) out.push(`target ${a.target} -> ${now.target}`);
  for (const k of Object.keys(a.budget) as (keyof Budget)[]) if (a.budget[k] !== now.budget[k]) out.push(`budget ${k} ${a.budget[k]} -> ${now.budget[k]}`);
  for (const k of Object.keys(a.capabilities) as (keyof Capabilities)[]) {
    if (JSON.stringify(a.capabilities[k]) !== JSON.stringify(now.capabilities[k])) out.push(`${k} ${JSON.stringify(a.capabilities[k])} -> ${JSON.stringify(now.capabilities[k])}`);
  }
  return out;
}
