import { describe, expect, it } from "vite-plus/test";
import {
  buildSummaryTranscript,
  chooseCompaction,
  implementationContextBlock,
  mergeSummaries,
  clipSummary,
  compactionThreshold,
  estimateMessagesTokens,
  estimateTokens,
  shouldCompact,
  splitForCompaction,
  summaryPrompt,
  trimConversation,
  type CompactionPolicy,
} from "./compaction";

describe("estimateMessagesTokens", () => {
  it("sums token estimates across messages", () => {
    expect(
      estimateMessagesTokens([
        { role: "user", content: "aaaa" },
        { role: "assistant", content: "bbbb" },
      ]),
    ).toBe(2);
  });
});

const policy: CompactionPolicy = { contextWindow: 100_000, ratio: 0.8, keepTurns: 2 };

describe("estimateTokens", () => {
  it("counts roughly a quarter of ASCII characters", () => {
    expect(estimateTokens("aaaa")).toBe(1);
    expect(estimateTokens("")).toBe(0);
  });
});

describe("shouldCompact", () => {
  it("trips when the conversation outgrows 45% of the usable budget", () => {
    const big = Array.from({ length: 4000 }, (_, index) => ({
      role: index % 2 ? "assistant" : "user",
      content: "x".repeat(400),
    }));
    expect(shouldCompact(big, policy)).toBe(true);
    expect(shouldCompact([], policy)).toBe(false);
  });
});

describe("splitForCompaction", () => {
  it("keeps whole turns and cuts on a user boundary", () => {
    const messages = [
      { role: "assistant", content: "a0" },
      { role: "user", content: "u1" },
      { role: "assistant", content: "a1" },
      { role: "user", content: "u2" },
      { role: "assistant", content: "a2" },
    ];
    const { older, recent } = splitForCompaction(messages, 2);
    expect(older.map((message) => message.content)).toEqual(["a0"]);
    expect(recent.map((message) => message.content)).toEqual(["u1", "a1", "u2", "a2"]);
  });
});

describe("trimConversation", () => {
  it("keeps user requests verbatim and clips assistant chatter to a tail", () => {
    const older = [
      { role: "user", content: "add a reset button" },
      { role: "assistant", content: "x".repeat(5_000) + " done and verified" },
    ];
    const text = trimConversation(older, { maxTurns: 40, assistantTailChars: 40 });
    expect(text).toContain("add a reset button");
    expect(text).toContain("done and verified");
    expect(text).not.toContain("x".repeat(5_000));
  });
});

describe("chooseCompaction", () => {
  it("prefers trim while the trimmed text fits the local budget", () => {
    const older = [
      { role: "user", content: "short" },
      { role: "assistant", content: "short" },
    ];
    expect(chooseCompaction(older, "auto", 10_000)).toBe("trim");
    expect(chooseCompaction(older, "llm", 10_000)).toBe("llm");
    expect(chooseCompaction([], "auto", 10)).toBe("none");
  });
});

describe("summarizers", () => {
  it("wraps a summary for planner injection and clips runaway output", () => {
    expect(summaryPrompt("abc")).toContain("abc");
    expect(summaryPrompt("  ")).toBe("");
    expect(clipSummary("z".repeat(40_000)).length).toBeLessThan(40_000);
    expect(compactionThreshold(policy)).toBeGreaterThan(0);
  });
});

describe("second compaction keeps the earliest decisions", () => {
  it("feeds the previous summary into the summarizer transcript", () => {
    const transcript = buildSummaryTranscript(
      [{ role: "user", content: "brand-new-request-42" }],
      "## Decisions\n- earliest decision: use SQLite",
    );
    expect(transcript).toContain("earliest decision: use SQLite");
    expect(transcript).toContain("brand-new-request-42");
    expect(transcript.indexOf("use SQLite")).toBeLessThan(
      transcript.indexOf("brand-new-request-42"),
    );
    expect(buildSummaryTranscript([{ role: "user", content: "only" }])).toBe("User: only");
  });

  it("mergeSummaries keeps both halves and marks clipping instead of cutting the tail", () => {
    const merged = mergeSummaries("old decision", "new decision");
    expect(merged).toContain("old decision");
    expect(merged).toContain("new decision");
    const clipped = mergeSummaries("o".repeat(30_000), "n".repeat(30_000), 4_000);
    expect(clipped.length).toBeLessThanOrEqual(4_000);
    expect(clipped).toContain("[summary truncated]");
    expect(clipped).toContain("Later turns");
    // Both halves are still present after clipping.
    expect(clipped).toContain("oooo");
    expect(clipped).toContain("nnnn");
    expect(mergeSummaries("", "fresh")).toBe("fresh");
    expect(mergeSummaries("old", "")).toBe("old");
  });

  it("chooseCompaction counts the previous summary against the local budget", () => {
    const older = [{ role: "user", content: "short" }];
    expect(chooseCompaction(older, "auto", 1_000)).toBe("trim");
    expect(chooseCompaction(older, "auto", 1_000, "x".repeat(10_000))).toBe("llm");
  });
});

describe("implementationContextBlock (worker prompt injection)", () => {
  it("carries the summary and recent user constraints, clipped with markers", () => {
    const block = implementationContextBlock("## Decisions\n- never touch legacy/", [
      "first request",
      "second: keep the API stable",
      "x".repeat(5_000),
    ]);
    expect(block).toContain("never touch legacy/");
    expect(block).toContain("keep the API stable");
    expect(block).toContain("[truncated]");
    expect(block.length).toBeLessThan(3_000);
  });

  it("is empty when there is nothing to inject", () => {
    expect(implementationContextBlock("", [])).toBe("");
    expect(implementationContextBlock("  ", ["  "])).toBe("");
  });
});
