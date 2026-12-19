import type { ArchEdgeDraft, ArchNodeDraft, L1Kind, NodeKind } from "../../../shared/arch/types";
import type { LspFacts } from "../lsp/client";
import type { CompletionOptions, ProviderConfig, ProviderTokenUsage } from "../agent/provider";
import { cappedRetryAfterMs, completeJson } from "../agent/provider";
import { sleepWithSignal } from "../agent/operation";
import { readFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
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

/**
 * Per-round parse guard only (one structured call cannot legitimately emit
 * more nodes than its output-token budget allows). This is NOT a global
 * architecture-size cap: total L0/L1/facet counts scale with the project and
 * are bounded by the token budget + pending queue, never by discarding
 * already-generated nodes.
 */
const MAX_NODES_PER_ROUND = 1000;
const MAX_RESPONSIBILITY = 280;
const MAX_DOMAIN = 48;
const MAX_SYMBOLS_PER_FILE = 24;
const MAX_MEMBERS_PER_FILE = 12;
/** Max files bundled into a single L1 authoring call (keeps prompts bounded). */
const L1_BATCH_FILES = 40;
/** Max L1 entities bundled into a single facets authoring call. */
const FACET_BATCH_ENTITIES = 12;
/**
 * There is deliberately no fixed round cap: round count scales with project
 * size (files / batch size). Cost is bounded by the token budget instead —
 * when it runs out, remaining batches go to the pending queue for resume
 * rather than being silently truncated.
 */
/** Default total token budget for one design pass (prompt + completion). */
export const DEFAULT_SCAN_TOKEN_BUDGET = 200_000;
/** Read-only snippet supplementation: sparse-fact files per batch / bytes each. */
const MAX_SNIPPET_FILES_PER_BATCH = 8;
const MAX_SNIPPET_BYTES = 2_000;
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
  /**
   * Nodes already committed in earlier scans (marked `semantic`). The agent
   * reuses them instead of re-authoring: L0 paths and L1 entities present here
   * are skipped, so a rescan resumes rather than starting over from L0.
   */
  existingNodes?: ArchNodeDraft[];
  /**
   * Batches a model round already answered in an earlier pass, keyed by file
   * path / entity name with a content signature. Matching entries are never
   * re-offered to the model, even when the earlier answer claimed no entity
   * for that file — a successful batch is done, not pending forever.
   */
  attempted?: ArchDesignAttempted;
  signal: AbortSignal;
  /**
   * Total token budget (prompt + completion) for this pass. When exhausted
   * the pass stops, keeps everything designed so far, and reports the
   * remaining work as pending — it never masquerades as complete.
   */
  tokenBudget?: number;
  /**
   * Read-only snippet reader for files whose structural/LSP facts are too
   * sparse to describe. Must stay inside the project root; defaults to a
   * bounded fs read. Scan/design stages never get write or CLI tools.
   */
  readSnippet?: (relativePath: string) => string | null;
  onUsage?: (usage: ProviderTokenUsage) => void;
  onProgress?: (progress: ArchDesignProgress) => void;
  /** Provider Retry-After wait (capped) so the UI can announce it. */
  onRetryWait?: CompletionOptions["onRetryWait"];
  /**
   * Incremental commit hook. Fired after the L0 layer is designed and again
   * after each L1 module round completes, delivering the design built *so far*
   * plus whether it is complete. The session commits each partial design to the
   * WAL, so a scan interrupted by rate limits / a crash resumes from the last
   * committed layer instead of starting over. `complete` is true on the final
   * call (or when no further progress is possible).
   */
  onCommit?: (progress: {
    scan: ScanResult;
    designed: ArchNodeDraft[];
    summary: string;
    complete: boolean;
    pending: ArchDesignPending;
    attempted: ArchDesignAttempted;
  }) => void | Promise<void>;
  /** Override the completion primitive (tests). Defaults to completeJson. */
  complete?: (
    system: string,
    user: string,
    options?: {
      temperature?: number;
      maxTokens?: number;
      signal?: AbortSignal;
      onUsage?: (u: ProviderTokenUsage) => void;
      onJsonRepair?: () => void;
    },
  ) => Promise<Record<string, unknown>>;
}

/** Structured design progress: stage + batch x/y for the waiting UI. */
export interface ArchDesignProgress {
  stage: "l0" | "l1" | "facets" | "done";
  current: number;
  total: number;
  detail?: string;
  tokensUsed?: number;
  tokenBudget?: number;
}

/** Work left for a later resume pass (budget exhausted or rounds failed). */
export interface ArchDesignPending {
  /** Files whose L1 description is still missing. */
  l1Files: string[];
  /** L1 entity names whose facets are still missing. */
  facetEntities: string[];
}

/** Answered batches, keyed by file/entity with a content signature. */
export interface ArchDesignAttempted {
  l1Files: Record<string, string>;
  facetEntities: Record<string, string>;
}

export interface ArchDesignEstimate {
  files: number;
  l1Rounds: number;
  facetRounds: number;
  estimatedTokens: number;
}

/**
 * Rough pre-scan cost estimate so the user hears the scale before tokens
 * burn: L0 once, L1 in file batches, facets in entity batches (entities
 * approximated as files/2). Per-round prompt+output is estimated from batch
 * size; the hard stop is the token budget, this is only the heads-up.
 */
