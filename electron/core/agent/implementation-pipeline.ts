import { existsSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ImplementationCheck } from "../../../shared/ledger/types";
import type { StagedFileEdit } from "./file-transaction";
import { normalizeProjectPath } from "./path-safety";

/**
 * Verification pipeline for one approved implementation, plus the retained
 * failure state that lets a retry (or an acceptance-only re-run) pick up
 * where the previous attempt stopped instead of starting blind.
 *
 * Order is the whole point: staged edits are materialized into the isolated
 * workspace first, project checks run against the NEW code there, a bounded
 * repair loop merges repair edits back into the staging area and re-checks,
 * the acceptance review runs next, and only then does anything commit to
 * the real project. Bad code never lands first and gets judged afterwards.
 */

export type ImplementationFailureStage =
  | "worker"
  | "staging"
  | "project-checks"
  | "acceptance"
  | "acceptance-call"
  | "integration"
  | "no-changes";

/** One staged file kept after a failed attempt, with its original baseline. */
export interface RetainedStagedEdit {
  path: string;
  content: string | null;
  originalExists: boolean;
  originalContent: string;
}

/**
 * Everything a failed implementation attempt leaves behind: the staged edits
 * (so the work is not lost), the evidence (acceptance opinion, check output,
 * error reason) and whether the failure was only the acceptance *call*
 * itself (429/timeout), in which case re-running acceptance alone against
 * the retained staging is enough — no need to re-run the implementation.
 */
export interface RetainedImplementation {
  versionId: string;
  stage: ImplementationFailureStage;
  reason: string;
  acceptanceDetail?: string;
  projectChecks: ImplementationCheck[];
  edits: RetainedStagedEdit[];
  summary: string;
  notes: string[];
  warnings: string[];
  /** True only when the acceptance call itself failed and edits are retained. */
  reacceptOnly: boolean;
  retainedAt: string;
  /**
   * Set when the staged edits exceeded the retained-storage size cap and
   * were dropped, keeping evidence only (see retained-store). The retry
   * then re-derives the edits instead of seeding them back; the user is
   * told explicitly rather than discovering an empty staging area.
   */
  editsDropped?: { bytes: number; limit: number };
}

export function toRetainedEdits(edits: readonly StagedFileEdit[]): RetainedStagedEdit[] {
  return edits.map((edit) => ({
    path: edit.path,
    content: edit.content,
    originalExists: edit.originalExists,
    originalContent: edit.originalContent,
  }));
}

/** Cap one evidence blob, saying so when it was cut — silent truncation misleads reviewers. */
export function truncateEvidence(
  content: string,
  limit = 12_000,
): { text: string; truncated: boolean; originalLength: number } {
  if (content.length <= limit) {
    return { text: content, truncated: false, originalLength: content.length };
  }
  return {
    text: `${content.slice(0, limit)}\n… [truncated: showing first ${limit} of ${content.length} characters]`,
    truncated: true,
    originalLength: content.length,
  };
}

/**
 * The failure-evidence block injected into a retry's task. The previous
 * attempt's staged edits are seeded back into the worker's staging area, so
 * the model fixes them in place instead of re-deriving the whole change —
 * and it is told exactly why the last attempt failed.
 */
export function formatFailureEvidence(retained: RetainedImplementation): string {
  const lines: string[] = [
    "PREVIOUS ATTEMPT FAILED — fix it, do not start over.",
    `Failure stage: ${retained.stage}`,
    `Failure reason:\n${truncateEvidence(retained.reason, 4_000).text}`,
  ];
  if (retained.acceptanceDetail) {
    lines.push(
      `Acceptance review opinion:\n${truncateEvidence(retained.acceptanceDetail, 4_000).text}`,
    );
  }
  const failing = retained.projectChecks.filter((check) => check.status === "fail");
  if (failing.length > 0) {
    lines.push(
      `Failing project checks:\n${failing
        .map((check) => `${check.name}:\n${truncateEvidence(check.detail, 4_000).text}`)
        .join("\n\n")}`,
    );
  }
  if (retained.edits.length > 0) {
    lines.push(
      `The previous attempt's staged edits are already seeded in your staging area (${retained.edits
        .map((edit) => edit.path)
        .join(
          ", ",
        )}). Read them, fix what the failure evidence points at, and keep the parts that were already correct. Do not redo the whole implementation.`,
    );
  }
  if (retained.editsDropped) {
    lines.push(
      "The previous attempt's staged edits exceeded the retained-storage size cap and were not kept; only this evidence survived. Re-derive the edits, using the failure evidence above.",
    );
  }
  if (retained.summary.trim()) {
    lines.push(
      `Previous attempt summary:\n${truncateEvidence(retained.summary.trim(), 2_000).text}`,
    );
  }
  return lines.join("\n\n");
}

