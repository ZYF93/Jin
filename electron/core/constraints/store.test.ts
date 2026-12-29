import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import type { ConstraintRule } from "../../../shared/constraints";
import {
  constraintAlreadyKnown,
  constraintState,
  constraintsPath,
  loadConstraints,
  mutateConstraints,
  validateRuleForProject,
} from "./store";

let root: string;

const rule: ConstraintRule = {
  id: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
  name: "no lodash",
  enabled: true,
  source: "manual",
  createdAt: "2026-01-01T00:00:00.000Z",
  kind: "forbidden-pattern",
  pattern: "lodash",
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "jin-constraint-store-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe("constraint store", () => {
  it("missing file is an empty store with no error", () => {
    expect(constraintState(root)).toEqual({ rules: [], proposals: [], error: null });
  });

  it("round-trips rules and proposals through .jin/constraints.json", () => {
    mutateConstraints(root, (file) => {
      file.rules.push(rule);
      file.proposals.push({
        id: "01ARZ3NDEKTSV4RRFFQ69G5FAW",
        rule: { ...rule, id: "01ARZ3NDEKTSV4RRFFQ69G5FAX", enabled: false },
        correctionText: "不要用 lodash",
        source: "manual",
        createdAt: rule.createdAt,
      });
    });
    expect(existsSync(constraintsPath(root))).toBe(true);
    const loaded = loadConstraints(root);
    expect(loaded.error).toBeNull();
    expect(loaded.file.rules).toEqual([rule]);
    expect(loaded.file.proposals[0]?.rule.enabled).toBe(false);
    // Versionable, human-readable JSON.
    expect(JSON.parse(readFileSync(constraintsPath(root), "utf8")).version).toBe(1);
  });

  it("corrupt file is a visible error, never a crash, and mutations refuse to overwrite it", () => {
    mkdirSync(join(root, ".jin"), { recursive: true });
    writeFileSync(constraintsPath(root), "{ not json", "utf8");
    const state = constraintState(root);
    expect(state.rules).toEqual([]);
    expect(state.error).toContain("not valid JSON");
    expect(() => mutateConstraints(root, () => undefined)).toThrow(/not valid JSON/);
    // The corrupt file is preserved for hand recovery.
    expect(readFileSync(constraintsPath(root), "utf8")).toBe("{ not json");
  });

  it("malformed entries are dropped with a visible error; valid ones survive", () => {
    mkdirSync(join(root, ".jin"), { recursive: true });
    writeFileSync(
      constraintsPath(root),
      JSON.stringify({ version: 1, rules: [rule, { kind: "nope" }, rule], proposals: [] }),
      "utf8",
    );
    const loaded = loadConstraints(root);
    expect(loaded.file.rules).toEqual([rule]);
    expect(loaded.dropped).toBe(2);
    expect(loaded.error).toContain("malformed");
    expect(loaded.corrupt).toBe(false);
  });

  it("dedupe recognizes the same rule body under a different id/name", () => {
    const file = { version: 1 as const, rules: [rule], proposals: [] };
    expect(
      constraintAlreadyKnown(file, { ...rule, id: "other", name: "renamed", enabled: false }),
    ).toBe(true);
    expect(constraintAlreadyKnown(file, { ...rule, pattern: "underscore" })).toBe(false);
  });

  it("command rules must pass the shell guard", () => {
    expect(
      validateRuleForProject(root, {
        ...rule,
        kind: "command",
        command: "node -e 1",
      } as ConstraintRule),
    ).toBeNull();
    expect(
      validateRuleForProject(root, {
        ...rule,
        kind: "command",
        command: "cat /etc/passwd",
      } as ConstraintRule),
    ).toContain("Absolute paths");
  });
});

describe("M13 constraints damage is never silent", () => {
  it("wrong version / non-array rules are corrupt and refuse mutation", () => {
    mkdirSync(join(root, ".jin"), { recursive: true });
    writeFileSync(
      constraintsPath(root),
      JSON.stringify({ version: 2, rules: [rule], proposals: [] }),
      "utf8",
    );
    let state = constraintState(root);
    expect(state.rules).toEqual([]);
    expect(state.error).toContain("unsupported version");
    expect(() => mutateConstraints(root, () => undefined)).toThrow(/unsupported version/);

    writeFileSync(
      constraintsPath(root),
      JSON.stringify({ version: 1, rules: { nope: true }, proposals: [] }),
      "utf8",
    );
    state = constraintState(root);
    expect(state.error).toContain("rules");
    expect(() => mutateConstraints(root, () => undefined)).toThrow(/rules/);
  });

  it("dropping malformed entries backs up the original before rewriting", () => {
    mkdirSync(join(root, ".jin"), { recursive: true });
    const original = JSON.stringify({ version: 1, rules: [rule, { kind: "nope" }], proposals: [] });
    writeFileSync(constraintsPath(root), original, "utf8");
    const { state } = mutateConstraints(root, () => undefined);
    expect(state.error).toContain("backed up");
    const backupPath = state.error!.match(/backed up to (.+)\.$/)?.[1];
    expect(backupPath).toBeTruthy();
    expect(readFileSync(backupPath!, "utf8")).toBe(original);
    expect(loadConstraints(root).file.rules).toEqual([rule]);
  });
});
