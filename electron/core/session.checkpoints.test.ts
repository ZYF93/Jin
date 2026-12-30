import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { Actor, ImplementationRecord, Intent } from "../../shared/ledger/types";
import type { WalRecord } from "../../shared/wal/types";
import { createCheckpoint } from "./agent/checkpoint";
import { diffHashForChanges, emptySnapshot, hashSnapshot } from "./arch/snapshot";
import { ulid } from "./ids/ulid";
import { ProjectSession, type SessionDeps } from "./session";
import { removeTempDir, TeardownTracker } from "./session-test-teardown";
import { checkpointsPath, writeCheckpoints } from "./session/checkpoint-store";
import { formatHlc } from "./time/hlc";
import { appendRecords } from "./wal/io";
import { sealRecord } from "./wal/record";

process.env.JIN_QUIET = "1";

// Session construction opens the SQLite index and loads WAL/chat; tier the
// timeout like session.retained.test.ts instead of raising the global one.
const SESSION_TEST_TIMEOUT_MS = 15_000;

const ACTOR: Actor = { id: "user:test", kind: "user", name: "tester" };
let roots: string[] = [];
const teardown = new TeardownTracker();
let hlcCounter = 0;

function nextHlc(): string {
  hlcCounter += 1;
  return formatHlc({ wall: 1_700_000_000_000 + hlcCounter, counter: 0, actor: "test" });
}

function git(root: string, args: string[]): string {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8" });
}

