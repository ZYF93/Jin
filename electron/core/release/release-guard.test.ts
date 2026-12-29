import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { runReleaseGuard, verifyChecksums, writeChecksums } from "./release-guard";
const config = {
  appId: "dev.jin",
  mac: { hardenedRuntime: true, entitlements: "e.plist" },
  publish: [{ provider: "github" }],
};
describe("D21 release guard", () => {
  it(".gitignore anchors the release output dir so this source dir is not ignored", () => {
    // Unanchored `release/` also matches electron/core/release/, which once
    // dropped this module from the push manifest and broke CI (TS2307).
    const lines = readFileSync(join(process.cwd(), ".gitignore"), "utf8")
      .split("\n")
      .map((l) => l.trim());
    expect(lines).toContain("/release/");
    expect(lines).not.toContain("release/");
  });
  it("checksums round-trip and tampering fails", () => {
    const dir = mkdtempSync(join(tmpdir(), "jin-rel-"));
    try {
      writeFileSync(join(dir, "Jin-Linux-0.3.0.AppImage"), "binary-v1");
      writeChecksums(dir);
      expect(verifyChecksums(dir)[0].level).toBe("ok");
      writeFileSync(join(dir, "Jin-Linux-0.3.0.AppImage"), "tampered");
      expect(verifyChecksums(dir).some((f) => f.level === "error")).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
  it("strict fails on missing certificates, default only warns", () => {
    const dir = mkdtempSync(join(tmpdir(), "jin-rel-"));
    try {
      writeFileSync(join(dir, "Jin-Linux-0.3.0.AppImage"), "x");
      writeFileSync(join(dir, "latest-linux.yml"), "version: 0.3.0\n");
      writeChecksums(dir);
      const relaxed = runReleaseGuard({
        dir,
        builderConfig: config,
        env: {},
        platforms: ["linux"],
      });
      expect(relaxed.ok).toBe(true);
      expect(
        relaxed.findings.some((f) => f.level === "warn" && /certificate|identity/.test(f.message)),
      ).toBe(true);
      const strict = runReleaseGuard({
        dir,
        builderConfig: config,
        env: {},
        platforms: ["linux"],
        strict: true,
      });
      expect(strict.ok).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
  it("missing updater yml is an error", () => {
    const dir = mkdtempSync(join(tmpdir(), "jin-rel-"));
    try {
      writeFileSync(join(dir, "Jin-Windows-Setup.exe"), "x");
      writeChecksums(dir);
      const report = runReleaseGuard({ dir, builderConfig: config, env: {}, platforms: ["win"] });
      expect(report.ok).toBe(false);
      expect(report.findings.some((f) => f.message.includes("latest.yml"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});
