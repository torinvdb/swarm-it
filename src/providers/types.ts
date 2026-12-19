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
