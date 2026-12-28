import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ensureWalFile } from "../wal/io";
import { backupCorruptFile } from "../corrupt-backup";
import { preflightProjectPaths } from "./preflight";
import {
  cachePath,
  configPath,
  defaultConfig,
  jinDir,
  readConfig,
  readConfigWithWarnings,
  walPath,
  writeConfig,
  type InitProjectOptions,
  type JinConfig,
} from "./config";

export interface InitProjectResult {
  root: string;
  jinDir: string;
  walPath: string;
  config: JinConfig;
  created: boolean;
}

const JIN_GITIGNORE = "cache/\n*.tmp\n";

/** Entries that do not make a directory a project with anything to scan. */
const NON_SOURCE_ENTRIES = new Set([".jin", ".git", ".DS_Store", "Thumbs.db", "desktop.ini"]);

/**
 * True when the directory holds nothing but Jin/VCS scaffolding and OS
 * junk — the just-created empty project. Such a project must not be
 * auto-scanned (there is nothing to describe; a model scan would only burn
 * tokens) and must not dead-end behind the first-scan gate: the user
 * writes the first requirement and the architecture grows from the plan.
 * A directory with any real entry (even one README) is not empty and goes
 * through the normal scan.
 */
export function isEmptyProjectRoot(root: string): boolean {
  let entries: string[];
  try {
    entries = readdirSync(root);
  } catch {
    return false;
  }
  return entries.every((entry) => NON_SOURCE_ENTRIES.has(entry));
}

/**
 * Initialize `.jin/` idempotently. `force` refreshes config but never truncates
 * the WAL or deletes the cache: history is the one thing init must not destroy.
 */
export function initProject(root: string, options: InitProjectOptions = {}): InitProjectResult {
  preflightProjectPaths(root);
  const dir = jinDir(root);
  // `created` means this call created/completed the scaffold: an existing but
  // empty or partial `.jin/` (no config/WAL/cache/.gitignore) still counts,
  // so callers do not report a just-healed project as "already initialized".
  const created = !(
    existsSync(configPath(root)) &&
    existsSync(walPath(root)) &&
    existsSync(cachePath(root)) &&
    existsSync(join(dir, ".gitignore"))
  );
  mkdirSync(dir, { recursive: true });
  mkdirSync(cachePath(root), { recursive: true });

  const gitignore = join(dir, ".gitignore");
  if (options.force || !existsSync(gitignore)) {
    writeFileSync(gitignore, JIN_GITIGNORE, "utf8");
  }

  ensureWalFile(walPath(root));

  const shouldWriteConfig = options.force || !existsSync(configPath(root));
  if (options.force && existsSync(configPath(root))) {
    // Force refresh overwrites config.yaml: if the existing file is corrupt
    // or has unusable values, preserve the original first so the refresh
    // cannot silently destroy the only copy.
    let needsBackup = false;
    try {
      needsBackup = readConfigWithWarnings(root).warnings.length > 0;
    } catch {
      needsBackup = true;
    }
    if (needsBackup) {
      backupCorruptFile(configPath(root), readFileSync(configPath(root), "utf8"));
    }
  }
  const config = shouldWriteConfig ? defaultConfig(root, options) : readConfig(root);
  if (shouldWriteConfig) writeConfig(root, config);

  return {
    root,
    jinDir: dir,
    walPath: walPath(root),
    config,
    created,
  };
}
