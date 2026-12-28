import { describe, expect, it } from "vite-plus/test";
import {
  describeAssertion,
  describeBrowserAssertion,
  intentAssertions,
  parseBrowserAssertion,
  parseBrowserAssertions,
  parseConstraintProposal,
  parseConstraintRule,
  parseDeterministicAssertion,
  parseDeterministicAssertions,
  validateBrowserAssertion,
} from "./constraints";

describe("parseDeterministicAssertion", () => {
  it("parses every kind", () => {
    expect(parseDeterministicAssertion({ kind: "command", command: "node -e 1" })).toEqual({
      kind: "command",
      command: "node -e 1",
    });
    expect(
      parseDeterministicAssertion({ kind: "command", command: "false", expectExitCode: 1 }),
    ).toEqual({ kind: "command", command: "false", expectExitCode: 1 });
    expect(parseDeterministicAssertion({ kind: "file-exists", path: "src/a.ts" })).toEqual({
      kind: "file-exists",
      path: "src/a.ts",
    });
    expect(parseDeterministicAssertion({ kind: "file-absent", path: "src/old.ts" })).toEqual({
      kind: "file-absent",
      path: "src/old.ts",
    });
    expect(
      parseDeterministicAssertion({ kind: "export-exists", path: "src/a.ts", symbol: "createA" }),
    ).toEqual({ kind: "export-exists", path: "src/a.ts", symbol: "createA" });
    expect(
      parseDeterministicAssertion({
        kind: "grep",
        pattern: "lodash",
        path: "src",
        shouldMatch: false,
      }),
    ).toEqual({ kind: "grep", pattern: "lodash", path: "src", shouldMatch: false });
  });

  it("rejects malformed, escaping, and uncompilable assertions", () => {
    expect(parseDeterministicAssertion({ kind: "file-exists", path: "../etc/passwd" })).toBeNull();
    expect(parseDeterministicAssertion({ kind: "file-exists", path: "/etc/passwd" })).toBeNull();
    expect(parseDeterministicAssertion({ kind: "grep", pattern: "([invalid" })).toBeNull();
    expect(parseDeterministicAssertion({ kind: "command", command: "a\nb" })).toBeNull();
    expect(
      parseDeterministicAssertion({ kind: "command", command: "true", expectExitCode: 999 }),
    ).toBeNull();
    expect(
      parseDeterministicAssertion({ kind: "export-exists", path: "src/a.ts", symbol: "not valid" }),
    ).toBeNull();
    expect(parseDeterministicAssertion({ kind: "teleport" })).toBeNull();
    expect(parseDeterministicAssertion("file-exists src/a.ts")).toBeNull();
  });

  it("counts drops in a list instead of silently trimming", () => {
    const { assertions, dropped } = parseDeterministicAssertions([
      { kind: "file-exists", path: "src/a.ts" },
      { kind: "grep", pattern: "([" },
      42,
    ]);
    expect(assertions).toHaveLength(1);
    expect(dropped).toBe(2);
    expect(parseDeterministicAssertions(undefined)).toEqual({ assertions: [], dropped: 0 });
  });
});

describe("intentAssertions", () => {
  it("collects and deduplicates task + node-intent assertions; legacy intents have none", () => {
    const assertion = { kind: "file-exists", path: "src/a.ts" } as const;
    expect(
      intentAssertions({
        tasks: [{ assertions: [assertion] }, {}],
        nodeIntents: [{ assertions: [assertion, { kind: "file-absent", path: "src/b.ts" }] }],
      }),
    ).toHaveLength(2);
    expect(intentAssertions({ tasks: [{}], nodeIntents: [{}] })).toEqual([]);
  });

  it("describes assertions for review UI and check names", () => {
    expect(describeAssertion({ kind: "command", command: "pnpm test" })).toContain("pnpm test");
    expect(
      describeAssertion({ kind: "grep", pattern: "x", path: "src", shouldMatch: false }),
    ).toContain("absent");
    expect(describeAssertion({ kind: "file-exists", path: "a.ts", name: "custom" })).toBe("custom");
  });
});

describe("parseConstraintRule / proposal", () => {
  const base = {
    id: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
    name: "no lodash",
    enabled: true,
    source: "manual",
    createdAt: "2026-01-01T00:00:00.000Z",
  };

  it("parses each rule kind and rejects invalid regex/paths", () => {
    expect(
      parseConstraintRule({ ...base, kind: "forbidden-pattern", pattern: "lodash" }),
    ).toMatchObject({ kind: "forbidden-pattern", enabled: true });
    expect(
      parseConstraintRule({ ...base, kind: "forbidden-import", from: "src/ui", to: "db" }),
    ).toMatchObject({ kind: "forbidden-import", from: "src/ui" });
    expect(parseConstraintRule({ ...base, kind: "command", command: "node -e 1" })).toMatchObject({
      kind: "command",
    });
    expect(parseConstraintRule({ ...base, kind: "forbidden-pattern", pattern: "([" })).toBeNull();
    expect(
      parseConstraintRule({ ...base, kind: "forbidden-import", from: "../outside", to: "db" }),
    ).toBeNull();
    expect(parseConstraintRule({ ...base, kind: "nope" })).toBeNull();
  });

  it("forces a proposal's rule disabled whatever the file says", () => {
    const proposal = parseConstraintProposal({
      id: "01ARZ3NDEKTSV4RRFFQ69G5FAW",
      rule: { ...base, kind: "forbidden-pattern", pattern: "lodash", enabled: true },
      correctionText: "不要用 lodash",
      source: "manual",
      createdAt: base.createdAt,
    });
    expect(proposal?.rule.enabled).toBe(false);
  });
});

