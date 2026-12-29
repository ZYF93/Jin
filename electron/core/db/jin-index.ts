import { existsSync, readdirSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type {
  FoldResult,
  WalConflict,
  WalConflictCode,
  WalRecord,
} from "../../../shared/ledger/types";
import { foldWal } from "../wal/fold";
import { loadWal } from "../wal/io";
import { cachePath, walPath } from "../project/config";
import {
  materializeSnapshot,
  openSqliteWithRecovery,
  readIndexMeta,
  type IndexMeta,
} from "./schema";

const FATAL_CODES: ReadonlySet<WalConflictCode> = new Set<WalConflictCode>([
  "duplicate-id",
  "missing-parent",
  "cycle",
]);

function fatalConflicts(conflicts: readonly WalConflict[]): WalConflict[] {
  return conflicts.filter((conflict) => FATAL_CODES.has(conflict.code));
}

/**
 * The project-local materialized index. It owns no authority: if deleted, the
 * next `rebuildFromWal` recreates it.
 */
export class JinIndex {
  readonly root: string;
  readonly path: string;
  db: DatabaseSync;
  /** Set when a corrupt index.db was quarantined aside and rebuilt empty. */
  readonly recoveredFrom?: string;
  readonly recoveryError?: string;

  constructor(root: string) {
    this.root = root;
    this.path = join(cachePath(root), "index.db");
    const opened = openSqliteWithRecovery(this.path);
    this.db = opened.db;
    this.recoveredFrom = opened.recoveredFrom;
    this.recoveryError = opened.recoveryError;
  }

  /**
   * Delete the index database files (including quarantined corrupt copies —
   * clearing cache is the user's explicit choice) and reopen a fresh empty
   * index. Returns the removed file names. Callers must rebind anything
   * holding the old `db` handle and rebuild from the WAL.
   */
  clearAndReopen(): string[] {
    const removed: string[] = [];
    try {
      this.db.close();
    } catch {
      // Already closed; still delete and reopen.
    }
    const dir = dirname(this.path);
    const base = basename(this.path);
    const names = existsSync(dir)
      ? readdirSync(dir).filter(
          (name) =>
            name === base || name.startsWith(`${base}-`) || name.startsWith(`${base}.corrupt-`),
        )
      : [];
    for (const name of names) {
      rmSync(join(dir, name), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      removed.push(name);
    }
    this.db = openSqliteWithRecovery(this.path).db;
    return removed;
  }

  rebuild(records: readonly WalRecord[]): FoldResult {
    const result = foldWal(records);
    const fatal = fatalConflicts(result.conflicts);
    if (fatal.length > 0) {
      throw new Error(
        `Cannot index a corrupt WAL: ${fatal.map((conflict) => conflict.message).join("; ")}`,
      );
    }
    materializeSnapshot(this.db, result.snapshot);
    return result;
  }

  rebuildFromWal(path = walPath(this.root)): FoldResult {
    const loaded = loadWal(path);
    if (loaded.errors.length > 0) {
      throw new Error(
        `Cannot index WAL: ${loaded.errors
          .map((error) => `line ${error.line}: ${error.message}`)
          .join("; ")}`,
      );
    }
    return this.rebuild(loaded.records);
  }

  /**
   * Coarse refresh after append/pull. It skips unchanged files; when the log
   * changed it folds once and rewrites the materialized tables in one
   * transaction. Record-level apply belongs to the file-watcher milestone.
   */
  refreshFromWal(path = walPath(this.root)): FoldResult | null {
    const loaded = loadWal(path);
    if (loaded.errors.length > 0) {
      throw new Error(
        `Cannot refresh WAL: ${loaded.errors
          .map((error) => `line ${error.line}: ${error.message}`)
          .join("; ")}`,
      );
    }
    const last = loaded.records[loaded.records.length - 1]?.id ?? null;
    const meta = this.meta();
    if (meta.recordCount === loaded.records.length && meta.lastRecordId === last) {
      return null;
    }
    return this.rebuild(loaded.records);
  }

  meta(): IndexMeta {
    return readIndexMeta(this.db);
  }

  close(): void {
    this.db.close();
  }
}

export function openJinIndex(root: string): JinIndex {
  return new JinIndex(root);
}
