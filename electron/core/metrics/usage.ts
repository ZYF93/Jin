import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { UsageMetrics } from "../../../shared/ipc";
import { ulid } from "../ids/ulid";
import { cachePath } from "../project/config";

export type UsageSource = "plan" | "semantic" | "implement" | "eko" | "readonly";

export interface ProviderTokenUsage {
  /** Total prompt tokens, including prompt-cache reads/writes. */
  promptTokens: number;
  completionTokens: number;
  /** Subset of promptTokens served from prompt cache, when reported. */
  cachedPromptTokens?: number;
  /** Subset of promptTokens written to prompt cache, when reported. */
  cacheWriteTokens?: number;
}

export interface UsageEntry extends ProviderTokenUsage {
  cachedPromptTokens: number;
  cacheWriteTokens: number;
  id: string;
  at: string;
  source: UsageSource;
  model: string;
  costUsd: number;
  priced: boolean;
  /** USD saved by cache reads at record-time rates (0 when unconfigured). */
  cacheSavingsUsd: number;
}

export interface PriceRates {
  inputPerMillion: number;
  outputPerMillion: number;
  /**
   * USD per million cache-read prompt tokens. When unset, cached tokens are
   * billed at the full input rate (conservative: never invent a discount the
   * provider may not grant) but still tracked separately.
   */
  cacheReadPerMillion?: number;
  /** USD per million cache-write prompt tokens; unset = input rate. */
  cacheWritePerMillion?: number;
}

const FILE = "usage.json";
const MAX_ENTRIES = 4000;

