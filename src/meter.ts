import { SwarmError } from "./errors.js";
import type { Provider, CompletionRequest, Completion } from "./providers/types.js";
import type { RunLog } from "./runlog.js";

/** Tracks tokens and wall time against the objective's budget. */
export class Meter {
  inputTokens = 0;
  outputTokens = 0;
  calls = 0;
  /** True if any provider call reported no usage and tokens were estimated. */
  estimated = false;
  readonly startedAt = Date.now();
  private readonly tokenLimit: number;
  private readonly deadline: number;

  constructor(tokenLimit: number, minutes: number) {
    this.tokenLimit = tokenLimit;
    this.deadline = this.startedAt + minutes * 60_000;
  }

  get tokens(): number {
    return this.inputTokens + this.outputTokens;
  }

  get remaining(): number {
    return Math.max(0, this.tokenLimit - this.tokens);
  }

  get seconds(): number {
    return Math.round((Date.now() - this.startedAt) / 1000);
  }

  exhausted(): string | undefined {
    if (this.tokens >= this.tokenLimit) return `token budget of ${this.tokenLimit} used`;
    if (Date.now() >= this.deadline) return "time budget used";
    return undefined;
  }

  assertBudget(): void {
    const reason = this.exhausted();
    if (reason) throw new BudgetExhausted(reason);
  }

  record(c: Completion): void {
    this.calls++;
    this.inputTokens += c.usage.inputTokens;
    this.outputTokens += c.usage.outputTokens;
    if (c.usage.estimated) this.estimated = true;
  }
}

export class BudgetExhausted extends SwarmError {
  constructor(reason: string) {
    super("budget", `Budget exhausted: ${reason}.`, "Raise --tokens or --minutes, or narrow the request.");
  }
}

/** Every model call goes through here so budget and logging are never skipped. */
export async function callModel(
  provider: Provider,
  meter: Meter,
  log: RunLog,
  req: CompletionRequest,
  who: string,
): Promise<string> {
  meter.assertBudget();
  const started = Date.now();
  const completion = await provider.complete(req);
  meter.record(completion);
  log.event("model_call", {
    who,
    role: req.role,
    provider: provider.name,
    model: provider.model,
    input_tokens: completion.usage.inputTokens,
    output_tokens: completion.usage.outputTokens,
    estimated: completion.usage.estimated,
    duration_ms: Date.now() - started,
  });
  return completion.text;
}
