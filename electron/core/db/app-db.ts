import type { DatabaseSync } from "node:sqlite";
import { openDatabaseWithRecovery } from "./recover";

export const APP_SCHEMA_VERSION = 1;

export interface AppDatabase {
  path: string;
  db: DatabaseSync;
  /** Set when a corrupt jin.db was preserved aside and rebuilt at open. */
  recoveredFrom?: string;
  recoveryError?: string;
}

/**
 * `node:sqlite` `DatabaseSync` instances throw `ERR_INVALID_STATE` ("database is
 * not open") on every operation once `close()` has run. The app database is
 * closed on quit, but a late IPC call (e.g. a project open racing the quit
 * path) can still reach it. Rather than surface that as an opaque handler
 * error, transparently reopen from the stored path so the call self-heals.
 * The reopened instance is written back onto `app` so every holder of the
 * same `AppDatabase` object sees it.
 */
function ensureOpen(app: AppDatabase): DatabaseSync {
  try {
    // A prepared-then-immediately-executed query is the cheapest liveness probe.
    // When the handle is closed this throws `ERR_INVALID_STATE` and we reopen.
    app.db.prepare("SELECT 1").get();
    return app.db;
  } catch {
    const reopened = openAppDatabase(app.path);
    app.db = reopened.db;
    if (reopened.recoveredFrom) {
      app.recoveredFrom = reopened.recoveredFrom;
      app.recoveryError = reopened.recoveryError;
      console.error(
        `Jin app database was corrupt and was preserved as ${reopened.recoveredFrom}; a fresh database was created.`,
      );
    }
    return reopened.db;
  }
}

function withDb<T>(app: AppDatabase, run: (db: DatabaseSync) => T): T {
  return run(ensureOpen(app));
}

export interface RecentProject {
  path: string;
  name: string;
  lastOpenedAt: string;
}

/**
 * Application-level data lives in Electron userData, never in the project.
 * The caller supplies the path so this module is testable without Electron.
 */
export function openAppDatabase(path: string): AppDatabase {
  // A corrupt/unwritable jin.db must not dead-end startup with no window:
  // the bad file is preserved as jin.db.corrupt-<ts> and rebuilt, and the
  // caller (main) tells the user. Unrecoverable shapes throw descriptively.
  const opened = openDatabaseWithRecovery(path, "Jin app database (jin.db)", (db) => {
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA synchronous = NORMAL;");
    db.exec(`
    CREATE TABLE IF NOT EXISTS app_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS recent_projects (
      path TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      last_opened_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    `);
    db.prepare("INSERT OR IGNORE INTO app_meta(key, value) VALUES('schema_version', ?)").run(
      String(APP_SCHEMA_VERSION),
    );
  });
  return {
    path,
    db: opened.db,
    ...(opened.recoveredFrom
      ? { recoveredFrom: opened.recoveredFrom, recoveryError: opened.recoveryError }
      : {}),
  };
}

export function closeAppDatabase(app: AppDatabase): void {
  app.db.close();
}

export function recordRecentProject(
  app: AppDatabase,
  project: { path: string; name: string; lastOpenedAt?: string },
): void {
  withDb(app, (db) =>
    db
      .prepare(
        `INSERT INTO recent_projects(path, name, last_opened_at)
         VALUES(?, ?, ?)
         ON CONFLICT(path) DO UPDATE SET
           name = excluded.name,
           last_opened_at = excluded.last_opened_at`,
      )
      .run(project.path, project.name, project.lastOpenedAt ?? new Date().toISOString()),
  );
}

export function listRecentProjects(app: AppDatabase, limit = 10): RecentProject[] {
  const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)));
  const rows = withDb(app, (db) =>
    db
      .prepare(
        `SELECT path, name, last_opened_at
           FROM recent_projects
           ORDER BY last_opened_at DESC
           LIMIT ?`,
      )
      .all(safeLimit),
  ) as unknown as Array<{
    path: string;
    name: string;
    last_opened_at: string;
  }>;
  return rows.map((row) => ({
    path: row.path,
    name: row.name,
    lastOpenedAt: row.last_opened_at,
  }));
}

export function removeRecentProject(app: AppDatabase, path: string): void {
  withDb(app, (db) => db.prepare("DELETE FROM recent_projects WHERE path = ?").run(path));
}

export function getSetting(app: AppDatabase, key: string): string | null {
  const row = withDb(app, (db) =>
    db.prepare("SELECT value FROM settings WHERE key = ?").get(key),
  ) as unknown as { value: string } | undefined;
  return row?.value ?? null;
}

export function setSetting(app: AppDatabase, key: string, value: string): void {
  withDb(app, (db) =>
    db
      .prepare(
        `INSERT INTO settings(key, value) VALUES(?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run(key, value),
  );
}

export function deleteSetting(app: AppDatabase, key: string): void {
  withDb(app, (db) => db.prepare("DELETE FROM settings WHERE key = ?").run(key));
}