function counter(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

function rate(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

export function costOf(usage: ProviderTokenUsage, rates: PriceRates): number {
  const input = counter(usage.promptTokens);
  const output = counter(usage.completionTokens);
  // Cache reads/writes are subsets of the prompt total; clamp so a provider
  // reporting them outside the total can never double-bill or go negative.
  const cacheRead = Math.min(input, counter(usage.cachedPromptTokens));
  const cacheWrite = Math.min(input - cacheRead, counter(usage.cacheWriteTokens));
  const uncached = input - cacheRead - cacheWrite;
  const cacheReadRate =
    rates.cacheReadPerMillion !== undefined
      ? rate(rates.cacheReadPerMillion)
      : rate(rates.inputPerMillion);
  const cacheWriteRate =
    rates.cacheWritePerMillion !== undefined
      ? rate(rates.cacheWritePerMillion)
      : rate(rates.inputPerMillion);
  const cost =
    (uncached / 1_000_000) * rate(rates.inputPerMillion) +
    (cacheRead / 1_000_000) * cacheReadRate +
    (cacheWrite / 1_000_000) * cacheWriteRate +
    (output / 1_000_000) * rate(rates.outputPerMillion);
  return Math.round(cost * 1e8) / 1e8;
}

/**
 * USD saved by prompt-cache reads versus billing them at the input rate.
 * Zero when no cache rate is configured — savings are never invented.
 */
export function cacheSavingsOf(usage: ProviderTokenUsage, rates: PriceRates): number {
  if (rates.cacheReadPerMillion === undefined) return 0;
  const cacheRead = Math.min(counter(usage.promptTokens), counter(usage.cachedPromptTokens));
  const saved =
    (cacheRead / 1_000_000) *
    Math.max(0, rate(rates.inputPerMillion) - rate(rates.cacheReadPerMillion));
  return Math.round(saved * 1e8) / 1e8;
}

function isEntry(value: unknown): value is UsageEntry {
  if (typeof value !== "object" || value === null) return false;
  const entry = value as Record<string, unknown>;
  return (
    typeof entry.id === "string" &&
    typeof entry.at === "string" &&
    (entry.source === "plan" ||
      entry.source === "semantic" ||
      entry.source === "implement" ||
      entry.source === "eko" ||
      entry.source === "readonly") &&
    typeof entry.model === "string" &&
    typeof entry.promptTokens === "number" &&
    typeof entry.completionTokens === "number" &&
    typeof entry.costUsd === "number" &&
    typeof entry.priced === "boolean"
  );
}

/**
 * Local provider usage ledger. It is deliberately a disposable cache: tokens
 * and costs are operational telemetry, not part of the architecture ledger, so
 * deleting `.jin/cache/usage.json` only resets the dashboard.
 */
export class UsageLedger {
  private entries: UsageEntry[] = [];
  /** Backup path when the on-disk ledger was corrupt at load (M19). */
  corruptBackup: string | null = null;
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
      const entries = (parsed as { entries?: unknown }).entries;
      if (!Array.isArray(entries)) return;
      this.entries = entries
        .filter(isEntry)
        .map((entry) => ({
          ...entry,
          cachedPromptTokens: counter(entry.cachedPromptTokens),
          cacheWriteTokens: counter(entry.cacheWriteTokens),
          // Entries recorded before savings tracking read as 0, never
          // reconstructed from today's rates.
          cacheSavingsUsd:
            typeof entry.cacheSavingsUsd === "number" &&
            Number.isFinite(entry.cacheSavingsUsd) &&
            entry.cacheSavingsUsd > 0
              ? entry.cacheSavingsUsd
              : 0,
        }))
        .slice(-MAX_ENTRIES);
    } catch {
      // A corrupt telemetry cache must never prevent a project from
      // opening — but silently zeroing history hides the loss (M19).
      // Keep a one-time backup beside it and flag it for the session.
      this.entries = [];
      this.corruptBackup = `${path}.corrupt-${Date.now()}`;
      try {
        copyFileSync(path, this.corruptBackup);
      } catch {
        this.corruptBackup = null;
      }
    }
  }

  private persist(): void {
    try {
      const dir = cachePath(this.root);
      mkdirSync(dir, { recursive: true });
      // Atomic tmp+rename (M19): a crash mid-write used to truncate
      // usage.json, and the next load silently zeroed all history.
      const target = this.filePath();
      const temp = `${target}.${process.pid}.${ulid()}.tmp`;
      writeFileSync(temp, JSON.stringify({ version: 1, entries: this.entries }), "utf8");
      renameSync(temp, target);
    } catch {
      // Usage is best-effort; the WAL and implementation work continue.
    }
  }

  record(source: UsageSource, model: string, usage: ProviderTokenUsage, rates: PriceRates): void {
    const promptTokens = counter(usage.promptTokens);
    const completionTokens = counter(usage.completionTokens);
    if (promptTokens === 0 && completionTokens === 0) return;
    // Priced only when every billed category has a rate: one known side
    // used to mark the entry priced while the other side billed at 0.
    const priced =
      (promptTokens === 0 || rate(rates.inputPerMillion) > 0) &&
      (completionTokens === 0 || rate(rates.outputPerMillion) > 0) &&
      (promptTokens > 0 || completionTokens > 0);
    const cachedPromptTokens = Math.min(promptTokens, counter(usage.cachedPromptTokens));
    const cacheWriteTokens = Math.min(
      promptTokens - cachedPromptTokens,
      counter(usage.cacheWriteTokens),
    );
    this.entries.push({
      id: ulid(),
      at: new Date().toISOString(),
      source,
      model,
      promptTokens,
      completionTokens,
      cachedPromptTokens,
      cacheWriteTokens,
      costUsd: costOf(
        { promptTokens, completionTokens, cachedPromptTokens, cacheWriteTokens },
        rates,
      ),
      priced,
      cacheSavingsUsd: cacheSavingsOf(
        { promptTokens, completionTokens, cachedPromptTokens, cacheWriteTokens },
        rates,
      ),
    });
    if (this.entries.length > MAX_ENTRIES) {
      this.entries = this.entries.slice(-MAX_ENTRIES);
    }
    this.persist();
  }

  totals(): UsageMetrics {
    const totals: UsageMetrics = {
      calls: this.entries.length,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      costUsd: 0,
      pricedCalls: 0,
      cachedPromptTokens: 0,
      cacheWriteTokens: 0,
      cacheHitRate: null,
      cacheSavingsUsd: 0,
    };
    for (const entry of this.entries) {
      totals.promptTokens += entry.promptTokens;
      totals.completionTokens += entry.completionTokens;
      totals.cachedPromptTokens = (totals.cachedPromptTokens ?? 0) + entry.cachedPromptTokens;
      totals.cacheWriteTokens = (totals.cacheWriteTokens ?? 0) + entry.cacheWriteTokens;
      totals.costUsd += entry.costUsd;
      totals.cacheSavingsUsd = (totals.cacheSavingsUsd ?? 0) + (entry.cacheSavingsUsd ?? 0);
      if (entry.priced) totals.pricedCalls += 1;
    }
    totals.totalTokens = totals.promptTokens + totals.completionTokens;
    totals.costUsd = Math.round(totals.costUsd * 1e8) / 1e8;
    totals.cacheSavingsUsd = Math.round((totals.cacheSavingsUsd ?? 0) * 1e8) / 1e8;
    totals.cacheHitRate =
      totals.promptTokens > 0
        ? Math.min(1, (totals.cachedPromptTokens ?? 0) / totals.promptTokens)
        : null;
    return totals;
  }

  /**
   * Reset the ledger: drop the in-memory entries AND delete the file.
   * Deleting only the file would resurrect every entry on the next
   * record(), which re-persists the whole in-memory list.
   * Returns true when a file was removed.
   */
  clear(): boolean {
    this.entries = [];
    try {
      unlinkSync(this.filePath());
      return true;
    } catch {
      return false;
    }
  }

  /** Test/debug helper: the raw, bounded ledger. */
  list(): UsageEntry[] {
    return [...this.entries];
  }
}
