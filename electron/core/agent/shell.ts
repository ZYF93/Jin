import { spawn, type ChildProcess } from "node:child_process";
import { canonicalExistingPath } from "../canonical-path";
import { appendFileSync, existsSync, mkdirSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep, win32 } from "node:path";
import { normalizeProjectPath } from "./path-safety";
import { rewriteWithRtk, rtkPathEnv, type RtkRewrite } from "./rtk";
import {
  augmentToolchainPath,
  buildSandboxEnv,
  diffWorkspaceWrites,
  snapshotWorkspaceWrites,
  wrapSandboxedCommand,
  type FilesystemIsolation,
  type NetworkIsolation,
  type ReadIsolation,
  type SandboxOptions,
  type WorkspaceWriteSnapshot,
} from "./sandbox";

export type {
  FilesystemIsolation,
  NetworkIsolation,
  ReadIsolation,
  SandboxOptions,
} from "./sandbox";

export const DEFAULT_SHELL_TIMEOUT_MS = 15_000;
export const MAX_SHELL_TIMEOUT_MS = 600_000;
export const MAX_SHELL_OUTPUT_BYTES = 32 * 1024;

export interface ShellRunInput {
  root: string;
  command: string;
  cwd?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  /**
   * When true, ask RTK to rewrite the command (for example
   * `git status` -> `rtk git status`) before it runs, provided the binary is
   * on PATH. Any failure falls back to the original command so a missing
   * tool never breaks the agent.
   */
  rtk?: boolean;
  /**
   * Restricted execution (settings `agent.sandbox`): env whitelist with
   * secret-looking variables stripped, HOME/TMPDIR redirected into the
   * workspace, best-effort network isolation, and post-run write-scope
   * detection. `true` = escape detection only; pass `allowedPaths` to also
   * flag writes outside the approved scope. See sandbox.ts for the honest
   * limits (writes outside the workspace are prevented where the platform
   * allows — Linux mount namespace/bwrap, macOS sandbox-exec — and only
   * detected on Windows; inside-workspace scope is always detection).
   */
  sandbox?: boolean | SandboxOptions;
}

export interface ShellSandboxReport {
  /** Isolation level actually achieved, never assumed. */
  networkIsolation: NetworkIsolation;
  /** Write-prevention level actually achieved ("none" = detection only). */
  filesystemIsolation: FilesystemIsolation;
  /** Credential-read masking level actually achieved. */
  readIsolation: ReadIsolation;
  /** Paths the command created/modified/deleted (bounded, sorted). */
  changedPaths: string[];
  /**
   * Writes outside `allowedPaths`, plus symlink escapes. Non-empty means
   * the command bypassed the write whitelist through the shell; consumers
   * (eko tool, deterministic checks) must treat the run as an error even
   * when the exit code is 0. Nothing was rolled back.
   */
  writeViolations: string[];
  /** True when the write scan hit its file bound (detection partial). */
  writeScanTruncated: boolean;
}

export interface ShellRunResult {
  command: string;
  cwd: string;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  timedOut: boolean;
  durationMs: number;
  /** Present only when sandbox mode was requested. */
  sandbox?: ShellSandboxReport;
}

export interface ShellAuditEntry {
  command: string;
  /** Command RTK produced for `command`, when compression was enabled. */
  rtkCommand?: string;
  cwd: string;
  exitCode?: number | null;
  durationMs?: number;
  timedOut?: boolean;
  truncated?: boolean;
  rejected?: string;
  /** True when restricted execution was requested for this call. */
  sandbox?: boolean;
  /** Isolation level actually achieved under sandbox mode. */
  networkIsolation?: NetworkIsolation;
  /** Write-prevention level actually achieved under sandbox mode. */
  filesystemIsolation?: FilesystemIsolation;
  /** Credential-read masking level actually achieved under sandbox mode. */
  readIsolation?: ReadIsolation;
  /** Write-scope violations detected after the command (sandbox mode). */
  writeViolations?: string[];
}

function shellWord(command: string): string {
  return command.trim().split(/\s+/)[0] ?? "";
}

const DENIED_COMMANDS = new Set([
  "sudo",
  "su",
  "doas",
  "shutdown",
  "reboot",
  "halt",
  "poweroff",
  "mkfs",
  "mount",
  "umount",
  "diskutil",
  "reg",
  "format",
]);

