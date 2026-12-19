import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { extractJson } from "./json.js";
import { BudgetExhausted, Cancelled, callModel, type Meter } from "./meter.js";
import { workerSystem } from "./prompts.js";
import type { ChatMessage, Provider } from "./providers/types.js";
import type { RunLog } from "./runlog.js";
import type { Sandbox } from "./sandbox.js";
import { clip, runTool, ToolError, type Action } from "./tools.js";
import type { Objective, Subtask, WorkerResult } from "./types.js";
import { collectPatch, inScope } from "./workspace.js";
import { SwarmError } from "./errors.js";
import { allowedTools, type AgentTool, type RoleDef } from "./extensions.js";

export interface WorkerOptions {
  id: string;
  subtask: Subtask;
  objective: Objective;
  workspace: string;
  inventory: string;
  provider: Provider;
  meter: Meter;
  log: RunLog;
  sandbox: Sandbox;
  maxSteps: number;
  commandTimeout: number;
  /** In single mode the one worker also sees the full subtask list as a checklist. */
  checklist?: Subtask[];
  /** The project role for this subtask, if any. */
  role?: RoleDef;
  /** Extension tools (command and MCP). Filtered by the role's allowlist here. */
  extraTools?: AgentTool[];
  /** True for paths no worker may change: acceptance files and swarm-it's own config. */
  isProtected?: (path: string) => boolean;
}

const KEEP_FULL_RESULTS = 6;
const MAX_BAD_REPLIES = 3;
/** The same call this many times in a row gets a warning; one more stops the worker. */
export const REPEAT_WARN = 3;
const BUILT_IN = ["list", "read", "search", "write", "edit", "run"];

export async function runWorker(o: WorkerOptions): Promise<WorkerResult> {
  const dir = o.log.path("workers", o.id);
  mkdirSync(dir, { recursive: true });
  const transcript = join(dir, "transcript.jsonl");
  const note = (entry: Record<string, unknown>) => appendFileSync(transcript, JSON.stringify(entry) + "\n");
  const gitFile = readFileSync(join(o.workspace, ".git"), "utf8");

  const canWrite = o.subtask.mode === "write";
  const allowedBuiltIn = new Set(allowedTools(BUILT_IN.map((name) => ({ name })), o.role).map((t) => t.name));
  const extra = new Map(
    allowedTools(o.extraTools ?? [], o.role)
      .filter((t) => !t.needsSandbox || o.sandbox.canExec)
      .map((t) => [t.name, t]),
  );
  const system = workerSystem({
    canWrite,
    canRun: o.sandbox.canExec,
    maxSteps: o.maxSteps,
    extra: [...extra.values()].map((t) => t.usage),
    role: o.role,
    builtIn: (name) => allowedBuiltIn.has(name),
  });
  let lastCall = "";
  let repeats = 0;
  const messages: ChatMessage[] = [{ role: "user", content: briefing(o) }];
  let summary = "";
  let claims: string[] = [];
  let status: WorkerResult["status"] = "step_limit";
  let error: string | undefined;
  let badReplies = 0;
  let steps = 0;

  try {
    for (steps = 1; steps <= o.maxSteps; steps++) {
      trimOldResults(messages);
      const text = await callModel(o.provider, o.meter, o.log, { role: "worker", system, messages, maxTokens: 16_000 }, o.id);
      messages.push({ role: "assistant", content: text });
      let action: Action;
      try {
        action = parseAction(text);
      } catch (err) {
        badReplies++;
        note({ step: steps, invalid: text.slice(0, 2000) });
        if (badReplies >= MAX_BAD_REPLIES) {
          status = "failed";
          error = "Model did not return a valid tool call three times.";
          break;
        }
        messages.push({ role: "user", content: `ERROR: ${(err as Error).message} Reply with exactly one JSON tool call.` });
        continue;
      }
      if (action.tool === "done") {
        summary = typeof action.summary === "string" ? action.summary : "";
        claims = Array.isArray(action.claims) ? action.claims.filter((c): c is string => typeof c === "string") : [];
        status = "done";
        note({ step: steps, action });
        break;
      }
      const key = JSON.stringify(action);
      repeats = key === lastCall ? repeats + 1 : 1;
      lastCall = key;
      if (repeats > REPEAT_WARN) {
        status = "failed";
        error = `Stopped: the same ${action.tool} call ${repeats} times in a row.`;
        note({ step: steps, action, stopped: "repeat" });
        o.log.event("loop", { who: o.id, tool: action.tool, repeats });
        break;
      }
      let result: string;
      try {
        if (BUILT_IN.includes(action.tool) && !allowedBuiltIn.has(action.tool)) {
          throw new ToolError(`Your role does not allow the ${action.tool} tool.`);
        }
        result = clip(
          await runTool(
            {
              root: o.workspace,
              canWrite,
              scope: o.subtask.scope,
              sandbox: o.sandbox,
              commandTimeout: o.commandTimeout,
              readOnly: !canWrite,
              signal: o.meter.signal,
              onExec: (command, exitCode) => o.log.event("exec", { who: o.id, command, exit_code: exitCode }),
              extra,
            },
            action,
          ),
        );
      } catch (err) {
        if (!(err instanceof ToolError) && !(err instanceof SwarmError)) throw err;
        result = `ERROR: ${err.message}`;
      }
      note({ step: steps, action, result: result.slice(0, 4000) });
      const left = o.maxSteps - steps;
      const repeatNote = repeats === REPEAT_WARN ? `\n\n(You made this exact call ${repeats} times. Repeating it again stops you. Try something else.)` : "";
      const reminder = repeatNote + (left <= 2 ? `\n\n(${left} steps left. Finish with "done" now.)` : "");
      messages.push({ role: "user", content: `RESULT:\n${result}${reminder}` });
    }
  } catch (err) {
    if (err instanceof Cancelled) {
      status = "cancelled";
      error = err.message;
    } else if (err instanceof BudgetExhausted) {
      status = "failed";
      error = err.message;
    } else {
      throw err;
    }
  }

  if (readFileSync(join(o.workspace, ".git"), "utf8") !== gitFile) {
    // A sandboxed command replaced the worktree link. Do not run git on it.
    o.log.event("security", { who: o.id, detail: "workspace .git entry was modified; output discarded" });
    return { subtaskId: o.subtask.id, status: "failed", summary, claims, patch: "", filesChanged: [], steps, error: "Workspace .git entry was modified inside the sandbox. Output discarded." };
  }
  // Only in-scope, unprotected paths leave the workspace. A sandboxed command can write anywhere in
  // its copy, so this is where scope and protected files are enforced, not in the file tools alone.
  const keep = (f: string) => inScope(f, o.subtask.scope) && !o.isProtected?.(f);
  const { patch, files, excluded } = canWrite ? await collectPatch(o.workspace, keep) : { patch: "", files: [], excluded: [] };
  if (excluded.length) o.log.event("excluded", { who: o.id, files: excluded });
  const result: WorkerResult = {
    subtaskId: o.subtask.id,
    status,
    summary: summary || (status === "step_limit" ? "Ran out of steps before finishing." : ""),
    claims,
    patch,
    filesChanged: files,
    steps: Math.min(steps, o.maxSteps),
    error,
    ...(excluded.length ? { excluded } : {}),
  };
  o.log.writeJson(join("workers", o.id, "result.json"), { ...result, patch: undefined });
  o.log.writeText(join("workers", o.id, "patch.diff"), patch);
  return result;
}

