import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { ImplementationCheck } from "../../../shared/arch/types";

/**
 * Changed-line coverage gate (item 11).
 *
 * Whole-project coverage thresholds punish legacy code and reward touching
 * nothing. The gate that matters for an implementation run is narrower:
 * of the lines this change added/modified, how many did the tests actually
 * execute? This module computes that from a coverage artifact the project's
 * own test run produced (lcov or Istanbul coverage-final.json) plus the
 * changed-line set derived from the staged edits.
 *
 * Honesty rules: no artifact = explicit skip, never a fabricated pass;
 * changed lines in files the artifact does not mention count as uncovered
 * only when the file is a testable source file (docs/config are excluded);
 * the threshold applies to the aggregate, with per-file detail for repair.
 */

export interface FileCoverage {
  /** Line number (1-based) -> hit count. */
  lines: Map<number, number>;
}

export type CoverageMap = Map<string, FileCoverage>;

function normalize(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\.\//, "");
}

/** Parse lcov text (`SF:` / `DA:line,hits` records). */
export function parseLcov(text: string, rootPrefix = ""): CoverageMap {
  const map: CoverageMap = new Map();
  let current: FileCoverage | null = null;
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    if (line.startsWith("SF:")) {
      let path = normalize(line.slice(3).trim());
      const prefix = normalize(rootPrefix);
      if (prefix && path.startsWith(`${prefix}/`)) path = path.slice(prefix.length + 1);
      current = map.get(path) ?? { lines: new Map() };
      map.set(path, current);
    } else if (line.startsWith("DA:") && current) {
      const [lineNo, hits] = line.slice(3).split(",");
      const parsedLine = Number(lineNo);
      const parsedHits = Number(hits);
      if (Number.isInteger(parsedLine) && parsedLine > 0 && Number.isFinite(parsedHits)) {
        current.lines.set(parsedLine, Math.max(current.lines.get(parsedLine) ?? 0, parsedHits));
      }
    } else if (line === "end_of_record") {
      current = null;
    }
  }
  return map;
}

/** Parse Istanbul `coverage-final.json` (statementMap + s counters). */
export function parseIstanbulCoverage(jsonText: string, rootPrefix = ""): CoverageMap {
  const map: CoverageMap = new Map();
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    return map;
  }
  if (typeof parsed !== "object" || parsed === null) return map;
  const prefix = normalize(rootPrefix);
  for (const [rawPath, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof value !== "object" || value === null) continue;
    const entry = value as {
      statementMap?: Record<string, { start?: { line?: unknown } }>;
      s?: Record<string, unknown>;
    };
    if (!entry.statementMap || !entry.s) continue;
    let path = normalize(rawPath);
    if (prefix && path.startsWith(`${prefix}/`)) path = path.slice(prefix.length + 1);
    const coverage: FileCoverage = { lines: new Map() };
    for (const [id, statement] of Object.entries(entry.statementMap)) {
      const line = statement.start?.line;
      const hits = entry.s[id];
      if (typeof line !== "number" || typeof hits !== "number") continue;
      coverage.lines.set(line, Math.max(coverage.lines.get(line) ?? 0, hits));
    }
    if (coverage.lines.size > 0) map.set(path, coverage);
  }
  return map;
}

const COVERAGE_CANDIDATES = [
  "coverage/lcov.info",
  "coverage/coverage-final.json",
  "lcov.info",
] as const;

/**
 * Load the NEWEST coverage artifact present under root, or null.
 * Fixed candidate order credited a stale lcov.info left by an earlier
 * run over the coverage-final.json the just-finished test run wrote.
 * `notBeforeMs` (e.g. workspace creation / check start) rejects
 * artifacts older than the run being judged — a pre-existing artifact
 * is not evidence about the new code. Callers that cannot supply it
 * still get newest-wins; the isolated workspace also excludes copied
 * coverage/ directories so a workspace artifact was produced there.
 */
