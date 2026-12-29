import type { LspFactDiagnostic } from "./client";

/**
 * LSP semantic feedback + rename (item 12).
 *
 * Diagnostics used to be a read-only lookup tool: the implementation loop
 * never saw them unless the model remembered to ask, and renaming a symbol
 * meant text search. This module is the pure semantic layer:
 *
 * - `diffDiagnostics` / `diagnosticGate` — compare diagnostics before and
 *   after a change; only NEW errors in changed files block, pre-existing
 *   ones are context. The gate detail is written as repair feedback, so a
 *   failure feeds straight back into the repair round (回灌).
 * - WorkspaceEdit parsing/validation/application — turn an LSP rename
 *   result into staged file edits, refusing paths outside the project,
 *   overlapping edits, and edits whose expected text no longer matches
 *   (the file moved under the server).
 *
 * The live requests live on LspClient (`prepareRename` / `rename`); this
 * file never spawns a server.
 */

export interface DiagnosticDiff {
  /** Diagnostics present after but not before. */
  introduced: LspFactDiagnostic[];
  /** Diagnostics present before but not after. */
  fixed: LspFactDiagnostic[];
  /** Diagnostics present in both. */
  persisting: LspFactDiagnostic[];
}

function diagnosticKey(diagnostic: LspFactDiagnostic): string {
  // Line/character are excluded: an edit above a pre-existing error shifts
  // it without introducing it. Path+severity+message+source is the identity
  // that survives line movement; duplicates collapse, which is fine for a
  // gate (one instance blocking is enough).
  return [diagnostic.path, diagnostic.severity, diagnostic.source, diagnostic.message.trim()].join(
    "\u0000",
  );
}

export function diffDiagnostics(
  before: readonly LspFactDiagnostic[],
  after: readonly LspFactDiagnostic[],
): DiagnosticDiff {
  const beforeByKey = new Map<string, LspFactDiagnostic>();
  for (const diagnostic of before) beforeByKey.set(diagnosticKey(diagnostic), diagnostic);
  const afterKeys = new Set<string>();
  const introduced: LspFactDiagnostic[] = [];
  const persisting: LspFactDiagnostic[] = [];
  for (const diagnostic of after) {
    const key = diagnosticKey(diagnostic);
    if (afterKeys.has(key)) continue;
    afterKeys.add(key);
    if (beforeByKey.has(key)) persisting.push(diagnostic);
    else introduced.push(diagnostic);
  }
  const fixed = [...beforeByKey.entries()]
    .filter(([key]) => !afterKeys.has(key))
    .map(([, diagnostic]) => diagnostic);
  return { introduced, fixed, persisting };
}

export interface DiagnosticGateResult {
  status: "pass" | "fail" | "skip";
  introducedErrors: LspFactDiagnostic[];
  introducedWarnings: LspFactDiagnostic[];
  fixedCount: number;
  /** Repair-ready feedback text (also used as the check detail). */
  detail: string;
}

function formatDiagnostic(diagnostic: LspFactDiagnostic): string {
  const source = diagnostic.source ? ` [${diagnostic.source}]` : "";
  return `${diagnostic.path}:${diagnostic.line}:${diagnostic.character} ${diagnostic.severity}${source}: ${diagnostic.message}`;
}

/**
 * Gate a change on newly introduced diagnostics.
 *
 * `baselineCoveredFiles` is the set of files the baseline collection
 * actually received diagnostics for. A changed file outside that set has
 * no trustworthy baseline — its diagnostics are reported but do not block,
 * because "not collected" must never read as "was clean". When the caller
 * collected a full baseline it passes every changed file.
 */
