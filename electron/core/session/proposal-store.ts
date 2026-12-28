import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve, sep } from "node:path";
import type { ArchOp, Intent, Touch } from "../../../shared/ledger/types";

/**
 * Persistence + staleness helpers for the pending-review proposal
 * (mid-change 16). The proposal used to live only in memory: a restart or
 * project switch dropped the review entry point and forced a re-plan.
 * It now lands in `.jin/cache/proposal.json` next to chat.json and is
 * restored on session open — but only after re-validating the architecture
 * baseHash and the code baseline, so a drifted proposal comes back marked
 * stale instead of silently reviewable against the wrong base.
 */

export type ProposalStaleReason = "architecture" | "code" | "conflicts";

/** path -> sha256 of file content at proposal creation; null = did not exist. */
export type CodeBaseline = Record<string, string | null>;

function safeAbsolute(root: string, path: string): string | null {
  const rootReal = resolve(root);
  const absolute = resolve(rootReal, path);
  if (absolute !== rootReal && !absolute.startsWith(`${rootReal}${sep}`)) return null;
  return absolute;
}

/** Hash one in-scope source file; null when absent/unreadable/escaping. */
export function hashCodeFile(root: string, path: string): string | null {
  const absolute = safeAbsolute(root, path);
  if (!absolute) return null;
  try {
    return createHash("sha256").update(readFileSync(absolute)).digest("hex");
  } catch {
    return null;
  }
}

/**
 * Capture the code baseline a proposal was planned against: every file the
 * implementation scope authorizes, hashed. Approving later re-hashes the
 * same paths, so hand edits made during review are detected instead of the
 * plan silently implementing against new code.
 */
export function captureCodeBaseline(root: string, paths: Iterable<string>): CodeBaseline {
  const baseline: CodeBaseline = {};
  for (const path of [...paths].sort()) {
    if (!safeAbsolute(root, path)) continue;
    baseline[path] = hashCodeFile(root, path);
  }
  return baseline;
}

/** Paths whose current content differs from the captured baseline. */
export function codeDriftPaths(root: string, baseline: CodeBaseline | undefined): string[] {
  if (!baseline) return [];
  const drifted: string[] = [];
  for (const [path, hash] of Object.entries(baseline)) {
    if (hashCodeFile(root, path) !== hash) drifted.push(path);
  }
  return drifted.sort();
}

export interface ProposalFileEnvelope {
  version: 1;
  savedAt: string;
  proposal: Record<string, unknown>;
}

export function serializeProposalFile(proposal: unknown): string {
  const envelope: ProposalFileEnvelope = {
    version: 1,
    savedAt: new Date().toISOString(),
    proposal: proposal as Record<string, unknown>,
  };
  return JSON.stringify(envelope, null, 2);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export interface ProposalFileParse {
  proposal: Record<string, unknown> | null;
  /** Why the file could not be used; null on success. */
  error: string | null;
}

/**
 * Parse + shape-check a persisted proposal, reporting why it failed. A
 * corrupt or old-format file must not silently vanish: the session backs
 * the original up, tells the user, and refuses to overwrite it.
 */
export function parseProposalFileDetailed(text: string): ProposalFileParse {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return {
      proposal: null,
      error: `invalid JSON (${error instanceof Error ? error.message : String(error)})`,
    };
  }
  if (!isRecord(parsed)) return { proposal: null, error: "the top level is not an object" };
  if (parsed.version !== 1) {
    return {
      proposal: null,
      error: `unsupported format version ${JSON.stringify(parsed.version ?? null)} (expected 1)`,
    };
  }
  if (!isRecord(parsed.proposal)) return { proposal: null, error: "missing proposal object" };
  const proposal = parsed.proposal;
  if (typeof proposal.id !== "string" || !proposal.id)
    return { proposal: null, error: "proposal.id is missing" };
  if (!isRecord(proposal.intent)) return { proposal: null, error: "proposal.intent is malformed" };
  if (!Array.isArray(proposal.ops) || !Array.isArray(proposal.touches))
    return { proposal: null, error: "proposal.ops/touches are malformed" };
  if (!isRecord(proposal.baseSnapshot) || !isRecord(proposal.targetSnapshot))
    return { proposal: null, error: "proposal snapshots are malformed" };
  if (!isRecord(proposal.diff)) return { proposal: null, error: "proposal.diff is malformed" };
  for (const key of ["baseHash", "targetHash", "diffHash", "createdAt"] as const) {
    if (typeof proposal[key] !== "string")
      return { proposal: null, error: `proposal.${key} is missing` };
  }
  // Only undecided proposals are ever persisted; anything else is stale cache.
  if (proposal.status !== "in_review" && proposal.status !== "stale")
    return {
      proposal: null,
      error: `proposal.status ${JSON.stringify(proposal.status ?? null)} is not pending review`,
    };
  return { proposal, error: null };
}

