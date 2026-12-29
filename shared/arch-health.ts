/**
 * Architecture health trend (41-item C group, item 38) — pure layer.
 *
 * One explainable score built from three deterministic signals over the
 * approved graph plus file churn:
 * - coupling: fan-in/fan-out concentration and cross-module edge share;
 * - cycles: strongly connected components over dependency edges
 *   (containment excluded — a tree cannot cycle by construction);
 * - churn hotspots: files that change often AND sit on highly-coupled
 *   nodes (churn alone is not unhealthy; churn × coupling is).
 *
 * Every deduction carries its reason and evidence so the UI can explain
 * the score instead of presenting a magic number. Trend points are the
 * same computation replayed per historical snapshot.
 */
import type { ArchSnapshot } from "./arch/types";

export interface ChurnEntry {
  path: string;
  commits: number;
  additions: number;
  deletions: number;
}

export interface HealthDeduction {
  id: string;
  points: number;
  reason: string;
  evidence: string[];
}

export interface CouplingRow {
  nodeId: string;
  name: string;
  level: string;
  fanOut: number;
  fanIn: number;
  crossModule: number;
}

export interface CycleRow {
  nodeIds: string[];
  names: string[];
  size: number;
}

export interface HotspotRow {
  path: string;
  nodeId: string | null;
  name: string;
  commits: number;
  churnLines: number;
  coupling: number;
  score: number;
  reason: string;
}

export interface ArchHealth {
  /** 0..100, 100 = no deductions. */
  score: number;
  grade: "healthy" | "watch" | "strained" | "critical";
  deductions: HealthDeduction[];
  coupling: {
    edges: number;
    crossModuleEdges: number;
    crossModuleRatio: number;
    top: CouplingRow[];
  };
  cycles: CycleRow[];
  hotspots: HotspotRow[];
  nodeCount: number;
  edgeCount: number;
  explanation: string;
}

export interface ArchHealthTrendPoint {
  versionId: string;
  ordinal: number | null;
  title: string;
  at: string;
  score: number;
  cycles: number;
  crossModuleRatio: number;
}

const DEPENDENCY_KINDS = new Set([
  "depends_on",
  "uses",
  "implements",
  "extends",
  "references",
  "renders",
  "reads",
  "writes",
]);

function moduleOf(snapshot: ArchSnapshot, nodeId: string): string {
  let current = snapshot.nodes[nodeId];
  const seen = new Set<string>();
  while (current && current.level !== "L0" && current.parentId && !seen.has(current.id)) {
    seen.add(current.id);
    current = snapshot.nodes[current.parentId];
  }
  return current?.id ?? nodeId;
}

/** Tarjan SCC over dependency edges; components of size > 1 (or self-loop) are cycles. */
export function dependencyCycles(snapshot: ArchSnapshot): CycleRow[] {
  const adjacency = new Map<string, string[]>();
  const selfLoops = new Set<string>();
  for (const edge of Object.values(snapshot.edges)) {
    if (!DEPENDENCY_KINDS.has(edge.kind)) continue;
    if (!snapshot.nodes[edge.from] || !snapshot.nodes[edge.to]) continue;
    if (edge.from === edge.to) selfLoops.add(edge.from);
    const list = adjacency.get(edge.from) ?? [];
    list.push(edge.to);
    adjacency.set(edge.from, list);
    if (!adjacency.has(edge.to)) adjacency.set(edge.to, []);
  }
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const cycles: CycleRow[] = [];
  let counter = 0;
  const visit = (v: string): void => {
    index.set(v, counter);
    low.set(v, counter);
    counter += 1;
    stack.push(v);
    onStack.add(v);
    for (const w of adjacency.get(v) ?? []) {
      if (!index.has(w)) {
        visit(w);
        low.set(v, Math.min(low.get(v)!, low.get(w)!));
      } else if (onStack.has(w)) {
        low.set(v, Math.min(low.get(v)!, index.get(w)!));
      }
    }
    if (low.get(v) === index.get(v)) {
      const component: string[] = [];
      for (;;) {
        const w = stack.pop()!;
        onStack.delete(w);
        component.push(w);
        if (w === v) break;
      }
      if (component.length > 1 || selfLoops.has(component[0]!)) {
        cycles.push({
          nodeIds: component.sort(),
          names: component.map((id) => snapshot.nodes[id]?.name ?? id).sort(),
          size: component.length,
        });
      }
    }
  };
  for (const v of adjacency.keys()) if (!index.has(v)) visit(v);
  return cycles.sort((a, b) => b.size - a.size || a.names.join().localeCompare(b.names.join()));
}

