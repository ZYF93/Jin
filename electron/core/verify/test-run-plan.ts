import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  importGraphFromManifest,
  isTestFile,
  selectImpactedTests,
  type TestImpactSelection,
} from "./test-impact";

/**
 * Test-run planning for project checks (41-item batch B, items 4 + 11):
 * test-impact selection wired into `runProjectChecks`, and opt-in
 * coverage artifact generation.
 *
 * Configuration lives in the project's own package.json:
 *   "jin": { "verify": {
 *     "testImpact": "shadow" | "selected" | "off",
 *     "coverage": true | { "mode": "auto" | "required", "threshold": 0.8,
 *                          "script": "test:coverage" }
 *   } }
 *
 * Default is shadow: the full suite still runs, and the check report
 * states what selection WOULD have run — evidence to trust the
 * selection before opting into `"selected"`, where only impacted
 * tests run. Every doubt falls back to the full suite with the reason
 * stated (unknown runner, compound script, uncovered changed code,
 * setup/fixture/snapshot changes, truncated discovery): a skipped
 * failing test is worse than a slow suite.
 *
 * Coverage is opt-in: when enabled Jin makes the test run produce the
 * artifact itself (vitest/jest coverage flags, or the configured
 * coverage script) instead of only grading an artifact that happens
 * to exist. `required` turns "no artifact produced" into a failure;
 * `auto` reports it as an explicit skip.
 */

export type TestImpactMode = "shadow" | "selected" | "off";

export interface CoverageVerifyConfig {
  enabled: boolean;
  mode: "auto" | "required";
  threshold?: number;
  /** Script that runs tests with coverage, replacing the test script. */
  script?: string;
}

export interface JinVerifyConfig {
  build?: string | false;
  scripts?: string[];
  testImpact?: TestImpactMode;
  coverage?: boolean | { mode?: "auto" | "required" | "off"; threshold?: number; script?: string };
}

export const DEFAULT_TEST_IMPACT_MODE: TestImpactMode = "shadow";

export function normalizeCoverageConfig(raw: JinVerifyConfig["coverage"]): CoverageVerifyConfig {
  if (raw === true) return { enabled: true, mode: "auto" };
  if (!raw || typeof raw !== "object") return { enabled: false, mode: "auto" };
  if (raw.mode === "off") return { enabled: false, mode: "auto" };
  return {
    enabled: true,
    mode: raw.mode === "required" ? "required" : "auto",
    ...(typeof raw.threshold === "number" && Number.isFinite(raw.threshold)
      ? { threshold: Math.min(1, Math.max(0, raw.threshold)) }
      : {}),
    ...(typeof raw.script === "string" && raw.script.trim() ? { script: raw.script.trim() } : {}),
  };
}

/** Validate jin.verify testImpact/coverage fields; returns error text or null. */
export function validateTestRunConfig(
  config: JinVerifyConfig,
  hasScript: (name: string) => boolean,
): string | null {
  const errors: string[] = [];
  if (
    config.testImpact !== undefined &&
    config.testImpact !== "shadow" &&
    config.testImpact !== "selected" &&
    config.testImpact !== "off"
  ) {
    errors.push('jin.verify.testImpact must be "shadow", "selected" or "off".');
  }
  const coverage = config.coverage;
  if (coverage !== undefined && typeof coverage !== "boolean") {
    if (typeof coverage !== "object" || coverage === null || Array.isArray(coverage)) {
      errors.push("jin.verify.coverage must be a boolean or an object.");
    } else {
      for (const key of Object.keys(coverage)) {
        if (key !== "mode" && key !== "threshold" && key !== "script") {
          errors.push(
            `jin.verify.coverage.${key} is not a known field (known: mode, threshold, script).`,
          );
        }
      }
      if (
        coverage.mode !== undefined &&
        coverage.mode !== "auto" &&
        coverage.mode !== "required" &&
        coverage.mode !== "off"
      ) {
        errors.push('jin.verify.coverage.mode must be "auto", "required" or "off".');
      }
      if (
        coverage.threshold !== undefined &&
        (typeof coverage.threshold !== "number" ||
          !Number.isFinite(coverage.threshold) ||
          coverage.threshold < 0 ||
          coverage.threshold > 1)
      ) {
        errors.push("jin.verify.coverage.threshold must be a number between 0 and 1.");
      }
      if (coverage.script !== undefined) {
        if (typeof coverage.script !== "string" || !coverage.script.trim()) {
          errors.push("jin.verify.coverage.script must be a non-empty script name.");
        } else if (!hasScript(coverage.script.trim())) {
          errors.push(
            `jin.verify.coverage.script names script "${coverage.script}" but package.json has no such script.`,
          );
        }
      }
    }
  }
  return errors.length ? errors.join(" ") : null;
}

