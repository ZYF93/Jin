import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { MAX_STAGED_BYTES, StagedWorkspace } from "./eko-runtime";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), "jin-rename-"));
  roots.push(root);
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "a.ts"), "export const oldName = 1;\n", "utf8");
  writeFileSync(join(root, "src", "b.ts"), "import { oldName } from './a';\n", "utf8");
  writeFileSync(join(root, "src", "outside.ts"), "export const x = 1;\n", "utf8");
  return root;
}

describe("lsp_rename staged scope (item 6)", () => {
  it("stages a multi-file rename atomically inside scope", () => {
    const root = fixture();
    const workspace = new StagedWorkspace(
      root,
      MAX_STAGED_BYTES,
      new Set(["src/a.ts", "src/b.ts"]),
    );
    const staged = workspace.stageWritesAtomic([
      { path: "src/a.ts", content: "export const newName = 1;\n" },
      { path: "src/b.ts", content: "import { newName } from './a';\n" },
    ]);
    expect(staged).toEqual(["src/a.ts", "src/b.ts"]);
    expect(readFileSync(join(root, "src", "a.ts"), "utf8")).toContain("oldName");
    expect(workspace.read("src/a.ts")).toContain("newName");
  });

  it("refuses the whole rename when one file is out of scope", () => {
    const root = fixture();
    const workspace = new StagedWorkspace(root, MAX_STAGED_BYTES, new Set(["src/a.ts"]));
    expect(() =>
      workspace.stageWritesAtomic([
        { path: "src/a.ts", content: "export const newName = 1;\n" },
        { path: "src/outside.ts", content: "export const y = 2;\n" },
      ]),
    ).toThrow();
    // Nothing staged: no half-renamed state reaches review.
    expect(workspace.toEdits()).toEqual([]);
  });
});
