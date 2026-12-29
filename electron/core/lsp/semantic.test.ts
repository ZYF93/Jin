import { describe, expect, it } from "vite-plus/test";
import type { LspFactDiagnostic } from "./client";
import {
  applyRenameEdits,
  diagnosticGate,
  diagnosticRepairFeedback,
  diffDiagnostics,
  parseWorkspaceEdit,
} from "./semantic";

function diag(partial: Partial<LspFactDiagnostic>): LspFactDiagnostic {
  return {
    path: "src/a.ts",
    line: 1,
    character: 1,
    severity: "error",
    message: "boom",
    source: "ts",
    ...partial,
  };
}

describe("diffDiagnostics / diagnosticGate", () => {
  it("treats a line-shifted pre-existing error as persisting, not introduced", () => {
    const diff = diffDiagnostics([diag({ line: 3 })], [diag({ line: 9 })]);
    expect(diff.introduced).toEqual([]);
    expect(diff.persisting).toHaveLength(1);
  });

  it("blocks on new errors in changed files with repair feedback", () => {
    const gate = diagnosticGate({
      before: [],
      after: [diag({ message: "Cannot find name 'x'" })],
      changedFiles: ["src/a.ts"],
      baselineCoveredFiles: new Set(["src/a.ts"]),
    });
    expect(gate.status).toBe("fail");
    expect(diagnosticRepairFeedback(gate)).toContain("src/a.ts:1:1");
    expect(diagnosticRepairFeedback(gate)).toContain("Fix these");
  });

  it("does not block errors in files without a baseline", () => {
    const gate = diagnosticGate({
      before: [],
      after: [diag({})],
      changedFiles: ["src/a.ts"],
      baselineCoveredFiles: new Set<string>(),
    });
    expect(gate.status).toBe("pass");
    expect(gate.detail).toContain("without a diagnostics baseline");
  });

  it("ignores diagnostics outside the changed set and reports fixes", () => {
    const gate = diagnosticGate({
      before: [diag({ message: "old" })],
      after: [diag({ path: "src/other.ts", message: "new elsewhere" })],
      changedFiles: ["src/a.ts"],
    });
    expect(gate.status).toBe("pass");
    expect(gate.fixedCount).toBe(1);
    expect(gate.detail).toContain("fixed");
  });

  it("warnings do not block unless requested", () => {
    const input = {
      before: [],
      after: [diag({ severity: "warning" as const, message: "unused" })],
      changedFiles: ["src/a.ts"],
    };
    expect(diagnosticGate(input).status).toBe("pass");
    expect(diagnosticGate({ ...input, blockOnWarnings: true }).status).toBe("fail");
  });
});

describe("rename WorkspaceEdit", () => {
  const root = "/repo";
  const edit = {
    changes: {
      "file:///repo/src/a.ts": [
        {
          range: { start: { line: 0, character: 6 }, end: { line: 0, character: 9 } },
          newText: "bar",
        },
        {
          range: { start: { line: 1, character: 12 }, end: { line: 1, character: 15 } },
          newText: "bar",
        },
      ],
      "file:///repo/src/b.ts": [
        {
          range: { start: { line: 0, character: 9 }, end: { line: 0, character: 12 } },
          newText: "bar",
        },
      ],
    },
  };

  it("parses and applies a cross-file rename", () => {
    const edits = parseWorkspaceEdit(edit, root);
    expect(edits).toHaveLength(3);
    const plan = applyRenameEdits(
      edits,
      new Map([
        ["src/a.ts", "const foo = 1;\nconsole.log(foo);"],
        ["src/b.ts", "import { foo } from './a';"],
      ]),
      { expectedOldText: "foo" },
    );
    expect(plan.contents.get("src/a.ts")).toBe("const bar = 1;\nconsole.log(bar);");
    expect(plan.contents.get("src/b.ts")).toBe("import { bar } from './a';");
    expect(plan.files).toEqual(["src/a.ts", "src/b.ts"]);
  });

  it("refuses edits outside the project and file operations", () => {
    expect(() =>
      parseWorkspaceEdit(
        { changes: { "file:///etc/passwd": [{ range: {}, newText: "x" }] } },
        root,
      ),
    ).toThrow(/outside the project/);
    expect(() =>
      parseWorkspaceEdit(
        {
          documentChanges: [{ kind: "rename", oldUri: "file:///repo/a", newUri: "file:///repo/b" }],
        },
        root,
      ),
    ).toThrow(/file operation/);
  });

  it("refuses stale edits whose replaced text is not the old symbol", () => {
    const edits = parseWorkspaceEdit(edit, root);
    expect(() =>
      applyRenameEdits(
        edits,
        new Map([
          ["src/a.ts", "const xyz = 1;\nconsole.log(xyz);"],
          ["src/b.ts", "import { foo } from './a';"],
        ]),
        { expectedOldText: "foo" },
      ),
    ).toThrow(/not "foo"/);
  });

  it("supports documentChanges shape", () => {
    const edits = parseWorkspaceEdit(
      {
        documentChanges: [
          {
            textDocument: { uri: "file:///repo/src/a.ts", version: 3 },
            edits: [
              {
                range: {
                  start: { line: 0, character: 0 },
                  end: { line: 0, character: 3 },
                },
                newText: "bar",
              },
            ],
          },
        ],
      },
      root,
    );
    expect(edits).toEqual([
      {
        path: "src/a.ts",
        startLine: 1,
        startCharacter: 1,
        endLine: 1,
        endCharacter: 4,
        newText: "bar",
      },
    ]);
  });
});

describe("L10 rename validation", () => {
  const root = "/repo";
  const oneEdit = (newText: string) => [
    { path: "src/a.ts", startLine: 1, startCharacter: 7, endLine: 1, endCharacter: 10, newText },
  ];
  it("refuses edits whose newText is not the requested name", () => {
    expect(() =>
      applyRenameEdits(oneEdit("evil(); //"), new Map([["src/a.ts", "const foo = 1;"]]), {
        expectedOldText: "foo",
        expectedNewText: "bar",
      }),
    ).toThrow(/not the requested/);
    expect(() =>
      applyRenameEdits(oneEdit("bar"), new Map([["src/a.ts", "const foo = 1;"]]), {
        expectedOldText: "foo",
        expectedNewText: "not a name!",
      }),
    ).toThrow(/Invalid symbol name/);
  });

  it("refuses oversized edits and malformed documentChanges", () => {
    expect(() =>
      parseWorkspaceEdit(
        {
          changes: {
            "file:///repo/src/a.ts": [
              {
                range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } },
                newText: "x".repeat(600),
              },
            ],
          },
        },
        root,
      ),
    ).toThrow(/chars of newText/);
    expect(() =>
      parseWorkspaceEdit({ documentChanges: [{ edits: [{ range: {}, newText: "bar" }] }] }, root),
    ).toThrow(/malformed documentChanges/);
    expect(() =>
      parseWorkspaceEdit(
        { documentChanges: [{ textDocument: { uri: "file:///repo/src/a.ts" }, edits: "nope" }] },
        root,
      ),
    ).toThrow(/not an array/);
  });
});
