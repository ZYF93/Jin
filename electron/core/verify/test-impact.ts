/**
 * Test impact selection (item 11).
 *
 * Verification runs the whole test script for every implementation, however
 * small the change. This module selects the tests a change can actually
 * affect, from three signals in descending confidence:
 *
 * 1. naming convention — `src/foo.ts` ↔ `src/foo.test.ts` (also `.spec.`,
 *    `__tests__/foo.ts`, `test_foo.py`, `foo_test.go`);
 * 2. the import graph — tests that (transitively) import a changed file,
 *    using the scan manifest's import lists or any caller-supplied graph;
 * 3. changed test files themselves always run.
 *
 * Safety valves, because a wrong selection that skips a failing test is
 * worse than a slow suite: config/lockfile/shared-infra changes, an empty
 * graph with no convention hits, or a selection covering most of the suite
 * all fall back to "run everything" with the reason stated. The caller
 * decides how to invoke the runner; `testCommandArgs` covers the common
 * vitest/jest shapes.
 */

export interface TestImpactInput {
  changedFiles: readonly string[];
  /** All test files in the project (project-relative, posix). */
  testFiles: readonly string[];
  /**
   * Import graph: file -> files it imports (project-relative). Typically
   * built from the scan manifest. Missing entries mean "unknown", which
   * weakens confidence but does not fabricate edges.
   */
  imports?: Readonly<Record<string, readonly string[]>>;
  /** Max transitive hops from a test to a changed file. Default 4. */
  maxDepth?: number;
  /** Selection share at/above which running everything is simpler. Default 0.8. */
  fullSuiteThreshold?: number;
}

export interface SelectedTest {
  path: string;
  reason: "changed" | "convention" | "imports" | "transitive-imports";
  /** Changed file that pulled this test in, when applicable. */
  via?: string;
}

export interface TestImpactSelection {
  mode: "selected" | "full";
  tests: SelectedTest[];
  /** Why full mode was chosen; null in selected mode. */
  fullReason: string | null;
  /** Changed non-test files no selected test covers (visibility, not failure). */
  uncoveredChangedFiles: string[];
}

const TEST_PATTERN =
  /(?:\.(?:test|spec)\.[a-z]+$)|(?:(?:^|\/)(?:__tests__|tests?)\/[^/]+\.[a-z]+$)|(?:(?:^|\/)test_[^/]+\.py$)|(?:_test\.(?:go|py)$)/i;

export function isTestFile(path: string): boolean {
  return TEST_PATTERN.test(path.replace(/\\/g, "/"));
}

/** Changes that can invalidate every test regardless of the graph. */
const FULL_SUITE_PATTERNS: readonly RegExp[] = [
  /(?:^|\/)(?:package\.json|pnpm-lock\.yaml|package-lock\.json|yarn\.lock|bun\.lockb?)$/,
  /(?:^|\/)(?:tsconfig[^/]*\.json|vite\.config\.[a-z]+|vitest\.config\.[a-z]+|jest\.config\.[a-z]+|babel\.config\.[a-z]+|\.babelrc[^/]*)$/,
  /(?:^|\/)(?:conftest\.py|pytest\.ini|pyproject\.toml|go\.mod|go\.sum|Cargo\.toml|Cargo\.lock)$/,
  /(?:^|\/)(?:test-setup|setup-tests?|global-setup)\.[a-z]+$/i,
];

function normalize(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\.\//, "");
}

function stripExtension(path: string): string {
  return path.replace(/\.[a-z0-9]+$/i, "");
}

/** Convention candidates for a source file, as comparable stems. */
function conventionStems(sourcePath: string): string[] {
  const stem = stripExtension(sourcePath);
  const dir = stem.includes("/") ? stem.slice(0, stem.lastIndexOf("/")) : "";
  const base = stem.slice(stem.lastIndexOf("/") + 1);
  return [
    stem,
    dir ? `${dir}/__tests__/${base}` : `__tests__/${base}`,
    dir ? `${dir}/test_${base}` : `test_${base}`,
    `${stem}_test`,
  ];
}

function testStem(testPath: string): string {
  return stripExtension(testPath).replace(/\.(?:test|spec)$/i, "");
}

