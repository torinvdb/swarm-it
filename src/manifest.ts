import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { SwarmError } from "./errors.js";
import { writeAtomic, type RunLog } from "./runlog.js";
import type { Check, Obligation, RunStatus, Verification, WorkerStatus } from "./types.js";

/**
 * The manifest ties a run's evidence to the exact bytes it delivers: the input snapshot, the approved
 * checks, the integrated tree and the patch. It carries its own digest, so truncation or edits are
 * caught, and `apply` refuses a patch whose hash does not match.
 */
export const MANIFEST_FORMAT = "swarm-it.manifest/1";

export type ContributionOutcome = "integrated" | "quarantined" | "conflict" | "empty" | "excluded" | "read" | "failed";

export interface Contribution {
  worker: string;
  subtask: string;
  round: number;
  role?: string;
  status: WorkerStatus;
  outcome: ContributionOutcome;
  /** Files in the integrated change from this worker. */
  files: string[];
  /** Files the worker changed that were dropped: out of scope or protected. */
  excluded: string[];
  /** sha256 of the worker's patch as collected, before integration. */
  patchSha256: string;
}

export interface Manifest {
  format: typeof MANIFEST_FORMAT;
  run: string;
  created: string;
  status: RunStatus;
  verification: Verification;
  snapshot: { tree: string; commit: string; target: string; targetCommit?: string; targetDirty?: boolean; subdir?: string };
  checks: { digest: string; approved: Check[]; results: { id: string; status: string; exitCode?: number }[] };
  integration: { commit: string; tree: string };
  patch?: { file: "result.patch"; sha256: string; bytes: number };
  answer?: { file: "answer.md"; sha256: string };
  contributions: Contribution[];
  obligations: Obligation[];
  parent?: string;
  digest: string;
}

export function sha256(text: string | Buffer): string {
  return createHash("sha256").update(text).digest("hex");
}

export function checksDigest(checks: Check[]): string {
  return sha256(JSON.stringify(checks.map((c) => [c.id, c.command ?? null, c.required !== false])));
}

function bodyDigest(m: Omit<Manifest, "digest">): string {
  return sha256(JSON.stringify(m));
}

export function writeManifest(run: RunLog, body: Omit<Manifest, "digest">): Manifest {
  const manifest: Manifest = { ...body, digest: bodyDigest(body) };
  writeAtomic(run.path("manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  return manifest;
}

/** Read and check the manifest and the files it names. Undefined when the run has none (older runs). */
export function readManifest(run: RunLog): Manifest | undefined {
  const file = run.path("manifest.json");
  if (!existsSync(file)) return undefined;
  let m: Manifest;
  try {
    m = JSON.parse(readFileSync(file, "utf8")) as Manifest;
  } catch (err) {
    throw new SwarmError("evidence", `The manifest of run ${run.id} is damaged: ${(err as Error).message}.`, "Do not deliver this run. Run the task again.");
  }
  if (m.format !== MANIFEST_FORMAT) throw new SwarmError("evidence", `Run ${run.id} has a manifest in an unknown format (${String(m.format)}).`, "Use the swarm-it version that made it.");
  const { digest, ...body } = m;
  if (digest !== bodyDigest(body)) {
    throw new SwarmError("evidence", `The manifest of run ${run.id} was changed after it was written.`, "Do not deliver this run. Run the task again.");
  }
  if (m.patch) {
    const patchFile = run.path(m.patch.file);
    const actual = existsSync(patchFile) ? sha256(readFileSync(patchFile)) : "missing";
    if (actual !== m.patch.sha256) {
      throw new SwarmError("evidence", `The patch of run ${run.id} does not match its manifest (it was changed or removed after the run).`, "Do not deliver this run. Run the task again.");
    }
  } else if (existsSync(run.path("result.patch"))) {
    throw new SwarmError("evidence", `Run ${run.id} has a patch its manifest does not list.`, "Do not deliver this run. Run the task again.");
  }
  if (m.answer) {
    const answerFile = run.path(m.answer.file);
    const actual = existsSync(answerFile) ? sha256(readFileSync(answerFile)) : "missing";
    if (actual !== m.answer.sha256) throw new SwarmError("evidence", `The answer of run ${run.id} does not match its manifest.`, "Do not rely on this answer. Run the task again.");
  }
  return m;
}