/**
 * Parse + shape-check a persisted proposal. Anything malformed (truncated
 * write, hand-edited cache, older format) returns null; use
 * parseProposalFileDetailed when the reason must be surfaced.
 */
export function parseProposalFile(text: string): Record<string, unknown> | null {
  return parseProposalFileDetailed(text).proposal;
}

export type RestoreDecision =
  | { action: "restore"; status: "in_review" | "stale"; staleReason?: ProposalStaleReason }
  | { action: "discard"; reason: "already-decided" };

/**
 * Decide how a persisted proposal comes back. A version already decided in
 * the WAL (approved/rejected while the cache file lingered) is discarded;
 * an architecture baseHash mismatch or code drift restores it as stale —
 * visible and re-plannable, never silently approvable.
 */
export function restoreDecision(input: {
  baseHash: string;
  currentBaseHash: string;
  driftedPaths: readonly string[];
  alreadyDecided: boolean;
}): RestoreDecision {
  if (input.alreadyDecided) return { action: "discard", reason: "already-decided" };
  if (input.currentBaseHash !== input.baseHash) {
    return { action: "restore", status: "stale", staleReason: "architecture" };
  }
  if (input.driftedPaths.length > 0) {
    return { action: "restore", status: "stale", staleReason: "code" };
  }
  return { action: "restore", status: "in_review" };
}

export interface ReplanContextInput {
  intent: Intent;
  ops: readonly ArchOp[];
  touches: readonly Touch[];
  warnings?: readonly string[];
  staleReason?: ProposalStaleReason;
  driftedPaths?: readonly string[];
  note?: string;
  originalRequest?: string;
}

const REPLAN_CONTEXT_MAX_CHARS = 12_000;

/** Serialized plan structure shared by every re-plan/revision context. */
function planStructureJson(input: ReplanContextInput): string {
  const { intent } = input;
  const structure = {
    title: intent.title,
    goal: intent.goal,
    tasks: intent.tasks.map((task) => ({
      title: task.title,
      acceptance: task.acceptance,
      ...(task.assertions?.length ? { assertions: task.assertions } : {}),
      ...(task.browserAssertions?.length ? { browserAssertions: task.browserAssertions } : {}),
      files: task.files ?? [],
    })),
    nodeIntents: intent.nodeIntents,
    ops: input.ops,
    touches: input.touches.map((touch) => ({
      nodeId: touch.nodeId,
      facetId: touch.facetId,
      reason: touch.reason,
      codeRefs: touch.codeRefs,
    })),
  };
  const structureJson = JSON.stringify(structure, null, 2);
  // Clipped with a marker so a huge plan cannot crowd out the prompt.
  return structureJson.length > REPLAN_CONTEXT_MAX_CHARS
    ? `${structureJson.slice(0, REPLAN_CONTEXT_MAX_CHARS)}\n… [previous plan structure truncated]`
    : structureJson;
}

