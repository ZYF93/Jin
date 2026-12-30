import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { backupCorruptFile } from "../corrupt-backup";
import { basename, dirname, join, resolve } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { preflightProjectPaths } from "./preflight";

export type GlassStrength = "off" | "subtle" | "medium" | "strong";
export type ThemeMode = "dark" | "light" | "system";

export interface JinConfig {
  version: 1;
  project: {
    name: string;
    languages: string[];
  };
  scan: {
    roots: string[];
    ignore: string[];
  };
  approval: {
    mode: "single";
    required: number;
  };
  ui: {
    theme: ThemeMode;
    glass: GlassStrength;
  };
}

export interface InitProjectOptions {
  name?: string;
  languages?: string[];
  force?: boolean;
}

export interface ProjectLocation {
  root: string;
  initialized: boolean;
}

export function jinDir(root: string): string {
  return join(root, ".jin");
}

export function configPath(root: string): string {
  return join(jinDir(root), "config.yaml");
}

export function walPath(root: string): string {
  return join(jinDir(root), "wal.jsonl");
}

export function cachePath(root: string): string {
  return join(jinDir(root), "cache");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * String-array field with an explicit fallback warning: present-but-unusable
 * values (wrong type, non-string/blank entries, empty where empty would
 * silently change behavior) must say what was substituted instead of
 * quietly scanning the wrong directories.
 */
function warnedStringArray(
  value: unknown,
  fallback: string[],
  field: string,
  warnings: string[],
  emptyIsFallback: boolean,
): string[] {
  if (value === undefined) return fallback;
  const usable =
    Array.isArray(value) &&
    value.every((item) => typeof item === "string" && item.trim().length > 0) &&
    (!emptyIsFallback || value.length > 0);
  if (usable) return value as string[];
  warnings.push(
    `${field} ${Array.isArray(value) && value.length === 0 ? "is empty" : "is not a list of non-empty strings"}; ` +
      `using default [${fallback.join(", ")}] instead`,
  );
  return fallback;
}

function defaultScanRoots(root: string): string[] {
  const candidates = ["src", "electron", "shared"];
  const found = candidates.filter((candidate) => existsSync(join(root, candidate)));
  return found.length > 0 ? found : ["."];
}

export function defaultConfig(
  root: string,
  options: Pick<InitProjectOptions, "name" | "languages"> = {},
): JinConfig {
  return {
    version: 1,
    project: {
      name: options.name?.trim() || basename(root),
      languages: options.languages?.length
        ? [...new Set(options.languages)]
        : ["typescript", "react"],
    },
    scan: {
      roots: defaultScanRoots(root),
      ignore: ["node_modules", "dist", "dist-electron", ".git", ".jin/cache", "coverage"],
    },
    approval: {
      mode: "single",
      required: 1,
    },
    ui: {
      theme: "dark",
      glass: "subtle",
    },
  };
}

export interface ConfigLoad {
  config: JinConfig;
  /**
   * Every present-but-unusable value that was replaced with a default, in
   * `field …; using default … instead` form. Empty when the file was fully
   * usable (missing keys are normal partial config, not warnings).
   */
  warnings: string[];
}

function normalizeConfigWithWarnings(value: unknown, root: string): ConfigLoad {
  const fallback = defaultConfig(root);
  const warnings: string[] = [];
  if (value === null || value === undefined) {
    warnings.push(
      `config.yaml is empty; using all defaults (project "${fallback.project.name}", ` +
        `scan.roots [${fallback.scan.roots.join(", ")}])`,
    );
    return { config: fallback, warnings };
  }
  if (!isRecord(value)) {
    warnings.push(
      `config.yaml top level is ${Array.isArray(value) ? "a list" : typeof value}, not a mapping; ` +
        `using all defaults (scan.roots [${fallback.scan.roots.join(", ")}])`,
    );
    return { config: fallback, warnings };
  }
  const section = (name: string): Record<string, unknown> => {
    const raw = value[name];
    if (raw === undefined) return {};
    if (!isRecord(raw)) {
      warnings.push(`${name} is not a mapping; using defaults for that section`);
      return {};
    }
    return raw;
  };
  const project = section("project");
  const scan = section("scan");
  const approval = section("approval");
  const ui = section("ui");
  const theme = ui.theme;
  const glass = ui.glass;
  const required = approval.required;

  let name = fallback.project.name;
  if (project.name !== undefined) {
    if (typeof project.name === "string" && project.name.trim()) name = project.name.trim();
    else warnings.push(`project.name is not a non-empty string; using "${name}" instead`);
  }
  let requiredValue = 1;
  if (required !== undefined) {
    if (typeof required === "number" && Number.isInteger(required) && required > 0) {
      requiredValue = required;
    } else {
      warnings.push(`approval.required is not a positive integer; using ${requiredValue} instead`);
    }
  }
  let themeValue = fallback.ui.theme;
  if (theme !== undefined) {
    if (theme === "dark" || theme === "light" || theme === "system") themeValue = theme;
    else
      warnings.push(
        `ui.theme ${JSON.stringify(theme)} is not dark/light/system; using "${themeValue}" instead`,
      );
  }
  let glassValue = fallback.ui.glass;
  if (glass !== undefined) {
    if (glass === "off" || glass === "subtle" || glass === "medium" || glass === "strong") {
      glassValue = glass;
    } else {
      warnings.push(
        `ui.glass ${JSON.stringify(glass)} is not off/subtle/medium/strong; using "${glassValue}" instead`,
      );
    }
  }

  return {
    config: {
      version: 1,
      project: {
        name,
        languages: warnedStringArray(
          project.languages,
          fallback.project.languages,
          "project.languages",
          warnings,
          true,
        ),
      },
      scan: {
        roots: warnedStringArray(scan.roots, fallback.scan.roots, "scan.roots", warnings, true),
        ignore: warnedStringArray(
          scan.ignore,
          fallback.scan.ignore,
          "scan.ignore",
          warnings,
          false,
        ),
      },
      approval: { mode: "single", required: requiredValue },
      ui: { theme: themeValue, glass: glassValue },
    },
    warnings,
  };
}

/** Corrupt config.yaml: main catches this to offer open-file / backup+reset. */
export class ConfigCorruptError extends Error {
  readonly configFile: string;
  constructor(path: string, detail: string) {
    super(
      `Jin config at ${path} is not valid YAML (${detail}). Fix the file, or back it up and reset to defaults. Jin will not overwrite it silently.`,
    );
    this.name = "ConfigCorruptError";
    this.configFile = path;
  }
}

/**
 * Explicit user-chosen reset of a corrupt config (P2: the error named the
 * remedy but the app offered no button). Original bytes are preserved in a
 * `.corrupt-<ts>.bak` sibling first; a valid config is refused so this path
 * can never wipe good settings.
 */
export function resetCorruptConfig(root: string): { backup: string; config: JinConfig } {
  const path = configPath(root);
  const text = readFileSync(path, "utf8");
  try {
    parseYaml(text);
  } catch {
    const backup = backupCorruptFile(path, text);
    const config = defaultConfig(root);
    writeConfig(root, config);
    return { backup, config };
  }
  throw new Error(`Jin config at ${path} is not corrupt; refusing to reset it.`);
}

export function readConfigWithWarnings(root: string): ConfigLoad {
  const path = configPath(root);
  if (!existsSync(path)) {
    throw new Error(
      `No Jin config at ${path}. Reopen the project in Jin to recreate it with defaults, or restore the file.`,
    );
  }
  const text = readFileSync(path, "utf8");
  let parsed: unknown;
  try {
    parsed = parseYaml(text);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new ConfigCorruptError(path, detail);
  }
  return normalizeConfigWithWarnings(parsed, root);
}

export function readConfig(root: string): JinConfig {
  return readConfigWithWarnings(root).config;
}

/**
 * Self-healing config load for project open: a `.jin/` directory left behind
 * by a partial init, a deleted config, or a moved project must not dead-end
 * the app. Missing config regenerates defaults; an existing but corrupt
 * config still fails loudly via readConfig and is never overwritten.
 */
export function ensureConfigWithWarnings(root: string): ConfigLoad {
  preflightProjectPaths(root);
  if (!existsSync(configPath(root))) {
    const config = defaultConfig(root);
    writeConfig(root, config);
    return { config, warnings: [] };
  }
  return readConfigWithWarnings(root);
}

export function ensureConfig(root: string): JinConfig {
  return ensureConfigWithWarnings(root).config;
}

export function writeConfig(root: string, config: JinConfig): void {
  const text = `# Jin project configuration. Committed to Git.\n${stringifyYaml(config, {
    lineWidth: 0,
  })}`;
  mkdirSync(jinDir(root), { recursive: true });
  writeFileSync(configPath(root), text, "utf8");
}

/**
 * Walk up from `start` looking for `.jin` (project root) or `.git` (repo root).
 * A `.jin/` without `config.yaml` (partial init, deleted config) is still the
 * project root but not initialized: opening it re-runs init to self-heal
 * instead of failing in the session constructor.
 *
 * Boundaries (P2 audit): the walk must not cross a nested git repository
 * into a parent Jin project — opening `parent/vendor/inner/src` where inner
 * is its own repo used to silently open the parent (scan/WAL/cache all the
 * parent's). The first `.git` met is the boundary: only a `.jin` at that
 * same level counts. Symlink aliases are canonicalized so one project is
 * not two "different" projects.
 */
export function locateProject(start: string): ProjectLocation | null {
  // Canonicalize the deepest EXISTING ancestor and re-append the
  // missing suffix: a non-existent start under a symlinked root
  // (/var/folders/…/src on macOS, real root /private/var/…) otherwise
  // walks up lexical parents and reports a root that does not match
  // the real project root (run 52693528820).
  let current = resolve(start);
  const suffix: string[] = [];
  for (;;) {
    try {
      current = join(realpathSync(current), ...suffix);
      break;
    } catch {
      const parent = dirname(current);
      if (parent === current) break;
      suffix.unshift(basename(current));
      current = parent;
    }
  }
  for (;;) {
    if (existsSync(jinDir(current))) {
      return { root: current, initialized: existsSync(configPath(current)) };
    }
    if (existsSync(join(current, ".git"))) {
      return { root: current, initialized: false };
    }
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}
