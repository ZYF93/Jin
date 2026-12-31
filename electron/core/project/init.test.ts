import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
// Native canonical form: plain realpathSync keeps Windows 8.3 spellings
// (RUNNER~1) that locateProject no longer reports.
import { canonicalExistingPath } from "../canonical-path";
import {
  cachePath,
  configPath,
  ensureConfig,
  jinDir,
  locateProject,
  readConfig,
  resetCorruptConfig,
  walPath,
} from "./config";
import { preflightProjectPaths } from "./preflight";
import { initProject, isEmptyProjectRoot } from "./init";

describe("project init", () => {
  it("creates the committed scaffold and ignored cache", () => {
    const root = mkdtempSync(join(tmpdir(), "jin-project-"));
    try {
      const result = initProject(root, {
        name: "Jin Test",
        languages: ["typescript", "react"],
      });

      expect(result.created).toBe(true);
      expect(existsSync(join(root, ".jin", "config.yaml"))).toBe(true);
      expect(existsSync(join(root, ".jin", "wal.jsonl"))).toBe(true);
      expect(existsSync(join(root, ".jin", "cache"))).toBe(true);
      expect(readFileSync(join(root, ".jin", ".gitignore"), "utf8")).toContain("cache/");

      const config = readConfig(root);
      expect(config.project.name).toBe("Jin Test");
      expect(config.project.languages).toEqual(["typescript", "react"]);
      expect(config.approval.mode).toBe("single");
      expect(locateProject(join(root, "src"))).toEqual({
        root: canonicalExistingPath(root),
        initialized: true,
      });
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("is idempotent and force-init never truncates the WAL", () => {
    const root = mkdtempSync(join(tmpdir(), "jin-project-"));
    try {
      initProject(root, { name: "First" });
      const second = initProject(root);
      expect(second.created).toBe(false);
      expect(readConfig(root).project.name).toBe("First");

      writeFileSync(walPath(root), "sentinel\n", "utf8");
      initProject(root, { name: "Forced", force: true });
      expect(readFileSync(walPath(root), "utf8")).toBe("sentinel\n");
      expect(readConfig(root).project.name).toBe("Forced");
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("self-heals a partial .jin/ with no config instead of dead-ending", () => {
    const root = mkdtempSync(join(tmpdir(), "jin-project-"));
    try {
      // Partial init / deleted config: .jin and WAL exist, config.yaml does not.
      mkdirSync(join(root, ".jin"), { recursive: true });
      writeFileSync(walPath(root), "sentinel\n", "utf8");

      expect(locateProject(root)).toEqual({
        root: canonicalExistingPath(root),
        initialized: false,
      });
      expect(() => readConfig(root)).toThrow(/Reopen the project in Jin/);
      expect(() => readConfig(root)).not.toThrow(/jin init/);

      const config = ensureConfig(root);
      expect(existsSync(configPath(root))).toBe(true);
      expect(config.project.name).toBeTruthy();
      expect(readConfig(root)).toEqual(config);
      // Healing must not touch history.
      expect(readFileSync(walPath(root), "utf8")).toBe("sentinel\n");
      expect(locateProject(root)).toEqual({ root: canonicalExistingPath(root), initialized: true });

      // initProject on the same partial state also completes the scaffold.
      rmSync(configPath(root));
      const result = initProject(root);
      expect(existsSync(configPath(root))).toBe(true);
      expect(result.config.project.name).toBeTruthy();
      expect(readFileSync(walPath(root), "utf8")).toBe("sentinel\n");
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("initializes an existing but completely empty .jin/ directory", () => {
    const root = mkdtempSync(join(tmpdir(), "jin-project-"));
    try {
      // The reported state: .jin/ exists and is empty (no config, no WAL).
      mkdirSync(join(root, ".jin"), { recursive: true });

      expect(locateProject(root)).toEqual({
        root: canonicalExistingPath(root),
        initialized: false,
      });

      const result = initProject(root);
      expect(result.created).toBe(true);
      expect(existsSync(join(root, ".jin", "config.yaml"))).toBe(true);
      expect(existsSync(join(root, ".jin", "wal.jsonl"))).toBe(true);
      expect(existsSync(join(root, ".jin", "cache"))).toBe(true);
      expect(readFileSync(join(root, ".jin", ".gitignore"), "utf8")).toContain("cache/");
      expect(readConfig(root).project.name).toBeTruthy();
      expect(locateProject(root)).toEqual({ root: canonicalExistingPath(root), initialized: true });

      // Reopening the healed project is a no-op, not a re-init.
      expect(initProject(root).created).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("reports a corrupt config explicitly and never overwrites it", () => {
    const root = mkdtempSync(join(tmpdir(), "jin-project-"));
    try {
      mkdirSync(join(root, ".jin"), { recursive: true });
      const corrupt = "project: [unclosed\n";
      writeFileSync(configPath(root), corrupt, "utf8");

      expect(() => readConfig(root)).toThrow(/not valid YAML/);
      expect(() => ensureConfig(root)).toThrow(/not valid YAML/);
      expect(readFileSync(configPath(root), "utf8")).toBe(corrupt);
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});

describe("locateProject boundaries (P2)", () => {
  it("does not cross a nested git repo into the parent Jin project", () => {
    const root = mkdtempSync(join(tmpdir(), "jin-project-"));
    try {
      initProject(root);
      const nested = join(root, "vendor", "inner");
      mkdirSync(join(nested, ".git"), { recursive: true });
      mkdirSync(join(nested, "src"), { recursive: true });
      expect(locateProject(join(nested, "src"))).toEqual({
        root: canonicalExistingPath(nested),
        initialized: false,
      });
      // Plain subdir of the Jin project still resolves to the project.
      mkdirSync(join(root, "src"), { recursive: true });
      expect(locateProject(join(root, "src"))).toEqual({
        root: canonicalExistingPath(root),
        initialized: true,
      });
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("canonicalizes symlink aliases to one project root", () => {
    const root = mkdtempSync(join(tmpdir(), "jin-project-"));
    const link = `${root}-link`;
    try {
      initProject(root);
      mkdirSync(join(root, "src"), { recursive: true });
      symlinkSync(root, link, "dir");
      expect(locateProject(join(link, "src"))).toEqual({
        root: canonicalExistingPath(root),
        initialized: true,
      });
    } finally {
      rmSync(link, { force: true });
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("resetCorruptConfig backs up the original and writes defaults", () => {
    const root = mkdtempSync(join(tmpdir(), "jin-project-"));
    try {
      mkdirSync(join(root, ".jin"), { recursive: true });
      const corrupt = "project: [unclosed\n";
      writeFileSync(configPath(root), corrupt, "utf8");
      const result = resetCorruptConfig(root);
      expect(readFileSync(join(root, ".jin", result.backup), "utf8")).toBe(corrupt);
      expect(readConfig(root).project.name).toBeTruthy();
      // A valid config must not be reset through this path.
      expect(() => resetCorruptConfig(root)).toThrow(/not corrupt/i);
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});

describe("project path preflight (dead-end audit batch 2)", () => {
  function expectShapeError(root: string, path: string, expected: RegExp): void {
    let message = "";
    try {
      preflightProjectPaths(root);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain(path);
    expect(message).toMatch(expected);
    // Remedy, not a bare errno.
    expect(message).toMatch(/move|rename|remove|fix|permission|移|重命名|删除|权限/i);
    expect(message).not.toMatch(/^E(EXIST|ISDIR|NOTDIR|ACCES)/);
  }

  it(".jin is a file", () => {
    const root = mkdtempSync(join(tmpdir(), "jin-preflight-"));
    try {
      writeFileSync(jinDir(root), "oops", "utf8");
      expectShapeError(root, jinDir(root), /directory|目录/);
      expect(() => initProject(root)).toThrow(jinDir(root));
      expect(readFileSync(jinDir(root), "utf8")).toBe("oops");
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("config.yaml and wal.jsonl are directories", () => {
    const root = mkdtempSync(join(tmpdir(), "jin-preflight-"));
    try {
      mkdirSync(configPath(root), { recursive: true });
      expectShapeError(root, configPath(root), /file|文件/);
      expect(() => ensureConfig(root)).toThrow(configPath(root));
      rmSync(configPath(root), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      mkdirSync(walPath(root), { recursive: true });
      expectShapeError(root, walPath(root), /file|文件/);
      expect(() => initProject(root)).toThrow(walPath(root));
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it(".jin/cache is a file", () => {
    const root = mkdtempSync(join(tmpdir(), "jin-preflight-"));
    try {
      mkdirSync(jinDir(root), { recursive: true });
      writeFileSync(cachePath(root), "oops", "utf8");
      expectShapeError(root, cachePath(root), /directory|目录/);
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("healthy and missing paths pass", () => {
    const root = mkdtempSync(join(tmpdir(), "jin-preflight-"));
    try {
      expect(() => preflightProjectPaths(root)).not.toThrow();
      initProject(root);
      expect(() => preflightProjectPaths(root)).not.toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});

describe("empty project root detection", () => {
  it("treats scaffold-only directories as empty, any real entry as not", () => {
    const root = mkdtempSync(join(tmpdir(), "jin-empty-"));
    try {
      expect(isEmptyProjectRoot(root)).toBe(true);
      initProject(root);
      expect(isEmptyProjectRoot(root)).toBe(true);
      mkdirSync(join(root, ".git"), { recursive: true });
      writeFileSync(join(root, ".DS_Store"), "");
      expect(isEmptyProjectRoot(root)).toBe(true);
      writeFileSync(join(root, "README.md"), "# hi\n");
      expect(isEmptyProjectRoot(root)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});
