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
 * - Filesystem writes: prevented outside the workspace where the platform
 *   allows, detected inside it. On Linux the preferred mechanism is
 *   `unshare -rmn` + mount namespace: the workspace root is bind-mounted
 *   read-write, every other mount is remounted read-only, the redirected
 *   sandbox tmp dir is bound over `/tmp` (unless the root itself lives
 *   under `/tmp`, where covering it would hide the root), and a symlinked
 *   `node_modules` target stays writable so dependency tooling keeps
 *   working in implementation workspaces. `bwrap` (bubblewrap) with a
 *   read-only bind of `/` is the fallback when the unshare mount probe
 *   fails. macOS extends the `sandbox-exec` profile with
 *   `(deny file-write*)` plus an allow for the workspace subtree. The
 *   achieved level is reported as `filesystemIsolation`, never assumed.
 * - Windows: no mechanism is wired up, and that is stated, not papered
 *   over. Job Objects bound resources and process lifetime but grant no
 *   filesystem or network whitelist, and a restricted token needs native
 *   Win32 calls Node's spawn cannot make without a native helper — so
 *   Windows reports network/filesystem isolation "none" and relies on the
 *   env whitelist, HOME/TMPDIR redirect, and write detection below.
 * - Inside-workspace writes are still detected, not prevented: the tree is
 *   snapshotted (path → mtime/size, bounded) before and after the command;
 *   writes outside the caller-provided allowed paths — or symlink escapes
 *   pointing outside the root — are reported as violations. Nothing is
 *   rolled back. Reads are not restricted on any platform (a build needs
 *   the toolchain), mountpoints whose paths contain spaces may stay
 *   writable when the remount loop cannot parse them, and the writable
 *   `node_modules` exception is a deliberate hole. This is a stronger
 *   first step, still NOT a full OS sandbox.
 */

export type NetworkIsolation = "unshare" | "sandbox-exec" | "none";

/**
 * How writes outside the workspace are prevented, when they are:
 * - "unshare-mount": Linux user+mount+network namespace, root bind-mounted
 *   read-write, all other mounts remounted read-only.
 * - "bwrap": bubblewrap read-only bind of `/` with the root bound back
 *   read-write (network namespace too when its probe passes).
 * - "sandbox-exec": macOS profile denying file writes outside the root.
 * - "none": detection only (Windows always; Linux/macOS when every probe
 *   fails). Reported as-is so callers never claim prevention they lack.
 */
export type FilesystemIsolation = "unshare-mount" | "bwrap" | "sandbox-exec" | "none";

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

export interface SandboxWrapResult {
  executable: string;
  args: string[];
  /** Network level actually achieved, never assumed. */
  networkIsolation: NetworkIsolation;
  /** Filesystem write-prevention level actually achieved. */
  filesystemIsolation: FilesystemIsolation;
}

/**
 * Mount-namespace setup run inside `unshare -rmn`. Positional args:
 * $1 workspace root (bind read-write), $2 sandbox tmp dir to bind over
 * /tmp (empty = leave /tmp to the read-only remount), $3 symlinked
 * node_modules target to keep writable (empty = none); the rest is the
 * real command. Every other mount is remounted read-only; remount
 * failures are ignored (proc/sys/devpts refuse, and mountpoints with
 * escaped spaces in /proc/self/mounts do not parse — a named residual).
 * Setup failures before the remount loop exit 126 so the probe can tell
 * "mechanism unavailable" apart from the command's own failure.
 */
const UNSHARE_MOUNT_SCRIPT = [
  "mount --make-rprivate / || exit 126",
  'mount --bind "$1" "$1" || exit 126',
  'if [ -n "$2" ]; then mount --bind "$2" /tmp || exit 126; fi',
  'if [ -n "$3" ]; then mount --bind "$3" "$3" || exit 126; fi',
  "for mp in $(awk '{print $2}' /proc/self/mounts | sort -ru); do",
  '  case "$mp" in "$1") continue ;; esac',
  '  if [ -n "$2" ] && [ "$mp" = /tmp ]; then continue; fi',
  '  if [ -n "$3" ] && [ "$mp" = "$3" ]; then continue; fi',
  '  mount -o remount,ro,bind "$mp" 2>/dev/null || true',
  "done",
  // The inherited cwd references the pre-bind mount; re-resolve it by
  // physical path so relative writes go through the read-write root bind
  // instead of the now-read-only parent mount.
  'cd "$(pwd -P)" 2>/dev/null || true',
  'shift 3; exec "$@"',
].join("\n");

