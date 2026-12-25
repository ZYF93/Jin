import { parentPort } from "node:worker_threads";
import type { JinConfig } from "../project/config";
import { listSourceFiles, scanProject, type ScanManifest, type ScanMember } from "../scan/scanner";

/**
 * Scan worker entry (C batch 9). Bundled by esbuild to
 * `dist-electron/scan-worker.cjs` (see package.json build:merge) and run
 * through worker_threads so the synchronous directory walk + file reads +
 * structural parsing of a scan never block the Electron main process.
 *
 * Protocol: one request per worker instance.
 *   in:  { id, kind: "scan" | "list", root, config, manifest?, lspFacts? }
 *   out: { id, ok: true, result } | { id, ok: false, error }
 * Cancellation is the parent terminating the worker; there is no in-band
 * abort message because the scan loop is synchronous and could not read it.
 */

export interface ScanWorkerRequest {
  id: number;
  kind: "scan" | "list";
  root: string;
  config: JinConfig;
  manifest?: ScanManifest;
  /** LSP facts as [path, members] entries (Maps do not cross postMessage). */
  lspFacts?: Array<[string, ScanMember[]]>;
}

if (!parentPort) {
  throw new Error("scan-worker-entry must run inside a worker thread");
}

parentPort.on("message", (request: ScanWorkerRequest) => {
  try {
    const result =
      request.kind === "list"
        ? listSourceFiles(request.root, request.config)
        : scanProject(request.root, request.config, {
            manifest: request.manifest,
            lspFacts: request.lspFacts ? new Map(request.lspFacts) : undefined,
          });
    parentPort?.postMessage({ id: request.id, ok: true, result });
  } catch (error) {
    parentPort?.postMessage({
      id: request.id,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    });
  }
});
