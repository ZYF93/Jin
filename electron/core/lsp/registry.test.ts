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

  it("bundled spec runs Electron as Node in the packaged app", () => {
    const versions = process.versions as Record<string, string | undefined>;
    versions.electron = "44.0.0";
    try {
      const statuses = detectLanguageServers(["src/a.ts"], []);
      const bundled = statuses.find((status) => status.id === "typescript-bundled");
      if (bundled) {
        const spec = languageServerSpecFor(bundled, []);
        expect(spec?.env?.ELECTRON_RUN_AS_NODE).toBe("1");
      }
    } finally {
      delete versions.electron;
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
