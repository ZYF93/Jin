import type {
  DeliveryMetrics,
  MetricsInsight,
  MetricsInsights,
  UsageMetrics,
} from "../../../shared/ipc";
import type { TaskMetricEvent } from "./task-metrics";
import type { UsageEntry } from "./usage";

/**
 * Metrics closed loop (41-item batch B, item 32): turn the recorded
 * delivery/usage ledgers into suggestions — model selection, budget
 * warnings — that are only ever suggestions. Nothing here changes a
 * setting, a tier mapping, or a budget; the user reads the evidence
 * (with sample sizes) and decides.
 *
 * Minimum-sample discipline is the point: a pass rate over two tasks
 * is an anecdote, so every conclusion names its sample size and the
 * threshold it needed, and below the threshold the only output is an
 * explicit "not enough data yet" note instead of a confident-sounding
 * recommendation built on noise.
 */

export const INSIGHT_MIN_TASKS = 5;
export const INSIGHT_MIN_MODEL_TASKS = 5;
export const INSIGHT_MIN_SCANS = 3;

export interface InsightsInput {
  events: readonly TaskMetricEvent[];
  usageEntries?: readonly UsageEntry[];
  usage: UsageMetrics;
  delivery: DeliveryMetrics;
  /** Per-implementation token budget (settings / default). */
  implementationTokenBudget?: number;
  /** Per-scan token budget. */
  scanTokenBudget?: number;
  /** USD budget the user set for implementation runs (0 = unset). */
  budgetUsd?: number;
}

interface ModelStats {
  model: string;
  completed: number;
  passed: number;
  tokens: number;
  costUsd: number;
  priced: number;
}

function modelStats(events: readonly TaskMetricEvent[]): ModelStats[] {
  const byModel = new Map<string, ModelStats>();
  for (const event of events) {
    if (event.kind !== "implementation" || !event.model) continue;
    if (event.outcome === "cancelled") continue;
    const stats = byModel.get(event.model) ?? {
      model: event.model,
      completed: 0,
      passed: 0,
      tokens: 0,
      costUsd: 0,
      priced: 0,
    };
    stats.completed += 1;
    if (event.outcome === "pass") stats.passed += 1;
    stats.tokens += Math.max(0, event.tokens);
    if (typeof event.costUsd === "number" && event.costUsd > 0) {
      stats.costUsd += event.costUsd;
      stats.priced += 1;
    }
    byModel.set(event.model, stats);
  }
  return [...byModel.values()].sort((a, b) => b.completed - a.completed);
}

