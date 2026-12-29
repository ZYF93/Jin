/**
 * Multi-window / multi-project session registry (batch 18).
 *
 * Each window owns at most one project session; each project root is open
 * in at most one window (re-opening it focuses that window instead of
 * creating a second session over the same WAL/index — two sessions on one
 * project would double-write the ledger and fight over index.db).
 * Sessions in different windows run fully in parallel: the registry only
 * routes ownership, it never serializes work between projects.
 *
 * Generic over the session type so the routing rules are unit-testable
 * without Electron; main.ts binds it to BrowserWindow + ProjectSession.
 */

export interface RegistrySession {
  readonly root: string;
  close(): void;
}

export class WindowSessionRegistry<S extends RegistrySession> {
  private readonly byWindow = new Map<number, S>();
  private readonly windowByRoot = new Map<string, number>();

  /** Session owned by a window, if any. */
  sessionForWindow(windowId: number): S | null {
    return this.byWindow.get(windowId) ?? null;
  }

  /** Window that already has this project open, if any. */
  windowForRoot(root: string): number | null {
    return this.windowByRoot.get(root) ?? null;
  }

  get size(): number {
    return this.byWindow.size;
  }

  sessions(): S[] {
    return [...this.byWindow.values()];
  }

  windowIds(): number[] {
    return [...this.byWindow.keys()];
  }

  /**
   * Attach a session to a window, replacing (and closing) whatever that
   * window held before. Returns the replaced session, already closed.
   * Throws if another window already owns the same root — callers must
   * focus that window instead (see windowForRoot).
   */
  attach(windowId: number, session: S): S | null {
    const owner = this.windowByRoot.get(session.root);
    if (owner !== undefined && owner !== windowId) {
      throw new Error(
        `Project ${session.root} is already open in window ${owner}; focus it instead of opening a second session.`,
      );
    }
    const previous = this.byWindow.get(windowId) ?? null;
    if (previous && previous !== session) {
      this.windowByRoot.delete(previous.root);
      previous.close();
    }
    this.byWindow.set(windowId, session);
    this.windowByRoot.set(session.root, windowId);
    return previous === session ? null : previous;
  }

  /** Detach and close a window's session (close project / window closed). */
  detach(windowId: number): S | null {
    const session = this.byWindow.get(windowId) ?? null;
    if (!session) return null;
    this.byWindow.delete(windowId);
    if (this.windowByRoot.get(session.root) === windowId) {
      this.windowByRoot.delete(session.root);
    }
    session.close();
    return session;
  }

  /** Detach without closing (failed init rollback reattaches the old one). */
  release(windowId: number): S | null {
    const session = this.byWindow.get(windowId) ?? null;
    if (!session) return null;
    this.byWindow.delete(windowId);
    if (this.windowByRoot.get(session.root) === windowId) {
      this.windowByRoot.delete(session.root);
    }
    return session;
  }

  closeAll(): void {
    // detach() mutates the map; drain one entry at a time.
    while (this.byWindow.size > 0) {
      const first = this.byWindow.keys().next();
      if (first.done) break;
      this.detach(first.value);
    }
  }
}
