import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { Actor, Intent } from "../../shared/ledger/types";
import { diffHashForChanges, emptySnapshot, hashSnapshot } from "./arch/snapshot";
import { ulid } from "./ids/ulid";
import { ProjectSession, type SessionDeps } from "./session";
import { removeTempDir, TeardownTracker } from "./session-test-teardown";
import { loadRetained, retainedPath, writeRetained } from "./session/retained-store";
import { formatHlc } from "./time/hlc";
import { appendRecords } from "./wal/io";
import { sealRecord } from "./wal/record";

process.env.JIN_QUIET = "1";

// Each ProjectSession construction opens the SQLite index, loads the WAL
// and chat, and scans skills/MCP. Under full-suite parallel load (87
// workers) one construction can take seconds, so tier the per-test
// timeout by construction count instead of raising the global default:
// one session vs. reopen / project-switch flows (2-3 sessions).
const SESSION_TEST_TIMEOUT_MS = 15_000;
const MULTI_SESSION_TEST_TIMEOUT_MS = 30_000;

const ACTOR: Actor = { id: "user:test", kind: "user", name: "tester" };
let roots: string[] = [];
const teardown = new TeardownTracker();
let hlcCounter = 0;

function nextHlc(): string {
  hlcCounter += 1;
  return formatHlc({ wall: 1_700_000_000_000 + hlcCounter, counter: 0, actor: "test" });
}