/**
 * Write staged edits into an isolated workspace so project checks (and the
 * repair agent) see the new code. Syncs every staged entry, including ones
 * a repair reverted back to their original content, so the workspace never
 * keeps an intermediate state. `resolvePath` lets the session enforce its
 * symlink-aware write guard; the default is a plain project-relative join.
 */
export function materializeStagedEdits(
  workspaceRoot: string,
  edits: readonly RetainedStagedEdit[],
  resolvePath: (path: string) => string = (path) => join(workspaceRoot, normalizeProjectPath(path)),
): void {
  for (const edit of edits) {
    const absolute = resolvePath(edit.path);
    if (edit.content === null) {
      if (existsSync(absolute)) unlinkSync(absolute);
    } else {
      mkdirSync(dirname(absolute), { recursive: true });
      writeFileSync(absolute, edit.content, "utf8");
    }
  }
}

export interface RepairOutcome {
  edits: unknown[];
  summary: string;
  warnings: string[];
}

export interface VerificationPipelineDeps<E> {
  /** Write the current staged edits into the isolated workspace. */
  materialize: (edits: E) => void | Promise<void>;
  /** Project checks against the materialized workspace (new code). */
  runChecks: () => Promise<ImplementationCheck[]>;
  /**
   * One repair pass for the failing checks. Returns the repair agent's raw
   * edits; throwing means the repair itself failed (provider error etc.).
   */
  repair: (failing: ImplementationCheck[], round: number) => Promise<RepairOutcome>;
  /**
   * Merge raw repair edits into the staging area. Must return the new staged
   * set plus any staging errors (patch/scope problems); errors abort the
   * pipeline with the partially merged staging retained.
   */
  mergeRepair: (edits: unknown[]) => { staged: E; errors: string[] };
  /** Acceptance review over the staged edits. Throwing = the call failed. */
  acceptance: (edits: E) => Promise<ImplementationCheck>;
  /** Commit staged edits to the real project. Runs only after acceptance passes. */
  commit: (edits: E) => Promise<void>;
  isAborted?: () => boolean;
}

export interface VerificationPipelineResult<E> {
  staged: E;
  projectChecks: ImplementationCheck[];
  acceptanceCheck: ImplementationCheck;
  repairRounds: number;
  repairSummaries: string[];
  warnings: string[];
}

/** Pipeline failure carrying the latest staged set and evidence for retention. */
export class ImplementationPipelineError<E = StagedFileEdit[]> extends Error {
  readonly stage: ImplementationFailureStage;
  readonly staged: E;
  readonly projectChecks: ImplementationCheck[];
  readonly acceptanceCheck: ImplementationCheck | null;
  readonly repairRounds: number;
  readonly warnings: string[];

  constructor(input: {
    stage: ImplementationFailureStage;
    message: string;
    staged: E;
    projectChecks?: ImplementationCheck[];
    acceptanceCheck?: ImplementationCheck | null;
    repairRounds?: number;
    warnings?: string[];
    cause?: unknown;
  }) {
    super(input.message);
    if (input.cause !== undefined) {
      Object.assign(this, { cause: input.cause });
    }
    this.name = "ImplementationPipelineError";
    this.stage = input.stage;
    this.staged = input.staged;
    this.projectChecks = input.projectChecks ?? [];
    this.acceptanceCheck = input.acceptanceCheck ?? null;
    this.repairRounds = input.repairRounds ?? 0;
    this.warnings = input.warnings ?? [];
  }
}

export const MAX_REPAIR_ROUNDS = 2;

/**
 * materialize → project checks → bounded repair loop (merge + re-check) →
 * acceptance → commit. A repair summary is only reported once its edits were
 * merged and re-checked; if checks still fail, the pipeline throws with the
 * staged edits and check output attached, and nothing has been committed.
 *
 * `skipProjectChecks` is the acceptance-only re-run: the retained edits
 * already passed checks in the attempt whose acceptance call failed, so the
 * prior check results are carried into the record instead of re-running.
 */
