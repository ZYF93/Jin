import { describe, expect, it } from "vite-plus/test";
import type { ArchNode, ArchSnapshot } from "./arch/types";
import {
  archTimeline,
  exportMarkdown,
  exportMermaid,
  exportSvg,
  parseArchEditSet,
  searchArchNodes,
  validateArchEdits,
} from "./arch-edit";
import { archHealthTrend, computeArchHealth, dependencyCycles } from "./arch-health";

function node(partial: Partial<ArchNode> & { id: string }): ArchNode {
  return {
    level: "L1",
    kind: "module",
    parentId: null,
    name: partial.id,
    path: "",
    file: "",
    symbol: "",
    responsibility: "",
    intentId: null,
    status: "active",
    metadata: {},
    introducedIn: "v1",
    updatedIn: "v1",
    lastTouchedIn: null,
    ...partial,
  } as ArchNode;
}

function snapshot(): ArchSnapshot {
  const nodes = [
    node({ id: "sys", level: "L0", kind: "system", name: "System" }),
    node({ id: "core", level: "L0", kind: "domain", name: "Core", parentId: "sys" }),
    node({ id: "ui", level: "L0", kind: "domain", name: "UI", parentId: "sys" }),
    node({
      id: "session",
      name: "Session",
      parentId: "core",
      file: "electron/core/session.ts",
      responsibility: "Owns project state",
    }),
    node({ id: "canvas", name: "Canvas", parentId: "ui", file: "src/Canvas.tsx" }),
    node({ id: "run", name: "run", level: "facet", kind: "method", parentId: "session" }),
  ];
  return {
    schemaVersion: 1,
    nodes: Object.fromEntries(nodes.map((item) => [item.id, item])),
    edges: {
      e1: {
        id: "e1",
        from: "canvas",
        to: "session",
        kind: "depends_on",
        metadata: {},
        introducedIn: "v1",
      },
      e2: {
        id: "e2",
        from: "core",
        to: "session",
        kind: "contains",
        metadata: {},
        introducedIn: "v1",
      },
    },
    intents: {},
    touches: {},
    versions: {
      v1: {
        id: "v1",
        intentId: "i1",
        status: "approved",
        ordinal: 1,
        ops: [],
        touches: [],
        decisions: [],
        implementations: [],
        baseHash: null,
        targetHash: null,
        diffHash: null,
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
      },
    },
    decisions: {},
    implementations: {},
    lastRecordId: null,
    recordCount: 0,
  };
}

describe("arch edit validation (item 29)", () => {
  it("accepts a legal reparent + add edge", () => {
    expect(
      validateArchEdits(snapshot(), {
        reparent: [{ nodeId: "canvas", newParentId: "core" }],
        addEdges: [{ from: "session", to: "canvas", kind: "uses" }],
        removeEdgeIds: ["e1"],
      }),
    ).toEqual([]);
  });

  it("rejects illegal levels, contains add, self edges and cycles", () => {
    const problems = validateArchEdits(snapshot(), {
      reparent: [
        { nodeId: "session", newParentId: "canvas" },
        { nodeId: "core", newParentId: "ui" },
        { nodeId: "ui", newParentId: "core" },
      ],
      addEdges: [
        { from: "session", to: "session", kind: "uses" },
        { from: "session", to: "canvas", kind: "contains" },
      ],
      removeEdgeIds: ["missing", "e2"],
    });
    expect(problems.length).toBeGreaterThanOrEqual(4);
    expect(problems.join("\n")).toMatch(/contains|cycle|itself|Unknown/);
  });

  it("parses untrusted IPC payloads with bounds", () => {
    expect(parseArchEditSet(null)).toEqual({ reparent: [], addEdges: [], removeEdgeIds: [] });
    expect(
      parseArchEditSet({
        reparent: [{ nodeId: "a", newParentId: "b" }, { nodeId: 1 }],
        addEdges: [{ from: "a", to: "b", kind: "contains" }],
        removeEdgeIds: ["e1", 42],
      }),
    ).toEqual({
      reparent: [{ nodeId: "a", newParentId: "b" }],
      addEdges: [],
      removeEdgeIds: ["e1"],
    });
  });

  it("searches ranked and exports mermaid/markdown/svg + timeline", () => {
    const snap = snapshot();
    expect(searchArchNodes(snap, "session")[0]?.node.id).toBe("session");
    expect(searchArchNodes(snap, "project state")[0]?.node.id).toBe("session");
    expect(exportMermaid(snap)).toContain("Session");
    expect(exportMarkdown(snap)).toContain("Canvas");
    expect(exportSvg(snap)).toContain("<svg");
    expect(archTimeline(snap)[0]?.ordinal).toBe(1);
  });
});

describe("arch health (item 38)", () => {
  it("detects cycles and explains deductions", () => {
    const snap = snapshot();
    snap.edges.e3 = {
      id: "e3",
      from: "session",
      to: "canvas",
      kind: "depends_on",
      metadata: {},
      introducedIn: "v1",
    };
    expect(dependencyCycles(snap)).toHaveLength(1);
    const health = computeArchHealth(snap, [
      { path: "electron/core/session.ts", commits: 40, additions: 900, deletions: 300 },
    ]);
    expect(health.score).toBeLessThan(100);
    expect(health.deductions.length).toBeGreaterThan(0);
    expect(health.explanation).toContain("-");
    expect(health.hotspots[0]?.path).toBe("electron/core/session.ts");
  });

  it("builds a trend from historical snapshots", () => {
    const trend = archHealthTrend([
      { versionId: "v1", ordinal: 1, title: "one", at: "2026-01-01", snapshot: snapshot() },
      { versionId: "v2", ordinal: 2, title: "two", at: "2026-01-02", snapshot: snapshot() },
    ]);
    expect(trend.map((point) => point.ordinal)).toEqual([1, 2]);
    expect(trend[0]?.score).toBeGreaterThan(0);
  });
});
