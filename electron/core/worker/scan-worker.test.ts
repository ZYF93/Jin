import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildSync } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import type { JinConfig } from "../project/config";
import { listSourceFilesInWorker, scanProjectInWorker } from "./scan-worker";

/**
 * C batch 9: scan structure extraction runs in a real worker thread over
 * the real esbuild bundle (same command as package.json build:merge);
 * missing/crashing workers fall back explicitly, abort never falls back.
 */

const CONFIG: JinConfig = {
  version: 1,
  project: { name: "fixture", languages: ["TypeScript"] },
  scan: { roots: ["."], ignore: [] },
  approval: { mode: "single", required: 1 },
  ui: { theme: "dark", glass: "subtle" },
};

let root: string;
let bundleDir: string;
let workerPath: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "jin-scan-worker-"));
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "a.ts"), "export const a = 1;\n");
  writeFileSync(join(root, "src", "b.ts"), 'import { a } from "./a";\nexport const b = a + 1;\n');
  // Bundles live outside the scanned fixture, or they would count as
  // source files in their own scan.
  bundleDir = mkdtempSync(join(tmpdir(), "jin-scan-bundle-"));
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

describe("scan worker", () => {
  it("scans in the worker thread and returns the structural result", async () => {
    const outcome = await scanProjectInWorker(root, CONFIG, { workerPath });
    expect(outcome.via).toBe("worker");
    expect(outcome.fallbackReason).toBeUndefined();
    expect(outcome.result.files.map((file) => file.path).sort()).toEqual(["src/a.ts", "src/b.ts"]);
    expect(outcome.result.stats.files).toBe(2);
  });

  it("lists source files in the worker thread", async () => {
    const outcome = await listSourceFilesInWorker(root, CONFIG, { workerPath });
    expect(outcome.via).toBe("worker");
    expect(outcome.result.files.sort()).toEqual(["src/a.ts", "src/b.ts"]);
  });

  it("falls back explicitly when the worker bundle is missing", async () => {
    const outcome = await scanProjectInWorker(root, CONFIG, {
      workerPath: join(bundleDir, "does-not-exist.cjs"),
    });
    expect(outcome.via).toBe("fallback");
    expect(outcome.fallbackReason).toContain("not found");
    expect(outcome.result.stats.files).toBe(2);
  });

  it("falls back explicitly when the worker crashes", async () => {
    const crashing = join(bundleDir, "crashing-worker.cjs");
    writeFileSync(crashing, "throw new Error('boom');\n");
    const outcome = await scanProjectInWorker(root, CONFIG, { workerPath: crashing });
    expect(outcome.via).toBe("fallback");
    expect(outcome.fallbackReason).toContain("boom");
    expect(outcome.result.stats.files).toBe(2);
  });

  it("abort propagates as cancellation and never falls back", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      scanProjectInWorker(root, CONFIG, { workerPath, signal: controller.signal }),
    ).rejects.toThrow("Scan cancelled");
  });
});
