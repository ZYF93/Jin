import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import type { ConstraintRule } from "../../../shared/constraints";
import {
  evaluateAssertions,
  evaluateConstraints,
  previewConstraintRule,
  exportedSymbols,
  importSpecifiers,
  resolveInsideRoot,
  scanWorkspaceFiles,
} from "./evaluate";

let root: string;

function write(path: string, content: string): void {
  const absolute = join(root, path);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, content, "utf8");
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "jin-constraints-"));
  write(
    "src/a.ts",
    'export function createA() {}\nexport const VALUE = 1;\nimport _ from "lodash";\n',
  );
  write(
    "src/ui/view.ts",
    'import { db } from "../db/client";\nconst lazy = () => import("../db/lazy");\n',
  );
  write("src/db/client.ts", "export const db = {};\n");
  write("node_modules/pkg/index.js", "export const lodash = true;\n");
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe("evaluateAssertions", () => {
  it("passes and fails each kind deterministically", async () => {
    const checks = await evaluateAssertions(root, [
      { kind: "file-exists", path: "src/a.ts" },
      { kind: "file-exists", path: "src/missing.ts" },
      { kind: "file-absent", path: "src/old.ts" },
      { kind: "file-absent", path: "src/a.ts" },
      { kind: "export-exists", path: "src/a.ts", symbol: "createA" },
      { kind: "export-exists", path: "src/a.ts", symbol: "createB" },
      { kind: "grep", pattern: "createA", path: "src" },
      { kind: "grep", pattern: "no-such-token", path: "src" },
      { kind: "grep", pattern: "lodash", path: "src", shouldMatch: false },
      { kind: "grep", pattern: "no-such-token", path: "src", shouldMatch: false },
      { kind: "command", command: 'node -e "process.exit(0)"' },
      { kind: "command", command: 'node -e "process.exit(3)"', expectExitCode: 3 },
      { kind: "command", command: 'node -e "process.exit(3)"' },
    ]);
    expect(checks.map((check) => check.status)).toEqual([
      "pass",
      "fail",
      "pass",
      "fail",
      "pass",
      "fail",
      "pass",
      "fail",
      "fail",
      "pass",
      "pass",
      "pass",
      "fail",
    ]);
    expect(checks[0]?.name).toContain("assertion:");
  });

  it("rejects path escape and shell-guard violations as failed checks, not crashes", async () => {
    const checks = await evaluateAssertions(root, [
      { kind: "file-exists", path: "../outside.txt" },
      { kind: "file-exists", path: "/etc/passwd" },
      { kind: "command", command: "cat /etc/passwd" },
      { kind: "command", command: "sudo true" },
    ]);
    expect(checks.every((check) => check.status === "fail")).toBe(true);
    expect(() => resolveInsideRoot(root, "../x")).toThrow();
  });

  it("does not follow a symlinked directory out of the workspace", async () => {
    const outside = mkdtempSync(join(tmpdir(), "jin-outside-"));
    try {
      writeFileSync(join(outside, "secret.txt"), "secret", "utf8");
      symlinkSync(outside, join(root, "linked"), "dir");
      const checks = await evaluateAssertions(root, [
        { kind: "file-exists", path: "linked/secret.txt" },
      ]);
      expect(checks[0]?.status).toBe("fail");
      expect(scanWorkspaceFiles(root).files.map((file) => file.path)).not.toContain(
        "linked/secret.txt",
      );
    } finally {
      rmSync(outside, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("grep scope that does not exist fails instead of passing vacuously", async () => {
    const checks = await evaluateAssertions(root, [
      { kind: "grep", pattern: "x", path: "src/nope", shouldMatch: false },
      { kind: "grep", pattern: "x", glob: "src/**/*.py" },
    ]);
    expect(checks.map((check) => check.status)).toEqual(["fail", "fail"]);
  });

  it("scan skips node_modules and .jin", () => {
    write(".jin/constraints.json", "{}");
    const paths = scanWorkspaceFiles(root).files.map((file) => file.path);
    expect(paths).toContain("src/a.ts");
    expect(paths.some((path) => path.startsWith("node_modules/"))).toBe(false);
    expect(paths.some((path) => path.startsWith(".jin/"))).toBe(false);
  });
});

describe("exportedSymbols / importSpecifiers", () => {
  it("reads ESM declarations, export lists, default, and CJS", () => {
    const symbols = exportedSymbols(
      [
        "export async function run() {}",
        "export class Thing {}",
        "const local = 1;",
        "export { local as renamed, other };",
        "export default Thing;",
        "exports.legacy = 1;",
      ].join("\n"),
    );
    expect([...symbols].sort()).toEqual(["Thing", "default", "legacy", "other", "renamed", "run"]);
  });

  it("reads static, side-effect, dynamic, and require specifiers", () => {
    expect(
      importSpecifiers(
        [
          'import a from "./a";',
          'import "./side";',
          'export { b } from "./b";',
          'const c = require("./c");',
          'const d = await import("./d");',
        ].join("\n"),
      ).sort(),
    ).toEqual(["./a", "./b", "./c", "./d", "./side"]);
  });
});

function rule(partial: Partial<ConstraintRule> & Pick<ConstraintRule, "kind">): ConstraintRule {
  return {
    id: "rule-1",
    name: "test rule",
    enabled: true,
    source: "manual",
    createdAt: "2026-01-01T00:00:00.000Z",
    ...partial,
  } as ConstraintRule;
}

describe("evaluateConstraints", () => {
  it("forbidden-import matches from-prefix files against specifier pattern", async () => {
    const checks = await evaluateConstraints(root, [
      rule({ kind: "forbidden-import", from: "src/ui", to: "db" }),
      rule({ kind: "forbidden-import", from: "src/db", to: "ui", name: "clean direction" }),
    ]);
    expect(checks.map((check) => check.status)).toEqual(["fail", "pass"]);
    expect(checks[0]?.detail).toContain("src/ui/view.ts");
    expect(checks[0]?.name).toContain("constraint:");
  });

  it("forbidden-pattern honors path scopes and globs", async () => {
    const checks = await evaluateConstraints(root, [
      rule({ kind: "forbidden-pattern", pattern: "lodash" }),
      rule({ kind: "forbidden-pattern", pattern: "lodash", paths: ["src/ui"], name: "scoped" }),
      rule({ kind: "forbidden-pattern", pattern: "lodash", paths: ["src/**/*.ts"], name: "glob" }),
    ]);
    expect(checks.map((check) => check.status)).toEqual(["fail", "pass", "fail"]);
  });

  it("command rules run through the shell guard; disabled rules never run", async () => {
    const checks = await evaluateConstraints(root, [
      rule({ kind: "command", command: 'node -e "process.exit(0)"' }),
      rule({ kind: "command", command: "cat /etc/passwd", name: "guarded" }),
      rule({ kind: "forbidden-pattern", pattern: "lodash", enabled: false, name: "off" }),
    ]);
    expect(checks.map((check) => check.status)).toEqual(["pass", "fail"]);
  });
});

describe("constraint preview and intercept counting", () => {
  it("previews scan-based rules without enabling them", () => {
    const preview = previewConstraintRule(
      root,
      rule({ kind: "forbidden-import", from: "src/ui", to: "db" }),
    );
    expect(preview.hits).toBe(2);
    expect(preview.detail).toContain("src/ui/view.ts");
  });

  it("never executes command rules in preview", () => {
    const preview = previewConstraintRule(
      root,
      rule({ kind: "command", command: 'node -e "process.exit(1)"' }),
    );
    expect(preview.hits).toBeNull();
  });

  it("reports intercepts only for failing enabled rules", async () => {
    const intercepted: string[] = [];
    await evaluateConstraints(
      root,
      [
        rule({ kind: "forbidden-pattern", pattern: "lodash", name: "hit" }),
        rule({ kind: "forbidden-pattern", pattern: "no-such-text", name: "clean" }),
        rule({ kind: "forbidden-pattern", pattern: "lodash", name: "off", enabled: false }),
      ],
      { onIntercept: (rule) => intercepted.push(rule.name) },
    );
    expect(intercepted).toEqual(["hit"]);
  });
});