export function selectImpactedTests(input: TestImpactInput): TestImpactSelection {
  const changed = [...new Set(input.changedFiles.map(normalize))];
  const tests = [...new Set(input.testFiles.map(normalize).filter(isTestFile))];
  const maxDepth = input.maxDepth ?? 4;
  const threshold = input.fullSuiteThreshold ?? 0.8;

  const full = (reason: string): TestImpactSelection => ({
    mode: "full",
    tests: tests.map((path) => ({ path, reason: "changed" as const })),
    fullReason: reason,
    uncoveredChangedFiles: [],
  });

  if (tests.length === 0) {
    return { mode: "selected", tests: [], fullReason: null, uncoveredChangedFiles: changed };
  }
  const infraChange = changed.find((path) =>
    FULL_SUITE_PATTERNS.some((pattern) => pattern.test(path)),
  );
  if (infraChange) {
    return full(`${infraChange} can affect every test; running the full suite.`);
  }

  const selected = new Map<string, SelectedTest>();
  const coveredChanged = new Set<string>();

  // 1. Changed tests run themselves; convention pairs.
  const stemsToTests = new Map<string, string[]>();
  for (const test of tests) {
    const stem = testStem(test);
    const list = stemsToTests.get(stem) ?? [];
    list.push(test);
    stemsToTests.set(stem, list);
  }
  for (const path of changed) {
    if (isTestFile(path)) {
      if (tests.includes(path)) {
        selected.set(path, { path, reason: "changed" });
        coveredChanged.add(path);
      }
      continue;
    }
    for (const stem of conventionStems(path)) {
      for (const test of stemsToTests.get(stem) ?? []) {
        if (!selected.has(test)) {
          selected.set(test, { path: test, reason: "convention", via: path });
        }
        coveredChanged.add(path);
      }
    }
  }

  // 2. Reverse import graph, BFS from changed files up to maxDepth hops.
  const imports = input.imports ?? {};
  const importers = new Map<string, string[]>();
  for (const [file, deps] of Object.entries(imports)) {
    for (const dep of deps) {
      const key = normalize(dep);
      const list = importers.get(key) ?? [];
      list.push(normalize(file));
      importers.set(key, list);
    }
  }
  const testSet = new Set(tests);
  let frontier = new Map<string, string>(); // file -> changed file it traces to
  for (const path of changed) frontier.set(path, path);
  const visited = new Set<string>(changed);
  for (let depth = 1; depth <= maxDepth && frontier.size > 0; depth += 1) {
    const next = new Map<string, string>();
    for (const [file, origin] of frontier) {
      for (const importer of importers.get(file) ?? []) {
        if (visited.has(importer)) continue;
        visited.add(importer);
        next.set(importer, origin);
        if (testSet.has(importer) && !selected.has(importer)) {
          selected.set(importer, {
            path: importer,
            reason: depth === 1 ? "imports" : "transitive-imports",
            via: origin,
          });
          coveredChanged.add(origin);
        }
      }
    }
    frontier = next;
  }

  const changedSources = changed.filter((path) => !isTestFile(path));
  const uncoveredChangedFiles = changedSources.filter((path) => !coveredChanged.has(path));

  if (selected.size === 0 && changedSources.length > 0) {
    return full(
      "No test is linked to the changed files by convention or imports; " +
        "running the full suite rather than guessing.",
    );
  }
  if (selected.size / tests.length >= threshold && tests.length > 4) {
    return full(`Selection covers ${selected.size}/${tests.length} tests; running the full suite.`);
  }

  return {
    mode: "selected",
    tests: [...selected.values()].sort((a, b) => a.path.localeCompare(b.path)),
    fullReason: null,
    uncoveredChangedFiles,
  };
}

/**
 * Build an import graph from scan-manifest-shaped data. Manifest imports
 * are raw specifiers (`./foo`, `../bar/baz`); relative ones are resolved
 * against the importing file, bare specifiers are dropped (packages are
 * not project files a change can invalidate selectively).
 */
export function importGraphFromManifest(
  manifest: Readonly<Record<string, { imports: readonly string[] }>>,
  knownFiles: ReadonlySet<string>,
): Record<string, string[]> {
  const extensions = ["", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".vue", ".py", ".go"];
  const graph: Record<string, string[]> = {};
  for (const [file, entry] of Object.entries(manifest)) {
    const resolved: string[] = [];
    const dir = file.includes("/") ? file.slice(0, file.lastIndexOf("/")) : "";
    for (const specifier of entry.imports) {
      if (!specifier.startsWith(".")) continue;
      const parts = (dir ? `${dir}/${specifier}` : specifier).split("/");
      const stack: string[] = [];
      for (const part of parts) {
        if (part === "." || part === "") continue;
        if (part === "..") stack.pop();
        else stack.push(part);
      }
      const base = stack.join("/");
      for (const extension of extensions) {
        const candidate = `${base}${extension}`;
        if (knownFiles.has(candidate)) {
          resolved.push(candidate);
          break;
        }
        const indexCandidate = `${base}/index${extension}`;
        if (extension && knownFiles.has(indexCandidate)) {
          resolved.push(indexCandidate);
          break;
        }
      }
    }
    if (resolved.length > 0) graph[file] = resolved;
  }
  return graph;
}

/** Runner arguments for a selection; null means "run the suite as-is". */
export function testCommandArgs(
  runner: "vitest" | "jest" | "node",
  selection: TestImpactSelection,
): string[] | null {
  if (selection.mode === "full" || selection.tests.length === 0) return null;
  const paths = selection.tests.map((test) => test.path);
  if (runner === "vitest") return ["run", ...paths];
  if (runner === "jest") return ["--runTestsByPath", ...paths];
  return ["--test", ...paths];
}
