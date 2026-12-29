import { describe, expect, it } from "vite-plus/test";
import { detectLanguageServers, languageServerSpecFor } from "./registry";

describe("languageServerSpecFor", () => {
  it("resolves the bundled TypeScript spec that detection reports", () => {
    const statuses = detectLanguageServers(["src/a.ts"], []);
    const bundled = statuses.find((status) => status.id === "typescript-bundled");
    // The bundled server ships with the repo's devDependencies; when it is
    // present, spec resolution must not drop it (collectLspFacts skips
    // statuses whose spec resolves to null).
    if (bundled) {
      const spec = languageServerSpecFor(bundled, []);
      expect(spec?.id).toBe("typescript-bundled");
      expect(spec?.entryPath).toContain("typescript-language-server");
    }
  });

  it("returns null for unknown server ids", () => {
    const spec = languageServerSpecFor(
      {
        id: "nope",
        language: "Nope",
        server: "",
        status: "missing",
        installHint: "",
        extensions: [],
      } as never,
      [],
    );
    expect(spec).toBeNull();
  });
});
