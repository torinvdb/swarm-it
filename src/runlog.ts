import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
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

  writeJson(name: string, value: unknown): void {
    const file = this.path(name);
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, JSON.stringify(value, null, 2) + "\n");
  }

  writeText(name: string, value: string): void {
    const file = this.path(name);
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, value);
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

export function openRun(runsRoot: string, ref: string): RunLog {
  const runs = listRuns(runsRoot);
  if (runs.length === 0) {
    throw new SwarmError("not_found", `No runs in ${resolve(runsRoot)}.`, "Start one with `swarm-it run \"<task>\"`.");
  }
  const id = ref === "latest" ? runs[runs.length - 1] : runs.find((r) => r === ref || r.startsWith(ref));
  if (!id) {
    throw new SwarmError("not_found", `No run matches "${ref}".`, "List runs with `swarm-it runs`.");
  }
  return new RunLog(runsRoot, id);
}

export function readJson<T>(file: string): T | undefined {
  if (!existsSync(file)) return undefined;
  return JSON.parse(readFileSync(file, "utf8")) as T;
}
