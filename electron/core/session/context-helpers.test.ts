import { describe, expect, it } from "vite-plus/test";
import {
  assembleFileContext,
  diagnosticsBlock,
  symbolWindowContent,
  symbolsByPath,
} from "./context-helpers";

describe("context helpers (batch 13 split)", () => {
  it("head-truncates without symbols and windows/merges with symbols", () => {
    const content = Array.from({ length: 200 }, (_, i) => `line ${i + 1}`).join("\n");
    expect(symbolWindowContent(content, [])).toBe(content.slice(0, 28_000));
    const windowed = symbolWindowContent(content, [{ line: 50 }, { line: 55 }, { line: 190 }]);
    expect(windowed).toContain("// lines 10-95");
    expect(windowed).toContain("// lines 150-200");
    expect(windowed).not.toContain("line 120\n");
  });

  it("renders diagnostics compactly, skipping hints and other files", () => {
    const block = diagnosticsBlock(
      [
        { path: "a.ts", line: 1, character: 2, severity: "error", source: "ts", message: "boom" },
        { path: "a.ts", line: 3, character: 1, severity: "hint", source: "", message: "meh" },
        { path: "b.ts", line: 1, character: 1, severity: "warning", source: "", message: "other" },
      ],
      ["a.ts", "a.ts"],
    );
    expect(block).toBe("a.ts:1:2 [error] ts: boom");
  });

  it("assembles file context under budget, skipping empty bodies", () => {
    const byPath = symbolsByPath([{ path: "a.ts", line: 1 }]);
    const context = assembleFileContext(["a.ts", "missing.ts", "b.ts"], 60, byPath, (path) =>
      path === "missing.ts" ? "" : "x".repeat(50),
    );
    expect(context).toContain("--- FILE: a.ts (symbol windows) ---");
    expect(context).not.toContain("missing.ts");
    expect(context.length).toBeLessThanOrEqual(60 + 80);
  });
});
