import type { ArchNode } from "../../../shared/arch/types";
import type { ScanManifest, ScanManifestEntry } from "./scanner";

/**
 * Architecture drift detection + incremental rescan planning (item 7).
 *
 * The structural scan already caches per-file facts in a manifest, but
 * nothing compared that manifest against the approved architecture graph:
 * hand edits, new files and deleted symbols silently made the graph stale
 * until a full semantic rescan happened to run. This module is the pure
 * comparison layer:
 *
 * - `diffScanManifests` — what changed on disk since the previous scan
 *   (structural facts only; mtime/size churn alone is not drift).
 * - `assessArchitectureDrift` — how far the approved graph has drifted from
 *   the current scan: orphaned nodes (file gone), missing symbols, and
 *   uncovered files (on disk, no L1 node), rolled up to a severity, a
 *   staleness verdict and an incremental rescan scope (the exact files and
 *   nodes a rescan must revisit instead of the whole project).
 *
 * Everything here is deterministic and side-effect free; the session wires
 * the verdict into scan warnings and a later UI can render the scope.
 */

export interface ManifestFileChange {
  path: string;
  /** Structural fields that moved, e.g. `imports`, `exports`, `members`. */
  fields: string[];
  addedExports: string[];
  removedExports: string[];
  addedMembers: string[];
  removedMembers: string[];
}

export interface ManifestDiff {
  addedFiles: string[];
  removedFiles: string[];
  changedFiles: ManifestFileChange[];
  unchangedFiles: number;
}

function sorted(values: Iterable<string>): string[] {
  return [...values].sort((a, b) => a.localeCompare(b));
}

function setDiff(next: readonly string[], previous: readonly string[]): string[] {
  const before = new Set(previous);
  return sorted(new Set(next.filter((value) => !before.has(value))));
}

function memberNames(entry: ScanManifestEntry): string[] {
  return entry.members.map((member) => `${member.kind}:${member.name}`);
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  // Set comparison: duplicate exports/members from the parser (or a
  // manifest written by an older parser) are not structural movement.
  const setA = new Set(a);
  const setB = new Set(b);
  if (setA.size !== setB.size) return false;
  return [...setA].every((value) => setB.has(value));
}

/**
 * Structural diff between two scan manifests. A file whose mtime/size moved
 * but whose imports/exports/members/kind/language are identical
 * (touch, formatter-only whitespace that the parser cannot see) is NOT a
 * change — rescan budget should follow architecture-relevant movement.
 */
export function diffScanManifests(previous: ScanManifest, next: ScanManifest): ManifestDiff {
  const addedFiles: string[] = [];
  const removedFiles: string[] = [];
  const changedFiles: ManifestFileChange[] = [];
  let unchangedFiles = 0;

  for (const path of Object.keys(next)) {
    if (!(path in previous)) addedFiles.push(path);
  }
  for (const [path, before] of Object.entries(previous)) {
    const after = next[path];
    if (!after) {
      removedFiles.push(path);
      continue;
    }
    const fields: string[] = [];
    if (!sameList(before.imports, after.imports)) fields.push("imports");
    if (!sameList(before.exports, after.exports)) fields.push("exports");
    if (!sameList(memberNames(before), memberNames(after))) fields.push("members");
    if (before.kind !== after.kind) fields.push("kind");
    // title/responsibility are derived/semantic, not structural: a
    // reparse resets responsibility to "" and a parser-version bump
    // re-derives titles, so either would report every file changed.
    if (before.language !== after.language) fields.push("language");
    if (fields.length === 0) {
      unchangedFiles += 1;
      continue;
    }
    changedFiles.push({
      path,
      fields,
      addedExports: setDiff(after.exports, before.exports),
      removedExports: setDiff(before.exports, after.exports),
      addedMembers: setDiff(memberNames(after), memberNames(before)),
      removedMembers: setDiff(memberNames(before), memberNames(after)),
    });
  }
  return {
    addedFiles: sorted(addedFiles),
    removedFiles: sorted(removedFiles),
    changedFiles: changedFiles.sort((a, b) => a.path.localeCompare(b.path)),
    unchangedFiles,
  };
}

