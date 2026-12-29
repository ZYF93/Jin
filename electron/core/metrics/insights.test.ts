import { describe, expect, it } from "vite-plus/test";
import {
  EMPTY_DELIVERY_METRICS,
  type DeliveryMetrics,
  type UsageMetrics,
} from "../../../shared/ipc";
import { computeMetricsInsights } from "./insights";
import type { TaskMetricEvent } from "./task-metrics";

const usage: UsageMetrics = {
  calls: 0,
  promptTokens: 0,
  completionTokens: 0,
  totalTokens: 0,
  costUsd: 0,
  pricedCalls: 0,
};

function delivery(overrides: Partial<DeliveryMetrics>): DeliveryMetrics {
  return { ...EMPTY_DELIVERY_METRICS, ...overrides };
}

function impl(
  model: string,
  outcome: "pass" | "fail",
  tokens: number,
  index: number,
): TaskMetricEvent {
  return {
    id: `${model}-${index}`,
    at: "2026-12-29T00:00:00.000Z",
    kind: "implementation",
    versionId: "v1",
    outcome,
    repairRounds: 0,
    checksPassed: 1,
    checksFailed: 0,
    acceptance: "pass",
    tokens,
    model,
  };
}

describe("computeMetricsInsights (item 32)", () => {
  it("below minimum sample: only an explicit insufficient-data note, no conclusions", () => {
    const insights = computeMetricsInsights({
      events: [impl("a", "pass", 1000, 0), impl("a", "fail", 1000, 1)],
      usage,
      delivery: delivery({ completed: 2, tasks: 2 }),
      implementationTokenBudget: 100,
    });
    expect(insights.suggestions.map((s) => s.kind)).toEqual(["insufficient-data"]);
    expect(insights.suggestions[0]?.sampleSize).toBe(2);
    expect(insights.minimumSamples.tasks).toBe(5);
  });

  it("suggests the cheaper model when pass rate is within 5pp and tokens save >=25%", () => {
    const events = [
      ...Array.from({ length: 10 }, (_, i) =>
        impl("flagship", i < 9 ? "pass" : "fail", 200_000, i),
      ),
      ...Array.from({ length: 10 }, (_, i) => impl("cheap", i < 9 ? "pass" : "fail", 100_000, i)),
    ];
    const insights = computeMetricsInsights({
      events,
      usage,
      delivery: delivery({ completed: 20, tasks: 20, firstPassRate: 0.9, firstPass: 18 }),
    });
    const suggestion = insights.suggestions.find((s) => s.kind === "model-selection");
    expect(suggestion?.message).toContain("cheap");
    expect(suggestion?.message).toContain("suggestion only, nothing was changed");
    expect(suggestion?.sampleSize).toBe(20);
  });

  it("warns on a weak model and on budgets, still suggestion-only", () => {
    const events = Array.from({ length: 6 }, (_, i) =>
      impl("weak", i < 2 ? "pass" : "fail", 900_000, i),
    );
    const insights = computeMetricsInsights({
      events,
      usage: { ...usage, pricedCalls: 10, costUsd: 50 },
      delivery: delivery({
        completed: 6,
        tasks: 6,
        averageTokensPerTask: 900_000,
        firstPassRate: 0.9,
        firstPass: 5,
      }),
      implementationTokenBudget: 1_000_000,
      budgetUsd: 10,
    });
    const kinds = insights.suggestions.map((s) => s.id);
    expect(kinds).toContain("model-weak-weak");
    expect(kinds).toContain("budget-tokens-tight");
    expect(kinds).toContain("budget-usd-exceeded");
    for (const suggestion of insights.suggestions) {
      expect(suggestion.sampleSize).toBeGreaterThanOrEqual(suggestion.minimumSample > 1 ? 1 : 0);
    }
  });
});