const DENIED_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  {
    pattern: /(?:^|[\s;&|])rm\s+(?:-[a-zA-Z]*[rf][a-zA-Z]*\s+)*\/\s*(?:$|[;&|])/,
    reason: "recursive deletion of the filesystem root",
  },
  {
    pattern: /\bgit\s+(?:reset\s+--hard|clean\s+-[a-zA-Z]*[fdx]|push\s+--force|push\s+-f)\b/,
    reason: "destructive Git history rewrite",
  },
  { pattern: /\bdd\s+[^\n]*\bof=/, reason: "raw disk writes" },
  { pattern: /:\(\)\s*\{/, reason: "fork bomb" },
  {
    pattern: /\b(?:curl|wget)\b[^\n|]*\|\s*(?:ba|z|da)?sh\b/,
    reason: "piping a remote script into a shell",
  },
];

/**
 * Validate a shell command before it reaches the OS. This is a guardrail, not
 * an OS sandbox: commands may only use project-relative paths, and obviously
 * destructive commands are rejected. Every attempt is audited.
 */
/**
 * Pure `echo`/`printf` output: every segment is echo/printf, with no
 * redirection, substitution, or variable/home expansion. Its arguments
 * are text being printed, not paths being accessed, so path-shaped
 * text (`echo "/tmp/x"`, `echo ../foo`) must not trip the path guards
 * below — that false positive failed implementation runs that were
 * only printing a marker. `echo $HOME`, `echo ~`, `echo $(...)` and
 * `echo hi > file` are not pure and keep every guard.
 */
