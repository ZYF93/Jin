import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
      rmSync(root, { recursive: true, force: true });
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
      rmSync(root, { recursive: true, force: true });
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
      rmSync(root, { recursive: true, force: true });
    }
  });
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
      rmSync(root, { recursive: true, force: true });
    }
  });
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
      rmSync(root, { recursive: true, force: true });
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
      rmSync(root, { recursive: true, force: true });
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
      rmSync(root, { recursive: true, force: true });
    }
  });
});
