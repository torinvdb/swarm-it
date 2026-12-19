import { SwarmError } from "./errors.js";
import { estimateTokens, type Provider, type CompletionRequest, type Completion } from "./providers/types.js";
import type { RunLog } from "./runlog.js";

/** Roles that check work. They draw on the verification reserve that other roles cannot touch. */
const VERIFY_ROLES = new Set(["reviewer", "adjudicator"]);

export interface MeterOptions {
  tokens: number;
  minutes: number;
  /** Most model calls in flight at once, across workers, candidates and reviewers. */
  concurrency?: number;
  /** Tokens kept back for review so workers cannot spend the budget a verdict needs. */
  verifyReserve?: number;
  /** Tokens and seconds already spent by a parent run (resume). */
  spent?: { tokens: number; seconds: number };
}

export interface StageUsage {
  calls: number;
  input: number;
  output: number;
  estimated: boolean;
}

/**
 * Tracks tokens and wall time against the budget. A call reserves its input estimate plus its output
 * cap before it is sent, so concurrent calls cannot all pass the same check and overshoot together.
 * The reservation is replaced by measured usage when the call returns. A call whose outcome is unknown
 * (timed out or cut off after sending) keeps its reservation as spent.
 */
export class Meter {
  inputTokens = 0;
  outputTokens = 0;
  calls = 0;
  attempts = 0;
  /** True if any provider call reported no usage and tokens were estimated. */
  estimated = false;
  /** Calls that may have been billed but returned no usage. Their reservations count as spent. */
  unknownCharges = 0;
  unknownTokens = 0;
  readonly startedAt = Date.now();
  readonly byStage = new Map<string, StageUsage>();
  peakInFlight = 0;
  readonly priorTokens: number;
  readonly priorSeconds: number;
  private reserved = 0;
  private inFlight = 0;
  private readonly waiting: (() => void)[] = [];
  private readonly tokenLimit: number;
  private readonly deadline: number;
  private readonly concurrency: number;
  private readonly verifyReserve: number;
  private readonly controller = new AbortController();
  private stopReason?: string;
  private timer?: NodeJS.Timeout;

  constructor(tokensOrOpts: number | MeterOptions, minutes?: number) {
    const o: MeterOptions = typeof tokensOrOpts === "number" ? { tokens: tokensOrOpts, minutes: minutes ?? 30 } : tokensOrOpts;
    this.tokenLimit = o.tokens;
    this.priorTokens = o.spent?.tokens ?? 0;
    this.priorSeconds = o.spent?.seconds ?? 0;
    this.deadline = this.startedAt + Math.max(0, o.minutes * 60_000 - this.priorSeconds * 1000);
    this.concurrency = Math.max(1, o.concurrency ?? Number.MAX_SAFE_INTEGER);
    this.verifyReserve = Math.max(0, Math.min(o.verifyReserve ?? 0, Math.floor(o.tokens / 4)));
    const left = this.deadline - Date.now();
    if (left > 0 && left < 2 ** 31) {
      this.timer = setTimeout(() => this.stop("time budget used"), left);
      this.timer.unref?.();
    }
  }

  /** Measured and unknown-outcome tokens, including a parent run's. Reservations in flight are not included. */
  get tokens(): number {
    return this.priorTokens + this.inputTokens + this.outputTokens + this.unknownTokens;
  }

  get remaining(): number {
    return Math.max(0, this.tokenLimit - this.tokens - this.reserved);
  }

  get seconds(): number {
    return Math.round((Date.now() - this.startedAt) / 1000);
  }

  /** Aborted when the deadline passes or the run is cancelled. Passed to every call, retry and command. */
  get signal(): AbortSignal {
    return this.controller.signal;
  }

  /** Stop admitting work and abort everything in flight. The first reason wins. */
  stop(reason: string): void {
    if (this.stopReason) return;
    this.stopReason = reason;
    if (this.timer) clearTimeout(this.timer);
    this.controller.abort(reason === "cancelled" ? new Cancelled() : new BudgetExhausted(reason));
    for (const w of this.waiting.splice(0)) w();
  }

  get stopped(): string | undefined {
    return this.stopReason;
  }

