import { describe, expect, it } from "vite-plus/test";
import { BurnTracker, estimateImplementationCost } from "./cost-estimate";

describe("estimateImplementationCost (item 33)", () => {
  it("returns a range around the point estimate, USD only with known prices", () => {
    const unknown = estimateImplementationCost({
      scopeFiles: 10,
      tasks: 3,
      acceptanceCriteria: 4,
      repairRounds: 2,
    });
    expect(unknown.lowTokens).toBeLessThan(unknown.estimatedTokens);
    expect(unknown.highTokens).toBeGreaterThan(unknown.estimatedTokens);
    expect(unknown.estimatedCostUsd).toBeNull();
    expect(unknown.priceKnown).toBe(false);
    expect(unknown.basis.join(" ")).toContain("not guessed");

    const priced = estimateImplementationCost({
      scopeFiles: 10,
      tasks: 3,
      acceptanceCriteria: 4,
      repairRounds: 2,
      rates: { inputPerMillion: 5, outputPerMillion: 25 },
    });
    expect(priced.estimatedCostUsd).toBeGreaterThan(0);
    expect(priced.summary).toContain("$");
  });

  it("history only blends at/above the minimum sample", () => {
    const thin = estimateImplementationCost({
      scopeFiles: 5,
      tasks: 1,
      acceptanceCriteria: 1,
      historyAverageTokens: 500_000,
      historySamples: 2,
    });
    const enough = estimateImplementationCost({
      scopeFiles: 5,
      tasks: 1,
      acceptanceCriteria: 1,
      historyAverageTokens: 500_000,
      historySamples: 3,
    });
    expect(enough.estimatedTokens).toBeGreaterThan(thin.estimatedTokens);
    expect(thin.basis.join(" ")).toContain("structural estimate only");
    expect(enough.basis.join(" ")).toContain("blended");
  });

  it("flags estimates already over token/USD budgets", () => {
    const over = estimateImplementationCost({
      scopeFiles: 100,
      tasks: 10,
      acceptanceCriteria: 10,
      workers: 4,
      repairRounds: 2,
      rates: { inputPerMillion: 50, outputPerMillion: 250 },
      tokenBudget: 100_000,
      budgetUsd: 0.5,
    });
    expect(over.overTokenBudget).toBe(true);
    expect(over.overUsdBudget).toBe(true);
    expect(over.summary).toContain("over budget");
  });
});

describe("BurnTracker (item 33)", () => {
  it("warns at 80% and reports over at 100%, each exactly once", () => {
    const tracker = new BurnTracker(100_000);
    const first = tracker.record({ promptTokens: 50_000, completionTokens: 0 });
    expect(first.level).toBe("ok");
    expect(first.justCrossed).toEqual([]);
    const warned = tracker.record({ promptTokens: 35_000, completionTokens: 0 });
    expect(warned.level).toBe("warn");
    expect(warned.justCrossed).toEqual(["warn"]);
    const stillWarn = tracker.record({ promptTokens: 5_000, completionTokens: 0 });
    expect(stillWarn.justCrossed).toEqual([]);
    const over = tracker.record({ promptTokens: 20_000, completionTokens: 0 });
    expect(over.level).toBe("over");
    expect(over.justCrossed).toEqual(["over"]);
    expect(tracker.record({ promptTokens: 1, completionTokens: 0 }).justCrossed).toEqual([]);
  });

  it("tracks USD only at known prices and can cross on the USD budget", () => {
    const tracker = new BurnTracker(10_000_000, 1);
    const unpriced = tracker.record({ promptTokens: 100_000, completionTokens: 0 });
    expect(unpriced.usedCostUsd).toBeNull();
    expect(unpriced.level).toBe("ok");
    const priced = tracker.record(
      { promptTokens: 100_000, completionTokens: 0 },
      { inputPerMillion: 10, outputPerMillion: 10 },
    );
    expect(priced.usedCostUsd).toBeCloseTo(1, 6);
    expect(priced.level).toBe("over");
  });
});

describe("tier pricing + unpriced burn (M16/H15)", () => {
  it("prices repair/acceptance at cheap tier rates, not strong rates", () => {
    const strong = { inputPerMillion: 10, outputPerMillion: 30 };
    const cheap = { inputPerMillion: 1, outputPerMillion: 3 };
    const base = {
      scopeFiles: 10,
      tasks: 3,
      acceptanceCriteria: 4,
      workers: 2,
      repairRounds: 2,
      rates: strong,
    };
    const flat = estimateImplementationCost(base);
    const tiered = estimateImplementationCost({
      ...base,
      tierRates: { implement: strong, repair: cheap, acceptance: cheap },
    });
    expect(tiered.estimatedCostUsd).not.toBeNull();
    expect(tiered.estimatedCostUsd!).toBeLessThan(flat.estimatedCostUsd!);
    expect(tiered.priceKnown).toBe(true);
    expect(tiered.basis.join(" ")).toContain("per phase");
  });

  it("partial pricing is explicit when a tier price is unknown", () => {
    const estimate = estimateImplementationCost({
      scopeFiles: 5,
      tasks: 2,
      acceptanceCriteria: 2,
      repairRounds: 2,
      rates: { inputPerMillion: 10, outputPerMillion: 30 },
      tierRates: {
        implement: { inputPerMillion: 10, outputPerMillion: 30 },
        repair: null,
        acceptance: null,
      },
    });
    expect(estimate.priceKnown).toBe(false);
    expect(estimate.estimatedCostUsd).not.toBeNull();
    expect(estimate.basis.join(" ")).toContain("partial");
  });

  it("burn tracks unpriced calls instead of silently zeroing them", () => {
    const tracker = new BurnTracker(1_000_000, 5);
    tracker.record(
      { promptTokens: 100_000, completionTokens: 10_000 },
      { inputPerMillion: 10, outputPerMillion: 30 },
    );
    const snapshot = tracker.record({ promptTokens: 50_000, completionTokens: 5_000 }, null);
    expect(snapshot.pricePartial).toBe(true);
    expect(snapshot.unpricedCalls).toBe(1);
    expect(snapshot.unpricedTokens).toBe(55_000);
    expect(snapshot.summary).toContain("unpriced");
  });
});
