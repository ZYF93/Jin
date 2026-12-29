import { describe, expect, it } from "vite-plus/test";
import { isProjectPath, normalizeProjectPath } from "./path-safety";

describe("normalizeProjectPath hardening", () => {
  it("blocks nested .git/.jin/node_modules at any depth, any case", () => {
    for (const path of [
      ".git/hooks/pre-commit",
      "packages/a/.git/hooks/pre-commit",
      "packages/a/.GIT/config",
      "a/node_modules/pkg/index.js",
      "a/.jin/frontend-verify.json",
      ".jin/wal.jsonl",
    ]) {
      expect(isProjectPath(path), path).toBe(false);
    }
  });

  it("blocks credential files but allows templates", () => {
    for (const path of [
      ".env",
      ".env.local",
      "a/.env.production",
      ".npmrc",
      "certs/prod.pem",
      "id_rsa",
    ]) {
      expect(isProjectPath(path), path).toBe(false);
    }
    expect(normalizeProjectPath(".env.example")).toBe(".env.example");
    expect(normalizeProjectPath("src/.env.sample")).toBe("src/.env.sample");
  });

  it("blocks Windows spellings: trailing dot/space, ADS, reserved names", () => {
    for (const path of [".env.", ".git /hooks/x", "file.txt:stream", "CON", "a/nul.txt"]) {
      expect(isProjectPath(path), path).toBe(false);
    }
  });

  it("still allows ordinary paths incl. .github and nested dist", () => {
    expect(normalizeProjectPath(".github/workflows/ci.yml")).toBe(".github/workflows/ci.yml");
    expect(normalizeProjectPath("packages/a/dist/index.js")).toBe("packages/a/dist/index.js");
    expect(normalizeProjectPath("./src//a.ts")).toBe("src/a.ts");
  });
});
