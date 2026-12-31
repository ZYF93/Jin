import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import {
  canonicalExistingPath,
  canonicalPath,
  isPathInside,
  sameCanonicalPath,
  stripWindowsLongPathPrefix,
} from "./canonical-path";

describe("stripWindowsLongPathPrefix", () => {
  it("strips the drive long-path prefix git does not recognise", () => {
    expect(stripWindowsLongPathPrefix("\\\\?\\C:\\Users\\runneradmin\\repo")).toBe(
      "C:\\Users\\runneradmin\\repo",
    );
  });

  it("maps the UNC long-path prefix back to a UNC path, not a relative one", () => {
    expect(stripWindowsLongPathPrefix("\\\\?\\UNC\\server\\share\\repo")).toBe(
      "\\\\server\\share\\repo",
    );
    expect(stripWindowsLongPathPrefix("\\\\?\\unc\\server\\share")).toBe("\\\\server\\share");
  });

  it("leaves ordinary paths untouched", () => {
    expect(stripWindowsLongPathPrefix("C:\\dev\\repo")).toBe("C:\\dev\\repo");
    expect(stripWindowsLongPathPrefix("/home/dev/repo")).toBe("/home/dev/repo");
    expect(stripWindowsLongPathPrefix("\\\\server\\share")).toBe("\\\\server\\share");
  });
});

describe("canonicalPath / sameCanonicalPath / isPathInside", () => {
  it("a missing leaf under a symlinked ancestor canonicalises to the real root", () => {
    const root = mkdtempSync(join(tmpdir(), "jin-canonical-"));
    try {
      mkdirSync(join(root, "real", "repo"), { recursive: true });
      symlinkSync(join(root, "real"), join(root, "alias"));
      const viaAlias = join(root, "alias", "repo", "not-created-yet", "leaf");
      const viaReal = join(
        canonicalExistingPath(join(root, "real")),
        "repo",
        "not-created-yet",
        "leaf",
      );
      expect(canonicalPath(viaAlias)).toBe(viaReal);
      expect(sameCanonicalPath(viaAlias, viaReal)).toBe(true);
      expect(isPathInside(join(root, "alias", "repo"), viaAlias)).toBe(true);
      expect(isPathInside(join(root, "real", "repo"), join(root, "alias", "elsewhere"))).toBe(
        false,
      );
      writeFileSync(join(root, "real", "repo", "a.txt"), "a");
      expect(
        sameCanonicalPath(
          join(root, "alias", "repo", "a.txt"),
          join(root, "real", "repo", "a.txt"),
        ),
      ).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("sibling prefixes are not inside, and a path is inside itself", () => {
    const root = mkdtempSync(join(tmpdir(), "jin-canonical-"));
    try {
      mkdirSync(join(root, "repo"), { recursive: true });
      mkdirSync(join(root, "repo-other"), { recursive: true });
      expect(isPathInside(join(root, "repo"), join(root, "repo"))).toBe(true);
      expect(isPathInside(join(root, "repo"), join(root, "repo-other", "x"))).toBe(false);
      expect(sameCanonicalPath(join(root, "repo"), join(root, "repo-other"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});