export function computeArchHealth(
  snapshot: ArchSnapshot,
  churn: readonly ChurnEntry[] = [],
): ArchHealth {
  const nodes = Object.values(snapshot.nodes).filter((node) => node.level !== "facet");
  const fanOut = new Map<string, number>();
  const fanIn = new Map<string, number>();
  const cross = new Map<string, number>();
  let dependencyEdges = 0;
  let crossModuleEdges = 0;
  for (const edge of Object.values(snapshot.edges)) {
    if (!DEPENDENCY_KINDS.has(edge.kind)) continue;
    if (!snapshot.nodes[edge.from] || !snapshot.nodes[edge.to]) continue;
    dependencyEdges += 1;
    fanOut.set(edge.from, (fanOut.get(edge.from) ?? 0) + 1);
    fanIn.set(edge.to, (fanIn.get(edge.to) ?? 0) + 1);
    if (moduleOf(snapshot, edge.from) !== moduleOf(snapshot, edge.to)) {
      crossModuleEdges += 1;
      cross.set(edge.from, (cross.get(edge.from) ?? 0) + 1);
      cross.set(edge.to, (cross.get(edge.to) ?? 0) + 1);
    }
  }
  const couplingRows: CouplingRow[] = nodes
    .map((node) => ({
      nodeId: node.id,
      name: node.name,
      level: node.level,
      fanOut: fanOut.get(node.id) ?? 0,
      fanIn: fanIn.get(node.id) ?? 0,
      crossModule: cross.get(node.id) ?? 0,
    }))
    .filter((row) => row.fanOut + row.fanIn > 0)
    .sort((a, b) => b.fanOut + b.fanIn - (a.fanOut + a.fanIn) || a.name.localeCompare(b.name));
  const crossModuleRatio = dependencyEdges > 0 ? crossModuleEdges / dependencyEdges : 0;
  const cycles = dependencyCycles(snapshot);

  // Churn hotspots: map churned files to their L1 node (file or metadata).
  const nodeByFile = new Map<string, string>();
  for (const node of Object.values(snapshot.nodes)) {
    if (node.file) nodeByFile.set(node.file, node.id);
    const files = node.metadata?.files;
    if (Array.isArray(files)) {
      for (const file of files) if (typeof file === "string") nodeByFile.set(file, node.id);
    }
  }
  const maxCommits = Math.max(1, ...churn.map((entry) => entry.commits));
  const hotspots: HotspotRow[] = churn
    .map((entry) => {
      const nodeId = nodeByFile.get(entry.path) ?? null;
      const coupling = nodeId ? (fanOut.get(nodeId) ?? 0) + (fanIn.get(nodeId) ?? 0) : 0;
      const churnLines = entry.additions + entry.deletions;
      const score = Math.round((entry.commits / maxCommits) * 60 + Math.min(40, coupling * 4));
      return {
        path: entry.path,
        nodeId,
        name: nodeId ? (snapshot.nodes[nodeId]?.name ?? entry.path) : entry.path,
        commits: entry.commits,
        churnLines,
        coupling,
        score,
        reason:
          coupling >= 5
            ? `${entry.commits} commits touching a node with coupling ${coupling} — changes here ripple widely.`
            : `${entry.commits} commits, coupling ${coupling} — frequent change, contained blast radius.`,
      };
    })
    .filter((row) => row.commits >= 3)
    .sort((a, b) => b.score - a.score || b.commits - a.commits)
    .slice(0, 12);

  const deductions: HealthDeduction[] = [];
  if (cycles.length > 0) {
    const points = Math.min(
      35,
      cycles.reduce((sum, cycle) => sum + 6 + cycle.size * 2, 0),
    );
    deductions.push({
      id: "cycles",
      points,
      reason: `${cycles.length} dependency cycle(s) — cyclic modules cannot be changed or tested independently.`,
      evidence: cycles.slice(0, 5).map((cycle) => cycle.names.join(" <-> ")),
    });
  }
  if (crossModuleRatio > 0.45 && dependencyEdges >= 8) {
    deductions.push({
      id: "cross-module",
      points: Math.min(20, Math.round((crossModuleRatio - 0.45) * 60)),
      reason: `${Math.round(crossModuleRatio * 100)}% of dependency edges cross module boundaries — module boundaries are not containing change.`,
      evidence: couplingRows
        .filter((row) => row.crossModule > 0)
        .slice(0, 5)
        .map((row) => `${row.name}: ${row.crossModule} cross-module edges`),
    });
  }
  const godNodes = couplingRows.filter((row) => row.fanOut + row.fanIn >= 12);
  if (godNodes.length > 0) {
    deductions.push({
      id: "god-nodes",
      points: Math.min(20, godNodes.length * 5),
      reason: `${godNodes.length} node(s) with total coupling >= 12 — every change must re-verify their neighbourhood.`,
      evidence: godNodes
        .slice(0, 5)
        .map((row) => `${row.name}: fan-out ${row.fanOut}, fan-in ${row.fanIn}`),
    });
  }
  const riskyHotspots = hotspots.filter((row) => row.coupling >= 5 && row.commits >= 5);
  if (riskyHotspots.length > 0) {
    deductions.push({
      id: "hotspots",
      points: Math.min(15, riskyHotspots.length * 4),
      reason: `${riskyHotspots.length} churn hotspot(s) on highly-coupled nodes — the most-changed code is also the most entangled.`,
      evidence: riskyHotspots.slice(0, 5).map((row) => `${row.path}: ${row.reason}`),
    });
  }
  const orphans = nodes.filter(
    (node) =>
      node.level === "L1" &&
      (fanOut.get(node.id) ?? 0) + (fanIn.get(node.id) ?? 0) === 0 &&
      node.status === "active",
  );
  if (nodes.length >= 10 && orphans.length / Math.max(1, nodes.length) > 0.4) {
    deductions.push({
      id: "orphans",
      points: 8,
      reason: `${orphans.length} active L1 nodes have no dependency edges — either dead code or the graph is missing relations.`,
      evidence: orphans.slice(0, 5).map((node) => node.name),
    });
  }
  const score = Math.max(0, 100 - deductions.reduce((sum, item) => sum + item.points, 0));
  const grade: ArchHealth["grade"] =
    score >= 85 ? "healthy" : score >= 70 ? "watch" : score >= 50 ? "strained" : "critical";
  return {
    score,
    grade,
    deductions,
    coupling: {
      edges: dependencyEdges,
      crossModuleEdges,
      crossModuleRatio,
      top: couplingRows.slice(0, 12),
    },
    cycles,
    hotspots,
    nodeCount: nodes.length,
    edgeCount: dependencyEdges,
    explanation:
      deductions.length === 0
        ? "No cycles, coupling concentration, cross-module leakage or risky churn hotspots detected."
        : deductions.map((item) => `-${item.points} ${item.reason}`).join(" "),
  };
}

/** Trend from replayed historical snapshots (oldest first). */
export function archHealthTrend(
  points: ReadonlyArray<{
    versionId: string;
    ordinal: number | null;
    title: string;
    at: string;
    snapshot: ArchSnapshot;
  }>,
  churn: readonly ChurnEntry[] = [],
): ArchHealthTrendPoint[] {
  return points.map((point) => {
    const health = computeArchHealth(point.snapshot, churn);
    return {
      versionId: point.versionId,
      ordinal: point.ordinal,
      title: point.title,
      at: point.at,
      score: health.score,
      cycles: health.cycles.length,
      crossModuleRatio: health.coupling.crossModuleRatio,
    };
  });
}
