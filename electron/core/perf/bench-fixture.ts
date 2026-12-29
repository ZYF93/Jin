import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { JinConfig } from "../project/config";
import { assessArchitectureDrift } from "../scan/drift";
import { scanProject, type ScanResult } from "../scan/scanner";
import { planTestRun, selectionImportGraph } from "../verify/test-run-plan";
import { PerfRecorder, type PerfReport } from "./perf";

/**
 * Deterministic large-project fixture + benchmark (41-item batch B,
 * item 40). Generates N source files (default 5,000 — the scanner's
 * MAX_FILES ceiling) with a realistic import chain and test companions,
 * then times: cold structural scan, warm scan (manifest cache), drift
 * assessment, and test-impact selection. Same generator backs the
 * `bench:scan` script and the regression test, so the numbers a
 * developer prints locally are the numbers CI asserts shape on.
 */

export const BENCH_DEFAULT_FILES = 5_000;

export function benchConfig(): JinConfig {
  return {
    version: 1,
    project: { name: "bench", languages: ["TypeScript"] },
    scan: { roots: ["."], ignore: [] },
    approval: { mode: "single", required: 1 },
    ui: { theme: "dark", glass: "subtle" },
  };
}

/**
 * Write `fileCount` files under root: modules of 50 files, each file
 * importing the previous one (a chain the import graph must resolve),
 * every 10th file a test companion. Deterministic content — no RNG,
 * so timings compare across runs and machines.
 */
export function generateBenchFixture(root: string, fileCount = BENCH_DEFAULT_FILES): string[] {
  const paths: string[] = [];
  const perModule = 50;
  for (let index = 0; index < fileCount; index += 1) {
    const module = Math.floor(index / perModule);
    const dir = join(root, "src", `mod${module}`);
    mkdirSync(dir, { recursive: true });
    const isTest = index % 10 === 9;
    const name = isTest ? `file${index}.test.ts` : `file${index}.ts`;
    const relative = `src/mod${module}/${name}`;
    const previous =
      index > 0 && Math.floor((index - 1) / perModule) === module
        ? `import { value${index - 1} } from "./file${index - 1}${(index - 1) % 10 === 9 ? ".test" : ""}";\n`
        : "";
    const body = isTest
      ? `${previous}export const value${index} = ${index};\n// test companion\n`
      : `${previous}export const value${index} = ${index};\nexport function compute${index}(input: number): number {\n  return input + value${index};\n}\n`;
    writeFileSync(join(dir, name), body, "utf8");
    paths.push(relative);
  }
  return paths;
}

export interface BenchResult {
  files: number;
  coldScan: PerfReport & { cacheHits: number; cacheMisses: number };
  warmScan: PerfReport & { cacheHits: number; cacheMisses: number };
  driftMs: number;
  testImpactMs: number;
  selectedTests: number;
  totalTests: number;
  nodes: number;
  edges: number;
}

export function runScanBenchmark(root: string, fileCount = BENCH_DEFAULT_FILES): BenchResult {
  const paths = generateBenchFixture(root, fileCount);
  const config = benchConfig();

  const cold: ScanResult = scanProject(root, config);
  const warm: ScanResult = scanProject(root, config, { manifest: cold.manifest });

  const recorder = new PerfRecorder();
  recorder.measure("drift", () =>
    assessArchitectureDrift({
      nodes: {},
      previousManifest: cold.manifest,
      currentManifest: warm.manifest,
    }),
  );
  const testFiles = paths.filter((path) => path.endsWith(".test.ts"));
  const plan = recorder.measure("test-impact", () =>
    planTestRun({
      mode: "selected",
      scriptBody: "vitest run",
      changedFiles: [paths[0]!],
      testFiles,
      imports: selectionImportGraph(cold.manifest, new Set(paths)),
    }),
  );
  const report = recorder.report();
  const segmentMs = (name: string): number =>
    report.segments.find((segment) => segment.name === name)?.ms ?? 0;
  return {
    files: cold.stats.files,
    coldScan: cold.perf ?? { totalMs: 0, segments: [], cacheHits: 0, cacheMisses: 0 },
    warmScan: warm.perf ?? { totalMs: 0, segments: [], cacheHits: 0, cacheMisses: 0 },
    driftMs: segmentMs("drift"),
    testImpactMs: segmentMs("test-impact"),
    selectedTests: plan.selection?.tests.length ?? 0,
    totalTests: testFiles.length,
    nodes: cold.stats.nodes,
    edges: cold.stats.edges,
  };
}