export type DriftSeverity = "fresh" | "minor" | "major" | "stale";
export type RescanRecommendation = "none" | "incremental" | "full";

export interface DriftNodeIssue {
  nodeId: string;
  name: string;
  level: ArchNode["level"];
  file: string;
  symbol: string;
}

export interface ArchitectureDrift {
  severity: DriftSeverity;
  recommendation: RescanRecommendation;
  /** 0..1 share of graph/file surface that drifted. */
  driftRatio: number;
  /** Nodes whose backing file no longer exists in the scan. */
  orphanedNodes: DriftNodeIssue[];
  /** Nodes whose symbol vanished from a file that still exists. */
  missingSymbols: DriftNodeIssue[];
  /** Scanned files with no L1 node covering them. */
  uncoveredFiles: string[];
  manifest: ManifestDiff;
  /** Incremental scope: only these files/nodes need semantic revisiting. */
  incrementalScope: {
    files: string[];
    nodeIds: string[];
    /** L0 module ids above the affected nodes (context for the rescan). */
    moduleIds: string[];
  };
  /** Human-readable staleness warning, or null when fresh. */
  warning: string | null;
}

export interface DriftThresholds {
  /** Drift ratio at/above which severity becomes `major`. Default 0.1. */
  majorRatio?: number;
  /** Drift ratio at/above which severity becomes `stale` + full rescan. Default 0.35. */
  staleRatio?: number;
  /** Absolute drift units (orphaned+missing+uncovered) that alone force `major`. Default 25. */
  majorFileCount?: number;
}

const DEFAULT_THRESHOLDS: Required<DriftThresholds> = {
  majorRatio: 0.1,
  staleRatio: 0.35,
  majorFileCount: 25,
};

function ancestorsOf(node: ArchNode, nodes: Record<string, ArchNode>): ArchNode[] {
  const chain: ArchNode[] = [];
  const seen = new Set<string>([node.id]);
  let parentId = node.parentId;
  while (parentId && !seen.has(parentId)) {
    seen.add(parentId);
    const parent = nodes[parentId];
    if (!parent) break;
    chain.push(parent);
    parentId = parent.parentId;
  }
  return chain;
}

/**
 * Compare the approved graph against the current scan manifest.
 *
 * `previousManifest` may be empty (first scan): then every file reads as
 * added, which is correct for the manifest diff but the graph comparison
 * (orphans/uncovered) is what drives severity — a graph that already covers
 * the tree stays `fresh` even when the cache was cold.
 */
