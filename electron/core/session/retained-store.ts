import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type {
  ImplementationFailureStage,
  RetainedImplementation,
  RetainedStagedEdit,
} from "../agent/implementation-pipeline";
import { parseCheckArtifacts } from "../../../shared/ledger/types";
import { isProjectPath, normalizeProjectPath } from "../agent/path-safety";
import { backupCorruptFile } from "../corrupt-backup";

/**
 * Persistence for retained implementation staging (self-iteration batch 1,
 * item 3). A failed implementation used to keep its staged edits + failure
 * evidence only in memory: a restart or project switch lost the work and
 * the retry/re-accept entry points with it. Entries now land in
 * `.jin/cache/retained.json`, next to chat.json/proposal.json (the cache
 * dir is gitignored, so staging stays local to this machine — a teammate
 * pulling the WAL gets the pending version, not someone else's staging).
 *
 * The file is a cache, never a ledger: the WAL decides whether an entry is
 * still alive. On load, entries whose version is cancelled / rolled back /
 * implemented / verified / rejected / missing are discarded (never
 * resurrected), as are expired and over-count ones; the session announces
 * every discard. Cleanup only ever touches this one file — user working
 * tree changes are never deleted by retained-staging housekeeping.
 *
 * Corrupt treatment follows proposal.json: back the original up to
 * `retained.json.corrupt-<ts>.bak`, warn, and refuse to overwrite it. A
 * damaged file is never silently treated as "no retained staging" — it may
 * hold the only copy of the failure evidence.
 */

export const RETAINED_FILE = "retained.json";

/**
 * Retention window. Staged edits carry their original-content baseline;
 * after a month the surrounding code has usually moved on, the baseline
 * assert would refuse integration anyway, and the failure evidence has
 * stopped being actionable. 30 days covers "fix it next week" without
 * keeping stale code copies forever.
 */
export const RETAINED_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** At most this many versions keep staging; the newest win. */
export const MAX_RETAINED_VERSIONS = 20;

/**
 * Per-version cap on staged edit bytes (new content + original baseline).
 * MAX_EDIT_BYTES already bounds one file at 2 MiB; 8 MiB covers a large
 * multi-file change while keeping retained.json a cache file, not a
 * second copy of the repo. Over the cap the entry degrades to
 * evidence-only (edits dropped, reacceptOnly cleared) and says so —
 * retry still gets the failure evidence, it just re-derives the edits.
 */
export const MAX_RETAINED_EDITS_BYTES = 8 * 1024 * 1024;

/**
 * Total staged-edit bytes across all retained versions. Entries are
 * degraded oldest-first until the total fits, so the most recent failure
 * (the one the user is most likely to retry) keeps its edits.
 */
export const MAX_RETAINED_TOTAL_EDITS_BYTES = 16 * 1024 * 1024;

const FAILURE_STAGES: readonly ImplementationFailureStage[] = [
  "worker",
  "staging",
  "project-checks",
  "acceptance",
  "acceptance-call",
  "integration",
  "conformance",
  "no-changes",
];

export function retainedPath(cacheDir: string): string {
  return join(cacheDir, RETAINED_FILE);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringList(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) return null;
  return value as string[];
}

function parseEdit(value: unknown): RetainedStagedEdit | null {
  if (!isRecord(value)) return null;
  const { path, content, originalExists, originalContent } = value;
  // An unsafe path must never reach the staging seeder or the isolated
  // workspace materializer, so it invalidates the whole file (corrupt
  // treatment) instead of being dropped edit-by-edit — a partial edit set
  // re-accepted as if complete would commit half a change.
  if (typeof path !== "string" || !isProjectPath(path)) return null;
  if (content !== null && typeof content !== "string") return null;
  if (typeof originalExists !== "boolean" || typeof originalContent !== "string") return null;
  return {
    path: normalizeProjectPath(path),
    content: content as string | null,
    originalExists,
    originalContent,
  };
}