describe("browser assertion DSL", () => {
  it("parses route/viewport/click/fill/expect steps", () => {
    expect(
      parseBrowserAssertion({
        kind: "browser",
        route: "/settings?tab=api",
        viewport: { width: 390, height: 844 },
        steps: [
          { action: "fill", selector: "#name", value: "jin" },
          { action: "click", selector: "form > button[type=submit]" },
          { action: "expect-text", text: "Saved", selector: ".toast" },
          { action: "expect-url", url: "/settings" },
        ],
        name: "settings save",
      }),
    ).toEqual({
      kind: "browser",
      route: "/settings?tab=api",
      viewport: { width: 390, height: 844 },
      steps: [
        { action: "fill", selector: "#name", value: "jin" },
        { action: "click", selector: "form > button[type=submit]" },
        { action: "expect-text", text: "Saved", selector: ".toast" },
        { action: "expect-url", url: "/settings" },
      ],
      name: "settings save",
    });
    expect(parseBrowserAssertion({ kind: "browser", route: "/#/dashboard" })).toEqual({
      kind: "browser",
      route: "/#/dashboard",
    });
    expect(
      describeBrowserAssertion({
        kind: "browser",
        route: "/",
        steps: [{ action: "expect-text", text: "Hi" }],
      }),
    ).toContain("browser /");
  });

  it("rejects external routes, script fields, and malformed steps", () => {
    // External / smuggled origins.
    expect(parseBrowserAssertion({ kind: "browser", route: "https://evil.example/" })).toBeNull();
    expect(parseBrowserAssertion({ kind: "browser", route: "//evil.example/" })).toBeNull();
    expect(parseBrowserAssertion({ kind: "browser", route: "/\\evil.example" })).toBeNull();
    expect(parseBrowserAssertion({ kind: "browser", route: "javascript:alert(1)" })).toBeNull();
    expect(parseBrowserAssertion({ kind: "browser", route: "settings" })).toBeNull();
    // No script escape hatch, at assertion or step level.
    expect(parseBrowserAssertion({ kind: "browser", route: "/", script: "alert(1)" })).toBeNull();
    expect(
      parseBrowserAssertion({
        kind: "browser",
        route: "/",
        steps: [{ action: "click", selector: "#a", evaluate: "alert(1)" }],
      }),
    ).toBeNull();
    // Unknown actions and malformed steps drop the whole assertion.
    expect(
      parseBrowserAssertion({
        kind: "browser",
        route: "/",
        steps: [{ action: "eval", code: "x" }],
      }),
    ).toBeNull();
    expect(
      parseBrowserAssertion({ kind: "browser", route: "/", steps: [{ action: "click" }] }),
    ).toBeNull();
    expect(
      parseBrowserAssertion({
        kind: "browser",
        route: "/",
        steps: [{ action: "click", selector: "<script>" }],
      }),
    ).toBeNull();
    expect(
      parseBrowserAssertion({
        kind: "browser",
        route: "/",
        steps: [{ action: "expect-url", url: "https://evil.example/" }],
      }),
    ).toBeNull();
    expect(
      parseBrowserAssertion({ kind: "browser", route: "/", viewport: { width: 10, height: 800 } }),
    ).toBeNull();
    expect(
      parseBrowserAssertion({
        kind: "browser",
        route: "/",
        steps: Array.from({ length: 21 }, () => ({ action: "click", selector: "#a" })),
      }),
    ).toBeNull();
  });

  it("is not a deterministic assertion kind until the executor routes it", () => {
    // Fail-closed pin: the assertion executor has no browser route, so the
    // planner parser must not accept browser assertions into that union
    // (they would be silently skipped and count as acceptance).
    expect(parseDeterministicAssertion({ kind: "browser", route: "/" })).toBeNull();
  });

  it("counts drops in a list and validates hand-built assertions", () => {
    const { assertions, dropped } = parseBrowserAssertions([
      { kind: "browser", route: "/" },
      { kind: "browser", route: "https://evil.example/" },
      42,
    ]);
    expect(assertions).toHaveLength(1);
    expect(dropped).toBe(2);
    expect(parseBrowserAssertions(undefined)).toEqual({ assertions: [], dropped: 0 });
    expect(validateBrowserAssertion({ kind: "browser", route: "/" })).toBeNull();
    expect(validateBrowserAssertion({ kind: "browser", route: "//evil.example" })).toContain(
      "same-origin",
    );
    expect(
      validateBrowserAssertion({
        kind: "browser",
        route: "/",
        steps: [{ action: "expect-url", url: "https://evil.example/" }],
      }),
    ).toContain("invalid browser step");
  });
});
