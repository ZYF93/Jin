import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { LspFacts } from "../lsp/client";
import type { ScanResult } from "./scanner";
import { presetFor } from "../../../shared/model-presets";
import { indexLspSymbols } from "./arch-parse";

/**
 * L0 input construction for the architecture design agent, extracted from
 * arch-agent.ts (E批 12): project-intent reading, file-fact formatting and
 * the graded-degradation / slicing plan. Strategy unchanged: full LSP
 * facts first, single message first, shed detail only past the context
 * threshold, slice only when the coarsest level still does not fit.
 */

export const MAX_MEMBERS_PER_FILE = 12;
const L0_INPUT_CONTEXT_RATIO = 0.6;
/** Conservative context assumption when neither settings nor presets know. */
const L0_FALLBACK_CONTEXT_WINDOW = 32_768;
/** Rough token estimate for code+Chinese text (conservative vs chars/3.5). */
export function estimateTextTokens(text: string): number {
  return Math.ceil(text.length / 3);
}

export function isTestFilePath(path: string): boolean {
  return /(^|\/)(__tests__|tests?|specs?|fixtures?)(\/|$)|\.(test|spec)\.[^.]+$/i.test(path);
}

export function dirOf(path: string): string {
  return path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : ".";
}

/**
 * Project intent (README head + package name/description). The L0 experiment
 * showed intent text is what lets the model see the trust/main line, so it
 * is kept at every degradation level. Bounded, read-only, best-effort.
 */
export function readProjectIntent(root: string): string {
  const parts: string[] = [];
  for (const name of ["README.md", "README.zh-CN.md", "README.txt", "README"]) {
    try {
      const text = readFileSync(join(root, name), "utf8").trim();
      if (text) {
        parts.push(`README (${name}):\n${text.slice(0, 4_000)}`);
        break;
      }
    } catch {
      // absent is fine
    }
  }
  try {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
      name?: unknown;
      description?: unknown;
    };
    const name = typeof pkg.name === "string" ? pkg.name : "";
    const desc = typeof pkg.description === "string" ? pkg.description : "";
    if (name || desc) parts.push(`package.json: ${name}${desc ? ` — ${desc}` : ""}`);
  } catch {
    // absent is fine
  }
  return parts.join("\n\n");
}

export function formatFileFacts(
  files: ScanResult["files"],
  symbolsByPath: Map<string, string[]>,
  level: 0 | 1 | 2 = 0,
): string {
  return files
    .map((file) => {
      if (level === 2) {
        // Export/symbol names only — no imports, no members, no details.
        const names = [
          ...new Set(
            [...file.exports, ...(symbolsByPath.get(file.path) ?? [])].map((n) =>
              n.replace(/\s*\(.*\)$/, ""),
            ),
          ),
        ];
        return `${file.path} | names: ${names.slice(0, 8).join(", ") || "none"}`;
      }
      const doc = file.language === "markdown" || file.language === "text";
      const parts = [
        `${file.path} [${file.language}]`,
        `${doc ? "headings" : "exports"}: ${file.exports.slice(0, 6).join(", ") || "none"}`,
      ];
      if (file.imports.length > 0)
        parts.push(`${doc ? "links" : "imports"}: ${file.imports.slice(0, 4).join(", ")}`);
      if (level === 0 && file.members.length > 0)
        parts.push(
          `${doc ? "sections" : "members"}: ${file.members
            .slice(0, MAX_MEMBERS_PER_FILE)
            .map((member) => member.name)
            .join(", ")}`,
        );
      const lsp = symbolsByPath.get(file.path) ?? [];
      if (lsp.length > 0) parts.push(`lsp: ${lsp.join(", ")}`);
      return parts.join(" | ");
    })
    .join("\n");
}

/** Resolve a relative import specifier to a target directory (approx). */
export function importTargetDir(fromPath: string, specifier: string): string | null {
  if (!specifier.startsWith(".")) return null;
  const parts = dirOf(fromPath) === "." ? [] : dirOf(fromPath).split("/");
  for (const seg of specifier.split("/")) {
    if (seg === "." || seg === "") continue;
    if (seg === "..") parts.pop();
    else parts.push(seg.replace(/\.(ts|tsx|js|jsx|mts|cts|mjs|cjs|json)$/, ""));
  }
  parts.pop(); // file basename -> its directory
  return parts.length > 0 ? parts.join("/") : ".";
}

