import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { canonicalExistingPath } from "../canonical-path";
import { dirname, join, relative, resolve, sep } from "node:path";
import {
  describeAssertion,
  describeConstraintRule,
  type ConstraintRule,
  type DeterministicAssertion,
} from "../../../shared/constraints";
import type { ImplementationCheck } from "../../../shared/ledger/types";
import { globToRegExp } from "../agent/code-search";
import { runShell } from "../agent/shell";

/**
 * Deterministic evaluation of plan assertions and standing constraint
 * rules against a workspace (the isolated implementation copy, so the new
 * code is what gets judged). Every result is an ordinary
 * {@link ImplementationCheck}: a failure flows into the repair loop like a
 * failing test, and because these checks run before — and independently
 * of — the model acceptance review, the model cannot talk its way past
 * them.
 *
 * Scanning is bounded (file count, per-file size, total bytes) and skips
 * VCS/ledger/dependency/build directories. When a bound truncates the
 * scan, the check detail says so; a truncated "no match" for a forbidden
 * pattern is reported as a failure rather than a silent pass, because the
 * unscanned tail is exactly where a violation could hide.
 */

export const MAX_SCAN_FILES = 2_000;
export const MAX_SCAN_FILE_BYTES = 512 * 1024;
export const MAX_SCAN_TOTAL_BYTES = 16 * 1024 * 1024;
const MAX_HITS_REPORTED = 8;

const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  ".jin",
  ".hg",
  ".svn",
  "dist",
  "dist-electron",
  "release",
  "coverage",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".turbo",
  ".cache",
  ".venv",
  "venv",
  "__pycache__",
  "target",
  "vendor",
]);

export interface ScannedFile {
  /** Project-relative path with `/` separators. */
  path: string;
  content: string;
}

export interface WorkspaceScan {
  files: ScannedFile[];
  /** True when a bound stopped the scan before the whole tree was read. */
  truncated: boolean;
}

function isBinary(content: string): boolean {
  return content.includes("\0");
}

/** Bounded, symlink-free walk of the workspace's text files. */
export function scanWorkspaceFiles(
  root: string,
  limits: { maxFiles?: number; maxFileBytes?: number; maxTotalBytes?: number } = {},
): WorkspaceScan {
  const maxFiles = limits.maxFiles ?? MAX_SCAN_FILES;
  const maxFileBytes = limits.maxFileBytes ?? MAX_SCAN_FILE_BYTES;
  const maxTotalBytes = limits.maxTotalBytes ?? MAX_SCAN_TOTAL_BYTES;
  const files: ScannedFile[] = [];
  let totalBytes = 0;
  let truncated = false;

  const walk = (dir: string, prefix: string): void => {
    if (truncated) return;
    let entries: string[];
    try {
      entries = readdirSync(dir).sort();
    } catch {
      return;
    }
    for (const entry of entries) {
      if (truncated) return;
      const absolute = join(dir, entry);
      const rel = prefix ? `${prefix}/${entry}` : entry;
      let stat;
      try {
        stat = lstatSync(absolute);
      } catch {
        continue;
      }
      // Never follow symlinks: a link could point outside the workspace
      // (node_modules is symlinked into implementation workspaces).
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        if (!SKIP_DIRS.has(entry)) walk(absolute, rel);
        continue;
      }
      if (!stat.isFile()) continue;
      if (stat.size > maxFileBytes) continue;
      if (files.length >= maxFiles || totalBytes + stat.size > maxTotalBytes) {
        truncated = true;
        return;
      }
      let content: string;
      try {
        content = readFileSync(absolute, "utf8");
      } catch {
        continue;
      }
      if (isBinary(content)) continue;
      totalBytes += stat.size;
      files.push({ path: rel, content });
    }
  };
  walk(root, "");
  return { files, truncated };
}

/**
 * Resolve a project-relative path inside `root`, rejecting absolute paths,
 * `..` escapes, and symlink escapes. Read-only assertions may name paths
 * the write guard blocks (e.g. `.jin/config.yaml`); escape is the line.
 * Returns the normalized relative path and the absolute path.
 */
