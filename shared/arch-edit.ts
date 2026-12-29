/**
 * Editable architecture graph (41-item C group, item 29) — pure layer.
 *
 * Dragging a node onto another module or drawing a connection in the canvas
 * never mutates the WAL directly. The renderer collects an
 * {@link ArchEditSet}; the session validates it again here, turns it into
 * ArchOps and routes it through the ordinary proposal review. Only approval
 * appends to the WAL.
 *
 * Also home to graph search, Mermaid/Markdown/SVG export (SVG is the PNG
 * source the renderer rasterizes) and the version timeline projection.
 */
import { EDGE_KINDS, type ArchNode, type ArchSnapshot, type EdgeKind } from "./arch/types";

export interface ArchReparentEdit {
  nodeId: string;
  newParentId: string;
}
export interface ArchAddEdgeEdit {
  from: string;
  to: string;
  kind: EdgeKind;
}
export interface ArchEditSet {
  reparent: ArchReparentEdit[];
  addEdges: ArchAddEdgeEdit[];
  removeEdgeIds: string[];
}
export const EMPTY_ARCH_EDITS: ArchEditSet = { reparent: [], addEdges: [], removeEdgeIds: [] };

export function archEditCount(edits: ArchEditSet): number {
  return edits.reparent.length + edits.addEdges.length + edits.removeEdgeIds.length;
}

/** Parse an untrusted edit set (IPC payload) into a bounded, typed shape. */
export function parseArchEditSet(value: unknown): ArchEditSet {
  const record =
    typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
  const str = (v: unknown): string => (typeof v === "string" ? v.trim().slice(0, 300) : "");
  const reparent: ArchReparentEdit[] = [];
  for (const raw of Array.isArray(record.reparent) ? record.reparent.slice(0, 100) : []) {
    if (typeof raw !== "object" || raw === null) continue;
    const item = raw as Record<string, unknown>;
    const nodeId = str(item.nodeId);
    const newParentId = str(item.newParentId);
    if (nodeId && newParentId) reparent.push({ nodeId, newParentId });
  }
  const addEdges: ArchAddEdgeEdit[] = [];
  for (const raw of Array.isArray(record.addEdges) ? record.addEdges.slice(0, 100) : []) {
    if (typeof raw !== "object" || raw === null) continue;
    const item = raw as Record<string, unknown>;
    const from = str(item.from);
    const to = str(item.to);
    const kind = str(item.kind) as EdgeKind;
    if (from && to && (EDGE_KINDS as readonly string[]).includes(kind) && kind !== "contains") {
      addEdges.push({ from, to, kind });
    }
  }
  const removeEdgeIds = (Array.isArray(record.removeEdgeIds) ? record.removeEdgeIds : [])
    .map(str)
    .filter(Boolean)
    .slice(0, 100);
  return { reparent, addEdges, removeEdgeIds };
}

function ancestors(snapshot: ArchSnapshot, nodeId: string): Set<string> {
  const seen = new Set<string>();
  let current = snapshot.nodes[nodeId]?.parentId ?? null;
  while (current && !seen.has(current)) {
    seen.add(current);
    current = snapshot.nodes[current]?.parentId ?? null;
  }
  return seen;
}

/** Level rules for a legal parent: L0 under L0, L1 under L0, facet under L1. */
export function legalParent(child: ArchNode, parent: ArchNode): boolean {
  if (child.kind === "system") return false;
  if (child.level === "facet") return parent.level === "L1";
  return parent.level === "L0";
}

/**
 * Validate an edit set against a snapshot. Returns human-readable errors;
 * empty means the set can become proposal ops. The session runs this on the
 * authoritative snapshot — renderer-side validation is only UX.
 */
