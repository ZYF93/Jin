import { existsSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseCheckArtifacts, type ImplementationCheck } from "../../../shared/ledger/types";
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
  | "conformance"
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

/** Extensions whose change is only really verified by building/running the UI. */
const FRONTEND_FILE = /\.(tsx|jsx|vue|svelte|astro|css|scss|sass|less|html|htm)$/i;

export function isFrontendPath(path: string): boolean {
  return FRONTEND_FILE.test(path.replace(/\\/g, "/"));
}

export function frontendPaths(paths: readonly string[]): string[] {
  return paths.filter(isFrontendPath);
}

/**
 * Deterministic runtime evidence for a frontend change: a passing build
 * (root or monorepo package variant), a passing startup smoke probe that
 * actually answered HTTP, a passing command assertion that plausibly
 * builds/renders, or a passing browser check. Typecheck/lint/test alone
 * do not prove the UI bundles or renders, so they do not count.
 *
 * Name-only trust is the failure mode here: a script called `build:docs`,
 * a check named `anything: build`, an assertion `$ echo ok`, or a smoke
 * pass that only proved the process stayed alive must not count as
 * frontend runtime evidence. Build names are restricted to the variants
 * the verify stage actually selects (plus prod/production), with an
 * optional monorepo `dir: ` prefix; command assertions must mention a
 * build/render/start tool or script; smoke must carry its HTTP answer
 * in the detail the smoke stage recorded.
 */
const BUILD_EVIDENCE_NAMES = new Set([
  "build",
  "build:app",
  "build:web",
  "build:client",
  "build:renderer",
  "build:frontend",
  "build:prod",
  "build:production",
  "compile",
]);

const RENDER_COMMAND =
  /\b(?:build(?::[a-z-]+)?|vite|webpack|rollup|esbuild|parcel|next|nuxt|astro|svelte-kit|ng\s+build|expo|storybook|playwright|cypress|preview|serve|dev|start)\b/i;

export function hasFrontendRuntimeEvidence(checks: readonly ImplementationCheck[]): boolean {
  return checks.some((check) => {
    if (check.status !== "pass") return false;
    if (check.name.startsWith("browser: ")) return true;
    if (check.name === "smoke: startup") {
      // Liveness-only smoke (no HTTP answer) proves the process did not
      // crash; it does not prove the frontend serves/renders.
      return /HTTP GET \S+ on 127\.0\.0\.1:\d+ answered [1-4]\d\d/.test(check.detail);
    }
    if (check.name.startsWith("assertion: $")) {
      const command = check.name.slice("assertion: $".length).trim();
      // `$ echo build` mentions a build; it does not run one.
      if (/^(?:echo|printf|true|:|exit\s+0)\b/.test(command)) return false;
      return RENDER_COMMAND.test(command);
    }
    if (check.name.startsWith("assertion:") || check.name.startsWith("constraint:")) return false;
    // Monorepo checks are labelled "<dir>: <script>"; the script part is
    // what must be a known build variant. A bare "<anything>: build"
    // from some other stage is not evidence either — the prefix must
    // look like a package directory (contains "/" or is a plain dir
    // name) AND the script must be a build variant; both are checked.
    const labelled = /^([A-Za-z0-9@._/-]+): ([a-z][a-z0-9:-]*)$/.exec(check.name);
    const script = labelled ? labelled[2]! : check.name;
    return BUILD_EVIDENCE_NAMES.has(script);
  });
}

/**
 * The frontend-evidence gate, evaluated over the deterministic checks
 * before acceptance/commit. Returns null when no frontend file changed or
 * evidence exists. Without evidence the change must not silently reach
 * "verified": it fails here (entering the repair loop / retention with the
 * remedy named), unless the approved plan carries an explicit waiver
 * criterion — which is reported as a visible skip quoting the waiver, so
 * the exemption is a reviewed decision, never a silent pass.
 */
export function frontendEvidenceCheck(
  changedPaths: readonly string[],
  checks: readonly ImplementationCheck[],
  waiver?: string,
): ImplementationCheck | null {
  const frontend = frontendPaths(changedPaths);
  if (frontend.length === 0) return null;
  if (hasFrontendRuntimeEvidence(checks)) return null;
  if (waiver?.trim()) {
    return {
      name: "frontend runtime evidence",
      status: "skip",
      detail:
        `No deterministic runtime evidence (passing build / startup smoke / command assertion) ` +
        `for frontend change(s): ${frontend.join(", ")}. Explicitly waived in the approved plan: ` +
        `"${waiver.trim().slice(0, 300)}"`,
    };
  }
  return {
    name: "frontend runtime evidence",
    status: "fail",
    detail:
      `Frontend change(s) have no deterministic runtime evidence: ${frontend.join(", ")}. ` +
      `Typecheck/lint/test passing does not prove the UI bundles or renders. ` +
      `Add a build script (build/build:app/build:web/…), enable the startup smoke check, ` +
      `add a browser assertion, or add a command assertion that builds/renders the UI — or state an explicit ` +
      `frontend-evidence waiver in the plan acceptance criteria for the reviewer to approve. ` +
      `Without one of these this change cannot be marked verified.`,
  };
}

