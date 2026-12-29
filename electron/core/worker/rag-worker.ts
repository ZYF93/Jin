import { Worker } from "node:worker_threads";
import type { ReuseCandidate, ReusePlan } from "../../../shared/ipc";
import type { Language } from "../../../shared/i18n";
import type { ArchSnapshot } from "../../../shared/ledger/types";
import { bgeModelStatus } from "../rag/bge";
import { RagService, RagStore, type RagVectorizerStatus } from "../rag/rag";
import type { ScanResult } from "../scan/scanner";
import { resolveScanWorkerPath } from "./scan-worker";

/**
 * RAG in a persistent worker thread (batch 14).
 *
 * Index building (file reads, tokenization, BGE embedding) and search
 * scoring used to run on the Electron main thread, where a large first
 * index or a 130 MB ONNX load stalls IPC and the window. The whole
 * RagService now lives in the scan-worker bundle (same esbuild output,
 * asar-unpacked) as a long-lived worker: it opens its own handle on the
 * project's index.db (WAL + busy_timeout, so it coexists with the main
 * process's LspStore handle) and answers update/search/plan/status.
 *
 * Failure handling is explicit, never silent:
 * - bundle missing (dev run before build:app, broken install) or worker
 *   crash: fall back to an in-process RagService over the same store and
 *   record `fallbackReason` (surfaced in diagnostics); the persisted
 *   index means search keeps working across the switch;
 * - a request that was in flight when the worker died rejects, so the
 *   caller sees that one failure instead of a fabricated empty result.
 */

export interface RagClient {
  update(root: string, scan: ScanResult, snapshot: ArchSnapshot | null): Promise<void>;
  search(query: string, limit?: number, language?: Language): Promise<ReuseCandidate[]>;
  plan(query: string, language?: Language): Promise<ReusePlan> | ReusePlan;
  vectorizerStatus(): RagVectorizerStatus;
  /** Where retrieval actually runs, and why it degraded if it did. */
  executionStatus(): { via: "worker" | "fallback"; fallbackReason?: string };
  dispose(): void;
}