export async function runVerificationPipeline<E>(
  initial: E,
  deps: VerificationPipelineDeps<E>,
  options: {
    maxRepairRounds?: number;
    skipProjectChecks?: boolean;
    priorProjectChecks?: ImplementationCheck[];
  } = {},
): Promise<VerificationPipelineResult<E>> {
  const maxRepairRounds = options.maxRepairRounds ?? MAX_REPAIR_ROUNDS;
  const warnings: string[] = [];
  const repairSummaries: string[] = [];
  let staged = initial;
  let projectChecks: ImplementationCheck[] = options.priorProjectChecks ?? [];
  let repairRounds = 0;

  if (!options.skipProjectChecks) {
    await deps.materialize(staged);
    projectChecks = await deps.runChecks();
    let failing = projectChecks.filter((check) => check.status === "fail");
    while (failing.length > 0 && repairRounds < maxRepairRounds && !deps.isAborted?.()) {
      repairRounds += 1;
      let repair: RepairOutcome;
      try {
        repair = await deps.repair(failing, repairRounds);
      } catch (error) {
        if (deps.isAborted?.()) throw error;
        warnings.push(
          `Repair pass ${repairRounds} failed: ${error instanceof Error ? error.message : String(error)}`,
        );
        break;
      }
      warnings.push(...repair.warnings);
      if (repair.edits.length === 0) {
        // The repair agent claims (or implies) a fix but staged nothing:
        // that claim must not reach the summary as if it were true.
        warnings.push(
          `Repair pass ${repairRounds} produced no edits; its summary was discarded and the failing checks stand.`,
        );
        break;
      }
      const merged = deps.mergeRepair(repair.edits);
      staged = merged.staged;
      if (merged.errors.length > 0) {
        throw new ImplementationPipelineError({
          stage: "staging",
          message: merged.errors.join("\n"),
          staged,
          projectChecks,
          repairRounds,
          warnings,
        });
      }
      // Only now — edits merged — may the repair summary be reported, and
      // the re-check below decides whether the fix actually worked.
      if (repair.summary.trim()) repairSummaries.push(repair.summary.trim());
      await deps.materialize(staged);
      projectChecks = await deps.runChecks();
      failing = projectChecks.filter((check) => check.status === "fail");
    }
    if (failing.length > 0) {
      throw new ImplementationPipelineError({
        stage: "project-checks",
        message: `Project checks failed (${failing.map((check) => check.name).join(", ")}) after ${repairRounds} repair round(s); nothing was written to the project.`,
        staged,
        projectChecks,
        repairRounds,
        warnings,
      });
    }
  }

  if (options.skipProjectChecks) {
    // Acceptance-only re-run: the prior checks are the only evidence the
    // deterministic stage passed. If any of them failed (project checks,
    // plan assertions, standing constraints), the model acceptance review
    // must not be able to release the retained edits anyway.
    const priorFailing = projectChecks.filter((check) => check.status === "fail");
    if (priorFailing.length > 0) {
      throw new ImplementationPipelineError({
        stage: "project-checks",
        message: `Prior project checks failed (${priorFailing.map((check) => check.name).join(", ")}); an acceptance-only re-run cannot override deterministic failures.`,
        staged,
        projectChecks,
        repairRounds,
        warnings,
      });
    }
  }

  // Cancellation between stages must stop the pipeline before acceptance
  // and, critically, before commit: a run cancelled during project checks
  // must never land files or proceed as if it finished.
  if (deps.isAborted?.()) {
    const error = new Error("Implementation cancelled");
    error.name = "AbortError";
    throw error;
  }
  let acceptanceCheck: ImplementationCheck;
  try {
    acceptanceCheck = await deps.acceptance(staged);
  } catch (error) {
    if (deps.isAborted?.()) throw error;
    throw new ImplementationPipelineError({
      stage: "acceptance-call",
      message: error instanceof Error ? error.message : String(error),
      staged,
      projectChecks,
      repairRounds,
      warnings,
      cause: error,
    });
  }
  if (acceptanceCheck.status !== "pass") {
    throw new ImplementationPipelineError({
      stage: "acceptance",
      message: acceptanceCheck.detail,
      staged,
      projectChecks,
      acceptanceCheck,
      repairRounds,
      warnings,
    });
  }

  if (deps.isAborted?.()) {
    const error = new Error("Implementation cancelled");
    error.name = "AbortError";
    throw error;
  }
  try {
    await deps.commit(staged);
  } catch (error) {
    if (deps.isAborted?.()) throw error;
    throw new ImplementationPipelineError({
      stage: "integration",
      message: error instanceof Error ? error.message : String(error),
      staged,
      projectChecks,
      acceptanceCheck,
      repairRounds,
      warnings,
      cause: error,
    });
  }

  return { staged, projectChecks, acceptanceCheck, repairRounds, repairSummaries, warnings };
}
