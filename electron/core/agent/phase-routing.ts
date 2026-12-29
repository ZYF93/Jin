import { presetFor } from "../../../shared/model-presets";
import type { ModelTierModels } from "../../../shared/ipc";
import {
  routeModel,
  TASK_TIER_FLOOR,
  type ModelCandidate,
  type ModelTier,
  type RouteDecision,
  type RoutedTaskKind,
} from "./model-router";
import type { ProviderConfig } from "./provider";

/**
 * Phase wiring for the model router (41-item batch B, item 3).
 *
 * Settings carry three explicit tier models (cheap / standard / strong;
 * empty = the main provider model). Each phase declares its kind and the
 * router floor decides the tier: plan / scan-L0 / implement stay strong,
 * scan-L1 / readonly standard, and the mechanical bulk — scan facets,
 * conversation summary, repair rounds, acceptance review, JSON repair —
 * runs on the cheap tier the user configured.
 *
 * An explicitly configured tier model is honoured even when its price is
 * unknown: the user naming a cheap model IS the decision, an unknown
 * price must not silently bounce the phase back to the flagship (that
 * was the pure cost-router behaviour, correct for unconfigured
 * candidates, wrong for an explicit mapping). Escalation happens only
 * when the tier model's KNOWN context window cannot hold the estimated
 * call — then the next tier up is used and the reason says so. The
 * floor is never lowered: over-budget is reported (`overBudget`), the
 * caller stops or warns explicitly instead of downgrading quietly.
 */

export type { ModelTierModels };

export const EMPTY_MODEL_TIERS: ModelTierModels = { cheap: "", standard: "", strong: "" };

const TIER_ORDER: readonly ModelTier[] = ["cheap", "standard", "strong"];

/** Largest estimated call trusted to a tier model of unknown window. */
export const UNKNOWN_WINDOW_TRUST_TOKENS = 32_000;

/** Normalize untrusted tier config (settings file / import) to three strings. */
export function normalizeModelTiers(raw: unknown): ModelTierModels {
  const record =
    typeof raw === "object" && raw !== null && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  const clean = (value: unknown): string =>
    typeof value === "string" ? value.trim().slice(0, 200) : "";
  return {
    cheap: clean(record.cheap),
    standard: clean(record.standard),
    strong: clean(record.strong),
  };
}

/** The model a tier resolves to: configured name, else the main model. */
export function tierModel(
  provider: ProviderConfig,
  tiers: ModelTierModels,
  tier: ModelTier,
): string {
  return tiers[tier].trim() || provider.model;
}

