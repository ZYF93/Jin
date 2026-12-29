import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { gzipSync } from "node:zlib";
import type { ImplementationCheck } from "../../../shared/ledger/types";

/**
 * Bundle-size budgets (batch 3, item 11): pure assertion over an asset
 * list plus a build-output scanner that produces that list.
 *
 * Budgets are in raw bytes of the files as built. Gzip sizes are
 * reported alongside (that is what users download), but budgets apply
 * to raw bytes unless a future config says otherwise — raw is what the
 * build controls directly and does not shift with compressor versions.
 * Source maps are excluded by default: they are not shipped to users
 * in most setups, and counting them makes the budget a function of
 * debug settings rather than product weight. Callers who do ship maps
 * pass `includeSourceMaps`.
 */

export interface BundleAsset {
  /** Path relative to the scanned build directory, POSIX separators. */
  path: string;
  bytes: number;
  gzipBytes?: number;
}

export interface BundleBudgets {
  totalBytes?: number;
  jsBytes?: number;
  cssBytes?: number;
  /** Largest single asset allowed (catches one chunk ballooning). */
  perAssetBytes?: number;
}

export interface BundleBudgetViolation {
  budget: keyof BundleBudgets;
  limitBytes: number;
  actualBytes: number;
  overByBytes: number;
  /** Offending asset path, for perAssetBytes violations. */
  assetPath?: string;
}

