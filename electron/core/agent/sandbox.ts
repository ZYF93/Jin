import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, readlinkSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

/**
 * First-step execution sandbox for agent shell commands and project checks.
 *
 * Honest scope — this is NOT a full OS sandbox:
 * - Environment: whitelist only. Secret-looking variables (`*_KEY`,
 *   `*_TOKEN`, `*_SECRET`, …) are stripped even if whitelisted by name, and
 *   HOME/TMPDIR are redirected into `<root>/.jin/cache/sandbox-*` so tools
 *   that write caches/credentials under HOME land inside the workspace.
 * - Network: best effort per platform, and the level actually achieved is
 *   reported (`networkIsolation`), never assumed. Linux uses
 *   `unshare -rn` (user + network namespace) when a probe succeeds; macOS
 *   uses `sandbox-exec` with a deny-network profile when present; Windows
 *   has no equivalent here and reports "none". A failed probe falls back to
 *   no isolation with the level recorded as "none" in the audit.
 * - Filesystem writes: detected, not prevented. The workspace tree is
 *   snapshotted (path → mtime/size, bounded) before and after the command;
 *   writes outside the caller-provided allowed paths — or symlink escapes
 *   pointing outside the root — are reported as violations. Nothing is
 *   rolled back: staged-edit semantics cover the write tools, and shell is
 *   the bypass this detection exists to make visible.
 */

export type NetworkIsolation = "unshare" | "sandbox-exec" | "none";

export interface SandboxOptions {
  /** Approved write paths (project-relative). Omit = only escape detection. */
  allowedPaths?: readonly string[];
}

/** Env names that must never reach a sandboxed child, whatever the whitelist. */
const SECRET_ENV_PATTERN =
  /(?:^|_)(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS?|AUTH|PRIVATE|SESSION|COOKIE|BEARER)(?:_|$)/i;

export function isSecretEnvName(name: string): boolean {
  return (
    SECRET_ENV_PATTERN.test(name) || /^(?:AWS_|GCP_|GOOGLE_APPLICATION_CREDENTIALS)/i.test(name)
  );
}

/**
 * Variables a build/test toolchain legitimately needs. Everything else —
 * provider keys, cloud credentials, proxy settings with embedded auth —
 * stays out. PATH is kept (tools must be findable); it carries no secret by
 * itself, though a hostile PATH entry is a residual risk this step does not
 * solve.
 */
const ENV_WHITELIST = new Set([
  "PATH",
  "PATHEXT",
  "SYSTEMROOT",
  "WINDIR",
  "COMSPEC",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "LC_MESSAGES",
  "TERM",
  "TZ",
  "SHELL",
  "USER",
  "LOGNAME",
  "NUMBER_OF_PROCESSORS",
  "PROCESSOR_ARCHITECTURE",
  // Toolchain homes that are locations, not credentials. JAVA_HOME etc. let
  // builds find their JDK; they do not carry secrets.
  "JAVA_HOME",
  "ANDROID_HOME",
  "ANDROID_SDK_ROOT",
  "GOROOT",
  "CARGO_HOME",
  "RUSTUP_HOME",
  "PNPM_HOME",
  "NVM_DIR",
  "VOLTA_HOME",
  "COREPACK_HOME",
]);

/**
 * Ensure one sandbox redirect directory is a real directory inside the
 * workspace. A symlinked `.jin`, `.jin/cache`, or `sandbox-*` directory
 * pointing outside the root would silently redirect HOME/TMPDIR (and every
 * cache/credential write under them) out of the workspace, defeating the
 * redirect — refuse loudly instead. Symlinks that stay inside the root are
 * fine. Throws on escape; the command does not run.
 */
function ensureSandboxDir(root: string, dir: string): void {
  const rootReal = existsSync(root) ? realpathSync(root) : resolve(root);
  const segments = relative(resolve(root), dir).split(sep).filter(Boolean);
  let current = resolve(root);
  for (const segment of segments) {
    current = join(current, segment);
    let stat;
    try {
      stat = lstatSync(current);
    } catch {
      mkdirSync(current, { recursive: true });
      continue;
    }
    if (stat.isSymbolicLink()) {
      let target: string;
      try {
        target = realpathSync(current);
      } catch {
        throw new Error(
          `Sandbox directory ${current} is a broken symlink; refusing to redirect ` +
            `HOME/TMPDIR through it. Remove the symlink and retry.`,
        );
      }
      if (target !== rootReal && !target.startsWith(`${rootReal}${sep}`)) {
        throw new Error(
          `Sandbox directory ${current} is a symlink escaping the workspace ` +
            `(points to ${target}); refusing to redirect HOME/TMPDIR outside the project. ` +
            `Remove the symlink and retry.`,
        );
      }
    } else if (!stat.isDirectory()) {
      throw new Error(
        `Sandbox directory ${current} exists but is not a directory; ` + `move it aside and retry.`,
      );
    }
  }
}