export function loadCoverageArtifact(
  root: string,
  options: { notBeforeMs?: number } = {},
): { path: string; coverage: CoverageMap; mtimeMs: number } | null {
  let best: { path: string; coverage: CoverageMap; mtimeMs: number } | null = null;
  for (const candidate of COVERAGE_CANDIDATES) {
    const absolute = join(root, candidate);
    if (!existsSync(absolute)) continue;
    try {
      const mtimeMs = statSync(absolute).mtimeMs;
      if (options.notBeforeMs !== undefined && mtimeMs < options.notBeforeMs) continue;
      if (best && mtimeMs <= best.mtimeMs) continue;
      const text = readFileSync(absolute, "utf8");
      const coverage = candidate.endsWith(".json")
        ? parseIstanbulCoverage(text, normalize(root))
        : parseLcov(text, normalize(root));
      if (coverage.size > 0) best = { path: candidate, coverage, mtimeMs };
    } catch {
      // Unreadable artifact = no artifact; the gate reports skip.
    }
  }
  return best;
}

/**
 * Added/modified line numbers (1-based, in the new content) between two
 * versions of a file, via LCS on lines. Capped: past the cap every
 * non-empty line counts as changed, which only makes the gate stricter.
 */
export function changedLineNumbers(before: string, after: string): number[] {
  const a = before.split("\n");
  const b = after.split("\n");
  const CAP = 4000;
  if (a.length > CAP || b.length > CAP) {
    return b.map((_, index) => index + 1).filter((line) => isExecutableish(b[line - 1] ?? ""));
  }
  // LCS lengths, one row at a time from the end.
  const lengths: number[][] = Array.from({ length: a.length + 1 }, () =>
    Array.from({ length: b.length + 1 }, () => 0),
  );
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      lengths[i][j] =
        a[i] === b[j] ? lengths[i + 1][j + 1] + 1 : Math.max(lengths[i + 1][j], lengths[i][j + 1]);
    }
  }
  const changed: number[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      i += 1;
      j += 1;
    } else if (lengths[i + 1][j] >= lengths[i][j + 1]) {
      i += 1; // deletion: no new line
    } else {
      changed.push(j + 1);
      j += 1;
    }
  }
  while (j < b.length) {
    changed.push(j + 1);
    j += 1;
  }
  // Blank/comment-only lines are not executable; counting them (a new
  // file is mostly header comments and blanks) inflates the denominator
  // and fails files whose real lines are covered.
  return changed.filter((line) => isExecutableish(b[line - 1] ?? ""));
}

