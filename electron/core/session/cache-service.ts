import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cachePath } from "../project/config";
import {
  readArchProgressWithStatus,
  writeArchProgress,
  type ArchProgressState,
} from "../scan/arch-progress";
import { nowIso } from "./session-helpers";
/**
 * Session cache service (D41 small-step split from session.ts):
 * empty-project marker + architecture-progress checkpoint persistence,
 * with notice deduplication. Behaviour identical to the inlined code;
 * user-visible text is produced by the injected notice callback so
 * i18n/message plumbing stays in the session.
 */
export type CacheNotice =
  | { kind: "empty-project-persist-failed"; message: string }
  | { kind: "arch-progress-discarded"; reason: string; detail: string }
  | { kind: "arch-progress-write-failed"; message: string };
export class SessionCacheService {
  private readonly notices = new Set<string>();
  constructor(
    private readonly root: string,
    private readonly notify: (notice: CacheNotice) => void,
  ) {}
  private emptyProjectMarkerPath(): string {
    return join(cachePath(this.root), "empty-project.json");
  }
  hasEmptyProjectMarker(): boolean {
    // L13: existence alone unlocked chat — a directory or corrupt file
    // at the marker path counted. Require a regular file with the
    // version-1 shape we write.
    try {
      const path = this.emptyProjectMarkerPath();
      if (!statSync(path).isFile()) return false;
      const parsed = JSON.parse(readFileSync(path, "utf8")) as { version?: unknown };
      return parsed.version === 1;
    } catch {
      return false;
    }
  }
  /**
   * Persist the empty-project unlock so a restart does not re-lock chat
   * behind a first scan. Failure is announced, never silent.
   */
  persistEmptyProjectMarker(): void {
    if (this.hasEmptyProjectMarker()) return;
    try {
      mkdirSync(cachePath(this.root), { recursive: true });
      const target = this.emptyProjectMarkerPath();
      const temp = `${target}.${process.pid}.tmp`;
      writeFileSync(
        temp,
        `${JSON.stringify({ version: 1, unlockedAt: nowIso() }, null, 2)}\n`,
        "utf8",
      );
      renameSync(temp, target);
    } catch (error) {
      this.notify({
        kind: "empty-project-persist-failed",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
  /** Checkpoint read that surfaces a discarded resume state instead of silence. */
  readCheckpoint(): ArchProgressState {
    const read = readArchProgressWithStatus(cachePath(this.root), this.root);
    if (read.discarded) {
      const key = `${read.discarded.reason}:${read.discarded.detail}`;
      if (!this.notices.has(key)) {
        this.notices.add(key);
        this.notify({
          kind: "arch-progress-discarded",
          reason: read.discarded.reason,
          detail: read.discarded.detail,
        });
      }
    }
    return read.state;
  }
  /** Checkpoint write that degrades to a warning instead of killing the design. */
  writeCheckpoint(
    nodes: Parameters<typeof writeArchProgress>[2],
    extra: Parameters<typeof writeArchProgress>[3],
  ): void {
    try {
      writeArchProgress(cachePath(this.root), this.root, nodes, extra);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const key = `write:${message}`;
      if (!this.notices.has(key)) {
        this.notices.add(key);
        this.notify({ kind: "arch-progress-write-failed", message });
      }
    }
  }
}
