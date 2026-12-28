/**
 * Structured acceptance report attached to implementation chat messages.
 *
 * The verification pipeline (electron/core/agent/implementation-pipeline.ts
 * + session runChecks) really has four gates, in order:
 *   1. project-checks — the project's own typecheck/test/lint scripts
 *      (plus the opt-in startup smoke check), run against the new code;
 *   2. assertions — deterministic plan assertions evaluated by code;
 *   3. constraints — enabled standing rules evaluated by code;
 *   4. model-acceptance — the model reviewing semantic criteria.
 * Gates 1–3 are deterministic: a failure is a hard failure the model
 * acceptance review cannot release (the pipeline throws before acceptance,
 * and an acceptance-only re-run refuses prior deterministic failures).
 * An assertions-only intent skips gate 4 entirely — there is nothing
 * semantic left to judge. Post-commit checks (architecture conformance,
 * reuse, language) are not gates; they ride along as `otherChecks` so a
 * committed-but-unverified result never hides them.
 *
 * Pure module: the builder classifies the flat ImplementationCheck list the
 * pipeline already produces; the sanitizer validates reports read back
 * from chat.json (malformed sub-entries drop, a fundamentally malformed
 * report drops whole — the message itself always survives, mirroring the
 * toolEvents degradation).
 */
import type { ImplementationCheck } from "./arch/types";
import { parseCheckArtifacts, type CheckArtifact } from "./ledger/types";
import { describeConstraintRule, type ConstraintRule } from "./constraints";

export type AcceptanceGateId = "project-checks" | "assertions" | "constraints" | "model-acceptance";

export type AcceptanceGateStatus = "pass" | "fail" | "skip" | "not-run";

export type AcceptanceSkipReason =
  | "no-assertions"
  | "no-constraints"
  | "assertions-only"
  | "not-run"
  | "call-failed";

export interface AcceptanceGateCheck {
  name: string;
  status: "pass" | "fail" | "skip";
  detail: string;
  /**
   * Evidence files the check produced (browser screenshot / console log /
   * DOM snapshot), passed through from ImplementationCheck.artifacts.
   * Optional: reports written before artifacts existed simply have none.
   */
  artifacts?: CheckArtifact[];
}

export interface AcceptanceGate {
  id: AcceptanceGateId;
  status: AcceptanceGateStatus;
  /** Who decides this gate; deterministic failures cannot be model-released. */
  authority: "deterministic" | "model";
  /** True when a deterministic gate failed: no model verdict can override it. */
  hardFailure: boolean;
  skipReason?: AcceptanceSkipReason;
  checks: AcceptanceGateCheck[];
  passed: number;
  failed: number;
  skipped: number;
}

/** One standing rule that intercepted (failed) this attempt. */
export interface ConstraintIntercept {
  ruleId?: string;
  ruleName: string;
  ruleKind?: string;
  /** Where the rule came from, when the rule record is available. */
  source?: string;
  approvedBy?: string;
  approvedAt?: string;
  enabled?: boolean;
  /** One-line description of what the rule forbids, when known. */
  description?: string;
  /** What was actually blocked (check detail: hits / command output). */
  detail: string;
}

/**
 * The four-cell landing ledger: files, line delta, tokens, duration.
 * `tokens`/`durationMs` are null when the attempt has no real measurement
 * (never invented); the UI labels those cells as no-data.
 */
export interface LandingLedger {
  /** True only when the staged edits were committed to the real project. */
  committed: boolean;
  fileCount: number;
  files: string[];
  addedLines: number;
  deletedLines: number;
  tokens: number | null;
  durationMs: number | null;
}

export interface AcceptanceReport {
  version: 1;
  outcome: "pass" | "fail";
  failureStage?: string;
  gates: AcceptanceGate[];
  intercepts: ConstraintIntercept[];
  /** Post-commit checks that are not pipeline gates (conformance, reuse…). */
  otherChecks: AcceptanceGateCheck[];
  ledger: LandingLedger;
}

export interface AcceptanceReportEdit {
  path: string;
  content: string | null;
  originalExists: boolean;
  originalContent: string;
}

export interface AcceptanceReportInput {
  outcome: "pass" | "fail";
  failureStage?: string;
  /**
   * Flat check list from the pipeline's deterministic stage, or null when
   * the attempt never reached it (worker/staging failure).
   */
  projectChecks: readonly ImplementationCheck[] | null;
  acceptanceCheck?: ImplementationCheck | null;
  acceptanceState: "ran" | "assertions-only" | "not-run" | "call-failed";
  /** Error text when the acceptance call itself failed. */
  acceptanceCallError?: string;
  assertionCount?: number;
  /** Enabled rules as loaded for this attempt (metadata for intercepts). */
  constraintRules?: readonly ConstraintRule[];
  otherChecks?: readonly ImplementationCheck[];
  edits: readonly AcceptanceReportEdit[];
  committed: boolean;
  tokens: number | null;
  durationMs: number | null;
}