/** Blank or comment-only (//, /*, *, #) lines carry no coverage. */
function isExecutableish(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return false;
  return !/^(?:\/\/|\/\*|\*\/|\*|#)/.test(trimmed);
}

const NON_TESTABLE = /\.(?:md|markdown|txt|json|json5|ya?ml|toml|css|scss|html|svg|lock)$/i;
const TEST_FILE = /\.(?:test|spec)\.[a-z]+$/i;

export interface CoverageGateResult {
  status: "pass" | "fail" | "skip";
  /** 0..1 changed-line coverage; null when skipped. */
  ratio: number | null;
  coveredLines: number;
  totalLines: number;
  perFile: Array<{
    path: string;
    covered: number;
    total: number;
    uncoveredLines: number[];
  }>;
  detail: string;
}

export const DEFAULT_CHANGED_LINE_COVERAGE_THRESHOLD = 0.8;

/**
 * Evaluate the gate. `changedLines` maps project-relative path -> added/
 * modified line numbers in the new content. Blank/comment-only lines are
 * the caller's to filter when it has the content; here every listed line
 * that the artifact tracks (or should track) counts.
 */
export function evaluateCoverageGate(input: {
  coverage: CoverageMap | null;
  changedLines: Readonly<Record<string, readonly number[]>>;
  threshold?: number;
  artifactPath?: string;
}): CoverageGateResult {
  const threshold =
    input.threshold !== undefined && Number.isFinite(input.threshold)
      ? Math.min(1, Math.max(0, input.threshold))
      : DEFAULT_CHANGED_LINE_COVERAGE_THRESHOLD;
  if (!input.coverage || input.coverage.size === 0) {
    return {
      status: "skip",
      ratio: null,
      coveredLines: 0,
      totalLines: 0,
      perFile: [],
      detail:
        "No coverage artifact (coverage/lcov.info or coverage-final.json) was produced; " +
        "changed-line coverage not evaluated.",
    };
  }
  const perFile: CoverageGateResult["perFile"] = [];
  let coveredLines = 0;
  let totalLines = 0;
  for (const [rawPath, lines] of Object.entries(input.changedLines)) {
    const path = normalize(rawPath);
    if (NON_TESTABLE.test(path) || TEST_FILE.test(path)) continue;
    // Artifact paths may be absolute under a symlinked root the prefix
    // strip missed; fall back to a unique suffix match instead of
    // reporting every line of a covered file as uncovered.
    let fileCoverage = input.coverage.get(path);
    if (!fileCoverage) {
      const suffixMatches = [...input.coverage.entries()].filter(([key]) =>
        normalize(key).endsWith(`/${path}`),
      );
      if (suffixMatches.length === 1) fileCoverage = suffixMatches[0]![1];
    }
    const maxTrackedLine = fileCoverage ? Math.max(0, ...fileCoverage.lines.keys()) : 0;
    const uncoveredLines: number[] = [];
    let covered = 0;
    let total = 0;
    for (const line of new Set(lines)) {
      // Lines the artifact does not track (blank, comment, type-only) are
      // not executable; only count lines it knows — unless the whole file
      // is missing from the artifact (untested new code), or the line is
      // past everything the artifact tracked: appended code a stale
      // artifact never saw must count as uncovered, not vanish.
      if (fileCoverage && !fileCoverage.lines.has(line) && line <= maxTrackedLine) continue;
      total += 1;
      if ((fileCoverage?.lines.get(line) ?? 0) > 0) covered += 1;
      else uncoveredLines.push(line);
    }
    if (total === 0) continue;
    perFile.push({ path, covered, total, uncoveredLines: uncoveredLines.sort((x, y) => x - y) });
    coveredLines += covered;
    totalLines += total;
  }
  if (totalLines === 0) {
    return {
      status: "skip",
      ratio: null,
      coveredLines: 0,
      totalLines: 0,
      perFile,
      detail: "No executable changed lines to measure coverage against.",
    };
  }
  const ratio = coveredLines / totalLines;
  const percent = Math.round(ratio * 100);
  const thresholdPercent = Math.round(threshold * 100);
  const worst = [...perFile]
    .filter((file) => file.uncoveredLines.length > 0)
    .sort((a, b) => b.uncoveredLines.length - a.uncoveredLines.length)
    .slice(0, 5)
    .map(
      (file) =>
        `${file.path}: ${file.covered}/${file.total} (uncovered lines ${file.uncoveredLines
          .slice(0, 12)
          .join(", ")}${file.uncoveredLines.length > 12 ? ", …" : ""})`,
    )
    .join("; ");
  const pass = ratio >= threshold;
  return {
    status: pass ? "pass" : "fail",
    ratio,
    coveredLines,
    totalLines,
    perFile,
    detail:
      `Changed-line coverage ${percent}% (${coveredLines}/${totalLines}) ` +
      `${pass ? "meets" : "below"} the ${thresholdPercent}% gate` +
      `${input.artifactPath ? ` from ${input.artifactPath}` : ""}.` +
      (worst ? ` Uncovered: ${worst}. Add or extend tests for these lines.` : ""),
  };
}

/** Shape the gate result as a project check for the verification pipeline. */
export function coverageGateCheck(result: CoverageGateResult): ImplementationCheck {
  return { name: "changed-line coverage", status: result.status, detail: result.detail };
}
