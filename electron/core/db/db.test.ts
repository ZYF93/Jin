import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import type { Actor, ArchNodeDraft, Intent, WalRecord } from "../../../shared/ledger/types";
import { diffHashForVersion, emptySnapshot, hashSnapshot } from "../arch/snapshot";
import { ulid } from "../ids/ulid";
import { walPath } from "../project/config";
import { initProject } from "../project/init";
import { formatHlc } from "../time/hlc";
import { writeWalAtomic } from "../wal/io";
import { sealRecord } from "../wal/record";
import {
  closeAppDatabase,
  getSetting,
  listRecentProjects,
  openAppDatabase,
  recordRecentProject,
  removeRecentProject,
  setSetting,
} from "./app-db";
import { openJinIndex } from "./jin-index";
import { INDEX_SCHEMA_VERSION, openSqliteWithRecovery, readIndexMeta } from "./schema";

const ACTOR: Actor = { id: "user:test", kind: "user", name: "Test" };
const BASE_TIME = 1_700_000_000_000;
let idCounter = 0;
let hlcCounter = 0;

function nextId(): string {
  idCounter += 1;
  return ulid(BASE_TIME + idCounter);
}

function nextHlc(): string {
  hlcCounter += 1;
  return formatHlc({ wall: BASE_TIME + hlcCounter, counter: 0, actor: "test" });
}

function nodeDraft(id: string, name: string): ArchNodeDraft {
  return {
    id,
    level: "L1",
    kind: "component",
    parentId: null,
    name,
    path: `src/${name}`,
    file: `src/${name}.tsx`,
    symbol: name,
    responsibility: `${name} responsibility`,
    intentId: null,
    status: "active",
    metadata: {},
  };
}

interface VersionFixture {
  records: WalRecord[];
  versionId: string;
  nodeId: string;
  decisionId: string;
}

function addNodeVersion(name: string, parents: string[] = []): VersionFixture {
  const versionId = nextId();
  const nodeId = nextId();
  const intent: Intent = {
    id: nextId(),
    versionId,
    title: `Add ${name}`,
    goal: `Create ${name}`,
    tasks: [],
    nodeIntents: [],
    author: ACTOR,
    createdAt: new Date(BASE_TIME + idCounter).toISOString(),
  };
  const intentRec = sealRecord({
    t: "intent",
    id: nextId(),
    versionId,
    actor: ACTOR,
    hlc: nextHlc(),
    parents,
    payload: intent,
  });
  const op = sealRecord({
    t: "op",
    id: nextId(),
    versionId,
    actor: ACTOR,
    hlc: nextHlc(),
    parents: [intentRec.id],
    payload: { op: "node.add", node: nodeDraft(nodeId, name) },
  });
  const emptyHash = hashSnapshot(emptySnapshot());
  const decision = sealRecord({
    t: "decision",
    id: nextId(),
    versionId,
    actor: ACTOR,
    hlc: nextHlc(),
    parents: [op.id],
    payload: {
      id: nextId(),
      versionId,
      decision: "approved",
      by: ACTOR,
      note: "",
      baseHash: emptyHash,
      targetHash: emptyHash,
      diffHash: diffHashForVersion(intent, [op], []),
      signature: "test",
      createdAt: new Date(BASE_TIME + idCounter).toISOString(),
    },
  });
  return {
    records: [intentRec, op, decision],
    versionId,
    nodeId,
    decisionId: decision.id,
  };
}

