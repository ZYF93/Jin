import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  statSync,
  utimesSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { cp, lstat, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import type { StagedFileEdit } from "./file-transaction";

const COPY_EXCLUDES = new Set([
  ".git",
  ".jin",
  "node_modules",
  "dist",
  "dist-electron",
  "release",
  "coverage",
  ".turbo",
  ".next",
  ".vite",
  "target",
  "build",
  "out",
]);

/** Output-dir names that can also be genuine source directories. */
const AMBIGUOUS_OUTPUT_DIRS = new Set(["build", "out", "release", "target"]);

/**
 * Create a private source snapshot for one implementation run.
 *
 * Async on purpose (big-change 19): the old cpSync copied the whole tree
 * on the main-process thread, so a large repo froze the UI and Stop could
 * not even be processed until the copy finished. fs.promises.cp runs on
 * the libuv thread pool and takes the operation's AbortSignal, so the
 * copy is cancellable like every other implementation stage. The filter
 * rules are unchanged: no symlinks, no VCS/ledger/build directories.
 */
export async function createImplementationWorkspace(
  projectRoot: string,
  signal?: AbortSignal,
): Promise<string> {
  const source = resolve(projectRoot);
  const parent = mkdtempSync(join(tmpdir(), "jin-agent-"));
  const workspace = join(parent, basename(source));
  try {
    // fs.cp does not reliably reject a pre-aborted signal on small trees.
    signal?.throwIfAborted();
    await cp(source, workspace, {
      recursive: true,
      dereference: false,
      ...(signal ? { signal } : {}),
      filter: async (path) => {
        if (path === source) return true;
        try {
          if ((await lstat(path)).isSymbolicLink()) return false;
        } catch {
          return false;
        }
        const relative = path.slice(source.length).replace(/^[\\/]+/, "");
        const segments = relative.split(/[\\/]/).filter(Boolean);
        // Build/VCS/ledger output is excluded at ANY depth, not just the
        // root: a nested package's stale dist/coverage copied into the
        // workspace would be served/scanned as if the new code had just
        // produced it (frontend verify, bundle budgets and the coverage
        // gate all read build output from the workspace). Unambiguous
        // output names (dist, coverage, .next, …) are excluded wherever
        // they appear; ambiguous ones (build/out/release/target, which
        // can be real source directories) only at a package root — the
        // project root or a directory holding a package.json.
        // node_modules likewise: a nested package's copy is huge and
        // pnpm's internal relative symlinks are dropped by the symlink
        // filter above, leaving a broken tree; every package's
        // node_modules is symlinked back below instead.
        for (let index = 0; index < segments.length; index += 1) {
          const segment = segments[index]!;
          if (!COPY_EXCLUDES.has(segment)) continue;
          if (!AMBIGUOUS_OUTPUT_DIRS.has(segment) || index === 0) return false;
          const parent = join(source, ...segments.slice(0, index));
          if (existsSync(join(parent, "package.json"))) return false;
        }
        return true;
      },
    });
    signal?.throwIfAborted();
    await linkPackageNodeModules(source, workspace, signal);
    return workspace;
  } catch (error) {
    await rm(parent, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(
      () => undefined,
    );
    throw error;
  }
}

/**
 * Symlink every package's node_modules from the real project into the
 * isolated workspace: the root package plus each nested workspace package
 * (any directory holding a package.json, depth-capped). Without the nested
 * links, a monorepo package's build/test in isolation cannot resolve its
 * dependencies — or resolves the root's hoisted copies and verifies the
 * wrong tree. Linking the directory itself (not its entries) keeps pnpm's
 * relative symlinks inside it resolving against the real location.
 */
async function linkPackageNodeModules(
  source: string,
  workspace: string,
  signal?: AbortSignal,
): Promise<void> {
  const packageDirs: string[] = [""];
  const walk = async (relative: string, depth: number): Promise<void> => {
    if (depth >= 4) return;
    let entries;
    try {
      entries = await readdir(join(source, relative), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || COPY_EXCLUDES.has(entry.name) || entry.name.startsWith(".")) {
        continue;
      }
      const child = relative ? join(relative, entry.name) : entry.name;
      if (existsSync(join(source, child, "package.json"))) packageDirs.push(child);
      await walk(child, depth + 1);
    }
  };
  await walk("", 0);
  for (const dir of packageDirs) {
    signal?.throwIfAborted();
    const modules = join(source, dir, "node_modules");
    const target = join(workspace, dir, "node_modules");
    if (!existsSync(modules) || existsSync(target)) continue;
    if (!existsSync(join(workspace, dir))) continue;
    await symlink(modules, target, process.platform === "win32" ? "junction" : "dir");
  }
}

/** Async for the same reason: deleting a whole tree must not block main. */
export async function disposeImplementationWorkspace(workspace: string): Promise<void> {
  await rm(join(workspace, ".."), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

function wait(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolveWait, reject) => {
    if (signal?.aborted) {
      reject(new Error("Implementation cancelled"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolveWait();
    }, ms);
    const abort = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      reject(new Error("Implementation cancelled"));
    };
    signal?.addEventListener("abort", abort, { once: true });
  });
}

const LOCK_STALE_MS = 120_000;
const LOCK_CORRUPT_STALE_MS = 30_000;

interface LockOwner {
  pid: number | null;
  corrupt: boolean;
  ageMs: number;
}

function readLockOwner(lockPath: string): LockOwner | null {
  try {
    const ageMs = Date.now() - statSync(lockPath).mtimeMs;
    try {
      const owner = JSON.parse(readFileSync(lockPath, "utf8")) as { pid?: unknown };
      return {
        pid: typeof owner.pid === "number" && Number.isInteger(owner.pid) ? owner.pid : null,
        corrupt: false,
        ageMs,
      };
    } catch {
      return { pid: null, corrupt: true, ageMs };
    }
  } catch {
    return null;
  }
}

/**
 * Stale-lock clearing (P2 audit). The holder heartbeats the lock mtime, so
 * age is the liveness signal: a lock untouched for LOCK_STALE_MS is stale
 * even when its pid is alive (pid reuse after a crash used to block the
 * full deadline, then error without naming path or pid). A corrupt lock
 * (crash mid-write) clears after a shorter grace period. A fresh lock with
 * a live pid is never touched.
 */
function removeStaleLock(lockPath: string): void {
  const owner = readLockOwner(lockPath);
  if (!owner) return;
  const stale = owner.corrupt
    ? owner.ageMs >= LOCK_CORRUPT_STALE_MS
    : owner.ageMs >= LOCK_STALE_MS || (owner.pid !== null && !pidAlive(owner.pid));
  if (!stale) return;
  try {
    unlinkSync(lockPath);
  } catch {
    // Another process may have removed it while it was inspected.
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // ESRCH = gone; EPERM = alive but not ours.
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

export function assertIntegrationBaselines(
  edits: readonly StagedFileEdit[],
  readCurrent: (edit: StagedFileEdit) => { exists: boolean; content: string },
): void {
  for (const edit of edits) {
    const current = readCurrent(edit);
    if (current.exists !== edit.originalExists || current.content !== edit.originalContent) {
      throw new Error(
        `Implementation conflict: ${edit.path} changed while the agent was working. Retry against the latest source.`,
      );
    }
  }
}

/** Serialize the short final integration phase across sessions/processes. */
export async function withProjectWriteLock<T>(
  projectRoot: string,
  signal: AbortSignal,
  operation: () => T | Promise<T>,
  options: { timeoutMs?: number } = {},
): Promise<T> {
  const cache = join(projectRoot, ".jin", "cache");
  mkdirSync(cache, { recursive: true });
  const lockPath = join(cache, "implementation-write.lock");
  const token = `${process.pid}:${Date.now()}:${Math.random().toString(36).slice(2)}`;
  const deadline = Date.now() + (options.timeoutMs ?? LOCK_STALE_MS);
  let descriptor: number | null = null;
  while (descriptor === null) {
    if (signal.aborted) throw new Error("Implementation cancelled");
    try {
      const acquired = openSync(lockPath, "wx", 0o600);
      try {
        writeFileSync(acquired, JSON.stringify({ token, pid: process.pid }));
        descriptor = acquired;
      } catch (error) {
        closeSync(acquired);
        unlinkSync(lockPath);
        throw error;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      removeStaleLock(lockPath);
      if (Date.now() >= deadline) {
        const owner = readLockOwner(lockPath);
        throw new Error(
          `Timed out waiting for another implementation to finish integrating. ` +
            `Write lock: ${lockPath}` +
            (owner?.pid
              ? `, held by pid ${owner.pid}`
              : owner?.corrupt
                ? ", lock file is corrupt"
                : "") +
            (owner ? `, untouched for ${Math.round(owner.ageMs / 1000)}s` : "") +
            `. If no other Jin process is integrating this project, delete that lock file and retry.`,
        );
      }
      await wait(100, signal);
    }
  }
  closeSync(descriptor);
  // Heartbeat: a long integration must not look stale (and be stolen).
  const heartbeat = setInterval(() => {
    try {
      const now = new Date();
      utimesSync(lockPath, now, now);
    } catch {
      // Lock removed externally; cleanup below handles the rest.
    }
  }, 30_000);
  heartbeat.unref?.();
  try {
    if (signal.aborted) throw new Error("Implementation cancelled");
    return await operation();
  } finally {
    clearInterval(heartbeat);
    try {
      const lock = JSON.parse(readFileSync(lockPath, "utf8")) as { token?: string };
      if (lock.token === token) unlinkSync(lockPath);
    } catch {
      // A stale or externally removed lock needs no cleanup.
    }
  }
}
