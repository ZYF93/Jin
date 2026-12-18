import type { ArchEdgeDraft, ArchNodeDraft, L1Kind, NodeKind } from "../../../shared/arch/types";
import type { LspFacts } from "../lsp/client";
import type { CompletionOptions, ProviderConfig, ProviderTokenUsage } from "../agent/provider";
import { cappedRetryAfterMs, completeJson } from "../agent/provider";
import { sleepWithSignal } from "../agent/operation";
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
/** Max files bundled into a single L1 authoring call (keeps prompts bounded). */
const L1_BATCH_FILES = 40;
/** Max L1 entities bundled into a single facets authoring call. */
const FACET_BATCH_ENTITIES = 12;
/** Cap on how many batched L1 / facet rounds to run (keeps cost bounded). */
const MAX_L1_ROUNDS = 24;
const MAX_FACET_ROUNDS = 40;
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
  signal: AbortSignal;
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
    },
  ) => Promise<Record<string, unknown>>;
}

/** Structured design progress: stage + batch x/y for the waiting UI. */
export interface ArchDesignProgress {
  stage: "l0" | "l1" | "facets" | "done";
  current: number;
  total: number;
  detail?: string;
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
  /** True when a cap (rounds/files/entities) cut work that remains. */
  truncated: boolean;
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
      if (nodes.length >= MAX_DESIGN_NODES) break;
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
    if (nodes.length >= MAX_DESIGN_NODES) break;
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

function buildLayoutContext(scan: ScanResult, lspFacts: LspFacts | undefined): string {
  const symbolsByPath = indexLspSymbols(lspFacts);
  const byDir = new Map<
    string,
    { files: string[]; exports: Set<string>; imports: Set<string>; lsp: Set<string> }
  >();
  for (const file of scan.files) {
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

function buildFilesContext(scan: ScanResult, lspFacts: LspFacts | undefined): string {
  const symbolsByPath = indexLspSymbols(lspFacts);
  return formatFileFacts(scan.files.slice(0, MAX_CONTEXT_FILES), symbolsByPath);
}

export async function runArchitectureDesignAgent(
  input: ArchitectureDesignInput,
): Promise<ArchitectureDesignResult> {
  const warnings: string[] = [];
  const failedRounds: string[] = [];
  let truncated = false;
  const markTruncated = (what: string): void => {
    truncated = true;
    warnings.push(`${what} was truncated by a design cap; the remainder needs another pass.`);
  };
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
  ): Promise<Record<string, unknown> | null> => {
    for (let attempt = 0; attempt < ROUND_ATTEMPTS; attempt += 1) {
      if (input.signal.aborted) return null;
      try {
        return await complete(system, user, { signal: input.signal, onUsage: input.onUsage });
      } catch (error) {
        if (input.signal.aborted) return null;
        if (attempt === ROUND_ATTEMPTS - 1) {
          failedRounds.push(label);
          warnings.push(
            `${label} round failed after ${attempt + 1} attempt(s): ${error instanceof Error ? error.message : String(error)}`,
          );
          return null;
        }
        // Back off before the next attempt. Honor the provider's retry hint on
        // 429 / circuit-open errors so a burst of per-module calls does not
        // keep hammering a rate-limited endpoint and trip the circuit. The
        // wait is capped and cancellable: Stop must wake it immediately
        // instead of after the full backoff.
        const providerError = error as { retryAfterSeconds?: number };
        const waitMs =
          typeof providerError.retryAfterSeconds === "number"
            ? cappedRetryAfterMs(providerError.retryAfterSeconds)
            : (2 + attempt * 2) * 1000;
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
  input.onProgress?.({ stage: "l0", current: 0, total: 1 });
  const l0Raw = l0CoversAllFiles
    ? null
    : await runRound(
        "L0",
        systemPrompt(
          `You design the L0 module layer of a project's architecture. Using the directory layout, exports, imports, and LSP symbols, group the code into logical L0 modules, layers, or domains. A logical L0 module or layer does NOT need to be a single directory — it may span multiple related directories (list all of them in "paths"). Output strict JSON: {"modules":[{"name":"billing","kind":"module|layer|domain","paths":["src/billing","electron/billing"],"responsibility":"one concrete sentence on what this module or layer does for the system","domain":"optional"}]}. Every path in "paths" must be a real directory from the layout. Do not restate the name.`,
        ),
        JSON.stringify({ layout: buildLayoutContext(input.scan, input.lspFacts) }, null, 2),
      );
  input.onProgress?.({ stage: "l0", current: 1, total: 1 });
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
    });
  };
  // Commit the L0 layer as soon as it is done, even before L1/facets.
  await commitProgress(l0Nodes, false);

  // Round 2 — L1 entities, batched across L0 modules using real LSP + file facts.
  // Small/medium projects complete in a single call; large repos batch by ~40 files.
  input.onProgress?.({ stage: "l1", current: 0, total: 0 });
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
  ): void => {
    const parsed = parseDesignNodes(
      asArray(raw?.entities),
      "L1",
      fileSet,
      dirSet,
      structuralByPath,
    );
    for (const node of parsed) {
      // Re-running a half-finished module must not duplicate committed L1.
      if (l1Names.has(node.name)) continue;
      if (!node.metadata.module && fallbackModule) node.metadata.module = fallbackModule.name;
      l1Nodes.push(node);
      l1Names.add(node.name);
    }
  };
  const uncoveredFilesForModule = (module: ArchNodeDraft): string[] =>
    filesForModule(module).filter((path) => !committedL1Files.has(path));
  const pendingModules = l0Nodes.filter((module) => uncoveredFilesForModule(module).length > 0);
  const l1Batches: ArchNodeDraft[][] = [];
  let currentBatch: ArchNodeDraft[] = [];
  let currentFileCount = 0;
  let batchedModules = 0;
  for (const module of pendingModules) {
    const count = uncoveredFilesForModule(module).length;
    if (currentBatch.length > 0 && currentFileCount + count > L1_BATCH_FILES) {
      l1Batches.push(currentBatch);
      currentBatch = [];
      currentFileCount = 0;
    }
    if (l1Batches.length >= MAX_L1_ROUNDS) break;
    currentBatch.push(module);
    currentFileCount += count;
    batchedModules += 1;
  }
  if (currentBatch.length > 0 && l1Batches.length < MAX_L1_ROUNDS) {
    l1Batches.push(currentBatch);
  }
  if (batchedModules < pendingModules.length) {
    markTruncated(
      `L1 design (${pendingModules.length - batchedModules} module(s) beyond the ${MAX_L1_ROUNDS}-round cap)`,
    );
  }
  input.onProgress?.({ stage: "l1", current: 0, total: l1Batches.length });
  for (const [batchIndex, batch] of l1Batches.entries()) {
    if (input.signal.aborted) break;
    input.onProgress?.({
      stage: "l1",
      current: batchIndex,
      total: l1Batches.length,
      detail: batch.map((module) => module.name).join(", "),
    });
    const batchFilePaths = new Set<string>();
    for (const module of batch) {
      for (const path of uncoveredFilesForModule(module)) batchFilePaths.add(path);
    }
    if (batchFilePaths.size > L1_BATCH_FILES) {
      markTruncated(
        `L1 batch ${batch.map((module) => module.name).join(",")} (${batchFilePaths.size - L1_BATCH_FILES} file(s) beyond the batch cap)`,
      );
    }
    const batchFiles = input.scan.files
      .filter((file) => batchFilePaths.has(file.path))
      .slice(0, L1_BATCH_FILES);
    const moduleSpecs = batch.map((module) => ({
      name: module.name,
      kind: module.kind,
      paths: modulePaths(module),
      responsibility: module.responsibility,
    }));
    const l1Prompt = systemPrompt(
      `You design the L1 entity layer for the provided L0 modules. Using the files, exports, imports, and LSP symbols, identify the semantic L1 units (classes, services, components, hooks, repositories, routes, stores, types, tables) under each L0 module. Each entity is one logical unit (which may map to one or multiple files), NOT a raw 1:1 file mirror. For each, choose its kind (component/hook/entity/service/repository/route/store/type/module/function/table/schema/config), write one concrete sentence on what it does, list its real file(s), and set "module" to the owning L0 module's "name". Output strict JSON: {"entities":[{"name":"…","kind":"service","responsibility":"…","module":"…","files":["…"]}]}. Use only file paths present in the input.`,
    );
    const raw = await runRound(
      `L1/${batch.map((m) => m.name).join(",")}`,
      l1Prompt,
      JSON.stringify(
        {
          modules: moduleSpecs,
          files: formatFileFacts(batchFiles, symbolsByPath),
        },
        null,
        2,
      ),
    );
    ingestL1(raw, batch.length === 1 ? batch[0] : null);
    input.onProgress?.({
      stage: "l1",
      current: batchIndex + 1,
      total: l1Batches.length,
      detail: batch.map((module) => module.name).join(", "),
    });
    await commitProgress([...l0Nodes, ...l1Nodes, ...facetNodes], false);
  }
  // Ungrouped files: real files not under any authored L0.
  const covered = new Set<string>();
  for (const module of l0Nodes) {
    for (const p of modulePaths(module)) covered.add(p);
  }
  const ungroupedFiles = input.scan.files.filter(
    (file) =>
      !committedL1Files.has(file.path) &&
      ![...covered].some((prefix) => file.path === prefix || file.path.startsWith(`${prefix}/`)),
  );
  if (ungroupedFiles.length > L1_BATCH_FILES) {
    markTruncated(
      `L1 ungrouped design (${ungroupedFiles.length - L1_BATCH_FILES} file(s) beyond the batch cap)`,
    );
  }
  if (
    !input.signal.aborted &&
    ungroupedFiles.length > 0 &&
    l1Nodes.length < MAX_DESIGN_NODES - 12
  ) {
    const ungroupedPresent = new Set(
      ungroupedFiles.map((file) => file.path).slice(0, L1_BATCH_FILES),
    );
    const ungroupedContext = buildFilesContext(input.scan, input.lspFacts)
      .split("\n")
      .filter((line) => {
        const idx = line.indexOf(" [");
        const path = idx > 0 ? line.slice(0, idx) : "";
        return ungroupedPresent.has(path);
      })
      .join("\n");
    const raw = await runRound(
      "L1/ungrouped",
      systemPrompt(
        `You design the L1 entity layer for top-level files not under a named L0 module. Each entity is one logical unit (not a raw file mirror). Output strict JSON: {"entities":[{"name":"…","kind":"service","responsibility":"…","files":["…"]}]}. Use only file paths present in the input.`,
      ),
      JSON.stringify(
        {
          module: ".",
          moduleName: "ungrouped",
          files: ungroupedContext,
        },
        null,
        2,
      ),
    );
    ingestL1(raw, null);
    await commitProgress([...l0Nodes, ...l1Nodes, ...facetNodes], false);
  }

  // Round 3 — facets, batched across L1 entities using LSP symbols & AST members.
  input.onProgress?.({ stage: "facets", current: 0, total: 0 });
  interface FacetEntitySpec {
    name: string;
    kind: string;
    files: string[];
    members: string;
  }
  const facetSpecs: FacetEntitySpec[] = [];
  // Entities that already have committed facets are not re-authored.
  const entitiesWithFacets = new Set(
    existingFacet
      .map((node) =>
        typeof node.metadata?.parent === "string" ? node.metadata.parent.toLowerCase() : "",
      )
      .filter(Boolean),
  );
  for (const entity of l1Nodes) {
    if (entitiesWithFacets.has(entity.name.toLowerCase())) continue;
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
  const facetBatchTotal = Math.ceil(facetSpecs.length / FACET_BATCH_ENTITIES);
  if (facetBatchTotal > MAX_FACET_ROUNDS) {
    markTruncated(
      `facet design (${facetBatchTotal - MAX_FACET_ROUNDS} batch(es) beyond the ${MAX_FACET_ROUNDS}-round cap)`,
    );
  }
  const facetJobs: Array<() => Promise<Record<string, unknown> | null>> = [];
  let facetBatchesDone = 0;
  input.onProgress?.({
    stage: "facets",
    current: 0,
    total: Math.min(facetBatchTotal, MAX_FACET_ROUNDS),
  });
  for (let i = 0; i < facetSpecs.length; i += FACET_BATCH_ENTITIES) {
    if (facetJobs.length >= MAX_FACET_ROUNDS) break;
    const batch = facetSpecs.slice(i, i + FACET_BATCH_ENTITIES);
    const facetPrompt = systemPrompt(
      `You design facets: the key exported members (methods/fields/properties) for each L1 entity listed. For each member present in the entity's LSP/AST members, write one concrete sentence on what it does and set "parent" to the exact L1 entity "name". Output strict JSON: {"facets":[{"parent":"…","name":"…","kind":"method|field|property","file":"…","responsibility":"…"}]}. Only use members present in the input.`,
    );
    facetJobs.push(() =>
      runRound(
        `facets/${batch.map((item) => item.name).join(",")}`,
        facetPrompt,
        JSON.stringify({ entities: batch }, null, 2),
      ).then((raw) => {
        const known = new Set(
          facetNodes.map(
            (node) =>
              `${typeof node.metadata?.parent === "string" ? node.metadata.parent.toLowerCase() : ""}|${node.name.toLowerCase()}`,
          ),
        );
        for (const node of parseDesignNodes(
          asArray(raw?.facets),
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
        facetBatchesDone += 1;
        input.onProgress?.({
          stage: "facets",
          current: facetBatchesDone,
          total: Math.min(facetBatchTotal, MAX_FACET_ROUNDS),
          detail: batch.map((item) => item.name).join(", "),
        });
        return raw;
      }),
    );
  }
  await runParallel(facetJobs);
  if (facetNodes.length > MAX_DESIGN_NODES) {
    markTruncated(
      `facet design (${facetNodes.length - MAX_DESIGN_NODES} facet(s) beyond the node cap)`,
    );
  }
  facetNodes.length = Math.min(facetNodes.length, MAX_DESIGN_NODES);

  // Complete means: not cancelled, an L0 layer exists, every round that ran
  // succeeded, and no cap cut remaining work. Anything else is partial and
  // keeps a retry entry instead of masquerading as finished.
  const designComplete =
    !input.signal.aborted && l0Nodes.length > 0 && failedRounds.length === 0 && !truncated;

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
      summary: "Architecture design produced no usable design.",
    };
  }

  const systemNode = input.scan.nodes.find((node) => node.kind === "system");
  const systemId = systemNode?.id ?? stableIds.system("project");
  const repaired = repairParents(designed, systemId);
  const scan = buildArchitectureScan(input.scan, repaired);
  input.onProgress?.({ stage: "done", current: repaired.length, total: repaired.length });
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
    summary: `Architecture designed: ${repaired.length} nodes (${l0Nodes.length} L0, ${l1Nodes.length} L1, ${facetNodes.length} facets).`,
  };
}