function isPureEchoCommand(clean: string): boolean {
  if (/[><`$()]/.test(clean)) return false;
  if (/(^|\s)~(?=$|[/\s])/.test(clean)) return false;
  return clean
    .split(/\s*(?:&&|\|\||;|\|)\s*/)
    .every((segment) => /^(?:echo|printf)(?:\s|$)/.test(segment.trim()));
}

export function validateShellCommand(command: string, root: string, cwd?: string): string {
  const clean = command.trim();
  if (!clean) throw new Error("Command is required");
  if (clean.includes("\0") || /[\r\n]/.test(clean)) {
    throw new Error("Commands must be a single line");
  }
  const pureEcho = isPureEchoCommand(clean);
  if (!pureEcho && /(^|[\s"'=:(/])\.\.($|[/\s"')])/.test(clean)) {
    throw new Error("Parent-directory traversal is not allowed in shell commands");
  }
  if (!pureEcho && /(^|[\s"'=:(])\/(?!\/)/.test(clean)) {
    throw new Error("Absolute paths are not allowed in shell commands; use project-relative paths");
  }
  if (!pureEcho && /(^|[\s"'=:(])[A-Za-z]:[\\/]/.test(clean)) {
    throw new Error("Absolute paths are not allowed in shell commands; use project-relative paths");
  }
  if (
    !pureEcho &&
    (/(^|[\s"'=:(])~(?=$|[/\s"')])/.test(clean) ||
      /\$(?:\{HOME\}|HOME\b)|%USERPROFILE%/i.test(clean))
  ) {
    throw new Error("Home-directory shortcuts are not allowed in shell commands");
  }
  const first = shellWord(clean).replace(/^["']|["']$/g, "");
  if (DENIED_COMMANDS.has(first)) {
    throw new Error(`Command is not allowed: ${first}`);
  }
  for (const denied of DENIED_PATTERNS) {
    if (!pureEcho && denied.pattern.test(clean)) {
      throw new Error(`Command is not allowed: ${denied.reason}`);
    }
  }
  // Resolve and realpath the working directory so symlinks cannot escape root.
  // Canonicalize the deepest EXISTING ancestor and re-append the missing
  // suffix: comparing a lexical missing path (/var/folders/…/missing on
  // macOS) against the real root (/private/var/folders/…) misreports every
  // missing cwd under a symlinked root as an escape instead of not-exist,
  // and a missing leaf under a symlinked dir must still be judged by where
  // that symlink actually points.
  const folder = cwd?.trim() && cwd.trim() !== "." ? normalizeProjectPath(cwd) : "";
  const absolute = folder ? resolve(root, folder) : resolve(root);
  const realRoot = canonicalExistingPath(root);
  const suffix: string[] = [];
  let ancestor = absolute;
  while (!existsSync(ancestor) && dirname(ancestor) !== ancestor) {
    suffix.unshift(basename(ancestor));
    ancestor = dirname(ancestor);
  }
  const realFolder = join(
    existsSync(ancestor) ? canonicalExistingPath(ancestor) : ancestor,
    ...suffix,
  );
  const rel = relative(realRoot, realFolder);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error("Working directory must stay inside the project root");
  }
  if (!existsSync(realFolder)) {
    throw new Error(`Working directory does not exist: ${folder || "."}`);
  }
  return folder || ".";
}

export function auditShell(root: string, entry: ShellAuditEntry): void {
  try {
    const dir = join(root, ".jin", "cache");
    mkdirSync(dir, { recursive: true });
    appendFileSync(
      join(dir, "shell-audit.jsonl"),
      `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`,
      "utf8",
    );
  } catch {
    // Audit is best effort; a read-only cache must not break the agent.
  }
}

function appendCapped(current: { text: string; truncated: boolean }, chunk: string): void {
  if (current.truncated) return;
  const next = current.text + chunk;
  if (Buffer.byteLength(next, "utf8") <= MAX_SHELL_OUTPUT_BYTES) {
    current.text = next;
    return;
  }
  current.text = Buffer.from(next, "utf8").subarray(0, MAX_SHELL_OUTPUT_BYTES).toString("utf8");
  current.truncated = true;
}

/**
 * Kill a child and its whole tree, resolving when the kill has been
 * delivered (taskkill exited on Windows). Killing only the direct
 * child leaves grandchildren alive: on Windows a check script runs
 * cmd.exe -> npm -> node, and aborting used to kill cmd alone while
 * node kept the project directory locked (run 52750651583 EPERM).
 * POSIX callers must spawn detached so the child leads its own group.
 */
export function killProcessTree(child: ChildProcess): Promise<void> {
  return new Promise((resolveKill) => {
    try {
      if (process.platform === "win32") {
        if (!child.pid) {
          resolveKill();
          return;
        }
        const killer = spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], {
          stdio: "ignore",
          windowsHide: true,
        });
        killer.on("error", () => resolveKill());
        killer.on("close", () => resolveKill());
      } else if (child.pid) {
        process.kill(-child.pid, "SIGKILL");
        resolveKill();
      } else {
        resolveKill();
      }
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {
        /* already gone */
      }
      resolveKill();
    }
  });
}

function killTree(child: ChildProcess): void {
  void killProcessTree(child);
}

/**
 * Rewrite one command through RTK, then run the result through the same
 * guard. A rewrite that would escape the project, or that fails the guard for
 * any reason, is discarded and the original command runs unchanged.
 */
function approvedRtkRewrite(root: string, command: string, cwd: string): RtkRewrite | null {
  const rewritten = rewriteWithRtk(root, command);
  if (!rewritten) return null;
  try {
    validateShellCommand(rewritten.command, root, cwd);
  } catch {
    return null;
  }
  return rewritten;
}

/** Make sure the shell can find the same RTK binary that produced the rewrite. */
function shellEnv(rtk: RtkRewrite | null, sandboxRoot: string | null = null): NodeJS.ProcessEnv {
  const forced = {
    CI: "1",
    NO_COLOR: "1",
    FORCE_COLOR: "0",
    TERM: "dumb",
    GIT_PAGER: "cat",
    PAGER: "cat",
  };
  const env: NodeJS.ProcessEnv = sandboxRoot
    ? buildSandboxEnv(sandboxRoot, process.env, forced)
    : { ...process.env, ...forced, PATH: augmentToolchainPath(process.env.PATH) };
  if (!rtk) return env;
  // Prepend the RTK directory to the already toolchain-completed PATH
  // instead of replacing it: rebuilding from the raw inherited PATH
  // lost ~/.cargo/bin, so cargo stayed "not found" after installing
  // Rust whenever RTK rewrote the command.
  const basePath = env.PATH ?? env.Path;
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === "path") delete env[key];
  }
  env.PATH = rtkPathEnv(rtk.binary, basePath);
  return env;
}

export interface ShellInvocation {
  executable: string;
  args: string[];
  /**
   * True only for the Windows cmd.exe form: the command is pre-quoted for
   * `cmd /s /c "..."` and Node must pass the argument list verbatim.
   * Node's default CreateProcess quoting escapes embedded double quotes
   * with backslashes (`node -e \"...\"`), which cmd.exe does not
   * understand — the command then runs mangled (no output, wrong exit
   * code, writes never happen) instead of failing loudly. With /s, cmd
   * strips exactly the outer quote pair and preserves inner quotes.
   * Callers must apply this only when spawning `executable` directly;
   * a sandbox helper receiving the invocation as argv needs normal
   * quoting.
   */
  windowsVerbatimArguments: boolean;
}

/** Platform shell invocation for one command string. */
export function shellInvocation(
  command: string,
  platform: NodeJS.Platform = process.platform,
  comSpec: string | null | undefined = process.env.ComSpec,
): ShellInvocation {
  if (platform === "win32") {
    return {
      executable: comSpec || "cmd.exe",
      args: ["/d", "/s", "/c", `"${command}"`],
      windowsVerbatimArguments: true,
    };
  }
  return { executable: "/bin/sh", args: ["-c", command], windowsVerbatimArguments: false };
}

function quoteCmdToken(token: string): string {
  const escaped = token.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1");
  return `"${escaped}"`;
}

/**
 * Invocation for one executable + argv. On Windows a `.cmd`/`.bat`
 * shim (npm.cmd, pnpm.cmd, mvn.cmd…) cannot be spawned directly:
 * Node refuses batch files without a shell since the CVE-2024-27980
 * hardening (`spawn EINVAL`), and a bare name (`npx`, the typical
 * MCP config) is not resolved through PATHEXT by CreateProcess, so
 * it dies ENOENT. This resolves bare names and extensionless paths
 * against PATH+PATHEXT (relative PATH entries against `cwd`, the
 * directory the child will actually run in), routes batch shims
 * through `cmd /d /s /c` with every token pre-quoted and verbatim
 * argv exactly like {@link shellInvocation}, and passes real
 * executables and other platforms through unchanged.
 *
 * Batch routing fails closed on arguments cmd.exe cannot quote
 * safely: a `"` flips cmd's quote state and `%VAR%` expands even
 * inside double quotes, so an argument containing `"`, `%`, or a
 * newline (e.g. a hostile package.json script key) is rejected
 * instead of being "escaped" with CRT rules cmd does not honour.
 */
export function commandInvocation(
  executable: string,
  args: readonly string[],
  platform: NodeJS.Platform = process.platform,
  comSpec: string | null | undefined = process.env.ComSpec,
  env: Record<string, string | undefined> = process.env,
  exists: (path: string) => boolean = (path) => {
    try {
      return statSync(path).isFile();
    } catch {
      return false;
    }
  },
  cwd?: string,
): ShellInvocation {
  if (platform !== "win32") {
    return { executable, args: [...args], windowsVerbatimArguments: false };
  }
  const envValue = (name: string): string => {
    for (const [key, value] of Object.entries(env)) {
      if (key.toLowerCase() === name && value !== undefined) return value;
    }
    return "";
  };
  const pathExts = (envValue("pathext") || ".COM;.EXE;.BAT;.CMD")
    .split(";")
    .map((ext) => ext.trim().toLowerCase())
    .filter((ext) => /^\.[a-z0-9]+$/.test(ext));
  const isBatch = (name: string): boolean => /\.(?:cmd|bat)$/i.test(name);
  // A quoted command name ("C:\\Program Files\\npm.cmd") is config
  // spelling, not part of the path.
  const clean = executable.trim().replace(/^"([^"]*)"$/, "$1");
  const hasPath = /[\\/]/.test(clean);
  const hasExt = /\.[^\\/.]+$/.test(clean);

  let resolved: string | null = null;
  if (hasPath && !hasExt) {
    // Extensionless path: probe PATHEXT siblings (C:\\tools\\npm -> npm.cmd).
    for (const ext of pathExts) {
      if (exists(`${clean}${ext}`)) {
        resolved = `${clean}${ext}`;
        break;
      }
    }
  } else if (!hasPath && !hasExt) {
    // Bare name: PATH order wins, PATHEXT order within a directory,
    // matching cmd's own search. Relative entries (including ".")
    // resolve against the child's cwd, never Jin's process cwd —
    // resolving "." against the wrong directory collapses back to a
    // bare shim name and cmd sets %~dp0 to the caller's cwd, which
    // is the MODULE_NOT_FOUND of run 52727888730.
    outer: for (const dir of envValue("path").split(";")) {
      const entry = dir.trim().replace(/^"([^"]*)"$/, "$1");
      if (!entry) continue;
      const base = win32.isAbsolute(entry) ? entry : cwd ? win32.resolve(cwd, entry) : null;
      if (!base) continue;
      for (const ext of pathExts) {
        const candidate = win32.join(base, `${clean}${ext}`);
        if (exists(candidate)) {
          resolved = candidate;
          break outer;
        }
      }
    }
  } else if (!hasPath && isBatch(clean)) {
    // Explicit bare shim (npm.cmd): resolve to a full path so cmd
    // sets %~dp0 to the shim's real install directory; quoting the
    // bare name made %~dp0 the caller's cwd (run 52727888730).
    for (const dir of envValue("path").split(";")) {
      const entry = dir.trim().replace(/^"([^"]*)"$/, "$1");
      if (!entry) continue;
      const base = win32.isAbsolute(entry) ? entry : cwd ? win32.resolve(cwd, entry) : null;
      if (!base) continue;
      const candidate = win32.join(base, clean);
      if (exists(candidate)) {
        resolved = candidate;
        break;
      }
    }
  }

  const target = resolved ?? clean;
  if (!isBatch(target)) {
    return { executable: target, args: [...args], windowsVerbatimArguments: false };
  }
  for (const token of [target, ...args]) {
    if (/["%\r\n\0]/.test(token)) {
      throw new Error(
        `Refusing to run Windows batch shim ${clean}: argument contains a character cmd.exe cannot quote safely (" % or newline): ${JSON.stringify(token)}`,
      );
    }
  }
  // An unresolved bare shim stays unquoted so cmd's own PATH search
  // sets %~dp0 correctly; a resolved/path shim is quoted in full.
  const shimToken = /[\\/]/.test(target) ? quoteCmdToken(target) : target;
  const command = [shimToken, ...args.map(quoteCmdToken)].join(" ");
  return {
    executable: comSpec || "cmd.exe",
    args: ["/d", "/s", "/c", `"${command}"`],
    windowsVerbatimArguments: true,
  };
}

