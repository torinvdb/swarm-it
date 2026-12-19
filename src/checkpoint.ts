import { existsSync, readFileSync } from "node:fs";
import { SwarmError } from "./errors.js";
import { sha256 } from "./manifest.js";
import { writeAtomic, type RunLog } from "./runlog.js";
import type { RoundReport } from "./run.js";
import type { Objective, Obligation, Plan } from "./types.js";

/**
 * Durable progress, written after each integrated wave. `swarm-it resume <run>` continues from the last
 * one in a new run linked to this one, with the budget that was left. Work after the checkpoint is
 * done again; effects are guarded separately by the effect record.
 */
export const CHECKPOINT_FORMAT = "swarm-it.checkpoint/1";

export interface Checkpoint {
  format: typeof CHECKPOINT_FORMAT;
  run: string;
  ask: string;
  target: string;
  /** Round in progress and the index of the next wave to run in it. */
  round: number;
  nextWave: number;
  plan: Plan;
  objective: Objective;
  /** Integration commit after the last finished wave. Also kept as refs/swarm-it/checkpoint in the base repo. */
  integrationCommit: string;
  baseCommit: string;
  snapshotTree: string;
  grant: string;
  obligations: Obligation[];
  /** Finished rounds plus the round in progress. */
  rounds: RoundReport[];
  claims: { worker: string; files: string[]; claim: string }[];
  findings: { id: string; summary: string; claims: string[] }[];
  spent: { tokens: number; seconds: number };
  digest: string;
}

export function writeCheckpoint(run: RunLog, body: Omit<Checkpoint, "digest" | "format">): void {
  const full = { format: CHECKPOINT_FORMAT, ...body } as Omit<Checkpoint, "digest">;
  writeAtomic(run.path("checkpoint.json"), JSON.stringify({ ...full, digest: sha256(JSON.stringify(full)) }, null, 2) + "\n");
}

export function readCheckpoint(run: RunLog): Checkpoint {
  const file = run.path("checkpoint.json");
  if (!existsSync(file)) {
    throw new SwarmError("not_found", `Run ${run.id} has no checkpoint: it stopped before finishing a wave.`, "Start the task again.");
  }
  let c: Checkpoint;
  try {
    c = JSON.parse(readFileSync(file, "utf8")) as Checkpoint;
  } catch (err) {
    throw new SwarmError("evidence", `The checkpoint of run ${run.id} is damaged: ${(err as Error).message}.`, "Start the task again.");
  }
  const { digest, ...body } = c;
  if (c.format !== CHECKPOINT_FORMAT || digest !== sha256(JSON.stringify(body))) {
    throw new SwarmError("evidence", `The checkpoint of run ${run.id} was changed after it was written.`, "Start the task again.");
  }
  return c;
}
