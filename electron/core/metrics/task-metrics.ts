import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EMPTY_DELIVERY_METRICS, type DeliveryMetrics } from "../../../shared/ipc";
import { ulid } from "../ids/ulid";
import { cachePath } from "../project/config";

/**
 * Local delivery-event ledger: `.jin/cache/task-metrics.json`, next to the
 * usage ledger. It records outcomes the WAL cannot reconstruct — failed and
 * cancelled implementation attempts, repair rounds, request-changes,
 * undos, scan completeness — so delivery metrics (first-pass rate, tokens
 * per task, …) have a real denominator instead of only counting successes
 * that reached the ledger.
 *
 * 口径 (counting rules):
 * - Only events recorded since this instrumentation landed exist. An old
 *   project with no file summarizes to zeroes/nulls with `since: null`;
 *   history is never back-filled or guessed from the WAL. (WAL-derived
 *   approval/drift/reuse metrics keep their own口径 in metrics.ts; the two
 *   are intentionally not merged, because WAL implementation records count
 *   committed versions while this ledger counts attempts, including the
 *   ones that never landed.)
 * - Token figures are usage-ledger deltas over the operation window, so
 *   they include every provider call the operation made (workers, repair,
 *   acceptance / semantic design), priced or not.
 * - Disposable cache like usage.json: deleting it resets delivery metrics
 *   and nothing else. Writes are best-effort; a corrupt file loads as empty.
 */

export type TaskMetricEvent =
  | {
      id: string;
      at: string;
      kind: "implementation";
      versionId: string;
      outcome: "pass" | "fail" | "cancelled";
      /** Repair rounds the verification pipeline ran (0 = first pass). */
      repairRounds: number;
      checksPassed: number;
      checksFailed: number;
      /** Model acceptance verdict; "none" when it never ran. */
      acceptance: "pass" | "fail" | "none";
      /** Provider tokens consumed by the attempt (usage-ledger delta). */
      tokens: number;
      /** Implementation (strong-tier) model, for model-selection insights. */
      model?: string;
      /** USD burned by the attempt when prices were known. */
      costUsd?: number;
    }
  | {
      id: string;
      at: string;
      kind: "scan";
      outcome: "complete" | "partial" | "failed" | "cancelled";
      /** Units left pending after a partial scan (0 otherwise). */
      pending: number;
      tokens: number;
    }
  | { id: string; at: string; kind: "request-changes"; versionId: string }
  | { id: string; at: string; kind: "undo"; versionId?: string };

export type TaskMetricEventInput =
  | Omit<Extract<TaskMetricEvent, { kind: "implementation" }>, "id" | "at">
  | Omit<Extract<TaskMetricEvent, { kind: "scan" }>, "id" | "at">
  | Omit<Extract<TaskMetricEvent, { kind: "request-changes" }>, "id" | "at">
  | Omit<Extract<TaskMetricEvent, { kind: "undo" }>, "id" | "at">;

const FILE = "task-metrics.json";
const MAX_EVENTS = 4000;

