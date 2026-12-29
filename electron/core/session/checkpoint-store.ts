import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { backupCorruptFile } from "../corrupt-backup";

/**
 * Persistence for pre-implementation Git checkpoints (B batch, item 5).
 * A checkpoint hash used to live only in the session's memory: after a
 * restart or project switch, undo/rollback found no checkpoint and the
 * implemented code could no longer be rolled back even though the dangling
 * stash commit still existed in the repository. Entries now land in
 * `.jin/cache/checkpoints.json`, next to retained.json (the cache dir is
 * gitignored, so hashes stay local to this machine — a teammate pulling
 * the WAL does not inherit someone else's checkpoint objects, which would
 * not exist in their clone anyway).
 *
 * The file is a cache, never a ledger: the WAL decides whether an entry
 * is still alive. On load, entries whose version is cancelled / rolled
 * back / rejected / missing are discarded (never resurrected), as are
 * expired and over-count ones; the session announces every discard.
 * Cleanup only ever touches this one file — user working tree changes
 * and Git objects are never deleted by checkpoint housekeeping.
 *
 * Corrupt treatment follows retained.json: back the original up to
 * `checkpoints.json.corrupt-<ts>.bak`, warn, and refuse to overwrite it.
 *
 * Note the hash points at a checkpoint commit pinned under
 * `refs/jin/checkpoints/<hash>` (see agent/checkpoint.ts), so `git gc`
 * cannot collect it while the entry lives. Legacy entries may point at
 * an unpinned `git stash create` commit that gc already collected;
 * restore then fails and undo/rollback report it instead of pretending
 * the code was rolled back.
 */

export const CHECKPOINTS_FILE = "checkpoints.json";

/**
 * Retention window, matching retained staging. Past a month the
 * surrounding code has usually moved on and restoring a pre-implementation
 * tree stops being a sane undo; the dangling object may also have been
 * garbage-collected by then.
 */
export const CHECKPOINT_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** At most this many versions keep a checkpoint; the newest win. */
export const MAX_CHECKPOINTS = 20;

export interface CheckpointEntry {
  versionId: string;
  hash: string;
  createdAt: string;
}

export function checkpointsPath(cacheDir: string): string {
  return join(cacheDir, CHECKPOINTS_FILE);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseEntry(value: unknown): CheckpointEntry | null {
  if (!isRecord(value)) return null;
  const { versionId, hash, createdAt } = value;
  if (typeof versionId !== "string" || versionId.length === 0) return null;
  // Same shape restoreCheckpoint accepts; a hand-edited hash must never
  // reach a git command line as anything but a commit id.
  if (typeof hash !== "string" || !/^[0-9a-f]{7,64}$/i.test(hash)) return null;
  if (typeof createdAt !== "string" || Number.isNaN(Date.parse(createdAt))) return null;
  return { versionId, hash, createdAt };
}

export interface CheckpointsLoad {
  entries: CheckpointEntry[];
  /**
   * Set when checkpoints.json existed but could not be used. The original
   * was preserved (backup name, when the backup succeeded) and callers
   * must refuse to overwrite it until the user fixes or removes it.
   */
  corrupt?: { backup: string | null; error: string };
}

/** Load persisted checkpoints. Missing file = empty; damaged = corrupt. */
export function loadCheckpoints(cacheDir: string): CheckpointsLoad {
  const path = checkpointsPath(cacheDir);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { entries: [] };
    // Unreadable (permission, directory, …): warn and never overwrite it.
    return {
      entries: [],
      corrupt: { backup: null, error: error instanceof Error ? error.message : String(error) },
    };
  }
  const corrupt = (error: string): CheckpointsLoad => {
    let backup: string | null = null;
    try {
      backup = backupCorruptFile(path, text);
    } catch {
      // Backup failed: the original is the only copy; still refuse writes.
    }
    return { entries: [], corrupt: { backup, error } };
  };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return corrupt(error instanceof Error ? error.message : String(error));
  }
  if (!isRecord(parsed) || parsed.version !== 1 || !Array.isArray(parsed.entries)) {
    // Includes newer format versions: an older build must not downgrade a
    // file it does not understand.
    return corrupt("checkpoints.json is not a version-1 checkpoint file");
  }
  const entries: CheckpointEntry[] = [];
  const seen = new Set<string>();
  for (const raw of parsed.entries) {
    const entry = parseEntry(raw);
    if (!entry) return corrupt("checkpoints.json contains an invalid checkpoint entry");
    if (seen.has(entry.versionId)) {
      return corrupt(`checkpoints.json contains duplicate entries for version ${entry.versionId}`);
    }
    seen.add(entry.versionId);
    entries.push(entry);
  }
  return { entries };
}

export type CheckpointDropReason =
  | "expired"
  | "over-count"
  | "missing"
  | "cancelled"
  | "rolled_back"
  | "rejected"
  | "conflicted"
  | "superseded"
  | "draft"
  | "in_review";

/**
 * Version states that can still use a checkpoint: approved /
 * pending_implementation (undo a failed or partial run, cancel) and
 * implemented / verified (undo, rollback). Anything else is dead.
 */
const LIVE_STATUSES = new Set(["approved", "pending_implementation", "implemented", "verified"]);

export interface CheckpointPrune {
  kept: CheckpointEntry[];
  dropped: { versionId: string; reason: CheckpointDropReason }[];
}

/**
 * Align checkpoint entries with WAL version state + retention policy.
 * Cancelled / rolled-back / rejected / missing versions, expired entries
 * and entries beyond the count cap (newest first) are dropped. Every
 * drop is reported so the session can tell the user instead of silently
 * losing the rollback path.
 */
export function pruneCheckpoints(
  entries: readonly CheckpointEntry[],
  options: { now: number; versionStatus: (versionId: string) => string | undefined },
): CheckpointPrune {
  const dropped: CheckpointPrune["dropped"] = [];
  const alive: CheckpointEntry[] = [];
  for (const entry of entries) {
    const status = options.versionStatus(entry.versionId);
    if (!status || !LIVE_STATUSES.has(status)) {
      dropped.push({
        versionId: entry.versionId,
        reason: (status ?? "missing") as CheckpointDropReason,
      });
      continue;
    }
    if (options.now - Date.parse(entry.createdAt) > CHECKPOINT_TTL_MS) {
      dropped.push({ versionId: entry.versionId, reason: "expired" });
      continue;
    }
    alive.push(entry);
  }
  alive.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  const kept = alive.slice(0, MAX_CHECKPOINTS);
  for (const entry of alive.slice(MAX_CHECKPOINTS)) {
    dropped.push({ versionId: entry.versionId, reason: "over-count" });
  }
  return { kept, dropped };
}

/**
 * Write checkpoint entries atomically (tmp + rename, like retained.json).
 * An empty set removes checkpoints.json — and only that file; nothing in
 * the user's working tree or Git object store is ever touched here.
 */
export function writeCheckpoints(cacheDir: string, entries: readonly CheckpointEntry[]): void {
  const path = checkpointsPath(cacheDir);
  if (entries.length === 0) {
    try {
      unlinkSync(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    return;
  }
  mkdirSync(cacheDir, { recursive: true });
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`;
  const payload = { version: 1, savedAt: new Date().toISOString(), entries };
  writeFileSync(temp, JSON.stringify(payload, null, 2), "utf8");
  renameSync(temp, path);
}

export function checkpointsFileExists(cacheDir: string): boolean {
  return existsSync(checkpointsPath(cacheDir));
}