function sandboxTmpDir(root: string): string {
  return join(root, ".jin", "cache", "sandbox-tmp");
}

/**
 * Writable exceptions beyond the root itself. The sandbox tmp dir is bound
 * over /tmp so tools writing absolute /tmp paths land in the workspace —
 * unless the root lives under /tmp, where covering /tmp would hide the
 * root bind mount. A symlinked node_modules (implementation workspaces
 * link the real project's tree) keeps its target writable so test/build
 * tooling writing caches into it does not break; that target is a
 * deliberate, documented hole in the write whitelist.
 */
function writableExceptions(root: string): { tmpBind: string; nodeModulesTarget: string } {
  const rootReal = existsSync(root) ? realpathSync(root) : resolve(root);
  const tmpBind = rootReal === "/tmp" || rootReal.startsWith("/tmp/") ? "" : sandboxTmpDir(root);
  let nodeModulesTarget = "";
  const nodeModules = join(root, "node_modules");
  try {
    if (lstatSync(nodeModules).isSymbolicLink()) {
      const target = realpathSync(nodeModules);
      if (target !== rootReal && !target.startsWith(`${rootReal}${sep}`)) {
        nodeModulesTarget = target;
      }
    }
  } catch {
    // No node_modules (or a broken link): no exception needed.
  }
  return { tmpBind, nodeModulesTarget };
}

function unshareMountWrap(
  executable: string,
  args: readonly string[],
  root: string,
): { executable: string; args: string[] } {
  const { tmpBind, nodeModulesTarget } = writableExceptions(root);
  return {
    executable: "unshare",
    args: [
      "-rmn",
      "/bin/sh",
      "-c",
      UNSHARE_MOUNT_SCRIPT,
      "jin-sandbox",
      resolve(root),
      tmpBind,
      nodeModulesTarget,
      executable,
      ...args,
    ],
  };
}

function bwrapWrap(
  executable: string,
  args: readonly string[],
  root: string,
  unshareNet: boolean,
): { executable: string; args: string[] } {
  const { tmpBind, nodeModulesTarget } = writableExceptions(root);
  const wrapped = [
    "--die-with-parent",
    "--ro-bind",
    "/",
    "/",
    "--bind",
    resolve(root),
    resolve(root),
  ];
  if (tmpBind) wrapped.push("--bind", tmpBind, "/tmp");
  if (nodeModulesTarget) wrapped.push("--bind", nodeModulesTarget, nodeModulesTarget);
  wrapped.push("--dev", "/dev");
  if (unshareNet) wrapped.push("--unshare-net");
  wrapped.push("--", executable, ...args);
  return { executable: "bwrap", args: wrapped };
}