export function computeMetricsInsights(input: InsightsInput): MetricsInsights {
  const { delivery, usage } = input;
  const suggestions: MetricsInsight[] = [];
  const models = modelStats(input.events);
  const eligibleModels = models.filter((stats) => stats.completed >= INSIGHT_MIN_MODEL_TASKS);

  // --- Model selection (suggestion only) ---
  if (eligibleModels.length >= 2) {
    const ranked = eligibleModels.map((stats) => ({
      ...stats,
      passRate: stats.passed / stats.completed,
      avgTokens: stats.tokens / stats.completed,
    }));
    // Reference = best pass rate; ties break toward the MORE expensive
    // model so a cheaper equal-pass model still surfaces as a saving
    // instead of becoming the reference and hiding itself.
    const best = [...ranked].sort(
      (a, b) => b.passRate - a.passRate || b.avgTokens - a.avgTokens,
    )[0]!;
    for (const candidate of ranked) {
      if (candidate.model === best.model) continue;
      const passGap = best.passRate - candidate.passRate;
      const tokenSaving =
        best.avgTokens > 0 ? (best.avgTokens - candidate.avgTokens) / best.avgTokens : 0;
      if (passGap <= 0.05 && tokenSaving >= 0.25) {
        suggestions.push({
          id: `model-cheaper-${candidate.model}`,
          kind: "model-selection",
          severity: "info",
          message:
            `${candidate.model} passes ${Math.round(candidate.passRate * 100)}% ` +
            `(${candidate.passed}/${candidate.completed}) at ~${Math.round(candidate.avgTokens / 1000)}k tokens/task, ` +
            `within 5 points of ${best.model} (${Math.round(best.passRate * 100)}%, ` +
            `${best.passed}/${best.completed}) for ${Math.round(tokenSaving * 100)}% fewer tokens. ` +
            "Consider it for more phases (tier mapping in Settings) — suggestion only, nothing was changed.",
          sampleSize: candidate.completed + best.completed,
          minimumSample: INSIGHT_MIN_MODEL_TASKS * 2,
        });
      } else if (candidate.passRate < 0.5 && passGap >= 0.2) {
        suggestions.push({
          id: `model-weak-${candidate.model}`,
          kind: "model-selection",
          severity: "warn",
          message:
            `${candidate.model} passes only ${Math.round(candidate.passRate * 100)}% ` +
            `(${candidate.passed}/${candidate.completed}) versus ${best.model} at ` +
            `${Math.round(best.passRate * 100)}% (${best.passed}/${best.completed}). ` +
            "Consider a stronger model for implementation — suggestion only, nothing was changed.",
          sampleSize: candidate.completed + best.completed,
          minimumSample: INSIGHT_MIN_MODEL_TASKS * 2,
        });
      }
    }
  } else if (eligibleModels.length === 1) {
    const only = eligibleModels[0]!;
    const passRate = only.passed / only.completed;
    if (passRate < 0.5) {
      suggestions.push({
        id: `model-weak-${only.model}`,
        kind: "model-selection",
        severity: "warn",
        message:
          `${only.model} passes ${Math.round(passRate * 100)}% of completed tasks ` +
          `(${only.passed}/${only.completed}). Consider a stronger implementation model or ` +
          "smaller task splits — suggestion only, nothing was changed.",
        sampleSize: only.completed,
        minimumSample: INSIGHT_MIN_MODEL_TASKS,
      });
    }
  }

  // --- Budget warnings ---
  const tokenBudget = input.implementationTokenBudget ?? 0;
  if (
    tokenBudget > 0 &&
    delivery.completed >= INSIGHT_MIN_TASKS &&
    delivery.averageTokensPerTask !== null &&
    delivery.averageTokensPerTask > tokenBudget * 0.8
  ) {
    suggestions.push({
      id: "budget-tokens-tight",
      kind: "budget",
      severity: delivery.averageTokensPerTask > tokenBudget ? "warn" : "info",
      message:
        `Average task burns ${delivery.averageTokensPerTask.toLocaleString()} tokens against a ` +
        `${tokenBudget.toLocaleString()} implementation budget ` +
        `(${Math.round((delivery.averageTokensPerTask / tokenBudget) * 100)}%, ` +
        `${delivery.completed} completed tasks). Runs will hard-stop mid-flight; consider ` +
        "raising the budget, splitting tasks, or routing repair/acceptance to a cheap tier.",
      sampleSize: delivery.completed,
      minimumSample: INSIGHT_MIN_TASKS,
    });
  }
  const scanBudget = input.scanTokenBudget ?? 0;
  if (
    scanBudget > 0 &&
    delivery.scans >= INSIGHT_MIN_SCANS &&
    delivery.averageScanTokens !== null &&
    delivery.averageScanTokens > scanBudget * 0.8
  ) {
    suggestions.push({
      id: "budget-scan-tight",
      kind: "budget",
      severity: delivery.averageScanTokens > scanBudget ? "warn" : "info",
      message:
        `Average scan burns ${delivery.averageScanTokens.toLocaleString()} tokens against a ` +
        `${scanBudget.toLocaleString()} scan budget (${delivery.scans} scans). ` +
        "Consider raising the scan budget or a cheaper facet tier so scans finish in one pass.",
      sampleSize: delivery.scans,
      minimumSample: INSIGHT_MIN_SCANS,
    });
  }
  const budgetUsd = input.budgetUsd ?? 0;
  if (budgetUsd > 0 && usage.pricedCalls > 0 && usage.costUsd > budgetUsd) {
    suggestions.push({
      id: "budget-usd-exceeded",
      kind: "budget",
      severity: "warn",
      message:
        `Recorded usage cost $${usage.costUsd.toFixed(2)} already exceeds the ` +
        `$${budgetUsd.toFixed(2)} USD budget (${usage.pricedCalls} priced calls; ` +
        "unpriced calls are not counted, so the true figure is higher).",
      sampleSize: usage.pricedCalls,
      minimumSample: 1,
    });
  }

  // --- Delivery-shape suggestions ---
  if (
    delivery.completed >= INSIGHT_MIN_TASKS &&
    delivery.firstPassRate !== null &&
    delivery.firstPassRate < 0.4
  ) {
    suggestions.push({
      id: "delivery-first-pass-low",
      kind: "delivery",
      severity: "info",
      message:
        `First-pass rate is ${Math.round(delivery.firstPassRate * 100)}% ` +
        `(${delivery.firstPass}/${delivery.completed}); most tasks need repair rounds ` +
        `(avg ${delivery.averageRepairRounds ?? "—"}). Tighter acceptance criteria or a ` +
        "stronger implementation model usually moves this more than more repair rounds.",
      sampleSize: delivery.completed,
      minimumSample: INSIGHT_MIN_TASKS,
    });
  }
  if (delivery.scans >= INSIGHT_MIN_SCANS && delivery.scansPartial / delivery.scans >= 0.5) {
    suggestions.push({
      id: "delivery-scans-partial",
      kind: "delivery",
      severity: "info",
      message:
        `${delivery.scansPartial}/${delivery.scans} scans finished partial. ` +
        "A larger scan budget or cheaper facet tier would let more scans complete in one pass.",
      sampleSize: delivery.scans,
      minimumSample: INSIGHT_MIN_SCANS,
    });
  }

  // --- Insufficient data is a stated result, not silence ---
  if (delivery.completed < INSIGHT_MIN_TASKS) {
    suggestions.push({
      id: "insufficient-data",
      kind: "insufficient-data",
      severity: "info",
      message:
        `Only ${delivery.completed} completed task(s) recorded; model-selection and budget ` +
        `conclusions need at least ${INSIGHT_MIN_TASKS}. Suggestions will appear once the ` +
        "sample is large enough — nothing is inferred from the current handful.",
      sampleSize: delivery.completed,
      minimumSample: INSIGHT_MIN_TASKS,
    });
  }

  return {
    suggestions,
    sampleSizes: {
      completedTasks: delivery.completed,
      scans: delivery.scans,
      modelsWithMinSample: eligibleModels.length,
    },
    minimumSamples: {
      tasks: INSIGHT_MIN_TASKS,
      modelTasks: INSIGHT_MIN_MODEL_TASKS,
      scans: INSIGHT_MIN_SCANS,
    },
  };
}
