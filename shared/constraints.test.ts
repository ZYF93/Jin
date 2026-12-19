import { describe, expect, it } from "vite-plus/test";
import {
  describeAssertion,
  intentAssertions,
  parseConstraintProposal,
  parseConstraintRule,
  parseDeterministicAssertion,
  parseDeterministicAssertions,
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