export interface BundleBudgetResult {
  status: "pass" | "fail" | "skip";
  violations: BundleBudgetViolation[];
  totals: {
    totalBytes: number;
    jsBytes: number;
    cssBytes: number;
    assetCount: number;
    largestAsset: BundleAsset | null;
  };
  detail: string;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function isJs(path: string): boolean {
  return /\.(m?js|cjs)$/i.test(path);
}
function isCss(path: string): boolean {
  return /\.css$/i.test(path);
}

/**
 * Assert budgets over an asset list. No budgets configured => "skip",
 * not a vacuous pass: a check that never asserts anything should say so.
 */
export function evaluateBundleBudget(
  assets: readonly BundleAsset[],
  budgets: BundleBudgets,
): BundleBudgetResult {
  const totals = {
    totalBytes: assets.reduce((sum, a) => sum + a.bytes, 0),
    jsBytes: assets.filter((a) => isJs(a.path)).reduce((sum, a) => sum + a.bytes, 0),
    cssBytes: assets.filter((a) => isCss(a.path)).reduce((sum, a) => sum + a.bytes, 0),
    assetCount: assets.length,
    largestAsset: assets.reduce<BundleAsset | null>(
      (max, a) => (max === null || a.bytes > max.bytes ? a : max),
      null,
    ),
  };

  const configured = (Object.keys(budgets) as (keyof BundleBudgets)[]).filter(
    (key) => budgets[key] !== undefined,
  );
  if (configured.length === 0) {
    return {
      status: "skip",
      violations: [],
      totals,
      detail: `no bundle budgets configured (${totals.assetCount} assets, ${formatBytes(totals.totalBytes)} total; largest ${totals.largestAsset ? `${totals.largestAsset.path} ${formatBytes(totals.largestAsset.bytes)}` : "none"})`,
    };
  }

  // Configured budgets over an empty/category-empty asset list are not
  // a pass: nothing was measured (build produced no output, or the scan
  // looked in the wrong directory).
  const emptyCategories: string[] = [];
  if (assets.length === 0) emptyCategories.push("no assets at all");
  if (budgets.jsBytes !== undefined && !assets.some((a) => isJs(a.path)))
    emptyCategories.push("no JS assets for the jsBytes budget");
  if (budgets.cssBytes !== undefined && !assets.some((a) => isCss(a.path)))
    emptyCategories.push("no CSS assets for the cssBytes budget");
  if (emptyCategories.length > 0) {
    return {
      status: "fail",
      violations: [],
      totals,
      detail:
        `bundle budgets configured but ${emptyCategories.join(" and ")} were found ` +
        `(${totals.assetCount} assets scanned); an empty bundle does not pass a budget — ` +
        "did the build run and is bundleDir pointing at its output?",
    };
  }

  const violations: BundleBudgetViolation[] = [];
  const checkTotal = (budget: "totalBytes" | "jsBytes" | "cssBytes", actual: number) => {
    const limit = budgets[budget];
    if (limit !== undefined && actual > limit) {
      violations.push({
        budget,
        limitBytes: limit,
        actualBytes: actual,
        overByBytes: actual - limit,
      });
    }
  };
  checkTotal("totalBytes", totals.totalBytes);
  checkTotal("jsBytes", totals.jsBytes);
  checkTotal("cssBytes", totals.cssBytes);
  if (budgets.perAssetBytes !== undefined) {
    for (const asset of assets) {
      if (asset.bytes > budgets.perAssetBytes) {
        violations.push({
          budget: "perAssetBytes",
          limitBytes: budgets.perAssetBytes,
          actualBytes: asset.bytes,
          overByBytes: asset.bytes - budgets.perAssetBytes,
          assetPath: asset.path,
        });
      }
    }
  }
  violations.sort((a, b) => b.overByBytes - a.overByBytes);

  const summary = `${totals.assetCount} assets, total ${formatBytes(totals.totalBytes)}, JS ${formatBytes(totals.jsBytes)}, CSS ${formatBytes(totals.cssBytes)}`;
  if (violations.length === 0) {
    return { status: "pass", violations, totals, detail: `bundle within budget (${summary})` };
  }
  const lines = violations.map(
    (v) =>
      `${v.budget}${v.assetPath ? ` (${v.assetPath})` : ""}: ${formatBytes(v.actualBytes)} exceeds ${formatBytes(v.limitBytes)} by ${formatBytes(v.overByBytes)}`,
  );
  return {
    status: "fail",
    violations,
    totals,
    detail: `bundle over budget (${summary}): ${lines.join("; ")}`,
  };
}

export function bundleResultToCheck(result: BundleBudgetResult): ImplementationCheck {
  return { name: "bundle-budget", status: result.status, detail: result.detail };
}

export interface ScanBuildOutputOptions {
  /** Extensions to include; default js/css/html + common static assets. */
  extensions?: readonly string[];
  includeSourceMaps?: boolean;
  /** Compute gzip sizes for js/css (reads those files). Default false. */
  gzip?: boolean;
  /** Recursion cap; default 12. */
  maxDepth?: number;
}

const DEFAULT_EXTENSIONS = [
  ".js",
  ".mjs",
  ".cjs",
  ".css",
  ".html",
  ".json",
  ".svg",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".avif",
  ".ico",
  ".woff",
  ".woff2",
  ".ttf",
  ".wasm",
];

/**
 * Walk a build output directory into a deterministic (path-sorted)
 * asset list. A missing directory returns an empty list plus `error`
 * rather than throwing, so the caller can report "build output not
 * found — did the build run?" as a check failure instead of crashing
 * the verify pipeline. Symlinks are not followed (cycle safety).
 */
export function scanBuildOutput(
  dir: string,
  options: ScanBuildOutputOptions = {},
): { assets: BundleAsset[]; error?: string } {
  if (!existsSync(dir)) {
    return { assets: [], error: `build output directory not found: ${dir} (did the build run?)` };
  }
  const extensions = new Set(
    (options.extensions ?? DEFAULT_EXTENSIONS).map((e) => e.toLowerCase()),
  );
  const maxDepth = options.maxDepth ?? 12;
  const assets: BundleAsset[] = [];

  let scanError: string | undefined;
  const walk = (current: string, depth: number): void => {
    if (depth > maxDepth) {
      scanError = `build output nested deeper than ${maxDepth} levels at ${current}; scan truncated, totals would undercount`;
      return;
    }
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch (error) {
      scanError = `could not read build output directory ${current}: ${error instanceof Error ? error.message : String(error)}`;
      return;
    }
    for (const entry of entries) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) {
        walk(path, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      const lower = entry.name.toLowerCase();
      if (lower.endsWith(".map") && !options.includeSourceMaps) continue;
      const dot = lower.lastIndexOf(".");
      const ext = dot === -1 ? "" : lower.slice(dot);
      if (!extensions.has(ext) && !(options.includeSourceMaps && ext === ".map")) continue;
      let bytes: number;
      try {
        bytes = statSync(path).size;
      } catch {
        continue;
      }
      const asset: BundleAsset = {
        path: relative(dir, path).split(sep).join("/"),
        bytes,
      };
      if (options.gzip && (isJs(lower) || isCss(lower))) {
        try {
          asset.gzipBytes = gzipSync(readFileSync(path)).length;
        } catch {
          // gzip size is advisory; a read race must not fail the scan.
        }
      }
      assets.push(asset);
    }
  };
  walk(dir, 0);
  assets.sort((a, b) => a.path.localeCompare(b.path));
  return scanError ? { assets, error: scanError } : { assets };
}