export function estimateArchitectureDesign(scan: ScanResult): ArchDesignEstimate {
  const files = scan.files.length;
  const l1Rounds = Math.max(1, Math.ceil(files / L1_BATCH_FILES));
  const facetRounds = Math.ceil(files / 2 / FACET_BATCH_ENTITIES);
  const estimatedTokens =
    8_000 +
    l1Rounds * (L1_BATCH_FILES * 160 + 4_000) +
    facetRounds * (FACET_BATCH_ENTITIES * 220 + 3_000);
  return { files, l1Rounds, facetRounds, estimatedTokens };
}

export interface ArchitectureDesignResult {
  /** The structural scan with the LLM-authored design as its nodes. */
  scan: ScanResult;
  /** The LLM-authored L0/L1/facet nodes that were applied. */
  designed: ArchNodeDraft[];
  warnings: string[];
  /** True when at least the L0 layer was designed (partial L1/facets allowed). */
  applied: boolean;
  /**
   * True only when every round that ran succeeded and nothing was cut by a
   * round/file cap. A failed batch or a truncated round list makes the
   * design partial (retryable), never "complete" (issue 10).
   */
  complete: boolean;
  /** Labels of rounds that failed after retries (empty when complete). */
  failedRounds: string[];
  /** True when work remains pending (budget exhausted or rounds failed). */
  truncated: boolean;
  /** Remaining work for resume; empty only when truly complete. */
  pending: ArchDesignPending;
  /** Answered batches (input merged with this pass) for checkpointing. */
  attempted: ArchDesignAttempted;
  /** True when the token budget stopped the pass. */
  budgetExhausted: boolean;
  tokensUsed: number;
  tokenBudget: number;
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
function modulePaths(node: ArchNodeDraft): string[] {
  const paths = new Set<string>();
  const metaPaths = node.metadata?.paths;
  if (Array.isArray(metaPaths)) {
    for (const value of metaPaths) {
      if (typeof value === "string" && value) paths.add(value);
    }
  }
  if (node.path) paths.add(node.path);
  return [...paths];
}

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
      const rawPaths = Array.isArray(raw.paths) ? raw.paths : [raw.path];
      const paths = [
        ...new Set(
          rawPaths
            .map((value) => relPath(value))
            .filter((value): value is string => value !== null && dirSet.has(value)),
        ),
      ];
      if (paths.length === 0) continue;
      const responsibility = cleanText(raw.responsibility, MAX_RESPONSIBILITY);
      if (!responsibility) continue;
      const kind = validKindFor("L0", raw.kind);
      const name =
        typeof raw.name === "string" && raw.name.trim()
          ? raw.name.trim()
          : (paths[0].split("/").filter(Boolean).pop() ?? paths[0]);
      const dedupKey = name.toLowerCase();
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);
      nodes.push({
        id: stableIds.node("module", paths.length > 1 ? `group:${dedupKey}` : paths[0]),
        level: "L0",
        kind,
        parentId: null,
        name,
        path: paths[0],
        file: "",
        symbol: "",
        responsibility,
        intentId: null,
        status: "active",
        metadata: {
          origin: "scan",
          scanned: true,
          semantic: true,
          paths,
          ...(typeof raw.domain === "string" && raw.domain.trim()
            ? { domain: cleanText(raw.domain, MAX_DOMAIN).toLowerCase() }
            : {}),
        },
      });
      if (nodes.length >= MAX_NODES_PER_ROUND) break;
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
      // The owning L0 module path (so L1s hang under the right L0). Validated
      // against the authored L0 set; fall back to the containing directory.
      const module = cleanText(raw.module, 128);
      seen.add(name);
      const kind = validKindFor("L1", raw.kind, structuralByPath.get(files[0])?.kind);
      nodes.push({
        id: stableIds.node("entity", name),
        level: "L1",
        kind,
        parentId: null,
        name,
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
          ...(module ? { module } : {}),
          ...(typeof raw.domain === "string" && raw.domain.trim()
            ? { domain: cleanText(raw.domain, MAX_DOMAIN).toLowerCase() }
            : {}),
        },
      });
      if (nodes.length >= MAX_NODES_PER_ROUND) break;
    }
    return nodes;
  }

  // facet
  const knownParentsLower = knownParents
    ? new Set([...knownParents].map((item) => item.toLowerCase()))
    : null;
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
    if (knownParentsLower && !knownParentsLower.has(parent.toLowerCase())) continue;
    const key = `${parent.toLowerCase()}|${name.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const parsedFile = relPath(raw.file) ?? "";
    const file = parsedFile && fileSet.has(parsedFile) ? parsedFile : "";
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
    if (nodes.length >= MAX_NODES_PER_ROUND) break;
  }
  return nodes;
}

/**
 * Parent wiring: facet → its L1 entity (by name); L1 → the L0 directory that
 * contains its files; L0 → the containing L0 directory, else the system root.
 *
 * Facets are matched to L1 entities by the `metadata.parent` string the model
 * emitted. When that string does not hit the L1 name map exactly (case/whitespace
 * drift in the authored names), fall back to a case-insensitive lookup, then to
 * matching the facet's own `file` against the L1's file set. This keeps facets
 * attached to the right L1 instead of orphaning them at the system root.
 */
function repairParents(nodes: ArchNodeDraft[], systemId: string): ArchNodeDraft[] {
  const l0ByPath = new Map<string, ArchNodeDraft>();
  const l0ByNameLower = new Map<string, ArchNodeDraft>();
  const l1ByName = new Map<string, ArchNodeDraft>();
  const l1ByFiles = new Map<string, ArchNodeDraft>();
  const l1ByNameLower = new Map<string, ArchNodeDraft>();
  for (const node of nodes) {
    if (node.level === "L0") {
      l0ByNameLower.set(node.name.toLowerCase(), node);
      for (const path of modulePaths(node)) {
        if (!l0ByPath.has(path)) l0ByPath.set(path, node);
      }
    } else if (node.level === "L1") {
      l1ByName.set(node.name, node);
      l1ByNameLower.set(node.name.toLowerCase(), node);
      const files = node.metadata?.files;
      if (Array.isArray(files)) {
        for (const f of files) {
          if (typeof f === "string" && !l1ByFiles.has(f)) l1ByFiles.set(f, node);
        }
      }
      if (node.path) l1ByFiles.set(node.path, node);
    }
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
      const exact = l1ByName.get(parentName);
      if (exact) return { ...node, parentId: exact.id };
      const fuzzy = l1ByNameLower.get(parentName.toLowerCase());
      if (fuzzy) return { ...node, parentId: fuzzy.id };
      // Fall back to the facet's own file → the L1 entity that owns it.
      const facetFile = node.file || node.path;
      const byFile = facetFile ? l1ByFiles.get(facetFile) : undefined;
      return { ...node, parentId: byFile ? byFile.id : systemId };
    }
    if (node.level === "L1") {
      // Prefer the L0 module the entity explicitly named (by name or any of its
      // directory paths); fall back to the L0 that contains the majority of its
      // files.
      const moduleName = node.metadata?.module;
      if (typeof moduleName === "string" && moduleName) {
        const byPath = l0ByPath.get(moduleName);
        if (byPath) return { ...node, parentId: byPath.id };
        const byName = l0ByNameLower.get(moduleName.toLowerCase());
        if (byName) return { ...node, parentId: byName.id };
      }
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
    return { ...node, parentId: parent && parent.id !== node.id ? parent.id : systemId };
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
  // External dependency packages are structural facts, not LLM semantics: the
  // design never authors them, so preserve every structural external node and
  // let it hang off the system root.
  for (const node of structural.nodes) {
    if (node.kind === "external" && !seen.has(node.id)) {
      seen.add(node.id);
      nodes.push(node);
    }
  }

  // Map each source file to the L1 entity that owns it. An entity may span
  // several files and a file may be shared, so build a file -> [L1] index and
  // pick the first owner for display/edge purposes. L0 only covers files when
  // no L1 owns them (a module acting as the owner of its contents).
  const l1ByPath = new Map<string, ArchNodeDraft>();
  const l0ByPath = new Map<string, ArchNodeDraft>();
  const fileOwners = new Map<string, ArchNodeDraft[]>();
  const authoredFacetKeys = new Set<string>();
  for (const node of designed) {
    if (node.level === "L0") {
      for (const path of modulePaths(node)) {
        if (!l0ByPath.has(path)) l0ByPath.set(path, node);
      }
    } else if (node.level === "L1") {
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
    } else if (node.level === "facet" && node.parentId) {
      authoredFacetKeys.add(`${node.parentId}|${node.name.toLowerCase()}`);
    }
  }
  // Preserve structural AST/LSP facets for authored L1 entities when the LLM
  // facet pass skipped or omitted them, so the L1 inspector never drops to 0.
  for (const node of structural.nodes) {
    if (node.level !== "facet") continue;
    const facetFile = node.file || node.path;
    if (!facetFile) continue;
    const owners = fileOwners.get(facetFile);
    if (!owners || owners.length === 0) continue;
    const owner = owners[0];
    const key = `${owner.id}|${node.name.toLowerCase()}`;
    if (authoredFacetKeys.has(key)) continue;
    authoredFacetKeys.add(key);
    const id = stableIds.facet(owner.id, `${node.kind}:${node.name}`);
    if (seen.has(id)) continue;
    seen.add(id);
    nodes.push({ ...node, id, parentId: owner.id });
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
  // depends_on edges: map each endpoint to an authored node when it is a file
  // (via its L1/L0 owner); external packages keep their own structural node id.
  const nodeForEndpoint = (id: string): string | null => {
    const node = structural.nodes.find((candidate) => candidate.id === id);
    if (!node) return null;
    if (node.kind === "external") return node.id;
    const owner = nodeForFile(node.path);
    return owner ? owner.id : null;
  };
  for (const edge of structural.edges) {
    if (edge.kind !== "depends_on") continue;
    const fromNode = nodeForEndpoint(edge.from);
    const toNode = nodeForEndpoint(edge.to);
    if (fromNode && toNode) addEdge(fromNode, "depends_on", toNode);
  }

  return {
    ...structural,
    files,
    nodes,
    edges,
    stats: { ...structural.stats, nodes: nodes.length, edges: edges.length },
  };
}

function indexLspSymbols(lspFacts: LspFacts | undefined): Map<string, string[]> {
  const symbolsByPath = new Map<string, string[]>();
  for (const symbol of lspFacts?.symbols ?? []) {
    const list = symbolsByPath.get(symbol.path) ?? [];
    const entry = symbol.detail ? `${symbol.name} (${symbol.detail})` : symbol.name;
    if (!list.includes(entry) && list.length < MAX_SYMBOLS_PER_FILE) list.push(entry);
    symbolsByPath.set(symbol.path, list);
  }
  return symbolsByPath;
}

function buildLayoutContext(
  scan: ScanResult,
  lspFacts: LspFacts | undefined,
  onlyPaths?: ReadonlySet<string>,
): string {
  const symbolsByPath = indexLspSymbols(lspFacts);
  const byDir = new Map<
    string,
    { files: string[]; exports: Set<string>; imports: Set<string>; lsp: Set<string> }
  >();
  for (const file of scan.files) {
    if (onlyPaths && !onlyPaths.has(file.path)) continue;
    const dir = file.path.slice(0, file.path.lastIndexOf("/")) || ".";
    const base = file.path.split("/").filter(Boolean).pop() ?? file.path;
    const entry = byDir.get(dir) ?? {
      files: [],
      exports: new Set<string>(),
      imports: new Set<string>(),
      lsp: new Set<string>(),
    };
    if (!entry.files.includes(base)) entry.files.push(base);
    for (const exp of file.exports.slice(0, 4)) entry.exports.add(exp);
    for (const imp of file.imports.slice(0, 4)) entry.imports.add(imp);
    for (const sym of (symbolsByPath.get(file.path) ?? []).slice(0, 6)) entry.lsp.add(sym);
    byDir.set(dir, entry);
  }
  return [...byDir.entries()]
    .map(([dir, info]) => {
      const parts = [`${dir}/: ${info.files.slice(0, 30).join(", ")}`];
      if (info.lsp.size > 0) parts.push(`lsp: ${[...info.lsp].slice(0, 14).join(", ")}`);
      else if (info.exports.size > 0)
        parts.push(`exports: ${[...info.exports].slice(0, 10).join(", ")}`);
      if (info.imports.size > 0) parts.push(`imports: ${[...info.imports].slice(0, 8).join(", ")}`);
      return parts.join(" | ");
    })
    .join("\n");
}

function formatFileFacts(files: ScanResult["files"], symbolsByPath: Map<string, string[]>): string {
  return files
    .map((file) => {
      const parts = [
        `${file.path} [${file.language}]`,
        `exports: ${file.exports.slice(0, 6).join(", ") || "none"}`,
      ];
      if (file.imports.length > 0) parts.push(`imports: ${file.imports.slice(0, 4).join(", ")}`);
      if (file.members.length > 0)
        parts.push(
          `members: ${file.members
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

export async function runArchitectureDesignAgent(
  input: ArchitectureDesignInput,
): Promise<ArchitectureDesignResult> {
  const warnings: string[] = [];
  const failedRounds: string[] = [];
  const pending: ArchDesignPending = { l1Files: [], facetEntities: [] };
  const attempted: ArchDesignAttempted = {
    l1Files: { ...input.attempted?.l1Files },
    facetEntities: { ...input.attempted?.facetEntities },
  };
  // Content signature from the scan manifest: an attempted record only
  // suppresses re-authoring while the file is unchanged.
  const fileSignature = (path: string): string => {
    const entry = input.scan.manifest?.[path];
    return entry ? `${entry.mtimeMs}:${entry.size}` : "";
  };
  const l1Attempted = (path: string): boolean =>
    attempted.l1Files[path] !== undefined && attempted.l1Files[path] === fileSignature(path);
  const facetSignature = (files: string[]): string =>
    files.map((file) => `${file}@${fileSignature(file)}`).join("|");
  const tokenBudget = input.tokenBudget ?? DEFAULT_SCAN_TOKEN_BUDGET;
  let tokensUsed = 0;
  let budgetExhausted = false;
  const trackUsage = (usage: ProviderTokenUsage): void => {
    tokensUsed += usage.promptTokens + usage.completionTokens;
    input.onUsage?.(usage);
  };
  const emitProgress = (progress: ArchDesignProgress): void =>
    input.onProgress?.({ ...progress, tokensUsed, tokenBudget });
  // Read-only snippet supplementation (scan/design never writes or execs):
  // bounded head-of-file reads, project-root contained, for sparse facts.
  const readSnippet =
    input.readSnippet ??
    ((relativePath: string): string | null => {
      try {
        const root = resolve(input.root);
        const target = resolve(join(root, relativePath));
        if (target !== root && !target.startsWith(root + sep)) return null;
        return readFileSync(target, "utf8").slice(0, MAX_SNIPPET_BYTES);
      } catch {
        return null;
      }
    });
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
        onUsage: options?.onUsage ?? trackUsage,
        onJsonRepair: options?.onJsonRepair,
        onRetryWait: input.onRetryWait,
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
    options: { recordFailure?: boolean } = {},
  ): Promise<Record<string, unknown> | null> => {
    let lastError = "";
    // Attempts are a budget of model calls: a JSON-repair call inside
    // completeJson consumes one too, so 3 attempts can never become 6 calls.
    let callsUsed = 0;
    while (callsUsed < ROUND_ATTEMPTS) {
      if (input.signal.aborted) return null;
      if (tokensUsed >= tokenBudget) {
        budgetExhausted = true;
        return null;
      }
      callsUsed += 1;
      const attemptUser =
        callsUsed > 1 && lastError
          ? `${user}\n\nPrevious attempt failed: ${lastError.slice(0, 500)}\nDo not repeat that failure. Return exactly one strict JSON object matching the schema, using only paths/names present in the input.`
          : user;
      try {
        return await complete(system, attemptUser, {
          signal: input.signal,
          onUsage: trackUsage,
          onJsonRepair: () => {
            callsUsed += 1;
          },
        });
      } catch (error) {
        if (input.signal.aborted) return null;
        lastError = error instanceof Error ? error.message : String(error);
        if (callsUsed >= ROUND_ATTEMPTS) {
          if (options.recordFailure !== false) {
            failedRounds.push(label);
            warnings.push(`${label} round failed after ${callsUsed} model call(s): ${lastError}`);
          }
          return null;
        }
        const providerError = error as { retryAfterSeconds?: number };
        const waitMs =
          typeof providerError.retryAfterSeconds === "number"
            ? cappedRetryAfterMs(providerError.retryAfterSeconds)
            : (2 + callsUsed * 2) * 1000;
        if (typeof providerError.retryAfterSeconds === "number" && waitMs > 0) {
          input.onRetryWait?.({
            waitMs,
            status: 429,
            retryAfterSeconds: providerError.retryAfterSeconds,
            capped: waitMs < providerError.retryAfterSeconds * 1000,
          });
        }
        try {
          await sleepWithSignal(waitMs, input.signal);
        } catch {
          return null;
        }
      }
    }
    return null;
  };

  /**
   * Run many independent per-module / per-entity rounds concurrently (bounded)
   * instead of serially. A free model takes ~10–60s per call, so 30+ serial
   * rounds would take many minutes; a bounded concurrency keeps wall-clock time
   * down while still capping total in-flight requests.
   */
  const CONcurrency = 3;
  const runParallel = async (
    jobs: Array<() => Promise<Record<string, unknown> | null>>,
  ): Promise<Array<Record<string, unknown> | null>> => {
    const results: Array<Record<string, unknown> | null> = [];
    for (let i = 0; i < jobs.length; i += 1) results.push(null);
    let cursor = 0;
    const worker = async (): Promise<void> => {
      while (cursor < jobs.length && !input.signal.aborted) {
        const index = cursor;
        cursor += 1;
        results[index] = await jobs[index]();
      }
    };
    const workers: Array<Promise<void>> = [];
    for (let i = 0; i < Math.min(CONcurrency, jobs.length); i += 1) workers.push(worker());
    await Promise.all(workers);
    return results;
  };

  // Resume state first: committed L0/L1/facets from earlier scans are reused,
  // and a fully-covering committed L0 layer is never re-authored (it used to
  // burn a full L0 round on every retry).
  const existing = (input.existingNodes ?? []).filter((node) => node.metadata?.semantic === true);
  const existingL0 = existing.filter((node) => node.level === "L0");
  const existingL1 = existing.filter((node) => node.level === "L1");
  const existingFacet = existing.filter((node) => node.level === "facet");
  const committedL0PathsEarly = new Set<string>();
  for (const node of existingL0)
    for (const path of modulePaths(node)) committedL0PathsEarly.add(path);
  const l0CoversAllFiles =
    existingL0.length > 0 &&
    input.scan.files.every((file) =>
      [...committedL0PathsEarly].some(
        (prefix) => file.path === prefix || file.path.startsWith(`${prefix}/`),
      ),
    );

  // Round 1 — L0 logical modules/layers/domains (each may span one or more directories).
  // Resume: a committed L0 layer is never re-authored wholesale. When it
  // covers every file the round is skipped entirely; when only some
  // directories are uncovered (new code, or a partial earlier answer) the
  // round sees ONLY the uncovered layout plus the existing module names.
  const l0UncoveredFiles = input.scan.files.filter(
    (file) =>
      ![...committedL0PathsEarly].some(
        (prefix) => file.path === prefix || file.path.startsWith(`${prefix}/`),
      ),
  );
  const l0Resume = existingL0.length > 0 && l0UncoveredFiles.length > 0;
  emitProgress({ stage: "l0", current: 0, total: 1 });
  const l0Raw = l0CoversAllFiles
    ? null
    : await runRound(
        "L0",
        systemPrompt(
          `You design the L0 module layer of a project's architecture. Using the directory layout, exports, imports, and LSP symbols, group the code into logical L0 modules, layers, or domains. A logical L0 module or layer does NOT need to be a single directory — it may span multiple related directories (list all of them in "paths"). Output strict JSON: {"modules":[{"name":"billing","kind":"module|layer|domain","paths":["src/billing","electron/billing"],"responsibility":"one concrete sentence on what this module or layer does for the system","domain":"optional"}]}. Every path in "paths" must be a real directory from the layout. Do not restate the name.${
            l0Resume
              ? ` Existing modules already cover the rest of the project: ${existingL0.map((node) => node.name).join(", ")}. The layout below contains ONLY directories no existing module covers — author modules for those only, do not repeat existing modules.`
              : ""
          }`,
        ),
        JSON.stringify(
          {
            layout: buildLayoutContext(
              input.scan,
              input.lspFacts,
              l0Resume ? new Set(l0UncoveredFiles.map((file) => file.path)) : undefined,
            ),
          },
          null,
          2,
        ),
      );
  emitProgress({ stage: "l0", current: 1, total: 1 });
  let l0Nodes = parseDesignNodes(asArray(l0Raw?.modules), "L0", fileSet, dirSet, structuralByPath);
  if (
    !l0CoversAllFiles &&
    l0Nodes.length === 0 &&
    existingL0.length === 0 &&
    !input.signal.aborted
  ) {
    // The round answered but produced no usable module: that is a partial
    // design with a retry entry, not a complete architecture.
    if (!failedRounds.includes("L0")) failedRounds.push("L0");
    warnings.push("L0 round produced no usable modules; the architecture is incomplete.");
  }
  let l1Nodes: ArchNodeDraft[] = [];
  const l1Names = new Set<string>();
  const committedL0Names = new Set<string>();
  const committedL0Paths = new Set<string>();
  for (const node of existingL0) {
    committedL0Names.add(node.name.toLowerCase());
    for (const p of modulePaths(node)) committedL0Paths.add(p);
  }
  // Drop newly-authored L0 that duplicate a committed one (keep the committed).
  l0Nodes = l0Nodes.filter(
    (node) =>
      !committedL0Names.has(node.name.toLowerCase()) &&
      !modulePaths(node).some((p) => committedL0Paths.has(p)),
  );
  l0Nodes = [...existingL0, ...l0Nodes];
  l1Nodes = [...existingL1];
  const facetNodes: ArchNodeDraft[] = [...existingFacet];
  for (const node of existingL1) l1Names.add(node.name);
  // Files already covered by a committed L1 entity. A module with some
  // committed L1 but uncovered files is half-finished: it stays pending for
  // just the uncovered files instead of being skipped forever.
  const committedL1Files = new Set<string>();
  for (const node of existingL1) {
    const files = Array.isArray(node.metadata?.files) ? node.metadata.files : [];
    for (const file of files) if (typeof file === "string") committedL1Files.add(file);
    if (node.file) committedL1Files.add(node.file);
  }

  // Incremental commit: after each meaningful progress step (L0 done, each L1
  // module done, facets done) hand the design-built-so-far to the session so it
  // can persist it. An interrupted scan then resumes from the last commit.
  const commitProgress = async (designed: ArchNodeDraft[], complete: boolean): Promise<void> => {
    if (!input.onCommit || designed.length === 0) return;
    const l0Count = designed.filter((node) => node.level === "L0").length;
    const l1Count = designed.filter((node) => node.level === "L1").length;
    const facetCount = designed.filter((node) => node.level === "facet").length;
    const systemId =
      input.scan.nodes.find((node) => node.kind === "system")?.id ?? stableIds.system("project");
    const repaired = repairParents(designed, systemId);
    const partialScan = buildArchitectureScan(input.scan, repaired);
    await input.onCommit({
      scan: partialScan,
      designed: repaired,
      summary: `Architecture designed: ${repaired.length} nodes (${l0Count} L0, ${l1Count} L1, ${facetCount} facets).`,
      complete,
      pending: {
        l1Files: [...new Set(pending.l1Files)],
        facetEntities: [...new Set(pending.facetEntities)],
      },
      attempted: {
        l1Files: { ...attempted.l1Files },
        facetEntities: { ...attempted.facetEntities },
      },
    });
  };
  // Commit as soon as L0 is done, even before L1/facets — including any
  // resumed L1/facet nodes, so this checkpoint never wipes earlier progress.
  await commitProgress([...l0Nodes, ...l1Nodes, ...facetNodes], false);

  // Round 2 — L1 entities, batched BY FILES (≤40 per call) across L0
  // modules using real LSP + file facts. A module larger than one batch is
  // split into several batches — never truncated. Round count scales with
  // project size; the token budget is the only stop, and whatever it leaves
  // behind lands in the pending queue for resume.
  emitProgress({ stage: "l1", current: 0, total: 0 });
  const symbolsByPath = indexLspSymbols(input.lspFacts);
  const filesForModule = (module: ArchNodeDraft): string[] => {
    const prefixes = modulePaths(module);
    return input.scan.files
      .filter((file) =>
        prefixes.some((prefix) => file.path === prefix || file.path.startsWith(`${prefix}/`)),
      )
      .map((file) => file.path);
  };
  const ingestL1 = (
    raw: Record<string, unknown> | null,
    fallbackModule: ArchNodeDraft | null,
  ): number => {
    const parsed = parseDesignNodes(
      asArray(raw?.entities),
      "L1",
      fileSet,
      dirSet,
      structuralByPath,
    );
    let added = 0;
    for (const node of parsed) {
      if (l1Names.has(node.name)) continue;
      if (!node.metadata.module && fallbackModule) node.metadata.module = fallbackModule.name;
      l1Nodes.push(node);
      l1Names.add(node.name);
      added += 1;
    }
    return added;
  };
  const uncoveredFilesForModule = (module: ArchNodeDraft): string[] =>
    filesForModule(module).filter((path) => !committedL1Files.has(path) && !l1Attempted(path));

  interface L1Batch {
    modules: ArchNodeDraft[];
    files: string[];
    label: string;
  }
  const l1Batches: L1Batch[] = [];
  for (const module of l0Nodes) {
    const uncovered = uncoveredFilesForModule(module);
    for (let i = 0; i < uncovered.length; i += L1_BATCH_FILES) {
      l1Batches.push({
        modules: [module],
        files: uncovered.slice(i, i + L1_BATCH_FILES),
        label: module.name,
      });
    }
  }
  // Ungrouped files: real files not under any authored L0, chunked the same way.
  const coveredPrefixes = new Set<string>();
  for (const module of l0Nodes)
    for (const prefix of modulePaths(module)) coveredPrefixes.add(prefix);
  const ungroupedFiles = input.scan.files
    .filter(
      (file) =>
        !committedL1Files.has(file.path) &&
        !l1Attempted(file.path) &&
        ![...coveredPrefixes].some(
          (prefix) => file.path === prefix || file.path.startsWith(`${prefix}/`),
        ),
    )
    .map((file) => file.path);
  for (let i = 0; i < ungroupedFiles.length; i += L1_BATCH_FILES) {
    l1Batches.push({
      modules: [],
      files: ungroupedFiles.slice(i, i + L1_BATCH_FILES),
      label: "ungrouped",
    });
  }
  // Merge consecutive small batches (distinct modules) up to the file cap so
  // small projects still finish L1 in one call.
  const mergedBatches: L1Batch[] = [];
  for (const batch of l1Batches) {
    const last = mergedBatches[mergedBatches.length - 1];
    if (
      last &&
      last.files.length + batch.files.length <= L1_BATCH_FILES &&
      batch.modules.every((m) => !last.modules.includes(m))
    ) {
      last.modules.push(...batch.modules);
      last.files.push(...batch.files);
      last.label = [...new Set([...last.label.split(","), batch.label])].join(",");
    } else {
      mergedBatches.push({ ...batch, modules: [...batch.modules], files: [...batch.files] });
    }
  }

  const l1Prompt = systemPrompt(
    `You design the L1 entity layer for the provided L0 modules. Using the files, exports, imports, LSP symbols, and any read-only file snippets, identify the semantic L1 units (classes, services, components, hooks, repositories, routes, stores, types, tables) under each L0 module. Each entity is one logical unit (which may map to one or multiple files), NOT a raw 1:1 file mirror. For each, choose its kind (component/hook/entity/service/repository/route/store/type/module/function/table/schema/config), write one concrete sentence on what it does, list its real file(s), and set "module" to the owning L0 module's "name". Output strict JSON: {"entities":[{"name":"…","kind":"service","responsibility":"…","module":"…","files":["…"]}]}. Use only file paths present in the input.`,
  );
  const runL1Batch = async (batch: L1Batch): Promise<void> => {
    const fileSetBatch = new Set(batch.files);
    const batchFiles = input.scan.files.filter((file) => fileSetBatch.has(file.path));
    // Read-only supplementation: files with no exports/members/LSP facts get
    // a bounded head snippet so the model is not guessing from a filename.
    const snippets: Record<string, string> = {};
    for (const file of batchFiles) {
      if (Object.keys(snippets).length >= MAX_SNIPPET_FILES_PER_BATCH) break;
      const sparse =
        file.exports.length === 0 &&
        file.members.length === 0 &&
        (symbolsByPath.get(file.path) ?? []).length === 0;
      if (!sparse) continue;
      const snippet = readSnippet(file.path);
      if (snippet) snippets[file.path] = snippet;
    }
    const raw = await runRound(
      `L1/${batch.label}`,
      l1Prompt,
      JSON.stringify(
        {
          modules: batch.modules.map((module) => ({
            name: module.name,
            kind: module.kind,
            paths: modulePaths(module),
            responsibility: module.responsibility,
          })),
          files: formatFileFacts(batchFiles, symbolsByPath),
          ...(Object.keys(snippets).length ? { snippets } : {}),
        },
        null,
        2,
      ),
      { recordFailure: batch.files.length <= 10 },
    );
    if (raw) {
      ingestL1(raw, batch.modules.length === 1 ? batch.modules[0] : null);
      // The batch was answered: every file in it is done, even ones the
      // model claimed no entity for. Recorded so no later pass re-offers them.
      for (const path of batch.files) attempted.l1Files[path] = fileSignature(path);
      return;
    }
    if (input.signal.aborted || budgetExhausted) {
      pending.l1Files.push(...batch.files);
      return;
    }
    // Failure: split the batch and retry smaller (with failure context in
    // each sub-round) instead of re-sending the identical prompt.
    if (batch.files.length > 10) {
      const mid = Math.ceil(batch.files.length / 2);
      await runL1Batch({ ...batch, files: batch.files.slice(0, mid) });
      await runL1Batch({ ...batch, files: batch.files.slice(mid) });
      return;
    }
    pending.l1Files.push(...batch.files);
  };
  emitProgress({ stage: "l1", current: 0, total: mergedBatches.length });
  for (const [batchIndex, batch] of mergedBatches.entries()) {
    if (input.signal.aborted || budgetExhausted) {
      pending.l1Files.push(...batch.files);
      continue;
    }
    emitProgress({
      stage: "l1",
      current: batchIndex,
      total: mergedBatches.length,
      detail: batch.label,
    });
    await runL1Batch(batch);
    emitProgress({
      stage: "l1",
      current: batchIndex + 1,
      total: mergedBatches.length,
      detail: batch.label,
    });
    await commitProgress([...l0Nodes, ...l1Nodes, ...facetNodes], false);
  }

  // Round 3 — facets, batched across L1 entities using LSP symbols & AST
  // members. No entity/node cap discards generated facets: batches the
  // budget cannot reach stay pending by entity name for resume.
  emitProgress({ stage: "facets", current: 0, total: 0 });
  interface FacetEntitySpec {
    name: string;
    kind: string;
    files: string[];
    members: string;
  }
  const facetSpecs: FacetEntitySpec[] = [];
  const entitiesWithFacets = new Set(
    existingFacet
      .map((node) =>
        typeof node.metadata?.parent === "string" ? node.metadata.parent.toLowerCase() : "",
      )
      .filter(Boolean),
  );
  for (const entity of l1Nodes) {
    if (entitiesWithFacets.has(entity.name.toLowerCase())) continue;
    const attemptedSig = attempted.facetEntities[entity.name];
    const entityFiles = [
      ...new Set([
        ...(Array.isArray(entity.metadata.files) ? (entity.metadata.files as string[]) : []),
        ...(entity.file ? [entity.file] : []),
      ]),
    ];
    if (attemptedSig !== undefined && attemptedSig === facetSignature(entityFiles)) continue;
    const metaFiles = Array.isArray(entity.metadata.files)
      ? (entity.metadata.files as string[])
      : [];
    const files = [...new Set([...metaFiles, ...(entity.file ? [entity.file] : [])])];
    if (files.length === 0) continue;
    const present = new Set(files);
    const members = input.scan.files
      .filter((file) => present.has(file.path))
      .map((file) => {
        const ast = file.members.slice(0, MAX_MEMBERS_PER_FILE).map((m) => `${m.name}:${m.kind}`);
        const lsp = symbolsByPath.get(file.path) ?? [];
        if (ast.length === 0 && lsp.length === 0) return "";
        return `${file.path} -> members: ${ast.join(", ") || "none"}${lsp.length ? ` | lsp: ${lsp.join(", ")}` : ""}`;
      })
      .filter(Boolean)
      .join("\n");
    if (!members) continue;
    facetSpecs.push({ name: entity.name, kind: entity.kind, files, members });
  }
  const facetBatches: FacetEntitySpec[][] = [];
  for (let i = 0; i < facetSpecs.length; i += FACET_BATCH_ENTITIES) {
    facetBatches.push(facetSpecs.slice(i, i + FACET_BATCH_ENTITIES));
  }
  let facetBatchesDone = 0;
  emitProgress({ stage: "facets", current: 0, total: facetBatches.length });
  const facetJobs = facetBatches.map(
    (batch) => async (): Promise<Record<string, unknown> | null> => {
      if (input.signal.aborted || budgetExhausted) {
        pending.facetEntities.push(...batch.map((item) => item.name));
        return null;
      }
      const facetPrompt = systemPrompt(
        `You design facets: the key exported members (methods/fields/properties) for each L1 entity listed. For each member present in the entity's LSP/AST members, write one concrete sentence on what it does and set "parent" to the exact L1 entity "name". Output strict JSON: {"facets":[{"parent":"…","name":"…","kind":"method|field|property","file":"…","responsibility":"…"}]}. Only use members present in the input.`,
      );
      const raw = await runRound(
        `facets/${batch.map((item) => item.name).join(",")}`,
        facetPrompt,
        JSON.stringify({ entities: batch }, null, 2),
      );
      if (!raw) {
        pending.facetEntities.push(...batch.map((item) => item.name));
        return null;
      }
      const known = new Set(
        facetNodes.map(
          (node) =>
            `${typeof node.metadata?.parent === "string" ? node.metadata.parent.toLowerCase() : ""}|${node.name.toLowerCase()}`,
        ),
      );
      for (const node of parseDesignNodes(
        asArray(raw.facets),
        "facet",
        fileSet,
        dirSet,
        structuralByPath,
        l1Names,
      )) {
        const key = `${typeof node.metadata?.parent === "string" ? node.metadata.parent.toLowerCase() : ""}|${node.name.toLowerCase()}`;
        if (known.has(key)) continue;
        known.add(key);
        facetNodes.push(node);
      }
      for (const item of batch) attempted.facetEntities[item.name] = facetSignature(item.files);
      facetBatchesDone += 1;
      // Checkpoint after each facet batch: a crash/close mid-facets must
      // not lose the facet progress already paid for.
      await commitProgress([...l0Nodes, ...l1Nodes, ...facetNodes], false);
      emitProgress({
        stage: "facets",
        current: facetBatchesDone,
        total: facetBatches.length,
        detail: batch.map((item) => item.name).join(", "),
      });
      return raw;
    },
  );
  await runParallel(facetJobs);

  // Complete means: not cancelled, an L0 layer exists, every round that ran
  // succeeded, and no cap cut remaining work. Anything else is partial and
  // keeps a retry entry instead of masquerading as finished.
  pending.l1Files = [...new Set(pending.l1Files)];
  pending.facetEntities = [...new Set(pending.facetEntities)];
  if (budgetExhausted) {
    warnings.push(
      `Scan token budget exhausted (${tokensUsed}/${tokenBudget} tokens used). ` +
        `Remaining: ${pending.l1Files.length} file(s) without L1 description, ` +
        `${pending.facetEntities.length} entit(ies) without facets. ` +
        `Progress is checkpointed; retry resumes from here with a fresh budget.`,
    );
  }
  const designComplete =
    !input.signal.aborted &&
    l0Nodes.length > 0 &&
    failedRounds.length === 0 &&
    pending.l1Files.length === 0 &&
    pending.facetEntities.length === 0 &&
    !budgetExhausted;
  const truncated =
    !designComplete && (pending.l1Files.length > 0 || pending.facetEntities.length > 0);

  const designed = [...l0Nodes, ...l1Nodes, ...facetNodes];
  if (designed.length === 0) {
    await commitProgress([], false);
    return {
      scan: input.scan,
      designed: [],
      warnings: [...warnings, "Architecture design produced no usable nodes in any round."],
      applied: false,
      complete: false,
      failedRounds,
      truncated,
      pending,
      attempted,
      budgetExhausted,
      tokensUsed,
      tokenBudget,
      summary: "Architecture design produced no usable design.",
    };
  }

  const systemNode = input.scan.nodes.find((node) => node.kind === "system");
  const systemId = systemNode?.id ?? stableIds.system("project");
  const repaired = repairParents(designed, systemId);
  const scan = buildArchitectureScan(input.scan, repaired);
  emitProgress({ stage: "done", current: repaired.length, total: repaired.length });
  // Final commit; `complete` follows the round-failure/truncation verdict.
  await commitProgress(repaired, designComplete);
  return {
    scan,
    designed: repaired,
    warnings,
    applied: true,
    complete: designComplete,
    failedRounds,
    truncated,
    pending,
    attempted,
    budgetExhausted,
    tokensUsed,
    tokenBudget,
    summary: `Architecture designed: ${repaired.length} nodes (${l0Nodes.length} L0, ${l1Nodes.length} L1, ${facetNodes.length} facets).`,
  };
}