/** Git repo with src/a.ts committed at v1, plus an empty .jin/cache. */
function makeRoot(): string {
  const root = join(
    tmpdir(),
    `jin-checkpoint-session-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  );
  mkdirSync(join(root, ".jin", "cache"), { recursive: true });
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "a.ts"), "export const a = 1;\n", "utf8");
  git(root, ["init", "-q"]);
  git(root, ["config", "core.autocrlf", "false"]);
  git(root, ["config", "user.email", "test@example.com"]);
  git(root, ["config", "user.name", "tester"]);
  git(root, ["add", "src/a.ts"]);
  git(root, ["commit", "-q", "-m", "v1"]);
  roots.push(root);
  return root;
}

/** WAL with one approved code-mode version, optionally implemented. */
function seedVersion(root: string, implemented: boolean): string {
  const versionId = ulid();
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
  const records: WalRecord[] = [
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
  ];
  if (implemented) {
    const payload: ImplementationRecord = {
      id: ulid(),
      versionId,
      gitCommit: "test-commit",
      files: ["src/a.ts"],
      checks: [{ name: "test", status: "pass", detail: "ok" }],
      conformance: [],
      actor: ACTOR,
      createdAt: new Date().toISOString(),
    };
    records.push(
      sealRecord({
        t: "implementation",
        id: ulid(),
        versionId,
        actor: ACTOR,
        hlc: nextHlc(),
        parents: [],
        payload,
      }),
    );
  }
  appendRecords(join(root, ".jin", "wal.jsonl"), records);
  return versionId;
}

/**
 * Dirty the tree to v2, checkpoint it (as implementation start would),
 * persist the hash, then move the tree to v3 (the implemented state).
 * Returns the checkpoint hash.
 */
async function seedCheckpoint(root: string, versionId: string): Promise<string> {
  writeFileSync(join(root, "src", "a.ts"), "export const a = 2;\n", "utf8");
  const hash = await createCheckpoint(root, "jin: test");
  expect(hash).toBeTruthy();
  writeCheckpoints(join(root, ".jin", "cache"), [
    { versionId, hash: hash as string, createdAt: new Date().toISOString() },
  ]);
  writeFileSync(join(root, "src", "a.ts"), "export const a = 3;\n", "utf8");
  return hash as string;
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
  checkpoints: Map<string, { hash: string; createdAt: string }>;
  lastCheckpointVersionId: string | null;
  persistCheckpoints(): boolean;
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

describe("checkpoint persistence (session level)", () => {
  it(
    "rollback of an implemented version works after a restart",
    async () => {
      const root = makeRoot();
      const versionId = seedVersion(root, true);
      await seedCheckpoint(root, versionId);

      // A fresh session = app restart: the checkpoint must come from disk.
      const session = makeSession(root);
      try {
        expect(internals(session).checkpoints.has(versionId)).toBe(true);
        expect(internals(session).lastCheckpointVersionId).toBe(versionId);
        await session.cancelVersion(versionId);
        expect(readFileSync(join(root, "src", "a.ts"), "utf8")).toBe("export const a = 2;\n");
        expect(session.getState().snapshot?.versions[versionId]?.status).toBe("rolled_back");
        // Consumed checkpoint is gone from memory and disk.
        expect(internals(session).checkpoints.has(versionId)).toBe(false);
        expect(existsSync(checkpointsPath(join(root, ".jin", "cache")))).toBe(false);
      } finally {
        session.close();
      }
    },
    SESSION_TEST_TIMEOUT_MS,
  );

  it(
    "default undo after a restart restores the newest checkpoint",
    async () => {
      const root = makeRoot();
      const versionId = seedVersion(root, false);
      await seedCheckpoint(root, versionId);

      const session = makeSession(root);
      try {
        // Undo refreshes the architecture view with a follow-up scan; that
        // scan (and its model calls) is covered elsewhere — stub it so this
        // test only proves the checkpoint restore path.
        (session as unknown as { scan: () => Promise<unknown> }).scan = async () =>
          session.getState();
        await session.undoLastImplementation();
        expect(readFileSync(join(root, "src", "a.ts"), "utf8")).toBe("export const a = 2;\n");
        expect(internals(session).checkpoints.has(versionId)).toBe(false);
        expect(existsSync(checkpointsPath(join(root, ".jin", "cache")))).toBe(false);
      } finally {
        session.close();
      }
    },
    SESSION_TEST_TIMEOUT_MS,
  );

  it(
    "a checkpoint for a version gone from the WAL is dropped and announced on open",
    async () => {
      const root = makeRoot();
      seedVersion(root, false);
      writeCheckpoints(join(root, ".jin", "cache"), [
        { versionId: ulid(), hash: "b".repeat(40), createdAt: new Date().toISOString() },
      ]);

      const session = makeSession(root);
      try {
        expect(internals(session).checkpoints.size).toBe(0);
        expect(existsSync(checkpointsPath(join(root, ".jin", "cache")))).toBe(false);
        const notice = session
          .getState()
          .messages.find((message) => message.content.includes("checkpoints were discarded"));
        expect(notice).toBeDefined();
        // Working tree untouched by the prune.
        expect(readFileSync(join(root, "src", "a.ts"), "utf8")).toBe("export const a = 1;\n");
      } finally {
        session.close();
      }
    },
    SESSION_TEST_TIMEOUT_MS,
  );

  it(
    "corrupt checkpoints.json is preserved, announced and never overwritten",
    () => {
      const root = makeRoot();
      seedVersion(root, false);
      const path = checkpointsPath(join(root, ".jin", "cache"));
      writeFileSync(path, "{broken", "utf8");

      const session = makeSession(root);
      try {
        expect(internals(session).checkpoints.size).toBe(0);
        const notice = session
          .getState()
          .messages.find((message) => message.content.includes("checkpoints.json"));
        expect(notice).toBeDefined();
        // A later persist must refuse rather than clobber the original.
        internals(session).checkpoints.set("v-new", {
          hash: "c".repeat(40),
          createdAt: new Date().toISOString(),
        });
        expect(internals(session).persistCheckpoints()).toBe(false);
        expect(readFileSync(path, "utf8")).toBe("{broken");
      } finally {
        session.close();
      }
    },
    SESSION_TEST_TIMEOUT_MS,
  );
});
