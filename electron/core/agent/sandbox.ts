import { spawnSync } from "node:child_process";
import { canonicalExistingPath } from "../canonical-path";
import { existsSync, lstatSync, mkdirSync, readdirSync, readlinkSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isSensitiveProjectPath } from "./path-safety";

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
 *   `node_modules` target is bound read-only: it points into the real
 *   project, so a writable exception would let sandboxed code plant
 *   executables in the user's dependency tree. `.git/hooks`,
 *   `.git/config` and `.jin/` config files are likewise remounted
 *   read-only inside the otherwise writable root, so a command cannot
 *   plant a hook or rewrite Jin's own config for later unsandboxed runs. `bwrap` (bubblewrap) with a
 *   read-only bind of `/` is the fallback when the unshare mount probe
 *   fails. macOS extends the `sandbox-exec` profile with
 *   `(deny file-write*)` plus an allow for the workspace subtree. The
 *   achieved level is reported as `filesystemIsolation`, never assumed.
 * - Windows: no mechanism is built in, and that is stated, not papered
 *   over. Job Objects bound resources and process lifetime but grant no
 *   filesystem or network whitelist, and a restricted token / AppContainer
 *   needs native Win32 calls Node's spawn cannot make. A native helper
 *   (`jin-sandbox-helper.exe`, protocol in docs/sandbox.md) is therefore
 *   detected at runtime — bundled next to the app executable or named by
 *   `JIN_SANDBOX_HELPER` — and used only when its `--self-test` probe
 *   passes. Without it Windows reports isolation "none" and relies on
 *   the env whitelist, HOME/TMPDIR redirect, and write detection below.
 * - Reads are tiered, not whitelisted wholesale (a build needs the
 *   toolchain): workspace and toolchain paths stay readable, the rest
 *   of the filesystem stays readable too, but known credential stores
 *   under the real HOME (~/.ssh, ~/.aws, ~/.gnupg, ~/.kube, ~/.npmrc,
 *   …) are masked where the mechanism allows — bind-mounted empty /
 *   /dev/null on Linux, `(deny file-read*)` in the macOS profile.
 *   The achieved level is reported as `readIsolation`
 *   ("sensitive-masked" is tier 1, not a full read whitelist).
 * - Inside-workspace writes are still detected, not prevented: the tree is
 *   snapshotted (path → mtime/size, bounded) before and after the command;
 *   writes outside the caller-provided allowed paths — or symlink escapes
 *   pointing outside the root — are reported as violations. Nothing is
 *   rolled back. Reads outside the credential-store mask are not
 *   restricted (a build needs the toolchain), mountpoints whose paths
 *   contain spaces may stay
 *   writable when the remount loop cannot parse them, and the read-only
 *   `node_modules` bind can break tools that write caches into it
 *   (npm/vite caches are redirected under `.jin/cache`). This is a stronger
 *   first step, still NOT a full OS sandbox.
 */

export type NetworkIsolation = "unshare" | "sandbox-exec" | "windows-helper" | "none";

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
export type FilesystemIsolation =
  | "unshare-mount"
  | "bwrap"
  | "sandbox-exec"
  | "windows-helper"
  | "none";

/**
 * Read restriction actually achieved:
 * - "sensitive-masked": known credential stores under the real HOME are
 *   masked (Linux bind mounts / macOS profile deny). Everything else —
 *   workspace, toolchain, the rest of the filesystem — stays readable.
 *   This is tier 1 of a read whitelist, not the whole thing.
 * - "windows-helper": the native helper claims read masking.
 * - "none": reads unrestricted (Windows without helper, Linux
 *   network-only fallback, or no mechanism).
 */
export type ReadIsolation = "sensitive-masked" | "windows-helper" | "none";

export interface SandboxOptions {
  /** Approved write paths (project-relative). Omit = only escape detection. */
  allowedPaths?: readonly string[];
}

/** Env names that must never reach a sandboxed child, whatever the whitelist. */
const SECRET_ENV_PATTERN =
  /(?:^|_)(?:KEY|APIKEY|TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|CREDENTIALS?|AUTH|PRIVATE|SESSION|COOKIE|BEARER|DSN|CERTIFICATE|PEM|KEYFILE|KEYSTORE)(?:_|$)/i;

export function isSecretEnvName(name: string): boolean {
  return (
    SECRET_ENV_PATTERN.test(name) ||
    /^(?:AWS_|GCP_|GOOGLE_APPLICATION_CREDENTIALS|KUBECONFIG|DOCKER_CONFIG|SSH_AUTH_SOCK|GPG_AGENT_INFO)/i.test(
      name,
    ) ||
    /^(?:DATABASE|REDIS|MONGO(?:DB)?|AMQP|POSTGRES(?:QL)?|MYSQL)_(?:URL|URI)$/i.test(name)
  );
}

/**
 * Names that change how the child process itself executes (loader/preload
 * hooks, interpreter startup files, Git config/object redirection, package
 * manager config) or that would undo the HOME/TMPDIR redirect. `extra` and
 * env-profile values must never set these: `LD_PRELOAD`/`NODE_OPTIONS`
 * alone would turn the sandbox wrap into arbitrary code in the wrapper's
 * own process tree, and `GIT_DIR`/`GIT_CONFIG_COUNT` redirect Git at
 * attacker-chosen hooks.
 */
