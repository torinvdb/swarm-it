import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { SwarmError } from "./errors.js";

/**
 * Write-ahead record of tool calls that change something outside the run (an MCP tool without
 * readOnlyHint). The intent is written before the call and the outcome after it. A call whose
 * outcome is unknown (timeout, crash) or already succeeded is never sent again, in this run or a
 * resumed one.
 */
export type EffectOutcome = "ok" | "error" | "unknown";

interface Record_ {
  type: "intent" | "outcome";
  key: string;
  server: string;
  tool: string;
  payload: string;
  outcome?: EffectOutcome;
  detail?: string;
  at: string;
  run?: string;
}

export function effectKey(server: string, tool: string, args: unknown): { key: string; payload: string } {
  const payload = createHash("sha256").update(canonical(args)).digest("hex").slice(0, 16);
  return { key: `${server}/${tool}#${payload}`, payload };
}

function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(",")}}`;
  return JSON.stringify(v ?? null);
}

export class EffectLedger {
  private readonly state = new Map<string, { outcome: EffectOutcome; run?: string }>();

  /** `file` is this run's effects.jsonl. `prior` are earlier runs' files, for resume. */
  constructor(private readonly file: string, prior: string[] = [], private readonly run?: string) {
    for (const f of [...prior, file]) this.load(f);
  }

  private load(file: string): void {
    if (!existsSync(file)) return;
    for (const line of readFileSync(file, "utf8").split("\n")) {
      if (!line.trim()) continue;
      let r: Record_;
      try {
        r = JSON.parse(line) as Record_;
      } catch {
        continue; // a torn last line: its intent, if any, stays unknown
      }
      if (r.type === "intent") this.state.set(r.key, { outcome: "unknown", run: r.run });
      else if (r.outcome) this.state.set(r.key, { outcome: r.outcome, run: r.run });
    }
  }

  /** Keys whose outcome is unknown. A resume refuses to start while any exist. */
  unknown(): string[] {
    return [...this.state].filter(([, v]) => v.outcome === "unknown").map(([k]) => k);
  }

  begin(server: string, tool: string, args: unknown): string {
    const { key, payload } = effectKey(server, tool, args);
    const prev = this.state.get(key);
    if (prev?.outcome === "ok") throw new SwarmError("aborted", `${server}/${tool} with this input already succeeded${prev.run ? ` in run ${prev.run}` : ""}; not sending it again.`, "Check the result where it landed.");
    if (prev?.outcome === "unknown") {
      throw new SwarmError("aborted", `An earlier ${server}/${tool} call with this input has an unknown outcome; not sending it again.`, "Check by hand whether it took effect.");
    }
    this.write({ type: "intent", key, server, tool, payload, at: new Date().toISOString(), run: this.run });
    this.state.set(key, { outcome: "unknown", run: this.run });
    return key;
  }

  end(key: string, outcome: EffectOutcome, detail = ""): void {
    const [st, payload] = key.split("#");
    const [server, tool] = st.split("/");
    this.write({ type: "outcome", key, server, tool, payload, outcome, detail: detail.slice(0, 200), at: new Date().toISOString(), run: this.run });
    this.state.set(key, { outcome, run: this.run });
  }

  private write(r: Record_): void {
    appendFileSync(this.file, JSON.stringify(r) + "\n");
  }
}
