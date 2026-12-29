import { presetFor } from "../../../shared/model-presets";
import { cacheSavingsOf, costOf, type PriceRates } from "../metrics/usage";

/**
 * Cost-aware model routing (item 10).
 *
 * Jin sends every phase — planning, scanning, implementation, acceptance,
 * read-only Q&A — to the one configured model. That wastes money twice:
 * cheap mechanical work (facet extraction, JSON repair, summaries) runs on
 * a flagship, and a flagship-sized context window is paid for when a small
 * one would do. This router is the pure decision layer:
 *
 * - each task declares a capability floor (`cheap` / `standard` / `strong`)
 *   and an estimated token shape;
 * - candidates carry prices (explicit, or resolved from model presets) and
 *   a tier; the router picks the cheapest candidate that meets the floor
 *   and fits the context, estimates its cost (prompt-cache aware), and
 *   returns the fallback chain in cost order;
 * - when a token/USD budget is nearly spent, the floor is *not* silently
 *   lowered — the decision reports `overBudget` so the caller chooses
 *   between downgrading explicitly and stopping.
 *
 * No provider calls happen here and no settings are read; wiring a routed
 * model into a phase is the caller's explicit choice.
 */

export type ModelTier = "cheap" | "standard" | "strong";

const TIER_RANK: Record<ModelTier, number> = { cheap: 0, standard: 1, strong: 2 };

export type RoutedTaskKind =
  | "plan"
  | "scan-l0"
  | "scan-l1"
  | "scan-facet"
  | "implement"
  | "repair"
  | "acceptance"
  | "readonly"
  | "summary"
  | "json-repair";

/**
 * Default capability floor per task kind. Architecture decisions and code
 * generation stay `strong`; bulk extraction and mechanical repair of JSON
 * are where a cheap model is genuinely enough.
 */
export const TASK_TIER_FLOOR: Record<RoutedTaskKind, ModelTier> = {
  plan: "strong",
  "scan-l0": "strong",
  "scan-l1": "standard",
  "scan-facet": "cheap",
  implement: "strong",
  repair: "standard",
  acceptance: "standard",
  readonly: "standard",
  summary: "cheap",
  "json-repair": "cheap",
};

export interface ModelCandidate {
  model: string;
  tier: ModelTier;
  /** USD per million; resolved from presets when omitted. */
  rates?: PriceRates;
  /** Context window; resolved from presets when omitted. */
  contextWindow?: number;
}

export interface RouteRequest {
  kind: RoutedTaskKind;
  /** Override the default floor for this call. */
  minTier?: ModelTier;
  estimatedPromptTokens: number;
  estimatedCompletionTokens: number;
  /** Share of the prompt expected to hit prompt cache, 0..1. */
  expectedCacheHitRatio?: number;
  /** Remaining USD budget; decisions above it are flagged, not hidden. */
  remainingBudgetUsd?: number;
}

export interface RouteDecision {
  model: string;
  tier: ModelTier;
  estimatedCostUsd: number;
  /** Estimated prompt-cache savings included in the estimate. */
  estimatedCacheSavingsUsd: number;
  /** False when no candidate met the floor/context and the best available was picked. */
  meetsFloor: boolean;
  overBudget: boolean;
  /** Other candidates in preference order, for provider-failure fallback. */
  fallbacks: string[];
  reason: string;
}

function resolvedRates(candidate: ModelCandidate): PriceRates {
  if (candidate.rates) return candidate.rates;
  const preset = presetFor(candidate.model);
  return {
    inputPerMillion: preset?.inputPricePerMillion ?? 0,
    outputPerMillion: preset?.outputPricePerMillion ?? 0,
  };
}

function resolvedContext(candidate: ModelCandidate): number {
  if (candidate.contextWindow) return candidate.contextWindow;
  return presetFor(candidate.model)?.contextWindow ?? Number.POSITIVE_INFINITY;
}

