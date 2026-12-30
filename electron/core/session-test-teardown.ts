import { rmSync } from "node:fs";

/**
 * Teardown helpers for session tests that build real sessions / databases
 * over a temp project directory.
 *
 * Windows deletes are the constraint: a directory cannot be removed while
 * any handle inside it is open, and several handles outlive the test body
 * even after the owning call returns —
 * - an open SQLite handle (app db, project index) locks its file;
 * - the bundled TypeScript LSP child runs with cwd = project root and its
 *   close() is fire-and-forget (shutdown/exit, kill after 250ms), so the
 *   child can still hold the directory when the scan has already returned;
 * - scan/RAG worker threads are terminate()d without being awaited;
 * - fire-and-forget RAG updates may still be reading project files.
 *
 * So tests must close everything they created BEFORE removing the temp
 * tree, and the removal retry window must outlast a slow child-process
 * exit on a loaded Windows runner. rmSync's retryDelay is a growing
 * backoff, so the win32 budget below spans seconds while still succeeding
 * as soon as the last handle is released; other platforms keep the short
 * budget (open files do not block unlink there).
 */
export function removeTempDir(path: string): void {
  rmSync(path, {
    recursive: true,
    force: true,
    maxRetries: process.platform === "win32" ? 30 : 5,
    retryDelay: process.platform === "win32" ? 200 : 100,
  });
}

/**
 * Tracks sessions/databases a test created so afterEach can close them all
 * (in reverse creation order) before the temp tree is removed. Closing is
 * best-effort per item: one failing close must not skip the rest, and
 * items a test already closed itself are closed again harmlessly
 * (ProjectSession.close() is idempotent; closeAppDatabase on an already
 * closed handle throws and is swallowed here).
 */
export class TeardownTracker {
  private readonly closers: Array<() => void> = [];

  /** Track anything with a close() method (ProjectSession, …). */
  track<T extends { close(): void }>(item: T): T {
    this.closers.push(() => item.close());
    return item;
  }

  /** Track a bare closer (e.g. closeAppDatabase(app)). */
  trackClose(close: () => void): void {
    this.closers.push(close);
  }

  closeAll(): void {
    for (const close of this.closers.splice(0).reverse()) {
      try {
        close();
      } catch {
        // best effort: teardown must reach the temp-dir removal
      }
    }
  }
}