/**
 * Build the sandboxed environment for a child running in `root`. Creates the
 * redirected HOME/TMPDIR under `.jin/cache/`. Creation failure is loud, and
 * a symlinked redirect directory escaping the workspace throws (see
 * ensureSandboxDir) rather than silently using an outside HOME.
 */
export function buildSandboxEnv(
  root: string,
  base: NodeJS.ProcessEnv = process.env,
  extra: Record<string, string> = {},
): NodeJS.ProcessEnv {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(base)) {
    if (value === undefined) continue;
    if (!ENV_WHITELIST.has(name.toUpperCase())) continue;
    if (isSecretEnvName(name)) continue;
    env[name] = value;
  }
  const cache = join(root, ".jin", "cache");
  const home = join(cache, "sandbox-home");
  const tmp = join(cache, "sandbox-tmp");
  ensureSandboxDir(root, home);
  ensureSandboxDir(root, tmp);
  ensureSandboxDir(root, join(cache, "sandbox-npm-cache"));
  env.HOME = home;
  env.USERPROFILE = home;
  env.TMPDIR = tmp;
  env.TMP = tmp;
  env.TEMP = tmp;
  // Package-manager caches follow HOME, but pin npm's explicitly so an
  // inherited npm_config_cache cannot smuggle a path back in via `extra`.
  env.npm_config_cache = join(cache, "sandbox-npm-cache");
  for (const [name, value] of Object.entries(extra)) {
    if (isSecretEnvName(name)) continue;
    env[name] = value;
  }
  return env as NodeJS.ProcessEnv;
}

export interface NetworkProbeDeps {
  platform?: NodeJS.Platform;
  /** Run a probe command; true when it exits 0. Injectable for tests. */
  runProbe?: (command: string, args: string[]) => boolean;
}

function defaultProbe(command: string, args: string[]): boolean {
  try {
    const result = spawnSync(command, args, { timeout: 3_000, stdio: "ignore" });
    return result.status === 0;
  } catch {
    return false;
  }
}

const MACOS_DENY_NETWORK_PROFILE = "(version 1)(allow default)(deny network*)";

let cachedIsolation: NetworkIsolation | null = null;

/**
 * Detect the strongest network isolation this machine actually offers.
 * Probed once per process (the answer cannot change mid-session in any way
 * that matters) unless deps are injected, which bypasses the cache so tests
 * can exercise every platform branch.
 */
export function detectNetworkIsolation(deps: NetworkProbeDeps = {}): NetworkIsolation {
  const injected = deps.platform !== undefined || deps.runProbe !== undefined;
  if (!injected && cachedIsolation !== null) return cachedIsolation;
  const platform = deps.platform ?? process.platform;
  const probe = deps.runProbe ?? defaultProbe;
  let isolation: NetworkIsolation = "none";
  if (platform === "linux") {
    // -r maps the caller to root inside a user namespace so -n (network
    // namespace) works unprivileged where user namespaces are enabled.
    if (probe("unshare", ["-rn", "true"])) isolation = "unshare";
  } else if (platform === "darwin") {
    if (probe("sandbox-exec", ["-p", MACOS_DENY_NETWORK_PROFILE, "/usr/bin/true"])) {
      isolation = "sandbox-exec";
    }
  }
  // win32 and anything else: no mechanism wired up — report "none" honestly.
  if (!injected) cachedIsolation = isolation;
  return isolation;
}

/** Wrap an executable+args with the isolation mechanism, if any. */
export function wrapWithNetworkIsolation(
  executable: string,
  args: readonly string[],
  isolation: NetworkIsolation,
): { executable: string; args: string[] } {
  if (isolation === "unshare") {
    return { executable: "unshare", args: ["-rn", executable, ...args] };
  }
  if (isolation === "sandbox-exec") {
    return {
      executable: "sandbox-exec",
      args: ["-p", MACOS_DENY_NETWORK_PROFILE, executable, ...args],
    };
  }
  return { executable, args: [...args] };
}