export function assessArchitectureDrift(input: {
  nodes: Record<string, ArchNode>;
  previousManifest: ScanManifest;
  currentManifest: ScanManifest;
  thresholds?: DriftThresholds;
}): ArchitectureDrift {
  const thresholds = { ...DEFAULT_THRESHOLDS, ...input.thresholds };
  const manifest = diffScanManifests(input.previousManifest, input.currentManifest);
  const currentFiles = new Set(Object.keys(input.currentManifest));

  const orphanedNodes: DriftNodeIssue[] = [];
  const missingSymbols: DriftNodeIssue[] = [];
  const coveredFiles = new Set<string>();
  const affectedNodeIds = new Set<string>();
  const moduleIds = new Set<string>();

  const markAffected = (node: ArchNode): void => {
    affectedNodeIds.add(node.id);
    for (const ancestor of ancestorsOf(node, input.nodes)) {
      affectedNodeIds.add(ancestor.id);
      if (ancestor.level === "L0") moduleIds.add(ancestor.id);
    }
    if (node.level === "L0") moduleIds.add(node.id);
  };

  // An L1 entity may claim several files (metadata.files); node.file is
  // only its primary. Coverage/orphan/symbol checks must use the whole
  // claimed set or every secondary file reads as uncovered drift.
  const claimedFiles = (node: ArchNode): string[] => {
    const meta = Array.isArray(node.metadata?.files)
      ? node.metadata.files.filter((value): value is string => typeof value === "string")
      : [];
    return [...new Set([...meta, ...(node.file ? [node.file] : [])])];
  };

  for (const node of Object.values(input.nodes)) {
    if (node.status === "deprecated") continue;
    const files = claimedFiles(node);
    if (files.length === 0) continue;
    if (node.level === "L1") for (const file of files) coveredFiles.add(file);
    const existing = files.filter((file) => input.currentManifest[file]);
    for (const file of files) {
      if (input.currentManifest[file]) continue;
      // A node may point at a directory-ish path the scanner never emits;
      // only flag it when the previous manifest knew the file (it was real
      // and disappeared) or the path looks like a source file.
      if (file in input.previousManifest || /\.[a-z0-9]+$/i.test(file)) {
        orphanedNodes.push({
          nodeId: node.id,
          name: node.name,
          level: node.level,
          file,
          symbol: node.symbol,
        });
        markAffected(node);
      }
    }
    if (node.symbol && existing.length > 0) {
      const known = new Set<string>();
      for (const file of existing) {
        const entry = input.currentManifest[file]!;
        for (const name of entry.exports) known.add(name);
        for (const member of entry.members) known.add(member.name);
        known.add(entry.title);
      }
      if (!known.has(node.symbol)) {
        missingSymbols.push({
          nodeId: node.id,
          name: node.name,
          level: node.level,
          file: node.file || existing[0]!,
          symbol: node.symbol,
        });
        markAffected(node);
      }
    }
  }

  // Changed files pull their covering nodes into the incremental scope even
  // when nothing is orphaned: responsibilities may have moved.
  const changedPaths = new Set([
    ...manifest.addedFiles,
    ...manifest.removedFiles,
    ...manifest.changedFiles.map((change) => change.path),
  ]);
  for (const node of Object.values(input.nodes)) {
    if (claimedFiles(node).some((file) => changedPaths.has(file))) markAffected(node);
  }

  const uncoveredFiles = sorted([...currentFiles].filter((path) => !coveredFiles.has(path)));

  const graphSurface = Math.max(
    1,
    Object.values(input.nodes).filter((node) => node.level === "L1").length,
    currentFiles.size,
  );
  const driftUnits = orphanedNodes.length + missingSymbols.length + uncoveredFiles.length;
  const driftRatio = Math.min(1, driftUnits / graphSurface);
  const movedFiles = changedPaths.size;
  const hasGraph = Object.keys(input.nodes).length > 0;

  let severity: DriftSeverity = "fresh";
  if (hasGraph && driftUnits > 0) severity = "minor";
  // Changed-but-covered files are incremental scope, not drift: a large
  // refactor touching 25 covered files with every symbol intact is not
  // major drift. majorFileCount therefore counts drift units
  // (orphaned + missing + uncovered), not raw manifest movement.
  if (
    hasGraph &&
    driftUnits > 0 &&
    (driftRatio >= thresholds.majorRatio || driftUnits >= thresholds.majorFileCount)
  ) {
    severity = "major";
  }
  if (hasGraph && driftRatio >= thresholds.staleRatio) severity = "stale";
  // A cold manifest cache makes every file "added"; that alone must not
  // escalate past minor when the graph itself still matches the tree.
  if (Object.keys(input.previousManifest).length === 0 && driftUnits === 0) {
    severity = "fresh";
  }

  const recommendation: RescanRecommendation =
    severity === "fresh" ? "none" : severity === "stale" ? "full" : "incremental";

  const scopeFiles = sorted(
    new Set([
      ...manifest.addedFiles,
      ...manifest.changedFiles.map((change) => change.path),
      ...uncoveredFiles,
      ...orphanedNodes.map((issue) => issue.file),
      ...missingSymbols.map((issue) => issue.file),
    ]),
  );

  const warning =
    severity === "fresh"
      ? null
      : `Architecture may be stale (${severity} drift): ` +
        `${orphanedNodes.length} orphaned node(s), ` +
        `${missingSymbols.length} missing symbol(s), ` +
        `${uncoveredFiles.length} uncovered file(s), ` +
        `${movedFiles} file(s) changed since the last scan. ` +
        (recommendation === "full"
          ? "A full rescan is recommended."
          : `An incremental rescan of ${scopeFiles.length} file(s) is recommended.`);

  return {
    severity,
    recommendation,
    driftRatio,
    orphanedNodes,
    missingSymbols,
    uncoveredFiles,
    manifest,
    incrementalScope: {
      files: scopeFiles,
      nodeIds: sorted(affectedNodeIds),
      moduleIds: sorted(moduleIds),
    },
    warning,
  };
}

