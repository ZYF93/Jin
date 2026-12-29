import { describe, expect, it } from "vite-plus/test";
import type { ArchNode } from "../../../shared/arch/types";
import { assessArchitectureDrift, assessArchitectureStaleness, diffScanManifests } from "./drift";
import type { ScanManifest, ScanManifestEntry } from "./scanner";

function entry(partial: Partial<ScanManifestEntry> = {}): ScanManifestEntry {
  return {
    parserVersion: 4,
    mtimeMs: 1,
    size: 10,
    language: "typescript",
    lines: 10,
    imports: [],
    exports: [],
    members: [],
    kind: "service",
    title: "title",
    responsibility: "does things",
    ...partial,
  };
}

function node(partial: Partial<ArchNode> & { id: string }): ArchNode {
  return {
    level: "L1",
    kind: "service",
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
  };
}

describe("diffScanManifests", () => {
  it("ignores mtime/size churn and reports structural movement", () => {
    const before: ScanManifest = {
      "src/a.ts": entry({ exports: ["a"] }),
      "src/gone.ts": entry(),
    };
    const after: ScanManifest = {
      "src/a.ts": entry({ mtimeMs: 999, size: 42, exports: ["a", "b"] }),
      "src/new.ts": entry(),
    };
    const diff = diffScanManifests(before, after);
    expect(diff.addedFiles).toEqual(["src/new.ts"]);
    expect(diff.removedFiles).toEqual(["src/gone.ts"]);
    expect(diff.changedFiles).toHaveLength(1);
    expect(diff.changedFiles[0].fields).toEqual(["exports"]);
    expect(diff.changedFiles[0].addedExports).toEqual(["b"]);
  });

  it("treats a pure touch as unchanged", () => {
    const diff = diffScanManifests(
      { "src/a.ts": entry() },
      { "src/a.ts": entry({ mtimeMs: 5, size: 99, lines: 11 }) },
    );
    expect(diff.changedFiles).toEqual([]);
    expect(diff.unchangedFiles).toBe(1);
  });
});

