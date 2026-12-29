/**
 * Minimal performance instrumentation (41-item batch B, item 40).
 *
 * Hot paths (structural scan today; drift/test-impact in the benchmark)
 * record named segment timings instead of one opaque total, so a
 * regression points at the segment that moved. The recorder is
 * allocation-light and always on: a handful of `performance.now()`
 * calls per scan is noise next to file IO, and always-on means the
 * numbers exist when a user reports "scan got slow", not only when a
 * developer remembered to enable a flag.
 */

export interface PerfSegment {
  name: string;
  ms: number;
}

export interface PerfReport {
  totalMs: number;
  segments: PerfSegment[];
}

export class PerfRecorder {
  private readonly startedAt = performance.now();
  private readonly segments: PerfSegment[] = [];

  /** Time a synchronous segment and return its value. */
  measure<T>(name: string, run: () => T): T {
    const start = performance.now();
    try {
      return run();
    } finally {
      this.segments.push({ name, ms: roundMs(performance.now() - start) });
    }
  }

  /** Time an async segment and return its value. */
  async measureAsync<T>(name: string, run: () => Promise<T>): Promise<T> {
    const start = performance.now();
    try {
      return await run();
    } finally {
      this.segments.push({ name, ms: roundMs(performance.now() - start) });
    }
  }

  /** Record an externally-measured segment (e.g. a worker round-trip). */
  record(name: string, ms: number): void {
    if (Number.isFinite(ms) && ms >= 0) {
      this.segments.push({ name, ms: roundMs(ms) });
    }
  }

  report(): PerfReport {
    return {
      totalMs: roundMs(performance.now() - this.startedAt),
      segments: [...this.segments],
    };
  }
}

function roundMs(ms: number): number {
  return Math.round(ms * 100) / 100;
}

/** One-line rendering: `scan 812ms (collect 40ms, parse 700ms, graph 60ms)`. */
export function formatPerfReport(label: string, report: PerfReport): string {
  const parts = report.segments.map((segment) => `${segment.name} ${segment.ms}ms`);
  return `${label} ${report.totalMs}ms${parts.length ? ` (${parts.join(", ")})` : ""}`;
}

/**
 * Presentation entry (audit M7): perf numbers existed but nothing
 * rendered them. `presentPerfReport` is the one-line form for logs /
 * scan warnings; `perfBudgetCheck` shapes a report as a check row so
 * a budget breach is visible in the same list as other checks.
 * Session wiring: log presentPerfReport("scan", scan.perf) after a
 * scan and/or surface it in scan state; bench:scan prints it too.
 */
export function presentPerfReport(label: string, report: PerfReport | null | undefined): string {
  if (!report) return `${label} perf: not recorded`;
  return formatPerfReport(label, report);
}

export function perfBudgetCheck(input: {
  label: string;
  report: PerfReport | null | undefined;
  /** Total-ms budget; omit for presentation-only (skip, never pass). */
  budgetMs?: number;
}): { name: string; status: "pass" | "fail" | "skip"; detail: string } {
  const name = `perf:${input.label}`;
  if (!input.report) {
    return { name, status: "skip", detail: `${input.label} perf not recorded; no budget verdict` };
  }
  const detail = presentPerfReport(input.label, input.report);
  if (input.budgetMs === undefined) {
    return { name, status: "skip", detail: `${detail} (no budget set; presentation only)` };
  }
  return input.report.totalMs <= input.budgetMs
    ? { name, status: "pass", detail: `${detail} within ${input.budgetMs}ms budget` }
    : { name, status: "fail", detail: `${detail} exceeds ${input.budgetMs}ms budget` };
}

/** Slowest segment, for "where did the time go" one-liners. */
export function slowestPerfSegment(report: PerfReport): PerfSegment | null {
  return report.segments.reduce<PerfSegment | null>(
    (slowest, segment) => (slowest === null || segment.ms > slowest.ms ? segment : slowest),
    null,
  );
}
