import { costOf, type PriceRates, type ProviderTokenUsage } from "../metrics/usage";

/**
 * Pre-implementation cost estimate + live burn tracking (41-item batch
 * B, item 33).
 *
 * Before approval the user sees what an implementation is likely to
 * burn: a token range (never a point promise), a USD figure only when
 * prices are actually known, and whether the estimate already exceeds
 * the configured token/USD budgets. The estimate blends a structural
 * heuristic (scope files, tasks, workers, repair rounds, acceptance
 * criteria) with this project's own history when enough completed
 * tasks exist; with a thin history the heuristic stands alone and the
 * basis says so.
 *
 * During the run, `BurnTracker` accumulates real usage and reports
 * threshold crossings (80% warning, 100% over) exactly once each, so
 * the session can warn while there is still budget to react to —
 * instead of only announcing the hard stop after the fact.
 */

export interface ImplementationCostEstimate {
  /** Point estimate (tokens, prompt + completion, all phases). */
  estimatedTokens: number;
  /** Plausible range; the point estimate sits inside it. */
  lowTokens: number;
  highTokens: number;
  /** USD at the point estimate; null when prices are unknown. */
  estimatedCostUsd: number | null;
  priceKnown: boolean;
  /** Estimate exceeds the token budget (high end or point, see basis). */
  overTokenBudget: boolean;
  overUsdBudget: boolean;
  /** Human-readable basis lines (scope, history, budgets). */
  basis: string[];
  /** One-line summary for review UI / chat. */
  summary: string;
}

export interface CostEstimateInput {
  scopeFiles: number;
  tasks: number;
  acceptanceCriteria: number;
  /** Parallel workers the run will use (1 = single). */
  workers?: number;
  repairRounds?: number;
  /** Rates for the implementation (strong) model, when known. */
  rates?: PriceRates | null;
  /**
   * Per-phase tier rates (M16): repair/acceptance run on the cheap tier,
   * so pricing every token at the strong rate overstates the estimate.
   * A null/absent phase rate falls back to `rates`; when a phase that
   * carries tokens has no known rate the USD figure is partial and the
   * basis says so instead of silently pricing it at the strong rate.
   */
  tierRates?: {
    implement?: PriceRates | null;
    repair?: PriceRates | null;
    acceptance?: PriceRates | null;
  };
  /** Expected prompt-cache hit share 0..1 (from ledger history). */
  expectedCacheHitRatio?: number;
  /** This project's mean tokens per completed task, when recorded. */
  historyAverageTokens?: number | null;
  /** Completed tasks behind the history average. */
  historySamples?: number;
  tokenBudget?: number;
  budgetUsd?: number;
}

/** History only bends the estimate once this many tasks back it. */
export const COST_HISTORY_MIN_SAMPLES = 3;