function parseEntry(value: unknown): RetainedImplementation | null {
  if (!isRecord(value)) return null;
  const {
    versionId,
    stage,
    reason,
    acceptanceDetail,
    projectChecks,
    edits,
    summary,
    notes,
    warnings,
    reacceptOnly,
    retainedAt,
    editsDropped,
  } = value;
  if (typeof versionId !== "string" || versionId.length === 0) return null;
  if (!FAILURE_STAGES.includes(stage as ImplementationFailureStage)) return null;
  if (typeof reason !== "string" || typeof summary !== "string") return null;
  if (acceptanceDetail !== undefined && typeof acceptanceDetail !== "string") return null;
  if (typeof reacceptOnly !== "boolean") return null;
  if (typeof retainedAt !== "string" || Number.isNaN(Date.parse(retainedAt))) return null;
  if (!Array.isArray(projectChecks) || !Array.isArray(edits)) return null;
  const parsedChecks: RetainedImplementation["projectChecks"] = [];
  for (const check of projectChecks) {
    if (!isRecord(check)) return null;
    if (typeof check.name !== "string" || typeof check.detail !== "string") return null;
    if (check.status !== "pass" && check.status !== "fail" && check.status !== "skip") {
      return null;
    }
    // Evidence artifacts must survive the restart too: dropping them here
    // left a restored retry with check text but no screenshot/DOM/log
    // references the failure evidence promised.
    const artifacts = parseCheckArtifacts(check.artifacts);
    parsedChecks.push({
      name: check.name,
      status: check.status,
      detail: check.detail,
      ...(artifacts.length > 0 ? { artifacts } : {}),
    });
  }
  const parsedEdits: RetainedStagedEdit[] = [];
  for (const edit of edits) {
    const parsed = parseEdit(edit);
    if (!parsed) return null;
    parsedEdits.push(parsed);
  }
  const parsedNotes = stringList(notes);
  const parsedWarnings = stringList(warnings);
  if (!parsedNotes || !parsedWarnings) return null;
  let parsedDropped: RetainedImplementation["editsDropped"];
  if (editsDropped !== undefined) {
    if (
      !isRecord(editsDropped) ||
      typeof editsDropped.bytes !== "number" ||
      typeof editsDropped.limit !== "number"
    ) {
      return null;
    }
    parsedDropped = { bytes: editsDropped.bytes, limit: editsDropped.limit };
  }
  return {
    versionId,
    stage: stage as ImplementationFailureStage,
    reason,
    ...(acceptanceDetail !== undefined ? { acceptanceDetail } : {}),
    projectChecks: parsedChecks,
    edits: parsedEdits,
    // Re-accept is only meaningful with edits to commit; never trust a
    // hand-edited flag that claims otherwise.
    reacceptOnly: reacceptOnly && parsedEdits.length > 0,
    summary,
    notes: parsedNotes,
    warnings: parsedWarnings,
    retainedAt,
    ...(parsedDropped ? { editsDropped: parsedDropped } : {}),
  };
}

export interface RetainedLoad {
  entries: RetainedImplementation[];
  /**
   * Set when retained.json existed but could not be used. The original was
   * preserved (backup name, when the backup succeeded) and callers must
   * refuse to overwrite it until the user fixes or removes it.
   */
  corrupt?: { backup: string | null; error: string };
}

/** Load retained staging. Missing file = empty; damaged file = corrupt. */
export function loadRetained(cacheDir: string): RetainedLoad {
  const path = retainedPath(cacheDir);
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
  const corrupt = (error: string): RetainedLoad => {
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
    return corrupt("retained.json is not a version-1 retained-staging file");
  }
  const entries: RetainedImplementation[] = [];
  const seen = new Set<string>();
  for (const raw of parsed.entries) {
    const entry = parseEntry(raw);
    if (!entry) return corrupt("retained.json contains an invalid retained entry");
    if (seen.has(entry.versionId)) {
      return corrupt(`retained.json contains duplicate entries for version ${entry.versionId}`);
    }
    seen.add(entry.versionId);
    entries.push(entry);
  }
  return { entries };
}

export type RetainedDropReason =
  | "expired"
  | "over-count"
  | "missing"
  | "cancelled"
  | "rolled_back"
  | "implemented"
  | "verified"
  | "rejected"
  | "conflicted"
  | "superseded"
  | "draft"
  | "in_review";

export interface RetainedPrune {
  kept: RetainedImplementation[];
  dropped: { versionId: string; reason: RetainedDropReason }[];
}

/**
 * Align retained entries with WAL version state + retention policy. Only
 * approved / pending_implementation versions keep staging: anything else
 * (cancelled, rolled back, already implemented, gone from the WAL) must
 * not be resurrected by a retry. Expired entries and entries beyond the
 * count cap (newest first) are dropped too. Every drop is reported so the
 * session can tell the user instead of silently losing the staging.
 */
