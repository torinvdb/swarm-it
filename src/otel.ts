import { randomBytes } from "node:crypto";
import { onEvent } from "./runlog.js";
import { VERSION } from "./version.js";

/**
 * OpenTelemetry traces over OTLP/HTTP JSON, with no SDK. One trace per run:
 *   swarm-it run            the whole run
 *     worker <id>           one per agent
 *       chat <model>        one per model call (gen_ai semantic conventions)
 *     chat <model>          planner, reviewer and other calls
 * Spans are sent once, when the run finishes. Export errors never fail a run.
 */

interface Span {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: number;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: { key: string; value: Record<string, unknown> }[];
  status: { code: number; message?: string };
}

type Event = Record<string, unknown> & { run: string; at: string; type: string };

const KIND_INTERNAL = 1;
const KIND_CLIENT = 3;

export class TraceRecorder {
  readonly traceId = randomBytes(16).toString("hex");
  private readonly rootId = randomBytes(8).toString("hex");
  private readonly spans: Span[] = [];
  private readonly open = new Map<string, { id: string; start: number; attrs: Record<string, unknown> }>();
  private rootStart = 0;
  private rootAttrs: Record<string, unknown> = {};
  private finished = false;

  constructor(private readonly runId: string) {}

  handle(e: Event): void {
    if (e.run !== this.runId || this.finished) return;
    const t = Date.parse(e.at);
    switch (e.type) {
      case "start":
        this.rootStart = t;
        this.rootAttrs = { "swarm_it.run": this.runId, "swarm_it.target_kind": e.kind };
        break;
      case "plan":
        Object.assign(this.rootAttrs, { "swarm_it.mode": e.mode, "swarm_it.width": e.width });
        break;
      case "worker_start":
        this.open.set(String(e.worker), {
          id: randomBytes(8).toString("hex"),
          start: t,
          attrs: { "swarm_it.worker": e.worker, "swarm_it.subtask": e.subtask, "swarm_it.mode": e.mode, ...(e.role ? { "swarm_it.role": e.role } : {}) },
        });
        break;
      case "worker_done": {
        const w = this.open.get(String(e.worker));
        if (!w) break;
        this.open.delete(String(e.worker));
        this.push(w.id, this.rootId, `worker ${e.worker}`, KIND_INTERNAL, w.start, t, { ...w.attrs, "swarm_it.status": e.status, "swarm_it.steps": e.steps }, e.status === "failed" ? 2 : 0);
        break;
      }
      case "model_call": {
        const who = String(e.who);
        const parent = this.open.get(who) ?? [...this.open.entries()].find(([k]) => who.startsWith(k + "."))?.[1];
        const duration = typeof e.duration_ms === "number" ? e.duration_ms : 0;
        this.push(randomBytes(8).toString("hex"), parent?.id ?? this.rootId, `chat ${e.model}`, KIND_CLIENT, t - duration, t, {
          "gen_ai.operation.name": "chat",
          "gen_ai.provider.name": e.provider,
          "gen_ai.request.model": e.model,
          "gen_ai.usage.input_tokens": e.input_tokens,
          "gen_ai.usage.output_tokens": e.output_tokens,
          "swarm_it.role": e.role,
          "swarm_it.who": who,
          ...(e.estimated ? { "swarm_it.usage_estimated": true } : {}),
        });
        break;
      }
      case "finish":
        this.finished = true;
        this.push(this.rootId, undefined, "swarm-it run", KIND_INTERNAL, this.rootStart || t, t, {
          ...this.rootAttrs,
          "swarm_it.status": e.status,
          "swarm_it.tokens": e.tokens,
        }, e.status === "failed" ? 2 : 0, typeof e.reason === "string" ? e.reason : undefined);
        break;
    }
  }

  /** OTLP/HTTP JSON body (ExportTraceServiceRequest). */
  body(): unknown {
    return {
      resourceSpans: [
        {
          resource: { attributes: [attr("service.name", "swarm-it"), attr("service.version", VERSION)] },
          scopeSpans: [{ scope: { name: "swarm-it", version: VERSION }, spans: this.spans }],
        },
      ],
    };
  }

  get size(): number {
    return this.spans.length;
  }

  private push(id: string, parent: string | undefined, name: string, kind: number, start: number, end: number, attrs: Record<string, unknown>, code = 0, message?: string): void {
    this.spans.push({
      traceId: this.traceId,
      spanId: id,
      ...(parent ? { parentSpanId: parent } : {}),
      name,
      kind,
      startTimeUnixNano: nanos(start),
      endTimeUnixNano: nanos(Math.max(start, end)),
      attributes: Object.entries(attrs)
        .filter(([, v]) => v !== undefined && v !== null)
        .map(([k, v]) => attr(k, v)),
      status: { code, ...(message && code === 2 ? { message } : {}) },
    });
  }
}

/** Record a run and send it to an OTLP collector. Call the returned function after the run. */
export function traceToOtlp(endpoint: string, runId: string, env = process.env): () => Promise<string | undefined> {
  const rec = new TraceRecorder(runId);
  const off = onEvent((e) => rec.handle(e as Event));
  return async () => {
    off();
    if (rec.size === 0) return undefined;
    const url = endpoint.replace(/\/+$/, "").endsWith("/v1/traces") ? endpoint : `${endpoint.replace(/\/+$/, "")}/v1/traces`;
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", ...parseHeaders(env.OTEL_EXPORTER_OTLP_HEADERS) },
        body: JSON.stringify(rec.body()),
        signal: AbortSignal.timeout(10_000),
      });
      return res.ok ? undefined : `OTLP export to ${url} returned ${res.status}.`;
    } catch (err) {
      return `OTLP export to ${url} failed: ${err instanceof Error ? err.message : String(err)}.`;
    }
  };
}

/** OTEL_EXPORTER_OTLP_HEADERS format: key=value,key2=value2 (values URL-encoded). */
export function parseHeaders(raw: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const pair of (raw ?? "").split(",")) {
    const i = pair.indexOf("=");
    if (i > 0) out[pair.slice(0, i).trim()] = decodeURIComponent(pair.slice(i + 1).trim());
  }
  return out;
}

function nanos(ms: number): string {
  return (BigInt(Math.round(ms)) * 1_000_000n).toString();
}

function attr(key: string, v: unknown): { key: string; value: Record<string, unknown> } {
  if (typeof v === "boolean") return { key, value: { boolValue: v } };
  if (typeof v === "number") return { key, value: Number.isInteger(v) ? { intValue: String(v) } : { doubleValue: v } };
  return { key, value: { stringValue: String(v) } };
}