/**
 * Run one bounded command inside the project. Output is capped, timeouts kill
 * the whole process group, and every call is appended to
 * `.jin/cache/shell-audit.jsonl`.
 */
export async function runShell(input: ShellRunInput): Promise<ShellRunResult> {
  const started = Date.now();
  let cwd: string;
  try {
    cwd = validateShellCommand(input.command, input.root, input.cwd);
  } catch (error) {
    auditShell(input.root, {
      command: input.command,
      cwd: input.cwd ?? ".",
      rejected: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
  const timeoutMs = Math.max(
    1_000,
    Math.min(
      MAX_SHELL_TIMEOUT_MS,
      Number.isFinite(input.timeoutMs)
        ? Math.round(input.timeoutMs as number)
        : DEFAULT_SHELL_TIMEOUT_MS,
    ),
  );
  const absoluteCwd = cwd === "." ? input.root : resolve(input.root, cwd);
  const original = input.command.trim();
  const rtkRewrite = input.rtk === true ? approvedRtkRewrite(input.root, original, cwd) : null;
  const command = rtkRewrite?.command ?? original;
  const isWindows = process.platform === "win32";
  const invocation = shellInvocation(command);
  const baseExecutable = invocation.executable;
  const baseArgs = invocation.args;
  const sandboxOptions: SandboxOptions | null =
    input.sandbox === true ? {} : input.sandbox ? input.sandbox : null;
  const wrapped = sandboxOptions
    ? wrapSandboxedCommand(baseExecutable, baseArgs, input.root)
    : {
        executable: baseExecutable,
        args: baseArgs,
        networkIsolation: "none" as NetworkIsolation,
        filesystemIsolation: "none" as FilesystemIsolation,
        readIsolation: "none" as ReadIsolation,
      };
  // Snapshot before spawn so the post-run diff sees exactly this command's
  // writes (build-output dirs and .jin are excluded inside the snapshot).
  const writesBefore: WorkspaceWriteSnapshot | null = sandboxOptions
    ? snapshotWorkspaceWrites(input.root)
    : null;

  return new Promise<ShellRunResult>((resolvePromise) => {
    const stdout = { text: "", truncated: false };
    const stderr = { text: "", truncated: false };
    let timedOut = false;
    let settled = false;
    const child = spawn(wrapped.executable, wrapped.args, {
      cwd: absoluteCwd,
      env: shellEnv(rtkRewrite, sandboxOptions ? input.root : null),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      detached: !isWindows,
      // Verbatim only when cmd.exe is spawned directly; a sandbox helper
      // receiving the invocation as argv needs Node's normal quoting.
      windowsVerbatimArguments:
        invocation.windowsVerbatimArguments && wrapped.executable === baseExecutable,
    });
    const finish = async (exitCode: number | null): Promise<void> => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      input.signal?.removeEventListener("abort", onAbort);
      const durationMs = Date.now() - started;
      let sandboxReport: ShellSandboxReport | undefined;
      if (sandboxOptions && writesBefore) {
        const diff = diffWorkspaceWrites(
          input.root,
          writesBefore,
          snapshotWorkspaceWrites(input.root),
          sandboxOptions.allowedPaths,
        );
        sandboxReport = {
          networkIsolation: wrapped.networkIsolation,
          filesystemIsolation: wrapped.filesystemIsolation,
          readIsolation: wrapped.readIsolation,
          changedPaths: diff.changedPaths,
          writeViolations: diff.violations,
          writeScanTruncated: diff.truncated,
        };
      }
      auditShell(input.root, {
        command: original,
        ...(rtkRewrite ? { rtkCommand: rtkRewrite.command } : {}),
        cwd,
        exitCode,
        durationMs,
        timedOut,
        truncated: stdout.truncated || stderr.truncated,
        ...(sandboxReport
          ? {
              sandbox: true,
              networkIsolation: sandboxReport.networkIsolation,
              filesystemIsolation: sandboxReport.filesystemIsolation,
              readIsolation: sandboxReport.readIsolation,
              ...(sandboxReport.writeViolations.length > 0
                ? { writeViolations: sandboxReport.writeViolations }
                : {}),
            }
          : {}),
      });
      resolvePromise({
        command: original,
        cwd,
        exitCode,
        stdout: stdout.text,
        stderr: stderr.text,
        truncated: stdout.truncated || stderr.truncated,
        timedOut,
        durationMs,
        ...(sandboxReport ? { sandbox: sandboxReport } : {}),
      });
    };
    const onAbort = (): void => {
      timedOut = true;
      killTree(child);
      void finish(null);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
      void finish(null);
    }, timeoutMs);
    timer.unref?.();
    if (input.signal?.aborted) {
      onAbort();
      return;
    }
    input.signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout?.on("data", (chunk: Buffer) => appendCapped(stdout, chunk.toString("utf8")));
    child.stderr?.on("data", (chunk: Buffer) => appendCapped(stderr, chunk.toString("utf8")));
    child.on("error", (error) => {
      appendCapped(stderr, error.message);
      void finish(-1);
    });
    child.on("close", (code) => void finish(code));
  });
}

/** Format a shell result for a model tool response, keeping it compact. */
export function shellResultText(result: ShellRunResult): string {
  const header = [
    `$ ${result.command}`,
    `cwd: ${result.cwd}`,
    `exit: ${result.exitCode ?? "killed"}${result.timedOut ? " (timed out)" : ""}`,
    `${result.durationMs}ms${result.truncated ? " · output truncated" : ""}`,
  ].join("\n");
  const sandboxLines: string[] = [];
  if (result.sandbox) {
    sandboxLines.push(
      `sandbox: network isolation ${result.sandbox.networkIsolation} · ` +
        `filesystem isolation ${result.sandbox.filesystemIsolation} · ` +
        `read isolation ${result.sandbox.readIsolation}` +
        (result.sandbox.filesystemIsolation === "none"
          ? " (writes outside the workspace are detected, not prevented on this platform)"
          : " (writes outside the workspace are blocked read-only)") +
        (result.sandbox.writeScanTruncated ? " · write scan truncated (partial detection)" : ""),
    );
    if (result.sandbox.writeViolations.length > 0) {
      sandboxLines.push(
        `ERROR: shell wrote outside the approved paths: ${result.sandbox.writeViolations.join(", ")}. ` +
          `These writes bypassed the staged-edit whitelist, were not rolled back, and do not count as implementation edits. Use write_file/apply_patch inside the approved scope instead.`,
      );
    }
  }
  const body = [result.stdout.trim(), result.stderr.trim(), ...sandboxLines]
    .filter(Boolean)
    .join("\n");
  return body ? `${header}\n\n${body}` : header;
}