/** Find an explicit frontend-evidence waiver among acceptance criteria. */
export function frontendEvidenceWaiver(criteria: readonly string[]): string | undefined {
  return criteria.find((criterion) => {
    if (!/(waiv|豁免)/i.test(criterion)) return false;
    if (!/(frontend|ui|runtime evidence|前端|界面|运行证据)/i.test(criterion)) return false;
    // A negated waiver ("do not waive…", "frontend evidence must not be
    // waived", "不豁免前端运行证据", "禁止豁免") is the opposite of a
    // waiver; keyword matching alone turned it into one.
    if (
      /(?:do\s+not|does\s+not|must\s+not|shall\s+not|never|no|not|n't|cannot|can't|without)\b[^.;。；]{0,40}\bwaiv/i.test(
        criterion,
      ) ||
      /\bwaiv\w*\b[^.;。；]{0,30}\b(?:not|never|no\s+longer)\b/i.test(criterion) ||
      /(?:不|未|无|禁止|不得|不能|不要|拒绝|取消)[^。；;]{0,12}豁免/.test(criterion) ||
      /豁免[^。；;]{0,12}(?:不成立|无效|取消|拒绝)/.test(criterion)
    ) {
      return false;
    }
    return true;
  });
}

/**
 * UI tasks (frontend files) with no executable assertion. Prose acceptance
 * for a UI change cannot be machine-checked and the model acceptance review
 * cannot see the rendered result, so the planner names these in its
 * warnings and the session approval guard blocks on them.
 */
export function uiTasksMissingAssertions(
  tasks: ReadonlyArray<{
    title: string;
    files?: readonly string[];
    assertions?: readonly unknown[];
    browserAssertions?: readonly unknown[];
  }>,
): string[] {
  return tasks
    .filter(
      (task) =>
        (task.files ?? []).some(isFrontendPath) &&
        !(task.assertions && task.assertions.length > 0) &&
        !(task.browserAssertions && task.browserAssertions.length > 0),
    )
    .map((task) => task.title);
}

export function toRetainedEdits(edits: readonly StagedFileEdit[]): RetainedStagedEdit[] {
  return edits.map((edit) => ({
    path: edit.path,
    content: edit.content,
    originalExists: edit.originalExists,
    originalContent: edit.originalContent,
  }));
}

/**
 * Cap one evidence blob, saying so when it was cut — silent truncation
 * misleads reviewers. Head AND tail survive: the first error usually sits
 * at the top of check output while the assertion diff / summary that
 * names the actual failure sits at the bottom, so a head-only cut could
 * drop exactly the line the repair agent needed.
 */
export function truncateEvidence(
  content: string,
  limit = 12_000,
): { text: string; truncated: boolean; originalLength: number } {
  if (content.length <= limit) {
    return { text: content, truncated: false, originalLength: content.length };
  }
  const head = Math.ceil(limit * 0.6);
  const tail = limit - head;
  return {
    text:
      `${content.slice(0, head)}\n… [truncated: showing first ${head} and last ${tail} ` +
      `of ${content.length} characters] …\n${content.slice(-tail)}`,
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
        .map((check) => {
          const artifacts = parseCheckArtifacts(check.artifacts);
          const artifactLines =
            artifacts.length > 0
              ? `\nevidence artifacts:\n${artifacts
                  .map(
                    (artifact) =>
                      `  - ${artifact.kind}${artifact.label ? ` (${artifact.label})` : ""}: ${artifact.path} (sha256 ${artifact.hash})`,
                  )
                  .join("\n")}`
              : "";
          return `${check.name}:\n${truncateEvidence(check.detail, 4_000).text}${artifactLines}`;
        })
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
  if (retained.stage === "conformance") {
    lines.push(
      "The previous attempt's edits already landed on disk and were recorded; " +
        "the failure above is from the post-commit checks (architecture conformance / " +
        "reuse / language). Fix the landed code in place — do not re-implement the " +
        "whole change and do not revert correct parts.",
    );
  }
  // Warnings carry repair-pass failures and tool errors from the previous
  // attempt (e.g. a shell command that could not spawn); notes carry the
  // worker's own caveats. Both were retained but never injected, so a
  // retry could repeat the exact command that already failed.
  const warnings = retained.warnings.map((warning) => warning.trim()).filter(Boolean);
  if (warnings.length > 0) {
    lines.push(
      `Previous attempt warnings / tool errors (do not repeat what already failed):\n${truncateEvidence(warnings.join("\n"), 4_000).text}`,
    );
  }
  const notes = retained.notes.map((note) => note.trim()).filter(Boolean);
  if (notes.length > 0) {
    lines.push(`Previous attempt notes:\n${truncateEvidence(notes.join("\n"), 2_000).text}`);
  }
  if (retained.summary.trim()) {
    lines.push(
      `Previous attempt summary:\n${truncateEvidence(retained.summary.trim(), 2_000).text}`,
    );
  }
  return lines.join("\n\n");
}

/**
 * One auto-repair round's history line for the NEXT round. Each repair
 * round is a fresh agent; without this it only sees the latest failing
 * checks and can re-apply the same fix that already failed to clear them.
 */
export function formatRepairHistoryEntry(input: {
  round: number;
  failingNames: readonly string[];
  summary: string;
  editCount: number;
}): string {
  const summary = input.summary.trim();
  return (
    `Repair round ${input.round}: checks still failing afterwards were ` +
    `[${input.failingNames.join(", ") || "none named"}]; it staged ${input.editCount} edit(s)` +
    (summary ? `; its summary was: ${truncateEvidence(summary, 1_000).text}` : "") +
    ". Do not repeat an approach that already failed to clear these checks; " +
    "diagnose why it did not work first."
  );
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
