export interface ChatMessage {
  role: "user" | "assistant";
  content: string;
}

export interface CompletionRequest {
  /** Role tag for logs and the offline provider: objective, planner, worker, reviewer, adjudicator, synthesis. */
  role: string;
  system: string;
  messages: ChatMessage[];
  maxTokens: number;
  /** Aborts the call, its retries and its backoff waits (deadline or cancellation). */
  signal?: AbortSignal;
  /** Called once per HTTP attempt, including retries, so every attempt is on record. */
  onAttempt?: (info: { status?: number; error?: string; ms: number }) => void;
}

/** Wait that ends early, with the signal's reason, when the signal aborts. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** One signal for a single HTTP attempt: the caller's signal plus a per-attempt timeout. */
export function attemptSignal(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  /** True when the provider did not report usage and tokens were estimated from text length. */
  estimated: boolean;
}

export interface Completion {
  text: string;
  usage: Usage;
}

export interface Provider {
  readonly name: string;
  readonly model: string;
  complete(req: CompletionRequest): Promise<Completion>;
  /** Cheap reachability check used by `doctor`. Returns a short status line. */
  ping(): Promise<string>;
}

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}