describe("JinIndex", () => {
  it("rebuilds from WAL, exposes FTS, and refreshes after append", () => {
    const root = mkdtempSync(join(tmpdir(), "jin-index-"));
    try {
      initProject(root, { name: "Index Test" });
      const first = addNodeVersion("ChatPanel");
      writeWalAtomic(walPath(root), first.records);

      const index = openJinIndex(root);
      try {
        const folded = index.rebuildFromWal();
        expect(folded.snapshot.nodes[first.nodeId]?.name).toBe("ChatPanel");

        const count = index.db.prepare("SELECT COUNT(*) AS count FROM nodes").get() as unknown as {
          count: number;
        };
        expect(count.count).toBe(1);

        const fts = index.db
          .prepare("SELECT node_id FROM node_fts WHERE node_fts MATCH ?")
          .all("ChatPanel") as unknown as Array<{ node_id: string }>;
        expect(fts[0]?.node_id).toBe(first.nodeId);

        const meta = index.meta();
        expect(meta.schemaVersion).toBe(INDEX_SCHEMA_VERSION);
        expect(meta.recordCount).toBe(3);
        expect(meta.lastRecordId).toBe(first.decisionId);
        expect(meta.snapshotHash).toBe(hashSnapshot(folded.snapshot));

        expect(index.refreshFromWal()).toBeNull();

        const second = addNodeVersion("SecondNode", [first.decisionId]);
        writeWalAtomic(walPath(root), [...first.records, ...second.records]);
        const refreshed = index.refreshFromWal();
        expect(refreshed).not.toBeNull();
        expect(index.meta().recordCount).toBe(6);

        const countAfter = index.db
          .prepare("SELECT COUNT(*) AS count FROM nodes")
          .get() as unknown as { count: number };
        expect(countAfter.count).toBe(2);
        const ftsAfter = index.db
          .prepare("SELECT node_id FROM node_fts WHERE node_fts MATCH ?")
          .all("SecondNode") as unknown as Array<{ node_id: string }>;
        expect(ftsAfter[0]?.node_id).toBe(second.nodeId);
      } finally {
        index.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});

describe("app database", () => {
  it("upserts recent projects and settings", () => {
    const root = mkdtempSync(join(tmpdir(), "jin-app-db-"));
    const app = openAppDatabase(join(root, "jin.db"));
    try {
      recordRecentProject(app, {
        path: "/repo/a",
        name: "A",
        lastOpenedAt: "2026-01-01T00:00:00.000Z",
      });
      recordRecentProject(app, {
        path: "/repo/b",
        name: "B",
        lastOpenedAt: "2026-01-02T00:00:00.000Z",
      });
      recordRecentProject(app, {
        path: "/repo/a",
        name: "A2",
        lastOpenedAt: "2026-01-03T00:00:00.000Z",
      });

      const recent = listRecentProjects(app);
      expect(recent).toHaveLength(2);
      expect(recent[0]?.path).toBe("/repo/a");
      expect(recent[0]?.name).toBe("A2");

      setSetting(app, "theme", "dark");
      expect(getSetting(app, "theme")).toBe("dark");
      setSetting(app, "theme", "light");
      expect(getSetting(app, "theme")).toBe("light");
      expect(getSetting(app, "missing")).toBeNull();
    } finally {
      closeAppDatabase(app);
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("self-heals a closed handle by reopening from the stored path", () => {
    const root = mkdtempSync(join(tmpdir(), "jin-app-db-"));
    const app = openAppDatabase(join(root, "jin.db"));
    setSetting(app, "theme", "dark");
    try {
      // Simulate the quit path closing the handle while a holder (e.g. the
      // SettingsStore) still references the same AppDatabase object.
      closeAppDatabase(app);
      expect(() => app.db.prepare("SELECT 1").get()).toThrow();

      // The next guarded operation must transparently reopen and keep working.
      expect(getSetting(app, "theme")).toBe("dark");
      setSetting(app, "theme", "light");
      expect(getSetting(app, "theme")).toBe("light");
      // The reopened handle is written back onto the shared object.
      expect(app.db.prepare("SELECT 1").get()).toBeTruthy();
    } finally {
      try {
        app.db.close();
      } catch {
        /* already closed */
      }
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});

describe("corrupt database recovery (dead-end audit batch 2)", () => {
  it("jin.db garbage: renamed aside preserved, fresh db works, recovery reported", () => {
    const root = mkdtempSync(join(tmpdir(), "jin-app-db-corrupt-"));
    try {
      const path = join(root, "jin.db");
      writeFileSync(path, "not a sqlite database at all", "utf8");
      const app = openAppDatabase(path);
      try {
        expect(app.recoveredFrom).toBeTruthy();
        expect(existsSync(app.recoveredFrom as string)).toBe(true);
        expect(readFileSync(app.recoveredFrom as string, "utf8")).toBe(
          "not a sqlite database at all",
        );
        expect(app.recoveredFrom as string).toContain("jin.db.corrupt-");
        setSetting(app, "theme", "dark");
        expect(getSetting(app, "theme")).toBe("dark");
        expect(listRecentProjects(app)).toEqual([]);
      } finally {
        closeAppDatabase(app);
      }
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("jin.db is a directory: descriptive error with path and remedy, dir untouched", () => {
    const root = mkdtempSync(join(tmpdir(), "jin-app-db-dir-"));
    try {
      const path = join(root, "jin.db");
      mkdirSync(path);
      expect(() => openAppDatabase(path)).toThrow(path);
      expect(() => openAppDatabase(path)).toThrow(/directory|目录/);
      expect(existsSync(path)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("index.db garbage: isolated aside, rebuilt from WAL, recovery reported", () => {
    const root = mkdtempSync(join(tmpdir(), "jin-index-corrupt-"));
    try {
      initProject(root, { name: "Corrupt Index" });
      const first = addNodeVersion("ChatPanel");
      writeWalAtomic(walPath(root), first.records);
      const cache = join(root, ".jin", "cache");
      writeFileSync(join(cache, "index.db"), "garbage bytes, not sqlite", "utf8");
      const index = openJinIndex(root);
      try {
        expect(index.recoveredFrom).toBeTruthy();
        expect(readFileSync(index.recoveredFrom as string, "utf8")).toBe(
          "garbage bytes, not sqlite",
        );
        const folded = index.rebuildFromWal();
        expect(folded.snapshot.nodes[first.nodeId]?.name).toBe("ChatPanel");
        expect(index.meta().recordCount).toBe(3);
        expect(readdirSync(cache).some((n) => n.startsWith("index.db.corrupt-"))).toBe(true);
      } finally {
        index.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("index.db is a directory: descriptive error, not bare sqlite, dir untouched", () => {
    const root = mkdtempSync(join(tmpdir(), "jin-index-dir-"));
    try {
      initProject(root, { name: "Index Dir" });
      const path = join(root, ".jin", "cache", "index.db");
      mkdirSync(path);
      expect(() => openJinIndex(root)).toThrow(path);
      expect(existsSync(path)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});

describe("schema version + recent removal (P2)", () => {
  it("warns when jin.db schema is newer than this Jin, without wiping settings", () => {
    const root = mkdtempSync(join(tmpdir(), "jin-app-db-schema-"));
    try {
      const path = join(root, "jin.db");
      const app = openAppDatabase(path);
      setSetting(app, "theme", "dark");
      app.db.prepare("UPDATE app_meta SET value='999' WHERE key='schema_version'").run();
      closeAppDatabase(app);
      const reopened = openAppDatabase(path);
      try {
        expect(reopened.schemaWarning).toMatch(/999/);
        expect(reopened.schemaWarning).toMatch(/newer|upgrade/i);
        expect(getSetting(reopened, "theme")).toBe("dark");
        expect(reopened.recoveredFrom).toBeUndefined();
      } finally {
        closeAppDatabase(reopened);
      }
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("quarantines a newer-schema index.db and rebuilds at current version", () => {
    const root = mkdtempSync(join(tmpdir(), "jin-index-schema-"));
    try {
      const path = join(root, "index.db");
      const first = openSqliteWithRecovery(path);
      first.db.prepare("UPDATE meta SET value='999' WHERE key='schema_version'").run();
      first.db.close();
      const second = openSqliteWithRecovery(path);
      try {
        expect(second.recoveredFrom).toBeTruthy();
        expect(existsSync(second.recoveredFrom as string)).toBe(true);
        expect(second.recoveryError).toMatch(/999|newer/i);
        expect(readIndexMeta(second.db).schemaVersion).toBe(INDEX_SCHEMA_VERSION);
      } finally {
        second.db.close();
      }
      // Older stamp is upgraded in place, not left stale.
      const third = openSqliteWithRecovery(path);
      third.db.prepare("UPDATE meta SET value='1' WHERE key='schema_version'").run();
      third.db.close();
      const fourth = openSqliteWithRecovery(path);
      try {
        expect(fourth.recoveredFrom).toBeUndefined();
        expect(readIndexMeta(fourth.db).schemaVersion).toBe(INDEX_SCHEMA_VERSION);
      } finally {
        fourth.db.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("removes a recent project entry", () => {
    const root = mkdtempSync(join(tmpdir(), "jin-app-db-recent-"));
    const app = openAppDatabase(join(root, "jin.db"));
    try {
      recordRecentProject(app, { path: "/gone", name: "Gone" });
      recordRecentProject(app, { path: "/here", name: "Here" });
      removeRecentProject(app, "/gone");
      expect(listRecentProjects(app).map((r) => r.path)).toEqual(["/here"]);
    } finally {
      closeAppDatabase(app);
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});
