import type {
  ArchOp,
  ArchSnapshot,
  ConformanceResult,
  ImplementationCheck,
  Intent,
} from "../../../shared/ledger/types";
import type { StagedFileEdit } from "./file-transaction";
import type { ProviderConfig, ProviderTokenUsage } from "./provider";
import { translate, type Language } from "../../../shared/i18n";
import { completeJson } from "./provider";
import { intentAssertions } from "../../../shared/constraints";
import { truncateEvidence } from "./implementation-pipeline";

export interface AcceptanceResult {
  index: number;
  status: "pass" | "fail";
  evidence: string;
}

export function validateAcceptanceResults(
  criteria: readonly string[],
  value: unknown,
): ImplementationCheck {
  const record =
    typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
  const rawResults = Array.isArray(record.results) ? record.results : [];
  const byIndex = new Map<number, AcceptanceResult>();
  for (const raw of rawResults) {
    if (typeof raw !== "object" || raw === null) continue;
    const item = raw as Record<string, unknown>;
    if (
      Number.isInteger(item.index) &&
      typeof item.status === "string" &&
      (item.status === "pass" || item.status === "fail") &&
      typeof item.evidence === "string"
    ) {
      byIndex.set(item.index as number, {
        index: item.index as number,
        status: item.status,
        evidence: item.evidence.trim(),
      });
    }
  }
  const missing: number[] = [];
  const failed: string[] = [];
  criteria.forEach((criterion, index) => {
    const result = byIndex.get(index);
    if (!result || !result.evidence) missing.push(index + 1);
    else if (result.status !== "pass")
      failed.push(`${index + 1}. ${criterion}: ${result.evidence}`);
  });
  if (rawResults.length !== criteria.length || missing.length > 0) {
    return {
      name: "proposal acceptance",
      status: "fail",
      detail: `Acceptance review was incomplete; missing or malformed results for criteria ${missing.join(", ") || "count mismatch"}.`,
    };
  }
  return {
    name: "proposal acceptance",
    status: failed.length === 0 ? "pass" : "fail",
    detail:
      failed.length === 0
        ? `${criteria.length} approved acceptance criteria passed review.`
        : failed.join("\n"),
  };
}

/**
 * Every semantic criterion an approved intent carries: task acceptance plus
 * node-intent invariants/acceptance. Deterministic assertions are NOT in
 * here — they are evaluated by code as project checks, and the model must
 * not re-judge (or talk past) them. Use {@link hasAcceptance} for the
 * empty-acceptance guard, which assertions do satisfy.
 */
export function acceptanceCriteria(intent: Intent): string[] {
  // Filter blank items before prefixing: a whitespace-only criterion would
  // otherwise become a non-empty "Task “X”:" string and slip past the
  // empty-acceptance guard.
  const criteria = [
    ...intent.tasks.flatMap((task) =>
      task.acceptance
        .map((item) => item.trim())
        .filter(Boolean)
        .map((item) => `Task “${task.title}”: ${item}`),
    ),
    ...intent.nodeIntents.flatMap((node) => [
      ...node.invariants
        .map((item) => item.trim())
        .filter(Boolean)
        .map((item) => `Invariant for ${node.nodeId}: ${item}`),
      ...node.acceptance
        .map((item) => item.trim())
        .filter(Boolean)
        .map((item) => `Node ${node.nodeId}: ${item}`),
    ]),
  ];
  return [...new Set(criteria)];
}

/**
 * Whether an intent carries any acceptance at all: semantic criteria for
 * the model, deterministic assertions for the executor, or both. Empty
 * means verification can only fail, so callers block before implementation
 * instead of burning a full agent run to discover it.
 */
export function hasAcceptance(intent: Intent): boolean {
  return acceptanceCriteria(intent).length > 0 || intentAssertions(intent).length > 0;
}

export const ACCEPTANCE_EVIDENCE_LIMIT = 12_000;

/**
 * Per-file before/after evidence for the acceptance reviewer. Each side is
 * capped at 12k characters, but the cap is labelled in the text and in the
 * `*Truncated` flags: evidence cut mid-file must never look complete, or the
 * reviewer judges code it cannot see.
 */
