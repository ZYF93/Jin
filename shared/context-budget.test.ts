import { describe, expect, it } from "vite-plus/test";
import {
  clipToTokenBudget,
  compactionThresholdTokens,
  estimateTokens,
  selectHistoryWithinBudget,
} from "./context-budget";

describe("compactionThresholdTokens (shared UI/backend口径)", () => {
  it("is 45% of the usable budget, not the raw window*ratio the UI used to show", () => {
    // 128k window, ratio 0.8: backend triggers at 46,080 (36% of window),
    // while the old UI marker claimed compaction at 102,400 (80%).
    expect(compactionThresholdTokens(128_000, 0.8)).toBe(46_080);
    expect(compactionThresholdTokens(128_000, 0.8)).not.toBe(102_400);
  });

  it("floors tiny windows and clamps the ratio", () => {
    expect(compactionThresholdTokens(1_000, 0.8)).toBe(6_000);
    expect(compactionThresholdTokens(100_000, 5)).toBe(45_000);
    expect(compactionThresholdTokens(100_000, 0)).toBe(6_000);
  });
});

describe("selectHistoryWithinBudget", () => {
  it("keeps everything under budget without a truncation note", () => {
    const selected = selectHistoryWithinBudget(
      [
        { role: "user", content: "first" },
        { role: "assistant", content: "second" },
      ],
      10_000,
      { summary: "Earlier summary" },
    );
    expect(selected.truncated).toBe(false);
    expect(selected.history.map((message) => message.content)).toEqual([
      "Earlier summary",
      "first",
      "second",
    ]);
  });

  it("selects by tokens newest-first and announces omitted older turns", () => {
    const messages = Array.from({ length: 30 }, (_, index) => ({
      role: index % 2 ? "assistant" : "user",
      content: `turn-${index} ${"x".repeat(400)}`,
    }));
    const selected = selectHistoryWithinBudget(messages, 2_000);
    expect(selected.truncated).toBe(true);
    expect(selected.omittedCount).toBeGreaterThan(0);
    expect(selected.tokens).toBeLessThanOrEqual(2_000);
    // The newest turn always survives; the omission is announced in-band.
    expect(selected.history[selected.history.length - 1]?.content).toContain("turn-29");
    expect(selected.history[0]?.content).toContain("[Context truncated:");
    expect(selected.history[0]?.content).toContain("omitted");
  });

  it("clips one oversized message with a marker instead of dropping recent turns", () => {
    const selected = selectHistoryWithinBudget(
      [
        { role: "user", content: "keep me" },
        { role: "assistant", content: "y".repeat(100_000) },
        { role: "user", content: "newest constraint" },
      ],
      4_000,
    );
    expect(selected.clippedCount).toBe(1);
    const clipped = selected.history.find((message) => message.content.includes("yyyy"));
    expect(clipped?.content).toContain("[truncated:");
    expect(selected.history[selected.history.length - 1]?.content).toBe("newest constraint");
    expect(selected.tokens).toBeLessThanOrEqual(4_000);
  });

  it("counts the summary against the budget", () => {
    const selected = selectHistoryWithinBudget(
      [{ role: "user", content: "z".repeat(4_000) }],
      1_000,
      { summary: "s".repeat(2_000) },
    );
    expect(selected.history[0]?.content).toBe("s".repeat(2_000));
    expect(selected.truncated).toBe(true);
  });
});

describe("clipToTokenBudget", () => {
  it("marks the cut and fits the budget", () => {
    const clipped = clipToTokenBudget("a".repeat(10_000), 100);
    expect(clipped).toContain("[truncated:");
    expect(estimateTokens(clipped)).toBeLessThanOrEqual(100);
    expect(clipToTokenBudget("short", 100)).toBe("short");
  });
});
