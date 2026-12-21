import { existsSync, mkdirSync, renameSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

/**
 * Corrupt-database recovery shared by the app database (`jin.db`, dead-end
 * audit item 4) and the project index cache (`.jin/cache/index.db`, item 6).
 *
 * A database file that cannot be opened/initialized is renamed aside as
 * `<name>.corrupt-<timestamp>` — preserved, never silently deleted or
 * overwritten — together with its WAL sidecars, and a fresh database is
 * created in its place. The caller is told where the bad file went so the
 * user can be informed. Shape anomalies (a directory where the file belongs)
 * and unrecoverable failures throw a descriptive error naming the path and
 * the remedy instead of a bare SQLite/errno message.
 */

export interface RecoveredDatabase {
  db: DatabaseSync;
  /** Where the corrupt file was preserved, when recovery happened. */
  recoveredFrom?: string;
  /** Original open failure that triggered recovery, for the user message. */
  recoveryError?: string;
}

function corruptName(path: string): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  let candidate = `${path}.corrupt-${stamp}`;
  let counter = 1;
  while (existsSync(candidate)) {
    counter += 1;
    candidate = `${path}.corrupt-${stamp}-${counter}`;
  }
  return candidate;
}

/** Rename a corrupt database (plus -wal/-shm/-journal sidecars) aside. */
export function quarantineCorruptDatabase(path: string): string {
  const backup = corruptName(path);
  renameSync(path, backup);
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    const sidecar = `${path}${suffix}`;
    if (existsSync(sidecar)) {
      try {
        renameSync(sidecar, `${backup}${suffix}`);
      } catch {
        // Sidecar preservation is best-effort; the main file is safe.
      }
    }
  }
  return backup;
}

function openOnce(path: string, initialize: (db: DatabaseSync) => void): DatabaseSync {
  const db = new DatabaseSync(path);
  try {
    initialize(db);
    // Force a read of the schema: a garbage file can survive construction
    // and only fail on first use, which must still count as corrupt here.
    db.prepare("SELECT name FROM sqlite_master LIMIT 1").get();
    return db;
  } catch (error) {
    try {
      db.close();
    } catch {
      // Already unusable.
    }
    throw error;
  }
}

/**
 * Open a SQLite database, quarantining and recreating it once if the
 * existing file is corrupt/unreadable. `label` names the database in error
 * messages (e.g. "Jin app database").
 */
export function openDatabaseWithRecovery(
  path: string,
  label: string,
  initialize: (db: DatabaseSync) => void,
): RecoveredDatabase {
  try {
    mkdirSync(dirname(path), { recursive: true });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      `${label} cannot be created: the directory ${dirname(path)} is not usable (${detail}). ` +
        `Check that it exists as a directory and is writable, then restart Jin.`,
    );
  }
  if (existsSync(path) && !statSync(path).isFile()) {
    throw new Error(
      `${label} cannot be opened: ${path} must be a file but is a directory or special file. ` +
        `Move or rename it aside (Jin will not delete it), then restart Jin.`,
    );
  }
  try {
    return { db: openOnce(path, initialize) };
  } catch (firstError) {
    const detail = firstError instanceof Error ? firstError.message : String(firstError);
    if (!existsSync(path)) {
      throw new Error(
        `${label} cannot be created at ${path} (${detail}). ` +
          `Check the directory permissions, then restart Jin.`,
      );
    }
    let backup: string;
    try {
      backup = quarantineCorruptDatabase(path);
    } catch (renameError) {
      const renameDetail = renameError instanceof Error ? renameError.message : String(renameError);
      throw new Error(
        `${label} at ${path} could not be opened (${detail}) and Jin could not move it aside (${renameDetail}). ` +
          `Check the file and directory permissions, or move the file yourself, then restart Jin.`,
      );
    }
    try {
      return { db: openOnce(path, initialize), recoveredFrom: backup, recoveryError: detail };
    } catch (secondError) {
      const secondDetail = secondError instanceof Error ? secondError.message : String(secondError);
      throw new Error(
        `${label} at ${path} was corrupt and was preserved as ${backup}, but a fresh database ` +
          `could not be created (${secondDetail}). Check the directory permissions, then restart Jin.`,
      );
    }
  }
}