export function validateArchEdits(snapshot: ArchSnapshot, edits: ArchEditSet): string[] {
  const errors: string[] = [];
  if (archEditCount(edits) === 0) errors.push("No architecture edits to propose.");
  const moved = new Set<string>();
  // Apply reparents to a parent map first so chained moves are judged on the
  // resulting tree (a cycle created by two individually-legal moves counts).
  const parentOf = new Map<string, string | null>();
  for (const node of Object.values(snapshot.nodes)) parentOf.set(node.id, node.parentId);
  for (const edit of edits.reparent) {
    const node = snapshot.nodes[edit.nodeId];
    const parent = snapshot.nodes[edit.newParentId];
    if (!node) {
      errors.push(`Cannot move unknown node ${edit.nodeId}.`);
      continue;
    }
    if (!parent) {
      errors.push(`Cannot move ${node.name} under unknown node ${edit.newParentId}.`);
      continue;
    }
    if (edit.nodeId === edit.newParentId) {
      errors.push(`Cannot move ${node.name} under itself.`);
      continue;
    }
    if (moved.has(edit.nodeId)) {
      errors.push(`${node.name} is moved more than once in one edit set.`);
      continue;
    }
    moved.add(edit.nodeId);
    if (node.parentId === edit.newParentId) {
      errors.push(`${node.name} already belongs to ${parent.name}.`);
      continue;
    }
    if (!legalParent(node, parent)) {
      errors.push(
        `${node.name} (${node.level}) cannot belong to ${parent.name} (${parent.level}).`,
      );
      continue;
    }
    parentOf.set(edit.nodeId, edit.newParentId);
  }
  for (const edit of edits.reparent) {
    // Cycle check on the post-edit tree.
    const seen = new Set<string>([edit.nodeId]);
    let current = parentOf.get(edit.nodeId) ?? null;
    while (current) {
      if (seen.has(current)) {
        errors.push(
          `Moving ${snapshot.nodes[edit.nodeId]?.name ?? edit.nodeId} would create a containment cycle.`,
        );
        break;
      }
      seen.add(current);
      current = parentOf.get(current) ?? null;
    }
  }
  const existing = new Set(
    Object.values(snapshot.edges).map((edge) => `${edge.from}|${edge.kind}|${edge.to}`),
  );
  const removed = new Set(edits.removeEdgeIds);
  for (const edgeId of edits.removeEdgeIds) {
    const edge = snapshot.edges[edgeId];
    if (!edge) errors.push(`Cannot remove unknown edge ${edgeId}.`);
    else if (edge.kind === "contains") {
      errors.push("Containment edges change by moving the node, not by deleting the edge.");
    }
  }
  const added = new Set<string>();
  for (const edit of edits.addEdges) {
    const from = snapshot.nodes[edit.from];
    const to = snapshot.nodes[edit.to];
    if (!from || !to) {
      errors.push(`Edge ${edit.from} -> ${edit.to} references an unknown node.`);
      continue;
    }
    if (edit.from === edit.to) {
      errors.push(`Cannot draw a ${edit.kind} edge from ${from.name} to itself.`);
      continue;
    }
    const key = `${edit.from}|${edit.kind}|${edit.to}`;
    const existingEdge = Object.values(snapshot.edges).find(
      (edge) => `${edge.from}|${edge.kind}|${edge.to}` === key,
    );
    if ((existing.has(key) && !(existingEdge && removed.has(existingEdge.id))) || added.has(key)) {
      errors.push(`${from.name} already has a ${edit.kind} edge to ${to.name}.`);
      continue;
    }
    added.add(key);
  }
  return [...new Set(errors)];
}

