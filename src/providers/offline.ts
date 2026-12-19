import { estimateTokens, type Completion, type CompletionRequest, type Provider } from "./types.js";

export type Responder = (req: CompletionRequest) => string;

/** Provider driven by a function. Used by tests and by the offline provider. */
export class ScriptedProvider implements Provider {
  readonly name: string;
  readonly model: string;
  readonly calls: CompletionRequest[] = [];
  private readonly respond: Responder;

  constructor(respond: Responder, name = "scripted", model = "scripted") {
    this.respond = respond;
    this.name = name;
    this.model = model;
  }

  async complete(req: CompletionRequest): Promise<Completion> {
    this.calls.push(req);
    const text = this.respond(req);
    const input = estimateTokens(req.system + req.messages.map((m) => m.content).join(""));
    return { text, usage: { inputTokens: input, outputTokens: estimateTokens(text), estimated: true } };
  }

  async ping(): Promise<string> {
    return "no network needed";
  }
}

/**
 * Runs the whole pipeline with no model. Workers only look around and report.
 * Useful to check the install, the sandbox and the run layout before spending tokens.
 */
export class OfflineProvider extends ScriptedProvider {
  constructor() {
    super(offlineResponder, "offline", "none");
  }
}

function offlineResponder(req: CompletionRequest): string {
  const last = req.messages[req.messages.length - 1]?.content ?? "";
  switch (req.role) {
    case "objective": {
      const ask = /REQUEST:\n([\s\S]*?)\n\n/.exec(last)?.[1]?.trim() ?? "the request";
      return JSON.stringify({
        goal: ask,
        end_state: `A written survey of the workspace for: ${ask}`,
        checks: [{ id: "c1", description: "The survey lists the top-level entries of the workspace.", command: null }],
        assumptions: ["Offline provider: no model is called, so the work is a placeholder."],
        out_of_scope: ["Changing files"],
      });
    }
    case "planner":
      return JSON.stringify({
        subtasks: [
          { id: "s1", title: "Survey the workspace", instructions: "List the workspace root and report what is there.", mode: "read", scope: [], depends_on: [] },
        ],
      });
    case "worker": {
      if (req.messages.length <= 1) return JSON.stringify({ tool: "list", path: "." });
      const entries = /RESULT:\n([\s\S]*)$/.exec(last)?.[1]?.trim() ?? "";
      return JSON.stringify({
        tool: "done",
        summary: `Top-level entries:\n${entries}`,
        claims: ["The workspace root was listed."],
      });
    }
    case "synthesis": {
      return JSON.stringify({ answer: `Offline run. Findings from workers:\n\n${last.slice(0, 4000)}` });
    }
    default:
      return JSON.stringify({ verdict: "pass", faults: [] });
  }
}
