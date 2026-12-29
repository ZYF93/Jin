import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { EMPTY_DELIVERY_METRICS } from "../../../shared/ipc";
import { summarizeTaskMetrics, TaskMetricsLedger, type TaskMetricEvent } from "./task-metrics";

const roots: string[] = [];

function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), "jin-task-metrics-"));
  roots.push(root);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function implementation(
  outcome: "pass" | "fail" | "cancelled",
  repairRounds: number,
  tokens: number,
  at: string,
): TaskMetricEvent {
  return {
    id: `impl-${at}`,
    at,
    kind: "implementation",
    versionId: "v1",
    outcome,
    repairRounds,
    checksPassed: outcome === "pass" ? 3 : 1,
    checksFailed: outcome === "pass" ? 0 : 2,
    acceptance: outcome === "pass" ? "pass" : outcome === "fail" ? "fail" : "none",
    tokens,
  };
}

describe("summarizeTaskMetrics", () => {
  it("reports zeroes/nulls with no events (old project, nothing recorded)", () => {
    expect(summarizeTaskMetrics([])).toEqual(EMPTY_DELIVERY_METRICS);
  });

  it("computes first-pass rate over completed attempts, averages, and counts", () => {
    const events: TaskMetricEvent[] = [
      implementation("pass", 0, 1000, "2026-01-01T00:00:00.000Z"),
      implementation("pass", 2, 3000, "2026-01-02T00:00:00.000Z"),
      implementation("fail", 1, 2000, "2026-01-03T00:00:00.000Z"),
      implementation("cancelled", 0, 500, "2026-01-04T00:00:00.000Z"),
      { id: "rc1", at: "2026-01-05T00:00:00.000Z", kind: "request-changes", versionId: "v1" },
      { id: "rc2", at: "2026-01-06T00:00:00.000Z", kind: "request-changes", versionId: "v2" },
      { id: "u1", at: "2026-01-07T00:00:00.000Z", kind: "undo", versionId: "v1" },
      {
        id: "s1",
        at: "2026-01-08T00:00:00.000Z",
        kind: "scan",
        outcome: "complete",
        pending: 0,
        tokens: 4000,
      },
      {
        id: "s2",
        at: "2026-01-09T00:00:00.000Z",
        kind: "scan",
        outcome: "partial",
        pending: 7,
        tokens: 6000,
      },
    ];
    const summary = summarizeTaskMetrics(events);
    expect(summary.tasks).toBe(4);
    expect(summary.passed).toBe(2);
    expect(summary.failed).toBe(1);
    expect(summary.cancelled).toBe(1);
    // 1 first-pass of 3 completed (cancelled excluded from the denominator).
    expect(summary.firstPassRate).toBeCloseTo(1 / 3);
    expect(summary.firstPass).toBe(1);
    expect(summary.completed).toBe(3);
    expect(summary.averageTokensPerTask).toBe(Math.round(6500 / 4));
    expect(summary.averageRepairRounds).toBe(0.75);
    // Acceptance verdicts: 2 pass / 1 fail; the cancelled attempt ran no
    // acceptance ("none") and stays out of the rate.
    expect(summary.acceptancePassed).toBe(2);
    expect(summary.acceptanceFailed).toBe(1);
    expect(summary.acceptanceRate).toBeCloseTo(2 / 3);
    expect(summary.requestChanges).toBe(2);
    expect(summary.undos).toBe(1);
    expect(summary.scans).toBe(2);
    expect(summary.scansPartial).toBe(1);
    expect(summary.averageScanTokens).toBe(5000);
    expect(summary.since).toBe("2026-01-01T00:00:00.000Z");
  });

  it("null rates when only cancelled attempts exist", () => {
    const summary = summarizeTaskMetrics([
      implementation("cancelled", 0, 100, "2026-01-01T00:00:00.000Z"),
    ]);
    expect(summary.firstPassRate).toBeNull();
    expect(summary.acceptanceRate).toBeNull();
    expect(summary.averageTokensPerTask).toBe(100);
    expect(summary.averageScanTokens).toBeNull();
  });
});

describe("TaskMetricsLedger", () => {
  it("persists events and reloads them", () => {
    const root = fixture();
    const ledger = new TaskMetricsLedger(root);
    expect(ledger.summary()).toEqual(EMPTY_DELIVERY_METRICS);
    ledger.record({
      kind: "implementation",
      versionId: "v1",
      outcome: "pass",
      repairRounds: 0,
      checksPassed: 2,
      checksFailed: 0,
      acceptance: "pass",
      tokens: 1234,
    });
    ledger.record({ kind: "undo", versionId: "v1" });
    const reloaded = new TaskMetricsLedger(root);
    expect(reloaded.list()).toHaveLength(2);
    expect(reloaded.summary().tasks).toBe(1);
    expect(reloaded.summary().firstPassRate).toBe(1);
    expect(reloaded.summary().undos).toBe(1);
    expect(reloaded.summary().since).not.toBeNull();
  });

  it("clear resets memory and file so events cannot resurrect", () => {
    const root = fixture();
    const ledger = new TaskMetricsLedger(root);
    ledger.record({ kind: "undo", versionId: "v1" });
    expect(ledger.summary().undos).toBe(1);
    expect(ledger.clear()).toBe(true);
    expect(ledger.summary()).toEqual(EMPTY_DELIVERY_METRICS);
    expect(existsSync(join(root, ".jin", "cache", "task-metrics.json"))).toBe(false);
    ledger.record({ kind: "request-changes", versionId: "v1" });
    const reloaded = new TaskMetricsLedger(root);
    expect(reloaded.summary().undos).toBe(0);
    expect(reloaded.summary().requestChanges).toBe(1);
  });

  it("loads a corrupt file as empty instead of crashing", () => {
    const root = fixture();
    mkdirSync(join(root, ".jin", "cache"), { recursive: true });
    writeFileSync(join(root, ".jin", "cache", "task-metrics.json"), "{not json", "utf8");
    const ledger = new TaskMetricsLedger(root);
    expect(ledger.summary()).toEqual(EMPTY_DELIVERY_METRICS);
    ledger.record({ kind: "request-changes", versionId: "v1" });
    expect(new TaskMetricsLedger(root).summary().requestChanges).toBe(1);
  });

  it("drops malformed events on load", () => {
    const root = fixture();
    mkdirSync(join(root, ".jin", "cache"), { recursive: true });
    writeFileSync(
      join(root, ".jin", "cache", "task-metrics.json"),
      JSON.stringify({
        version: 1,
        events: [
          { id: "bad", at: "2026-01-01", kind: "implementation", outcome: "maybe" },
          { id: "ok", at: "2026-01-01T00:00:00.000Z", kind: "undo" },
        ],
      }),
      "utf8",
    );
    const ledger = new TaskMetricsLedger(root);
    expect(ledger.list()).toHaveLength(1);
    expect(ledger.summary().undos).toBe(1);
  });
});
