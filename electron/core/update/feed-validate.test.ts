import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import {
  feedUrlProblem,
  parseFeedManifest,
  sha512Base64,
  validateGenericFeedDir,
} from "./feed-validate";
describe("D22 generic feed validation", () => {
  it("validates a well-formed local feed and catches tampering", () => {
    const dir = mkdtempSync(join(tmpdir(), "jin-feed-"));
    try {
      const artifact = join(dir, "Jin-Linux-0.3.1.AppImage");
      writeFileSync(artifact, "installer-bytes");
      const yml = [
        "version: 0.3.1",
        "files:",
        "  - url: Jin-Linux-0.3.1.AppImage",
        `    sha512: ${sha512Base64(artifact)}`,
        "    size: 15",
        "path: Jin-Linux-0.3.1.AppImage",
        "",
      ].join("\n");
      writeFileSync(join(dir, "latest-linux.yml"), yml);
      expect(validateGenericFeedDir(dir, "linux").ok).toBe(true);
      writeFileSync(artifact, "tampered-bytes!");
      const bad = validateGenericFeedDir(dir, "linux");
      expect(bad.ok).toBe(false);
      expect(bad.problems.join(" ")).toMatch(/sha512|size/);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
  it("missing yml / version are problems, parser keeps entries", () => {
    expect(validateGenericFeedDir("/nonexistent-jin-feed", "win32").ok).toBe(false);
    const manifest = parseFeedManifest(
      "version: 1.2.3\nfiles:\n  - url: a.zip\n    sha512: abc\n    size: 9\n",
    );
    expect(manifest).toMatchObject({
      version: "1.2.3",
      files: [{ url: "a.zip", sha512: "abc", size: 9 }],
    });
  });
  it("feed URL must be https except localhost", () => {
    expect(feedUrlProblem("https://example.com/feed")).toBeNull();
    expect(feedUrlProblem("http://localhost:8080/feed")).toBeNull();
    expect(feedUrlProblem("http://example.com/feed")).toMatch(/https/);
  });
});
