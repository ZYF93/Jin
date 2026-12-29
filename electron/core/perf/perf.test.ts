import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { BENCH_DEFAULT_FILES, runScanBenchmark } from "./bench-fixture";
import { formatPerfReport, PerfRecorder } from "./perf";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe("PerfRecorder (item 40)", () => {
  it("records named segments and formats a one-line report", async () => {
    const recorder = new PerfRecorder();
    expect(recorder.measure("sync", () => 42)).toBe(42);
    await recorder.measureAsync("async", async () => undefined);
    recorder.record("external", 12.345);
    recorder.record("bad", Number.NaN);
    const report = recorder.report();
    expect(report.segments.map((s) => s.name)).toEqual(["sync", "async", "external"]);
    expect(formatPerfReport("scan", report)).toContain("external 12.35ms");
  });
});

describe("5000-file scan benchmark fixture (item 40)", () => {
  it("cold + warm scan of 5000 files with perf segments and manifest cache hits", () => {
    const root = mkdtempSync(join(tmpdir(), "jin-bench-"));
    roots.push(root);
    const result = runScanBenchmark(root, BENCH_DEFAULT_FILES);
    expect(result.files).toBe(BENCH_DEFAULT_FILES);
    expect(result.totalTests).toBe(500);
    expect(result.selectedTests).toBeGreaterThan(0);
    expect(result.selectedTests).toBeLessThan(result.totalTests);
    for (const scan of [result.coldScan, result.warmScan]) {
      expect(scan.segments.map((s) => s.name)).toEqual(
        expect.arrayContaining(["collect", "parse", "graph"]),
      );
      // Loose ceiling: catches order-of-magnitude regressions, not CI noise.
      expect(scan.totalMs).toBeLessThan(30_000);
    }
    expect(result.coldScan.cacheMisses).toBe(BENCH_DEFAULT_FILES);
    expect(result.warmScan.cacheHits).toBe(BENCH_DEFAULT_FILES);
    expect(result.driftMs).toBeLessThan(10_000);
    expect(result.testImpactMs).toBeLessThan(10_000);
  }, 60_000);
});

describe("perf presentation (M7)", () => {
  it("presents, budgets, and finds the slowest segment", async () => {
    const { perfBudgetCheck, presentPerfReport, slowestPerfSegment } = await import("./perf");
    const report = {
      totalMs: 812,
      segments: [
        { name: "collect", ms: 40 },
        { name: "parse", ms: 700 },
      ],
    };
    expect(presentPerfReport("scan", report)).toBe("scan 812ms (collect 40ms, parse 700ms)");
    expect(presentPerfReport("scan", null)).toContain("not recorded");
    expect(perfBudgetCheck({ label: "scan", report }).status).toBe("skip");
    expect(perfBudgetCheck({ label: "scan", report, budgetMs: 1000 }).status).toBe("pass");
    expect(perfBudgetCheck({ label: "scan", report, budgetMs: 100 }).status).toBe("fail");
    expect(slowestPerfSegment(report)?.name).toBe("parse");
  });
});
