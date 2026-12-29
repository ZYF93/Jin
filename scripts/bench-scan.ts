/**
 * Scan benchmark (batch B item 40): generates a deterministic
 * 5,000-file fixture in a temp dir and times cold scan, warm
 * (manifest-cached) scan, drift assessment and test-impact selection.
 *
 *   vpx ./scripts/bench-scan.ts [--files 5000] [--keep]
 *     [--max-cold-ms 30000] [--max-warm-ms 30000]
 *
 * Prints the perf presentation lines plus one JSON object so runs can
 * be diffed across machines/commits. With --max-*-ms (CI), exceeding
 * the ceiling exits 1: an order-of-magnitude regression gate, not a
 * precision measurement (fixture is single-language, no LSP/model).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BENCH_DEFAULT_FILES, runScanBenchmark } from "../electron/core/perf/bench-fixture";
import { perfBudgetCheck, presentPerfReport } from "../electron/core/perf/perf";

const args = process.argv.slice(2);
const value = (flag: string): number | undefined => {
  const i = args.indexOf(flag);
  if (i < 0) return undefined;
  const parsed = Number(args[i + 1]);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
};
const files = Math.max(1, Math.round(value("--files") ?? BENCH_DEFAULT_FILES));
const keep = args.includes("--keep");
const root = mkdtempSync(join(tmpdir(), "jin-bench-scan-"));
try {
  const result = runScanBenchmark(root, files);
  console.log(presentPerfReport("cold scan", result.coldScan));
  console.log(presentPerfReport("warm scan", result.warmScan));
  console.log(
    `drift ${result.driftMs}ms, test-impact ${result.testImpactMs}ms ` +
      `(${result.selectedTests}/${result.totalTests} tests selected)`,
  );
  console.log(JSON.stringify({ fixture: keep ? root : "(temp, removed)", ...result }, null, 2));
  const checks = [
    perfBudgetCheck({
      label: "cold scan",
      report: result.coldScan,
      budgetMs: value("--max-cold-ms"),
    }),
    perfBudgetCheck({
      label: "warm scan",
      report: result.warmScan,
      budgetMs: value("--max-warm-ms"),
    }),
  ];
  const failed = checks.filter((check) => check.status === "fail");
  for (const check of failed) console.error(`bench budget FAIL: ${check.detail}`);
  if (failed.length > 0) process.exit(1);
} finally {
  if (!keep) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