/** Estimated USD cost of one call on a candidate, prompt-cache aware. */
export function estimateCallCostUsd(
  candidate: ModelCandidate,
  request: Pick<
    RouteRequest,
    "estimatedPromptTokens" | "estimatedCompletionTokens" | "expectedCacheHitRatio"
  >,
): { costUsd: number; cacheSavingsUsd: number } {
  const rates = resolvedRates(candidate);
  const promptTokens = Math.max(0, Math.round(request.estimatedPromptTokens));
  const hitRatio = Math.min(1, Math.max(0, request.expectedCacheHitRatio ?? 0));
  const usage = {
    promptTokens,
    completionTokens: Math.max(0, Math.round(request.estimatedCompletionTokens)),
    cachedPromptTokens: Math.round(promptTokens * hitRatio),
  };
  return {
    costUsd: costOf(usage, rates),
    cacheSavingsUsd: cacheSavingsOf(usage, rates),
  };
}

/**
 * Pick the cheapest candidate meeting the tier floor and context need.
 * Unpriced candidates (no rates anywhere) sort last among equals: an
 * unknown price must never win a cost comparison by reading as free.
 * Throws only when there are no candidates at all.
 */
export function routeModel(
  candidates: readonly ModelCandidate[],
  request: RouteRequest,
): RouteDecision {
  if (candidates.length === 0) {
    throw new Error("routeModel needs at least one model candidate");
  }
  const floor = request.minTier ?? TASK_TIER_FLOOR[request.kind];
  const neededContext =
    Math.max(0, request.estimatedPromptTokens) + Math.max(0, request.estimatedCompletionTokens);

  const scored = candidates.map((candidate) => {
    const rates = resolvedRates(candidate);
    const priced = rates.inputPerMillion > 0 || rates.outputPerMillion > 0;
    const { costUsd, cacheSavingsUsd } = estimateCallCostUsd(candidate, request);
    return {
      candidate,
      priced,
      costUsd,
      cacheSavingsUsd,
      meetsTier: TIER_RANK[candidate.tier] >= TIER_RANK[floor],
      fitsContext: resolvedContext(candidate) >= neededContext,
    };
  });

  const byPreference = (a: (typeof scored)[number], b: (typeof scored)[number]): number => {
    if (a.priced !== b.priced) return a.priced ? -1 : 1;
    if (a.costUsd !== b.costUsd) return a.costUsd - b.costUsd;
    return TIER_RANK[a.candidate.tier] - TIER_RANK[b.candidate.tier];
  };

  const eligible = scored
    .filter((entry) => entry.meetsTier && entry.fitsContext)
    .sort(byPreference);
  const meetsFloor = eligible.length > 0;
  // No candidate meets the floor/context: fall back to the strongest that
  // fits (capability first), and say so — never silently pretend the floor
  // was met.
  const pool = meetsFloor
    ? eligible
    : [...scored].sort((a, b) => {
        if (a.fitsContext !== b.fitsContext) return a.fitsContext ? -1 : 1;
        if (TIER_RANK[a.candidate.tier] !== TIER_RANK[b.candidate.tier]) {
          return TIER_RANK[b.candidate.tier] - TIER_RANK[a.candidate.tier];
        }
        return byPreference(a, b);
      });
  const chosen = pool[0];
  const overBudget =
    request.remainingBudgetUsd !== undefined &&
    chosen.priced &&
    chosen.costUsd > request.remainingBudgetUsd;

  const reason = !meetsFloor
    ? `No candidate meets the ${floor} floor for ${request.kind} within context; ` +
      `picked the strongest available (${chosen.candidate.model}).`
    : overBudget
      ? `Cheapest ${floor}-tier model for ${request.kind} is ${chosen.candidate.model} ` +
        `at ~$${chosen.costUsd.toFixed(4)}, above the remaining budget.`
      : `Cheapest ${floor}-tier model for ${request.kind}: ${chosen.candidate.model} ` +
        `at ~$${chosen.costUsd.toFixed(4)} estimated.`;

  return {
    model: chosen.candidate.model,
    tier: chosen.candidate.tier,
    estimatedCostUsd: chosen.costUsd,
    estimatedCacheSavingsUsd: chosen.cacheSavingsUsd,
    meetsFloor,
    overBudget,
    fallbacks: pool.slice(1).map((entry) => entry.candidate.model),
    reason,
  };
}
