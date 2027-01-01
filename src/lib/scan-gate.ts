import type { ScanPhase } from "../../shared/ipc";

/**
 * Frontend gating while a scan owns the session operation.
 *
 * The backend already refuses write entry points during a scan
 * (assertOperationIdle), but the renderer used to present the tools as
 * usable: the architecture toolbar rendered over an empty snapshot
 * (0 nodes, search/export/edit all meaningless), edit mode could
 * accumulate pending edits against a snapshot the scan was about to
 * replace, and every workspace-tool control stayed clickable only to
 * fail (or read stale state) on submit. These predicates are the
 * single source for that gating so both surfaces agree.
 */

export function isScanning(phase: ScanPhase | undefined): boolean {
  return phase === "scanning";
}

/**
 * Whether any scan entry point (top-bar button, empty-graph CTA,
 * command palette, menu/shortcut) should be offered at all.
 *
 * Two states make scanning meaningless and the button misleading:
 * a brand-new empty project (nothing on disk to scan — the
 * architecture grows from the first chat requirement) and an
 * architecture change awaiting review (the backend refuses rescan
 * until the proposal is approved or rejected, so a disabled scan
 * button next to the review only confuses). An established
 * architecture (nodes > 0) always keeps rescan for external edits,
 * and an unscanned existing project keeps its first-scan entry.
 */
export function showScanEntry(input: {
  hasProject: boolean;
  reviewing: boolean;
  emptyProject: boolean | undefined;
  nodeCount: number;
}): boolean {
  if (!input.hasProject || input.reviewing) return false;
  if (input.emptyProject && input.nodeCount === 0) return false;
  return true;
}

/**
 * The architecture toolbar (node search, edit mode, exports, timeline)
 * only means anything once the live snapshot has nodes. During the
 * first scan the snapshot exists but is empty, so the toolbar hid
 * behind nothing and looked broken; on a rescan the old nodes remain
 * and read-only search/export stay available.
 */
export function showArchitectureToolbar(input: {
  compact: boolean;
  hasSnapshot: boolean;
  nodeCount: number;
}): boolean {
  return !input.compact && input.hasSnapshot && input.nodeCount > 0;
}

/**
 * Canvas editing submits an architecture proposal against the live
 * snapshot, so it requires that snapshot to be settled: not scanning
 * (the scan replaces it), non-empty, live mode, and no proposal
 * already in review.
 */
export function canEditArchitecture(input: {
  compact: boolean;
  demo: boolean;
  liveMode: boolean;
  hasSnapshot: boolean;
  nodeCount: number;
  hasProposal: boolean;
  phase: ScanPhase | undefined;
}): boolean {
  return (
    !input.compact &&
    !input.demo &&
    input.liveMode &&
    input.hasSnapshot &&
    input.nodeCount > 0 &&
    !input.hasProposal &&
    !isScanning(input.phase)
  );
}

/**
 * Workspace tools mix project writes (import confirm, worktree
 * create/remove), profile writes, and reads of scan-derived state
 * (document/architecture health, cross-project metadata). While a
 * scan runs, writes are refused by the backend and reads describe
 * the pre-scan snapshot, so the whole panel is disabled rather than
 * letting each control fail or mislead individually.
 */
export function workspaceToolsDisabled(phase: ScanPhase | undefined): boolean {
  return isScanning(phase);
}
