import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { cachePath } from "../project/config";
import { cacheSavingsOf, costOf, UsageLedger } from "./usage";

const roots: string[] = [];

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "jin-usage-"));
  roots.push(root);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe("UsageLedger", () => {
  it("prices calls and persists them across a reload", () => {
    const root = tempRoot();
    const ledger = new UsageLedger(root);
    ledger.record(
      "implement",
      "model-a",
      { promptTokens: 1_000_000, completionTokens: 500_000 },
      { inputPerMillion: 3, outputPerMillion: 12 },
    );
    ledger.record(
      "plan",
      "model-a",
      { promptTokens: 1000, completionTokens: 0 },
      { inputPerMillion: 0, outputPerMillion: 0 },
    );

    expect(ledger.totals()).toEqual({
      calls: 2,
      promptTokens: 1_001_000,
      completionTokens: 500_000,
      totalTokens: 1_501_000,
      costUsd: 9,
      pricedCalls: 1,
      cachedPromptTokens: 0,
      cacheWriteTokens: 0,
      cacheHitRate: 0,
      cacheSavingsUsd: 0,
    });

    const reloaded = new UsageLedger(root);
    expect(reloaded.totals()).toEqual(ledger.totals());
    expect(reloaded.list().map((entry) => entry.source)).toEqual(["implement", "plan"]);
  });

  it("ignores empty responses and corrupt caches", () => {
    const root = tempRoot();
    const ledger = new UsageLedger(root);
    ledger.record(
      "eko",
      "model",
      { promptTokens: 0, completionTokens: 0 },
      { inputPerMillion: 3, outputPerMillion: 12 },
    );
    expect(ledger.totals().calls).toBe(0);

    mkdirSync(cachePath(root), { recursive: true });
    writeFileSync(join(cachePath(root), "usage.json"), "{not json", "utf8");
    expect(new UsageLedger(root).totals().calls).toBe(0);
  });
});

describe("UsageLedger.clear", () => {
  it("resets memory and file so entries cannot resurrect on next record", () => {
    const root = tempRoot();
    const ledger = new UsageLedger(root);
    ledger.record(
      "plan",
      "model",
      { promptTokens: 100, completionTokens: 50 },
      { inputPerMillion: 0, outputPerMillion: 0 },
    );
    expect(ledger.totals().calls).toBe(1);
    expect(ledger.clear()).toBe(true);
    expect(ledger.totals().calls).toBe(0);
    expect(existsSync(join(cachePath(root), "usage.json"))).toBe(false);
    ledger.record(
      "plan",
      "model",
      { promptTokens: 10, completionTokens: 0 },
      { inputPerMillion: 0, outputPerMillion: 0 },
    );
    expect(new UsageLedger(root).totals().calls).toBe(1);
    expect(new UsageLedger(root).totals().promptTokens).toBe(10);
  });
});

describe("costOf", () => {
  it("prices prompt and completion tokens per million independently", () => {
    expect(
      costOf(
        { promptTokens: 2_000_000, completionTokens: 250_000 },
        { inputPerMillion: 1.5, outputPerMillion: 6 },
      ),
    ).toBe(4.5);
  });
});

describe("prompt-cache accounting", () => {
  it("bills cache reads at the cache rate when configured", () => {
    const usage = { promptTokens: 1_000_000, completionTokens: 0, cachedPromptTokens: 800_000 };
    const rates = { inputPerMillion: 5, outputPerMillion: 25, cacheReadPerMillion: 0.5 };
    expect(costOf(usage, rates)).toBeCloseTo(1 + 0.4, 8);
    expect(cacheSavingsOf(usage, rates)).toBeCloseTo(3.6, 8);
  });

  it("never invents a discount without a cache rate, but still tracks tokens", () => {
    const root = tempRoot();
    const ledger = new UsageLedger(root);
    ledger.record(
      "implement",
      "model-a",
      { promptTokens: 1000, completionTokens: 10, cachedPromptTokens: 900 },
      { inputPerMillion: 5, outputPerMillion: 25 },
    );
    const totals = ledger.totals();
    expect(totals.cachedPromptTokens).toBe(900);
    expect(totals.costUsd).toBeCloseTo(0.005 + 0.00025, 8);
    expect(new UsageLedger(root).totals().cachedPromptTokens).toBe(900);
  });

  it("clamps cache subsets to the prompt total", () => {
    expect(
      costOf(
        { promptTokens: 100, completionTokens: 0, cachedPromptTokens: 500 },
        { inputPerMillion: 10, outputPerMillion: 0, cacheReadPerMillion: 1 },
      ),
    ).toBeCloseTo(0.0001, 8);
  });
});

describe("cache hit rate + recorded savings (A batch)", () => {
  it("totals report hit rate and savings summed at record-time rates", () => {
    const root = tempRoot();
    const ledger = new UsageLedger(root);
    ledger.record(
      "implement",
      "model-a",
      { promptTokens: 1_000_000, completionTokens: 0, cachedPromptTokens: 800_000 },
      { inputPerMillion: 5, outputPerMillion: 25, cacheReadPerMillion: 0.5 },
    );
    ledger.record(
      "plan",
      "model-a",
      { promptTokens: 1_000_000, completionTokens: 0, cachedPromptTokens: 200_000 },
      { inputPerMillion: 5, outputPerMillion: 25 },
    );
    const totals = ledger.totals();
    expect(totals.cacheHitRate).toBeCloseTo(0.5, 8);
    // Only the priced call contributes savings; the unconfigured one
    // must not invent a discount retroactively.
    expect(totals.cacheSavingsUsd).toBeCloseTo(3.6, 8);
    expect(new UsageLedger(root).totals().cacheSavingsUsd).toBeCloseTo(3.6, 8);
  });

  it("hit rate is null with no prompt tokens", () => {
    expect(new UsageLedger(tempRoot()).totals().cacheHitRate).toBeNull();
  });
});

describe("M19 atomic ledger + corrupt backup", () => {
  it("corrupt ledger is backed up, not silently zeroed", () => {
    const root = tempRoot();
    mkdirSync(cachePath(root), { recursive: true });
    writeFileSync(join(cachePath(root), "usage.json"), "{broken", "utf8");
    const ledger = new UsageLedger(root);
    expect(ledger.totals().calls).toBe(0);
    expect(ledger.corruptBackup).toBeTruthy();
    expect(existsSync(ledger.corruptBackup!)).toBe(true);
  });

  it("persist leaves no temp file behind and reloads cleanly", () => {
    const root = tempRoot();
    const ledger = new UsageLedger(root);
    ledger.record(
      "plan",
      "m",
      { promptTokens: 10, completionTokens: 5 },
      { inputPerMillion: 1, outputPerMillion: 1 },
    );
    expect(existsSync(join(cachePath(root), "usage.json.tmp"))).toBe(false);
    expect(new UsageLedger(root).totals().calls).toBe(1);
  });
});
