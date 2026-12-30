import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import type { ArchNode, ArchSnapshot } from "../../shared/arch/types";
import { stableIds } from "./ids/stable";
import { ProjectSession, type SessionDeps } from "./session";
import { removeTempDir, TeardownTracker } from "./session-test-teardown";
import { UserProfileStore } from "./user-profile/profile";

process.env.JIN_QUIET = "1";

const roots: string[] = [];
const teardown = new TeardownTracker();
afterEach(() => {
  teardown.closeAll();
  for (const root of roots.splice(0)) removeTempDir(root);
});

function deps(profile: UserProfileStore): SessionDeps {
  const provider = { kind: "none", baseUrl: "", model: "", hasApiKey: false };
  return {
    settings: {
      get: () => ({
        language: "en",
        theme: "dark",
        glass: "subtle",
        provider,
        providerProfiles: [],
        agent: { semanticScan: false, temperature: 0.2, maxTokens: 8000, maxWorkers: 0 },
        identity: { actorId: "user:test", name: "tester", email: "" },
        ui: { reduceMotion: false },
        updates: { autoCheck: false, feedUrl: "" },
      }),
      isAgentConfigured: () => false,
      providerConfig: () => ({ ...provider, apiKey: null }),
      hasSecret: () => false,
    },
    recentProjects: () => [],
    emit: () => undefined,
    marketplace: { specs: () => [], warning: () => null },
    userProfile: profile,
  } as unknown as SessionDeps;
}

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
    introducedIn: "v0",
    updatedIn: "v0",
    lastTouchedIn: null,
    ...partial,
  } as ArchNode;
}

describe("C group session wiring", () => {
  it("import + arch-edit proposals stay out of the WAL until approval; health reports run", async () => {
    const root = mkdtempSync(join(tmpdir(), "jin-cgroup-"));
    const profileDir = mkdtempSync(join(tmpdir(), "jin-cgroup-profile-"));
    roots.push(root, profileDir);
    mkdirSync(join(root, ".jin", "cache"), { recursive: true });
    mkdirSync(join(root, "src"), { recursive: true });
    mkdirSync(join(root, "docs"), { recursive: true });
    writeFileSync(join(root, "src", "a.ts"), "export const a = 1;\n", "utf8");
    writeFileSync(join(root, "docs", "guide.md"), "# Guide\n\n[missing](nope.md)\n", "utf8");
    writeFileSync(join(root, ".jin", "wal.jsonl"), "", "utf8");

    const profile = new UserProfileStore(profileDir);
    const session = teardown.track(ProjectSession.lightweight(deps(profile), root));
    const sys = stableIds.node("system", "sys");
    const core = stableIds.node("domain", "core");
    const ui = stableIds.node("domain", "ui");
    const a = stableIds.node("module", "a");
    const nodes = [
      node({ id: sys, level: "L0", kind: "system", name: "System" }),
      node({ id: core, level: "L0", kind: "domain", name: "Core", parentId: sys }),
      node({ id: ui, level: "L0", kind: "domain", name: "UI", parentId: sys }),
      node({ id: a, name: "A", parentId: core, file: "src/a.ts" }),
    ];
    const snapshot: ArchSnapshot = {
      schemaVersion: 1,
      nodes: Object.fromEntries(nodes.map((item) => [item.id, item])),
      edges: {
        [stableIds.edge(core, "contains", a)]: {
          id: stableIds.edge(core, "contains", a),
          from: core,
          to: a,
          kind: "contains",
          metadata: {},
          introducedIn: "v0",
        },
      },
      intents: {},
      touches: {},
      versions: {},
      decisions: {},
      implementations: {},
      lastRecordId: null,
      recordCount: 0,
    };
    const internals = session as unknown as Record<string, unknown>;
    internals.snapshot = snapshot;
    internals.scanResult = {
      files: [{ path: "src/a.ts" }, { path: "docs/guide.md" }],
      manifest: {},
    };
    // M23: cross-project recording is opt-in; without it nothing is stored.
    (session as unknown as { recordCrossProjectIndex: () => void }).recordCrossProjectIndex();
    expect(profile.projects()).toEqual([]);
    profile.setProjectOptIn(root, "fixture", true);
    (session as unknown as { recordCrossProjectIndex: () => void }).recordCrossProjectIndex();
    expect(profile.projects()[0]?.nodes.length).toBeGreaterThan(0);
    // Default: no code paths in the cross-project index.
    expect(JSON.stringify(profile.projects())).not.toContain("src/a.ts");

    const walPath = join(root, ".jin", "wal.jsonl");
    const imported = session.createImportedProposal({
      title: "Fix a",
      goal: "UNTRUSTED goal",
      acceptance: ["a is fixed"],
      tasks: [{ title: "Fix a", acceptance: ["a is fixed"], files: ["src/a.ts"] }],
      source: "Imported from o/r#1",
    });
    expect(imported.proposal?.intent.title).toBe("Fix a");
    expect(readFileSync(walPath, "utf8")).toBe("");
    await session.rejectProposal(imported.proposal!.id);
    // Rejecting folds the (empty) WAL; re-seed the fixture snapshot.
    internals.snapshot = snapshot;
    internals.records = [];

    const proposed = session.proposeArchitectureEdit({
      reparent: [{ nodeId: a, newParentId: ui }],
      addEdges: [],
      removeEdgeIds: [],
    });
    expect(proposed.proposal).not.toBeNull();
    expect(proposed.snapshot?.nodes[a]?.parentId).toBe(core);
    expect(proposed.proposal?.targetSnapshot.nodes[a]?.parentId).toBe(ui);
    await session.approveProposal(proposed.proposal!.id);
    // Fixture nodes were seeded in memory only, so approval folds the WAL
    // (which holds just this edit); assert the WAL carries the reparent.
    const wal = readFileSync(walPath, "utf8");
    expect(wal).toContain("node.update");
    expect(wal).toContain(ui);

    const docHealth = await session.documentHealth();
    expect(docHealth.brokenLinks.map((link) => link.target)).toContain("nope.md");
    const health = await session.archHealth();
    expect(health.health.score).toBeGreaterThanOrEqual(0);
    expect(health.health.score).toBeLessThanOrEqual(100);
  }, 30_000);
});