/**
 * L0 input degradation levels. Full facts first; each level filters one
 * more detail layer instead of jumping straight to the coarsest sketch:
 *   0 full        per-file exports/imports/members/LSP symbols
 *   1 no-members  per-file exports/imports/LSP symbols
 *   2 names-only  per-file export+symbol names
 *   3 dir-agg     per-directory aggregated names + dependency counts +
 *                 representative files
 *   4 dir-tree    directory tree + file counts (+ intent)
 * Project intent (README/package) is kept at every level; test files are
 * excluded from facts at every level (counted in headers only).
 */
export type L0InputLevel = 0 | 1 | 2 | 3 | 4;
export const L0_LEVEL_LABELS: Record<L0InputLevel, string> = {
  0: "全量（每文件 exports/imports/members/LSP 符号）",
  1: "去 members（每文件 exports/imports/LSP 符号）",
  2: "仅名字（每文件导出/符号名）",
  3: "目录聚合（导出名+依赖计数+代表文件）",
  4: "目录树（目录+文件计数）",
};

export function buildL0InputText(
  scan: ScanResult,
  lspFacts: LspFacts | undefined,
  level: L0InputLevel,
  onlyPaths?: ReadonlySet<string>,
  intent?: string,
): string {
  const symbolsByPath = indexLspSymbols(lspFacts);
  const byDir = new Map<string, ScanResult["files"]>();
  const testCountByDir = new Map<string, number>();
  for (const file of scan.files) {
    if (onlyPaths && !onlyPaths.has(file.path)) continue;
    const dir = dirOf(file.path);
    if (isTestFilePath(file.path)) {
      testCountByDir.set(dir, (testCountByDir.get(dir) ?? 0) + 1);
      if (!byDir.has(dir)) byDir.set(dir, []);
      continue;
    }
    const list = byDir.get(dir) ?? [];
    list.push(file);
    byDir.set(dir, list);
  }
  const dirs = [...byDir.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  const blocks: string[] = [];
  if (intent?.trim()) blocks.push(`## Project intent\n${intent.trim()}`);
  for (const [dir, files] of dirs) {
    const tests = testCountByDir.get(dir) ?? 0;
    const header = `## ${dir}/ (${files.length} files${tests ? `, ${tests} test files omitted` : ""})`;
    if (level <= 2) {
      blocks.push(
        files.length
          ? `${header}\n${formatFileFacts(files, symbolsByPath, level as 0 | 1 | 2)}`
          : header,
      );
    } else if (level === 3) {
      const names = new Set<string>();
      const deps = new Map<string, number>();
      for (const file of files) {
        for (const n of file.exports) names.add(n);
        for (const sym of symbolsByPath.get(file.path) ?? [])
          names.add(sym.replace(/\s*\(.*\)$/, ""));
        for (const imp of file.imports) {
          const target = importTargetDir(file.path, imp);
          if (target && target !== dir) deps.set(target, (deps.get(target) ?? 0) + 1);
        }
      }
      const reps = [...files]
        .sort((a, b) => {
          const entry = (f: ScanResult["files"][number]) =>
            /(^|\/)(index|main|app)\.[^.]+$/.test(f.path) ? 0 : 1;
          return entry(a) - entry(b) || b.bytes - a.bytes;
        })
        .slice(0, 3)
        .map((f) => f.path);
      const parts = [header];
      if (reps.length) parts.push(`representative: ${reps.join(", ")}`);
      if (names.size) parts.push(`names: ${[...names].slice(0, 24).join(", ")}`);
      if (deps.size)
        parts.push(
          `depends-on: ${[...deps.entries()]
            .sort((a, b) => b[1] - a[1])
            .slice(0, 8)
            .map(([d, n]) => `${d}×${n}`)
            .join(", ")}`,
        );
      blocks.push(parts.join("\n"));
    } else {
      blocks.push(header);
    }
  }
  return blocks.join("\n\n");
}

/** Split text into slices of at most maxChars, by block then by line. */
export function sliceL0Text(text: string, maxChars: number): string[] {
  if (text.length <= maxChars) return [text];
  const slices: string[] = [];
  let current = "";
  const pushLine = (line: string): void => {
    if (line.length > maxChars) {
      if (current) slices.push(current);
      current = "";
      for (let i = 0; i < line.length; i += maxChars) slices.push(line.slice(i, i + maxChars));
      return;
    }
    if (current && current.length + line.length + 1 > maxChars) {
      slices.push(current);
      current = line;
    } else {
      current = current ? `${current}\n${line}` : line;
    }
  };
  for (const block of text.split("\n\n")) {
    if (block.length <= maxChars) {
      if (current && current.length + block.length + 2 > maxChars) {
        slices.push(current);
        current = block;
      } else {
        current = current ? `${current}\n\n${block}` : block;
      }
    } else {
      for (const line of block.split("\n")) pushLine(line);
    }
  }
  if (current) slices.push(current);
  return slices.length > 0 ? slices : [""];
}

/**
 * Full LSP fact slices (level 0), kept for callers/tests that slice by an
 * explicit char bound. The L0 round itself goes through planL0Input.
 */
export function buildLspFactSlices(
  scan: ScanResult,
  lspFacts: LspFacts | undefined,
  onlyPaths?: ReadonlySet<string>,
  maxChars: number = Number.MAX_SAFE_INTEGER,
): string[] {
  return sliceL0Text(buildL0InputText(scan, lspFacts, 0, onlyPaths), maxChars);
}

export interface L0InputPlan {
  level: L0InputLevel;
  levelLabel: string;
  text: string;
  /** 1 entry = single message; >1 only when even level 4 overflows. */
  slices: string[];
  /** Estimated input tokens (system prompt included). */
  estimatedTokens: number;
  contextWindow: number;
  contextWindowAssumed: boolean;
  /** Input token threshold (60% of context window). */
  thresholdTokens: number;
}

/**
 * Choose the L0 input level: full facts first, degrade one level at a time
 * only while the estimate exceeds 60% of the context window. Context comes
 * from provider settings, else the model preset table, else a conservative
 * 32k assumption (flagged, never silently presented as known). Slicing into
 * multiple messages happens only when the coarsest level still overflows;
 * slice size is derived from the threshold.
 */
/** Starting degradation level for each L0 input strategy setting. */
export function l0StrategyMinLevel(
  strategy: "full" | "balanced" | "frugal" | undefined,
): L0InputLevel {
  return strategy === "frugal" ? 3 : strategy === "balanced" ? 2 : 0;
}

export function planL0Input(
  scan: ScanResult,
  lspFacts: LspFacts | undefined,
  options: {
    onlyPaths?: ReadonlySet<string>;
    contextWindow?: number;
    model?: string;
    intent?: string;
    systemChars?: number;
    /** Start degradation at this level (retry after truncation/oversize). */
    minLevel?: L0InputLevel;
  } = {},
): L0InputPlan {
  const preset = options.model ? presetFor(options.model) : null;
  const known =
    typeof options.contextWindow === "number" && options.contextWindow > 0
      ? options.contextWindow
      : preset?.contextWindow;
  const contextWindow = known ?? L0_FALLBACK_CONTEXT_WINDOW;
  const thresholdTokens = Math.floor(contextWindow * L0_INPUT_CONTEXT_RATIO);
  const systemChars = options.systemChars ?? 2_000;
  let text = "";
  let level: L0InputLevel = 4;
  for (let l = options.minLevel ?? 0; l <= 4; l += 1) {
    level = l as L0InputLevel;
    text = buildL0InputText(scan, lspFacts, level, options.onlyPaths, options.intent);
    if (estimateTextTokens(text) + Math.ceil(systemChars / 3) <= thresholdTokens) break;
  }
  const estimatedTokens = estimateTextTokens(text) + Math.ceil(systemChars / 3);
  const slices =
    estimatedTokens <= thresholdTokens
      ? [text]
      : sliceL0Text(text, Math.max(1_000, thresholdTokens * 3 - systemChars - 1_000));
  return {
    level,
    levelLabel: L0_LEVEL_LABELS[level],
    text,
    slices,
    estimatedTokens,
    contextWindow,
    contextWindowAssumed: !known,
    thresholdTokens,
  };
}

/**
 * Estimated token cost of feeding `slices` over multiple turns. Chat APIs
 * are stateless, so turn k re-sends slices 1..k plus acks: prompt cost is
 * the sum of history prefixes, not just the fact total. Chars/3 is a rough
 * code+Chinese average; the hard stop remains the real usage budget.
 */
export function estimateLspFeedTokens(slices: string[], systemChars: number): number {
  let history = systemChars;
  let total = 0;
  for (const slice of slices) {
    history += slice.length + 200; // slice + instruction/ack overhead
    total += Math.ceil(history / 3) + 120; // prompt prefix + short ack/final share
  }
  return total + 2_000; // final L0 JSON output allowance
}