function counter(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

function isEvent(value: unknown): value is TaskMetricEvent {
  if (typeof value !== "object" || value === null) return false;
  const event = value as Record<string, unknown>;
  if (typeof event.id !== "string" || typeof event.at !== "string") return false;
  switch (event.kind) {
    case "implementation":
      return (
        typeof event.versionId === "string" &&
        (event.outcome === "pass" || event.outcome === "fail" || event.outcome === "cancelled") &&
        typeof event.repairRounds === "number" &&
        typeof event.checksPassed === "number" &&
        typeof event.checksFailed === "number" &&
        (event.acceptance === "pass" ||
          event.acceptance === "fail" ||
          event.acceptance === "none") &&
        typeof event.tokens === "number" &&
        (event.model === undefined || typeof event.model === "string") &&
        (event.costUsd === undefined || typeof event.costUsd === "number")
      );
    case "scan":
      return (
        (event.outcome === "complete" ||
          event.outcome === "partial" ||
          event.outcome === "failed" ||
          event.outcome === "cancelled") &&
        typeof event.pending === "number" &&
        typeof event.tokens === "number"
      );
    case "request-changes":
      return typeof event.versionId === "string";
    case "undo":
      return event.versionId === undefined || typeof event.versionId === "string";
    default:
      return false;
  }
}

/** Summarize recorded events. Pure; exported for tests. */
export function summarizeTaskMetrics(events: readonly TaskMetricEvent[]): DeliveryMetrics {
  if (events.length === 0) return { ...EMPTY_DELIVERY_METRICS };
  let tasks = 0;
  let passed = 0;
  let failed = 0;
  let cancelled = 0;
  let firstPass = 0;
  let taskTokens = 0;
  let repairRounds = 0;
  let acceptancePassed = 0;
  let acceptanceFailed = 0;
  let requestChanges = 0;
  let undos = 0;
  let scans = 0;
  let scansPartial = 0;
  let scanTokens = 0;
  for (const event of events) {
    switch (event.kind) {
      case "implementation":
        tasks += 1;
        taskTokens += counter(event.tokens);
        repairRounds += counter(event.repairRounds);
        if (event.acceptance === "pass") acceptancePassed += 1;
        else if (event.acceptance === "fail") acceptanceFailed += 1;
        if (event.outcome === "pass") {
          passed += 1;
          if (counter(event.repairRounds) === 0) firstPass += 1;
        } else if (event.outcome === "fail") failed += 1;
        else cancelled += 1;
        break;
      case "scan":
        scans += 1;
        scanTokens += counter(event.tokens);
        if (event.outcome === "partial") scansPartial += 1;
        break;
      case "request-changes":
        requestChanges += 1;
        break;
      case "undo":
        undos += 1;
        break;
    }
  }
  const completed = passed + failed;
  return {
    tasks,
    passed,
    failed,
    cancelled,
    firstPassRate: completed > 0 ? firstPass / completed : null,
    firstPass,
    completed,
    averageTokensPerTask: tasks > 0 ? Math.round(taskTokens / tasks) : null,
    averageRepairRounds: tasks > 0 ? Math.round((repairRounds / tasks) * 100) / 100 : null,
    acceptancePassed,
    acceptanceFailed,
    acceptanceRate:
      acceptancePassed + acceptanceFailed > 0
        ? acceptancePassed / (acceptancePassed + acceptanceFailed)
        : null,
    requestChanges,
    undos,
    scans,
    scansPartial,
    averageScanTokens: scans > 0 ? Math.round(scanTokens / scans) : null,
    since: events[0]?.at ?? null,
  };
}

export class TaskMetricsLedger {
  private events: TaskMetricEvent[] = [];
  private readonly root: string;

  constructor(root: string) {
    this.root = root;
    this.load();
  }

  private filePath(): string {
    return join(cachePath(this.root), FILE);
  }

  private load(): void {
    const path = this.filePath();
    if (!existsSync(path)) return;
    try {
      const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
      if (typeof parsed !== "object" || parsed === null) return;
      const events = (parsed as { events?: unknown }).events;
      if (!Array.isArray(events)) return;
      this.events = events.filter(isEvent).slice(-MAX_EVENTS);
    } catch {
      // Corrupt telemetry must never prevent a project from opening.
      this.events = [];
    }
  }

  private persist(): void {
    try {
      mkdirSync(cachePath(this.root), { recursive: true });
      writeFileSync(this.filePath(), JSON.stringify({ version: 1, events: this.events }), "utf8");
    } catch {
      // Best effort, like the usage ledger.
    }
  }

  record(input: TaskMetricEventInput): void {
    const event = { ...input, id: ulid(), at: new Date().toISOString() } as TaskMetricEvent;
    this.events.push(event);
    if (this.events.length > MAX_EVENTS) {
      this.events = this.events.slice(-MAX_EVENTS);
    }
    this.persist();
  }

  summary(): DeliveryMetrics {
    return summarizeTaskMetrics(this.events);
  }

  /**
   * Reset the ledger: drop the in-memory events AND delete the file.
   * Deleting only the file would resurrect every event on the next
   * record(), which re-persists the whole in-memory list.
   * Returns true when a file was removed.
   */
  clear(): boolean {
    this.events = [];
    try {
      unlinkSync(this.filePath());
      return true;
    } catch {
      return false;
    }
  }

  /** Test/debug helper: the raw, bounded ledger. */
  list(): TaskMetricEvent[] {
    return [...this.events];
  }
}
