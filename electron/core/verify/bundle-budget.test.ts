import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vite-plus/test";
import {
  bundleResultToCheck,
  evaluateBundleBudget,
  formatBytes,
  scanBuildOutput,
} from "./bundle-budget";

const assets = [
  { path: "assets/index-abc.js", bytes: 300_000 },
  { path: "assets/vendor-def.js", bytes: 200_000 },
  { path: "assets/index-abc.css", bytes: 40_000 },
  { path: "index.html", bytes: 2_000 },
];

describe("evaluateBundleBudget", () => {
  it("passes within budget and reports totals", () => {
    const result = evaluateBundleBudget(assets, {
      totalBytes: 600_000,
      jsBytes: 500_000,
      cssBytes: 50_000,
    });
    expect(result.status).toBe("pass");
    expect(result.totals).toMatchObject({
      totalBytes: 542_000,
      jsBytes: 500_000,
      cssBytes: 40_000,
      assetCount: 4,
    });
  });

  it("fails with per-budget and per-asset violations sorted by overage", () => {
    const result = evaluateBundleBudget(assets, { jsBytes: 400_000, perAssetBytes: 250_000 });
    expect(result.status).toBe("fail");
    expect(result.violations.map((v) => v.budget)).toEqual(["jsBytes", "perAssetBytes"]);
    expect(result.violations[1].assetPath).toBe("assets/index-abc.js");
    expect(result.detail).toContain("over budget");
    expect(bundleResultToCheck(result)).toMatchObject({ name: "bundle-budget", status: "fail" });
  });

  it("skips (not vacuous pass) when no budgets configured", () => {
    const result = evaluateBundleBudget(assets, {});
    expect(result.status).toBe("skip");
    expect(result.detail).toContain("no bundle budgets");
  });

  it("fails (not empty pass) when budgets measure no assets", () => {
    expect(evaluateBundleBudget([], { totalBytes: 1000 }).status).toBe("fail");
    expect(evaluateBundleBudget([], { totalBytes: 1000 }).detail).toContain("no assets");
    expect(
      evaluateBundleBudget([{ path: "index.html", bytes: 10 }], { jsBytes: 1000 }).status,
    ).toBe("fail");
    expect(
      evaluateBundleBudget([{ path: "a.js", bytes: 10 }], { cssBytes: 1000 }).detail,
    ).toContain("no CSS assets");
  });

  it("formats bytes", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(2048)).toBe("2.0 KiB");
    expect(formatBytes(3 * 1024 * 1024)).toBe("3.00 MiB");
  });
});

describe("scanBuildOutput", () => {
  const dir = mkdtempSync(join(tmpdir(), "jin-bundle-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

  it("walks recursively, skips source maps, sorts paths, computes gzip", () => {
    mkdirSync(join(dir, "assets"), { recursive: true });
    writeFileSync(join(dir, "index.html"), "<html></html>");
    writeFileSync(join(dir, "assets", "app.js"), "console.log('hi');".repeat(100));
    writeFileSync(join(dir, "assets", "app.js.map"), "{}");
    writeFileSync(join(dir, "assets", "style.css"), "body{margin:0}");
    writeFileSync(join(dir, "assets", "notes.txt"), "ignored extension");

    const { assets: scanned, error } = scanBuildOutput(dir, { gzip: true });
    expect(error).toBeUndefined();
    expect(scanned.map((a) => a.path)).toEqual(["assets/app.js", "assets/style.css", "index.html"]);
    const js = scanned[0];
    expect(js.bytes).toBeGreaterThan(0);
    expect(js.gzipBytes).toBeGreaterThan(0);
    expect(js.gzipBytes!).toBeLessThan(js.bytes);

    const withMaps = scanBuildOutput(dir, { includeSourceMaps: true });
    expect(withMaps.assets.map((a) => a.path)).toContain("assets/app.js.map");
  });

  it("missing directory returns an error, not a throw", () => {
    const result = scanBuildOutput(join(dir, "does-not-exist"));
    expect(result.assets).toEqual([]);
    expect(result.error).toContain("not found");
  });
});
