import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import type { JinConfig } from "../project/config";
import {
  listSourceFiles,
  scanProject,
  type ScanManifest,
  type ScanMember,
  type ScanResult,
} from "../scan/scanner";
import type { ScanWorkerRequest } from "./scan-worker-entry";

/**
 * Run scan structure extraction in a worker thread (C batch 9).
 *
 * The worker bundle (`scan-worker.cjs`, esbuild output next to the main
 * bundle, asar-unpacked like merge-wal.cjs) does the synchronous walk /
 * read / parse. Failure handling is explicit, never silent:
 * - bundle missing (dev run before build:app, broken install), spawn
 *   failure, worker crash, or a worker-reported error all fall back to the
 *   in-process synchronous scan and return `via: "fallback"` with the
 *   reason, which the session surfaces as a scan warning;
 * - an aborted signal is NOT a fallback case: the worker is terminated and
 *   "Scan cancelled" propagates, so cancelling never re-runs the scan on
 *   the main thread.
 */

const MODULE_DIR = fileURLToPath(new URL(".", import.meta.url));

export interface ScanWorkerOutcome<T> {
  result: T;
  via: "worker" | "fallback";
  /** Why the worker was not used; present exactly when via is "fallback". */
  fallbackReason?: string;
}

export interface ScanWorkerOptions {
  signal?: AbortSignal;
  manifest?: ScanManifest;
  lspFacts?: ReadonlyMap<string, ScanMember[]>;
  /** Test/override hook: explicit worker bundle path. */
  workerPath?: string;
}

/** Locate the bundled worker, mirroring the merge-wal resolution order. */
export function resolveScanWorkerPath(override?: string): string | null {
  // An explicit override is authoritative: if it does not exist the caller
  // asked for that bundle, so report fallback instead of silently using
  // another one.
  if (override) return existsSync(override) ? override : null;
  const candidates = [
    process.env.JIN_SCAN_WORKER,
    // Packaged / built layout: next to the main bundle in dist-electron.
    join(MODULE_DIR, "scan-worker.cjs"),
    // Source layout (tests, dev): repo-root dist-electron build output.
    join(MODULE_DIR, "..", "..", "..", "dist-electron", "scan-worker.cjs"),
    join(process.cwd(), "dist-electron", "scan-worker.cjs"),
  ].filter((candidate): candidate is string => Boolean(candidate));
  for (const candidate of candidates) {
    const unpacked = candidate.replace(
      `${join("app.asar", "dist-electron")}`,
      `${join("app.asar.unpacked", "dist-electron")}`,
    );
    if (existsSync(unpacked)) return unpacked;
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function runInWorker<T>(
  workerPath: string,
  request: ScanWorkerRequest,
  signal?: AbortSignal,
): Promise<T> {
  return new Promise<T>((resolvePromise, rejectPromise) => {
    if (signal?.aborted) {
      rejectPromise(new Error("Scan cancelled"));
      return;
    }
    let settled = false;
    const worker = new Worker(workerPath);
    const finish = (settle: () => void): void => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      void worker.terminate().catch(() => undefined);
      settle();
    };
    const onAbort = (): void => {
      finish(() => rejectPromise(new Error("Scan cancelled")));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    worker.on("message", (message: { id: number; ok: boolean; result?: T; error?: string }) => {
      if (message.id !== request.id) return;
      if (message.ok) finish(() => resolvePromise(message.result as T));
      else finish(() => rejectPromise(new Error(message.error ?? "scan worker failed")));
    });
    worker.on("error", (error) => {
      finish(() => rejectPromise(error instanceof Error ? error : new Error(String(error))));
    });
    worker.on("exit", (code) => {
      if (code !== 0) {
        finish(() => rejectPromise(new Error(`scan worker exited with code ${code}`)));
      }
    });
    worker.postMessage(request);
  });
}

async function runScanJob<T>(
  kind: "scan" | "list",
  root: string,
  config: JinConfig,
  options: ScanWorkerOptions,
  fallback: () => T,
): Promise<ScanWorkerOutcome<T>> {
  if (options.signal?.aborted) throw new Error("Scan cancelled");
  const workerPath = resolveScanWorkerPath(options.workerPath);
  if (!workerPath) {
    return {
      result: fallback(),
      via: "fallback",
      fallbackReason: "scan worker bundle (dist-electron/scan-worker.cjs) not found",
    };
  }
  try {
    const result = await runInWorker<T>(
      workerPath,
      {
        id: 1,
        kind,
        root,
        config,
        manifest: options.manifest,
        lspFacts: options.lspFacts ? [...options.lspFacts.entries()] : undefined,
      },
      options.signal,
    );
    return { result, via: "worker" };
  } catch (error) {
    if (options.signal?.aborted) throw new Error("Scan cancelled");
    const reason = error instanceof Error ? error.message : String(error);
    return { result: fallback(), via: "fallback", fallbackReason: reason };
  }
}

/** Full structural scan, in the worker when available. */
export function scanProjectInWorker(
  root: string,
  config: JinConfig,
  options: ScanWorkerOptions = {},
): Promise<ScanWorkerOutcome<ScanResult>> {
  return runScanJob("scan", root, config, options, () =>
    scanProject(root, config, {
      signal: options.signal,
      manifest: options.manifest,
      lspFacts: options.lspFacts,
    }),
  );
}

/** Lightweight source listing for LSP discovery, in the worker when available. */
export function listSourceFilesInWorker(
  root: string,
  config: JinConfig,
  options: ScanWorkerOptions = {},
): Promise<ScanWorkerOutcome<{ files: string[]; warnings: string[] }>> {
  return runScanJob("list", root, config, options, () =>
    listSourceFiles(root, config, { signal: options.signal }),
  );
}
