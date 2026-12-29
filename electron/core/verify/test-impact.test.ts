import { describe, expect, it } from "vite-plus/test";
import {
  changedLineNumbers,
  evaluateCoverageGate,
  parseIstanbulCoverage,
  parseLcov,
} from "./coverage-gate";
import {
  importGraphFromManifest,
  isTestFile,
  selectImpactedTests,
  testCommandArgs,
} from "./test-impact";

describe("selectImpactedTests", () => {
  const testFiles = [
    "src/foo.test.ts",
    "src/bar.test.ts",
    "src/baz.test.ts",
    "src/qux.test.ts",
    "src/zed.test.ts",
    "src/yak.test.ts",
  ];

  it("selects by naming convention", () => {
    const selection = selectImpactedTests({
      changedFiles: ["src/foo.ts"],
      testFiles,
    });
    expect(selection.mode).toBe("selected");
    expect(selection.tests).toEqual([
      { path: "src/foo.test.ts", reason: "convention", via: "src/foo.ts" },
    ]);
  });

  it("selects transitive importers through the graph", () => {
    const selection = selectImpactedTests({
      changedFiles: ["src/core.ts"],
      testFiles,
      imports: {
        "src/bar.ts": ["src/core.ts"],
        "src/bar.test.ts": ["src/bar.ts"],
        "src/baz.test.ts": ["src/core.ts"],
      },
    });
    expect(selection.tests.map((test) => test.path)).toEqual([
      "src/bar.test.ts",
      "src/baz.test.ts",
    ]);
    expect(selection.tests[0].reason).toBe("transitive-imports");
    expect(selection.tests[1].reason).toBe("imports");
  });

  it("always runs changed tests themselves", () => {
    const selection = selectImpactedTests({
      changedFiles: ["src/foo.test.ts"],
      testFiles,
    });
    expect(selection.tests).toEqual([{ path: "src/foo.test.ts", reason: "changed" }]);
  });

  it("falls back to full suite for config/lockfile changes", () => {
    const selection = selectImpactedTests({
      changedFiles: ["package.json", "src/foo.ts"],
      testFiles,
    });
    expect(selection.mode).toBe("full");
    expect(selection.fullReason).toContain("package.json");
    expect(testCommandArgs("vitest", selection)).toBeNull();
  });

  it("falls back to full suite when nothing is linked", () => {
    const selection = selectImpactedTests({
      changedFiles: ["src/orphan.ts"],
      testFiles,
      imports: {},
    });
    expect(selection.mode).toBe("full");
  });

  it("reports uncovered changed files alongside a selection", () => {
    const selection = selectImpactedTests({
      changedFiles: ["src/foo.ts", "src/orphan.ts"],
      testFiles,
    });
    expect(selection.mode).toBe("selected");
    expect(selection.uncoveredChangedFiles).toEqual(["src/orphan.ts"]);
    expect(testCommandArgs("vitest", selection)).toEqual(["run", "src/foo.test.ts"]);
  });

  it("recognizes test file shapes", () => {
    expect(isTestFile("src/a.spec.tsx")).toBe(true);
    expect(isTestFile("src/__tests__/a.ts")).toBe(true);
    expect(isTestFile("pkg/test_thing.py")).toBe(true);
    expect(isTestFile("pkg/thing_test.go")).toBe(true);
    expect(isTestFile("src/a.ts")).toBe(false);
  });
});

describe("importGraphFromManifest", () => {
  it("resolves relative specifiers and drops packages", () => {
    const graph = importGraphFromManifest(
      {
        "src/a.ts": { imports: ["./b", "react", "../lib/c"] },
        "src/b.ts": { imports: [] },
        "lib/c.ts": { imports: [] },
      },
      new Set(["src/a.ts", "src/b.ts", "lib/c.ts"]),
    );
    expect(graph["src/a.ts"]).toEqual(["src/b.ts", "lib/c.ts"]);
  });
});

describe("coverage gate", () => {
  const lcov = ["SF:src/foo.ts", "DA:1,3", "DA:2,0", "DA:3,1", "DA:4,0", "end_of_record"].join(
    "\n",
  );

  it("parses lcov and istanbul artifacts", () => {
    expect(parseLcov(lcov).get("src/foo.ts")?.lines.get(1)).toBe(3);
    const istanbul = parseIstanbulCoverage(
      JSON.stringify({
        "/repo/src/foo.ts": {
          statementMap: { 0: { start: { line: 1 } }, 1: { start: { line: 2 } } },
          s: { 0: 5, 1: 0 },
        },
      }),
      "/repo",
    );
    expect(istanbul.get("src/foo.ts")?.lines.get(2)).toBe(0);
  });

  it("fails below threshold with per-file uncovered lines", () => {
    const result = evaluateCoverageGate({
      coverage: parseLcov(lcov),
      changedLines: { "src/foo.ts": [1, 2, 3, 4] },
      threshold: 0.8,
    });
    expect(result.status).toBe("fail");
    expect(result.ratio).toBe(0.5);
    expect(result.detail).toContain("uncovered lines 2, 4");
  });

  it("passes at threshold and ignores untracked/docs/test lines", () => {
    const result = evaluateCoverageGate({
      coverage: parseLcov(lcov),
      changedLines: {
        "src/foo.ts": [1, 3, 99],
        "README.md": [1, 2, 3],
        "src/foo.test.ts": [1],
      },
    });
    expect(result.status).toBe("pass");
    expect(result.totalLines).toBe(2);
  });

  it("counts a file missing from the artifact as uncovered", () => {
    const result = evaluateCoverageGate({
      coverage: parseLcov(lcov),
      changedLines: { "src/new.ts": [1, 2] },
    });
    expect(result.status).toBe("fail");
    expect(result.coveredLines).toBe(0);
  });

  it("skips explicitly without an artifact", () => {
    const result = evaluateCoverageGate({
      coverage: null,
      changedLines: { "src/foo.ts": [1] },
    });
    expect(result.status).toBe("skip");
    expect(result.ratio).toBeNull();
  });

  it("computes changed line numbers from content", () => {
    expect(changedLineNumbers("a\nb\nc", "a\nB\nc\nd")).toEqual([2, 4]);
    expect(changedLineNumbers("a\nb", "a")).toEqual([]);
    expect(changedLineNumbers("", "x\ny")).toEqual([1, 2]);
  });
});