export function resolveInsideRoot(
  root: string,
  relativePath: string,
): { relative: string; absolute: string } {
  const slashed = relativePath.replace(/\\/g, "/").trim();
  if (!slashed || slashed.includes("\0") || slashed.startsWith("/") || /^[A-Za-z]:/.test(slashed)) {
    throw new Error(`Unsafe path: ${relativePath}`);
  }
  const parts = slashed.split("/").filter((part) => part !== "" && part !== ".");
  if (parts.length === 0 || parts.some((part) => part === "..")) {
    throw new Error(`Unsafe path: ${relativePath}`);
  }
  const relPath = parts.join("/");
  const absolute = resolve(root, relPath);
  const realRoot = canonicalExistingPath(root);
  // Check the deepest existing ancestor so a symlinked directory cannot
  // smuggle the target outside, even when the leaf does not exist yet.
  let ancestor = absolute;
  while (!existsSync(ancestor) && ancestor !== dirname(ancestor)) {
    ancestor = dirname(ancestor);
  }
  const realAncestor = existsSync(ancestor) ? canonicalExistingPath(ancestor) : ancestor;
  const rel = relative(realRoot, realAncestor);
  if (rel.startsWith("..") || (rel && rel.split(sep).includes(".."))) {
    throw new Error(`Path escapes the workspace: ${relativePath}`);
  }
  return { relative: relPath, absolute };
}

function pass(name: string, detail: string): ImplementationCheck {
  return { name, status: "pass", detail };
}
function fail(name: string, detail: string): ImplementationCheck {
  return { name, status: "fail", detail };
}

async function runCommandCheck(
  root: string,
  name: string,
  command: string,
  expectExitCode: number,
  signal?: AbortSignal,
  sandbox = false,
  timeoutMs = 120_000,
): Promise<ImplementationCheck> {
  try {
    const result = await runShell({
      root,
      command,
      timeoutMs,
      signal,
      ...(sandbox ? { sandbox: true } : {}),
    });
    if (result.sandbox && result.sandbox.writeViolations.length > 0) {
      return fail(
        name,
        `Sandbox write-scope violation: command wrote outside the workspace scope: ${result.sandbox.writeViolations.join(", ")} (network isolation: ${result.sandbox.networkIsolation}, filesystem isolation: ${result.sandbox.filesystemIsolation})`,
      );
    }
    const output = [result.stdout.trim(), result.stderr.trim()].filter(Boolean).join("\n");
    const tail = output ? `\n${output.slice(-2_000)}` : "";
    if (result.timedOut) {
      return fail(name, `Command timed out after ${timeoutMs / 1000}s: ${command}${tail}`);
    }
    return result.exitCode === expectExitCode
      ? pass(name, `exit ${result.exitCode} as expected: ${command}${tail}`)
      : fail(
          name,
          `Expected exit ${expectExitCode}, got ${result.exitCode ?? "killed"}: ${command}${tail}`,
        );
  } catch (error) {
    // Shell-guard rejection is a failed check, not a crashed pipeline: the
    // repair loop (or the user, for a standing rule) sees exactly why.
    return fail(name, error instanceof Error ? error.message : String(error));
  }
}

/** Exported names declared in one source file (ESM + common CJS forms). */
export function exportedSymbols(content: string): Set<string> {
  const symbols = new Set<string>();
  const declaration =
    /^\s*export\s+(?:declare\s+)?(?:default\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\*?|class|const|let|var|interface|type|enum|namespace)\s+([A-Za-z_$][\w$]*)/gm;
  for (const match of content.matchAll(declaration)) {
    if (match[1]) symbols.add(match[1]);
  }
  if (/^\s*export\s+default\b/m.test(content)) symbols.add("default");
  const exportList = /^\s*export\s+(?:type\s+)?\{([^}]*)\}/gm;
  for (const match of content.matchAll(exportList)) {
    for (const part of (match[1] ?? "").split(",")) {
      const cleaned = part.trim().replace(/^type\s+/, "");
      if (!cleaned) continue;
      const alias = cleaned.split(/\s+as\s+/);
      const exported = (alias[1] ?? alias[0] ?? "").trim();
      if (/^(?:default|[A-Za-z_$][\w$]*)$/.test(exported)) symbols.add(exported);
    }
  }
  const cjs = /(?:^|[^\w$.])(?:module\.)?exports\.([A-Za-z_$][\w$]*)\s*=/gm;
  for (const match of content.matchAll(cjs)) {
    if (match[1]) symbols.add(match[1]);
  }
  return symbols;
}

