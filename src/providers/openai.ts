import { SwarmError } from "../errors.js";
import { attemptSignal, estimateTokens, sleep, type Completion, type CompletionRequest, type Provider } from "./types.js";

/**
 * Any server that speaks the OpenAI chat completions format:
 * OpenAI, Ollama, LM Studio, llama.cpp server, vLLM, OpenRouter, Groq and others.
 */
export class OpenAICompatibleProvider implements Provider {
  readonly name = "openai";
  readonly model: string;
  private readonly baseUrl: string;
  private readonly apiKey: string | undefined;

  /** Refuse HTTP redirects. Set for local-only runs so a local server cannot bounce requests elsewhere. */
  private readonly noRedirects: boolean;
  /** Per-attempt timeout. */
  private readonly timeoutMs: number;

  constructor(opts: { model: string; baseUrl: string; apiKey?: string; noRedirects?: boolean; timeoutMs?: number }) {
    this.model = opts.model;
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.apiKey = opts.apiKey;
    this.noRedirects = Boolean(opts.noRedirects);
    this.timeoutMs = opts.timeoutMs ?? 600_000;
  }

  /** Newer OpenAI models reject max_tokens and want max_completion_tokens. Switched on first refusal. */
  private completionTokensParam = false;

  async complete(req: CompletionRequest): Promise<Completion> {
    const body = () => ({
      model: this.model,
      [this.completionTokensParam ? "max_completion_tokens" : "max_tokens"]: req.maxTokens,
      messages: [{ role: "system", content: req.system }, ...req.messages],
    });
    let data: unknown;
    try {
      data = await this.post("/chat/completions", body(), req);
    } catch (err) {
      if (this.completionTokensParam || !(err instanceof SwarmError) || !err.message.includes("max_completion_tokens")) throw err;
      this.completionTokensParam = true;
      data = await this.post("/chat/completions", body(), req);
    }
    const choice = (data as { choices?: { message?: { content?: string } }[] }).choices?.[0];
    const text = choice?.message?.content ?? "";
    const usage = (data as { usage?: { prompt_tokens?: number; completion_tokens?: number } }).usage;
    if (usage?.prompt_tokens !== undefined && usage.completion_tokens !== undefined) {
      return { text, usage: { inputTokens: usage.prompt_tokens, outputTokens: usage.completion_tokens, estimated: false } };
    }
    const input = estimateTokens(req.system + req.messages.map((m) => m.content).join(""));
    return { text, usage: { inputTokens: input, outputTokens: estimateTokens(text), estimated: true } };
  }

  async ping(): Promise<string> {
    const models = await listModels(this.baseUrl, this.apiKey);
    if (!models.includes(this.model) && models.length > 0) {
      throw new SwarmError(
        "config",
        `Model ${this.model} not found at ${this.baseUrl}.`,
        `Pick one of: ${models.slice(0, 8).join(", ")}`,
      );
    }
    return `model ${this.model} available at ${this.baseUrl}`;
  }

  private async post(path: string, body: unknown, req?: Pick<CompletionRequest, "signal" | "onAttempt">): Promise<unknown> {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (this.apiKey) headers.authorization = `Bearer ${this.apiKey}`;
    const signal = req?.signal;
    let lastError: unknown;
    for (let attempt = 0; attempt < 4; attempt++) {
      if (signal?.aborted) throw signal.reason;
      const started = Date.now();
      let res: Response;
      try {
        res = await fetch(this.baseUrl + path, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
          signal: attemptSignal(signal, this.timeoutMs),
          redirect: this.noRedirects ? "error" : "follow",
        });
      } catch (err) {
        req?.onAttempt?.({ error: (err as Error).message, ms: Date.now() - started });
        if (signal?.aborted) throw signal.reason;
        lastError = err;
        await sleep(500 * 2 ** attempt, signal);
        continue;
      }
      req?.onAttempt?.({ status: res.status, ms: Date.now() - started });
      if (res.status === 429 || res.status >= 500) {
        lastError = new Error(`HTTP ${res.status}`);
        await res.body?.cancel().catch(() => undefined);
        await sleep(1000 * 2 ** attempt, signal);
        continue;
      }
      if (!res.ok) {
        const detail = await res.text().catch(() => "");
        throw new SwarmError(
          "provider",
          `${this.baseUrl}${path} returned HTTP ${res.status}: ${detail.slice(0, 300)}`,
          res.status === 401 || res.status === 403
            ? "Check SWARM_IT_API_KEY or OPENAI_API_KEY."
            : "Check --base-url and --model. Run `swarm-it doctor`.",
        );
      }
      return res.json();
    }
    throw new SwarmError(
      "provider",
      `Could not reach ${this.baseUrl}: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
      "Start your model server (for Ollama: `ollama serve`) or fix --base-url.",
    );
  }
}

export async function listModels(baseUrl: string, apiKey?: string, timeoutMs = 3000, noRedirects = false): Promise<string[]> {
  const headers: Record<string, string> = {};
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;
  let res: Response;
  try {
    res = await fetch(baseUrl.replace(/\/+$/, "") + "/models", { headers, signal: AbortSignal.timeout(timeoutMs), redirect: noRedirects ? "error" : "follow" });
  } catch {
    throw new SwarmError(
      "provider",
      `Could not reach ${baseUrl}.`,
      "Start your model server (for Ollama: `ollama serve`) or fix --base-url.",
    );
  }
  if (!res.ok) {
    throw new SwarmError("provider", `${baseUrl}/models returned HTTP ${res.status}.`, "Check --base-url and your API key.");
  }
  const data = (await res.json()) as { data?: { id?: string }[] };
  return (data.data ?? []).map((m) => m.id).filter((id): id is string => typeof id === "string");
}

