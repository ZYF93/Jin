import { parentPort } from "node:worker_threads";
import type { ArchSnapshot } from "../../../shared/ledger/types";
import { openSqlite } from "../db/schema";
import type { JinConfig } from "../project/config";
import { RagService, RagStore } from "../rag/rag";
import {
  listSourceFiles,
  scanProject,
  type ScanManifest,
  type ScanMember,
  type ScanResult,
} from "../scan/scanner";

/**
 * Worker entry (C batch 9 scan, batch 14 RAG). Bundled by esbuild to
 * `dist-electron/scan-worker.cjs` (see package.json build:merge) and run
 * through worker_threads so neither the synchronous scan walk nor RAG
 * indexing/embedding/search scoring blocks the Electron main process.
 *
 * Protocol:
 *   scan/list: one request per worker instance (parent terminates after).
 *     in:  { id, kind: "scan" | "list", root, config, manifest?, lspFacts? }
 *   rag-*: one long-lived instance per project session.
 *     in:  { id, kind: "rag-init", dbPath }
 *          { id, kind: "rag-update", root, scan, snapshot }
 *          { id, kind: "rag-search", query, limit }
 *          { id, kind: "rag-plan", query }
 *   out: { id, ok: true, result } | { id, ok: false, error }
 * Cancellation of a scan is the parent terminating the worker; there is no
 * in-band abort message because the scan loop is synchronous.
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

interface RagWorkerRequest {
  id: number;
  kind: "rag-init" | "rag-update" | "rag-search" | "rag-plan";
  dbPath?: string;
  root?: string;
  scan?: ScanResult;
  snapshot?: ArchSnapshot | null;
  query?: string;
  limit?: number;
  language?: "en" | "zh";
}

if (!parentPort) {
  throw new Error("scan-worker-entry must run inside a worker thread");
}

let rag: RagService | null = null;
/**
 * RAG requests run strictly one at a time: an update mutates the index
 * while a search reads it, and two updates would interleave their doc
 * replacement. Scan/list requests are one-per-worker and unaffected.
 */
let ragChain: Promise<unknown> = Promise.resolve();

async function handleRag(request: RagWorkerRequest): Promise<unknown> {
  switch (request.kind) {
    case "rag-init": {
      if (!request.dbPath) throw new Error("rag-init requires dbPath");
      const db = openSqlite(request.dbPath);
      // The main process holds its own handle on the same WAL database
      // (LspStore); busy_timeout makes concurrent writers queue instead of
      // failing with SQLITE_BUSY.
      db.exec("PRAGMA busy_timeout = 5000;");
      rag = new RagService(new RagStore(db));
      rag.hydrate();
      return rag.vectorizerStatus();
    }
    case "rag-update": {
      if (!rag) throw new Error("rag worker not initialized");
      if (!request.root || !request.scan) throw new Error("rag-update requires root and scan");
      await rag.update(request.root, request.scan, request.snapshot ?? null);
      return rag.vectorizerStatus();
    }
    case "rag-search": {
      if (!rag) throw new Error("rag worker not initialized");
      return rag.search(request.query ?? "", request.limit ?? 8, request.language ?? "en");
    }
    case "rag-plan": {
      if (!rag) throw new Error("rag worker not initialized");
      return rag.plan(request.query ?? "", request.language ?? "en");
    }
  }
}

parentPort.on("message", (request: ScanWorkerRequest | RagWorkerRequest) => {
  const reply = (ok: boolean, payload: unknown): void => {
    parentPort?.postMessage(
      ok
        ? { id: request.id, ok: true, result: payload }
        : { id: request.id, ok: false, error: payload },
    );
  };
  if (request.kind.startsWith("rag-")) {
    const run = ragChain.catch(() => undefined).then(() => handleRag(request as RagWorkerRequest));
    ragChain = run;
    run.then(
      (result) => reply(true, result),
      (error: unknown) => reply(false, error instanceof Error ? error.message : String(error)),
    );
    return;
  }
  const scanRequest = request as ScanWorkerRequest;
  try {
    const result =
      scanRequest.kind === "list"
        ? listSourceFiles(scanRequest.root, scanRequest.config)
        : scanProject(scanRequest.root, scanRequest.config, {
            manifest: scanRequest.manifest,
            lspFacts: scanRequest.lspFacts ? new Map(scanRequest.lspFacts) : undefined,
          });
    reply(true, result);
  } catch (error) {
    reply(false, error instanceof Error ? error.message : String(error));
  }
});