function parseAction(text: string): Action {
  const value = extractJson(text);
  if (typeof value !== "object" || value === null || typeof (value as { tool?: unknown }).tool !== "string") {
    throw new ToolError('The JSON object needs a "tool" field.');
  }
  return value as Action;
}

function briefing(o: WorkerOptions): string {
  const s = o.subtask;
  const parts = [
    `OBJECTIVE: ${o.objective.goal}`,
    `END STATE: ${o.objective.endState}`,
    `CHECKS:\n${o.objective.checks.map((c) => `- ${c.id}: ${c.description}${c.command ? ` (command: ${c.command})` : ""}`).join("\n")}`,
    `YOUR SUBTASK (${s.id}, ${s.mode}): ${s.title}\n${s.instructions}`,
    s.mode === "write" ? `SCOPE: ${s.scope.length ? s.scope.join(", ") : "whole workspace"}` : "",
    o.checklist && o.checklist.length > 1 ? `STEPS TO COVER:\n${o.checklist.map((t) => `- ${t.title}: ${t.instructions}`).join("\n")}` : "",
    o.objective.outOfScope.length ? `OUT OF SCOPE:\n${o.objective.outOfScope.map((x) => `- ${x}`).join("\n")}` : "",
    `WORKSPACE FILES:\n${o.inventory}`,
  ];
  return parts.filter(Boolean).join("\n\n");
}

/** Old tool results are the bulk of the context. Keep the latest few in full. */
function trimOldResults(messages: ChatMessage[]): void {
  let seen = 0;
  for (let i = messages.length - 1; i >= 1; i--) {
    const m = messages[i];
    if (m.role !== "user" || !m.content.startsWith("RESULT:\n")) continue;
    seen++;
    if (seen > KEEP_FULL_RESULTS && m.content.length > 400) {
      messages[i] = { role: "user", content: `${m.content.slice(0, 300)}\n[older result trimmed]` };
    }
  }
}