describe("assessArchitectureDrift", () => {
  const manifest: ScanManifest = {
    "src/a.ts": entry({ exports: ["runA"], title: "a" }),
    "src/b.ts": entry({ exports: ["runB"], title: "b" }),
  };
  const nodes: Record<string, ArchNode> = {
    mod: node({ id: "mod", level: "L0", kind: "module" }),
    a: node({ id: "a", parentId: "mod", file: "src/a.ts", symbol: "runA" }),
    b: node({ id: "b", parentId: "mod", file: "src/b.ts", symbol: "runB" }),
  };

  it("is fresh when the graph covers the tree, even with a cold cache", () => {
    const drift = assessArchitectureDrift({
      nodes,
      previousManifest: {},
      currentManifest: manifest,
    });
    expect(drift.severity).toBe("fresh");
    expect(drift.recommendation).toBe("none");
    expect(drift.warning).toBeNull();
  });

  it("flags orphaned nodes, missing symbols and uncovered files with an incremental scope", () => {
    const current: ScanManifest = {
      "src/a.ts": entry({ exports: ["renamed"], title: "a" }),
      "src/c.ts": entry({ title: "c" }),
    };
    const drift = assessArchitectureDrift({
      nodes,
      previousManifest: manifest,
      currentManifest: current,
    });
    expect(drift.orphanedNodes.map((issue) => issue.nodeId)).toEqual(["b"]);
    expect(drift.missingSymbols.map((issue) => issue.nodeId)).toEqual(["a"]);
    expect(drift.uncoveredFiles).toEqual(["src/c.ts"]);
    expect(drift.incrementalScope.files).toContain("src/c.ts");
    expect(drift.incrementalScope.nodeIds).toContain("mod");
    expect(drift.incrementalScope.moduleIds).toEqual(["mod"]);
    expect(drift.warning).toContain("stale");
  });

  it("recommends a full rescan when most of the graph drifted", () => {
    const drift = assessArchitectureDrift({
      nodes,
      previousManifest: manifest,
      currentManifest: { "src/x.ts": entry(), "src/y.ts": entry(), "src/z.ts": entry() },
    });
    expect(drift.severity).toBe("stale");
    expect(drift.recommendation).toBe("full");
  });

  it("covers secondary metadata.files and does not major-flag covered movement", () => {
    const multi: Record<string, ArchNode> = {
      mod: node({ id: "mod", level: "L0", kind: "module" }),
      card: node({
        id: "card",
        parentId: "mod",
        file: "src/ui/Card.tsx",
        symbol: "useCard",
        metadata: { files: ["src/ui/Card.tsx", "src/hooks/useCard.ts"] },
      }),
    };
    const current: ScanManifest = {
      "src/ui/Card.tsx": entry({ exports: ["Card"], title: "Card" }),
      "src/hooks/useCard.ts": entry({ exports: ["useCard"], title: "useCard" }),
    };
    const drift = assessArchitectureDrift({
      nodes: multi,
      previousManifest: current,
      currentManifest: current,
    });
    expect(drift.uncoveredFiles).toEqual([]);
    expect(drift.missingSymbols).toEqual([]);
    expect(drift.severity).toBe("fresh");
    // 30 covered files changed structurally: scope, not major drift.
    const many: ScanManifest = {};
    const manyNodes: Record<string, ArchNode> = {};
    for (let i = 0; i < 30; i += 1) {
      many[`src/f${i}.ts`] = entry({ exports: [`f${i}`, "extra"], title: `f${i}` });
      manyNodes[`n${i}`] = node({ id: `n${i}`, file: `src/f${i}.ts`, symbol: `f${i}` });
    }
    const previous: ScanManifest = {};
    for (let i = 0; i < 30; i += 1)
      previous[`src/f${i}.ts`] = entry({ exports: [`f${i}`], title: `f${i}` });
    const moved = assessArchitectureDrift({
      nodes: manyNodes,
      previousManifest: previous,
      currentManifest: many,
    });
    expect(moved.severity).toBe("fresh");
    expect(moved.manifest.changedFiles).toHaveLength(30);
  });

  it("manifest diff ignores duplicate exports and derived title/responsibility", () => {
    const diff = diffScanManifests(
      { "src/a.ts": entry({ exports: ["a", "a"], title: "old", responsibility: "does x" }) },
      { "src/a.ts": entry({ exports: ["a"], title: "new", responsibility: "" }) },
    );
    expect(diff.changedFiles).toEqual([]);
    expect(diff.unchangedFiles).toBe(1);
  });
  it("does not warn before any graph exists", () => {
    const drift = assessArchitectureDrift({
      nodes: {},
      previousManifest: {},
      currentManifest: manifest,
    });
    expect(drift.severity).toBe("fresh");
    expect(drift.uncoveredFiles).toHaveLength(2);
  });
});

describe("assessArchitectureStaleness", () => {
  const now = Date.parse("2026-12-28T00:00:00Z");

  it("flags never-scanned and too-old graphs", () => {
    expect(assessArchitectureStaleness({ lastScanAt: null, now }).reason).toBe("never-scanned");
    const old = assessArchitectureStaleness({
      lastScanAt: "2026-12-01T00:00:00Z",
      now,
    });
    expect(old.stale).toBe(true);
    expect(old.reason).toBe("too-old");
  });

  it("is fresh for a recent scan and drift overrides age", () => {
    expect(assessArchitectureStaleness({ lastScanAt: "2026-12-27T00:00:00Z", now }).stale).toBe(
      false,
    );
    const drift = assessArchitectureDrift({
      nodes: { a: node({ id: "a", file: "src/gone.ts" }) },
      previousManifest: { "src/gone.ts": entry() },
      currentManifest: {},
    });
    const verdict = assessArchitectureStaleness({
      lastScanAt: "2026-12-27T00:00:00Z",
      now,
      drift,
    });
    expect(verdict.reason).toBe("drift");
    expect(verdict.warning).toContain("orphaned");
  });
});

describe("architectureStalenessCheck entry (L1)", () => {
  it("stale is skip+WARN, fresh is pass", async () => {
    const { architectureStalenessCheck } = await import("./drift");
    const now = Date.parse("2026-12-28T00:00:00Z");
    const stale = architectureStalenessCheck({ lastScanAt: "2026-12-01T00:00:00Z", now });
    expect(stale.status).toBe("skip");
    expect(stale.detail).toContain("WARN (not a pass)");
    expect(stale.verdict.reason).toBe("too-old");
    expect(architectureStalenessCheck({ lastScanAt: null, now }).verdict.reason).toBe(
      "never-scanned",
    );
    expect(architectureStalenessCheck({ lastScanAt: "2026-12-27T00:00:00Z", now }).status).toBe(
      "pass",
    );
  });
});