export function acceptanceEvidenceFiles(edits: readonly StagedFileEdit[]): Array<{
  path: string;
  before: string;
  beforeTruncated: boolean;
  after: string;
  afterTruncated: boolean;
}> {
  return edits.map((edit) => {
    const before = edit.originalExists
      ? truncateEvidence(edit.originalContent, ACCEPTANCE_EVIDENCE_LIMIT)
      : null;
    const after =
      edit.content === null ? null : truncateEvidence(edit.content, ACCEPTANCE_EVIDENCE_LIMIT);
    return {
      path: edit.path,
      before: before ? before.text : "(new file)",
      beforeTruncated: before?.truncated ?? false,
      after: after ? after.text : "(deleted)",
      afterTruncated: after?.truncated ?? false,
    };
  });
}

export async function reviewProposalAcceptance(input: {
  provider: ProviderConfig;
  intent: Intent;
  ops: readonly ArchOp[];
  snapshot: ArchSnapshot;
  edits: readonly StagedFileEdit[];
  signal: AbortSignal;
  onUsage?: (usage: ProviderTokenUsage) => void;
  onRetryWait?: import("./provider").CompletionOptions["onRetryWait"];
  language?: Language;
}): Promise<ImplementationCheck> {
  const criteria = acceptanceCriteria(input.intent);
  if (criteria.length === 0) {
    // Assertions-only intent: every criterion was already decided by code
    // in the project-checks stage (a failure there never reaches this
    // review), so there is nothing left for the model to judge. No
    // criteria at all still fails closed.
    const assertions = intentAssertions(input.intent);
    if (assertions.length > 0) {
      return {
        name: "proposal acceptance",
        status: "pass",
        detail: `${assertions.length} deterministic assertion(s) passed as project checks; no semantic criteria required model review.`,
      };
    }
    return {
      name: "proposal acceptance",
      status: "fail",
      detail: translate(input.language ?? "zh", "error.acceptanceNoCriteria"),
    };
  }
  const paths = new Set(input.edits.map((edit) => edit.path));
  const nodes = Object.values(input.snapshot.nodes)
    .filter((node) => node.file && paths.has(node.file))
    .map((node) => ({
      id: node.id,
      level: node.level,
      kind: node.kind,
      name: node.name,
      file: node.file,
      responsibility: node.responsibility,
    }));
  const files = acceptanceEvidenceFiles(input.edits);
  const system = `You are an independent acceptance reviewer for an architecture-first coding workflow.
Compare the proposed source edits against every approved criterion. Use only the supplied proposal and code. Mark a criterion pass only when the code shown provides concrete evidence; otherwise mark it fail. A file side marked truncated (beforeTruncated/afterTruncated, with a '[truncated: ...]' note) is only partially shown; do not fail a criterion solely because the relevant code may lie beyond the truncation point, and say so in the evidence when truncation prevents a judgement. Do not infer behavior from file names or summaries. Return JSON only with exactly one result for each zero-based criterion index: {"results":[{"index":0,"status":"pass","evidence":"..."}]}.`;
  const review = await completeJson(
    input.provider,
    system,
    JSON.stringify(
      {
        intent: { title: input.intent.title, goal: input.intent.goal },
        criteria,
        approvedOps: input.ops,
        approvedNodes: nodes,
        edits: files,
      },
      null,
      2,
    ),
    {
      temperature: 0,
      maxTokens: 6_000,
      json: true,
      phase: "acceptance",
      signal: input.signal,
      onUsage: input.onUsage,
      onRetryWait: input.onRetryWait,
    },
  );
  return validateAcceptanceResults(criteria, review);
}

/** Checks that did not run (no scripts, LSP unavailable, …), for display. */
export function skippedChecks(checks: readonly ImplementationCheck[]): ImplementationCheck[] {
  return checks.filter((check) => check.status === "skip");
}

/**
 * Whether an implementation counts as verified. A skipped check (project has
 * no typecheck/test/lint scripts, language server unavailable, reuse guard
 * had nothing to compare) must not block verification forever — those are
 * properties of the project, not of the change — but a real failure always
 * blocks, and at least one check must actually have passed so an all-skip
 * record cannot verify vacuously. Conformance must be present and passing.
 *
 * NOTE: the WAL fold derives the persisted version status with its own
 * all-pass rule (electron/core/wal/fold.ts `isVerified`); keep the two in
 * sync or the chat message and the version status will disagree.
 */
export function implementationVerified(
  checks: readonly ImplementationCheck[],
  conformance: readonly ConformanceResult[],
): boolean {
  if (conformance.length === 0) return false;
  if (!conformance.every((result) => result.status === "pass")) return false;
  if (checks.some((check) => check.status === "fail")) return false;
  return checks.some((check) => check.status === "pass");
}
