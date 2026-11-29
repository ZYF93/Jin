import type { ArchEdgeDraft, ArchNodeDraft, L1Kind, NodeKind } from "../../../shared/arch/types";
import type { LspFacts } from "../lsp/client";
import type { ProviderConfig, ProviderTokenUsage } from "../agent/provider";
import { completeJson } from "../agent/provider";
import type { ScanResult } from "./scanner";
import { stableIds } from "../ids/stable";

/**
 * The architecture scan is an LLM-authored design, produced in three focused
 * rounds instead of one giant authoring call:
 *   1. L0 modules/domains  — from the directory layout + LSP symbol counts.
 *   2. L1 files            — each file's kind/responsibility, under the L0s.
 *   3. facets (members)    — key exported members of each file.
 * Each round is a single structured call (small output → high success rate,
 * low token cost, no tool-loop re-sending history). The structural scan is
 * used only for facts (which files/imports/members exist) to ground the design
 * and rebuild edges. The authored nodes ARE the architecture: a file may map
 * to several nodes and several files may form one node — the model decides.
 */

const MAX_DESIGN_NODES = 400;
const MAX_RESPONSIBILITY = 280;
const MAX_DOMAIN = 48;
const MAX_SYMBOLS_PER_FILE = 24;
const MAX_CONTEXT_FILES = 200;
const MAX_MEMBERS_PER_FILE = 12;
/** A round is retried this many times before its layer is left partial. */
const ROUND_ATTEMPTS = 3;

export interface ArchitectureDesignInput {
  root: string;
  provider: ProviderConfig;
  scan: ScanResult;
  lspFacts?: LspFacts;
  /** AGENTS.md rules (project + global) the design must respect. */
  rules?: string;
  temperature?: number;
  maxTokens?: number;
  signal: AbortSignal;
  onUsage?: (usage: ProviderTokenUsage) => void;
  onProgress?: (message: string) => void;
  /** Override the completion primitive (tests). Defaults to completeJson. */
  complete?: (
    system: string,
    user: string,
    options?: {
      temperature?: number;
      maxTokens?: number;
      signal?: AbortSignal;
      onUsage?: (u: ProviderTokenUsage) => void;
    },
  ) => Promise<Record<string, unknown>>;
}

export interface ArchitectureDesignResult {
  /** The structural scan with the LLM-authored design as its nodes. */
  scan: ScanResult;
  /** The LLM-authored L0/L1/facet nodes that were applied. */
  designed: ArchNodeDraft[];
  warnings: string[];
  /** True when at least one layer produced a usable design. */
  applied: boolean;
  summary: string;
}