/** Read jin.verify from a project root's package.json (defaults on any problem). */
export function loadJinVerifyConfig(root: string): {
  testImpact: TestImpactMode;
  coverage: CoverageVerifyConfig;
} {
  let config: JinVerifyConfig = {};
  try {
    const parsed = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
      jin?: { verify?: JinVerifyConfig };
    };
    if (parsed.jin?.verify && typeof parsed.jin.verify === "object") {
      config = parsed.jin.verify;
    }
  } catch {
    // Missing/unparseable package.json: defaults; the check stage
    // reports the parse failure itself.
  }
  return {
    testImpact:
      config.testImpact === "selected" || config.testImpact === "off"
        ? config.testImpact
        : DEFAULT_TEST_IMPACT_MODE,
    coverage: normalizeCoverageConfig(config.coverage),
  };
}

export type TestRunner = "vitest" | "jest" | "node" | "unknown";

/**
 * Detect the runner from a test script body. Compound scripts
 * (`vitest run && echo done`) are unknown: appended file arguments
 * would land on the last command, not the runner.
 */
export function detectTestRunner(scriptBody: string): TestRunner {
  const body = scriptBody.trim();
  if (/&&|\|\||[;|]/.test(body)) return "unknown";
  if (/\bvitest\b/.test(body) || /\bvp\s+test\b/.test(body)) return "vitest";
  if (/\bjest\b/.test(body)) return "jest";
  if (/\bnode\b[^&;|]*--test\b/.test(body)) return "node";
  return "unknown";
}

/** True when the script body already carries the `run` subcommand. */
function scriptHasRunSubcommand(scriptBody: string): boolean {
  return /\b(?:vitest|vp\s+test)\s+run\b/.test(scriptBody);
}

export interface TestRunPlan {
  /** What will actually execute. */
  execution: "full" | "selected";
  /** Extra argv appended after `manager run <script> --`. */
  args: string[];
  selection: TestImpactSelection | null;
  /** Human-readable report for the check detail. */
  report: string;
}

const FULL_SUITE_PATH =
  /(?:^|\/)(?:__mocks__|fixtures?|test-utils?|testing)(?:\/|$)|(?:^|\/)(?:setup|global-setup|test-setup|setup-tests?|conftest)[^/]*$|\.snap$/i;

/**
 * Plan one test-script execution. Pure: discovery/graph are inputs.
 * `changedFiles`/`testFiles`/`imports` are package-relative posix.
 */
