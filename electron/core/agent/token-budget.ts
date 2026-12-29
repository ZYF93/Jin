import type { ProviderTokenUsage } from "./provider";

/**
 * Hard token budget for one implementation run (item 10).
 *
 * Scanning already had a hard budget (scanTokenBudget); implementation —
 * the most expensive loop, with parallel workers, repair rounds and an
 * acceptance review — had only a step cap. A runaway worker could burn
 * unbounded tokens while staying under maxSteps. This budget is the
 * circuit breaker: every provider usage event from the run is recorded,
 * and crossing the limit is a hard stop the caller enforces by aborting
 * the operation, never a warning that scrolls by.
 *
 * Cached prompt tokens count toward the budget: they still occupy context
 * and most providers bill them at a reduced-but-nonzero rate. Counting
 * them also keeps the budget honest when cache reporting is absent.
 */

/**
 * Default ceiling for one implementation run (workers + repairs +
 * acceptance). Deliberately generous versus the 200k scan budget — a real
 * multi-file implementation legitimately uses far more — but finite.
 * There is no Settings knob yet (avoided this batch); callers may pass a
 * smaller budget explicitly.
 */
export const DEFAULT_IMPLEMENT_TOKEN_BUDGET = 2_000_000;

export class TokenBudgetExceededError extends Error {
  constructor(
    readonly usedTokens: number,
    readonly limitTokens: number,
  ) {
    super(
      `Implementation token budget exceeded: ${usedTokens.toLocaleString()} tokens used, ` +
        `limit ${limitTokens.toLocaleString()}. The run was stopped before spending more; ` +
        `retry to continue from the retained edits.`,
    );
    this.name = "TokenBudgetExceededError";
  }
}

export interface TokenBudgetSnapshot {
  limitTokens: number;
  usedTokens: number;
  promptTokens: number;
  completionTokens: number;
  cachedPromptTokens: number;
  calls: number;
  remainingTokens: number;
  /** Tokens held by in-flight calls (reserved, not yet recorded). */
  reservedTokens: number;
  exceeded: boolean;
  /** 0..1+ share of the budget consumed. */
  ratio: number;
}

function counter(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

export class TokenBudget {
  private promptTokens = 0;
  private completionTokens = 0;
  private cachedPromptTokens = 0;
  private calls = 0;
  private reservedTokens = 0;
  private exceededAtCall: number | null = null;

  constructor(readonly limitTokens: number = DEFAULT_IMPLEMENT_TOKEN_BUDGET) {
    if (!Number.isFinite(limitTokens) || limitTokens <= 0) {
      throw new Error(`Token budget limit must be positive, got ${limitTokens}`);
    }
  }

  get usedTokens(): number {
    return this.promptTokens + this.completionTokens;
  }

  get exceeded(): boolean {
    return this.usedTokens >= this.limitTokens;
  }

  get remainingTokens(): number {
    return Math.max(0, this.limitTokens - this.usedTokens - this.reservedTokens);
  }

  get reserved(): number {
    return this.reservedTokens;
  }

  /**
   * Reserve an in-flight call's estimated tokens BEFORE it starts, so
   * parallel workers cannot each pass a pre-flight check against the same
   * remaining budget and collectively overshoot by whole calls (H14).
   * Throws when used + reserved + estimate would cross the limit.
   * Returns an idempotent release; call it when the call settles (its
   * real usage is recorded separately via record()).
   */
  reserve(estimatedTokens: number): () => void {
    this.assertCanSpend(estimatedTokens);
    const held = counter(estimatedTokens);
    this.reservedTokens += held;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.reservedTokens = Math.max(0, this.reservedTokens - held);
    };
  }

  /**
   * Record one provider call. Returns the post-call snapshot; `exceeded`
   * flips exactly once (the call that crosses the line) so the caller can
   * abort and notify a single time even if late usage events trickle in.
   */
  record(usage: ProviderTokenUsage): TokenBudgetSnapshot & { justExceeded: boolean } {
    const wasExceeded = this.exceeded;
    this.promptTokens += counter(usage.promptTokens);
    this.completionTokens += counter(usage.completionTokens);
    this.cachedPromptTokens += counter(usage.cachedPromptTokens);
    this.calls += 1;
    const justExceeded = !wasExceeded && this.exceeded;
    if (justExceeded) this.exceededAtCall = this.calls;
    return { ...this.snapshot(), justExceeded };
  }

  /**
   * Pre-flight gate: refuse to start another call when the budget is spent
   * or the estimated next call cannot fit. Estimates are caller-supplied
   * (context size + max output); without one, only the spent check applies.
   */
  assertCanSpend(estimatedNextCallTokens?: number): void {
    if (this.exceeded) {
      throw new TokenBudgetExceededError(this.usedTokens, this.limitTokens);
    }
    if (
      estimatedNextCallTokens !== undefined &&
      this.usedTokens + this.reservedTokens + counter(estimatedNextCallTokens) > this.limitTokens
    ) {
      throw new TokenBudgetExceededError(
        this.usedTokens + this.reservedTokens + counter(estimatedNextCallTokens),
        this.limitTokens,
      );
    }
  }

  snapshot(): TokenBudgetSnapshot {
    return {
      limitTokens: this.limitTokens,
      usedTokens: this.usedTokens,
      promptTokens: this.promptTokens,
      completionTokens: this.completionTokens,
      cachedPromptTokens: this.cachedPromptTokens,
      calls: this.calls,
      remainingTokens: this.remainingTokens,
      reservedTokens: this.reservedTokens,
      exceeded: this.exceeded,
      ratio: this.usedTokens / this.limitTokens,
    };
  }

  /** Call index (1-based) at which the budget was crossed, if it was. */
  get exceededAt(): number | null {
    return this.exceededAtCall;
  }
}