function makeRoot(): string {
  const root = join(
    tmpdir(),
    `jin-retained-session-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  );
  mkdirSync(join(root, ".jin", "cache"), { recursive: true });
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "a.ts"), "export const a = 1;\n", "utf8");
  roots.push(root);
  return root;
}

/** WAL with one approved code-mode version (=> pending_implementation). */
function seedPendingVersion(root: string, versionId: string = ulid()): string {
  const intent: Intent = {
    id: ulid(),
    versionId,
    title: "Change a",
    goal: "a becomes 2",
    tasks: [],
    nodeIntents: [],
    author: ACTOR,
    createdAt: new Date().toISOString(),
    mode: "code",
  };
  const emptyHash = hashSnapshot(emptySnapshot());
  appendRecords(join(root, ".jin", "wal.jsonl"), [
    sealRecord({
      t: "intent",
      id: ulid(),
      versionId,
      actor: ACTOR,
      hlc: nextHlc(),
      parents: [],
      payload: intent,
    }),
    sealRecord({
      t: "decision",
      id: ulid(),
      versionId,
      actor: ACTOR,
      hlc: nextHlc(),
      parents: [],
      payload: {
        id: ulid(),
        versionId,
        decision: "approved",
        by: ACTOR,
        note: "",
        baseHash: emptyHash,
        targetHash: emptyHash,
        diffHash: diffHashForChanges(intent, [], []),
        signature: "test",
        createdAt: new Date().toISOString(),
      },
    }),
  ]);
  return versionId;
}

function seedRetained(
  root: string,
  versionId: string,
  retainedAt = new Date().toISOString(),
): void {
  writeRetained(join(root, ".jin", "cache"), [
    {
      versionId,
      stage: "acceptance-call",
      reason: "429 rate limited",
      projectChecks: [{ name: "test", status: "pass", detail: "ok" }],
      edits: [
        {
          path: "src/a.ts",
          content: "export const a = 2;\n",
          originalExists: true,
          originalContent: "export const a = 1;\n",
        },
      ],
      summary: "did the thing",
      notes: [],
      warnings: [],
      reacceptOnly: true,
      retainedAt,
    },
  ]);
}

function makeSession(root: string): ProjectSession {
  const deps = {
    settings: {
      get: () => ({
        language: "en",
        theme: "dark",
        glass: "subtle",
        provider: {
          kind: "openai-compatible",
          baseUrl: "https://provider.test/v1",
          model: "test-model",
          hasApiKey: true,
        },
        providerProfiles: [],
        agent: { semanticScan: true, temperature: 0.2, maxTokens: 8000, maxWorkers: 0 },
        identity: { actorId: "user:test", name: "tester", email: "" },
        ui: { reduceMotion: false },
        updates: { autoCheck: false, feedUrl: "" },
      }),
      isAgentConfigured: () => true,
      providerConfig: () => ({
        kind: "openai-compatible",
        baseUrl: "https://provider.test/v1",
        model: "test-model",
        apiKey: "test",
      }),
    },
    recentProjects: () => [],
    emit: () => undefined,
    marketplace: { specs: () => [] },
  } as unknown as SessionDeps;
  return teardown.track(new ProjectSession(root, deps));
}

interface Internals {
  retainedImplementations: Map<string, { edits: unknown[]; reacceptOnly: boolean }>;
  dropRetained(versionId: string): void;
  persistRetained(): { ok: boolean };
}
const internals = (session: ProjectSession): Internals => session as unknown as Internals;

beforeEach(() => {
  roots = [];
});

afterEach(() => {
  // Sessions are also closed in-test; tracking covers assertion-failure
  // paths so the SQLite index/watcher never outlives the temp tree.
  teardown.closeAll();
  for (const root of roots) {
    if (existsSync(root)) removeTempDir(root);
  }
  vi.restoreAllMocks();
});

describe("retained staging persistence (session level)", () => {
  it(
    "restores retained edits + evidence on reopen, with a re-accept entry point",
    () => {
      const root = makeRoot();
      const versionId = seedPendingVersion(root);
      seedRetained(root, versionId);

      const session = makeSession(root);
      try {
        const restored = internals(session).retainedImplementations.get(versionId);
        expect(restored?.edits).toHaveLength(1);
        expect(restored?.reacceptOnly).toBe(true);
        const notice = session
          .getState()
          .messages.find((message) => message.proposalId === versionId && message.action);
        expect(notice?.action).toBe("reaccept-implementation");
        // The user's working tree is never touched by a restore.
        expect(readFileSync(join(root, "src", "a.ts"), "utf8")).toBe("export const a = 1;\n");
      } finally {
        session.close();
      }
    },
    SESSION_TEST_TIMEOUT_MS,
  );

  it(
    "cancelVersion clears the persisted staging; reopen does not resurrect it",
    async () => {
      const root = makeRoot();
      const versionId = seedPendingVersion(root);
      seedRetained(root, versionId);

      const session = makeSession(root);
      try {
        await session.cancelVersion(versionId);
        expect(internals(session).retainedImplementations.has(versionId)).toBe(false);
        expect(existsSync(retainedPath(join(root, ".jin", "cache")))).toBe(false);
        expect(readFileSync(join(root, "src", "a.ts"), "utf8")).toBe("export const a = 1;\n");
      } finally {
        session.close();
      }

      const reopened = makeSession(root);
      try {
        expect(internals(reopened).retainedImplementations.size).toBe(0);
      } finally {
        reopened.close();
      }
    },
    MULTI_SESSION_TEST_TIMEOUT_MS,
  );

  it(
    "drops staging whose version was cancelled while Jin was closed, and says so",
    () => {
      const root = makeRoot();
      const versionId = seedPendingVersion(root);
      // Cancel lands in the WAL (e.g. pulled) but the retained file still exists.
      const emptyHash = hashSnapshot(emptySnapshot());
      appendRecords(join(root, ".jin", "wal.jsonl"), [
        sealRecord({
          t: "decision",
          id: ulid(),
          versionId,
          actor: ACTOR,
          hlc: nextHlc(),
          parents: [],
          payload: {
            id: ulid(),
            versionId,
            decision: "cancelled",
            by: ACTOR,
            note: "",
            baseHash: emptyHash,
            targetHash: emptyHash,
            signature: "test",
            createdAt: new Date().toISOString(),
          },
        }),
      ]);
      seedRetained(root, versionId);

      const session = makeSession(root);
      try {
        expect(internals(session).retainedImplementations.size).toBe(0);
        expect(existsSync(retainedPath(join(root, ".jin", "cache")))).toBe(false);
        const text = session
          .getState()
          .messages.map((m) => m.content)
          .join("\n");
        expect(text).toMatch(/retained staging.*discarded|discarded.*retained/i);
      } finally {
        session.close();
      }
    },
    SESSION_TEST_TIMEOUT_MS,
  );

  it(
    "expires staging older than the retention window on open",
    () => {
      const root = makeRoot();
      const versionId = seedPendingVersion(root);
      seedRetained(root, versionId, new Date(Date.now() - 31 * 24 * 60 * 60 * 1000).toISOString());

      const session = makeSession(root);
      try {
        expect(internals(session).retainedImplementations.size).toBe(0);
        expect(existsSync(retainedPath(join(root, ".jin", "cache")))).toBe(false);
        const text = session
          .getState()
          .messages.map((m) => m.content)
          .join("\n");
        expect(text).toMatch(/expired/i);
      } finally {
        session.close();
      }
    },
    SESSION_TEST_TIMEOUT_MS,
  );

  it(
    "success cleanup (dropRetained) removes the persisted file only",
    () => {
      const root = makeRoot();
      const versionId = seedPendingVersion(root);
      seedRetained(root, versionId);
      writeFileSync(join(root, "src", "user-edit.ts"), "export const mine = true;\n", "utf8");

      const session = makeSession(root);
      try {
        internals(session).dropRetained(versionId);
        expect(existsSync(retainedPath(join(root, ".jin", "cache")))).toBe(false);
        expect(readFileSync(join(root, "src", "user-edit.ts"), "utf8")).toContain("mine");
        expect(readFileSync(join(root, "src", "a.ts"), "utf8")).toBe("export const a = 1;\n");
      } finally {
        session.close();
      }
    },
    SESSION_TEST_TIMEOUT_MS,
  );

  it(
    "corrupt retained.json: backup + warning + refuses to overwrite it",
    () => {
      const root = makeRoot();
      seedPendingVersion(root);
      const path = retainedPath(join(root, ".jin", "cache"));
      writeFileSync(path, "{corrupt evidence", "utf8");

      const session = makeSession(root);
      try {
        expect(internals(session).retainedImplementations.size).toBe(0);
        const text = session
          .getState()
          .messages.map((m) => m.content)
          .join("\n");
        expect(text).toContain("retained.json.corrupt-");
        const backups = readdirSync(join(root, ".jin", "cache")).filter((name) =>
          name.includes(".corrupt-"),
        );
        expect(backups).toHaveLength(1);
        // A later persist must not clobber the corrupt original.
        const result = internals(session).persistRetained();
        expect(result.ok).toBe(false);
        expect(readFileSync(path, "utf8")).toBe("{corrupt evidence");
      } finally {
        session.close();
      }
    },
    SESSION_TEST_TIMEOUT_MS,
  );

  it(
    "projects are isolated: switching away and back restores each project's staging",
    () => {
      const rootA = makeRoot();
      const versionA = seedPendingVersion(rootA);
      seedRetained(rootA, versionA);
      const rootB = makeRoot();
      const versionB = seedPendingVersion(rootB);
      seedRetained(rootB, versionB);

      const sessionA = makeSession(rootA);
      expect([...internals(sessionA).retainedImplementations.keys()]).toEqual([versionA]);
      sessionA.close();

      const sessionB = makeSession(rootB);
      expect([...internals(sessionB).retainedImplementations.keys()]).toEqual([versionB]);
      sessionB.close();

      const backToA = makeSession(rootA);
      try {
        expect([...internals(backToA).retainedImplementations.keys()]).toEqual([versionA]);
        expect(loadRetained(join(rootB, ".jin", "cache")).entries[0]?.versionId).toBe(versionB);
      } finally {
        backToA.close();
      }
    },
    MULTI_SESSION_TEST_TIMEOUT_MS,
  );
});
