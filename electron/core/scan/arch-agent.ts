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
 * Parse one round's raw JSON list into validated ArchNodeDrafts. L0 is a
 * directory module/domain/layer; L1 is a *semantic* entity (a class/service/
 * component) that maps to one or more source files — not a 1:1 file node;
 * facets are exported members that belong to an L1 entity.
 */
function parseDesignNodes(
  rawNodes: Array<Record<string, unknown>>,
  level: "L0" | "L1" | "facet",
  fileSet: Set<string>,
  dirSet: Set<string>,
  structuralByPath: Map<string, { kind: L1Kind }>,
  knownParents?: Set<string>,
): ArchNodeDraft[] {
  const nodes: ArchNodeDraft[] = [];
  if (level === "L0") {
    const seen = new Set<string>();
    for (const raw of rawNodes) {
      const path = relPath(raw.path);
      if (!path || !dirSet.has(path) || seen.has(path)) continue;
      seen.add(path);
      const responsibility = cleanText(raw.responsibility, MAX_RESPONSIBILITY);
      if (!responsibility) continue;
      const kind = validKindFor("L0", raw.kind);
      const name =
        typeof raw.name === "string" && raw.name.trim()
          ? raw.name.trim()
          : (path.split("/").filter(Boolean).pop() ?? path);
      nodes.push({
        id: stableIds.node("module", path),
        level: "L0",
        kind,
        parentId: null,
        name,
        path,
        file: "",
        symbol: "",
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
      });
      if (nodes.length >= MAX_DESIGN_NODES) break;
    }
    return nodes;
  }

  if (level === "L1") {
    const seen = new Set<string>();
    for (const raw of rawNodes) {
      const responsibility = cleanText(raw.responsibility, MAX_RESPONSIBILITY);
      if (!responsibility) continue;
      const name = cleanText(raw.name, 64);
      if (!name || seen.has(name)) continue;
      // An L1 entity maps to one or more real source files. Prefer the explicit
      // `files` list; fall back to a single `path`/`parentPath` when the model
      // omits `files` (older habits / weaker models). Keep the entity if at
      // least one real file is named, so a single malformed list cannot nuke
      // the whole L1 layer.
      const rawFiles = Array.isArray(raw.files) ? raw.files : null;
      const candidates: unknown[] = rawFiles ? [...rawFiles] : [raw.path, raw.file, raw.parentPath];
      const files = [
        ...new Set(
          candidates
            .map((value) => relPath(value))
            .filter((value): value is string => value !== null && fileSet.has(value)),
        ),
      ];
      if (files.length === 0) continue;
      seen.add(name);
      const kind = validKindFor("L1", raw.kind, structuralByPath.get(files[0])?.kind);
      nodes.push({
        id: stableIds.node("entity", name),
        level: "L1",
        kind,
        parentId: null,
        name,
        // path/file point at the primary file so the canvas can reveal source;
        // the full file list is carried in metadata.files.
        path: files[0],
        file: files[0],
        symbol: "",
        responsibility,
        intentId: null,
        status: "active",
        metadata: {
          origin: "scan",
          scanned: true,
          semantic: true,
          files,
          ...(typeof raw.domain === "string" && raw.domain.trim()
            ? { domain: cleanText(raw.domain, MAX_DOMAIN).toLowerCase() }
            : {}),
        },
      });
      if (nodes.length >= MAX_DESIGN_NODES) break;
    }
    return nodes;
  }

  // facet
  const seen = new Set<string>();
  for (const raw of rawNodes) {
    const responsibility = cleanText(raw.responsibility, MAX_RESPONSIBILITY);
    if (!responsibility) continue;
    const name = cleanText(raw.name, 64) || cleanText(raw.symbol, 64);
    if (!name) continue;
    // Facets are keyed by the L1 entity they belong to (raw.parent) plus the
    // member name; the file is optional ground truth.
    const parent = cleanText(raw.parent, 64);
    if (!parent) continue;
    // A facet must hang off a real L1 entity from the previous round; drop
    // facets that name an unknown parent so the tree stays coherent.
    if (knownParents && !knownParents.has(parent)) continue;
    const key = `${parent}|${name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const file = relPath(raw.file) ?? "";
    if (file && !fileSet.has(file)) continue;
    const symbol = typeof raw.symbol === "string" ? raw.symbol : "";
    const kind = validKindFor("facet", raw.kind);
    nodes.push({
      id: stableIds.facet(stableIds.node("entity", parent), name),
      level: "facet",
      kind,
      parentId: null,
      name,
      path: file,
      file,
      symbol,
      responsibility,
      intentId: null,
      status: "active",
      metadata: {
        origin: "scan",
        scanned: true,
        semantic: true,
        parent,
      },
    });
    if (nodes.length >= MAX_DESIGN_NODES) break;
  }
  return nodes;
}

/**
 * Parent wiring: facet → its L1 entity (by name); L1 → the L0 directory that
 * contains its files; L0 → the containing L0 directory, else the system root.
 */
function repairParents(nodes: ArchNodeDraft[], systemId: string): ArchNodeDraft[] {
  const l0ByPath = new Map<string, ArchNodeDraft>();
  const l1ByName = new Map<string, ArchNodeDraft>();
  for (const node of nodes) {
    if (node.level === "L0") l0ByPath.set(node.path, node);
    else if (node.level === "L1") l1ByName.set(node.name, node);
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
  const nodeFiles = (node: ArchNodeDraft): string[] => {
    const meta = node.metadata;
    if (Array.isArray(meta?.files) && meta.files.length > 0) {
      return meta.files.filter((value): value is string => typeof value === "string");
    }
    return node.path ? [node.path] : [];
  };
  return nodes.map((node) => {
    if (node.level === "facet") {
      const parentName = typeof node.metadata?.parent === "string" ? node.metadata.parent : "";
      const parent = l1ByName.get(parentName);
      return { ...node, parentId: parent ? parent.id : systemId };
    }
    if (node.level === "L1") {
      // An entity may span directories; hang it under the L0 that contains
      // the majority of its files, else the first file's containing L0.
      const files = nodeFiles(node);
      let best: ArchNodeDraft | null = null;
      const counts = new Map<string, number>();
      for (const file of files) {
        const match = dirL0(file);
        if (!match) continue;
        counts.set(match.id, (counts.get(match.id) ?? 0) + 1);
      }
      for (const [id, count] of counts) {
        if (!best || count > (counts.get(best.id) ?? 0)) {
          const found = nodes.find((candidate) => candidate.id === id);
          if (found) best = found;
        }
      }
      return { ...node, parentId: best ? best.id : systemId };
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

  // Map each source file to the L1 entity that owns it. An entity may span
  // several files and a file may be shared, so build a file -> [L1] index and
  // pick the first owner for display/edge purposes. L0 only covers files when
  // no L1 owns them (a module acting as the owner of its contents).
  const l1ByPath = new Map<string, ArchNodeDraft>();
  const l0ByPath = new Map<string, ArchNodeDraft>();
  const fileOwners = new Map<string, ArchNodeDraft[]>();
  for (const node of designed) {
    if (node.level === "L0") l0ByPath.set(node.path, node);
    else if (node.level === "L1") {
      l1ByPath.set(node.path, node);
      const files = node.metadata.files;
      const list = Array.isArray(files)
        ? (files.filter((value): value is string => typeof value === "string") as string[])
        : [];
      for (const file of list) {
        const owners = fileOwners.get(file) ?? [];
        owners.push(node);
        fileOwners.set(file, owners);
      }
    }
  }
  const nodeForFile = (path: string): ArchNodeDraft | null => {
    const owners = fileOwners.get(path);
    if (owners && owners.length > 0) return owners[0];
    if (l1ByPath.has(path)) return l1ByPath.get(path)!;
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
  // If the user's AGENTS.md rules fix an answer language, responsibilities in
  // the JSON must follow it — otherwise a free/weak model defaults to English
  // for structured fields even when the rules say "always answer in Chinese".
  const rulesText = (input.rules ?? "").toLowerCase();
  const wantsChinese =
    /中文|chinese|cn\b|简体中文/.test(rulesText) &&
    !/english only|用英文|english only/.test(rulesText);
  const languageDirective = wantsChinese
    ? " Write every node's \"responsibility\" (and any free-text field) in 简体中文, per the user's rules — even though the field names stay in English.\n\n"
    : "";
  const systemPrompt = (body: string): string => `${systemBase}${languageDirective}${body}`;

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
    systemPrompt(
      `You design the L0 module layer of a project's architecture. Group the code into L0 modules/domains based on the directory layout and per-directory symbol counts. Output strict JSON: {"modules":[{"path":"src/billing","name":"billing","kind":"module|layer|domain","responsibility":"one concrete sentence on what this module does for the system","domain":"optional"}]}. path must be a real directory. Do not restate the name.`,
    ),
    JSON.stringify({ layout: buildLayoutContext(input.scan) }, null, 2),
  );
  const l0Nodes = parseDesignNodes(
    asArray(l0Raw?.modules),
    "L0",
    fileSet,
    dirSet,
    structuralByPath,
  );

  // Round 2 — L1 semantic entities/components under the L0s. An entity maps
  // to one or more files; a file may hold several entities.
  input.onProgress?.("designing L1 entities");
  const l1Raw = await runRound(
    "L1",
    systemPrompt(
      `You design the L1 entity layer: the semantic units (classes, services, components, repositories, routes, stores, types, tables) the system is built from. Each entity is one logical unit, NOT one file — an entity may span several files and a file may contain several entities. For each, choose its kind (component/hook/entity/service/repository/route/store/type/module/function/table/schema/config), write one concrete sentence on what it does for the system (not what it is), and list the real source file(s) it lives in. Output strict JSON: {"entities":[{"name":"BillingService","kind":"service","responsibility":"…","files":["src/billing/charge.ts","src/billing/refund.ts"],"domain":"optional"}]}. Use only file paths present in the input.`,
    ),
    JSON.stringify(
      {
        modules: l0Nodes.map((node) => node.path),
        files: buildFilesContext(input.scan, input.lspFacts),
      },
      null,
      2,
    ),
  );
  const l1Nodes = parseDesignNodes(
    asArray(l1Raw?.entities),
    "L1",
    fileSet,
    dirSet,
    structuralByPath,
  );
  const l1Names = new Set(l1Nodes.map((node) => node.name));

  // Round 3 — facets: key exported members of each L1 entity. The facet round
  // is told the exact L1 names so facets hang off the right entity.
  input.onProgress?.("designing facets");
  const facetRaw = await runRound(
    "facets",
    systemPrompt(
      `You design facets: the key exported members (methods/fields/properties) of the L1 entities worth describing. For each, write one concrete sentence on what the member does for the system. The "parent" field MUST be exactly one of the L1 entity names in "l1Entities". Output strict JSON: {"facets":[{"parent":"BillingService","name":"charge","kind":"method","file":"src/billing/charge.ts","responsibility":"…"}]}. Only use entities/members present in the input.`,
    ),
    JSON.stringify(
      {
        l1Entities: l1Nodes.map((node) => ({
          name: node.name,
          files: node.metadata.files,
        })),
        members: buildMembersContext(input.scan, input.lspFacts),
      },
      null,
      2,
    ),
  );
  const facetNodes = parseDesignNodes(
    asArray(facetRaw?.facets),
    "facet",
    fileSet,
    dirSet,
    structuralByPath,
    l1Names,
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
