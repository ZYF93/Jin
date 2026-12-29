import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import {
  coverageArgsFor,
  detectTestRunner,
  discoverTestFiles,
  loadJinVerifyConfig,
  normalizeCoverageConfig,
  planTestRun,
  validateTestRunConfig,
} from "./test-run-plan";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const testFiles = ["src/a.test.ts", "src/b.test.ts"];
const imports = {
  "src/a.test.ts": ["src/a.ts"],
  "src/b.test.ts": ["src/b.ts"],
};

describe("planTestRun (item 4)", () => {
  it("shadow (default) reports the shrink but runs the full suite", () => {
    const plan = planTestRun({
      mode: "shadow",
      scriptBody: "vitest run",
      changedFiles: ["src/a.ts"],
      testFiles,
      imports,
    });
    expect(plan.execution).toBe("full");
    expect(plan.args).toEqual([]);
    expect(plan.report).toContain("shadow");
    expect(plan.report).toContain("1/2");
  });

  it("selected passes only impacted files, per runner, without duplicating run", () => {
    const vitest = planTestRun({
      mode: "selected",
      scriptBody: "vitest run",
      changedFiles: ["src/a.ts"],
      testFiles,
      imports,
    });
    expect(vitest.execution).toBe("selected");
    expect(vitest.args).toEqual(["src/a.test.ts"]);

    const vp = planTestRun({
      mode: "selected",
      scriptBody: "vp test",
      changedFiles: ["src/a.ts"],
      testFiles,
      imports,
    });
    expect(vp.args).toEqual(["run", "src/a.test.ts"]);

    const jest = planTestRun({
      mode: "selected",
      scriptBody: "jest",
      changedFiles: ["src/b.ts"],
      testFiles,
      imports,
    });
    expect(jest.args).toEqual(["--runTestsByPath", "src/b.test.ts"]);

    const node = planTestRun({
      mode: "selected",
      scriptBody: "node --test",
      changedFiles: ["src/b.ts"],
      testFiles,
      imports,
    });
    expect(node.args).toEqual(["src/b.test.ts"]);
  });

  it("falls back to full: unknown/compound runner, infra change, empty selection, truncated discovery, unknown scope", () => {
    const base = { mode: "selected" as const, changedFiles: ["src/a.ts"], testFiles, imports };
    expect(planTestRun({ ...base, scriptBody: "make test" }).execution).toBe("full");
    expect(planTestRun({ ...base, scriptBody: "vitest run && echo done" }).execution).toBe("full");
    expect(
      planTestRun({ ...base, scriptBody: "vitest run", changedFiles: ["src/setup.ts"] }).execution,
    ).toBe("full");
    expect(
      planTestRun({ ...base, scriptBody: "vitest run", changedFiles: ["src/a.test.ts.snap"] })
        .execution,
    ).toBe("full");
    expect(
      planTestRun({ ...base, scriptBody: "vitest run", discoveryTruncated: true }).execution,
    ).toBe("full");
    expect(
      planTestRun({ ...base, scriptBody: "vitest run", changedFiles: undefined }).execution,
    ).toBe("full");
    // Docs-only change: no impacted test, empty selection must not pass.
    const docs = planTestRun({
      ...base,
      scriptBody: "vitest run",
      changedFiles: ["README.md"],
    });
    expect(docs.execution).toBe("full");
    expect(docs.report).toContain("full suite");
  });

  it("off mode never selects", () => {
    const plan = planTestRun({
      mode: "off",
      scriptBody: "vitest run",
      changedFiles: ["src/a.ts"],
      testFiles,
      imports,
    });
    expect(plan.execution).toBe("full");
  });
});

describe("coverage config (item 11)", () => {
  it("normalizes opt-in forms; off/absent stays disabled", () => {
    expect(normalizeCoverageConfig(undefined).enabled).toBe(false);
    expect(normalizeCoverageConfig(true)).toEqual({ enabled: true, mode: "auto" });
    expect(normalizeCoverageConfig({ mode: "required", threshold: 0.8 })).toEqual({
      enabled: true,
      mode: "required",
      threshold: 0.8,
    });
    expect(normalizeCoverageConfig({ mode: "off" }).enabled).toBe(false);
  });

  it("validates testImpact/coverage fields and script existence", () => {
    const has = (name: string) => name === "test:coverage";
    expect(validateTestRunConfig({ testImpact: "selected" }, has)).toBeNull();
    expect(validateTestRunConfig({ testImpact: "bogus" as never }, has)).toContain("testImpact");
    expect(validateTestRunConfig({ coverage: { threshold: 2 } }, has)).toContain("threshold");
    expect(validateTestRunConfig({ coverage: { script: "nope" } }, has)).toContain(
      "no such script",
    );
    expect(validateTestRunConfig({ coverage: { script: "test:coverage" } }, has)).toBeNull();
  });

  it("coverage args per runner; node --test cannot produce an artifact", () => {
    expect(coverageArgsFor("vitest run")?.args).toContain("--coverage.reporter=lcov");
    expect(coverageArgsFor("jest")?.args).toContain("--coverageReporters=lcov");
    expect(coverageArgsFor("node --test")).toBeNull();
    expect(detectTestRunner("vp test run")).toBe("vitest");
  });

  it("loadJinVerifyConfig defaults to shadow + coverage off; reads opt-ins", () => {
    const root = mkdtempSync(join(tmpdir(), "jin-verify-"));
    roots.push(root);
    expect(loadJinVerifyConfig(root)).toEqual({
      testImpact: "shadow",
      coverage: { enabled: false, mode: "auto" },
    });
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({ jin: { verify: { testImpact: "selected", coverage: true } } }),
    );
    const loaded = loadJinVerifyConfig(root);
    expect(loaded.testImpact).toBe("selected");
    expect(loaded.coverage.enabled).toBe(true);
  });

  it("discoverTestFiles skips dependency/build dirs and marks truncation", () => {
    const root = mkdtempSync(join(tmpdir(), "jin-discover-"));
    roots.push(root);
    mkdirSync(join(root, "src"), { recursive: true });
    mkdirSync(join(root, "node_modules", "x"), { recursive: true });
    writeFileSync(join(root, "src", "a.test.ts"), "");
    writeFileSync(join(root, "node_modules", "x", "b.test.ts"), "");
    expect(discoverTestFiles(root).testFiles).toEqual(["src/a.test.ts"]);
    expect(discoverTestFiles(root, 1).truncated).toBe(true);
  });
});
