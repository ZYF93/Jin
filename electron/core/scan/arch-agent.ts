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
/** Cap on how many per-L0 "L1 entities" rounds to run (keeps cost bounded). */
const MAX_L1_ROUNDS = 24;
/** Cap on how many per-L1 "facets" rounds to run. */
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
  onProgress?: (message: string) => void;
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

export interface ArchitectureDesignResult {
  /** The structural scan with the LLM-authored design as its nodes. */
  scan: ScanResult;
  /** The LLM-authored L0/L1/facet nodes that were applied. */
  designed: ArchNodeDraft[];
  warnings: string[];
  /** True when at least the L0 layer was designed (partial L1/facets allowed). */
  applied: boolean;
  /** True when the design finished (all L1 modules + facets), not just partial. */
  complete: boolean;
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
 *
 * Facets are matched to L1 entities by the `metadata.parent` string the model
 * emitted. When that string does not hit the L1 name map exactly (case/whitespace
 * drift in the authored names), fall back to a case-insensitive lookup, then to
 * matching the facet's own `file` against the L1's file set. This keeps facets
 * attached to the right L1 instead of orphaning them at the system root.
 */
function repairParents(nodes: ArchNodeDraft[], systemId: string): ArchNodeDraft[] {
  const l0ByPath = new Map<string, ArchNodeDraft>();
  const l1ByName = new Map<string, ArchNodeDraft>();
  const l1ByFiles = new Map<string, ArchNodeDraft>();
  const l1ByNameLower = new Map<string, ArchNodeDraft>();
  for (const node of nodes) {
    if (node.level === "L0") l0ByPath.set(node.path, node);
    else if (node.level === "L1") {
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
      // Prefer the L0 module the entity explicitly named; fall back to the L0
      // that contains the majority of its files, else the first file's L0.
      const moduleName = node.metadata?.module;
      if (typeof moduleName === "string" && moduleName) {
        const exact = l0ByPath.get(moduleName);
        if (exact) return { ...node, parentId: exact.id };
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
        // Back off before the next attempt. Honor the provider's retry hint on
        // 429 / circuit-open errors so a burst of per-module calls does not
        // keep hammering a rate-limited endpoint and trip the circuit.
        const providerError = error as { retryAfterSeconds?: number };
        const waitSeconds =
          typeof providerError.retryAfterSeconds === "number"
            ? Math.min(providerError.retryAfterSeconds, 35)
            : 2 + attempt * 2;
        await new Promise((resolve) => setTimeout(resolve, waitSeconds * 1000));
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

  // Round 1 — L0 modules/domains from the directory layout.
  input.onProgress?.("designing L0 modules");
  const l0Raw = await runRound(
    "L0",
    systemPrompt(
      `You design the L0 module layer of a project's architecture. Group the code into L0 modules/domains based on the directory layout and per-directory symbol counts. Output strict JSON: {"modules":[{"path":"src/billing","name":"billing","kind":"module|layer|domain","responsibility":"one concrete sentence on what this module does for the system","domain":"optional"}]}. path must be a real directory. Do not restate the name.`,
    ),
    JSON.stringify({ layout: buildLayoutContext(input.scan) }, null, 2),
  );
  let l0Nodes = parseDesignNodes(asArray(l0Raw?.modules), "L0", fileSet, dirSet, structuralByPath);
  let l1Nodes: ArchNodeDraft[] = [];
  const l1Names = new Set<string>();
  // Resume: reuse L0/L1 nodes committed in earlier scans instead of re-authoring
  // them. This is what makes a second scan pick up where the first left off
  // instead of restarting from L0.
  const existing = (input.existingNodes ?? []).filter((node) => node.metadata?.semantic === true);
  const committedL0Paths = new Set<string>();
  const committedL1Names = new Set<string>();
  const existingL0 = existing.filter((node) => node.level === "L0");
  const existingL1 = existing.filter((node) => node.level === "L1");
  const existingFacet = existing.filter((node) => node.level === "facet");
  for (const node of existingL0) committedL0Paths.add(node.path);
  for (const node of existingL1) committedL1Names.add(node.name);
  // Drop newly-authored L0 that duplicate a committed one (keep the committed).
  l0Nodes = l0Nodes.filter((node) => !committedL0Paths.has(node.path));
  l0Nodes = [...existingL0, ...l0Nodes];
  l1Nodes = [...existingL1, ...existingFacet];
  for (const node of existingL1) l1Names.add(node.name);
  // Seed the L1 "done" set with committed entities so their module rounds skip.
  const committedL1ByModule = new Map<string, Set<string>>();
  for (const node of existingL1) {
    const module = typeof node.metadata?.module === "string" ? node.metadata.module : "";
    const set = committedL1ByModule.get(module) ?? new Set<string>();
    set.add(node.name);
    committedL1ByModule.set(module, set);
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

  // Round 2 — L1 entities, authored *per L0 module* so each round's context is
  // small enough that a free model actually returns entities (a single whole-
  // repo L1 round blows up and returns empty on large projects). Files not
  // under any authored L0 are handled by a final ungrouped pass.
  input.onProgress?.("designing L1 entities");
  const filesForModule = (modulePath: string): string[] =>
    input.scan.files
      .filter((file) => file.path.startsWith(`${modulePath}/`))
      .map((file) => file.path);
  const moduleFilesContext = (modulePath: string): string => {
    // Bound the context so a very large module does not produce a giant prompt
    // (the free provider rate-limits on big bursts).
    const paths = filesForModule(modulePath).slice(0, 40);
    if (paths.length === 0) return "";
    const present = new Set(paths);
    const symCount = new Map<string, number>();
    for (const symbol of input.lspFacts?.symbols ?? []) {
      symCount.set(symbol.path, (symCount.get(symbol.path) ?? 0) + 1);
    }
    return input.scan.files
      .filter((file) => present.has(file.path))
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
        const lsp = symCount.get(file.path) ?? 0;
        if (lsp > 0) parts.push(`lspSymbols: ${lsp}`);
        return parts.join(" | ");
      })
      .join("\n");
  };
  const l1PromptFor = (module: ArchNodeDraft): string =>
    systemPrompt(
      `You design the L1 entity layer for ONE L0 module ("${module.path}", name "${module.name}", responsibility: ${module.responsibility}). The entities are the semantic units (classes, services, components, repositories, routes, stores, types, tables) built from the files listed. Each entity is one logical unit, NOT one file. For each, choose its kind (component/hook/entity/service/repository/route/store/type/module/function/table/schema/config), write one concrete sentence on what it does, list its real file(s), and set "module" to "${module.path}". Output strict JSON: {"entities":[{"name":"…","kind":"service","responsibility":"…","module":"${module.path}","files":["…"]}]}. Use only file paths present in the input.`,
    );
  const l1UserFor = (module: ArchNodeDraft): string =>
    JSON.stringify(
      {
        module: module.path,
        moduleName: module.name,
        files: moduleFilesContext(module.path),
      },
      null,
      2,
    );
  const ingestL1 = (raw: Record<string, unknown> | null, module: ArchNodeDraft | null): void => {
    const parsed = parseDesignNodes(
      asArray(raw?.entities),
      "L1",
      fileSet,
      dirSet,
      structuralByPath,
    );
    for (const node of parsed) {
      // Bind any un-anchored entity to the module it was authored under so the
      // L0/L1 tree stays aligned even if the model omitted "module".
      if (!node.metadata.module && module) node.metadata.module = module.path;
      l1Nodes.push(node);
      l1Names.add(node.name);
    }
  };
  // Run L1 rounds serially per module so we can commit after each one. (A free
  // model is slow; serial keeps incremental checkpoints fine-grained. Rate
  // limits are absorbed by runRound's backoff.) Skip external/system modules
  // that own no source files, and cap the number of module rounds.
  const l1Modules = l0Nodes
    .filter((module) => filesForModule(module.path).length > 0)
    .slice(0, MAX_L1_ROUNDS);
  let l1RoundsCompleted = false;
  for (const module of l1Modules) {
    if (input.signal.aborted) break;
    // Resume: skip a module that already has committed L1 entities — its
    // entities are already in the design, so there is nothing new to author.
    if ((committedL1ByModule.get(module.path) ?? new Set<string>()).size > 0) continue;
    const raw = await runRound(`L1/${module.path}`, l1PromptFor(module), l1UserFor(module));
    ingestL1(raw, module);
    await commitProgress([...l0Nodes, ...l1Nodes], false);
  }
  l1RoundsCompleted = !input.signal.aborted && l1Modules.length > 0;
  // Ungrouped files: real files not under any authored L0.
  const covered = new Set(l0Nodes.map((module) => module.path));
  const ungroupedFiles = input.scan.files.filter(
    (file) =>
      ![...covered].some((prefix) => file.path === prefix || file.path.startsWith(`${prefix}/`)),
  );
  if (
    !input.signal.aborted &&
    ungroupedFiles.length > 0 &&
    l1Nodes.length < MAX_DESIGN_NODES - 12
  ) {
    const ungrouped = {
      path: ".",
      name: "ungrouped",
      responsibility: "Top-level files not assigned to a module.",
    } as ArchNodeDraft;
    const ungroupedPresent = new Set(ungroupedFiles.map((file) => file.path).slice(0, 40));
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
      l1PromptFor(ungrouped),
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
    await commitProgress([...l0Nodes, ...l1Nodes], false);
  }

  // Round 3 — facets, scoped per L1 entity, run concurrently (bounded).
  input.onProgress?.("designing facets");
  const facetNodes: ArchNodeDraft[] = [];
  const facetPromptFor = (entity: ArchNodeDraft): string =>
    systemPrompt(
      `You design facets: the key exported members (methods/fields/properties) of the L1 entity "${entity.name}" (kind ${entity.kind}, files: ${((entity.metadata.files as string[] | undefined) ?? []).join(", ")}). For each, write one concrete sentence on what the member does. The "parent" field MUST be "${entity.name}". Output strict JSON: {"facets":[{"parent":"${entity.name}","name":"…","kind":"method|field|property","file":"…","responsibility":"…"}]}. Only use members present in the input.`,
    );
  const facetJobs: Array<() => Promise<Record<string, unknown> | null>> = [];
  for (const entity of l1Nodes) {
    if (facetJobs.length >= MAX_FACET_ROUNDS) break;
    const files = (entity.metadata.files as string[] | undefined) ?? [];
    const present = new Set(files);
    const memberContext = buildMembersContext(input.scan, input.lspFacts)
      .split("\n")
      .filter((line) => {
        const arrow = line.indexOf(" -> ");
        const path = arrow > 0 ? line.slice(0, arrow) : "";
        return present.has(path);
      })
      .join("\n");
    if (!memberContext) continue;
    facetJobs.push(() =>
      runRound(
        `facets/${entity.name}`,
        facetPromptFor(entity),
        JSON.stringify(
          {
            entity: entity.name,
            files,
            members: memberContext,
          },
          null,
          2,
        ),
      ).then((raw) => {
        for (const node of parseDesignNodes(
          asArray(raw?.facets),
          "facet",
          fileSet,
          dirSet,
          structuralByPath,
          l1Names,
        )) {
          facetNodes.push(node);
        }
        return raw;
      }),
    );
  }
  await runParallel(facetJobs);
  facetNodes.length = Math.min(facetNodes.length, MAX_DESIGN_NODES);

  const designed = [...l0Nodes, ...l1Nodes, ...facetNodes];
  if (designed.length === 0) {
    await commitProgress([], true);
    return {
      scan: input.scan,
      designed: [],
      warnings: [...warnings, "Architecture design produced no usable nodes in any round."],
      applied: false,
      complete: false,
      summary: "Architecture design produced no usable design.",
    };
  }

  const systemNode = input.scan.nodes.find((node) => node.kind === "system");
  const systemId = systemNode?.id ?? stableIds.system("project");
  const repaired = repairParents(designed, systemId);
  const scan = buildArchitectureScan(input.scan, repaired);
  input.onProgress?.(`architecture designed: ${repaired.length} nodes`);
  // Final commit of the complete design.
  await commitProgress(repaired, l1RoundsCompleted);
  return {
    scan,
    designed: repaired,
    warnings,
    applied: true,
    complete: l1RoundsCompleted,
    summary: `Architecture designed: ${repaired.length} nodes (${l0Nodes.length} L0, ${l1Nodes.length} L1, ${facetNodes.length} facets).`,
  };
}