function staleReasonLine(input: ReplanContextInput): string {
  return input.staleReason === "code"
    ? `Source code changed during review (drifted files: ${(input.driftedPaths ?? []).join(", ") || "unknown"}). Re-plan against the current code; do not assume the old file contents.`
    : input.staleReason === "conflicts"
      ? "The previous plan no longer applies cleanly to the current architecture. Re-plan against the current architecture."
      : "The approved architecture changed during review. Re-plan against the current architecture.";
}

function contextSections(input: ReplanContextInput, head: string[]): string {
  return [
    ...head,
    input.originalRequest?.trim() ? `Original user request:\n${input.originalRequest.trim()}` : "",
    input.warnings && input.warnings.length > 0
      ? `Warnings on the previous plan:\n${input.warnings.map((warning) => `- ${warning}`).join("\n")}`
      : "",
    `Previous plan structure (JSON):\n${planStructureJson(input)}`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

/**
 * Planner context for re-planning a stale proposal: the original plan
 * structure (intent/tasks/node intents/ops/touches) goes back into the
 * prompt so the new plan is an increment on the reviewed one, not a
 * from-scratch regeneration that may repeat the same shape against a moved
 * base.
 */
export function buildReplanContext(input: ReplanContextInput): string {
  return contextSections(input, [
    "Re-planning a stale proposal. The user already reviewed the plan below; keep its intent and structure where they still fit, and adjust only what the changed base requires. Do not restart from a blank slate.",
    staleReasonLine(input),
    input.note?.trim() ? `User note for this re-plan:\n${input.note.trim()}` : "",
  ]);
}

export interface RevisionContextInput extends ReplanContextInput {
  /** The user's requested changes (review feedback), verbatim. */
  feedback: string;
  /**
   * The previous proposal is architecture-only (scan sync/import, merge
   * intent, semantic refinement): its ops are architecture facts, not a
   * planner-authored implementation plan.
   */
  architectureOnly?: boolean;
}

/**
 * Planner context for the review "request changes" channel (mid-change
 * 13): the reviewed plan structure plus the user's feedback, with an
 * explicit instruction to revise incrementally — apply the feedback and
 * keep every unmentioned part as unchanged as possible — instead of the
 * old reject-and-redescribe flow that regenerated from zero and could
 * repeat the exact shape the user objected to.
 */
export function buildRevisionContext(input: RevisionContextInput): string {
  return contextSections(input, [
    "The user reviewed the plan below and requested changes instead of approving or rejecting it. Produce a revised plan: apply the requested changes, and keep every part the feedback does not mention as unchanged as possible (same tasks, files, acceptance criteria, ops and touches unless the feedback requires touching them). Do not restart from a blank slate and do not silently drop parts of the plan the user did not object to.",
    input.architectureOnly
      ? "The previous proposal is architecture-only (a scan sync/import, merge intent, or semantic refinement): its ops record architecture facts, not code to write. Preserve every op and node intent the feedback does not mention — dropping one silently loses that part of the sync. Keep the revised plan architecture-only (ops and node intents, tasks without files) unless the feedback explicitly asks for code changes."
      : "",
    input.staleReason ? staleReasonLine(input) : "",
    `Requested changes (user feedback — this overrides the previous plan wherever they conflict):\n${input.feedback.trim()}`,
  ]);
}

/**
 * Planner context carried into the next planning turn after a rejection
 * with a note: the rejected plan structure plus the rejection reason, so
 * re-describing the request cannot regenerate the same plan verbatim —
 * the reason used to survive only as a chat line the planner might ignore.
 */
export function buildRejectedContext(input: RevisionContextInput): string {
  return contextSections(input, [
    "The user rejected the previous plan below for the reason given. Do not regenerate the same plan: address the rejection reason explicitly, keep only the parts that do not conflict with it, and change whatever the reason objects to.",
    `Rejection reason (user feedback — this overrides the previous plan wherever they conflict):\n${input.feedback.trim()}`,
  ]);
}
