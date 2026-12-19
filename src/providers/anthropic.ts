import { SwarmError } from "../errors.js";
import { runProcess } from "../proc.js";
import { attemptSignal, sleep, type Completion, type CompletionRequest, type Provider } from "./types.js";

/**
 * Anthropic Messages API over fetch. No SDK, so swarm-it has no runtime dependencies.
 * Credentials, in order: ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN, then a short-lived token
 * from `ant auth print-credentials --access-token` (the browser sign-in, `ant auth login`).
 */

export const DEFAULT_ANTHROPIC_MODEL = "claude-opus-5-5";
const API_VERSION = "2023-06-01";
const MAX_RETRIES = 3;

// Models that accept server-side refusal fallbacks (`fallbacks: "default"`).
const FALLBACK_MODELS = ["claude-opus-5-5", "claude-opus-5", "claude-sonnet-5-5", "claude-fable-5-1", "claude-fable-5-2"];

type Auth = { header: "x-api-key" | "authorization"; value: string };

interface MessageResponse {
  content: { type: string; text?: string }[];
  stop_reason: string | null;
  usage: { input_tokens: number; output_tokens: number };
}

export class AnthropicProvider implements Provider {
  readonly name = "anthropic";
  readonly model: string;
  private readonly baseUrl: string;
  private readonly env: NodeJS.ProcessEnv;
  private auth?: Auth;

  constructor(opts: { model?: string; apiKey?: string; baseUrl?: string; env?: NodeJS.ProcessEnv }) {
    this.model = opts.model ?? DEFAULT_ANTHROPIC_MODEL;
    this.env = opts.env ?? process.env;
    this.baseUrl = (opts.baseUrl ?? this.env.ANTHROPIC_BASE_URL ?? "https://api.anthropic.com").replace(/\/+$/, "");
    if (opts.apiKey) this.auth = { header: "x-api-key", value: opts.apiKey };
  }

  async complete(req: CompletionRequest): Promise<Completion> {
    const fallback = FALLBACK_MODELS.includes(this.model);
    const body = {
      model: this.model,
      max_tokens: req.maxTokens,
      system: req.system,
      messages: req.messages,
      ...(fallback ? { fallbacks: "default" } : {}),
    };
    const message = (await this.request("POST", "/v1/messages", body, fallback ? ["server-side-fallback-2026-07-01"] : [], req)) as MessageResponse;
    if (message.stop_reason === "refusal") {
      throw new SwarmError("provider", `The model declined the ${req.role} request.`, "Rephrase the task, or pick another model with --model.");
    }
    const text = message.content.map((b) => (b.type === "text" ? (b.text ?? "") : "")).join("");
    return { text, usage: { inputTokens: message.usage.input_tokens, outputTokens: message.usage.output_tokens, estimated: false } };
  }

  async ping(): Promise<string> {
    const model = (await this.request("GET", `/v1/models/${encodeURIComponent(this.model)}`)) as { id: string };
    return `model ${model.id} available`;
  }

  private async request(method: string, path: string, body?: unknown, betas: string[] = [], req?: Pick<CompletionRequest, "signal" | "onAttempt">): Promise<unknown> {
    const signal = req?.signal;
    const auth = await this.credentials();
    const headers: Record<string, string> = {
      "anthropic-version": API_VERSION,
      "content-type": "application/json",
      [auth.header]: auth.header === "authorization" ? `Bearer ${auth.value}` : auth.value,
    };
    if (betas.length) headers["anthropic-beta"] = betas.join(",");
    for (let attempt = 0; ; attempt++) {
      if (signal?.aborted) throw signal.reason;
      const started = Date.now();
      let res: Response;
      try {
        res = await fetch(this.baseUrl + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: attemptSignal(signal, 600_000) });
      } catch (err) {
        req?.onAttempt?.({ error: (err as Error).message, ms: Date.now() - started });
        if (signal?.aborted) throw signal.reason;
        if (attempt < MAX_RETRIES) {
          await sleep(backoff(attempt), signal);
          continue;
        }
        throw new SwarmError("provider", `Could not reach the Anthropic API at ${this.baseUrl}: ${(err as Error).message}`, "Check your network or proxy settings.");
      }
      req?.onAttempt?.({ status: res.status, ms: Date.now() - started });
      if (res.ok) return res.json();
      const retryable = res.status === 429 || res.status === 408 || res.status === 409 || res.status >= 500;
      if (retryable && attempt < MAX_RETRIES) {
        const after = Number(res.headers.get("retry-after"));
        await res.body?.cancel().catch(() => undefined);
        await sleep(Number.isFinite(after) && after > 0 ? Math.min(after * 1000, 60_000) : backoff(attempt), signal);
        continue;
      }
      throw mapError(res.status, await res.text().catch(() => ""));
    }
  }

  private async credentials(): Promise<Auth> {
    if (this.auth) return this.auth;
    if (this.env.ANTHROPIC_API_KEY) return (this.auth = { header: "x-api-key", value: this.env.ANTHROPIC_API_KEY });
    if (this.env.ANTHROPIC_AUTH_TOKEN) return (this.auth = { header: "authorization", value: this.env.ANTHROPIC_AUTH_TOKEN });
    // Signed in with `ant auth login`: ask the ant CLI for a short-lived token. Not cached, it expires.
    const args = ["auth", "print-credentials", "--access-token", ...(this.env.ANTHROPIC_PROFILE ? ["--profile", this.env.ANTHROPIC_PROFILE] : [])];
    const res = await runProcess("ant", args, { timeoutMs: 15_000 }).catch(() => undefined);
    const token = res && res.code === 0 ? res.stdout.trim() : "";
    if (token) return { header: "authorization", value: token };
    throw new SwarmError("config", "No Anthropic credentials found.", "Run `ant auth login`, or set ANTHROPIC_API_KEY.");
  }
}

function mapError(status: number, text: string): SwarmError {
  let detail = text.slice(0, 300);
  try {
    detail = (JSON.parse(text) as { error?: { message?: string } }).error?.message ?? detail;
  } catch {
    // not JSON
  }
  if (status === 401 || status === 403) return new SwarmError("provider", `Anthropic rejected the credentials: ${detail}`, "Set ANTHROPIC_API_KEY to a valid key, or run `ant auth login`.");
  if (status === 404) return new SwarmError("provider", `Anthropic does not know this model: ${detail}`, "Check the name passed to --model.");
  if (status === 429) return new SwarmError("provider", "Anthropic rate limit hit after retries.", "Lower --workers or wait and retry.");
  return new SwarmError("provider", `Anthropic API error ${status}: ${detail}`, "Retry. If it persists, check status.anthropic.com.");
}

function backoff(attempt: number): number {
  return 1000 * 2 ** attempt + Math.floor(Math.random() * 500);
}