/** Import/require/dynamic-import specifiers appearing in one source file. */
export function importSpecifiers(content: string): string[] {
  const specifiers: string[] = [];
  const patterns = [
    // import ... from "x" / export ... from "x" / import "x"
    /\b(?:import|export)\s+(?:[^'";]*?\sfrom\s*)?["']([^"']+)["']/g,
    // require("x") / import("x")
    /\b(?:require|import)\s*\(\s*["']([^"']+)["']\s*\)/g,
  ];
  for (const pattern of patterns) {
    for (const match of content.matchAll(pattern)) {
      if (match[1]) specifiers.push(match[1]);
    }
  }
  return specifiers;
}

function inScope(path: string, scopePath?: string, glob?: string): boolean {
  if (scopePath) {
    const prefix = scopePath.replace(/\/+$/, "");
    if (path !== prefix && !path.startsWith(`${prefix}/`)) return false;
  }
  if (glob && !globToRegExp(glob).test(path)) return false;
  return true;
}

function grepHits(
  scan: WorkspaceScan,
  pattern: string,
  scopePath?: string,
  glob?: string,
): { hits: string[]; candidates: number } {
  const regex = new RegExp(pattern);
  const hits: string[] = [];
  let candidates = 0;
  for (const file of scan.files) {
    if (!inScope(file.path, scopePath, glob)) continue;
    candidates += 1;
    const lines = file.content.split("\n");
    for (let index = 0; index < lines.length; index += 1) {
      if (regex.test(lines[index] ?? "")) {
        hits.push(`${file.path}:${index + 1}: ${(lines[index] ?? "").trim().slice(0, 160)}`);
        if (hits.length >= MAX_HITS_REPORTED) break;
      }
    }
    if (hits.length >= MAX_HITS_REPORTED) break;
  }
  return { hits, candidates };
}

export interface EvaluateOptions {
  signal?: AbortSignal;
  /** Pre-scanned workspace, shared across assertions + rules in one round. */
  scan?: WorkspaceScan;
  /** Restricted execution for command assertions/rules (env whitelist etc.). */
  sandbox?: boolean;
  /** Per-command timeout (settings agent.commandTimeoutSeconds). */
  timeoutMs?: number;
  /** Called when a standing rule fails a check round (intercept counting). */
  onIntercept?: (rule: ConstraintRule) => void;
}

/** Evaluate plan assertions. One check per assertion, in order. */
export async function evaluateAssertions(
  root: string,
  assertions: readonly DeterministicAssertion[],
  options: EvaluateOptions = {},
): Promise<ImplementationCheck[]> {
  const checks: ImplementationCheck[] = [];
  let scan = options.scan;
  const getScan = (): WorkspaceScan => {
    scan ??= scanWorkspaceFiles(root);
    return scan;
  };
  for (const assertion of assertions) {
    if (options.signal?.aborted) throw abortError();
    const name = `assertion: ${describeAssertion(assertion)}`;
    try {
      switch (assertion.kind) {
        case "command":
          checks.push(
            await runCommandCheck(
              root,
              name,
              assertion.command,
              assertion.expectExitCode ?? 0,
              options.signal,
              options.sandbox === true,
              options.timeoutMs,
            ),
          );
          break;
        case "file-exists": {
          const { relative, absolute } = resolveInsideRoot(root, assertion.path);
          checks.push(
            existsSync(absolute) && statSync(absolute).isFile()
              ? pass(name, `${relative} exists`)
              : fail(name, `${relative} does not exist`),
          );
          break;
        }
        case "file-absent": {
          const { relative, absolute } = resolveInsideRoot(root, assertion.path);
          checks.push(
            existsSync(absolute)
              ? fail(name, `${relative} exists but must be absent`)
              : pass(name, `${relative} is absent`),
          );
          break;
        }
        case "export-exists": {
          const { relative, absolute } = resolveInsideRoot(root, assertion.path);
          if (!existsSync(absolute)) {
            checks.push(fail(name, `${relative} does not exist`));
            break;
          }
          const symbols = exportedSymbols(readFileSync(absolute, "utf8"));
          checks.push(
            symbols.has(assertion.symbol)
              ? pass(name, `${relative} exports ${assertion.symbol}`)
              : fail(
                  name,
                  `${relative} does not export ${assertion.symbol} (exports: ${[...symbols].sort().join(", ") || "none"})`,
                ),
          );
          break;
        }
        case "grep": {
          // A scoped path must exist; a typo'd scope must not pass vacuously.
          if (assertion.path) {
            const { absolute } = resolveInsideRoot(root, assertion.path);
            if (!existsSync(absolute)) {
              checks.push(fail(name, `grep scope does not exist: ${assertion.path}`));
              break;
            }
          }
          const workspace = getScan();
          const { hits, candidates } = grepHits(
            workspace,
            assertion.pattern,
            assertion.path,
            assertion.glob,
          );
          const shouldMatch = assertion.shouldMatch !== false;
          if (candidates === 0) {
            checks.push(
              fail(name, "No files matched the grep scope; the assertion cannot be evaluated"),
            );
          } else if (shouldMatch) {
            checks.push(
              hits.length > 0
                ? pass(name, hits.join("\n"))
                : fail(
                    name,
                    `No match for /${assertion.pattern}/ in ${candidates} file(s)${workspace.truncated ? " (scan truncated at the file/byte bound)" : ""}`,
                  ),
            );
          } else if (hits.length > 0) {
            checks.push(fail(name, `Forbidden match(es):\n${hits.join("\n")}`));
          } else if (workspace.truncated) {
            checks.push(
              fail(name, "Scan was truncated at the file/byte bound; absence cannot be proven"),
            );
          } else {
            checks.push(pass(name, `No match in ${candidates} file(s)`));
          }
          break;
        }
      }
    } catch (error) {
      if (options.signal?.aborted) throw error;
      checks.push(fail(name, error instanceof Error ? error.message : String(error)));
    }
  }
  return checks;
}

/**
 * Dry-run one draft rule against current code for the settings library
 * preview. Scan-based rules report hit counts; command rules are never
 * executed here (preview must not run arbitrary commands).
 */
export function previewConstraintRule(
  root: string,
  rule: ConstraintRule,
): { hits: number | null; detail: string; truncated: boolean } {
  if (rule.kind === "command") {
    return {
      hits: null,
      detail: "Command rules are not executed in preview; they run during acceptance.",
      truncated: false,
    };
  }
  const scan = scanWorkspaceFiles(root);
  if (rule.kind === "forbidden-pattern") {
    const scopes = rule.paths?.length ? rule.paths : [undefined];
    let hits = 0;
    let candidates = 0;
    const lines: string[] = [];
    for (const scope of scopes) {
      const isGlob = scope !== undefined && /[*?{]/.test(scope);
      const scoped = grepHits(
        scan,
        rule.pattern,
        isGlob ? undefined : scope,
        isGlob ? scope : undefined,
      );
      candidates += scoped.candidates;
      hits += scoped.hits.length;
      lines.push(...scoped.hits);
    }
    return {
      hits,
      detail:
        hits > 0
          ? lines.slice(0, MAX_HITS_REPORTED).join("\n")
          : `No match in ${candidates} file(s)${scan.truncated ? " (scan truncated)" : ""}`,
      truncated: scan.truncated,
    };
  }
  const to = new RegExp(rule.to);
  const fromPrefix = rule.from.replace(/\/+$/, "");
  const lines: string[] = [];
  let candidates = 0;
  for (const file of scan.files) {
    if (file.path !== fromPrefix && !file.path.startsWith(`${fromPrefix}/`)) continue;
    candidates += 1;
    for (const specifier of importSpecifiers(file.content)) {
      if (to.test(specifier)) lines.push(`${file.path} imports "${specifier}"`);
    }
  }
  return {
    hits: lines.length,
    detail:
      lines.length > 0
        ? lines.slice(0, MAX_HITS_REPORTED).join("\n")
        : `No forbidden import in ${candidates} file(s) under ${rule.from}${scan.truncated ? " (scan truncated)" : ""}`,
    truncated: scan.truncated,
  };
}

/** Evaluate enabled standing rules. Disabled rules and proposals never run. */
export async function evaluateConstraints(
  root: string,
  rules: readonly ConstraintRule[],
  options: EvaluateOptions = {},
): Promise<ImplementationCheck[]> {
  const checks: ImplementationCheck[] = [];
  let scan = options.scan;
  const getScan = (): WorkspaceScan => {
    scan ??= scanWorkspaceFiles(root);
    return scan;
  };
  for (const rule of rules) {
    if (!rule.enabled) continue;
    if (options.signal?.aborted) throw abortError();
    const name = `constraint: ${rule.name}`;
    try {
      switch (rule.kind) {
        case "command":
          checks.push(
            await runCommandCheck(
              root,
              name,
              rule.command,
              rule.expectExitCode ?? 0,
              options.signal,
              options.sandbox === true,
              options.timeoutMs,
            ),
          );
          break;
        case "forbidden-pattern": {
          const workspace = getScan();
          const scopes = rule.paths?.length ? rule.paths : [undefined];
          const hits: string[] = [];
          let candidates = 0;
          for (const scope of scopes) {
            // A scope containing glob magic is a glob; otherwise a prefix.
            const isGlob = scope !== undefined && /[*?{]/.test(scope);
            const scoped = grepHits(
              workspace,
              rule.pattern,
              isGlob ? undefined : scope,
              isGlob ? scope : undefined,
            );
            candidates += scoped.candidates;
            hits.push(...scoped.hits);
            if (hits.length >= MAX_HITS_REPORTED) break;
          }
          if (hits.length > 0) {
            checks.push(
              fail(
                name,
                `${describeConstraintRule(rule)}\n${hits.slice(0, MAX_HITS_REPORTED).join("\n")}`,
              ),
            );
          } else if (workspace.truncated) {
            checks.push(
              fail(name, "Scan was truncated at the file/byte bound; absence cannot be proven"),
            );
          } else {
            checks.push(pass(name, `No match in ${candidates} file(s)`));
          }
          break;
        }
        case "forbidden-import": {
          const workspace = getScan();
          const to = new RegExp(rule.to);
          const fromPrefix = rule.from.replace(/\/+$/, "");
          const hits: string[] = [];
          let candidates = 0;
          for (const file of workspace.files) {
            if (file.path !== fromPrefix && !file.path.startsWith(`${fromPrefix}/`)) continue;
            candidates += 1;
            for (const specifier of importSpecifiers(file.content)) {
              if (to.test(specifier)) {
                hits.push(`${file.path} imports "${specifier}"`);
                if (hits.length >= MAX_HITS_REPORTED) break;
              }
            }
            if (hits.length >= MAX_HITS_REPORTED) break;
          }
          if (hits.length > 0) {
            checks.push(fail(name, `${describeConstraintRule(rule)}\n${hits.join("\n")}`));
          } else if (workspace.truncated) {
            checks.push(
              fail(name, "Scan was truncated at the file/byte bound; absence cannot be proven"),
            );
          } else {
            checks.push(
              pass(name, `No forbidden import in ${candidates} file(s) under ${rule.from}`),
            );
          }
          break;
        }
      }
    } catch (error) {
      if (options.signal?.aborted) throw error;
      checks.push(fail(name, error instanceof Error ? error.message : String(error)));
    }
    const last = checks[checks.length - 1];
    if (last && last.name === name && last.status === "fail") {
      try {
        options.onIntercept?.(rule);
      } catch {
        // Counting must never break acceptance.
      }
    }
  }
  return checks;
}

function abortError(): Error {
  const error = new Error("Deterministic checks cancelled");
  error.name = "AbortError";
  return error;
}