export function diagnosticGate(input: {
  before: readonly LspFactDiagnostic[];
  after: readonly LspFactDiagnostic[];
  changedFiles: readonly string[];
  baselineCoveredFiles?: ReadonlySet<string>;
  /** Also block on new warnings. Default false (errors only). */
  blockOnWarnings?: boolean;
}): DiagnosticGateResult {
  const changed = new Set(input.changedFiles);
  const covered = input.baselineCoveredFiles;
  const diff = diffDiagnostics(input.before, input.after);
  const inScope = (diagnostic: LspFactDiagnostic): boolean =>
    changed.has(diagnostic.path) && (covered === undefined || covered.has(diagnostic.path));
  const introducedErrors = diff.introduced.filter(
    (diagnostic) => diagnostic.severity === "error" && inScope(diagnostic),
  );
  const introducedWarnings = diff.introduced.filter(
    (diagnostic) => diagnostic.severity === "warning" && inScope(diagnostic),
  );
  const unbaselined = diff.introduced.filter(
    (diagnostic) =>
      diagnostic.severity === "error" &&
      changed.has(diagnostic.path) &&
      covered !== undefined &&
      !covered.has(diagnostic.path),
  );

  if (changed.size === 0) {
    return {
      status: "skip",
      introducedErrors,
      introducedWarnings,
      fixedCount: diff.fixed.length,
      detail: "No changed files; LSP diagnostics not evaluated.",
    };
  }

  const blocking =
    introducedErrors.length > 0 ||
    (input.blockOnWarnings === true && introducedWarnings.length > 0);
  const lines: string[] = [];
  if (blocking) {
    lines.push(
      `LSP diagnostics: this change introduced ${introducedErrors.length} error(s)` +
        (introducedWarnings.length > 0 ? ` and ${introducedWarnings.length} warning(s)` : "") +
        ". Fix these before finishing:",
    );
    for (const diagnostic of [...introducedErrors, ...introducedWarnings].slice(0, 20)) {
      lines.push(`- ${formatDiagnostic(diagnostic)}`);
    }
  } else {
    lines.push(
      `LSP diagnostics: no new errors in changed files` +
        (diff.fixed.length > 0 ? `; ${diff.fixed.length} pre-existing diagnostic(s) fixed` : "") +
        (introducedWarnings.length > 0
          ? `; ${introducedWarnings.length} new warning(s): ${introducedWarnings
              .slice(0, 5)
              .map(formatDiagnostic)
              .join("; ")}`
          : "") +
        ".",
    );
  }
  if (unbaselined.length > 0) {
    lines.push(
      `${unbaselined.length} error(s) in files without a diagnostics baseline were not ` +
        `gated (baseline collection did not cover them): ${unbaselined
          .slice(0, 5)
          .map(formatDiagnostic)
          .join("; ")}`,
    );
  }
  return {
    status: blocking ? "fail" : "pass",
    introducedErrors,
    introducedWarnings,
    fixedCount: diff.fixed.length,
    detail: lines.join("\n"),
  };
}

/** Feedback block for a repair prompt, or null when nothing blocks. */
export function diagnosticRepairFeedback(gate: DiagnosticGateResult): string | null {
  return gate.status === "fail" ? gate.detail : null;
}

// ---------------------------------------------------------------------------
// Rename: WorkspaceEdit -> staged edits
// ---------------------------------------------------------------------------

export interface LspTextEdit {
  /** Project-relative path. */
  path: string;
  /** 1-based start line/character, 1-based end line/character (exclusive). */
  startLine: number;
  startCharacter: number;
  endLine: number;
  endCharacter: number;
  newText: string;
}

/** Caps on a rename WorkspaceEdit (L10): one identifier, bounded fan-out. */
export const MAX_RENAME_EDITS = 2_000;
export const MAX_RENAME_FILES = 500;
export const MAX_RENAME_NEW_TEXT_CHARS = 512;

export class RenameError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RenameError";
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

function position(value: unknown): { line: number; character: number } | null {
  const record = asRecord(value);
  if (typeof record.line !== "number" || typeof record.character !== "number") {
    return null;
  }
  // LSP positions are 0-based; Jin surfaces 1-based everywhere.
  return { line: record.line + 1, character: record.character + 1 };
}

/**
 * Parse an LSP WorkspaceEdit (`changes` map or `documentChanges` array)
 * into flat text edits with project-relative paths. Resource operations
 * (create/rename/delete file) are rejected explicitly: a symbol rename
 * must never silently become a file operation.
 */
export function parseWorkspaceEdit(value: unknown, root: string): LspTextEdit[] {
  const record = asRecord(value);
  const edits: LspTextEdit[] = [];
  const pushEdits = (uri: string, rawEdits: unknown): void => {
    const path = relativePathFromUri(uri, root);
    if (!path) {
      throw new RenameError(`Rename edit targets a file outside the project: ${uri}`);
    }
    if (!Array.isArray(rawEdits)) {
      throw new RenameError(`Malformed rename edits for ${path}: not an array.`);
    }
    if (edits.length + rawEdits.length > MAX_RENAME_EDITS) {
      throw new RenameError(
        `Rename returned more than ${MAX_RENAME_EDITS} edits; refusing an unbounded workspace edit.`,
      );
    }
    for (const raw of rawEdits) {
      const edit = asRecord(raw);
      const range = asRecord(edit.range);
      const start = position(range.start);
      const end = position(range.end);
      if (!start || !end || typeof edit.newText !== "string") {
        throw new RenameError(`Malformed rename edit for ${path}.`);
      }
      if (edit.newText.length > MAX_RENAME_NEW_TEXT_CHARS) {
        throw new RenameError(
          `Rename edit for ${path} has ${edit.newText.length} chars of newText; a symbol rename replaces one identifier.`,
        );
      }
      edits.push({
        path,
        startLine: start.line,
        startCharacter: start.character,
        endLine: end.line,
        endCharacter: end.character,
        newText: edit.newText,
      });
    }
  };

  const changes = asRecord(record.changes);
  for (const [uri, rawEdits] of Object.entries(changes)) pushEdits(uri, rawEdits);

  if (Array.isArray(record.documentChanges)) {
    for (const rawChange of record.documentChanges) {
      const change = asRecord(rawChange);
      if (typeof change.kind === "string") {
        throw new RenameError(
          `Rename returned a file operation (${change.kind}); refusing to apply it as a symbol rename.`,
        );
      }
      const uri = asRecord(change.textDocument).uri;
      if (typeof uri !== "string" || !uri) {
        // A documentChanges entry we cannot interpret must not be
        // silently skipped — that is a half-applied rename reported
        // as success (L10).
        throw new RenameError("Rename returned a malformed documentChanges entry.");
      }
      pushEdits(uri, change.edits);
    }
  }
  return edits;
}