export interface StalenessVerdict {
  stale: boolean;
  ageMs: number | null;
  reason: "never-scanned" | "too-old" | "drift" | "fresh";
  warning: string | null;
}

/** Default age after which an architecture graph is called stale: 7 days. */
export const DEFAULT_ARCHITECTURE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Age-based staleness, combined with a drift verdict when one is available.
 * A graph can be young but drifted (hand edits) or old but accurate (quiet
 * repo); either signal alone is enough to warn, neither blocks work.
 */
export function assessArchitectureStaleness(input: {
  lastScanAt: string | null | undefined;
  now?: number;
  maxAgeMs?: number;
  drift?: ArchitectureDrift | null;
}): StalenessVerdict {
  const now = input.now ?? Date.now();
  const maxAgeMs = input.maxAgeMs ?? DEFAULT_ARCHITECTURE_MAX_AGE_MS;
  const parsed = input.lastScanAt ? Date.parse(input.lastScanAt) : Number.NaN;
  if (!Number.isFinite(parsed)) {
    return {
      stale: true,
      ageMs: null,
      reason: "never-scanned",
      warning: "Architecture has never been scanned; run a scan before planning against it.",
    };
  }
  const ageMs = Math.max(0, now - parsed);
  if (input.drift && input.drift.severity !== "fresh") {
    return { stale: true, ageMs, reason: "drift", warning: input.drift.warning };
  }
  if (ageMs > maxAgeMs) {
    const days = Math.floor(ageMs / (24 * 60 * 60 * 1000));
    return {
      stale: true,
      ageMs,
      reason: "too-old",
      warning: `Architecture was last scanned ${days} day(s) ago; rescan to pick up changes made outside Jin.`,
    };
  }
  return { stale: false, ageMs, reason: "fresh", warning: null };
}

/**
 * Staleness presentation entry (audit L1: assessArchitectureStaleness
 * had zero production callers, so a 7-day-old graph never warned).
 * Session wiring: call with the snapshot's last-scan timestamp (and
 * the drift verdict when computed) when a project opens / before
 * planning, and surface `warning` in the same banner as drift; the
 * check shape lets it join a check list without inventing a status.
 * Stale is a skip+warning, never a pass and never a hard block.
 */
export function architectureStalenessCheck(input: {
  lastScanAt: string | null | undefined;
  now?: number;
  maxAgeMs?: number;
  drift?: ArchitectureDrift | null;
}): { name: string; status: "pass" | "skip"; detail: string; verdict: StalenessVerdict } {
  const verdict = assessArchitectureStaleness(input);
  if (!verdict.stale) {
    return {
      name: "architecture staleness",
      status: "pass",
      detail: `Architecture graph is fresh (last scan ${input.lastScanAt ?? "unknown"}).`,
      verdict,
    };
  }
  return {
    name: "architecture staleness",
    status: "skip",
    detail: `WARN (not a pass): ${verdict.warning ?? "architecture may be stale"}`,
    verdict,
  };
}