  /** The error that matches why the meter stopped. */
  stopError(): SwarmError {
    return this.stopReason === "cancelled" ? new Cancelled() : new BudgetExhausted(this.stopReason ?? "time budget used");
  }

  exhausted(forRole = ""): string | undefined {
    if (this.stopReason) return this.stopReason;
    if (Date.now() >= this.deadline) return "time budget used";
    const floor = VERIFY_ROLES.has(forRole) ? 0 : this.verifyReserve;
    if (this.tokens + this.reserved >= this.tokenLimit - floor) return `token budget of ${this.tokenLimit} used`;
    return undefined;
  }

  assertBudget(forRole = ""): void {
    const reason = this.exhausted(forRole);
    if (reason) throw reason === "cancelled" ? new Cancelled() : new BudgetExhausted(reason);
  }

  /**
   * Admit one call: wait for a concurrency slot, then reserve its worst case. Throws when the
   * reservation would cross the budget (less the verification reserve for non-review roles).
   */
  async admit(role: string, reserve: number): Promise<() => void> {
    while (this.inFlight >= this.concurrency && !this.stopReason) await new Promise<void>((r) => this.waiting.push(r));
    this.assertBudget(role);
    const floor = VERIFY_ROLES.has(role) ? 0 : this.verifyReserve;
    if (this.tokens + this.reserved + reserve > this.tokenLimit - floor) {
      throw new BudgetExhausted(`token budget of ${this.tokenLimit} would be crossed by a ${role} call reserving ${reserve} tokens`);
    }
    this.reserved += reserve;
    this.inFlight++;
    this.peakInFlight = Math.max(this.peakInFlight, this.inFlight);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.reserved -= reserve;
      this.inFlight--;
      this.waiting.shift()?.();
    };
  }

  record(c: Completion, stage = "other"): void {
    this.calls++;
    this.inputTokens += c.usage.inputTokens;
    this.outputTokens += c.usage.outputTokens;
    if (c.usage.estimated) this.estimated = true;
    const s = this.byStage.get(stage) ?? { calls: 0, input: 0, output: 0, estimated: false };
    s.calls++;
    s.input += c.usage.inputTokens;
    s.output += c.usage.outputTokens;
    s.estimated ||= c.usage.estimated;
    this.byStage.set(stage, s);
  }

  /** A call failed after it may have reached the provider. Count its reservation as spent. */
  recordUnknown(reserve: number): void {
    this.unknownCharges++;
    this.unknownTokens += reserve;
    this.estimated = true;
  }

  stages(): Record<string, StageUsage> {
    return Object.fromEntries(this.byStage);
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
  }
}

export class BudgetExhausted extends SwarmError {
  constructor(reason: string) {
    super("budget", `Budget exhausted: ${reason}.`, "Raise --tokens or --minutes, or narrow the request.");
  }
}

export class Cancelled extends SwarmError {
  constructor() {
    super("aborted", "The run was cancelled.", "Start it again, or continue it with `swarm-it resume <run>`.");
  }
}

/** Errors that mean the provider refused the request outright, so nothing was billed. */
function surelyUnbilled(err: unknown): boolean {
  return err instanceof SwarmError && err.code === "provider" && /rejected the credentials|does not know this model|returned HTTP 4\d\d/.test(err.message);
}

/** Every model call goes through here so budget, deadline and logging are never skipped. */
export async function callModel(provider: Provider, meter: Meter, log: RunLog, req: CompletionRequest, who: string): Promise<string> {
  const reserve = estimateTokens(req.system + req.messages.map((m) => m.content).join("")) + req.maxTokens;
  const release = await meter.admit(req.role, reserve);
  const started = Date.now();
  let attempt = 0;
  try {
    const completion = await provider.complete({
      ...req,
      signal: meter.signal,
      onAttempt: (info) => {
        attempt++;
        meter.attempts++;
        log.event("model_attempt", { who, role: req.role, attempt, ...info });
      },
    });
    meter.record(completion, req.role);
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
  } catch (err) {
    if (!surelyUnbilled(err)) {
      meter.recordUnknown(reserve);
      log.event("model_unknown", { who, role: req.role, reserved: reserve, error: err instanceof Error ? err.message.slice(0, 200) : String(err) });
    }
    if (meter.signal.aborted) throw meter.stopError();
    throw err;
  } finally {
    release();
  }
}