function count(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

export function estimateImplementationCost(input: CostEstimateInput): ImplementationCostEstimate {
  const files = count(input.scopeFiles);
  const tasks = Math.max(1, count(input.tasks));
  const criteria = count(input.acceptanceCriteria);
  const workers = Math.max(1, count(input.workers) || 1);
  const repairRounds = count(input.repairRounds);

  // Structural heuristic: each worker re-sends a growing context per
  // step, so cost scales with scope and task count super-linearly but
  // sub-quadratically. Constants are calibrated to the observed shape
  // of a run (system+architecture context, file context, tool results),
  // not to any single provider.
  const workerTokens = 24_000 + files * 3_200 + tasks * 7_500;
  const repairTokens = repairRounds * (10_000 + files * 900);
  const acceptanceTokens = 6_000 + criteria * 600;
  let point = workers * workerTokens + repairTokens + acceptanceTokens;

  const basis: string[] = [
    `${files} scope file(s), ${tasks} task(s), ${workers} worker(s), ` +
      `up to ${repairRounds} repair round(s), ${criteria} acceptance criteria`,
  ];
  const samples = count(input.historySamples);
  const historyAverage = count(input.historyAverageTokens ?? undefined);
  if (samples >= COST_HISTORY_MIN_SAMPLES && historyAverage > 0) {
    // Blend, never replace: history reflects this project's real runs
    // but not this change's size; the heuristic reflects size but not
    // this project's model behaviour.
    point = Math.round(point * 0.5 + historyAverage * 0.5);
    basis.push(
      `blended with this project's average of ${historyAverage.toLocaleString()} tokens/task ` +
        `over ${samples} recorded task(s)`,
    );
  } else {
    basis.push(
      `structural estimate only (history has ${samples} task(s), ` +
        `${COST_HISTORY_MIN_SAMPLES} needed to blend)`,
    );
  }

  const lowTokens = Math.round(point * 0.55);
  const highTokens = Math.round(point * 1.9);

  // Phase token shares follow the structural split (history blending
  // scales the total; shares stay structural). Each phase prices at its
  // own tier rate when known. Prompt-heavy split: 85/15.
  const structuralTotal = workers * workerTokens + repairTokens + acceptanceTokens;
  const phaseTokens = {
    implement: Math.round((point * workers * workerTokens) / Math.max(1, structuralTotal)),
    repair: Math.round((point * repairTokens) / Math.max(1, structuralTotal)),
    acceptance: 0,
  };
  phaseTokens.acceptance = Math.max(0, point - phaseTokens.implement - phaseTokens.repair);
  const hitRatio = Math.min(1, Math.max(0, input.expectedCacheHitRatio ?? 0));
  const priced = (rates: PriceRates | null | undefined): rates is PriceRates =>
    Boolean(rates && rates.inputPerMillion > 0 && rates.outputPerMillion > 0);
  // An explicit null tier rate means "that phase's model price is
  // unknown" — it must NOT fall back to the main rates (H15 partial).
  const phaseRates = {
    implement: input.tierRates ? (input.tierRates.implement ?? null) : (input.rates ?? null),
    repair: input.tierRates ? (input.tierRates.repair ?? null) : (input.rates ?? null),
    acceptance: input.tierRates ? (input.tierRates.acceptance ?? null) : (input.rates ?? null),
  };
  let estimatedCostUsd: number | null = null;
  let unpricedPhases = 0;
  for (const phase of ["implement", "repair", "acceptance"] as const) {
    const tokens = phaseTokens[phase];
    if (tokens <= 0) continue;
    const rates = phaseRates[phase];
    if (!priced(rates)) {
      unpricedPhases += 1;
      continue;
    }
    const prompt = Math.round(tokens * 0.85);
    estimatedCostUsd =
      (estimatedCostUsd ?? 0) +
      costOf(
        {
          promptTokens: prompt,
          completionTokens: tokens - prompt,
          cachedPromptTokens: Math.round(prompt * hitRatio),
        },
        rates,
      );
  }
  if (estimatedCostUsd !== null) estimatedCostUsd = Math.round(estimatedCostUsd * 1e8) / 1e8;
  const priceKnown = unpricedPhases === 0 && estimatedCostUsd !== null;
  if (!priceKnown && estimatedCostUsd === null)
    basis.push("prices unknown — token estimate only, cost not guessed");
  else if (!priceKnown)
    basis.push(
      `USD estimate is partial: ${unpricedPhases} phase(s) run on a model with unknown prices ` +
        "and are not counted — the real cost will be higher",
    );
  else if (input.tierRates)
    basis.push("priced per phase at each tier model's rates (implement/repair/acceptance)");
  if (hitRatio > 0 && estimatedCostUsd !== null)
    basis.push(
      `assumes ${Math.round(hitRatio * 100)}% prompt-cache hits at configured cache rates`,
    );

  const tokenBudget = count(input.tokenBudget);
  const overTokenBudget = tokenBudget > 0 && point > tokenBudget;
  if (tokenBudget > 0) {
    basis.push(
      `token budget ${tokenBudget.toLocaleString()}` +
        (overTokenBudget
          ? " — the point estimate already exceeds it; the run will hard-stop and retain staging"
          : highTokens > tokenBudget
            ? " — the high end of the range exceeds it"
            : ""),
    );
  }
  const budgetUsd =
    typeof input.budgetUsd === "number" && Number.isFinite(input.budgetUsd) && input.budgetUsd > 0
      ? input.budgetUsd
      : 0;
  const overUsdBudget = budgetUsd > 0 && estimatedCostUsd !== null && estimatedCostUsd > budgetUsd;
  if (budgetUsd > 0) {
    basis.push(
      estimatedCostUsd === null
        ? `USD budget $${budgetUsd.toFixed(2)} set but prices unknown — cannot judge it`
        : `USD budget $${budgetUsd.toFixed(2)}` +
            (overUsdBudget ? " — the estimate exceeds it" : ""),
    );
  }

  const summary =
    `Est. ${Math.round(point / 1000)}k tokens ` +
    `(range ${Math.round(lowTokens / 1000)}k–${Math.round(highTokens / 1000)}k)` +
    (estimatedCostUsd !== null ? `, ~$${estimatedCostUsd.toFixed(2)}` : ", cost unknown") +
    (overTokenBudget || overUsdBudget ? " — over budget" : "");
  return {
    estimatedTokens: point,
    lowTokens,
    highTokens,
    estimatedCostUsd,
    priceKnown,
    overTokenBudget,
    overUsdBudget,
    basis,
    summary,
  };
}

export type BurnLevel = "ok" | "warn" | "over";

export interface BurnSnapshot {
  usedTokens: number;
  /** USD burned so far; null until a priced call is recorded. */
  usedCostUsd: number | null;
  /** Calls/tokens with unknown prices: usedCostUsd understates by these. */
  unpricedCalls: number;
  unpricedTokens: number;
  /** True when some burn is unpriced, so the USD figure is a floor. */
  pricePartial: boolean;
  tokenBudget: number;
  budgetUsd: number;
  /** Worst ratio across the budgets that are set (0 when none set). */
  ratio: number;
  level: BurnLevel;
  /** Thresholds crossed by THIS record (each fires once per tracker). */
  justCrossed: Array<"warn" | "over">;
  summary: string;
}

/**
 * Live burn accumulator for one implementation run. Warning at 80% of
 * either budget, over at 100%. The tracker only reports — stopping is
 * the caller's hard budget (TokenBudget / session abort), so a warning
 * can never be mistaken for enforcement.
 */
export class BurnTracker {
  private usedTokens = 0;
  private usedCostUsd: number | null = null;
  private unpricedCalls = 0;
  private unpricedTokens = 0;
  private warned = false;
  private over = false;

  constructor(
    private readonly tokenBudget: number,
    private readonly budgetUsd: number = 0,
  ) {}

  record(usage: ProviderTokenUsage, rates?: PriceRates | null): BurnSnapshot {
    this.usedTokens += count(usage.promptTokens) + count(usage.completionTokens);
    if (rates && rates.inputPerMillion > 0 && rates.outputPerMillion > 0) {
      this.usedCostUsd = Math.round(((this.usedCostUsd ?? 0) + costOf(usage, rates)) * 1e8) / 1e8;
    } else {
      // H15: an unpriced call must be visible, not silently zero — the
      // USD budget cannot hard-stop on money it cannot see.
      this.unpricedCalls += 1;
      this.unpricedTokens += count(usage.promptTokens) + count(usage.completionTokens);
    }
    return this.snapshot(true);
  }

  snapshot(markCrossings = false): BurnSnapshot {
    const tokenRatio = this.tokenBudget > 0 ? this.usedTokens / this.tokenBudget : 0;
    const usdRatio =
      this.budgetUsd > 0 && this.usedCostUsd !== null ? this.usedCostUsd / this.budgetUsd : 0;
    const ratio = Math.max(tokenRatio, usdRatio);
    const level: BurnLevel = ratio >= 1 ? "over" : ratio >= 0.8 ? "warn" : "ok";
    const justCrossed: Array<"warn" | "over"> = [];
    if (markCrossings) {
      if (level !== "ok" && !this.warned) {
        this.warned = true;
        justCrossed.push("warn");
      }
      if (level === "over" && !this.over) {
        this.over = true;
        justCrossed.push("over");
      }
    }
    const summary =
      `Burned ${this.usedTokens.toLocaleString()} tokens` +
      (this.tokenBudget > 0
        ? ` of ${this.tokenBudget.toLocaleString()} budget (${Math.round(tokenRatio * 100)}%)`
        : "") +
      (this.usedCostUsd !== null ? `, $${this.usedCostUsd.toFixed(2)}` : "") +
      (this.unpricedCalls > 0
        ? ` (+${this.unpricedCalls} unpriced call(s), ${this.unpricedTokens.toLocaleString()} tokens not counted in USD)`
        : "") +
      (this.budgetUsd > 0 ? ` of $${this.budgetUsd.toFixed(2)} USD budget` : "") +
      (level === "warn"
        ? " — approaching the budget"
        : level === "over"
          ? " — budget exceeded"
          : "");
    return {
      usedTokens: this.usedTokens,
      usedCostUsd: this.usedCostUsd,
      unpricedCalls: this.unpricedCalls,
      unpricedTokens: this.unpricedTokens,
      pricePartial: this.unpricedCalls > 0,
      tokenBudget: this.tokenBudget,
      budgetUsd: this.budgetUsd,
      ratio,
      level,
      justCrossed,
      summary,
    };
  }
}