export function pruneRetained(
  entries: readonly RetainedImplementation[],
  options: { now: number; versionStatus: (versionId: string) => string | undefined },
): RetainedPrune {
  const dropped: RetainedPrune["dropped"] = [];
  const alive: RetainedImplementation[] = [];
  for (const entry of entries) {
    const status = options.versionStatus(entry.versionId);
    // Post-commit conformance failure: the version is "implemented" (code
    // landed, checks failed) and the entry is evidence-only. That retry
    // is exactly what the evidence is for, so it survives; a verified
    // version or an entry still carrying staged edits does not.
    const postCommitEvidence =
      status === "implemented" && entry.stage === "conformance" && entry.edits.length === 0;
    if (status !== "approved" && status !== "pending_implementation" && !postCommitEvidence) {
      dropped.push({
        versionId: entry.versionId,
        reason: (status ?? "missing") as RetainedDropReason,
      });
      continue;
    }
    if (options.now - Date.parse(entry.retainedAt) > RETAINED_TTL_MS) {
      dropped.push({ versionId: entry.versionId, reason: "expired" });
      continue;
    }
    alive.push(entry);
  }
  alive.sort((a, b) => Date.parse(b.retainedAt) - Date.parse(a.retainedAt));
  const kept = alive.slice(0, MAX_RETAINED_VERSIONS);
  for (const entry of alive.slice(MAX_RETAINED_VERSIONS)) {
    dropped.push({ versionId: entry.versionId, reason: "over-count" });
  }
  return { kept, dropped };
}

function editsBytes(entry: RetainedImplementation): number {
  let bytes = 0;
  for (const edit of entry.edits) {
    bytes += Buffer.byteLength(edit.content ?? "", "utf8");
    bytes += Buffer.byteLength(edit.originalContent, "utf8");
  }
  return bytes;
}

function capText(text: string, limit: number): string {
  if (text.length <= limit) return text;
  // Head + tail, matching truncateEvidence: assertion diffs live at the
  // bottom of check output and must not be the part storage drops.
  const head = Math.ceil(limit * 0.6);
  const tail = limit - head;
  return `${text.slice(0, head)}\n… [truncated for retained storage: ${text.length} characters total] …\n${text.slice(-tail)}`;
}

/**
 * Bound what lands on disk: evidence strings are capped (the retry prompt
 * truncates far below these limits anyway) and oversized edit sets degrade
 * to evidence-only, per-version first, then oldest-first against the total
 * cap. Returns the entries as they will be stored plus which versions were
 * degraded, so the session can keep memory and disk identical and tell the
 * user exactly what was not kept.
 */
export function prepareRetainedForPersist(entries: readonly RetainedImplementation[]): {
  entries: RetainedImplementation[];
  degraded: string[];
} {
  const degraded: string[] = [];
  const prepared = entries.map((entry) => {
    const capped: RetainedImplementation = {
      ...entry,
      reason: capText(entry.reason, 8_000),
      ...(entry.acceptanceDetail !== undefined
        ? { acceptanceDetail: capText(entry.acceptanceDetail, 8_000) }
        : {}),
      summary: capText(entry.summary, 4_000),
      notes: entry.notes.slice(0, 20).map((note) => capText(note, 1_000)),
      warnings: entry.warnings.slice(0, 20).map((warning) => capText(warning, 1_000)),
      projectChecks: entry.projectChecks.slice(0, 20).map((check) => ({
        ...check,
        detail: capText(check.detail, 8_000),
      })),
    };
    const bytes = editsBytes(capped);
    if (bytes > MAX_RETAINED_EDITS_BYTES) {
      degraded.push(capped.versionId);
      return {
        ...capped,
        edits: [],
        reacceptOnly: false,
        editsDropped: { bytes, limit: MAX_RETAINED_EDITS_BYTES },
      };
    }
    return capped;
  });
  // Total cap: degrade oldest first so the freshest failure keeps its edits.
  let total = prepared.reduce((sum, entry) => sum + editsBytes(entry), 0);
  if (total > MAX_RETAINED_TOTAL_EDITS_BYTES) {
    const oldestFirst = [...prepared].sort(
      (a, b) => Date.parse(a.retainedAt) - Date.parse(b.retainedAt),
    );
    for (const entry of oldestFirst) {
      if (total <= MAX_RETAINED_TOTAL_EDITS_BYTES) break;
      const bytes = editsBytes(entry);
      if (bytes === 0) continue;
      total -= bytes;
      degraded.push(entry.versionId);
      entry.edits = [];
      entry.reacceptOnly = false;
      entry.editsDropped = { bytes, limit: MAX_RETAINED_TOTAL_EDITS_BYTES };
    }
  }
  return { entries: prepared, degraded };
}

/**
 * Write retained entries atomically (tmp + rename, like chat.json). An
 * empty set removes retained.json — and only that file; nothing in the
 * user's working tree is ever touched here.
 */
export function writeRetained(cacheDir: string, entries: readonly RetainedImplementation[]): void {
  const path = retainedPath(cacheDir);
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

export function retainedFileExists(cacheDir: string): boolean {
  return existsSync(retainedPath(cacheDir));
}
