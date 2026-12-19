import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { parseConstraintProposal } from "../../../shared/constraints";
import { draftInvariantTest, projectHasFastCheck } from "./invariant";

const roots: string[] = [];

function fixture(pkg: Record<string, unknown> | null): string {
  const root = mkdtempSync(join(tmpdir(), "jin-invariant-"));
  roots.push(root);
  if (pkg !== null) {
    writeFileSync(join(root, "package.json"), JSON.stringify(pkg), "utf8");
  }
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("draftInvariantTest", () => {
  it("generates a zero-dependency seeded template without fast-check", () => {
    const root = fixture({ name: "x", private: true });
    const draft = draftInvariantTest(root, "parsing then serializing round-trips");
    expect(draft.usesFastCheck).toBe(false);
    expect(draft.fileDraft.path).toMatch(
      /^jin-invariants\/parsing-then-serializing-round-trips-[0-9a-f]{8}\.property\.mjs$/,
    );
    expect(draft.fileDraft.content).toContain("mulberry32");
    expect(draft.fileDraft.content).toContain("checkInvariant is not implemented");
    expect(draft.rule.kind).toBe("command");
    if (draft.rule.kind === "command") {
      expect(draft.rule.command).toBe(`node ${draft.fileDraft.path}`);
    }
    expect(draft.rule.enabled).toBe(false);
  });

  it("uses fast-check when the project already depends on it", () => {
    const root = fixture({
      name: "x",
      private: true,
      devDependencies: { "fast-check": "^3.0.0" },
    });
    expect(projectHasFastCheck(root)).toBe(true);
    const draft = draftInvariantTest(root, "output is always sorted");
    expect(draft.usesFastCheck).toBe(true);
    expect(draft.fileDraft.content).toContain('from "fast-check"');
    expect(draft.fileDraft.content).toContain("fc.assert");
  });

  it("is deterministic for the same invariant text", () => {
    const root = fixture(null);
    const a = draftInvariantTest(root, "余额永不为负 balance never negative");
    const b = draftInvariantTest(root, "余额永不为负 balance never negative");
    expect(a.fileDraft.path).toBe(b.fileDraft.path);
    expect(a.fileDraft.content).toBe(b.fileDraft.content);
  });

  it("the generated template runs with plain node and fails until filled in", () => {
    const root = fixture({ name: "x", private: true });
    const draft = draftInvariantTest(root, "ids are unique");
    const file = join(root, "template.mjs");
    writeFileSync(file, draft.fileDraft.content, "utf8");
    // Unimplemented checkInvariant must fail, never pass vacuously.
    expect(() => execFileSync(process.execPath, [file], { encoding: "utf8" })).toThrow(
      /not implemented/,
    );
    // Filling the check in makes the same template pass.
    writeFileSync(
      file,
      draft.fileDraft.content.replace(
        'throw new Error("checkInvariant is not implemented yet — fill in the property");',
        "return _sample >= 0;",
      ),
      "utf8",
    );
    const out = execFileSync(process.execPath, [file], { encoding: "utf8" });
    expect(out).toContain("invariant property holds");
  });

  it("rejects empty invariant text", () => {
    const root = fixture(null);
    expect(() => draftInvariantTest(root, "   ")).toThrow(/required/);
  });
});

describe("constraint proposal file drafts", () => {
  it("round-trips through the proposal parser and stays disabled", () => {
    const root = fixture(null);
    const draft = draftInvariantTest(root, "totals match the sum of parts");
    const parsed = parseConstraintProposal({
      id: "p1",
      rule: { ...draft.rule, enabled: true },
      correctionText: "totals match the sum of parts",
      source: "invariant",
      createdAt: draft.rule.createdAt,
      fileDraft: draft.fileDraft,
    });
    expect(parsed?.rule.enabled).toBe(false);
    expect(parsed?.fileDraft?.path).toBe(draft.fileDraft.path);
  });

  it("drops proposals whose file draft escapes or targets internals", () => {
    const root = fixture(null);
    const draft = draftInvariantTest(root, "x holds");
    for (const path of ["../evil.mjs", ".jin/evil.mjs", "/abs/evil.mjs", "node_modules/evil.mjs"]) {
      const parsed = parseConstraintProposal({
        id: "p1",
        rule: draft.rule,
        correctionText: "x",
        source: "invariant",
        createdAt: draft.rule.createdAt,
        fileDraft: { path, content: "evil" },
      });
      expect(parsed).toBeNull();
    }
  });
});
