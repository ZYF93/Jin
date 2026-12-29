import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildSync } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { openSqlite } from "../db/schema";
import type { JinConfig } from "../project/config";
import { RagStore } from "../rag/rag";
import { scanProject } from "../scan/scanner";
import { createRagClient } from "./rag-worker";

/**
 * Batch 14: the whole RagService (index, BGE/feature-hash vectors, search,
 * plan) runs in the persistent worker over the real esbuild bundle; a
 * missing bundle falls back in-process explicitly over the same store.
 */

const CONFIG: JinConfig = {
  version: 1,
  project: { name: "rag worker fixture", languages: ["typescript"] },
  scan: { roots: ["src"], ignore: [] },
  approval: { mode: "single", required: 1 },
  ui: { theme: "dark", glass: "subtle" },
};

let root: string;
let bundleDir: string;
let workerPath: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "jin-rag-worker-"));
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(
    join(root, "src", "invoice.ts"),
    "/** Calculate invoice totals and tax. */\nexport function invoiceTotal() { return 0; }\n",
  );
  writeFileSync(
    join(root, "src", "theme.ts"),
    "/** Resolve the color theme. */\nexport function resolveTheme() { return 'dark'; }\n",
  );
  bundleDir = mkdtempSync(join(tmpdir(), "jin-rag-bundle-"));
  workerPath = join(bundleDir, "scan-worker.cjs");
  buildSync({
    entryPoints: [join(process.cwd(), "electron/core/worker/scan-worker-entry.ts")],
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node20",
    outfile: workerPath,
    external: ["onnxruntime-node"],
    logLevel: "silent",
  });
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  rmSync(bundleDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe("rag worker", () => {
  it("indexes, searches and plans in the worker thread", async () => {
    const dbPath = join(root, "index.db");
    const client = createRagClient({
      dbPath,
      fallbackStore: () => null,
      workerPath,
    });
    try {
      expect(client.executionStatus().via).toBe("worker");
      await client.update(root, scanProject(root, CONFIG), null);
      const results = await client.search("invoice tax totals", 3);
      expect(results[0]?.path).toBe("src/invoice.ts");
      const plan = await client.plan("invoice tax totals");
      expect(plan.candidates[0]?.path).toBe("src/invoice.ts");
      expect(client.vectorizerStatus().vectorizer).toMatch(/bge|feature-hash/);
      // The worker persisted into index.db: a main-process store sees it.
      const db = openSqlite(dbPath);
      try {
        expect(new RagStore(db).count()).toBe(2);
      } finally {
        db.close();
      }
    } finally {
      client.dispose();
    }
  });

  it("times out a wedged worker and falls back instead of hanging", async () => {
    const wedged = join(bundleDir, "wedged-worker.cjs");
    writeFileSync(
      wedged,
      [
        'const { parentPort } = require("node:worker_threads");',
        'parentPort.on("message", (msg) => {',
        '  if (msg.kind === "rag-init") {',
        '    parentPort.postMessage({ id: msg.id, ok: true, result: { vectorizer: "feature-hash", degraded: true, reason: "missing" } });',
        "  }",
        "  // every later request hangs forever",
        "});",
      ].join("\n"),
    );
    const reasons: string[] = [];
    const client = createRagClient({
      dbPath: join(root, "index3.db"),
      fallbackStore: () => null,
      workerPath: wedged,
      requestTimeoutMs: 1000,
      onFallback: (reason) => reasons.push(reason),
    });
    try {
      await expect(client.update(root, scanProject(root, CONFIG), null)).rejects.toThrow(
        /timed out/,
      );
      expect(client.executionStatus().via).toBe("fallback");
      expect(reasons.join(" ")).toContain("timed out");
      // Later requests are served by the fallback, not queued behind the wedge.
      await client.update(root, scanProject(root, CONFIG), null);
      expect((await client.search("invoice tax", 3))[0]?.path).toBe("src/invoice.ts");
    } finally {
      client.dispose();
    }
  });

  it("falls back in-process explicitly when the bundle is missing", async () => {
    const reasons: string[] = [];
    const client = createRagClient({
      dbPath: join(root, "index2.db"),
      fallbackStore: () => null,
      workerPath: join(bundleDir, "does-not-exist.cjs"),
      onFallback: (reason) => reasons.push(reason),
    });
    try {
      expect(client.executionStatus().via).toBe("fallback");
      expect(client.executionStatus().fallbackReason).toContain("not found");
      expect(reasons).toHaveLength(1);
      await client.update(root, scanProject(root, CONFIG), null);
      const results = await client.search("color theme", 3);
      expect(results[0]?.path).toBe("src/theme.ts");
    } finally {
      client.dispose();
    }
  });
});