/** One-line summaries for the review intent / pending-edit panel. */
export function describeArchEdits(snapshot: ArchSnapshot, edits: ArchEditSet): string[] {
  const name = (id: string): string => snapshot.nodes[id]?.name ?? id;
  return [
    ...edits.reparent.map(
      (edit) =>
        `Move ${name(edit.nodeId)} from ${snapshot.nodes[edit.nodeId]?.parentId ? name(snapshot.nodes[edit.nodeId]!.parentId!) : "(root)"} to ${name(edit.newParentId)}`,
    ),
    ...edits.addEdges.map((edit) => `Add ${edit.kind}: ${name(edit.from)} -> ${name(edit.to)}`),
    ...edits.removeEdgeIds.map((id) => {
      const edge = snapshot.edges[id];
      return edge
        ? `Remove ${edge.kind}: ${name(edge.from)} -> ${name(edge.to)}`
        : `Remove edge ${id}`;
    }),
  ];
}

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

export interface ArchSearchHit {
  node: ArchNode;
  score: number;
  matched: string;
}

/** Ranked substring search over name/path/file/symbol/responsibility. */
export function searchArchNodes(
  snapshot: ArchSnapshot,
  query: string,
  limit = 20,
): ArchSearchHit[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  const hits: ArchSearchHit[] = [];
  for (const node of Object.values(snapshot.nodes)) {
    const fields: Array<[string, number]> = [
      [node.name, 100],
      [node.symbol, 80],
      [node.file, 60],
      [node.path, 50],
      [node.kind, 30],
      [node.responsibility, 20],
    ];
    let best = 0;
    let matched = "";
    for (const [value, weight] of fields) {
      if (!value) continue;
      const lower = value.toLowerCase();
      const index = lower.indexOf(needle);
      if (index < 0) continue;
      const score = weight + (index === 0 ? 25 : 0) - Math.min(20, index);
      if (score > best) {
        best = score;
        matched = value;
      }
    }
    if (best > 0) hits.push({ node, score: best, matched });
  }
  return hits
    .sort((a, b) => b.score - a.score || a.node.name.localeCompare(b.node.name))
    .slice(0, Math.max(1, Math.min(100, limit)));
}

// ---------------------------------------------------------------------------
// Export: Mermaid / Markdown / SVG (PNG source)
// ---------------------------------------------------------------------------

function visibleNodes(snapshot: ArchSnapshot, includeFacets: boolean): ArchNode[] {
  return Object.values(snapshot.nodes)
    .filter((node) => includeFacets || node.level !== "facet")
    .sort(
      (a, b) =>
        a.level.localeCompare(b.level) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
    );
}

function mermaidId(id: string, index: Map<string, string>): string {
  let safe = index.get(id);
  if (!safe) {
    safe = `n${index.size}`;
    index.set(id, safe);
  }
  return safe;
}

