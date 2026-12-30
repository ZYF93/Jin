import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { readProjectFile } from "./tree";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe("readProjectFile", () => {
  it("reads through a symlinked project root (macOS /var -> /private/var)", () => {
    const base = mkdtempSync(join(tmpdir(), "jin-tree-"));
    roots.push(base);
    const real = join(base, "real");
    mkdirSync(join(real, "src"), { recursive: true });
    writeFileSync(join(real, "src", "index.ts"), "export const x = 1;\n", "utf8");
    const alias = join(base, "alias");
    symlinkSync(real, alias, "junction");

    const file = readProjectFile(alias, "src/index.ts");
    expect(file.content).toContain("export const x = 1;");
    expect(file.path).toBe("src/index.ts");
  });

  it("still refuses paths escaping the root", () => {
    const base = mkdtempSync(join(tmpdir(), "jin-tree-"));
    roots.push(base);
    writeFileSync(join(base, "outside.txt"), "secret\n", "utf8");
    const root = join(base, "project");
    mkdirSync(root, { recursive: true });

    expect(() => readProjectFile(root, "../outside.txt")).toThrow(/escapes/);
  });
});