const DANGEROUS_ENV_PATTERN =
  /^(?:LD_|DYLD_|NODE_OPTIONS$|NODE_PATH$|PYTHON|RUBYOPT$|RUBYLIB$|PERL|BASH_ENV$|ENV$|ZDOTDIR$|SHELLOPTS$|IFS$|GIT_|npm_config_|YARN_|PNPM_|COREPACK_|PATH$|PATHEXT$|HOME$|USERPROFILE$|TMPDIR$|TMP$|TEMP$|SHELL$|COMSPEC$|SYSTEMROOT$|WINDIR$|CARGO_HOME$|RUSTUP_HOME$|GOPATH$|GOMODCACHE$)/i;

export function isDangerousEnvName(name: string): boolean {
  return DANGEROUS_ENV_PATTERN.test(name);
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
  // builds find their JDK. CARGO_HOME/RUSTUP_HOME/GOPATH are pinned by
  // buildSandboxEnv itself (see toolchain completion below), never taken
  // from the inherited env.
  "JAVA_HOME",
  "ANDROID_HOME",
  "ANDROID_SDK_ROOT",
  "GOROOT",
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
  const rootReal = existsSync(root) ? canonicalExistingPath(root) : resolve(root);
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
        target = canonicalExistingPath(current);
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
 * Toolchain bin directories a login shell would have on PATH but a
 * desktop-launched Jin often does not (Cutefish/GNOME/KDE sessions do
 * not source shell profiles): rustup's ~/.cargo/bin, ~/.local/bin,
 * bun/deno/go/volta/mise/asdf/fnm shims, Homebrew. Without these the
 * sandbox is complete but useless — `unshare: exec cargo not found`
 * failed every Rust check while the same command worked in the
 * user's terminal. Only directories that exist are added, appended
 * after the inherited PATH so system tools keep priority.
 */
export function toolchainBinDirs(realHome: string): string[] {
  const candidates = [
    join(realHome, ".cargo", "bin"),
    join(realHome, ".local", "bin"),
    join(realHome, ".bun", "bin"),
    join(realHome, ".deno", "bin"),
    join(realHome, "go", "bin"),
    join(realHome, ".volta", "bin"),
    join(realHome, ".asdf", "shims"),
    join(realHome, ".local", "share", "mise", "shims"),
    join(realHome, ".local", "share", "fnm", "aliases", "default", "bin"),
    join(realHome, ".nvm", "current", "bin"),
    join(realHome, ".npm-global", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ];
  return candidates.filter((dir) => {
    try {
      return lstatSync(dir).isDirectory();
    } catch {
      return false;
    }
  });
}

/** PATH with existing user-toolchain bin dirs appended (deduped). */
export function augmentToolchainPath(
  pathValue: string | undefined,
  realHome: string = homedir(),
): string {
  const parts = (pathValue ?? "").split(delimiter).filter(Boolean);
  for (const dir of toolchainBinDirs(realHome)) {
    if (!parts.includes(dir)) parts.push(dir);
  }
  return parts.join(delimiter);
}

/**
 * Link a read-mostly toolchain cache (cargo registry, Go module cache,
 * Gradle/Maven/pip caches) from the real HOME into the sandbox HOME.
 * Network is blocked in the sandbox, so a fresh empty cache makes
 * every dependency build fail; the user's already-downloaded cache is
 * what makes offline builds work. Only cache directories are linked —
 * never credential files (cargo credentials, .npmrc, … stay masked /
 * absent). Where a mount mechanism exists the real cache is mounted
 * read-only, so writes through the link are prevented; without one
 * they are cache writes, detected as outside-workspace only by the
 * honest limits already documented above.
 */
function linkToolchainCache(sandboxHome: string, realHome: string, rel: string): void {
  const source = join(realHome, rel);
  const target = join(sandboxHome, rel);
  try {
    if (!lstatSync(source).isDirectory()) return;
    if (existsSync(target)) return;
    mkdirSync(dirname(target), { recursive: true });
    symlinkSync(source, target, process.platform === "win32" ? "junction" : "dir");
  } catch {
    // A missing/unlinkable cache degrades to a fresh cache, not a failure.
  }
}

const TOOLCHAIN_CACHE_LINKS = [
  join(".cargo", "registry"),
  join(".cargo", "git"),
  join("go", "pkg", "mod"),
  join(".gradle", "caches"),
  join(".gradle", "wrapper"),
  join(".m2", "repository"),
  join(".cache", "pip"),
  join(".cache", "uv"),
];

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
  // Toolchain completion: a desktop-launched Jin inherits a PATH
  // without ~/.cargo/bin & friends, and the HOME redirect below would
  // strand the rustup shim without its toolchain. Complete the
  // sandbox instead of letting checks fail with "cargo not found".
  const realHome = base.HOME || base.USERPROFILE || homedir();
  env.PATH = augmentToolchainPath(env.PATH ?? env.Path, realHome);
  const rustupHome = base.RUSTUP_HOME || join(realHome, ".rustup");
  if (existsSync(rustupHome)) env.RUSTUP_HOME = rustupHome;
  env.CARGO_HOME = join(home, ".cargo");
  env.GOPATH = join(home, "go");
  for (const rel of TOOLCHAIN_CACHE_LINKS) linkToolchainCache(home, realHome, rel);
  env.HOME = home;
  env.USERPROFILE = home;
  env.TMPDIR = tmp;
  env.TMP = tmp;
  env.TEMP = tmp;
  // Package-manager caches follow HOME, but pin npm's explicitly so an
  // inherited npm_config_cache cannot smuggle a path back in via `extra`.
  env.npm_config_cache = join(cache, "sandbox-npm-cache");
  for (const [name, value] of Object.entries(extra)) {
    // Extra must not smuggle secrets, execution hooks, or an override of
    // the pinned HOME/TMPDIR/npm-cache redirect back in.
    if (isSecretEnvName(name) || isDangerousEnvName(name)) continue;
    env[name] = value;
  }
  return env as NodeJS.ProcessEnv;
}

export interface NetworkProbeDeps {
  platform?: NodeJS.Platform;
  /** Run a probe command; true when it exits 0. Injectable for tests. */
  runProbe?: (command: string, args: string[]) => boolean;
  /** Real HOME whose credential stores get masked. Injectable for tests. */
  homeDir?: string;
  /** Explicit Windows helper path (else env/bundled candidates). */
  helperPath?: string;
  /** Existence check for helper candidates. Injectable for tests. */
  fileExists?: (path: string) => boolean;
  /** Environment for helper discovery (JIN_SANDBOX_HELPER). */
  env?: NodeJS.ProcessEnv;
  /** Electron process.resourcesPath override (packaged helper location). */
  resourcesPath?: string;
  /**
   * Fail closed: throw instead of returning a bare (unisolated) command
   * when no mechanism achieves isolation on any axis. Callers that require
   * isolation set this; the default keeps the documented degraded mode
   * with `sandboxStatus().warning` as the explicit signal.
   */
  requireIsolation?: boolean;
  /**
   * Keep network access (a dev server the browser must reach on loopback)
   * while retaining filesystem write prevention + credential read masking.
   * The achieved network level is then honestly reported as "none".
   */
  allowNetwork?: boolean;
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
  const injected =
    deps.platform !== undefined || deps.runProbe !== undefined || deps.helperPath !== undefined;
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
  if (platform === "win32" && detectWindowsHelper(deps)) isolation = "windows-helper";
  // Anything else: no mechanism wired up — report "none" honestly.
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

/** Credential stores under HOME that sandboxed commands must not read. */
const SENSITIVE_HOME_DIRS = [
  ".ssh",
  ".aws",
  ".gnupg",
  ".azure",
  ".kube",
  ".password-store",
  ".pki",
  join(".config", "gcloud"),
  join(".config", "gh"),
  join(".config", "git"),
  join(".config", "google-chrome"),
  join(".config", "chromium"),
  join(".config", "BraveSoftware"),
  join(".mozilla"),
  join(".local", "share", "keyrings"),
  join(".local", "share", "kwalletd"),
  join(".docker"),
  join("Library", "Keychains"),
  join("Library", "Cookies"),
  join("Library", "Application Support", "Google", "Chrome"),
];
const SENSITIVE_HOME_FILES = [
  ".npmrc",
  ".netrc",
  ".git-credentials",
  ".gitconfig",
  ".pypirc",
  join(".docker", "config.json"),
  join(".cargo", "credentials.toml"),
  join(".cargo", "credentials"),
  join(".m2", "settings.xml"),
  join(".gradle", "gradle.properties"),
  join(".gem", "credentials"),
  join(".composer", "auth.json"),
  join(".config", "composer", "auth.json"),
];

export interface SensitiveReadPath {
  path: string;
  kind: "dir" | "file";
}

/**
 * Credential-store paths under `home` to mask, excluding any that
 * contain (or are inside) the workspace root — a project living under
 * a sensitive directory keeps its own files readable (workspace tier
 * wins), at the documented cost of that store staying readable.
 */
export function sensitiveReadPaths(root: string, home: string = homedir()): SensitiveReadPath[] {
  const rootResolved = resolve(root);
  const paths: SensitiveReadPath[] = [
    ...SENSITIVE_HOME_DIRS.map((rel) => ({ path: join(home, rel), kind: "dir" as const })),
    ...SENSITIVE_HOME_FILES.map((rel) => ({ path: join(home, rel), kind: "file" as const })),
  ];
  const homePaths = paths.filter(({ path }) => {
    const resolved = resolve(path);
    const rootInside = rootResolved === resolved || rootResolved.startsWith(`${resolved}${sep}`);
    const pathInsideRoot = resolved.startsWith(`${rootResolved}${sep}`);
    return !rootInside && !pathInsideRoot;
  });
  // Credential files at the workspace root (.env, .npmrc, *.pem, …) are
  // masked too: the staged-edit layer refuses them, and a shell command
  // must not simply `cat .env` around that refusal. Templates
  // (.env.example) stay readable.
  try {
    for (const name of readdirSync(rootResolved)) {
      if (isSensitiveProjectPath(name)) {
        homePaths.push({ path: join(rootResolved, name), kind: "file" });
      }
    }
  } catch {
    // Root unreadable/missing: home masking still applies.
  }
  return homePaths;
}

/**
 * Paths inside the writable root that must stay read-only: Git hooks and
 * config (a planted hook runs later, unsandboxed, on the user's next git
 * command; core.hooksPath/fsmonitor in config does the same), and Jin's
 * own `.jin/` config/WAL (the redirected HOME/TMPDIR under `.jin/cache`
 * stays writable). Nested package `.git` dirs are included, bounded.
 */
export function protectedWritePaths(root: string): SensitiveReadPath[] {
  const out: SensitiveReadPath[] = [];
  const add = (path: string, kind: "dir" | "file"): void => {
    if (existsSync(path) && out.length < 64) out.push({ path, kind });
  };
  add(join(root, ".git", "hooks"), "dir");
  add(join(root, ".git", "config"), "file");
  add(join(root, ".git", "modules"), "dir");
  try {
    for (const name of readdirSync(join(root, ".jin"))) {
      if (name === "cache") continue;
      const path = join(root, ".jin", name);
      try {
        add(path, lstatSync(path).isDirectory() ? "dir" : "file");
      } catch {
        // vanished mid-scan
      }
    }
  } catch {
    // no .jin yet
  }
  // Nested repos (monorepo packages with their own .git), depth-bounded.
  const walk = (dir: string, depth: number): void => {
    if (depth > 3 || out.length >= 64) return;
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      if (name === "node_modules" || name === ".git" || name === ".jin" || name.startsWith(".")) {
        continue;
      }
      const child = join(dir, name);
      try {
        if (!lstatSync(child).isDirectory()) continue;
      } catch {
        continue;
      }
      add(join(child, ".git", "hooks"), "dir");
      add(join(child, ".git", "config"), "file");
      walk(child, depth + 1);
    }
  };
  walk(resolve(root), 0);
  return out;
}

/** True for paths write-detection must flag even inside the allowed set. */
export function isProtectedWritePath(relPath: string): boolean {
  const parts = relPath.split("/");
  if (parts.includes(".git")) {
    const idx = parts.indexOf(".git");
    const rest = parts.slice(idx + 1);
    return rest[0] === "hooks" || rest[0] === "config" || rest[0] === "modules";
  }
  if (parts[0] === ".jin") return parts[1] !== "cache";
  return false;
}

export type ReadTier = "workspace" | "sensitive" | "toolchain" | "outside";

const TOOLCHAIN_PREFIXES = [
  "/usr",
  "/bin",
  "/sbin",
  "/opt",
  "/Library/Developer",
  "/System/Library",
  "C:\\Program Files",
  "C:\\Program Files (x86)",
  "C:\\Windows",
];

/** Classify a path into the read tiers the sandbox enforces/reports. */
export function classifyReadTier(root: string, path: string, home: string = homedir()): ReadTier {
  const resolved = resolve(path);
  const rootResolved = resolve(root);
  for (const sensitive of sensitiveReadPaths(root, home)) {
    const target = resolve(sensitive.path);
    if (resolved === target || resolved.startsWith(`${target}${sep}`)) return "sensitive";
  }
  if (resolved === rootResolved || resolved.startsWith(`${rootResolved}${sep}`)) return "workspace";
  // Windows paths are case-insensitive and the drive letter's case is not
  // stable (c:\program files\… vs C:\Program Files\…), so compare the
  // Windows prefixes case-insensitively; POSIX prefixes stay exact.
  const windowsPath = /^[A-Za-z]:[\\/]/.test(resolved);
  const comparable = windowsPath ? resolved.toLowerCase() : resolved;
  if (
    TOOLCHAIN_PREFIXES.some((prefix) => {
      const candidate = windowsPath ? prefix.toLowerCase() : prefix;
      return (
        comparable === candidate ||
        comparable.startsWith(`${candidate}${sep}`) ||
        comparable.startsWith(`${candidate}/`) ||
        comparable.startsWith(`${candidate}\\`)
      );
    })
  ) {
    return "toolchain";
  }
  return "outside";
}

/**
 * Windows native-helper discovery. Feasibility (docs/sandbox.md): only a
 * native binary can create a restricted token / AppContainer, assign a
 * Job Object and apply WFP/network rules before exec; Node spawn cannot.
 * Jin therefore ships no pretend mechanism — it detects a helper that
 * speaks the documented protocol (`--self-test` exits 0;
 * `--root <dir> --deny-network --mask-sensitive-reads -- <exe> <args…>`
 * runs the command and passes through its exit code) and uses it only
 * when the probe passes. Candidates, in order: explicit deps path,
 * `JIN_SANDBOX_HELPER`, `jin-sandbox-helper.exe` next to the app
 * executable. A candidate that exists but fails the probe is NOT used.
 */
export function windowsHelperCandidates(deps: NetworkProbeDeps = {}): string[] {
  const env = deps.env ?? process.env;
  const candidates: string[] = [];
  if (deps.helperPath) candidates.push(deps.helperPath);
  if (env.JIN_SANDBOX_HELPER) candidates.push(env.JIN_SANDBOX_HELPER);
  // Packaged layout (electron-builder extraResources): the helper lands in
  // resources/, i.e. process.resourcesPath — NOT next to Jin.exe. The old
  // candidate list only checked the exe directory, so the packaged build
  // could never find its helper (audit H6).
  const resourcesPath =
    deps.resourcesPath ?? (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (resourcesPath) candidates.push(join(resourcesPath, "jin-sandbox-helper.exe"));
  candidates.push(join(dirname(process.execPath), "jin-sandbox-helper.exe"));
  candidates.push(join(dirname(process.execPath), "resources", "jin-sandbox-helper.exe"));
  return [...new Set(candidates)];
}

export function detectWindowsHelper(deps: NetworkProbeDeps = {}): string | null {
  const exists = deps.fileExists ?? existsSync;
  const probe = deps.runProbe ?? defaultProbe;
  for (const candidate of windowsHelperCandidates(deps)) {
    if (!exists(candidate)) continue;
    if (probe(candidate, ["--self-test"])) return candidate;
  }
  return null;
}

export interface SandboxWrapResult {
  executable: string;
  args: string[];
  /** Network level actually achieved, never assumed. */
  networkIsolation: NetworkIsolation;
  /** Filesystem write-prevention level actually achieved. */
  filesystemIsolation: FilesystemIsolation;
  /** Read-masking level actually achieved. */
  readIsolation: ReadIsolation;
}

/**
 * Mount-namespace setup run inside `unshare -rmn`. Positional args:
 * $1 workspace root (bind read-write), $2 sandbox tmp dir to bind over
 * /tmp (empty = leave /tmp to the read-only remount), $3 symlinked
 * node_modules target to bind read-only (empty = none), $4 empty dir
 * bound over credential-store directories, then the sensitive paths
 * to mask, a `--`, the protected in-root paths to remount read-only,
 * a second `--`, and the real command. Every other mount is remounted read-only; remount
 * failures are ignored (proc/sys/devpts refuse, and mountpoints with
 * escaped spaces in /proc/self/mounts do not parse — a named residual).
 * Setup failures before the remount loop exit 126 so the probe can tell
 * "mechanism unavailable" apart from the command's own failure.
 */
const UNSHARE_MOUNT_SCRIPT = [
  'root="$1"; tmp="$2"; nm="$3"; empty="$4"; shift 4',
  "mount --make-rprivate / || exit 126",
  'mount --bind "$root" "$root" || exit 126',
  'if [ -n "$tmp" ]; then mount --bind "$tmp" /tmp || exit 126; fi',
  // node_modules symlink target: bind it so the remount loop below turns
  // it read-only as its own mount (it is NOT skipped there).
  'if [ -n "$nm" ]; then mount --bind "$nm" "$nm" || exit 126; fi',
  // Mask credential stores (read tier 1): directories get the empty
  // sandbox dir bound over them, files get /dev/null. Best-effort per
  // path — one unmaskable store must not kill the whole mechanism,
  // and the remount loop below turns the masks read-only.
  'while [ "$1" != "--" ]; do',
  '  if [ -d "$1" ]; then mount --bind "$empty" "$1" 2>/dev/null || true;',
  '  elif [ -e "$1" ]; then mount --bind /dev/null "$1" 2>/dev/null || true; fi',
  "  shift",
  "done",
  "shift",
  // Protected paths inside the root (.git/hooks, .git/config, .jin
  // config): bind each onto itself so the remount loop turns just those
  // mounts read-only while the rest of the root stays writable.
  'while [ "$1" != "--" ]; do',
  '  mount --bind "$1" "$1" 2>/dev/null || true',
  "  shift",
  "done",
  "shift",
  "for mp in $(awk '{print $2}' /proc/self/mounts | sort -ru); do",
  '  case "$mp" in "$root") continue ;; esac',
  '  if [ -n "$tmp" ] && [ "$mp" = /tmp ]; then continue; fi',
  '  mount -o remount,ro,bind "$mp" 2>/dev/null || true',
  "done",
  // The inherited cwd references the pre-bind mount; re-resolve it by
  // physical path so relative writes go through the read-write root bind
  // instead of the now-read-only parent mount.
  'cd "$(pwd -P)" 2>/dev/null || true',
  'exec "$@"',
].join("\n");

function sandboxTmpDir(root: string): string {
  return join(root, ".jin", "cache", "sandbox-tmp");
}

/**
 * Bind exceptions beyond the root itself. The sandbox tmp dir is bound
 * over /tmp so tools writing absolute /tmp paths land in the workspace —
 * unless the root lives under /tmp, where covering /tmp would hide the
 * root bind mount. Symlinked node_modules dirs (implementation workspaces
 * link the real project's tree, at the root and in nested packages) have
 * their targets bound READ-ONLY: writable, they would let sandboxed code
 * plant executables in the user's real dependency tree for later
 * unsandboxed runs.
 */
function bindExceptions(root: string): { tmpBind: string; nodeModulesTargets: string[] } {
  const rootReal = existsSync(root) ? canonicalExistingPath(root) : resolve(root);
  const tmpBind = rootReal === "/tmp" || rootReal.startsWith("/tmp/") ? "" : sandboxTmpDir(root);
  const targets = new Set<string>();
  const consider = (dir: string): void => {
    const nodeModules = join(dir, "node_modules");
    try {
      if (lstatSync(nodeModules).isSymbolicLink()) {
        const target = canonicalExistingPath(nodeModules);
        if (target !== rootReal && !target.startsWith(`${rootReal}${sep}`)) targets.add(target);
      }
    } catch {
      // No node_modules (or a broken link): no exception needed.
    }
  };
  consider(resolve(root));
  const walk = (dir: string, depth: number): void => {
    if (depth > 3 || targets.size >= 32) return;
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      if (name.startsWith(".") || name === "node_modules") continue;
      const child = join(dir, name);
      try {
        if (!lstatSync(child).isDirectory()) continue;
      } catch {
        continue;
      }
      consider(child);
      walk(child, depth + 1);
    }
  };
  walk(resolve(root), 0);
  return { tmpBind, nodeModulesTargets: [...targets] };
}

function existingSensitivePaths(root: string, home?: string): SensitiveReadPath[] {
  return sensitiveReadPaths(root, home).filter(({ path }) => existsSync(path));
}

function unshareMountWrap(
  executable: string,
  args: readonly string[],
  root: string,
  home?: string,
  allowNetwork = false,
): { executable: string; args: string[] } {
  const { tmpBind, nodeModulesTargets } = bindExceptions(root);
  const emptyDir = join(root, ".jin", "cache", "sandbox-empty");
  try {
    ensureSandboxDir(root, emptyDir);
  } catch {
    // Masking is best-effort; a broken redirect dir already fails loudly
    // in buildSandboxEnv before the command runs.
  }
  return {
    executable: "unshare",
    args: [
      allowNetwork ? "-rm" : "-rmn",
      "/bin/sh",
      "-c",
      UNSHARE_MOUNT_SCRIPT,
      "jin-sandbox",
      resolve(root),
      tmpBind,
      "",
      emptyDir,
      ...existingSensitivePaths(root, home).map(({ path }) => path),
      "--",
      ...protectedWritePaths(root).map(({ path }) => path),
      ...nodeModulesTargets,
      "--",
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
  home?: string,
): { executable: string; args: string[] } {
  const { tmpBind, nodeModulesTargets } = bindExceptions(root);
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
  // Read-only: symlinked node_modules targets and protected in-root paths
  // (.git/hooks, .git/config, .jin config) must not be writable even
  // though the root bind above is.
  for (const target of nodeModulesTargets) wrapped.push("--ro-bind", target, target);
  for (const protectedPath of protectedWritePaths(root)) {
    wrapped.push("--ro-bind", protectedPath.path, protectedPath.path);
  }
  // Mask credential stores (read tier 1): empty tmpfs over directories,
  // /dev/null over files. Only existing paths — bwrap would otherwise
  // create mount points inside the real HOME.
  for (const sensitive of existingSensitivePaths(root, home)) {
    if (sensitive.kind === "dir") wrapped.push("--tmpfs", sensitive.path);
    else wrapped.push("--ro-bind", "/dev/null", sensitive.path);
  }
  wrapped.push("--dev", "/dev");
  if (unshareNet) wrapped.push("--unshare-net");
  wrapped.push("--", executable, ...args);
  return { executable: "bwrap", args: wrapped };
}

/**
 * Canonical form for SBPL matching: the kernel checks the resolved path,
 * so a profile naming /var/folders/… (macOS tmpdir) never matches writes
 * to /private/var/folders/… and the workspace allow silently denies every
 * write inside the root (likewise /Users/… vs its firmlink target for the
 * credential-read denies). Resolve symlinks on the deepest existing
 * ancestor; the leaf (e.g. .jin/cache, a not-yet-created .ssh) may not
 * exist yet.
 */
function canonicalForProfile(path: string): string {
  const suffix: string[] = [];
  let current = resolve(path);
  for (;;) {
    try {
      return join(canonicalExistingPath(current), ...suffix);
    } catch {
      const parent = dirname(current);
      if (parent === current) return resolve(path);
      suffix.unshift(basename(current));
      current = parent;
    }
  }
}

/**
 * Both spellings of a profile path, canonical first. Symlink aliases
 * (/var -> /private/var) only match in canonical form, while firmlink
 * roots (/Users, /home) may be presented to SBPL in either form
 * depending on the macOS version; naming both spellings of the SAME
 * directory widens nothing and keeps allow/deny correct under either
 * matching semantics.
 */
function profilePaths(path: string): string[] {
  return [...new Set([canonicalForProfile(path), resolve(path)])];
}

function profileMatchers(path: string, kind: "dir" | "file"): string[] {
  return profilePaths(path).map((form) =>
    kind === "dir" ? `(subpath ${sbplString(form)})` : `(literal ${sbplString(form)})`,
  );
}

/** Escape a path for an SBPL string literal. */
function sbplString(path: string): string {
  return `"${path.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/**
 * macOS profile: deny network (unless allowNetwork, for a dev server),
 * deny file writes everywhere except the workspace subtree, then deny
 * protected in-root paths and symlinked node_modules targets again, plus
 * the device nodes tools legitimately write to. SBPL applies the last
 * matching rule, so rule order is the enforcement.
 */
function macosSensitiveReadDeny(root: string, home?: string): string {
  const targets = sensitiveReadPaths(root, home).flatMap(({ path, kind }) =>
    profileMatchers(path, kind),
  );
  return targets.length > 0 ? `(deny file-read* ${targets.join(" ")})` : "";
}

export function macosSandboxProfile(
  root: string,
  home?: string,
  options: { allowNetwork?: boolean } = {},
): string {
  const { nodeModulesTargets } = bindExceptions(root);
  const rootForms = profilePaths(root);
  const allows = rootForms.map((form) => `(subpath ${sbplString(form)})`);
  allows.push('(literal "/dev/null")', '(literal "/dev/tty")', '(subpath "/dev/fd")');
  // SBPL applies the last matching rule: protected paths and read-only
  // node_modules targets are denied AFTER the root allow, then the
  // sandbox cache under .jin/cache is allowed back.
  const denies = [
    ...protectedWritePaths(root).flatMap(({ path, kind }) => profileMatchers(path, kind)),
    ...nodeModulesTargets.flatMap((target) => profileMatchers(target, "dir")),
  ];
  return (
    "(version 1)(allow default)" +
    (options.allowNetwork ? "" : "(deny network*)") +
    "(deny file-write*)" +
    `(allow file-write* ${allows.join(" ")})` +
    (denies.length > 0 ? `(deny file-write* ${denies.join(" ")})` : "") +
    `(allow file-write* ${rootForms
      .map((form) => `(subpath ${sbplString(join(form, ".jin", "cache"))})`)
      .join(" ")})` +
    macosSensitiveReadDeny(root, home)
  );
}

/** Network-only macOS fallback profile, still masking credential reads. */
export function macosNetworkOnlyProfile(root: string, home?: string): string {
  return MACOS_DENY_NETWORK_PROFILE + macosSensitiveReadDeny(root, home);
}

type SandboxMechanism =
  | { kind: "unshare-mount" }
  | { kind: "bwrap"; unshareNet: boolean }
  | { kind: "sandbox-exec" }
  | { kind: "unshare-net-only" }
  | { kind: "windows-helper"; helper: string }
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
  const injected =
    deps.platform !== undefined || deps.runProbe !== undefined || deps.helperPath !== undefined;
  const allowNetwork = deps.allowNetwork === true;
  const cacheKey = `${resolve(root)}|${allowNetwork ? "net" : "isolated"}`;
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
      deps.homeDir,
      allowNetwork,
    );
    if (probe(mountProbe.executable, mountProbe.args)) {
      mechanism = { kind: "unshare-mount" };
    } else if (allowNetwork) {
      // Filesystem/read isolation without a network namespace; a
      // network-only fallback would defeat the caller's purpose.
      const bwrapPlain = bwrapWrap("/usr/bin/true", [], root, false, deps.homeDir);
      if (probe(bwrapPlain.executable, bwrapPlain.args)) {
        mechanism = { kind: "bwrap", unshareNet: false };
      }
    } else {
      const bwrapNet = bwrapWrap("/usr/bin/true", [], root, true, deps.homeDir);
      const bwrapPlain = bwrapWrap("/usr/bin/true", [], root, false, deps.homeDir);
      if (probe(bwrapNet.executable, bwrapNet.args)) {
        mechanism = { kind: "bwrap", unshareNet: true };
      } else if (probe(bwrapPlain.executable, bwrapPlain.args)) {
        mechanism = { kind: "bwrap", unshareNet: false };
      } else if (probe("unshare", ["-rn", "true"])) {
        mechanism = { kind: "unshare-net-only" };
      }
    }
  } else if (platform === "darwin") {
    if (
      probe("sandbox-exec", [
        "-p",
        macosSandboxProfile(root, deps.homeDir, { allowNetwork }),
        "/usr/bin/true",
      ])
    ) {
      mechanism = { kind: "sandbox-exec" };
    } else if (
      !allowNetwork &&
      probe("sandbox-exec", ["-p", macosNetworkOnlyProfile(root, deps.homeDir), "/usr/bin/true"])
    ) {
      mechanism = { kind: "unshare-net-only" };
    }
  }
  if (platform === "win32") {
    const helper = detectWindowsHelper(deps);
    if (helper) mechanism = { kind: "windows-helper", helper };
  }
  // Anything else: no mechanism — report "none" honestly.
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
  const allowNetwork = deps.allowNetwork === true;
  switch (mechanism.kind) {
    case "unshare-mount":
      return {
        ...unshareMountWrap(executable, args, root, deps.homeDir, allowNetwork),
        networkIsolation: allowNetwork ? "none" : "unshare",
        filesystemIsolation: "unshare-mount",
        readIsolation: "sensitive-masked",
      };
    case "bwrap":
      return {
        ...bwrapWrap(executable, args, root, mechanism.unshareNet, deps.homeDir),
        networkIsolation: mechanism.unshareNet ? "unshare" : "none",
        filesystemIsolation: "bwrap",
        readIsolation: "sensitive-masked",
      };
    case "sandbox-exec":
      return {
        executable: "sandbox-exec",
        args: [
          "-p",
          macosSandboxProfile(root, deps.homeDir, { allowNetwork }),
          executable,
          ...args,
        ],
        networkIsolation: allowNetwork ? "none" : "sandbox-exec",
        filesystemIsolation: "sandbox-exec",
        readIsolation: "sensitive-masked",
      };
    case "windows-helper":
      return {
        executable: mechanism.helper,
        args: [
          "--root",
          resolve(root),
          ...(allowNetwork ? [] : ["--deny-network"]),
          "--mask-sensitive-reads",
          "--",
          executable,
          ...args,
        ],
        networkIsolation: allowNetwork ? "none" : "windows-helper",
        filesystemIsolation: "windows-helper",
        readIsolation: "windows-helper",
      };
    case "unshare-net-only": {
      const platform = deps.platform ?? process.platform;
      if (platform === "darwin") {
        return {
          executable: "sandbox-exec",
          args: ["-p", macosNetworkOnlyProfile(root, deps.homeDir), executable, ...args],
          networkIsolation: "sandbox-exec",
          filesystemIsolation: "none",
          readIsolation: "sensitive-masked",
        };
      }
      return {
        ...wrapWithNetworkIsolation(executable, args, "unshare"),
        networkIsolation: "unshare",
        filesystemIsolation: "none",
        readIsolation: "none",
      };
    }
    default: {
      if (deps.requireIsolation) {
        throw new Error(
          "Sandbox isolation unavailable on this machine (no mechanism probed successfully; " +
            "on Windows the native helper is missing or failed its self-test). " +
            "Refusing to run unisolated (fail-closed).",
        );
      }
      return {
        executable,
        args: [...args],
        networkIsolation: "none",
        filesystemIsolation: "none",
        readIsolation: "none",
      };
    }
  }
}

export interface SandboxStatus {
  networkIsolation: NetworkIsolation;
  filesystemIsolation: FilesystemIsolation;
  readIsolation: ReadIsolation;
  /** True when any axis fell back to "none" (fail-open): the settings
   * toggle being ON does not by itself mean isolation was achieved. */
  degraded: boolean;
  /** Human-readable degraded warning for UI/backend state, else null. */
  warning: string | null;
}

/**
 * Backend state for the fail-open signal: probe the mechanism for `root`
 * (cached per root) and report the levels a sandboxed command would
 * actually get, so the UI can show "sandbox on but degraded" instead of
 * a bare ON toggle on Windows-without-helper / probe-failure machines.
 */
export function sandboxStatus(root: string, deps: NetworkProbeDeps = {}): SandboxStatus {
  const wrapped = wrapSandboxedCommand("/bin/true", [], root, deps);
  const degraded =
    wrapped.networkIsolation === "none" ||
    wrapped.filesystemIsolation === "none" ||
    wrapped.readIsolation === "none";
  return {
    networkIsolation: wrapped.networkIsolation,
    filesystemIsolation: wrapped.filesystemIsolation,
    readIsolation: wrapped.readIsolation,
    degraded,
    warning: degraded
      ? `Sandbox is on but DEGRADED on this machine (network=${wrapped.networkIsolation}, ` +
        `filesystem=${wrapped.filesystemIsolation}, reads=${wrapped.readIsolation}): ` +
        `commands still get the env whitelist, HOME/TMPDIR redirect and write ` +
        `detection, but missing axes are NOT prevented — this is not fail-closed ` +
        `isolation. Continuing to run commands accepts this degraded mode.`
      : null,
  };
}

/**
 * Directories whose churn is build/test output, not a write-scope escape.
 * `.jin/cache` holds the audit log and the redirected HOME/TMPDIR, so it
 * must be ignored or every sandboxed run would flag itself — but `.jin`
 * config/WAL files and `.git/hooks` + `.git/config` ARE snapshotted:
 * when filesystem isolation is unavailable (fail-open), detection is the
 * only signal that a command planted a hook or rewrote Jin config.
 * `node_modules` is a symlink into the real project in implementation
 * workspaces and is bound read-only where a mechanism exists; following
 * it here would snapshot the user's real dependency tree every command.
 */
const WRITE_SCAN_SKIP_DIRS = new Set([
  "node_modules",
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
        if (WRITE_SCAN_SKIP_DIRS.has(name)) continue;
        // .git: only hooks/config/modules matter (objects/index churn is
        // normal git use). .jin: everything except the cache redirect.
        if (name === ".git") {
          for (const sub of ["hooks", "modules"]) {
            const subAbs = join(absolute, sub);
            try {
              if (lstatSync(subAbs).isDirectory()) walk(subAbs, `${rel}/${sub}`);
            } catch {
              // absent
            }
          }
          continue;
        }
        if (name === "cache" && prefix === ".jin") continue;
        walk(absolute, rel);
        continue;
      }
      // Inside .git only the config file is recorded; other files
      // (index, HEAD, packed-refs) churn on legitimate git use.
      if (prefix.endsWith(".git") || prefix.includes("/.git/")) {
        if (!(name === "config" && (prefix === ".git" || prefix.endsWith("/.git")))) continue;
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
    // Protected paths are violations even if a caller allowed them.
    if (outsideScope || escape || isProtectedWritePath(path)) violations.push(path);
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