const GATE_ORDER: AcceptanceGateId[] = [
  "project-checks",
  "assertions",
  "constraints",
  "model-acceptance",
];

const MAX_CHECKS_PER_GATE = 40;
const MAX_ARTIFACTS_PER_CHECK = 12;
const MAX_DETAIL_CHARS = 4_000;
const MAX_FILES = 60;

function cap(text: string, max = MAX_DETAIL_CHARS): string {
  return text.length > max ? `${text.slice(0, max)}\n… [truncated]` : text;
}

function toGateCheck(check: ImplementationCheck): AcceptanceGateCheck {
  const artifacts = parseCheckArtifacts(check.artifacts).slice(0, MAX_ARTIFACTS_PER_CHECK);
  return {
    name: check.name.slice(0, 300),
    status: check.status,
    detail: cap(check.detail),
    ...(artifacts.length > 0 ? { artifacts } : {}),
  };
}

function gateFromChecks(
  id: AcceptanceGateId,
  checks: AcceptanceGateCheck[],
  empty: { status: AcceptanceGateStatus; skipReason?: AcceptanceSkipReason },
): AcceptanceGate {
  const passed = checks.filter((check) => check.status === "pass").length;
  const failed = checks.filter((check) => check.status === "fail").length;
  const skipped = checks.filter((check) => check.status === "skip").length;
  const status: AcceptanceGateStatus =
    checks.length === 0 ? empty.status : failed > 0 ? "fail" : passed > 0 ? "pass" : "skip";
  return {
    id,
    status,
    authority: id === "model-acceptance" ? "model" : "deterministic",
    hardFailure: id !== "model-acceptance" && status === "fail",
    ...(checks.length === 0 && empty.skipReason ? { skipReason: empty.skipReason } : {}),
    checks: checks.slice(0, MAX_CHECKS_PER_GATE),
    passed,
    failed,
    skipped,
  };
}

/** Line-level +/- between two texts (LCS after trimming common affixes). */
export function lineDelta(before: string, after: string): { added: number; deleted: number } {
  const split = (text: string): string[] =>
    text === "" ? [] : text.replace(/\n$/, "").split("\n");
  const a = split(before);
  const b = split(after);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1;
    endB -= 1;
  }
  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  if (midA.length === 0) return { added: midB.length, deleted: 0 };
  if (midB.length === 0) return { added: 0, deleted: midA.length };
  if (midA.length * midB.length > 1_000_000) {
    // Huge rewrite: multiset difference instead of an O(n·m) table.
    const counts = new Map<string, number>();
    for (const line of midA) counts.set(line, (counts.get(line) ?? 0) + 1);
    let added = 0;
    for (const line of midB) {
      const count = counts.get(line) ?? 0;
      if (count > 0) counts.set(line, count - 1);
      else added += 1;
    }
    let deleted = 0;
    for (const count of counts.values()) deleted += count;
    return { added, deleted };
  }
  let previous = Array.from({ length: midB.length + 1 }, () => 0);
  for (let i = 1; i <= midA.length; i += 1) {
    const current = Array.from({ length: midB.length + 1 }, () => 0);
    for (let j = 1; j <= midB.length; j += 1) {
      current[j] =
        midA[i - 1] === midB[j - 1]
          ? (previous[j - 1] ?? 0) + 1
          : Math.max(previous[j] ?? 0, current[j - 1] ?? 0);
    }
    previous = current;
  }
  const common = previous[midB.length] ?? 0;
  return { added: midB.length - common, deleted: midA.length - common };
}

