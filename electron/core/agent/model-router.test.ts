import { describe, expect, it } from "vite-plus/test";
import { estimateCallCostUsd, routeModel, type ModelCandidate } from "./model-router";
import { TokenBudget, TokenBudgetExceededError } from "./token-budget";

const CANDIDATES: ModelCandidate[] = [
  {
    model: "flagship",
    tier: "strong",
    rates: { inputPerMillion: 5, outputPerMillion: 25, cacheReadPerMillion: 0.5 },
    contextWindow: 200_000,
  },
  {
    model: "mid",
    tier: "standard",
    rates: { inputPerMillion: 1, outputPerMillion: 5 },
    contextWindow: 200_000,
  },
  {
    model: "mini",
    tier: "cheap",
    rates: { inputPerMillion: 0.2, outputPerMillion: 1 },
    contextWindow: 128_000,
  },
];

describe("routeModel", () => {
  it("routes bulk facet work to the cheap tier and planning to strong", () => {
    const facet = routeModel(CANDIDATES, {
      kind: "scan-facet",
      estimatedPromptTokens: 10_000,
      estimatedCompletionTokens: 2_000,
    });
    expect(facet.model).toBe("mini");
    expect(facet.meetsFloor).toBe(true);

    const plan = routeModel(CANDIDATES, {
      kind: "plan",
      estimatedPromptTokens: 10_000,
      estimatedCompletionTokens: 2_000,
    });
    expect(plan.model).toBe("flagship");
    expect(plan.fallbacks).toEqual([]);
  });

  it("skips candidates whose context cannot hold the call", () => {
    const decision = routeModel(CANDIDATES, {
      kind: "summary",
      estimatedPromptTokens: 150_000,
      estimatedCompletionTokens: 1_000,
    });
    expect(decision.model).toBe("mid");
  });

  it("flags over-budget instead of silently downgrading", () => {
    const decision = routeModel(CANDIDATES, {
      kind: "implement",
      estimatedPromptTokens: 100_000,
      estimatedCompletionTokens: 20_000,
      remainingBudgetUsd: 0.01,
    });
    expect(decision.model).toBe("flagship");
    expect(decision.overBudget).toBe(true);
    expect(decision.reason).toContain("above the remaining budget");
  });

  it("reports when no candidate meets the floor", () => {
    const decision = routeModel([CANDIDATES[2]], {
      kind: "plan",
      estimatedPromptTokens: 1_000,
      estimatedCompletionTokens: 100,
    });
    expect(decision.meetsFloor).toBe(false);
    expect(decision.model).toBe("mini");
  });

  it("never lets an unpriced candidate win by reading as free", () => {
    const decision = routeModel(
      [...CANDIDATES, { model: "mystery", tier: "cheap" as const, contextWindow: 128_000 }],
      { kind: "summary", estimatedPromptTokens: 10_000, estimatedCompletionTokens: 1_000 },
    );
    expect(decision.model).toBe("mini");
  });

  it("treats half-priced and unknown-context candidates as unknown, not free/infinite", () => {
    const halfPriced: ModelCandidate = {
      model: "half",
      tier: "cheap",
      rates: { inputPerMillion: 0, outputPerMillion: 5 },
      contextWindow: 128_000,
    };
    // Explicit zero input is a deliberate price, so this one IS known.
    expect(
      estimateCallCostUsd(halfPriced, {
        estimatedPromptTokens: 1000,
        estimatedCompletionTokens: 1000,
      }).priceKnown,
    ).toBe(true);
    const mystery: ModelCandidate = { model: "no-such-model-xyz", tier: "cheap" };
    const decision = routeModel([mystery, CANDIDATES[2]], {
      kind: "summary",
      estimatedPromptTokens: 10_000,
      estimatedCompletionTokens: 1_000,
    });
    // Unknown context cannot verify the fit, so the known candidate wins
    // and the mystery model is not silently treated as free + infinite.
    expect(decision.model).toBe("mini");
    expect(decision.priceKnown).toBe(true);
    expect(decision.contextKnown).toBe(true);
    const onlyMystery = routeModel([mystery], {
      kind: "summary",
      estimatedPromptTokens: 10_000,
      estimatedCompletionTokens: 1_000,
      remainingBudgetUsd: 0.0001,
    });
    expect(onlyMystery.priceKnown).toBe(false);
    expect(onlyMystery.contextKnown).toBe(false);
    expect(onlyMystery.meetsFloor).toBe(false);
    expect(onlyMystery.overBudget).toBe(false);
    expect(onlyMystery.reason).toContain("strongest available");
  });

  it("estimates prompt-cache savings only with a cache rate", () => {
    const withCache = estimateCallCostUsd(CANDIDATES[0], {
      estimatedPromptTokens: 100_000,
      estimatedCompletionTokens: 0,
      expectedCacheHitRatio: 0.8,
    });
    // 20k uncached @5 + 80k cached @0.5 = 0.10 + 0.04
    expect(withCache.costUsd).toBeCloseTo(0.14, 6);
    expect(withCache.cacheSavingsUsd).toBeCloseTo(0.36, 6);

    const noRate = estimateCallCostUsd(CANDIDATES[1], {
      estimatedPromptTokens: 100_000,
      estimatedCompletionTokens: 0,
      expectedCacheHitRatio: 0.8,
    });
    expect(noRate.cacheSavingsUsd).toBe(0);
    expect(noRate.costUsd).toBeCloseTo(0.1, 6);
  });
});

describe("TokenBudget", () => {
  it("crosses exactly once and keeps counting late events", () => {
    const budget = new TokenBudget(1_000);
    expect(budget.record({ promptTokens: 600, completionTokens: 100 }).justExceeded).toBe(false);
    const crossing = budget.record({ promptTokens: 200, completionTokens: 100 });
    expect(crossing.justExceeded).toBe(true);
    expect(crossing.exceeded).toBe(true);
    expect(budget.record({ promptTokens: 10, completionTokens: 0 }).justExceeded).toBe(false);
    expect(budget.exceededAt).toBe(2);
    expect(budget.snapshot().remainingTokens).toBe(0);
  });

  it("counts cached prompt tokens and gates pre-flight estimates", () => {
    const budget = new TokenBudget(1_000);
    budget.record({ promptTokens: 500, completionTokens: 0, cachedPromptTokens: 450 });
    expect(budget.snapshot().cachedPromptTokens).toBe(450);
    expect(budget.usedTokens).toBe(500);
    expect(() => budget.assertCanSpend(501)).toThrow(TokenBudgetExceededError);
    expect(() => budget.assertCanSpend(500)).not.toThrow();
  });

  it("rejects a non-positive limit", () => {
    expect(() => new TokenBudget(0)).toThrow();
  });
});

describe("TokenBudget in-flight reservation (H14)", () => {
  it("parallel reservations cannot each pass against the same remainder", () => {
    const budget = new TokenBudget(1_000);
    const releaseA = budget.reserve(600);
    expect(budget.snapshot().reservedTokens).toBe(600);
    expect(budget.remainingTokens).toBe(400);
    expect(() => budget.reserve(500)).toThrow(TokenBudgetExceededError);
    expect(() => budget.assertCanSpend(401)).toThrow(TokenBudgetExceededError);
    releaseA();
    releaseA(); // idempotent
    expect(budget.snapshot().reservedTokens).toBe(0);
    const releaseB = budget.reserve(500);
    releaseB();
  });
});
