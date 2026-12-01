import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ArchNodeDraft } from "../../../shared/arch/types";

const FILE_NAME = "arch-progress.json";

interface ArchProgress {
  root: string;
  updatedAt: string;
  /** Committed L0 module paths. */
  l0: string[];
  /** Committed L1 entity names keyed by their module path. */
  l1: Record<string, string[]>;
  /** Designed nodes so far (used to resume after a crash without re-authoring). */
  nodes: ArchNodeDraft[];
}

function progressPath(cacheDir: string): string {
  return join(cacheDir, FILE_NAME);
}

/**
 * Persist an architecture-design checkpoint so an interrupted scan (rate limit,
 * crash, or app close) can resume from the last finished L0/L1 module instead
 * of restarting from L0. This is a cache-local file, NOT a WAL version — it
 * never pollutes the version history.
 */
export function writeArchProgress(cacheDir: string, root: string, nodes: ArchNodeDraft[]): void {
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
  const payload: ArchProgress = {
    root,
    updatedAt: new Date().toISOString(),
    l0: [...l0],
    l1,
    nodes,
  };
  mkdirSync(cacheDir, { recursive: true });
  writeFileSync(progressPath(cacheDir), JSON.stringify(payload, null, 2), "utf8");
}

/** Read a prior checkpoint for this root, or null when there is none. */
export function readArchProgress(cacheDir: string, root: string): ArchNodeDraft[] {
  const path = progressPath(cacheDir);
  if (!existsSync(path)) return [];
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as ArchProgress;
    if (raw.root !== root || !Array.isArray(raw.nodes)) return [];
    return raw.nodes;
  } catch {
    return [];
  }
}

/** Clear the checkpoint (call after a fully-committed scan). */
export function clearArchProgress(cacheDir: string): void {
  const path = progressPath(cacheDir);
  if (existsSync(path)) rmSync(path, { force: true });
}