function candidateFor(
  provider: ProviderConfig,
  tiers: ModelTierModels,
  tier: ModelTier,
): ModelCandidate {
  const model = tierModel(provider, tiers, tier);
  const preset = presetFor(model);
  const isMain = model === provider.model;
  // Prices: the main model uses the user's configured rates (only when
  // both sides are set — 0 means "unset", not free). Tier models price
  // from presets inside the router; unknown stays unknown.
  const inputRate = provider.inputPricePerMillion ?? 0;
  const outputRate = provider.outputPricePerMillion ?? 0;
  const rates =
    isMain && inputRate > 0 && outputRate > 0
      ? { inputPerMillion: inputRate, outputPerMillion: outputRate }
      : undefined;
  // Context: preset when known; the main model uses its configured
  // window. An unknown tier model must NOT inherit the main window
  // (M17): that made escalation unreachable and a too-small real window
  // surfaced only as a provider error mid-run. Unknown stays unknown;
  // resolvePhaseModel honours the explicit tier for modest calls and
  // escalates large ones, stating the uncertainty either way.
  const contextWindow =
    preset && preset.contextWindow > 0
      ? preset.contextWindow
      : isMain
        ? provider.contextWindow
        : undefined;
  return {
    model,
    tier,
    ...(rates ? { rates } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
  };
}

export interface PhaseModelResolution {
  /** Provider config to call with (same endpoint/key, routed model). */
  provider: ProviderConfig;
  kind: RoutedTaskKind;
  /** Tier actually used (may be above the floor on context escalation). */
  tier: ModelTier;
  /** Capability floor for the phase. */
  floor: ModelTier;
  decision: RouteDecision;
  /** Estimated call size exceeds the remaining token budget. */
  overTokenBudget: boolean;
  /** True when the chosen tier model's context window is not known. */
  contextUnknown: boolean;
  /**
   * Higher-tier provider configs to retry on provider failure (M17:
   * fallbacks were computed by the router and never consumed). Same
   * endpoint/key, escalating model; empty when already strong/main.
   */
  fallbackProviders: ProviderConfig[];
  /** One-line human summary for logs / chat notices. */
  summary: string;
}

export interface PhaseModelRequest {
  kind: RoutedTaskKind;
  estimatedPromptTokens?: number;
  estimatedCompletionTokens?: number;
  /** Remaining USD budget for the run; over-budget is flagged, not hidden. */
  remainingBudgetUsd?: number;
  /** Remaining token budget for the run. */
  remainingTokens?: number;
}

/**
 * Resolve the provider for one phase. Pure: no settings reads, no calls.
 * Defaults estimate a modest call so context escalation still has a
 * yardstick when the caller cannot estimate (facet batches etc. pass
 * their real sizes where known).
 */
export function resolvePhaseModel(
  provider: ProviderConfig,
  tiers: ModelTierModels,
  request: PhaseModelRequest,
): PhaseModelResolution {
  const floor = TASK_TIER_FLOOR[request.kind];
  const estimatedPromptTokens = Math.max(0, Math.round(request.estimatedPromptTokens ?? 16_000));
  const estimatedCompletionTokens = Math.max(
    0,
    Math.round(request.estimatedCompletionTokens ?? 4_000),
  );
  const neededContext = estimatedPromptTokens + estimatedCompletionTokens;

  // Walk tiers from the floor upward: first tier whose known context
  // holds the call wins. The main model always terminates the walk
  // (its window is the configured one; if even that is too small the
  // call goes out on strong and the provider error is the honest
  // signal, exactly as before routing existed).
  const floorIndex = TIER_ORDER.indexOf(floor);
  let chosenTier: ModelTier = "strong";
  let escalatedFrom: ModelTier | null = null;
  let escalatedForUnknownWindow = false;
  for (let index = floorIndex; index < TIER_ORDER.length; index += 1) {
    const tier = TIER_ORDER[index]!;
    const candidate = candidateFor(provider, tiers, tier);
    const knownWindow = candidate.contextWindow;
    // Unknown window: honour the explicit tier for modest calls (the
    // user named it), but a large call escalates instead of discovering
    // the real window via a provider 400 after burning the attempt.
    const fits =
      knownWindow !== undefined
        ? knownWindow >= neededContext
        : neededContext <= UNKNOWN_WINDOW_TRUST_TOKENS;
    if (fits || tier === "strong") {
      chosenTier = tier;
      if (index > floorIndex) {
        escalatedFrom = floor;
        escalatedForUnknownWindow =
          candidateFor(provider, tiers, floor).contextWindow === undefined;
      }
      break;
    }
  }

  const candidate = candidateFor(provider, tiers, chosenTier);
  const contextUnknown = candidate.contextWindow === undefined;
  const fallbackProviders: ProviderConfig[] = [];
  for (let index = TIER_ORDER.indexOf(chosenTier) + 1; index < TIER_ORDER.length; index += 1) {
    const model = tierModel(provider, tiers, TIER_ORDER[index]!);
    if (model !== candidate.model && !fallbackProviders.some((entry) => entry.model === model)) {
      fallbackProviders.push(model === provider.model ? provider : { ...provider, model });
    }
  }
  const routed = routeModel([candidate], {
    kind: request.kind,
    minTier: floor,
    estimatedPromptTokens,
    estimatedCompletionTokens,
    ...(request.remainingBudgetUsd !== undefined
      ? { remainingBudgetUsd: request.remainingBudgetUsd }
      : {}),
  });
  const decision = { ...routed, fallbacks: fallbackProviders.map((entry) => entry.model) };
  const overTokenBudget =
    request.remainingTokens !== undefined && neededContext > request.remainingTokens;
  const model = candidate.model;
  const summary =
    `${request.kind} → ${model} (${chosenTier} tier` +
    `${escalatedFrom ? `, escalated from ${escalatedFrom}: ${escalatedForUnknownWindow ? `context ${neededContext} tokens is too large to trust to the ${escalatedFrom} model whose window is unknown` : `context ${neededContext} tokens exceeds the ${escalatedFrom} model's window`}` : ""})` +
    (contextUnknown ? ", context window unknown (not verified to fit)" : "") +
    (fallbackProviders.length
      ? `, fallback: ${fallbackProviders.map((entry) => entry.model).join(" → ")}`
      : "") +
    (decision.priceKnown
      ? `, est. $${decision.estimatedCostUsd.toFixed(4)}`
      : ", price unknown (estimate partial, not free)") +
    (decision.overBudget ? " — OVER the remaining USD budget" : "") +
    (overTokenBudget ? " — estimated call exceeds the remaining token budget" : "");
  return {
    provider: model === provider.model ? provider : { ...provider, model },
    kind: request.kind,
    tier: chosenTier,
    floor,
    decision,
    overTokenBudget,
    contextUnknown,
    fallbackProviders,
    summary,
  };
}

/**
 * True when any tier names a model different from the main one — i.e.
 * routing can actually change a phase's model. Callers use it to keep
 * notices (and behaviour) identical for unconfigured installs.
 */
export function modelRoutingConfigured(provider: ProviderConfig, tiers: ModelTierModels): boolean {
  return TIER_ORDER.some((tier) => {
    const model = tiers[tier].trim();
    return model !== "" && model !== provider.model;
  });
}