function relativePathFromUri(uri: string, root: string): string | null {
  if (!uri.startsWith("file://")) return null;
  let absolute: string;
  try {
    absolute = decodeURIComponent(new URL(uri).pathname).replace(/^\/([A-Za-z]:\/)/, "$1");
  } catch {
    return null;
  }
  const normalizedRoot = root.replace(/\\/g, "/").replace(/\/$/, "");
  const normalized = absolute.replace(/\\/g, "/");
  if (normalized === normalizedRoot) return null;
  if (!normalized.startsWith(`${normalizedRoot}/`)) return null;
  const relative = normalized.slice(normalizedRoot.length + 1);
  if (!relative || relative.split("/").includes("..")) return null;
  return relative;
}

export interface RenamePlan {
  /** path -> new full content, ready to stage. */
  contents: Map<string, string>;
  editCount: number;
  files: string[];
}

/**
 * Apply rename edits to in-memory contents. Edits per file are applied
 * back-to-front so offsets stay valid; overlapping edits and out-of-range
 * positions are hard errors (the server's view of the file is stale).
 * When `expectedOldText` is given (the old symbol name), every replaced
 * span must equal it — a rename that rewrites unrelated text is refused.
 */
export function applyRenameEdits(
  edits: readonly LspTextEdit[],
  contents: ReadonlyMap<string, string>,
  options: { expectedOldText?: string; expectedNewText?: string } = {},
): RenamePlan {
  if (edits.length > MAX_RENAME_EDITS) {
    throw new RenameError(`Rename has ${edits.length} edits, over the ${MAX_RENAME_EDITS} cap.`);
  }
  // L10: newText must be exactly the requested new name. A compromised
  // or confused server could otherwise stage arbitrary code into many
  // files behind a rename the user approves as an identifier change.
  if (options.expectedNewText !== undefined) {
    assertValidSymbolName(options.expectedNewText);
    for (const edit of edits) {
      if (edit.newText !== options.expectedNewText) {
        throw new RenameError(
          `Rename edit in ${edit.path} would insert ${JSON.stringify(edit.newText.slice(0, 80))}, ` +
            `not the requested name "${options.expectedNewText}"; refusing.`,
        );
      }
    }
  }
  const byPath = new Map<string, LspTextEdit[]>();
  for (const edit of edits) {
    const list = byPath.get(edit.path) ?? [];
    list.push(edit);
    byPath.set(edit.path, list);
  }
  if (byPath.size > MAX_RENAME_FILES) {
    throw new RenameError(`Rename touches ${byPath.size} files, over the ${MAX_RENAME_FILES} cap.`);
  }
  const result = new Map<string, string>();
  for (const [path, fileEdits] of byPath) {
    const original = contents.get(path);
    if (original === undefined) {
      throw new RenameError(`Rename touches ${path}, whose content was not loaded.`);
    }
    const lines = original.split("\n");
    const offsetOf = (line: number, character: number): number => {
      if (line < 1 || line > lines.length) {
        throw new RenameError(
          `Rename edit in ${path} points at line ${line}, outside the file (${lines.length} lines).`,
        );
      }
      let offset = 0;
      for (let index = 0; index < line - 1; index += 1) {
        offset += lines[index].length + 1;
      }
      const column = Math.min(Math.max(character - 1, 0), lines[line - 1].length);
      return offset + column;
    };
    const spans = fileEdits
      .map((edit) => ({
        edit,
        start: offsetOf(edit.startLine, edit.startCharacter),
        end: offsetOf(edit.endLine, edit.endCharacter),
      }))
      .sort((a, b) => b.start - a.start);
    for (let index = 0; index + 1 < spans.length; index += 1) {
      if (spans[index + 1].end > spans[index].start) {
        throw new RenameError(`Overlapping rename edits in ${path}; refusing to apply.`);
      }
    }
    let text = original;
    for (const span of spans) {
      if (span.end < span.start) {
        throw new RenameError(`Inverted rename edit range in ${path}.`);
      }
      const replaced = text.slice(span.start, span.end);
      if (options.expectedOldText !== undefined && replaced !== options.expectedOldText) {
        throw new RenameError(
          `Rename edit in ${path} would replace "${replaced}", not "${options.expectedOldText}"; ` +
            "the file changed since the server analyzed it.",
        );
      }
      text = text.slice(0, span.start) + span.edit.newText + text.slice(span.end);
    }
    result.set(path, text);
  }
  return {
    contents: result,
    editCount: edits.length,
    files: [...result.keys()].sort((a, b) => a.localeCompare(b)),
  };
}

/** Validate a proposed new symbol name before asking the server. */
export function assertValidSymbolName(name: string): void {
  if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name)) {
    throw new RenameError(`Invalid symbol name: ${name}`);
  }
}
