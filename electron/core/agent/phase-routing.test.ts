import { describe, expect, it } from "vite-plus/test";
import {
  EMPTY_MODEL_TIERS,
  modelRoutingConfigured,
  normalizeModelTiers,
  resolvePhaseModel,
} from "./phase-routing";
import type { ProviderConfig } from "./provider";

const provider: ProviderConfig = {
  kind: "openai-compatible",
  baseUrl: "https://example.invalid/v1",
  model: "flagship-unknown-xyz",
  apiKey: "k",
  contextWindow: 200_000,
  inputPricePerMillion: 5,
  outputPricePerMillion: 25,
};

const tiers = { cheap: "cheap-unknown-xyz", standard: "mid-unknown-xyz", strong: "" };

describe("resolvePhaseModel (item 3)", () => {
  it("unconfigured tiers keep every phase on the main model", () => {
    for (const kind of [
      "plan",
      "scan-l0",
      "scan-l1",
      "scan-facet",
      "implement",
      "repair",
      "acceptance",
      "summary",
      "readonly",
    ] as const) {
      const resolved = resolvePhaseModel(provider, EMPTY_MODEL_TIERS, { kind });
      expect(resolved.provider.model).toBe(provider.model);
    }
    expect(modelRoutingConfigured(provider, EMPTY_MODEL_TIERS)).toBe(false);
  });

  it("cheap tier serves facet/summary/repair/acceptance/json-repair", () => {
    for (const kind of ["scan-facet", "summary", "repair", "acceptance", "json-repair"] as const) {
      const resolved = resolvePhaseModel(provider, tiers, { kind });
      expect(resolved.provider.model).toBe("cheap-unknown-xyz");
      expect(resolved.tier).toBe("cheap");
      expect(resolved.floor).toBe("cheap");
    }
  });

  it("standard serves scan-l1/readonly; strong (empty = main) serves plan/L0/implement", () => {
    for (const kind of ["scan-l1", "readonly"] as const) {
      expect(resolvePhaseModel(provider, tiers, { kind }).provider.model).toBe("mid-unknown-xyz");
    }
    for (const kind of ["plan", "scan-l0", "implement"] as const) {
      const resolved = resolvePhaseModel(provider, tiers, { kind });
      expect(resolved.provider.model).toBe(provider.model);
      expect(resolved.tier).toBe("strong");
    }
  });

  it("honours an explicitly configured tier model even when its price is unknown", () => {
    const resolved = resolvePhaseModel(provider, tiers, { kind: "scan-facet" });
    expect(resolved.provider.model).toBe("cheap-unknown-xyz");
    expect(resolved.summary).toContain("price unknown");
    expect(modelRoutingConfigured(provider, tiers)).toBe(true);
  });

  it("escalates up (never down) when the tier model's known context cannot hold the call", () => {
    // Main model window is the fallback context for unknown tier models;
    // shrink it so the cheap tier cannot fit, standard also cannot, and
    // the walk terminates on strong with the reason stated.
    const small = { ...provider, contextWindow: 10_000 };
    const resolved = resolvePhaseModel(small, tiers, {
      kind: "scan-facet",
      estimatedPromptTokens: 50_000,
      estimatedCompletionTokens: 4_000,
    });
    expect(resolved.tier).toBe("strong");
    expect(resolved.summary).toContain("escalated from cheap");
  });

  it("flags over-budget explicitly instead of downgrading the floor", () => {
    const resolved = resolvePhaseModel(provider, tiers, {
      kind: "implement",
      estimatedPromptTokens: 100_000,
      estimatedCompletionTokens: 10_000,
      remainingBudgetUsd: 0.01,
      remainingTokens: 1_000,
    });
    expect(resolved.tier).toBe("strong");
    expect(resolved.decision.overBudget).toBe(true);
    expect(resolved.overTokenBudget).toBe(true);
    expect(resolved.summary).toContain("OVER");
  });

  it("normalizeModelTiers cleans untrusted config", () => {
    expect(normalizeModelTiers(null)).toEqual(EMPTY_MODEL_TIERS);
    expect(normalizeModelTiers({ cheap: " a ", standard: 3, strong: "b" })).toEqual({
      cheap: "a",
      standard: "",
      strong: "b",
    });
  });
});

describe("unknown tier window + fallbacks (M17)", () => {
  it("does not inherit the main window; large calls escalate, fallbacks listed", () => {
    const resolved = resolvePhaseModel(provider, tiers, {
      kind: "scan-facet",
      estimatedPromptTokens: 100_000,
      estimatedCompletionTokens: 4_000,
    });
    expect(resolved.tier).not.toBe("cheap");
    expect(resolved.summary).toContain("window is unknown");
  });

  it("modest calls honour the explicit tier and expose fallback providers", () => {
    const resolved = resolvePhaseModel(provider, tiers, { kind: "repair" });
    expect(resolved.provider.model).toBe("cheap-unknown-xyz");
    expect(resolved.contextUnknown).toBe(true);
    expect(resolved.fallbackProviders.map((entry) => entry.model)).toEqual([
      "mid-unknown-xyz",
      "flagship-unknown-xyz",
    ]);
    expect(resolved.decision.fallbacks).toEqual(["mid-unknown-xyz", "flagship-unknown-xyz"]);
  });
});