export function buildAcceptanceReport(input: AcceptanceReportInput): AcceptanceReport {
  const checks = input.projectChecks;
  const reachedChecks = checks !== null;
  const project: AcceptanceGateCheck[] = [];
  const assertions: AcceptanceGateCheck[] = [];
  const constraints: AcceptanceGateCheck[] = [];
  for (const check of checks ?? []) {
    if (check.name.startsWith("assertion:") || check.name.startsWith("browser:"))
      assertions.push(toGateCheck(check));
    else if (check.name.startsWith("constraint:")) constraints.push(toGateCheck(check));
    else if (check.name === "proposal acceptance") continue;
    else project.push(toGateCheck(check));
  }

  const assertionCount = input.assertionCount ?? assertions.length;
  const rules = input.constraintRules ?? [];
  const gates: AcceptanceGate[] = [
    gateFromChecks("project-checks", project, {
      status: reachedChecks ? "skip" : "not-run",
      ...(reachedChecks ? {} : { skipReason: "not-run" as const }),
    }),
    gateFromChecks("assertions", assertions, {
      status: !reachedChecks || assertionCount > 0 ? "not-run" : "skip",
      skipReason: !reachedChecks || assertionCount > 0 ? "not-run" : "no-assertions",
    }),
    gateFromChecks("constraints", constraints, {
      status: !reachedChecks || rules.length > 0 ? "not-run" : "skip",
      skipReason: !reachedChecks || rules.length > 0 ? "not-run" : "no-constraints",
    }),
  ];

  if (input.acceptanceState === "assertions-only") {
    gates.push({
      ...gateFromChecks(
        "model-acceptance",
        input.acceptanceCheck ? [toGateCheck(input.acceptanceCheck)] : [],
        { status: "skip", skipReason: "assertions-only" },
      ),
      status: "skip",
      skipReason: "assertions-only",
      hardFailure: false,
    });
  } else if (input.acceptanceState === "call-failed") {
    gates.push({
      ...gateFromChecks(
        "model-acceptance",
        [
          {
            name: "proposal acceptance",
            status: "fail",
            detail: cap(input.acceptanceCallError ?? ""),
          },
        ],
        { status: "fail" },
      ),
      skipReason: "call-failed",
    });
  } else if (input.acceptanceState === "ran" && input.acceptanceCheck) {
    gates.push(
      gateFromChecks("model-acceptance", [toGateCheck(input.acceptanceCheck)], {
        status: "not-run",
        skipReason: "not-run",
      }),
    );
  } else {
    gates.push(
      gateFromChecks("model-acceptance", [], {
        status: "not-run",
        skipReason: "not-run",
      }),
    );
  }

  const intercepts: ConstraintIntercept[] = constraints
    .filter((check) => check.status === "fail")
    .map((check) => {
      const ruleName = check.name.slice("constraint:".length).trim();
      const rule = rules.find((candidate) => candidate.name === ruleName);
      return {
        ...(rule ? { ruleId: rule.id } : {}),
        ruleName,
        ...(rule ? { ruleKind: rule.kind } : {}),
        ...(rule ? { source: rule.source } : {}),
        ...(rule?.approvedBy ? { approvedBy: rule.approvedBy } : {}),
        ...(rule?.approvedAt ? { approvedAt: rule.approvedAt } : {}),
        ...(rule ? { enabled: rule.enabled } : {}),
        ...(rule ? { description: describeConstraintRule(rule) } : {}),
        detail: check.detail,
      };
    });

  let addedLines = 0;
  let deletedLines = 0;
  for (const edit of input.edits) {
    const delta = lineDelta(edit.originalExists ? edit.originalContent : "", edit.content ?? "");
    addedLines += delta.added;
    deletedLines += delta.deleted;
  }

  return {
    version: 1,
    outcome: input.outcome,
    ...(input.failureStage ? { failureStage: input.failureStage.slice(0, 80) } : {}),
    gates,
    intercepts,
    otherChecks: (input.otherChecks ?? []).map(toGateCheck).slice(0, MAX_CHECKS_PER_GATE),
    ledger: {
      committed: input.committed,
      fileCount: input.edits.length,
      files: input.edits.map((edit) => edit.path.slice(0, 300)).slice(0, MAX_FILES),
      addedLines,
      deletedLines,
      tokens:
        typeof input.tokens === "number" && Number.isFinite(input.tokens) && input.tokens >= 0
          ? Math.round(input.tokens)
          : null,
      durationMs:
        typeof input.durationMs === "number" &&
        Number.isFinite(input.durationMs) &&
        input.durationMs >= 0
          ? Math.round(input.durationMs)
          : null,
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cleanString(value: unknown, max: number): string | undefined {
  return typeof value === "string" && value ? value.slice(0, max) : undefined;
}

function cleanCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function cleanNullableCount(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.round(value)
    : null;
}

function sanitizeCheck(value: unknown): AcceptanceGateCheck | null {
  if (!isRecord(value)) return null;
  const name = cleanString(value.name, 300);
  if (!name) return null;
  if (value.status !== "pass" && value.status !== "fail" && value.status !== "skip") return null;
  // Old records have no artifacts field; malformed entries drop individually
  // via the shared sanitizer instead of sinking the whole check.
  const artifacts = parseCheckArtifacts(value.artifacts).slice(0, MAX_ARTIFACTS_PER_CHECK);
  return {
    name,
    status: value.status,
    detail: typeof value.detail === "string" ? cap(value.detail) : "",
    ...(artifacts.length > 0 ? { artifacts } : {}),
  };
}

function sanitizeChecks(value: unknown): AcceptanceGateCheck[] {
  if (!Array.isArray(value)) return [];
  return value
    .map(sanitizeCheck)
    .filter((check): check is AcceptanceGateCheck => check !== null)
    .slice(0, MAX_CHECKS_PER_GATE);
}

const GATE_STATUSES: AcceptanceGateStatus[] = ["pass", "fail", "skip", "not-run"];
const SKIP_REASONS: AcceptanceSkipReason[] = [
  "no-assertions",
  "no-constraints",
  "assertions-only",
  "not-run",
  "call-failed",
];

function sanitizeGate(value: unknown): AcceptanceGate | null {
  if (!isRecord(value)) return null;
  if (!GATE_ORDER.includes(value.id as AcceptanceGateId)) return null;
  if (!GATE_STATUSES.includes(value.status as AcceptanceGateStatus)) return null;
  const id = value.id as AcceptanceGateId;
  const checks = sanitizeChecks(value.checks);
  return {
    id,
    status: value.status as AcceptanceGateStatus,
    authority: id === "model-acceptance" ? "model" : "deterministic",
    hardFailure: id !== "model-acceptance" && value.status === "fail",
    ...(SKIP_REASONS.includes(value.skipReason as AcceptanceSkipReason)
      ? { skipReason: value.skipReason as AcceptanceSkipReason }
      : {}),
    checks,
    passed: checks.filter((check) => check.status === "pass").length,
    failed: checks.filter((check) => check.status === "fail").length,
    skipped: checks.filter((check) => check.status === "skip").length,
  };
}

function sanitizeIntercept(value: unknown): ConstraintIntercept | null {
  if (!isRecord(value)) return null;
  const ruleName = cleanString(value.ruleName, 300);
  if (!ruleName) return null;
  return {
    ...(cleanString(value.ruleId, 160) ? { ruleId: cleanString(value.ruleId, 160) } : {}),
    ruleName,
    ...(cleanString(value.ruleKind, 80) ? { ruleKind: cleanString(value.ruleKind, 80) } : {}),
    ...(cleanString(value.source, 80) ? { source: cleanString(value.source, 80) } : {}),
    ...(cleanString(value.approvedBy, 120)
      ? { approvedBy: cleanString(value.approvedBy, 120) }
      : {}),
    ...(cleanString(value.approvedAt, 64) ? { approvedAt: cleanString(value.approvedAt, 64) } : {}),
    ...(typeof value.enabled === "boolean" ? { enabled: value.enabled } : {}),
    ...(cleanString(value.description, 500)
      ? { description: cleanString(value.description, 500) }
      : {}),
    detail: typeof value.detail === "string" ? cap(value.detail) : "",
  };
}

/**
 * Validate a report read back from disk: malformed sub-entries drop, gate
 * order/counts/authority are re-derived, and a fundamentally malformed
 * value returns undefined so the message degrades to its details text.
 */
export function sanitizeAcceptanceReport(value: unknown): AcceptanceReport | undefined {
  if (!isRecord(value) || value.version !== 1) return undefined;
  if (value.outcome !== "pass" && value.outcome !== "fail") return undefined;
  if (!Array.isArray(value.gates) || !isRecord(value.ledger)) return undefined;
  const byId = new Map<AcceptanceGateId, AcceptanceGate>();
  for (const raw of value.gates) {
    const gate = sanitizeGate(raw);
    if (gate && !byId.has(gate.id)) byId.set(gate.id, gate);
  }
  if (byId.size === 0) return undefined;
  const gates = GATE_ORDER.flatMap((id) => {
    const gate = byId.get(id);
    return gate ? [gate] : [];
  });
  const ledger = value.ledger;
  const files = Array.isArray(ledger.files)
    ? ledger.files
        .map((file) => cleanString(file, 300))
        .filter((file): file is string => Boolean(file))
        .slice(0, MAX_FILES)
    : [];
  return {
    version: 1,
    outcome: value.outcome,
    ...(cleanString(value.failureStage, 80)
      ? { failureStage: cleanString(value.failureStage, 80) }
      : {}),
    gates,
    intercepts: Array.isArray(value.intercepts)
      ? value.intercepts
          .map(sanitizeIntercept)
          .filter((intercept): intercept is ConstraintIntercept => intercept !== null)
          .slice(0, MAX_CHECKS_PER_GATE)
      : [],
    otherChecks: sanitizeChecks(value.otherChecks),
    ledger: {
      committed: ledger.committed === true,
      fileCount: cleanCount(ledger.fileCount),
      files,
      addedLines: cleanCount(ledger.addedLines),
      deletedLines: cleanCount(ledger.deletedLines),
      tokens: cleanNullableCount(ledger.tokens),
      durationMs: cleanNullableCount(ledger.durationMs),
    },
  };
}
