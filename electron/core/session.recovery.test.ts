import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { Actor, Intent } from "../../shared/ledger/types";
import { diffHashForChanges, emptySnapshot, hashSnapshot } from "./arch/snapshot";
import { ulid } from "./ids/ulid";
import { ProjectSession, type SessionDeps } from "./session";
import { removeTempDir, TeardownTracker } from "./session-test-teardown";
import { formatHlc } from "./time/hlc";
import { appendRecords } from "./wal/io";
import { sealRecord } from "./wal/record";

process.env.JIN_QUIET = "1";

// Each test constructs a session and runs the implementation pipeline
// (workspace copy + checks) under full-suite parallel load.
const SESSION_TEST_TIMEOUT_MS = 30_000;

const ekoMock = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock("./agent/eko-runtime", () => ({
  architectureSummary: () => "",
  normalizeProjectPath: (path: string) => path.replace(/\\/g, "/").replace(/^\.\//, ""),
  runEkoCoder: ekoMock.run,
  TOOL_HIERARCHY_RULES: "",
}));
vi.mock("./agent/checkpoint", () => ({
  createCheckpoint: async () => null,
  restoreCheckpoint: async () => ({
    restored: 1,
    deleted: 0,
    deletedPaths: [],
    warnings: ["restore warning"],
  }),
}));

const ACTOR: Actor = { id: "user:test", kind: "user", name: "tester" };
let tmpDir: string;
let hlcCounter = 0;
const teardown = new TeardownTracker();

function mockSettings(): unknown {
  return {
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
      agent: { semanticScan: false, temperature: 0.2, maxTokens: 8000, maxWorkers: 1 },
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
  };
}

interface Internals {
  skills: unknown;
  mcp: unknown;
  scanResult: unknown;
  snapshot: { versions: Record<string, unknown> };
  checkpoints: Map<string, { hash: string; createdAt: string }>;
  retainedImplementations: Map<string, { edits: unknown[]; reason: string }>;
  implementVersion(proposal: unknown): Promise<void>;
  safeWritePath(relativePath: string, root?: string): { relative: string; absolute: string };
}
const internals = (session: ProjectSession): Internals => session as unknown as Internals;

function makeSession(): ProjectSession {
  const deps = {
    settings: mockSettings(),
    recentProjects: () => [],
    emit: () => undefined,
    marketplace: { specs: () => [] },
  } as unknown as SessionDeps;
  const session = teardown.track(ProjectSession.lightweight(deps, tmpDir));
  const inner = internals(session);
  inner.skills = { promptFor: () => "" };
  inner.mcp = { agentTools: () => [] };
  inner.scanResult = { files: [], nodes: [], edges: [], warnings: [] };
  return session;
}

function makeProposal(versionId: string): unknown {
  const intent: Intent = {
    id: ulid(),
    versionId,
    title: "Change a",
    goal: "a becomes 2",
    tasks: [
      {
        id: ulid(),
        title: "Edit a",
        status: "pending",
        dependsOn: [],
        acceptance: ["a is 2"],
        files: ["src/a.ts"],
      },
    ],
    nodeIntents: [],
    author: ACTOR,
    createdAt: new Date().toISOString(),
    mode: "code",
  };
  return {
    id: versionId,
    intent,
    ops: [],
    touches: [],
    baseSnapshot: emptySnapshot(),
    targetSnapshot: emptySnapshot(),
    baseHash: hashSnapshot(emptySnapshot()),
    targetHash: hashSnapshot(emptySnapshot()),
    diffHash: diffHashForChanges(intent, [], []),
    diff: {
      nodes: {},
      edges: {},
      colors: {},
      summary: { added: 0, removed: 0, modified: 0, affected: 0 },
    },
    risks: [],
    reusePlan: { query: "", summary: "", candidates: [], createdAt: new Date().toISOString() },
    createdAt: new Date().toISOString(),
    status: "approved",
  };
}

const ekoEdits = {
  edits: [{ path: "src/a.ts", content: "export const a = 2;\n" }],
  summary: "changed a",
  notes: [],
  warnings: [],
};

beforeEach(() => {
  tmpDir = join(tmpdir(), `jin-recovery-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  mkdirSync(join(tmpDir, ".jin", "cache"), { recursive: true });
  mkdirSync(join(tmpDir, "src"), { recursive: true });
  writeFileSync(join(tmpDir, "src", "a.ts"), "export const a = 1;\n", "utf8");
  ekoMock.run.mockReset();
});

afterEach(() => {
  teardown.closeAll();
  if (existsSync(tmpDir)) removeTempDir(tmpDir);
  vi.restoreAllMocks();
});

describe("implementation stop recovery", () => {
  it(
    "budget stop retains staged edits and reports a failure, not a cancellation",
    async () => {
      const session = makeSession();
      const versionId = ulid();
      ekoMock.run.mockImplementation(async (options: { onUsage: (usage: unknown) => void }) => {
        options.onUsage({ promptTokens: 2_000_000, completionTokens: 1 });
        return ekoEdits;
      });
      await internals(session).implementVersion(makeProposal(versionId));
      const retained = internals(session).retainedImplementations.get(versionId);
      expect(retained?.edits).toHaveLength(1);
      expect(retained?.reason).toMatch(/token budget/i);
      const state = session.getState();
      expect(state.agent.phase).toBe("error");
      const failure = state.messages
        .filter((message) => message.proposalId === versionId)
        .slice(-1)[0];
      expect(failure?.kind).toBe("error");
      expect(failure?.action).toBe("retry-implementation");
      expect(failure?.content).toMatch(/token budget/i);
    },
    SESSION_TEST_TIMEOUT_MS,
  );

  it(
    "user Stop retains staged edits with a retry entry",
    async () => {
      const session = makeSession();
      const versionId = ulid();
      ekoMock.run.mockImplementation(async () => {
        session.cancelAgent();
        return ekoEdits;
      });
      await internals(session).implementVersion(makeProposal(versionId));
      const retained = internals(session).retainedImplementations.get(versionId);
      expect(retained?.edits).toHaveLength(1);
      const failure = session
        .getState()
        .messages.filter((message) => message.proposalId === versionId)
        .slice(-1)[0];
      expect(failure?.kind).toBe("text");
      expect(failure?.action).toBe("retry-implementation");
      expect(failure?.content).toMatch(/cancelled/i);
      expect(failure?.content).toMatch(/retained/i);
    },
    SESSION_TEST_TIMEOUT_MS,
  );

  it(
    "a failure whose text mentions cancel is not misjudged as cancellation",
    async () => {
      const session = makeSession();
      const versionId = ulid();
      ekoMock.run.mockImplementation(async () => {
        throw new Error("provider rejected the cancel token: invalid request");
      });
      await internals(session).implementVersion(makeProposal(versionId));
      const retained = internals(session).retainedImplementations.get(versionId);
      expect(retained).toBeDefined();
      expect(retained?.reason).toContain("cancel token");
      const state = session.getState();
      expect(state.agent.phase).toBe("error");
      const failure = state.messages
        .filter((message) => message.proposalId === versionId)
        .slice(-1)[0];
      expect(failure?.kind).toBe("error");
      expect(failure?.action).toBe("retry-implementation");
      expect(failure?.content).toContain("cancel token");
    },
    SESSION_TEST_TIMEOUT_MS,
  );
});

describe("cancelVersion WAL ordering", () => {
  function seedPending(session: ProjectSession, versionId: string): void {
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
    hlcCounter += 1;
    const emptyHash = hashSnapshot(emptySnapshot());
    appendRecords(join(tmpDir, ".jin", "wal.jsonl"), [
      sealRecord({
        t: "intent",
        id: ulid(),
        versionId,
        actor: ACTOR,
        hlc: formatHlc({ wall: 1_700_000_000_000 + hlcCounter, counter: 0, actor: "test" }),
        parents: [],
        payload: intent,
      }),
      sealRecord({
        t: "decision",
        id: ulid(),
        versionId,
        actor: ACTOR,
        hlc: formatHlc({ wall: 1_700_000_100_000 + hlcCounter, counter: 0, actor: "test" }),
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
    internals(session).snapshot.versions[versionId] = {
      id: versionId,
      intentId: intent.id,
      status: "pending_implementation",
      ordinal: 1,
      ops: [],
      implementations: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    internals(session).checkpoints.set(versionId, {
      hash: "abc12345deadbeef",
      createdAt: new Date().toISOString(),
    });
    internals(session).retainedImplementations.set(versionId, {
      edits: [{ path: "src/a.ts" }],
      reason: "failed",
    } as never);
  }

  it(
    "WAL append failure discards nothing: checkpoint and retained staging survive",
    async () => {
      const session = makeSession();
      const versionId = ulid();
      seedPending(session, versionId);
      // Make the WAL unwritable: a directory where the file belongs.
      rmSync(join(tmpDir, ".jin", "wal.jsonl"), { force: true });
      mkdirSync(join(tmpDir, ".jin", "wal.jsonl"), { recursive: true });
      await expect(session.cancelVersion(versionId)).rejects.toThrow(
        /could not be written to the WAL/i,
      );
      expect(internals(session).checkpoints.has(versionId)).toBe(true);
      expect(internals(session).retainedImplementations.has(versionId)).toBe(true);
    },
    SESSION_TEST_TIMEOUT_MS,
  );

  it(
    "successful cancel discards checkpoint and retained staging after the WAL decision",
    async () => {
      const session = makeSession();
      const versionId = ulid();
      seedPending(session, versionId);
      // Lightweight session has no WAL records loaded; refresh after the
      // decision re-reads the seeded ledger plus the cancel record.
      const state = await session.cancelVersion(versionId);
      expect(internals(session).checkpoints.has(versionId)).toBe(false);
      expect(internals(session).retainedImplementations.has(versionId)).toBe(false);
      expect(state.messages[state.messages.length - 1]?.content).toMatch(/cancelled/i);
    },
    SESSION_TEST_TIMEOUT_MS,
  );
});

describe("safeWritePath under a symlinked root (macOS /var → /private/var)", () => {
  it("accepts existing files under a symlinked root, still rejects symlink escapes", () => {
    const session = makeSession();
    // Alias the project root through a symlink, exactly like the macOS
    // tmpdir (/var/folders/… → /private/var/folders/…): staging used to
    // brand src/a.ts a symlink escape and silently drop every edit, so
    // Stop/budget retained 0 edits.
    const alias = `${tmpDir}-alias`;
    symlinkSync(tmpDir, alias, "junction");
    try {
      const target = internals(session).safeWritePath("src/a.ts", alias);
      expect(target.relative).toBe("src/a.ts");
      expect(existsSync(target.absolute)).toBe(true);
      // A symlinked intermediate directory pointing outside still escapes,
      // even for a leaf that does not exist yet.
      const outside = `${tmpDir}-outside`;
      mkdirSync(outside, { recursive: true });
      try {
        symlinkSync(outside, join(tmpDir, "escape"), "junction");
        expect(() => internals(session).safeWritePath("escape/evil.ts", alias)).toThrow(
          /symlink|escapes/i,
        );
      } finally {
        removeTempDir(outside);
      }
    } finally {
      rmSync(alias, { force: true });
    }
  });
});