/**
 * Directories whose churn is build/test output, not a write-scope escape.
 * `.jin` holds the audit log and the redirected HOME/TMPDIR, so it must be
 * ignored or every sandboxed run would flag itself. `node_modules` is a
 * symlink into the real project in implementation workspaces; writes through
 * it are a known residual gap (see module docstring) — following it here
 * would snapshot the user's real dependency tree on every command.
 */
const WRITE_SCAN_SKIP_DIRS = new Set([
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
  ".vite",
  ".venv",
  "venv",
  "__pycache__",
  "target",
  "vendor",
  "build",
  "out",
]);

export const MAX_WRITE_SCAN_FILES = 10_000;

export interface WorkspaceWriteSnapshot {
  /** Project-relative path → "mtimeMs:size" (or "link:<target>"). */
  entries: Map<string, string>;
  /** True when the file bound stopped the walk; detection is partial. */
  truncated: boolean;
}

/** Bounded snapshot of workspace files for before/after write detection. */
export function snapshotWorkspaceWrites(
  root: string,
  maxFiles = MAX_WRITE_SCAN_FILES,
): WorkspaceWriteSnapshot {
  const entries = new Map<string, string>();
  let truncated = false;
  const walk = (dir: string, prefix: string): void => {
    if (truncated) return;
    let names: string[];
    try {
      names = readdirSync(dir).sort();
    } catch {
      return;
    }
    for (const name of names) {
      if (truncated) return;
      const absolute = join(dir, name);
      const rel = prefix ? `${prefix}/${name}` : name;
      let stat;
      try {
        stat = lstatSync(absolute);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink()) {
        if (entries.size >= maxFiles) {
          truncated = true;
          return;
        }
        let target = "";
        try {
          target = readlinkSync(absolute);
        } catch {
          // unreadable link: still record its presence
        }
        entries.set(rel, `link:${target}`);
        continue;
      }
      if (stat.isDirectory()) {
        if (!WRITE_SCAN_SKIP_DIRS.has(name)) walk(absolute, rel);
        continue;
      }
      if (!stat.isFile()) continue;
      if (entries.size >= maxFiles) {
        truncated = true;
        return;
      }
      entries.set(rel, `${Math.round(stat.mtimeMs)}:${stat.size}`);
    }
  };
  walk(root, "");
  return { entries, truncated };
}

export interface WriteViolationReport {
  /** Paths created/modified/deleted by the command (bounded list). */
  changedPaths: string[];
  /** Changed paths outside the allowed set, plus symlink escapes. */
  violations: string[];
  /** True when either snapshot hit the file bound (detection partial). */
  truncated: boolean;
}

const MAX_REPORTED_PATHS = 50;

function symlinkEscapes(root: string, relPath: string, signature: string): boolean {
  if (!signature.startsWith("link:")) return false;
  const target = signature.slice("link:".length);
  if (!target) return false;
  const resolved = isAbsolute(target)
    ? resolve(target)
    : resolve(root, ...relPath.split("/").slice(0, -1), target);
  const rel = relative(resolve(root), resolved);
  return rel.startsWith("..") || (rel !== "" && rel.split(sep).includes(".."));
}

/**
 * Diff two snapshots into changed paths and violations. A path is a
 * violation when the caller supplied an allowed set and the path is not in
 * it, or when it is a symlink pointing outside the root (always, allowed
 * set or not). Deletions count: removing a file outside the scope is as
 * much a bypass as writing one.
 */
export function diffWorkspaceWrites(
  root: string,
  before: WorkspaceWriteSnapshot,
  after: WorkspaceWriteSnapshot,
  allowedPaths?: readonly string[],
): WriteViolationReport {
  const allowed = allowedPaths ? new Set(allowedPaths) : null;
  const changed: string[] = [];
  const violations: string[] = [];
  const consider = (path: string, signature: string | undefined): void => {
    changed.push(path);
    const outsideScope = allowed !== null && !allowed.has(path);
    const escape = signature !== undefined && symlinkEscapes(root, path, signature);
    if (outsideScope || escape) violations.push(path);
  };
  for (const [path, signature] of after.entries) {
    if (before.entries.get(path) !== signature) consider(path, signature);
  }
  for (const path of before.entries.keys()) {
    if (!after.entries.has(path)) consider(path, undefined);
  }
  changed.sort();
  violations.sort();
  return {
    changedPaths: changed.slice(0, MAX_REPORTED_PATHS),
    violations: violations.slice(0, MAX_REPORTED_PATHS),
    truncated: before.truncated || after.truncated,
  };
}
