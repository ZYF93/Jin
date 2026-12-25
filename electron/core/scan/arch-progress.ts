import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ArchNodeDraft } from "../../../shared/arch/types";
import { validateArchNodeDraft } from "../wal/record";

const FILE_NAME = "arch-progress.json";

/** Work a resume pass still owes (budget exhausted or rounds failed). */
export interface ArchProgressPending {
  l1Files: string[];
  facetEntities: string[];
}

/**
 * Batches a model round already answered successfully, keyed by file path /
 * entity name with a content signature (manifest mtime:size). A successful
 * batch is done even when the model claimed no entity for some file in it —
 * without this record every rescan would re-offer those files forever. The
 * signature makes the record self-invalidating when a file changes.
 */
export interface ArchProgressAttempted {
  l1Files: Record<string, string>;
  facetEntities: Record<string, string>;
}

export interface ArchProgressState {
  nodes: ArchNodeDraft[];
  pending: ArchProgressPending;
  attempted: ArchProgressAttempted;
}

interface ArchProgressFile {
  root: string;
  updatedAt: string;
  /** Committed L0 module paths. */
  l0: string[];
  /** Committed L1 entity names keyed by their module path. */
  l1: Record<string, string[]>;
  /** Designed nodes so far (used to resume after a crash without re-authoring). */
  nodes: ArchNodeDraft[];
  pending?: ArchProgressPending;
  attempted?: ArchProgressAttempted;
}

const EMPTY_STATE: ArchProgressState = {
  nodes: [],
  pending: { l1Files: [], facetEntities: [] },
  attempted: { l1Files: {}, facetEntities: {} },
};

function progressPath(cacheDir: string): string {
  return join(cacheDir, FILE_NAME);
}

function stringRecord(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (typeof entry === "string") out[key] = entry;
  }
  return out;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item) => typeof item === "string") : [];
}

/**
 * Persist an architecture-design checkpoint so an interrupted scan (rate
 * limit, budget exhaustion, crash, or app close) resumes from the last
 * finished batch instead of restarting from L0. Stores the designed nodes,
 * the pending queue (work still owed), and the attempted record (batches
 * already answered). Cache-local file, NOT a WAL version — it never
 * pollutes the version history. Written atomically (tmp + rename) so a
 * crash mid-write cannot corrupt the previous checkpoint into a silent
 * full restart.
 */
export function writeArchProgress(
  cacheDir: string,
  root: string,
  nodes: ArchNodeDraft[],
  extra: { pending?: ArchProgressPending; attempted?: ArchProgressAttempted } = {},
): void {
  // WAL validation BEFORE persisting: a checkpoint node that would fail
  // node.add validation (bad level/kind/status/id) must not reach disk —
  // resume would otherwise re-offer it and poison every later scan. Throw
  // before touching the file so the previous checkpoint stays intact; the
  // session surfaces this as a warning instead of killing the design.
  const issues: string[] = [];
  nodes.forEach((node, index) => {
    issues.push(...validateArchNodeDraft(node, `checkpoint node[${index}]`));
  });
  if (issues.length > 0) {
    throw new Error(
      `Refusing to persist invalid architecture checkpoint (${issues.length} issue(s)): ${issues.slice(0, 8).join("; ")}`,
    );
  }
  const l0 = new Set<string>();
  const l1: Record<string, string[]> = {};
  for (const node of nodes) {
    if (node.level === "L0" && node.kind !== "system" && node.kind !== "external") {
      l0.add(node.path);
    } else if (node.level === "L1") {
      const module = typeof node.metadata?.module === "string" ? node.metadata.module : node.path;
      const list = l1[module] ?? [];
      if (!list.includes(node.name)) list.push(node.name);
      l1[module] = list;
    }
  }
  const payload: ArchProgressFile = {
    root,
    updatedAt: new Date().toISOString(),
    l0: [...l0],
    l1,
    nodes,
    pending: extra.pending ?? { l1Files: [], facetEntities: [] },
    attempted: extra.attempted ?? { l1Files: {}, facetEntities: {} },
  };
  mkdirSync(cacheDir, { recursive: true });
  const target = progressPath(cacheDir);
  const tmp = `${target}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(payload, null, 2), "utf8");
  renameSync(tmp, target);
}

export interface ArchProgressRead {
  state: ArchProgressState;
  /** Set when a checkpoint existed but was discarded; callers must surface it. */
  discarded?: { reason: "corrupt" | "root-mismatch" | "invalid-shape"; detail: string };
}

/** Read a prior checkpoint, reporting when an existing one was discarded. */
export function readArchProgressWithStatus(cacheDir: string, root: string): ArchProgressRead {
  const path = progressPath(cacheDir);
  if (!existsSync(path)) return { state: structuredClone(EMPTY_STATE) };
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as ArchProgressFile;
    if (!raw || typeof raw !== "object" || !Array.isArray(raw.nodes)) {
      return {
        state: structuredClone(EMPTY_STATE),
        discarded: { reason: "invalid-shape", detail: "checkpoint has no nodes array" },
      };
    }
    if (raw.root !== root) {
      return {
        state: structuredClone(EMPTY_STATE),
        discarded: {
          reason: "root-mismatch",
          detail: `checkpoint belongs to ${String(raw.root)}, not ${root} (project moved/copied or opened via another path)`,
        },
      };
    }
    const nodeIssues: string[] = [];
    raw.nodes.forEach((node, index) => {
      nodeIssues.push(...validateArchNodeDraft(node, `checkpoint node[${index}]`));
    });
    if (nodeIssues.length > 0) {
      return {
        state: structuredClone(EMPTY_STATE),
        discarded: {
          reason: "invalid-shape",
          detail: `checkpoint nodes fail WAL validation: ${nodeIssues.slice(0, 8).join("; ")}`,
        },
      };
    }
    return {
      state: {
        nodes: raw.nodes,
        pending: {
          l1Files: stringList(raw.pending?.l1Files),
          facetEntities: stringList(raw.pending?.facetEntities),
        },
        attempted: {
          l1Files: stringRecord(raw.attempted?.l1Files),
          facetEntities: stringRecord(raw.attempted?.facetEntities),
        },
      },
    };
  } catch (error) {
    return {
      state: structuredClone(EMPTY_STATE),
      discarded: {
        reason: "corrupt",
        detail: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

/** Read a prior checkpoint for this root, or an empty state when there is none. */
export function readArchProgress(cacheDir: string, root: string): ArchProgressState {
  return readArchProgressWithStatus(cacheDir, root).state;
}

/** Clear the checkpoint. */
export function clearArchProgress(cacheDir: string): void {
  const path = progressPath(cacheDir);
  if (existsSync(path)) rmSync(path, { force: true });
}
