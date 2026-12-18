import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { cp, lstat, rm, symlink } from "node:fs/promises";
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
        const first = relative.split(/[\\/]/, 1)[0] ?? "";
        return !COPY_EXCLUDES.has(first);
      },
    });
    signal?.throwIfAborted();
    const modules = join(source, "node_modules");
    if (existsSync(modules)) {
      await symlink(
        modules,
        join(workspace, "node_modules"),
        process.platform === "win32" ? "junction" : "dir",
      );
    }
    return workspace;
  } catch (error) {
    await rm(parent, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

/** Async for the same reason: deleting a whole tree must not block main. */
export async function disposeImplementationWorkspace(workspace: string): Promise<void> {
  await rm(join(workspace, ".."), { recursive: true, force: true });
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

function removeStaleLock(lockPath: string): void {
  try {
    const raw = readFileSync(lockPath, "utf8");
    const owner = JSON.parse(raw) as { pid?: unknown };
    if (typeof owner.pid === "number" && Number.isInteger(owner.pid)) {
      try {
        process.kill(owner.pid, 0);
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") return;
      }
    } else if (Date.now() - statSync(lockPath).mtimeMs < 120_000) {
      return;
    }
    unlinkSync(lockPath);
  } catch {
    // Another process may have removed the stale lock while it was inspected.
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
): Promise<T> {
  const cache = join(projectRoot, ".jin", "cache");
  mkdirSync(cache, { recursive: true });
  const lockPath = join(cache, "implementation-write.lock");
  const token = `${process.pid}:${Date.now()}:${Math.random().toString(36).slice(2)}`;
  const deadline = Date.now() + 120_000;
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
        throw new Error("Timed out waiting for another implementation to finish integrating.");
      }
      await wait(100, signal);
    }
  }
  closeSync(descriptor);
  try {
    if (signal.aborted) throw new Error("Implementation cancelled");
    return await operation();
  } finally {
    try {
      const lock = JSON.parse(readFileSync(lockPath, "utf8")) as { token?: string };
      if (lock.token === token) unlinkSync(lockPath);
    } catch {
      // A stale or externally removed lock needs no cleanup.
    }
  }
}
