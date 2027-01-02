import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { affectedPackages, runProjectChecks, selectVerifyScripts } from "./verify";

function projectWithSlowTest(): string {
  const root = mkdtempSync(join(tmpdir(), "jin-verify-"));
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({
      name: "fixture",
      private: true,
      scripts: { test: 'node -e "setTimeout(() => {}, 5000)"' },
    }),
    "utf8",
  );
  return root;
}

describe("runProjectChecks cancellation", () => {
  it("kills the running check script on abort and rejects", async () => {
    const root = projectWithSlowTest();
    try {
      const controller = new AbortController();
      const started = Date.now();
      const pending = runProjectChecks(root, controller.signal);
      setTimeout(() => controller.abort(), 150);
      await expect(pending).rejects.toThrow(/cancel/i);
      // Far below the script's 5s runtime and the 180s check timeout.
      expect(Date.now() - started).toBeLessThan(4_000);
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("rejects immediately when already aborted, running nothing", async () => {
    const root = projectWithSlowTest();
    try {
      const controller = new AbortController();
      controller.abort();
      const started = Date.now();
      await expect(runProjectChecks(root, controller.signal)).rejects.toThrow(/cancel/i);
      expect(Date.now() - started).toBeLessThan(1_000);
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});

describe("runProjectChecks sandbox mode", () => {
  it("strips secret env vars from check scripts when sandbox is on", async () => {
    const root = mkdtempSync(join(tmpdir(), "jin-verify-sandbox-"));
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({
        name: "fixture",
        private: true,
        scripts: {
          test: `node -e "console.log(process.env.JIN_TEST_API_KEY ?? 'absent')"`,
        },
      }),
      "utf8",
    );
    process.env.JIN_TEST_API_KEY = "sk-should-not-leak";
    try {
      const sandboxed = await runProjectChecks(root, undefined, undefined, { sandbox: true });
      expect(sandboxed[0]?.status).toBe("pass");
      expect(sandboxed[0]?.detail).toContain("absent");
      expect(sandboxed[0]?.detail).not.toContain("sk-should-not-leak");
      const plain = await runProjectChecks(root);
      expect(plain[0]?.detail).toContain("sk-should-not-leak");
    } finally {
      delete process.env.JIN_TEST_API_KEY;
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 30_000);
});

describe("build gate selection (frontend acceptance batch 1)", () => {
  it("probes build variants in order, build:app before packaging build", () => {
    expect(
      selectVerifyScripts({
        scripts: {
          typecheck: "tsc --noEmit",
          build: "build:app && electron-builder",
          "build:app": "tsc && vite build",
        },
      }).selected,
    ).toEqual(["build:app"]);
    expect(selectVerifyScripts({ scripts: { build: "vite build" } }).selected).toEqual(["build"]);
    expect(selectVerifyScripts({ scripts: { "build:web": "vite build" } }).selected).toEqual([
      "build:web",
    ]);
    expect(selectVerifyScripts({ scripts: { test: "vitest" } }).selected).toEqual(["test"]);
  });

  it("drops a duplicate typecheck the build already performs, as an explicit skip", () => {
    const result = selectVerifyScripts({
      scripts: { typecheck: "tsc --noEmit", test: "vitest", "build:app": "tsc && vite build" },
    });
    expect(result.selected).toEqual(["test", "build:app"]);
    expect(result.skipped).toEqual([
      expect.objectContaining({ name: "typecheck", status: "skip" }),
    ]);
    expect(result.skipped[0]?.detail).toContain("build:app");
    // vite-only build does not type-check: typecheck stays.
    expect(
      selectVerifyScripts({ scripts: { typecheck: "tsc --noEmit", build: "vite build" } }).selected,
    ).toEqual(["typecheck", "build"]);
  });

  it("honors jin.verify config: variant pick, explicit waiver, missing script failure", () => {
    expect(
      selectVerifyScripts({
        scripts: { build: "a", "build:web": "b" },
        jin: { verify: { build: "build:web" } },
      }).selected,
    ).toEqual(["build:web"]);
    const waived = selectVerifyScripts({
      scripts: { build: "a", test: "t" },
      jin: { verify: { build: false } },
    });
    expect(waived.selected).toEqual(["test"]);
    expect(waived.skipped[0]).toEqual(expect.objectContaining({ name: "build", status: "skip" }));
    expect(
      selectVerifyScripts({ scripts: {}, jin: { verify: { build: "build:nope" } } }).configError,
    ).toContain("build:nope");
    // Explicit script list still cannot silently drop the build gate.
    expect(
      selectVerifyScripts({
        scripts: { test: "t", build: "b" },
        jin: { verify: { scripts: ["test"] } },
      }).selected,
    ).toEqual(["test", "build"]);
  });

  it("explicit script typos and echo-tsc do not silently pass", () => {
    const typo = selectVerifyScripts({
      scripts: { test: "vitest", build: "vite build" },
      jin: { verify: { scripts: ["test", "typechek"] } },
    });
    expect(typo.configError).toContain("typechek");
    expect(
      selectVerifyScripts({
        scripts: { typecheck: "tsc --noEmit", build: "echo tsc && vite build" },
      }).selected,
    ).toEqual(["typecheck", "build"]);
    expect(
      selectVerifyScripts({
        scripts: { typecheck: "tsc --noEmit", build: "tsc --version && vite build" },
      }).selected,
    ).toEqual(["typecheck", "build"]);
    // Variant-only projects still get gates.
    expect(
      selectVerifyScripts({ scripts: { "type-check": "tsc", "test:unit": "vitest" } }).selected,
    ).toEqual(["type-check", "test:unit"]);
    expect(
      selectVerifyScripts({ scripts: { test: "t" }, jin: { verify: { scripts: [] } } }).configError,
    ).toContain("empty");
  });

  it("actually runs the build script as a check", async () => {
    const root = mkdtempSync(join(tmpdir(), "jin-verify-build-"));
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({
        name: "fixture",
        private: true,
        scripts: { test: 'node -e "console.log(1)"', build: 'node -e "process.exit(3)"' },
      }),
      "utf8",
    );
    try {
      const checks = await runProjectChecks(root);
      expect(checks.map((check) => [check.name, check.status])).toEqual([
        ["test", "pass"],
        ["build", "fail"],
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 30_000);
});

describe("monorepo affected packages", () => {
  function monorepo(): string {
    const root = mkdtempSync(join(tmpdir(), "jin-verify-mono-"));
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({
        name: "root",
        private: true,
        workspaces: ["packages/*"],
        scripts: { test: "node -e \"console.log('root')\"" },
      }),
      "utf8",
    );
    for (const [dir, pkg] of [
      ["packages/ui", { name: "@x/ui", scripts: { build: "node -e \"console.log('ui')\"" } }],
      [
        "packages/app",
        {
          name: "@x/app",
          dependencies: { "@x/ui": "workspace:*" },
          scripts: { build: "node -e \"console.log('app')\"" },
        },
      ],
      ["packages/other", { name: "@x/other", scripts: { build: 'node -e "process.exit(9)"' } }],
    ] as const) {
      mkdirSync(join(root, dir, "src"), { recursive: true });
      writeFileSync(join(root, dir, "package.json"), JSON.stringify(pkg), "utf8");
      writeFileSync(join(root, dir, "src", "index.ts"), "export {};\n", "utf8");
    }
    return root;
  }

  it("maps changed files to nearest package plus workspace dependents", () => {
    const root = monorepo();
    try {
      expect(affectedPackages(root, ["packages/ui/src/Button.tsx"]).map((p) => p.dir)).toEqual([
        "packages/app",
        "packages/ui",
      ]);
      expect(affectedPackages(root, ["packages/other/src/index.ts"]).map((p) => p.dir)).toEqual([
        "packages/other",
      ]);
      // Root config change affects everything.
      expect(affectedPackages(root, ["tsconfig.json"]).map((p) => p.dir)).toEqual([
        "",
        "packages/app",
        "packages/other",
        "packages/ui",
      ]);
      // Unknown scope: root only (legacy).
      expect(affectedPackages(root).map((p) => p.dir)).toEqual([""]);
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("root package depending on a workspace package is affected too", () => {
    const root = monorepo();
    try {
      writeFileSync(
        join(root, "package.json"),
        JSON.stringify({
          name: "root",
          private: true,
          workspaces: ["packages/*", "!packages/other"],
          dependencies: { "@x/ui": "workspace:*" },
          scripts: { test: "node -e \"console.log('root')\"" },
        }),
        "utf8",
      );
      expect(affectedPackages(root, ["packages/ui/src/Button.tsx"]).map((p) => p.dir)).toEqual([
        "",
        "packages/app",
        "packages/ui",
      ]);
      // Negated workspace pattern excludes the package from discovery;
      // a change there falls back to the nearest enclosing package.
      expect(affectedPackages(root, ["tsconfig.json"]).map((p) => p.dir)).not.toContain(
        "packages/other",
      );
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("runs affected package scripts in their directories, not unrelated packages", async () => {
    const root = monorepo();
    try {
      const checks = await runProjectChecks(root, undefined, undefined, {
        changedFiles: ["packages/ui/src/Button.tsx"],
      });
      expect(checks.map((check) => [check.name, check.status])).toEqual([
        ["packages/app: build", "pass"],
        ["packages/ui: build", "pass"],
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 30_000);
});

describe("test-impact + coverage wiring (items 4/11)", () => {
  function impactProject(verify: Record<string, unknown>): string {
    const root = mkdtempSync(join(tmpdir(), "jin-impact-"));
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "a.mjs"), "export const a = 1;\n");
    writeFileSync(join(root, "src", "b.mjs"), "export const b = 2;\n");
    writeFileSync(
      join(root, "src", "a.test.mjs"),
      "import test from 'node:test';\nimport { a } from './a.mjs';\ntest('a', () => { if (a !== 1) throw new Error('a'); });\n",
    );
    writeFileSync(
      join(root, "src", "b.test.mjs"),
      "import test from 'node:test';\ntest('b', () => { throw new Error('b must not run when selected'); });\n",
    );
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({
        name: "fixture",
        private: true,
        scripts: {
          test: "node --test",
          "test:coverage":
            "node -e \"require('fs').mkdirSync('coverage',{recursive:true});require('fs').writeFileSync('coverage/lcov.info','TN:\\nSF:src/a.mjs\\nDA:1,1\\nend_of_record\\n');console.log('coverage script ran')\"",
        },
        jin: { verify },
      }),
      "utf8",
    );
    return root;
  }

  const impactOptions = {
    changedFiles: ["src/a.mjs"],
    knownFiles: ["src/a.mjs", "src/b.mjs", "src/a.test.mjs", "src/b.test.mjs"],
    scanManifest: {
      "src/a.test.mjs": { imports: ["./a.mjs"] },
      "src/b.test.mjs": { imports: [] },
    },
  };

  it("shadow mode runs the full suite and reports the would-be shrink", async () => {
    const root = impactProject({});
    try {
      const checks = await runProjectChecks(root, undefined, undefined, impactOptions);
      const test = checks.find((check) => check.name === "test");
      const impact = checks.find((check) => check.name === "test impact");
      // Full suite ran: the failing b test fails the run.
      expect(test?.status).toBe("fail");
      expect(impact?.status).toBe("skip");
      expect(impact?.detail).toContain("shadow");
      expect(impact?.detail).toContain("1/2");
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 30_000);

  it("selected mode actually shrinks the run to impacted tests", async () => {
    const root = impactProject({ testImpact: "selected" });
    try {
      const checks = await runProjectChecks(root, undefined, undefined, impactOptions);
      const test = checks.find((check) => check.name === "test");
      const impact = checks.find((check) => check.name === "test impact");
      expect(test?.status).toBe("pass");
      expect(impact?.detail).toContain("selected");
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 30_000);

  it("coverage opt-in with a script runs it instead of the test script", async () => {
    const root = impactProject({ coverage: { mode: "required", script: "test:coverage" } });
    try {
      const checks = await runProjectChecks(root, undefined, undefined, impactOptions);
      const test = checks.find((check) => check.name === "test");
      expect(test?.status).toBe("pass");
      expect(test?.detail).toContain("coverage script ran");
      const impact = checks.find((check) => check.name === "test impact");
      expect(impact?.detail).toContain("test:coverage");
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 30_000);
});

describe("non-JS checks + no-checks verdict (H7)", () => {
  it("detects backend toolchains from markers", async () => {
    const { detectBackendCheckCommands, projectChecksVerdict } = await import("./verify");
    const root = mkdtempSync(join(tmpdir(), "jin-backend-detect-"));
    try {
      writeFileSync(join(root, "Cargo.toml"), "[package]\nname='x'\n");
      writeFileSync(join(root, "go.mod"), "module x\n");
      mkdirSync(join(root, "svc"), { recursive: true });
      writeFileSync(join(root, "svc", "pyproject.toml"), "[project]\nname='x'\n");
      const commands = detectBackendCheckCommands(root, ["svc/app.py", "src/main.rs"]);
      expect(commands.map((c) => c.name)).toEqual(
        expect.arrayContaining(["cargo test", "go test", "svc: pytest"]),
      );
      // Bare command names: commandInvocation resolves PATH+PATHEXT on
      // Windows. A hardcoded cargo.exe skipped .cmd shims and let the
      // runner's real cargo cold-compile past the test timeout.
      for (const command of commands) {
        for (const step of command.steps) expect(step.command).not.toMatch(/\.exe$/);
      }
      expect(projectChecksVerdict([{ name: "x", status: "skip", detail: "" }]).verified).toBe(
        false,
      );
      expect(projectChecksVerdict([{ name: "x", status: "pass", detail: "" }]).verified).toBe(true);
      expect(
        projectChecksVerdict([
          { name: "x", status: "pass", detail: "" },
          { name: "y", status: "fail", detail: "" },
        ]).verified,
      ).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("runs cargo test for a Rust project instead of all-skip", async () => {
    const root = mkdtempSync(join(tmpdir(), "jin-rust-"));
    const bin = mkdtempSync(join(tmpdir(), "jin-fakebin-"));
    const oldPath = process.env.PATH;
    try {
      writeFileSync(
        join(root, "Cargo.toml"),
        "[package]\nname = 'x'\nversion = '0.1.0'\nedition = '2021'\n",
      );
      mkdirSync(join(root, "src"), { recursive: true });
      writeFileSync(join(root, "src", "lib.rs"), "");
      // Fake cargo must be discoverable on Windows too: a bare
      // extensionless shim joined to PATH with ":" was invisible
      // there, so the runner's real cargo.exe ran against the
      // fixture and failed on its missing target (run 52750651583).
      if (process.platform === "win32") {
        writeFileSync(join(bin, "cargo.cmd"), "@echo test result: ok. 3 passed\r\n");
      } else {
        writeFileSync(join(bin, "cargo"), "#!/bin/sh\necho 'test result: ok. 3 passed'\n", {
          mode: 0o755,
        });
      }
      process.env.PATH = `${bin}${delimiter}${oldPath ?? ""}`;
      const checks = await runProjectChecks(root);
      expect(checks).toEqual([expect.objectContaining({ name: "cargo test", status: "pass" })]);
    } finally {
      process.env.PATH = oldPath;
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      rmSync(bin, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 30_000);

  it("no checks at all is an explicit fail; waiver is a named skip", async () => {
    const root = mkdtempSync(join(tmpdir(), "jin-nochecks-"));
    try {
      writeFileSync(join(root, "README.md"), "# docs only\n");
      const checks = await runProjectChecks(root);
      expect(checks[0]?.status).toBe("fail");
      expect(checks[0]?.detail).toContain("NO_PROJECT_CHECKS");
      expect(checks[0]?.detail).toContain("NOT verified");
      const waived = await runProjectChecks(root, undefined, undefined, {
        allowNoChecks: "docs project",
      });
      expect(waived[0]?.status).toBe("skip");
      expect(waived[0]?.detail).toContain("docs project");
      // package.json with no scripts is also not verified.
      writeFileSync(join(root, "package.json"), JSON.stringify({ name: "x", scripts: {} }));
      const noScripts = await runProjectChecks(root);
      expect(
        noScripts.some((c) => c.status === "fail" && c.detail.includes("NO_PROJECT_CHECKS")),
      ).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 30_000);

  it("backend-acceptance config gates join project checks", async () => {
    const root = mkdtempSync(join(tmpdir(), "jin-backend-cfg-"));
    try {
      writeFileSync(
        join(root, "package.json"),
        JSON.stringify({
          name: "x",
          scripts: { test: 'node -e "console.log(1)"' },
        }),
      );
      mkdirSync(join(root, ".jin"), { recursive: true });
      writeFileSync(
        join(root, ".jin", "backend-acceptance.json"),
        JSON.stringify({
          migrations: [{ version: 1, name: "t", up: "CREATE TABLE t (id INTEGER)", down: "" }],
        }),
      );
      const checks = await runProjectChecks(root);
      expect(checks.find((c) => c.name === "backend migrations reversible")?.status).toBe("fail");
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 30_000);
});