export interface RagWorkerOptions {
  /** Project index.db path; the worker opens its own handle on it. */
  dbPath: string;
  /** Fallback store factory (main-process handle) used if no worker. */
  fallbackStore: () => RagStore | null;
  /** Test/override hook: explicit worker bundle path. */
  workerPath?: string;
  onFallback?: (reason: string) => void;
  /**
   * Per-request timeout override (ms). Defaults: init 30s, search/plan
   * 120s (first BGE load), update 15min (large first index). A timeout
   * terminates the worker and enters fallback: a hung ONNX session must
   * not leave every later request pending forever.
   */
  requestTimeoutMs?: number;
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

class WorkerRagClient implements RagClient {
  private worker: Worker | null = null;
  private fallback: RagService | null = null;
  private fallbackReason: string | undefined;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private cachedStatus: RagVectorizerStatus;
  private disposed = false;
  private ready: Promise<void> = Promise.resolve();
  /** Client-side request queue: timeouts start at dispatch, not enqueue. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: RagWorkerOptions) {
    const status = bgeModelStatus();
    this.cachedStatus =
      status === "available"
        ? { vectorizer: "bge", degraded: false, reason: null }
        : { vectorizer: "feature-hash", degraded: true, reason: status };
    const workerPath = resolveScanWorkerPath(options.workerPath);
    if (!workerPath) {
      this.enterFallback("rag worker bundle (dist-electron/scan-worker.cjs) not found");
      return;
    }
    try {
      this.worker = new Worker(workerPath);
    } catch (error) {
      this.enterFallback(error instanceof Error ? error.message : String(error));
      return;
    }
    this.worker.on(
      "message",
      (message: { id: number; ok: boolean; result?: unknown; error?: string }) => {
        const pending = this.pending.get(message.id);
        if (!pending) return;
        this.pending.delete(message.id);
        if (message.ok) pending.resolve(message.result);
        else pending.reject(new Error(message.error ?? "rag worker failed"));
      },
    );
    const onDead = (reason: string): void => {
      if (this.disposed || this.fallback) return;
      for (const pending of this.pending.values()) pending.reject(new Error(reason));
      this.pending.clear();
      this.enterFallback(reason);
    };
    this.worker.on("error", (error) =>
      onDead(error instanceof Error ? error.message : String(error)),
    );
    this.worker.on("exit", (code) => {
      if (code !== 0) onDead(`rag worker exited with code ${code}`);
    });
    // Requests wait for init; an init failure (bad db path, corrupt index)
    // enters fallback so later calls run in-process instead of rejecting
    // forever with "not initialized".
    this.ready = this.request("rag-init", { dbPath: options.dbPath })
      .then((status) => {
        if (status) this.cachedStatus = status as RagVectorizerStatus;
      })
      .catch((error: unknown) => {
        if (!this.disposed) {
          this.enterFallback(error instanceof Error ? error.message : String(error));
        }
      });
  }

  private enterFallback(reason: string): void {
    if (this.fallback) return;
    this.fallbackReason = reason;
    this.fallback = new RagService(this.options.fallbackStore());
    this.cachedStatus = this.fallback.vectorizerStatus();
    const worker = this.worker;
    this.worker = null;
    if (worker) void worker.terminate().catch(() => undefined);
    this.options.onFallback?.(reason);
  }

  private timeoutFor(kind: string): number {
    if (this.options.requestTimeoutMs !== undefined) return this.options.requestTimeoutMs;
    if (kind === "rag-init") return 30_000;
    if (kind === "rag-update") return 15 * 60_000;
    return 120_000;
  }

  private request(kind: string, payload: Record<string, unknown>): Promise<unknown> {
    const run = this.queue.catch(() => undefined).then(() => this.dispatch(kind, payload));
    this.queue = run;
    return run;
  }

  private dispatch(kind: string, payload: Record<string, unknown>): Promise<unknown> {
    if (this.disposed) return Promise.reject(new Error("rag worker disposed"));
    if (this.fallback || !this.worker) {
      return Promise.reject(new Error(this.fallbackReason ?? "rag worker unavailable"));
    }
    const id = this.nextId++;
    const timeoutMs = this.timeoutFor(kind);
    return new Promise<unknown>((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        const reason = `rag worker ${kind} timed out after ${timeoutMs}ms`;
        // The worker may be wedged inside ONNX; terminate it and serve
        // later requests from the in-process fallback instead of
        // queueing behind a request that will never answer.
        this.enterFallback(reason);
        rejectPromise(new Error(reason));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolvePromise(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          rejectPromise(error);
        },
      });
      this.worker?.postMessage({ id, kind, ...payload });
    });
  }

  async update(root: string, scan: ScanResult, snapshot: ArchSnapshot | null): Promise<void> {
    await this.ready;
    if (this.fallback) return this.fallback.update(root, scan, snapshot);
    const status = (await this.request("rag-update", { root, scan, snapshot })) as
      | RagVectorizerStatus
      | undefined;
    if (status) this.cachedStatus = status;
  }

  async search(query: string, limit = 8, language: Language = "en"): Promise<ReuseCandidate[]> {
    await this.ready;
    if (this.fallback) return this.fallback.search(query, limit, language);
    return (await this.request("rag-search", { query, limit, language })) as ReuseCandidate[];
  }

  async plan(query: string, language: Language = "en"): Promise<ReusePlan> {
    await this.ready;
    if (this.fallback) return this.fallback.plan(query, language);
    return (await this.request("rag-plan", { query, language })) as ReusePlan;
  }

  vectorizerStatus(): RagVectorizerStatus {
    return this.fallback ? this.fallback.vectorizerStatus() : this.cachedStatus;
  }

  executionStatus(): { via: "worker" | "fallback"; fallbackReason?: string } {
    return this.fallback
      ? { via: "fallback", fallbackReason: this.fallbackReason }
      : { via: "worker" };
  }

  dispose(): void {
    this.disposed = true;
    for (const pending of this.pending.values()) {
      pending.reject(new Error("rag worker disposed"));
    }
    this.pending.clear();
    const worker = this.worker;
    this.worker = null;
    if (worker) void worker.terminate().catch(() => undefined);
  }
}

export function createRagClient(options: RagWorkerOptions): RagClient {
  return new WorkerRagClient(options);
}

/** In-process client (tests, lightweight sessions): same interface, no worker. */
export function inProcessRagClient(service: RagService): RagClient {
  return {
    update: (root, scan, snapshot) => service.update(root, scan, snapshot),
    search: (query, limit, language) => service.search(query, limit, language),
    plan: (query, language) => service.plan(query, language),
    vectorizerStatus: () => service.vectorizerStatus(),
    executionStatus: () => ({ via: "fallback", fallbackReason: "in-process client" }),
    dispose: () => undefined,
  };
}
