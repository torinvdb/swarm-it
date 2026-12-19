import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { SwarmError } from "./errors.js";

type EventListener = (event: Record<string, unknown>) => void;
const listeners = new Set<EventListener>();

/** Receive every event as it is written, with the run id. Returns an unsubscribe function. */
export function onEvent(fn: EventListener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** One run directory: .swarm-it/runs/<id>/ with JSON files and an append-only event log. */
export class RunLog {
  readonly id: string;
  readonly dir: string;

  constructor(runsRoot: string, id?: string) {
    this.id = id ?? newRunId();
    assertRunId(this.id);
    this.dir = resolve(runsRoot, "runs", this.id);
    mkdirSync(this.dir, { recursive: true });
  }

  path(...parts: string[]): string {
    return join(this.dir, ...parts);
  }

  event(type: string, data: Record<string, unknown> = {}): void {
    const event = { at: new Date().toISOString(), type, ...data };
    appendFileSync(this.path("events.jsonl"), JSON.stringify(event) + "\n");
    for (const fn of listeners) fn({ run: this.id, ...event });
  }

  /** Written to a temporary file and renamed, so a reader never sees half a file. */
  writeJson(name: string, value: unknown): void {
    writeAtomic(this.path(name), JSON.stringify(value, null, 2) + "\n");
  }

  writeText(name: string, value: string): void {
    const file = this.path(name);
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, value);
  }
}

export function writeAtomic(file: string, text: string): void {
  mkdirSync(join(file, ".."), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomBytes(3).toString("hex")}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, file);
}

/** Run ids are storage keys: letters, digits, dot, dash and underscore, no path parts. */
export const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function assertRunId(id: string): void {
  if (!RUN_ID.test(id) || id.includes("..")) {
    throw new SwarmError("usage", `"${id}" is not a valid run id.`, "Run ids look like 20261219-204500-a1b2. List them with `swarm-it runs`.");
  }
}

export function newRunId(): string {
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..+$/, "").replace("T", "-");
  return `${stamp}-${randomBytes(2).toString("hex")}`;
}

export function listRuns(runsRoot: string): string[] {
  const dir = resolve(runsRoot, "runs");
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((name) => existsSync(join(dir, name, "events.jsonl"))).sort();
}

/**
 * Open a run for reading. "latest" and a unique prefix are allowed; an ambiguous prefix is refused.
 * Anything that changes something (apply, cancel, resume) uses openRunExact instead.
 */
export function openRun(runsRoot: string, ref: string): RunLog {
  const runs = listRuns(runsRoot);
  if (runs.length === 0) {
    throw new SwarmError("not_found", `No runs in ${resolve(runsRoot)}.`, "Start one with `swarm-it run \"<task>\"`.");
  }
  if (ref === "latest") return new RunLog(runsRoot, runs[runs.length - 1]);
  assertRunId(ref);
  if (runs.includes(ref)) return new RunLog(runsRoot, ref);
  const matches = runs.filter((r) => r.startsWith(ref));
  if (matches.length > 1) {
    throw new SwarmError("usage", `"${ref}" matches ${matches.length} runs: ${matches.slice(0, 5).join(", ")}.`, "Give more of the run id.");
  }
  if (!matches.length) throw new SwarmError("not_found", `No run matches "${ref}".`, "List runs with `swarm-it runs`.");
  return new RunLog(runsRoot, matches[0]);
}

/** Open a run by its full id. No "latest", no prefixes. */
export function openRunExact(runsRoot: string, ref: string | undefined, action: string): RunLog {
  if (!ref || ref === "latest") {
    throw new SwarmError("usage", `${action} needs the full run id.`, `Name the run explicitly, for example \`swarm-it ${action} 20261219-204500-a1b2\`. List runs with \`swarm-it runs\`.`);
  }
  assertRunId(ref);
  if (!listRuns(runsRoot).includes(ref)) {
    throw new SwarmError("not_found", `No run with id "${ref}".`, "Use the full id from `swarm-it runs`; prefixes are not accepted here.");
  }
  return new RunLog(runsRoot, ref);
}

export function readJson<T>(file: string): T | undefined {
  if (!existsSync(file)) return undefined;
  return JSON.parse(readFileSync(file, "utf8")) as T;
}