export function planTestRun(input: {
  mode: TestImpactMode;
  scriptBody: string;
  changedFiles: readonly string[] | undefined;
  testFiles: readonly string[];
  imports?: Readonly<Record<string, readonly string[]>>;
  /** Discovery hit its cap: the test list may be incomplete. */
  discoveryTruncated?: boolean;
}): TestRunPlan {
  const full = (report: string, selection: TestImpactSelection | null = null): TestRunPlan => ({
    execution: "full",
    args: [],
    selection,
    report,
  });
  if (input.mode === "off") return full("Test impact selection is off (jin.verify.testImpact).");
  if (!input.changedFiles || input.changedFiles.length === 0) {
    return full("Changed-file scope unknown; running the full suite.");
  }
  if (input.discoveryTruncated) {
    return full("Test discovery was truncated; running the full suite rather than guessing.");
  }
  const infra = input.changedFiles.find((path) => FULL_SUITE_PATH.test(path));
  if (infra) {
    return full(
      `${infra} is test infrastructure (setup/fixture/mock/snapshot) that can affect ` +
        "tests no import edge names; running the full suite.",
    );
  }
  const selection = selectImpactedTests({
    changedFiles: input.changedFiles,
    testFiles: input.testFiles,
    ...(input.imports ? { imports: input.imports } : {}),
  });
  const total = input.testFiles.length;
  if (selection.mode === "full") {
    return full(`Test impact: ${selection.fullReason ?? "full suite selected."}`, selection);
  }
  if (selection.tests.length === 0) {
    // No test is impacted (docs-only change): still run the suite in
    // shadow, and in selected mode too — an empty selection must never
    // read as "tests passed" when nothing ran.
    return full(
      "Test impact: no test is linked to the changed files; running the full suite " +
        "so an empty selection never masquerades as a pass.",
      selection,
    );
  }
  const runner = detectTestRunner(input.scriptBody);
  const paths = selection.tests.map((test) => test.path);
  const summary =
    `${paths.length}/${total} test file(s) impacted ` +
    `(${paths.slice(0, 8).join(", ")}${paths.length > 8 ? ", …" : ""})`;
  if (input.mode === "shadow") {
    return full(
      `Test impact (shadow): would run ${summary}; full suite ran. ` +
        'Set jin.verify.testImpact="selected" to actually shrink the run.',
      selection,
    );
  }
  if (runner === "unknown") {
    return full(
      `Test impact: ${summary}, but the test script runner is not vitest/jest/node --test ` +
        `("${input.scriptBody.trim().slice(0, 80)}"), so file arguments cannot be passed safely; ` +
        "running the full suite.",
      selection,
    );
  }
  if (runner === "node" && /(?:\.(?:test|spec)\.[a-z]+|\*)/.test(input.scriptBody)) {
    // `node --test src/a.test.mjs …` already names its files; appending
    // the selection would run the union, not the selection.
    return full(
      `Test impact: ${summary}, but the node --test script already lists files/globs, ` +
        "so appended arguments cannot shrink it; running the full suite.",
      selection,
    );
  }
  const args =
    runner === "vitest"
      ? scriptHasRunSubcommand(input.scriptBody)
        ? paths
        : ["run", ...paths]
      : runner === "jest"
        ? ["--runTestsByPath", ...paths]
        : paths;
  return {
    execution: "selected",
    args,
    selection,
    report:
      `Test impact (selected): running ${summary} via ${runner}. ` +
      "Uncovered changed code, config and test-infra changes still force the full suite.",
  };
}

/**
 * Coverage argv for a runner, or null when Jin cannot make this runner
 * emit a parseable artifact (node --test coverage is text-only).
 */
export function coverageArgsFor(scriptBody: string): { runner: TestRunner; args: string[] } | null {
  const runner = detectTestRunner(scriptBody);
  if (runner === "vitest") {
    return {
      runner,
      args: [
        "--coverage",
        "--coverage.reporter=lcov",
        "--coverage.reporter=json",
        "--coverage.reportsDirectory=coverage",
      ],
    };
  }
  if (runner === "jest") {
    return {
      runner,
      args: [
        "--coverage",
        "--coverageReporters=lcov",
        "--coverageReporters=json",
        "--coverageDirectory=coverage",
      ],
    };
  }
  return null;
}

const DISCOVERY_SKIP = new Set([
  "node_modules",
  ".git",
  ".jin",
  "dist",
  "dist-electron",
  "coverage",
  "release",
  ".next",
  ".turbo",
  "target",
  "build",
  "out",
]);

/**
 * Discover test files under a package directory (package-relative
 * posix). Bounded: past the entry cap the result is marked truncated
 * and selection falls back to the full suite.
 */
export function discoverTestFiles(
  packageDir: string,
  cap = 20_000,
): { testFiles: string[]; truncated: boolean } {
  const testFiles: string[] = [];
  let seen = 0;
  let truncated = false;
  const walk = (dir: string, prefix: string): void => {
    if (truncated) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      seen += 1;
      if (seen > cap) {
        truncated = true;
        return;
      }
      if (entry.isSymbolicLink()) continue;
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (!DISCOVERY_SKIP.has(entry.name) && !entry.name.startsWith(".")) {
          walk(join(dir, entry.name), relative);
        }
      } else if (entry.isFile() && isTestFile(relative)) {
        testFiles.push(relative);
      }
    }
  };
  if (existsSync(packageDir)) walk(packageDir, "");
  return { testFiles: testFiles.sort(), truncated };
}

/** Build the import graph for selection from scan-manifest-shaped data. */
export function selectionImportGraph(
  manifest: Readonly<Record<string, { imports: readonly string[] }>> | undefined,
  knownFiles: ReadonlySet<string>,
): Record<string, string[]> | undefined {
  if (!manifest || Object.keys(manifest).length === 0) return undefined;
  return importGraphFromManifest(manifest, knownFiles);
}
