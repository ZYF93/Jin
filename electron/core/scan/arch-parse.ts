import {
  isKindForLevel,
  type ArchEdgeDraft,
  type ArchNodeDraft,
  type L1Kind,
  type NodeKind,
} from "../../../shared/arch/types";
import type { LspFacts } from "../lsp/client";
import { isOutputTruncatedError } from "../agent/provider";
import type { ScanResult } from "./scanner";
import { stableIds } from "../ids/stable";

/**
 * Model-answer parsing / normalization for the architecture design agent,
 * extracted from arch-agent.ts (E批 12): L0/L1/facet node parsing, parent
 * repair and rebuilding the scan from designed nodes. Pure functions of
 * the raw model output plus structural facts; no provider calls here.
 */

const MAX_NODES_PER_ROUND = 1000;
const MAX_RESPONSIBILITY = 280;
const MAX_DOMAIN = 48;
const MAX_SYMBOLS_PER_FILE = 24;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function cleanText(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  return value.replace(/\s+/g, " ").trim().slice(0, max);
}

/** Normalize a project-relative path; reject absolute/escaping paths. */
export function relPath(value: unknown): string | null {
  if (typeof value !== "string") return null;
  // Tolerate common model drift: backticks/quotes around the path, Windows
  // separators, a leading "./", duplicate slashes and a trailing slash
  // ("src/" is how models most often write a directory).
  let clean = value
    .trim()
    .replace(/^[`'"]+|[`'"]+$/g, "")
    .trim();
  clean = clean.replace(/\\/g, "/").replace(/\/{2,}/g, "/");
  while (clean.startsWith("./")) clean = clean.slice(2);
  clean = clean.replace(/\/+$/, "");
  if (clean === ".") return ".";
  if (!clean || clean.startsWith("/") || /^[A-Za-z]:\//.test(clean)) return null;
  if (clean.split("/").some((part) => part === "" || part === "." || part === "..")) return null;
  return clean;
}

/**
 * Path correction fallback: models often answer with a file path where a
 * directory is required, a path with its extension, or a unique suffix.
 * Correct only when the target is unambiguous — never invent structure.
 */
export function correctDirPath(value: string, dirSet: Set<string>): string | null {
  if (dirSet.has(value)) return value;
  const noExt = value.replace(/\.[^/.]+$/, "");
  const candidates = [
    value.includes("/") ? value.slice(0, value.lastIndexOf("/")) : ".",
    noExt,
    noExt.includes("/") ? noExt.slice(0, noExt.lastIndexOf("/")) : ".",
  ];
  for (const candidate of candidates) if (dirSet.has(candidate)) return candidate;
  const suffix = [...dirSet].filter((dir) => dir === value || dir.endsWith(`/${value}`));
  return suffix.length === 1 ? suffix[0] : null;
}

export function correctFilePath(value: string, fileSet: Set<string>): string | null {
  if (fileSet.has(value)) return value;
  const suffix = [...fileSet].filter((file) => file.endsWith(`/${value}`));
  if (suffix.length === 1) return suffix[0];
  const base = value.split("/").pop() ?? value;
  const byBase = [...fileSet].filter((file) => (file.split("/").pop() ?? file) === base);
  return byBase.length === 1 ? byBase[0] : null;
}

/** Does an L0 directory prefix cover a file? "." is the project root. */
export function coversPrefix(prefix: string, filePath: string): boolean {
  if (prefix === ".") return !filePath.includes("/");
  return filePath === prefix || filePath.startsWith(`${prefix}/`);
}

/**
 * The one L0 module a file belongs to: the module whose directory prefix
 * matches longest ("." root counts as length 0 and only covers top-level
 * files). Ties keep the first module, so assignment is deterministic and
 * overlapping modules never double-author a file.
 */
export function ownerModuleForFile(
  modules: readonly ArchNodeDraft[],
  filePath: string,
): ArchNodeDraft | null {
  let best: ArchNodeDraft | null = null;
  let bestLength = -1;
  for (const module of modules) {
    for (const prefix of modulePaths(module)) {
      if (!coversPrefix(prefix, filePath)) continue;
      const length = prefix === "." ? 0 : prefix.length;
      if (length > bestLength) {
        best = module;
        bestLength = length;
      }
    }
  }
  return best;
}

export function validKindFor(level: unknown, rawKind: unknown, structuralKind?: L1Kind): NodeKind {
  // Enum membership is single-sourced in shared/arch/types; an L0 answer may
  // not claim system/external (structural facts, not authored modules).
  if (level === "L0") {
    return rawKind === "layer" || rawKind === "domain" || rawKind === "module" ? rawKind : "module";
  }
  if (isKindForLevel(level, rawKind)) return rawKind;
  if (level === "facet") return "method";
  return structuralKind ?? "module";
}

export function asArray(value: unknown): Array<Record<string, unknown>> {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

export function modulePaths(node: ArchNodeDraft): string[] {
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

export interface L0ParseDiagnostics {
  rawCount: number;
  droppedNoRealPath: number;
  droppedDuplicate: number;
  missingResponsibility: number;
  shape: string;
}

/**
 * Extract the module list from an L0 round answer, tolerating shape drift:
 * {"modules":[...]}, aliases (layers/domains/l0/items), a map keyed by module
 * name, nested {architecture:{modules:[...]}}, or a single module object.
 */
export function extractL0Records(raw: Record<string, unknown> | null): {
  records: Array<Record<string, unknown>>;
  shape: string;
} {
  if (!raw) return { records: [], shape: "no-response" };
  const keys = ["modules", "layers", "domains", "l0", "items", "architecture", "result", "data"];
  for (const key of keys) {
    const value = raw[key];
    if (Array.isArray(value)) return { records: value.filter(isRecord), shape: key };
    if (isRecord(value)) {
      const nested = extractL0Records(value);
      if (nested.records.length > 0)
        return { records: nested.records, shape: `${key}.${nested.shape}` };
      const entries = Object.entries(value).filter(([, v]) => isRecord(v));
      if (entries.length > 0) {
        return {
          records: entries.map(([name, v]) => ({ name, ...(v as Record<string, unknown>) })),
          shape: `${key}-map`,
        };
      }
    }
  }
  if (raw.paths !== undefined || raw.path !== undefined || raw.directories !== undefined) {
    return { records: [raw], shape: "single-module" };
  }
  return { records: [], shape: `keys:${Object.keys(raw).slice(0, 8).join(",") || "empty"}` };
}

export function firstText(raw: Record<string, unknown>, keys: string[], max: number): string {
  for (const key of keys) {
    const text = cleanText(raw[key], max);
    if (text) return text;
  }
  return "";
}

/**
 * Parse L0 module records with drop diagnostics, so an empty result can say
 * WHY (no real directory path vs duplicates) instead of one opaque warning.
 * Field aliases (directories/description/...) are accepted; a module with a
 * real path but no responsibility is kept with an explicit placeholder and
 * counted as degraded — it must not nuke the whole layer.
 */
export function parseL0Nodes(
  rawNodes: Array<Record<string, unknown>>,
  dirSet: Set<string>,
): { nodes: ArchNodeDraft[]; diagnostics: Omit<L0ParseDiagnostics, "shape"> } {
  const nodes: ArchNodeDraft[] = [];
  const seen = new Set<string>();
  let droppedNoRealPath = 0;
  let droppedDuplicate = 0;
  let missingResponsibility = 0;
  for (const raw of rawNodes) {
    const rawPathValue =
      raw.paths ??
      raw.directories ??
      raw.dirs ??
      raw.folders ??
      raw.path ??
      raw.directory ??
      raw.dir;
    const rawPaths = Array.isArray(rawPathValue)
      ? rawPathValue
      : typeof rawPathValue === "string"
        ? rawPathValue.split(",")
        : [rawPathValue];
    const paths = [
      ...new Set(
        rawPaths
          .map((value) => relPath(value))
          .map((value) => (value === null ? null : correctDirPath(value, dirSet)))
          .filter((value): value is string => value !== null),
      ),
    ];
    if (paths.length === 0) {
      droppedNoRealPath += 1;
      continue;
    }
    const name =
      firstText(raw, ["name", "title", "label"], 64) ||
      (paths[0] === "." ? "(root)" : (paths[0].split("/").filter(Boolean).pop() ?? paths[0]));
    const dedupKey = name.toLowerCase();
    if (seen.has(dedupKey)) {
      droppedDuplicate += 1;
      continue;
    }
    seen.add(dedupKey);
    let responsibility = firstText(
      raw,
      ["responsibility", "description", "summary", "purpose", "role"],
      MAX_RESPONSIBILITY,
    );
    const degraded = !responsibility;
    if (degraded) {
      missingResponsibility += 1;
      responsibility = `目录模块 ${paths.join(", ")}（模型未给出职责说明，待重试补全 / model gave no responsibility; pending retry).`;
    }
    nodes.push({
      id: stableIds.node("module", paths.length > 1 ? `group:${dedupKey}` : paths[0]),
      level: "L0",
      kind: validKindFor("L0", raw.kind),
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
        // Degraded placeholders are not committed semantics: the next retry
        // must re-author L0 instead of treating the placeholder as done.
        semantic: !degraded,
        paths,
        ...(degraded ? { responsibilityMissing: true } : {}),
        ...(typeof raw.domain === "string" && raw.domain.trim()
          ? { domain: cleanText(raw.domain, MAX_DOMAIN).toLowerCase() }
          : {}),
      },
    });
    if (nodes.length >= MAX_NODES_PER_ROUND) break;
  }
  return {
    nodes,
    diagnostics: {
      rawCount: rawNodes.length,
      droppedNoRealPath,
      droppedDuplicate,
      missingResponsibility,
    },
  };
}

/**
 * Parse one round's raw JSON list into validated ArchNodeDrafts. L0 is a
 * directory module/domain/layer; L1 is a *semantic* entity that maps to one
 * or more source files; facets are exported members of an L1 entity.
 */
/** Files an L1 entity claims (metadata.files, falling back to file/path). */
export function entityFiles(node: ArchNodeDraft): string[] {
  const meta = Array.isArray(node.metadata?.files)
    ? node.metadata.files.filter((value): value is string => typeof value === "string")
    : [];
  return [...new Set([...meta, ...(node.file ? [node.file] : [])])];
}

/** Canonical key for an entity file set (order-insensitive). */
export function fileSetKey(files: readonly string[]): string {
  return [...files].sort().join("|");
}

/**
 * Facet identity is (file, member): the same member of the same file
 * authored under two parents, or re-authored in a later batch, is one
 * facet. Without a file the parent+member pair is the only identity left.
 */
export function facetDedupKey(file: string, member: string, parent: string): string {
  return file
    ? `${file}|${member.toLowerCase()}`
    : `${parent.toLowerCase()}|${member.toLowerCase()}`;
}

/**
 * Output-truncation detection for a failed round: the provider's tagged
 * error (finishReason length/max_tokens/MAX_TOKENS/incomplete), or the same
 * signal spelled in a plain error message. Truncation means "batch too
 * big for max_tokens" — split smaller, never retry the identical size.
 */
export function isTruncationError(error: unknown): boolean {
  if (isOutputTruncatedError(error)) return true;
  const code = (error as { code?: unknown } | null)?.code;
  if (code === "output-truncated") return true;
  const message = error instanceof Error ? error.message : "";
  return /output truncated|finish_reason[:= ]*(length|max_tokens|max_output_tokens|incomplete)|finishReason[:= ]*(MAX_TOKENS|length)/i.test(
    message,
  );
}

export function parseDesignNodes(
  rawNodes: Array<Record<string, unknown>>,
  level: "L0" | "L1" | "facet",
  fileSet: Set<string>,
  dirSet: Set<string>,
  structuralByPath: Map<string, { kind: L1Kind }>,
  knownParents?: Set<string>,
): ArchNodeDraft[] {
  const nodes: ArchNodeDraft[] = [];
  if (level === "L0") {
    return parseL0Nodes(rawNodes, dirSet).nodes;
  }

  if (level === "L1") {
    const seen = new Set<string>();
    const seenFileSets = new Set<string>();
    const claimedFiles = new Set<string>();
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
            .map((value) => (value === null ? null : correctFilePath(value, fileSet)))
            .filter((value): value is string => value !== null),
        ),
      ];
      if (files.length === 0) continue;
      // Entity file-set de-dup: a file belongs to one L1 entity. Files an
      // earlier entity in this answer already claimed are stripped; an
      // entity left with nothing (identical file set, or fully claimed)
      // is a duplicate, not a second owner.
      const unclaimed = files.filter((file) => !claimedFiles.has(file));
      if (unclaimed.length === 0 || seenFileSets.has(fileSetKey(unclaimed))) continue;
      seenFileSets.add(fileSetKey(unclaimed));
      for (const file of unclaimed) claimedFiles.add(file);
      // The owning L0 module path (so L1s hang under the right L0). Validated
      // against the authored L0 set; fall back to the containing directory.
      const module = cleanText(raw.module, 128);
      seen.add(name);
      const kind = validKindFor("L1", raw.kind, structuralByPath.get(unclaimed[0])?.kind);
      nodes.push({
        id: stableIds.node("entity", name),
        level: "L1",
        kind,
        parentId: null,
        name,
        path: unclaimed[0],
        file: unclaimed[0],
        symbol: "",
        responsibility,
        intentId: null,
        status: "active",
        metadata: {
          origin: "scan",
          scanned: true,
          semantic: true,
          files: unclaimed,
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
    const parent = cleanText(raw.parent, 64);
    if (!parent) continue;
    // A facet must hang off a real L1 entity from the previous round; drop
    // facets that name an unknown parent so the tree stays coherent.
    if (knownParentsLower && !knownParentsLower.has(parent.toLowerCase())) continue;
    const parsedFile = relPath(raw.file) ?? "";
    const file = parsedFile ? (correctFilePath(parsedFile, fileSet) ?? "") : "";
    const symbol = typeof raw.symbol === "string" ? raw.symbol : "";
    const key = facetDedupKey(file, name, parent);
    if (seen.has(key)) continue;
    seen.add(key);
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
export function repairParents(nodes: ArchNodeDraft[], systemId: string): ArchNodeDraft[] {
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
      if (node.path && !l1ByFiles.has(node.path)) l1ByFiles.set(node.path, node);
    }
  }
  const dirL0 = (path: string): ArchNodeDraft | null => {
    if (!path.includes("/")) return l0ByPath.get(".") ?? null;
    let dir = path.slice(0, path.lastIndexOf("/"));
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
      const l0Modules = nodes.filter((candidate) => candidate.level === "L0");
      let best: ArchNodeDraft | null = null;
      const counts = new Map<string, number>();
      for (const file of files) {
        const match = ownerModuleForFile(l0Modules, file);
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
export function buildArchitectureScan(
  structural: ScanResult,
  designed: ArchNodeDraft[],
): ScanResult {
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
  const seenFacetKeys = new Set<string>();
  const nodes: ArchNodeDraft[] = [systemNode];
  for (const node of designed) {
    if (seen.has(node.id)) continue;
    if (node.level === "facet") {
      const parentName = typeof node.metadata?.parent === "string" ? node.metadata.parent : "";
      const key = facetDedupKey(node.file || node.path, node.name, parentName);
      if (seenFacetKeys.has(key)) continue;
      seenFacetKeys.add(key);
    }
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

  // Map each source file to the one L1 entity that owns it (first claim
  // wins; ingest already strips later claims). L0 only covers files when
  // no L1 owns them (a module acting as the owner of its contents).
  const l1ByPath = new Map<string, ArchNodeDraft>();
  const l0ByPath = new Map<string, ArchNodeDraft>();
  const fileOwners = new Map<string, ArchNodeDraft>();
  const authoredFacetKeys = new Set<string>();
  for (const node of designed) {
    if (node.level === "L0") {
      for (const path of modulePaths(node)) {
        if (!l0ByPath.has(path)) l0ByPath.set(path, node);
      }
    } else if (node.level === "L1") {
      if (node.path && !l1ByPath.has(node.path)) l1ByPath.set(node.path, node);
      for (const file of entityFiles(node)) {
        if (!fileOwners.has(file)) fileOwners.set(file, node);
      }
    } else if (node.level === "facet") {
      const parentName = typeof node.metadata?.parent === "string" ? node.metadata.parent : "";
      authoredFacetKeys.add(facetDedupKey(node.file || node.path, node.name, parentName));
    }
  }
  // Preserve structural AST/LSP facets for authored L1 entities when the LLM
  // facet pass skipped or omitted them, so the L1 inspector never drops to 0.
  for (const node of structural.nodes) {
    if (node.level !== "facet") continue;
    const facetFile = node.file || node.path;
    if (!facetFile) continue;
    const owner = fileOwners.get(facetFile);
    if (!owner) continue;
    const key = facetDedupKey(facetFile, node.name, owner.name);
    if (authoredFacetKeys.has(key)) continue;
    authoredFacetKeys.add(key);
    const id = stableIds.facet(owner.id, `${node.kind}:${node.name}`);
    if (seen.has(id)) continue;
    seen.add(id);
    nodes.push({ ...node, id, parentId: owner.id });
  }
  const nodeForFile = (path: string): ArchNodeDraft | null => {
    const owner = fileOwners.get(path);
    if (owner) return owner;
    if (l1ByPath.has(path)) return l1ByPath.get(path)!;
    if (!path.includes("/")) return l0ByPath.get(".") ?? null;
    let dir = path.slice(0, path.lastIndexOf("/"));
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

export function indexLspSymbols(lspFacts: LspFacts | undefined): Map<string, string[]> {
  const symbolsByPath = new Map<string, string[]>();
  for (const symbol of lspFacts?.symbols ?? []) {
    const list = symbolsByPath.get(symbol.path) ?? [];
    const entry = symbol.detail ? `${symbol.name} (${symbol.detail})` : symbol.name;
    if (!list.includes(entry) && list.length < MAX_SYMBOLS_PER_FILE) list.push(entry);
    symbolsByPath.set(symbol.path, list);
  }
  return symbolsByPath;
}

/**
 * Compact layout for L0 retries / very large projects: directory paths with
 * file counts only (depth <= 3), no per-file facts. A full layout prompt on a
 * big repo can crowd out the answer or truncate it; this keeps L0 answerable.
 */
export function buildCompactLayoutContext(
  scan: ScanResult,
  onlyPaths?: ReadonlySet<string>,
  lspFacts?: LspFacts,
): string {
  const symbolsByPath = indexLspSymbols(lspFacts);
  const byDir = new Map<string, { count: number; lsp: Set<string>; exports: Set<string> }>();
  for (const file of scan.files) {
    if (onlyPaths && !onlyPaths.has(file.path)) continue;
    const parts = file.path.split("/");
    const dir = parts.length === 1 ? "." : parts.slice(0, Math.min(3, parts.length - 1)).join("/");
    const entry = byDir.get(dir) ?? {
      count: 0,
      lsp: new Set<string>(),
      exports: new Set<string>(),
    };
    entry.count += 1;
    // LSP facts must survive compaction: they are what the model summarizes
    // L0 from. Sample per directory so a huge repo cannot crowd them out.
    for (const sym of (symbolsByPath.get(file.path) ?? []).slice(0, 4)) entry.lsp.add(sym);
    for (const exp of file.exports.slice(0, 3)) entry.exports.add(exp);
    byDir.set(dir, entry);
  }
  return [...byDir.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([dir, info]) => {
      const parts = [`${dir}/ (${info.count} files)`];
      if (info.lsp.size > 0) parts.push(`lsp: ${[...info.lsp].slice(0, 10).join(", ")}`);
      else if (info.exports.size > 0)
        parts.push(`exports: ${[...info.exports].slice(0, 8).join(", ")}`);
      return parts.join(" | ");
    })
    .join("\n");
}

/** Test files are noise for L0 module design; excluded from L0 facts. */