/** Escape a path for an SBPL string literal. */
function sbplString(path: string): string {
  return `"${path.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/**
 * macOS profile: deny network, deny file writes everywhere except the
 * workspace subtree (and a symlinked node_modules target, same exception
 * as Linux), plus the device nodes tools legitimately write to. SBPL
 * applies the last matching rule, so the allows follow the deny.
 */
export function macosSandboxProfile(root: string): string {
  const { nodeModulesTarget } = writableExceptions(root);
  const allows = [`(subpath ${sbplString(resolve(root))})`];
  if (nodeModulesTarget) allows.push(`(subpath ${sbplString(nodeModulesTarget)})`);
  allows.push('(literal "/dev/null")', '(literal "/dev/tty")', '(subpath "/dev/fd")');
  return (
    "(version 1)(allow default)(deny network*)(deny file-write*)" +
    `(allow file-write* ${allows.join(" ")})`
  );
}

type SandboxMechanism =
  | { kind: "unshare-mount" }
  | { kind: "bwrap"; unshareNet: boolean }
  | { kind: "sandbox-exec" }
  | { kind: "unshare-net-only" }
  | { kind: "none" };

const mechanismCache = new Map<string, SandboxMechanism>();

/**
 * Probe the strongest mechanism this machine offers for `root`, strongest
 * first. Linux: unshare mount namespace (network + filesystem together),
 * then bwrap with/without its network namespace, then network-only
 * unshare. macOS: sandbox-exec with the write-whitelist profile, then
 * network-only profile. Windows: none — Job Objects do not whitelist
 * files or network and a restricted token needs a native helper, so the
 * honest level is detection only. Probed once per root per process
 * unless deps are injected (tests), which bypasses the cache.
 */
function detectSandboxMechanism(root: string, deps: NetworkProbeDeps): SandboxMechanism {
  const injected = deps.platform !== undefined || deps.runProbe !== undefined;
  const cacheKey = resolve(root);
  if (!injected) {
    const cached = mechanismCache.get(cacheKey);
    if (cached) return cached;
  }
  const platform = deps.platform ?? process.platform;
  const probe = deps.runProbe ?? defaultProbe;
  let mechanism: SandboxMechanism = { kind: "none" };
  if (platform === "linux") {
    // The tmp bind source must exist before the probe mounts it.
    ensureSandboxDir(root, sandboxTmpDir(root));
    const mountProbe = unshareMountWrap(
      "/bin/sh",
      ["-c", 'test -w "$1"', "jin-probe", resolve(root)],
      root,
    );
    if (probe(mountProbe.executable, mountProbe.args)) {
      mechanism = { kind: "unshare-mount" };
    } else {
      const bwrapNet = bwrapWrap("/usr/bin/true", [], root, true);
      const bwrapPlain = bwrapWrap("/usr/bin/true", [], root, false);
      if (probe(bwrapNet.executable, bwrapNet.args)) {
        mechanism = { kind: "bwrap", unshareNet: true };
      } else if (probe(bwrapPlain.executable, bwrapPlain.args)) {
        mechanism = { kind: "bwrap", unshareNet: false };
      } else if (probe("unshare", ["-rn", "true"])) {
        mechanism = { kind: "unshare-net-only" };
      }
    }
  } else if (platform === "darwin") {
    if (probe("sandbox-exec", ["-p", macosSandboxProfile(root), "/usr/bin/true"])) {
      mechanism = { kind: "sandbox-exec" };
    } else if (probe("sandbox-exec", ["-p", MACOS_DENY_NETWORK_PROFILE, "/usr/bin/true"])) {
      mechanism = { kind: "unshare-net-only" };
    }
  }
  // win32 and anything else: no mechanism — report "none" honestly.
  if (!injected) mechanismCache.set(cacheKey, mechanism);
  return mechanism;
}

/**
 * Wrap a command with the strongest probed sandbox mechanism for `root`
 * and report the network/filesystem levels actually achieved. Callers
 * record both levels in their audit/detail; "none" means env whitelist +
 * redirect + write detection only.
 */
export function wrapSandboxedCommand(
  executable: string,
  args: readonly string[],
  root: string,
  deps: NetworkProbeDeps = {},
): SandboxWrapResult {
  const mechanism = detectSandboxMechanism(root, deps);
  switch (mechanism.kind) {
    case "unshare-mount":
      return {
        ...unshareMountWrap(executable, args, root),
        networkIsolation: "unshare",
        filesystemIsolation: "unshare-mount",
      };
    case "bwrap":
      return {
        ...bwrapWrap(executable, args, root, mechanism.unshareNet),
        networkIsolation: mechanism.unshareNet ? "unshare" : "none",
        filesystemIsolation: "bwrap",
      };
    case "sandbox-exec":
      return {
        executable: "sandbox-exec",
        args: ["-p", macosSandboxProfile(root), executable, ...args],
        networkIsolation: "sandbox-exec",
        filesystemIsolation: "sandbox-exec",
      };
    case "unshare-net-only": {
      const platform = deps.platform ?? process.platform;
      const level: NetworkIsolation = platform === "darwin" ? "sandbox-exec" : "unshare";
      return {
        ...wrapWithNetworkIsolation(executable, args, level),
        networkIsolation: level,
        filesystemIsolation: "none",
      };
    }
    default:
      return {
        executable,
        args: [...args],
        networkIsolation: "none",
        filesystemIsolation: "none",
      };
  }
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