function escapeLabel(text: string): string {
  return text
    .replace(/["[\]{}()<>|]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
}

export function exportMermaid(
  snapshot: ArchSnapshot,
  options: { includeFacets?: boolean; title?: string } = {},
): string {
  const nodes = visibleNodes(snapshot, options.includeFacets === true);
  const ids = new Map<string, string>();
  const lines = ["flowchart TD"];
  if (options.title) lines.push(`  %% ${escapeLabel(options.title)}`);
  // L0 modules become subgraphs containing their direct children.
  const childrenOf = new Map<string, ArchNode[]>();
  for (const node of nodes) {
    if (!node.parentId) continue;
    const list = childrenOf.get(node.parentId) ?? [];
    list.push(node);
    childrenOf.set(node.parentId, list);
  }
  const declared = new Set<string>();
  const declare = (node: ArchNode, indent: string): void => {
    if (declared.has(node.id)) return;
    declared.add(node.id);
    const shape =
      node.level === "L0"
        ? `["${escapeLabel(node.name)}"]`
        : node.level === "facet"
          ? `("${escapeLabel(node.name)}")`
          : `["${escapeLabel(node.name)}<br/>${escapeLabel(node.kind)}"]`;
    lines.push(`${indent}${mermaidId(node.id, ids)}${shape}`);
  };
  for (const node of nodes.filter((item) => item.level === "L0" && item.kind !== "system")) {
    const children = (childrenOf.get(node.id) ?? []).filter((child) => child.level !== "L0");
    if (children.length === 0) {
      declare(node, "  ");
      continue;
    }
    lines.push(`  subgraph ${mermaidId(node.id, ids)}["${escapeLabel(node.name)}"]`);
    declared.add(node.id);
    for (const child of children) declare(child, "    ");
    lines.push("  end");
  }
  for (const node of nodes) {
    if (node.kind === "system") continue;
    declare(node, "  ");
  }
  for (const edge of Object.values(snapshot.edges)) {
    if (edge.kind === "contains") continue;
    if (!declared.has(edge.from) || !declared.has(edge.to)) continue;
    lines.push(`  ${mermaidId(edge.from, ids)} -->|${edge.kind}| ${mermaidId(edge.to, ids)}`);
  }
  return `${lines.join("\n")}\n`;
}

export function exportMarkdown(
  snapshot: ArchSnapshot,
  options: { includeFacets?: boolean; title?: string } = {},
): string {
  const nodes = visibleNodes(snapshot, options.includeFacets === true);
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const childrenOf = new Map<string, ArchNode[]>();
  for (const node of nodes) {
    if (!node.parentId || !byId.has(node.parentId)) continue;
    const list = childrenOf.get(node.parentId) ?? [];
    list.push(node);
    childrenOf.set(node.parentId, list);
  }
  const lines: string[] = [`# ${options.title ?? "Architecture"}`, ""];
  const walk = (node: ArchNode, depth: number): void => {
    const indent = "  ".repeat(depth);
    const where = node.file || node.path;
    lines.push(
      `${indent}- **${node.name}** (${node.level}/${node.kind})${where ? ` \`${where}\`` : ""}` +
        (node.responsibility ? ` — ${node.responsibility}` : ""),
    );
    for (const child of childrenOf.get(node.id) ?? []) walk(child, depth + 1);
  };
  for (const root of nodes.filter((node) => !node.parentId || !byId.has(node.parentId))) {
    walk(root, 0);
  }
  const relations = Object.values(snapshot.edges).filter(
    (edge) => edge.kind !== "contains" && byId.has(edge.from) && byId.has(edge.to),
  );
  if (relations.length > 0) {
    lines.push("", "## Relations", "");
    for (const edge of relations.sort((a, b) => a.kind.localeCompare(b.kind))) {
      lines.push(`- ${byId.get(edge.from)!.name} —${edge.kind}→ ${byId.get(edge.to)!.name}`);
    }
  }
  lines.push(
    "",
    "## Mermaid",
    "",
    "```mermaid",
    exportMermaid(snapshot, options).trimEnd(),
    "```",
    "",
  );
  return lines.join("\n");
}

function escapeXml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Deterministic layered SVG of the L0/L1 graph. The renderer rasterizes this
 * to PNG through an <img> + canvas, so PNG export needs no extra dependency
 * and always matches the exported Mermaid/Markdown node set.
 */
export function exportSvg(snapshot: ArchSnapshot, options: { title?: string } = {}): string {
  const nodes = visibleNodes(snapshot, false).filter((node) => node.kind !== "system");
  const l0 = nodes.filter((node) => node.level === "L0");
  const l1 = nodes.filter((node) => node.level === "L1");
  const boxW = 210;
  const boxH = 44;
  const gapX = 24;
  const gapY = 18;
  const columns = Math.max(1, Math.min(6, Math.ceil(Math.sqrt(Math.max(1, l1.length)))));
  const l1Rows = Math.ceil(l1.length / columns);
  const width = Math.max(640, columns * (boxW + gapX) + gapX);
  const l0Y = 70;
  const l1Y = l0Y + (l0.length > 0 ? boxH + 56 : 0);
  const height = l1Y + Math.max(1, l1Rows) * (boxH + gapY) + 30;
  const pos = new Map<string, { x: number; y: number }>();
  const l0Columns = Math.max(1, Math.min(columns, l0.length || 1));
  l0.forEach((node, index) => {
    pos.set(node.id, {
      x: gapX + (index % l0Columns) * (boxW + gapX),
      y: l0Y + Math.floor(index / l0Columns) * (boxH + gapY),
    });
  });
  const l0Height = l0.length > 0 ? Math.ceil(l0.length / l0Columns) * (boxH + gapY) : 0;
  const l1Top = l0Y + l0Height + 40;
  l1.forEach((node, index) => {
    pos.set(node.id, {
      x: gapX + (index % columns) * (boxW + gapX),
      y: l1Top + Math.floor(index / columns) * (boxH + gapY),
    });
  });
  const totalHeight = l1Top + Math.max(1, l1Rows) * (boxH + gapY) + 30;
  const parts: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${Math.max(height, totalHeight)}" viewBox="0 0 ${width} ${Math.max(height, totalHeight)}">`,
    `<rect width="100%" height="100%" fill="#0a0d14"/>`,
    `<text x="${gapX}" y="38" fill="#e8ecf4" font-family="sans-serif" font-size="20" font-weight="bold">${escapeXml(options.title ?? "Architecture")}</text>`,
    `<defs><marker id="arrow" markerWidth="8" markerHeight="8" refX="7" refY="3" orient="auto"><path d="M0,0 L7,3 L0,6 z" fill="#7c8db0"/></marker></defs>`,
  ];
  for (const edge of Object.values(snapshot.edges)) {
    if (edge.kind === "contains") continue;
    const from = pos.get(edge.from);
    const to = pos.get(edge.to);
    if (!from || !to) continue;
    parts.push(
      `<line x1="${from.x + boxW / 2}" y1="${from.y + boxH}" x2="${to.x + boxW / 2}" y2="${to.y}" stroke="#7c8db0" stroke-width="1.2" marker-end="url(#arrow)" opacity="0.7"/>`,
    );
  }
  for (const node of nodes) {
    const at = pos.get(node.id);
    if (!at) continue;
    const fill = node.level === "L0" ? "#1b2740" : "#141b2a";
    const stroke = node.level === "L0" ? "#4f7dd9" : "#33415e";
    parts.push(
      `<g><rect x="${at.x}" y="${at.y}" width="${boxW}" height="${boxH}" rx="8" fill="${fill}" stroke="${stroke}"/>` +
        `<text x="${at.x + 10}" y="${at.y + 19}" fill="#e8ecf4" font-family="sans-serif" font-size="12" font-weight="bold">${escapeXml(node.name.slice(0, 30))}</text>` +
        `<text x="${at.x + 10}" y="${at.y + 35}" fill="#93a3bf" font-family="sans-serif" font-size="10">${escapeXml(`${node.level} · ${node.kind}`)}</text></g>`,
    );
  }
  parts.push("</svg>");
  return parts.join("\n");
}

// ---------------------------------------------------------------------------
// Version timeline
// ---------------------------------------------------------------------------

export interface ArchTimelineEntry {
  versionId: string;
  ordinal: number | null;
  title: string;
  status: string;
  createdAt: string;
  updatedAt: string;
  opCount: number;
}

/** Chronological version list for the timeline strip (oldest first). */
export function archTimeline(snapshot: ArchSnapshot): ArchTimelineEntry[] {
  return Object.values(snapshot.versions)
    .map((version) => ({
      versionId: version.id,
      ordinal: version.ordinal,
      title: snapshot.intents[version.intentId]?.title ?? "(untitled)",
      status: version.status,
      createdAt: version.createdAt,
      updatedAt: version.updatedAt,
      opCount: version.ops.length,
    }))
    .sort(
      (a, b) =>
        (a.ordinal ?? Number.MAX_SAFE_INTEGER) - (b.ordinal ?? Number.MAX_SAFE_INTEGER) ||
        a.createdAt.localeCompare(b.createdAt),
    );
}

export { ancestors as archAncestors };
