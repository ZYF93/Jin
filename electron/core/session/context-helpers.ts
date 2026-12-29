import type { LspFactDiagnostic } from "../lsp/client";
import { unique } from "./session-helpers";

/**
 * Prompt-context assembly extracted from session.ts (batch 13): symbol
 * windows, LSP diagnostics rendering and per-file context budgeting.
 * Pure functions over already-read content/facts — the session keeps file
 * IO and path safety, these keep the shaping rules, so both are testable
 * without constructing a session. Behaviour is unchanged from the inline
 * versions.
 */

export interface SymbolPosition {
  line?: number;
  character?: number;
}

const SYMBOL_WINDOW_LINES = 40;
const MAX_FILE_CONTEXT_CHARS = 28_000;

/**
 * ~40 lines around each LSP symbol, overlapping windows merged so repeated
 * symbols don't duplicate context. No symbols: head-truncated whole file.
 */
export function symbolWindowContent(
  content: string,
  symbols: ReadonlyArray<SymbolPosition>,
): string {
  const withLines = symbols.filter((symbol) => typeof symbol.line === "number");
  if (withLines.length === 0) {
    return content.slice(0, MAX_FILE_CONTEXT_CHARS);
  }
  const ranges: Array<[number, number]> = withLines
    .map((symbol): [number, number] => [
      Math.max(1, (symbol.line as number) - SYMBOL_WINDOW_LINES),
      (symbol.line as number) + SYMBOL_WINDOW_LINES,
    ])
    .sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [];
  for (const range of ranges) {
    const last = merged.length ? merged[merged.length - 1] : null;
    if (last && range[0] <= last[1] + 4) last[1] = Math.max(last[1], range[1]);
    else merged.push([range[0], range[1]]);
  }
  const lines = content.split(/\r?\n/);
  const picked: string[] = [];
  let chars = 0;
  for (const [from, to] of merged) {
    const block = lines.slice(from - 1, to).join("\n");
    picked.push(`// lines ${from}-${Math.min(to, lines.length)}\n${block}`);
    chars += block.length;
    if (chars > MAX_FILE_CONTEXT_CHARS) break;
  }
  return picked.join("\n\n…\n\n");
}

/** LSP diagnostics for the given files, rendered compactly for the prompt. */
export function diagnosticsBlock(
  diagnostics: readonly LspFactDiagnostic[],
  paths: readonly string[],
): string {
  const byPath = new Map<string, LspFactDiagnostic[]>();
  for (const diagnostic of diagnostics) {
    const list = byPath.get(diagnostic.path);
    if (list) list.push(diagnostic);
    else byPath.set(diagnostic.path, [diagnostic]);
  }
  const lines: string[] = [];
  for (const path of unique(paths)) {
    for (const diagnostic of byPath.get(path) ?? []) {
      if (diagnostic.severity === "hint") continue;
      lines.push(
        `${diagnostic.path}:${diagnostic.line}:${diagnostic.character} [${diagnostic.severity}] ${diagnostic.source ? `${diagnostic.source}: ` : ""}${diagnostic.message}`,
      );
    }
  }
  return lines.slice(0, 40).join("\n");
}

/**
 * Assemble per-file context chunks under a total character budget.
 * `readWindow` supplies the (symbol-narrowed) body for one path, or ""
 * for a missing/unreadable file, which is skipped.
 */
export function assembleFileContext(
  paths: readonly string[],
  maxChars: number,
  symbolsByPath: ReadonlyMap<string, SymbolPosition[]>,
  readWindow: (path: string, symbols: SymbolPosition[]) => string,
): string {
  const chunks: string[] = [];
  let total = 0;
  for (const path of unique(paths)) {
    if (total >= maxChars) break;
    const symbols = symbolsByPath.get(path) ?? [];
    const body = readWindow(path, symbols);
    if (!body) continue;
    const slice = body.slice(0, Math.min(MAX_FILE_CONTEXT_CHARS, maxChars - total));
    chunks.push(`--- FILE: ${path} ${symbols.length ? "(symbol windows)" : ""} ---\n${slice}`);
    total += slice.length;
  }
  return chunks.join("\n\n");
}

export function symbolsByPath(
  symbols: ReadonlyArray<SymbolPosition & { path: string }>,
): Map<string, SymbolPosition[]> {
  const byPath = new Map<string, SymbolPosition[]>();
  for (const symbol of symbols) {
    const list = byPath.get(symbol.path);
    if (list) list.push(symbol);
    else byPath.set(symbol.path, [symbol]);
  }
  return byPath;
}