const L1_KINDS: ReadonlySet<string> = new Set<string>([
  "component",
  "hook",
  "entity",
  "service",
  "repository",
  "route",
  "store",
  "type",
  "module",
  "function",
  "table",
  "schema",
  "config",
  "method",
  "field",
  "property",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cleanText(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  return value.replace(/\s+/g, " ").trim().slice(0, max);
}

/** Normalize a project-relative path; reject absolute/escaping paths. */
function relPath(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const clean = value
    .replace(/\\/g, "/")
    .replace(/^\.\/+/, "")
    .trim();
  if (!clean || clean.startsWith("/") || /^[A-Za-z]:\//.test(clean)) return null;
  if (clean.split("/").some((part) => part === "" || part === "..")) return null;
  return clean;
}

function validKindFor(level: unknown, rawKind: unknown, structuralKind?: L1Kind): NodeKind {
  const candidate = typeof rawKind === "string" ? rawKind : "";
  if (level === "L0") {
    return candidate === "layer" || candidate === "domain" || candidate === "module"
      ? candidate
      : "module";
  }
  if (level === "facet") {
    return candidate === "method" || candidate === "field" || candidate === "property"
      ? candidate
      : "method";
  }
  if (L1_KINDS.has(candidate)) return candidate as NodeKind;
  return structuralKind ?? "module";
}

function asArray(value: unknown): Array<Record<string, unknown>> {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

/**
 * Turn one round's raw JSON (a list of node descriptors) into validated
 * ArchNodeDrafts. `level` is the layer this round is authoring. Paths must be
 * real files (L1/facet) or directories (L0); responsibilities are required.
 */
function parseDesignNodes(
  rawNodes: Array<Record<string, unknown>>,
  level: "L0" | "L1" | "facet",
  fileSet: Set<string>,
  dirSet: Set<string>,
  structuralByPath: Map<string, { kind: L1Kind }>,
): ArchNodeDraft[] {
  const nodes: ArchNodeDraft[] = [];
  const seen = new Set<string>();
  for (const raw of rawNodes) {
    const path = relPath(raw.path);
    if (!path) continue;
    const responsibility = cleanText(raw.responsibility, MAX_RESPONSIBILITY);
    if (!responsibility) continue;
    if (level === "L0") {
      if (!dirSet.has(path)) continue;
    } else {
      if (!fileSet.has(path)) continue;
      if (seen.has(path)) continue;
      seen.add(path);
    }
    const kind = validKindFor(level, raw.kind, structuralByPath.get(path)?.kind);
    const symbol = typeof raw.symbol === "string" ? raw.symbol : "";
    const name =
      typeof raw.name === "string" && raw.name.trim()
        ? raw.name.trim()
        : (path.split("/").filter(Boolean).pop() ?? path);
    const facetName = level === "facet" ? cleanText(raw.name, 64) : "";
    const node: ArchNodeDraft = {
      id:
        level === "L1"
          ? stableIds.node("file", path)
          : level === "facet"
            ? stableIds.facet(stableIds.node("file", path), facetName || symbol || "f")
            : stableIds.node("module", path),
      level,
      kind,
      parentId: null,
      name,
      path,
      file: level === "L0" ? "" : path,
      symbol,
      responsibility,
      intentId: null,
      status: "active",
      metadata: {
        origin: "scan",
        scanned: true,
        semantic: true,
        ...(typeof raw.domain === "string" && raw.domain.trim()
          ? { domain: cleanText(raw.domain, MAX_DOMAIN).toLowerCase() }
          : {}),
      },
    };
    nodes.push(node);
    if (nodes.length >= MAX_DESIGN_NODES) break;
  }
  return nodes;
}

/** Parent wiring: facet → its L1 file; L1 → containing L0 dir; L0 → containing L0 dir, else system. */
function repairParents(nodes: ArchNodeDraft[], systemId: string): ArchNodeDraft[] {
  const l0ByPath = new Map<string, ArchNodeDraft>();
  const l1ByPath = new Map<string, ArchNodeDraft>();
  for (const node of nodes) {
    if (node.level === "L0") l0ByPath.set(node.path, node);
    else if (node.level === "L1") l1ByPath.set(node.path, node);
  }
  const dirL0 = (path: string): ArchNodeDraft | null => {
    let dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
    while (dir) {
      const match = l0ByPath.get(dir);
      if (match) return match;
      const next = dir.includes("/") ? dir.slice(0, dir.lastIndexOf("/")) : "";
      if (!next) break;
      dir = next;
    }
    return null;
  };
  return nodes.map((node) => {
    // A facet hangs off the L1 file it describes; fall back to the containing
    // L0 directory when that file was not itself authored.
    if (node.level === "facet") {
      const file = l1ByPath.get(node.path);
      if (file) return { ...node, parentId: file.id };
    }
    const parent = dirL0(node.path);
    return { ...node, parentId: parent ? parent.id : systemId };
  });
}

/**
 * Build the architecture scan from the LLM-authored design. The design nodes
 * ARE the architecture; the structural scan supplies facts and edges.
 */
function buildArchitectureScan(structural: ScanResult, designed: ArchNodeDraft[]): ScanResult {
  const systemNode =
    structural.nodes.find((node) => node.kind === "system") ??
    ({
      id: stableIds.system("project"),
      level: "L0",
      kind: "system",
      parentId: null,
      name: "project",
      path: "",
      file: "",
      symbol: "",
      responsibility: "",
      intentId: null,
      status: "active",
      metadata: { origin: "scan", scanned: true },
    } as ArchNodeDraft);

  const seen = new Set<string>();
  const nodes: ArchNodeDraft[] = [systemNode];
  for (const node of designed) {
    if (seen.has(node.id)) continue;
    seen.add(node.id);
    nodes.push(node);
  }

  const l1ByPath = new Map<string, ArchNodeDraft>();
  const l0ByPath = new Map<string, ArchNodeDraft>();
  for (const node of designed) {
    if (node.level === "L1") l1ByPath.set(node.path, node);
    else if (node.level === "L0") l0ByPath.set(node.path, node);
  }
  const nodeForFile = (path: string): ArchNodeDraft | null => {
    const exact = l1ByPath.get(path);
    if (exact) return exact;
    let dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
    while (dir) {
      const match = l0ByPath.get(dir);
      if (match) return match;
      const next = dir.includes("/") ? dir.slice(0, dir.lastIndexOf("/")) : "";
      if (!next) break;
      dir = next;
    }
    return null;
  };

  const files = structural.files.map((file) => {
    const cover = nodeForFile(file.path);
    if (!cover || cover.level === "L0") return file;
    const kind =
      cover.kind === "method" || cover.kind === "field" || cover.kind === "property"
        ? file.kind
        : (cover.kind as L1Kind);
    return { ...file, kind, responsibility: cover.responsibility || file.responsibility };
  });

  const nodeIds = new Set(nodes.map((node) => node.id));
  const edgeKeys = new Set<string>();
  const edges: ArchEdgeDraft[] = [];
  const addEdge = (from: string, kind: ArchEdgeDraft["kind"], to: string): void => {
    if (from === to || !nodeIds.has(from) || !nodeIds.has(to)) return;
    const key = `${from}|${kind}|${to}`;
    if (edgeKeys.has(key)) return;
    edgeKeys.add(key);
    edges.push({
      id: stableIds.edge(from, kind, to),
      from,
      to,
      kind,
      metadata: { origin: "scan" },
    });
  };
  for (const node of nodes) if (node.parentId) addEdge(node.parentId, "contains", node.id);
  for (const edge of structural.edges) {
    if (edge.kind !== "depends_on") continue;
    const fromFile = structural.nodes.find((node) => node.id === edge.from);
    const toFile = structural.nodes.find((node) => node.id === edge.to);
    if (!fromFile || !toFile) continue;
    const fromNode = nodeForFile(fromFile.path);
    const toNode = nodeForFile(toFile.path);
    if (fromNode && toNode) addEdge(fromNode.id, "depends_on", toNode.id);
  }

  return {
    ...structural,
    files,
    nodes,
    edges,
    stats: { ...structural.stats, nodes: nodes.length, edges: edges.length },
  };
}

function buildLayoutContext(scan: ScanResult): string {
  const byDir = new Map<string, string[]>();
  for (const file of scan.files) {
    const dir = file.path.slice(0, file.path.lastIndexOf("/")) || ".";
    const base = file.path.split("/").filter(Boolean).pop() ?? file.path;
    const list = byDir.get(dir) ?? [];
    if (!list.includes(base)) list.push(base);
    byDir.set(dir, list);
  }
  return [...byDir.entries()]
    .map(([dir, names]) => `${dir}/: ${names.slice(0, 30).join(", ")}`)
    .join("\n");
}

function buildFilesContext(scan: ScanResult, lspFacts: LspFacts | undefined): string {
  const symCount = new Map<string, number>();
  for (const symbol of lspFacts?.symbols ?? []) {
    symCount.set(symbol.path, (symCount.get(symbol.path) ?? 0) + 1);
  }
  return scan.files
    .slice(0, MAX_CONTEXT_FILES)
    .map((file) => {
      const parts = [
        `${file.path} [${file.language}]`,
        `exports: ${file.exports.slice(0, 8).join(", ") || "none"}`,
      ];
      if (file.imports.length > 0) parts.push(`imports: ${file.imports.slice(0, 6).join(", ")}`);
      if (file.members.length > 0)
        parts.push(
          `members: ${file.members
            .slice(0, MAX_MEMBERS_PER_FILE)
            .map((m) => m.name)
            .join(", ")}`,
        );
      const lsp = symCount.get(file.path) ?? 0;
      if (lsp > 0) parts.push(`lspSymbols: ${lsp}`);
      return parts.join(" | ");
    })
    .join("\n");
}

function buildMembersContext(scan: ScanResult, lspFacts: LspFacts | undefined): string {
  const symbolsByPath = new Map<string, string[]>();
  for (const symbol of lspFacts?.symbols ?? []) {
    const list = symbolsByPath.get(symbol.path) ?? [];
    const entry = symbol.detail ? `${symbol.name} (${symbol.detail})` : symbol.name;
    if (!list.includes(entry) && list.length < MAX_SYMBOLS_PER_FILE) list.push(entry);
    symbolsByPath.set(symbol.path, list);
  }
  return scan.files
    .slice(0, MAX_CONTEXT_FILES)
    .map((file) => {
      const members = file.members.slice(0, MAX_MEMBERS_PER_FILE).map((m) => `${m.name}:${m.kind}`);
      const lsp = symbolsByPath.get(file.path) ?? [];
      if (members.length === 0 && lsp.length === 0) return "";
      return `${file.path} -> members: ${members.join(", ") || "none"}${lsp.length ? ` | lsp: ${lsp.join(", ")}` : ""}`;
    })
    .filter(Boolean)
    .join("\n");
}

export async function runArchitectureDesignAgent(
  input: ArchitectureDesignInput,
): Promise<ArchitectureDesignResult> {
  const warnings: string[] = [];
  const fileSet = new Set(input.scan.files.map((file) => file.path));
  const dirSet = new Set<string>();
  for (const file of input.scan.files) {
    let dir = file.path.includes("/") ? file.path.slice(0, file.path.lastIndexOf("/")) : "";
    while (dir) {
      dirSet.add(dir);
      const next = dir.includes("/") ? dir.slice(0, dir.lastIndexOf("/")) : "";
      if (!next) break;
      dir = next;
    }
  }
  const structuralByPath = new Map(
    input.scan.files.map((file) => [file.path, { kind: file.kind }]),
  );
  const complete =
    input.complete ??
    ((system, user, options) =>
      completeJson(input.provider, system, user, {
        temperature: options?.temperature ?? input.temperature ?? 0.2,
        maxTokens: options?.maxTokens ?? input.maxTokens ?? 4000,
        signal: options?.signal ?? input.signal,
        json: true,
        phase: "scan",
        onUsage: options?.onUsage ?? input.onUsage,
      }));

  const systemBase = input.rules?.trim() ? `${input.rules.trim()}\n\n` : "";

  const runRound = async (
    label: string,
    system: string,
    user: string,
  ): Promise<Record<string, unknown> | null> => {
    for (let attempt = 0; attempt < ROUND_ATTEMPTS; attempt += 1) {
      if (input.signal.aborted) return null;
      try {
        return await complete(system, user, { signal: input.signal, onUsage: input.onUsage });
      } catch (error) {
        if (input.signal.aborted) return null;
        if (attempt === ROUND_ATTEMPTS - 1) {
          warnings.push(
            `${label} round failed after ${attempt + 1} attempt(s): ${error instanceof Error ? error.message : String(error)}`,
          );
          return null;
        }
      }
    }
    return null;
  };

  // Round 1 — L0 modules/domains from the directory layout.
  input.onProgress?.("designing L0 modules");
  const l0Raw = await runRound(
    "L0",
    `${systemBase}You design the L0 module layer of a project's architecture. Group the code into L0 modules/domains based on the directory layout and per-directory symbol counts. Output strict JSON: {"modules":[{"path":"src/billing","name":"billing","kind":"module|layer|domain","responsibility":"one concrete sentence on what this module does for the system","domain":"optional"}]}. path must be a real directory. Do not restate the name.`,
    JSON.stringify({ layout: buildLayoutContext(input.scan) }, null, 2),
  );
  const l0Nodes = parseDesignNodes(
    asArray(l0Raw?.modules),
    "L0",
    fileSet,
    dirSet,
    structuralByPath,
  );

  // Round 2 — L1 files under the L0s.
  input.onProgress?.("designing L1 files");
  const l1Raw = await runRound(
    "L1",
    `${systemBase}You design the L1 file layer. For each source file, choose its kind (component/hook/entity/service/repository/route/store/type/module/function/table/schema/config) and write one concrete sentence on what it does for the system (not what it is). Assign each file to the best L0 module path from the list. Output strict JSON: {"files":[{"path":"src/billing/charge.ts","kind":"service","responsibility":"…","domain":"optional","parentPath":"src/billing"}]}. Only use files present in the input.`,
    JSON.stringify(
      {
        modules: l0Nodes.map((node) => node.path),
        files: buildFilesContext(input.scan, input.lspFacts),
      },
      null,
      2,
    ),
  );
  const l1Nodes = parseDesignNodes(asArray(l1Raw?.files), "L1", fileSet, dirSet, structuralByPath);

  // Round 3 — facets (key members) per file.
  input.onProgress?.("designing facets");
  const facetRaw = await runRound(
    "facets",
    `${systemBase}You design facets: the key exported members (methods/fields/properties) of files worth describing. For each, write one concrete sentence on what the member does. Output strict JSON: {"facets":[{"path":"src/billing/charge.ts","name":"charge","symbol":"charge","kind":"method|field|property","responsibility":"…"}]}. Only use files/members present in the input.`,
    JSON.stringify({ members: buildMembersContext(input.scan, input.lspFacts) }, null, 2),
  );
  const facetNodes = parseDesignNodes(
    asArray(facetRaw?.facets),
    "facet",
    fileSet,
    dirSet,
    structuralByPath,
  );

  const designed = [...l0Nodes, ...l1Nodes, ...facetNodes];
  if (designed.length === 0) {
    return {
      scan: input.scan,
      designed: [],
      warnings: [...warnings, "Architecture design produced no usable nodes in any round."],
      applied: false,
      summary: "Architecture design produced no usable design.",
    };
  }

  const systemNode = input.scan.nodes.find((node) => node.kind === "system");
  const systemId = systemNode?.id ?? stableIds.system("project");
  const repaired = repairParents(designed, systemId);
  const scan = buildArchitectureScan(input.scan, repaired);
  input.onProgress?.(`architecture designed: ${repaired.length} nodes`);
  return {
    scan,
    designed: repaired,
    warnings,
    applied: true,
    summary: `Architecture designed: ${repaired.length} nodes (${l0Nodes.length} L0, ${l1Nodes.length} L1, ${facetNodes.length} facets).`,
  };
}
