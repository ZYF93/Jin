import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import {
  draftConstraintRule,
  heuristicConstraintDraft,
  parseModelConstraintDraft,
} from "./propose";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "jin-propose-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe("heuristicConstraintDraft", () => {
  it("distills Chinese and English bans into forbidden-pattern drafts", () => {
    expect(heuristicConstraintDraft("不要用 lodash，以后都用原生方法", "manual")).toMatchObject({
      kind: "forbidden-pattern",
      pattern: "lodash",
      enabled: false,
    });
    expect(heuristicConstraintDraft("禁用 `moment`", "manual")).toMatchObject({
      kind: "forbidden-pattern",
      pattern: "moment",
    });
    expect(heuristicConstraintDraft("don't use axios here", "manual")).toMatchObject({
      kind: "forbidden-pattern",
      pattern: "axios",
    });
  });

  it("distills dependency-direction corrections into forbidden-import drafts", () => {
    expect(heuristicConstraintDraft("src/ui 不能 import ../db", "review-feedback")).toMatchObject({
      kind: "forbidden-import",
      from: "src/ui",
      to: "\\.\\./db",
    });
    expect(heuristicConstraintDraft("src/ui must not import ../db/client", "manual")).toMatchObject(
      {
        kind: "forbidden-import",
        from: "src/ui",
      },
    );
  });

  it("scopes a ban to a directory when the correction names one", () => {
    expect(heuristicConstraintDraft("不要在 src/ui 里用 lodash", "manual")).toMatchObject({
      kind: "forbidden-pattern",
      pattern: "lodash",
      paths: ["src/ui"],
    });
  });

  it("returns null instead of inventing a rule for vague corrections", () => {
    expect(heuristicConstraintDraft("写得好一点", "manual")).toBeNull();
    expect(heuristicConstraintDraft("make it cleaner please", "manual")).toBeNull();
    expect(heuristicConstraintDraft("", "manual")).toBeNull();
  });
});

describe("parseModelConstraintDraft", () => {
  it("accepts a valid model draft and forces it disabled", () => {
    const rule = parseModelConstraintDraft(
      { name: "no lodash", kind: "forbidden-pattern", pattern: "lodash", enabled: true },
      "manual",
      root,
    );
    expect(rule).toMatchObject({ kind: "forbidden-pattern", enabled: false, source: "manual" });
  });

  it("rejects model errors, invalid shapes, and shell-guard violations", () => {
    expect(() => parseModelConstraintDraft({ error: "too vague" }, "manual", root)).toThrow(
      "too vague",
    );
    expect(() =>
      parseModelConstraintDraft(
        { name: "x", kind: "forbidden-pattern", pattern: "([" },
        "manual",
        root,
      ),
    ).toThrow();
    expect(() =>
      parseModelConstraintDraft(
        { name: "x", kind: "command", command: "cat /etc/passwd" },
        "manual",
        root,
      ),
    ).toThrow(/Absolute paths/);
  });
});

describe("draftConstraintRule", () => {
  it("falls back to the heuristic without a provider", async () => {
    const draft = await draftConstraintRule({
      root,
      correctionText: "不要用 lodash",
      source: "manual",
      provider: null,
    });
    expect(draft.via).toBe("heuristic");
    expect(draft.rule.enabled).toBe(false);
  });

  it("errors explicitly when neither path can draft a rule", async () => {
    await expect(
      draftConstraintRule({ root, correctionText: "be better", source: "manual", provider: null }),
    ).rejects.toThrow(/Could not draft/);
  });
});
