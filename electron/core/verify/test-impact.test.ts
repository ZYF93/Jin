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

  it("runs the full suite when a changed code file is uncovered", () => {
    // A subset run would skip whatever the orphan breaks through edges
    // the graph does not know; uncovered must mean full, not a footnote.
    const selection = selectImpactedTests({
      changedFiles: ["src/foo.ts", "src/orphan.ts"],
      testFiles,
    });
    expect(selection.mode).toBe("full");
    expect(selection.uncoveredChangedFiles).toEqual(["src/orphan.ts"]);
    expect(testCommandArgs("vitest", selection)).toBeNull();
  });

  it("stays selective for uncovered docs alongside covered code", () => {
    const selection = selectImpactedTests({
      changedFiles: ["src/foo.ts", "docs/guide.md"],
      testFiles,
    });
    expect(selection.mode).toBe("selected");
    expect(selection.uncoveredChangedFiles).toEqual(["docs/guide.md"]);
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

describe("selectImpactedTests depth and layout", () => {
  it("follows transitive imports beyond four hops", () => {
    const imports: Record<string, string[]> = { "src/a.ts": ["src/core.ts"] };
    let previous = "src/a.ts";
    for (const name of ["b", "c", "d", "e", "f"]) {
      imports[`src/${name}.ts`] = [previous];
      previous = `src/${name}.ts`;
    }
    imports["src/deep.test.ts"] = [previous];
    const selection = selectImpactedTests({
      changedFiles: ["src/core.ts"],
      testFiles: ["src/deep.test.ts", "src/other.test.ts"],
      imports,
    });
    expect(selection.tests.map((test) => test.path)).toContain("src/deep.test.ts");
  });

  it("recognizes mirrored test trees by path, not basename (M6)", () => {
    expect(isTestFile("tests/unit/deep/foo.ts")).toBe(true);
    const selection = selectImpactedTests({
      changedFiles: ["src/foo.ts"],
      testFiles: ["tests/foo.test.ts", "tests/bar.test.ts"],
    });
    expect(selection.mode).toBe("selected");
    expect(selection.tests.map((test) => test.path)).toEqual(["tests/foo.test.ts"]);
    // Same basename in an unrelated directory does NOT cover: the
    // uncovered safety valve must still force the full suite.
    const unrelated = selectImpactedTests({
      changedFiles: ["src/foo.ts"],
      testFiles: [
        "other/foo.test.ts",
        "src/bar.test.ts",
        "src/baz.test.ts",
        "src/qux.test.ts",
        "src/zed.test.ts",
      ],
    });
    expect(unrelated.mode).toBe("full");
    expect(unrelated.uncoveredChangedFiles).toEqual(["src/foo.ts"]);
    // Mirrored nested path still pairs.
    const mirrored = selectImpactedTests({
      changedFiles: ["src/a/foo.ts"],
      testFiles: ["tests/a/foo.test.ts", "tests/bar.test.ts"],
    });
    expect(mirrored.tests.map((test) => test.path)).toEqual(["tests/a/foo.test.ts"]);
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

  it("resolves @/ aliases and NodeNext .js specifiers to .ts sources", () => {
    const graph = importGraphFromManifest(
      {
        "src/a.ts": { imports: ["@/lib/c", "./b.js"] },
        "src/b.ts": { imports: [] },
        "src/lib/c.ts": { imports: [] },
      },
      new Set(["src/a.ts", "src/b.ts", "src/lib/c.ts"]),
    );
    expect(graph["src/a.ts"]).toEqual(["src/lib/c.ts", "src/b.ts"]);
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
        "src/foo.ts": [1, 3],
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

describe("coverage monorepo + untracked lines (M5/L5)", () => {
  it("untracked changed lines inside the tracked range count uncovered", () => {
    const result = evaluateCoverageGate({
      coverage: parseLcov(["SF:src/foo.ts", "DA:1,3", "DA:4,1", "end_of_record"].join("\n")),
      changedLines: { "src/foo.ts": [1, 2, 3] },
      threshold: 0.8,
    });
    expect(result.totalLines).toBe(3);
    expect(result.coveredLines).toBe(1);
    expect(result.status).toBe("fail");
  });

  it("sub-package required config + package artifact are found", async () => {
    const { evaluateCoverageForProject, resolveCoverageConfigForPackages } =
      await import("./coverage-gate");
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "jin-cov-mono-"));
    try {
      fs.mkdirSync(path.join(root, "packages/ui/coverage"), { recursive: true });
      fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "root" }));
      fs.writeFileSync(
        path.join(root, "packages/ui/package.json"),
        JSON.stringify({
          name: "@x/ui",
          jin: { verify: { coverage: { mode: "required", threshold: 0.5 } } },
        }),
      );
      fs.writeFileSync(
        path.join(root, "packages/ui/coverage/lcov.info"),
        "SF:src/a.ts\nDA:1,1\nDA:2,0\nend_of_record\n",
      );
      const config = resolveCoverageConfigForPackages(root, ["packages/ui"]);
      expect(config).toMatchObject({ enabled: true, mode: "required", threshold: 0.5 });
      expect(config.configuredIn).toEqual(["packages/ui"]);
      const check = evaluateCoverageForProject({
        root,
        packageDirs: ["packages/ui"],
        changedLines: { "packages/ui/src/a.ts": [1, 2] },
      });
      expect(check?.status).toBe("pass");
      expect(check?.detail).toContain("packages/ui/coverage/lcov.info");
      // Required + artifact removed = fail, not root-only skip.
      fs.rmSync(path.join(root, "packages/ui/coverage"), { recursive: true });
      expect(
        evaluateCoverageForProject({
          root,
          packageDirs: ["packages/ui"],
          changedLines: { "packages/ui/src/a.ts": [1] },
        })?.status,
      ).toBe("fail");
    } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});
