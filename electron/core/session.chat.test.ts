import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { tmpdir } from "node:os";
import { mkdirSync, readFileSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import {
  ProjectSession,
  committedCancellationKey,
  parseChatCache,
  stoppedMessage,
} from "./session";
import type { SessionDeps } from "./session";
import { removeTempDir, TeardownTracker } from "./session-test-teardown";
import { translate } from "../../shared/i18n";
import type { AppSettings, JinEvent } from "../../shared/ipc";
import type { ProviderConfig } from "./agent/provider";

process.env.JIN_QUIET = "1";

// Restart flows construct 2-4 ProjectSessions (SQLite index + WAL + chat
// load each); under full-suite parallel load the 5s default flakes.
const MULTI_SESSION_TEST_TIMEOUT_MS = 30_000;

const plannerMock = vi.hoisted(() => ({ plan: vi.fn() }));
vi.mock("./agent/llm-planner", () => ({ planWithProvider: plannerMock.plan }));

const compactionMock = vi.hoisted(() => ({
  summarize: null as
    | null
    | ((config: unknown, older: unknown, options: { signal?: AbortSignal }) => Promise<string>),
}));
vi.mock("./session/compaction", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./session/compaction")>();
  return {
    ...actual,
    summarizeConversation: (
      config: never,
      older: never,
      options: { signal?: AbortSignal },
    ): Promise<string> =>
      compactionMock.summarize
        ? compactionMock.summarize(config, older, options)
        : actual.summarizeConversation(config, older, options),
  };
});

/** Mock SettingsStore surface used by ProjectSession. */
function mockSettings(
  provider: AppSettings["provider"] = {
    kind: "openai-compatible",
    baseUrl: "https://provider.test/v1",
    model: "test-model",
    hasApiKey: true,
  },
): unknown {
  return {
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
    isAgentConfigured: () => true,
    providerConfig: (): ProviderConfig => ({
      ...provider,
      apiKey: "test-key",
    }),
  };
}

function mockDeps(settings: unknown): {
  deps: SessionDeps;
  events: JinEvent[];
} {
  const events: JinEvent[] = [];
  const deps = {
    settings,
    recentProjects: () => [],
    emit: (event: JinEvent) => {
      events.push(event);
    },
  } as unknown as SessionDeps;
  return { deps, events };
}

interface SessionInternals {
  addMessage: (
    role: "user" | "assistant",
    kind: string,
    content: string,
    extra?: Record<string, unknown>,
  ) => { id: string };
  messages: Array<{ id: string; role: string; kind: string; content: string; proposalId?: string }>;
  agentStatus: { phase: string; message: string };
  checkpoints: Map<string, { hash: string; createdAt: string }>;
  lastCheckpointVersionId: string | null;
  proposal: {
    id: string;
    status: string;
    staleReason?: string;
    driftedPaths?: string[];
    codeBaseline?: Record<string, string | null>;
    architectureOnly?: boolean;
    intent?: { mode?: string; resolves?: string[] };
    warnings?: string[];
  } | null;
  pendingPlanFeedback: string;
  retainedImplementations: Map<string, unknown>;
  operations: {
    tryAcquire: (kind: string) => { signal: AbortSignal; release: () => void } | null;
    current: { kind: string; cancelling: boolean } | null;
  };
  scanStatus: { firstScanComplete: boolean };
  emitState: () => void;
  conversationSummary: string;
  compactionCount: number;
  scanResult: unknown;
  rag: unknown;
  skills: unknown;
  snapshot: { versions: Record<string, { status: string }> };
  loadChat: () => {
    messages: Array<{ id: string; content: string }>;
    conversationSummary: string;
    compactionCount: number;
  };
  loadPersistedProposal: () => { id: string; status: string } | null;
  applyLoadedChat: (chat: unknown) => void;
}

function internals(session: ProjectSession): SessionInternals {
  return session as unknown as SessionInternals;
}

let tmpDir: string;
const teardown = new TeardownTracker();

/** Lightweight session tracked for close-before-remove teardown. */
function lightweightSession(deps: SessionDeps, root: string): ProjectSession {
  return teardown.track(ProjectSession.lightweight(deps, root));
}

beforeEach(() => {
  tmpDir = join(tmpdir(), `jin-session-test-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  mkdirSync(join(tmpDir, ".jin"), { recursive: true });
});

afterEach(() => {
  teardown.closeAll();
  removeTempDir(tmpDir);
});

describe("ProjectSession.deleteMessage (recall)", () => {
  it("rewinds the conversation to before the recalled user turn", () => {
    const { deps } = mockDeps(mockSettings());
    const session = lightweightSession(deps, tmpDir);
    internals(session).addMessage("user", "text", "First question");
    internals(session).addMessage("assistant", "text", "First answer.");
    const userMessage = internals(session).addMessage("user", "text", "Do the thing");
    internals(session).addMessage("assistant", "text", "Done the thing.", { proposalId: "v-test" });
    internals(session).addMessage("user", "text", "Now change more");
    internals(session).addMessage("assistant", "text", "Changed more.");
    const ids = internals(session).messages.map((message) => message.id);
    expect(ids).toHaveLength(6);

    session.deleteMessage(userMessage.id);

    // Recalling a user turn removes it, its recorded answer, and every later
    // message — the conversation rewinds to the turn before it.
    expect(internals(session).messages.map((message) => message.id)).toEqual(ids.slice(0, 2));
  });

  it("removes an assistant message and everything after it", () => {
    const { deps, events } = mockDeps(mockSettings());
    const session = lightweightSession(deps, tmpDir);
    internals(session).addMessage("user", "text", "Do the thing");
    const answer = internals(session).addMessage("assistant", "text", "Done.");
    internals(session).addMessage("user", "text", "More");
    const first = internals(session).messages[0]?.id;

    session.deleteMessage(answer.id);

    // The answer and all following messages are cut.
    expect(internals(session).messages).toHaveLength(1);
    expect(internals(session).messages[0]?.id).toBe(first);
    const deleteEvents = events.filter((event) => event.type === "chat-delete");
    expect(deleteEvents).toHaveLength(1);
    // Events are stamped with the project root and a monotonic seq so the
    // renderer can drop previous-project / expired events.
    expect(deleteEvents[0]).toMatchObject({ type: "chat-delete", messageId: answer.id });
    expect(deleteEvents[0]).toMatchObject({ projectRoot: tmpDir });
    expect((deleteEvents[0] as { seq?: number }).seq).toBeGreaterThan(0);
  });

  it("clears the agent error phase when the recall cuts the error row", () => {
    const { deps } = mockDeps(mockSettings());
    const session = lightweightSession(deps, tmpDir);
    const sessionInternals = internals(session);
    const userMessage = sessionInternals.addMessage("user", "text", "Do the thing");
    sessionInternals.addMessage("assistant", "error", "The provider failed: 500");
    sessionInternals.agentStatus = {
      phase: "error",
      message: "The provider failed: 500",
    };

    session.deleteMessage(userMessage.id);

    expect(internals(session).messages).toHaveLength(0);
    // The failure card disappears with its row; the agent is settled again.
    expect(internals(session).agentStatus.phase).toBe("idle");
  });

  it("throws for an unknown message id", () => {
    const { deps } = mockDeps(mockSettings());
    const session = lightweightSession(deps, tmpDir);
    internals(session).addMessage("user", "text", "Hello");
    expect(() => session.deleteMessage("01nope")).toThrow(
      translate("en", "error.messageNotFound", { id: "01nope" }),
    );
  });
});

vi.mock("./agent/checkpoint", async () => ({
  restoreCheckpoint: async (
    _root: string,
    _hash: string,
  ): Promise<{ restored: number; warnings: string[] }> => ({ restored: 3, warnings: [] }),
}));

describe("stoppedMessage", () => {
  it("keeps the partial stream text and appends the stopped marker", () => {
    expect(stoppedMessage("Half an answer", "Turn stopped.")).toBe(
      "Half an answer\n\nTurn stopped.",
    );
  });

  it("uses only the marker when nothing had streamed yet", () => {
    expect(stoppedMessage("", "Turn stopped.")).toBe("Turn stopped.");
    expect(stoppedMessage(undefined, "Turn stopped.")).toBe("Turn stopped.");
    expect(stoppedMessage("   \n ", "Turn stopped.")).toBe("Turn stopped.");
  });
});

describe("ProjectSession.undoLastImplementation", () => {
  it("is a silent no-op when no checkpoint exists", async () => {
    const { deps } = mockDeps(mockSettings());
    const session = lightweightSession(deps, tmpDir);
    const state = await session.undoLastImplementation();
    expect(state.agent.phase).toBe("idle");
    expect(internals(session).checkpoints.size).toBe(0);
  });

  it("says code was not rolled back when the requested version has no checkpoint", async () => {
    const { deps } = mockDeps(mockSettings());
    const session = lightweightSession(deps, tmpDir);
    const state = await session.undoLastImplementation("v-missing");
    expect(state.agent.phase).toBe("idle");
    const notice = state.messages.find((message) => message.role === "system");
    expect(notice?.content).toMatch(/not rolled back|没有回滚/i);
  });

  it("restores the checkpoint when one exists for the version", async () => {
    const { deps } = mockDeps(mockSettings());
    const session = lightweightSession(deps, tmpDir);
    internals(session).checkpoints.set("v1", {
      hash: "abc12345deadbeef",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    internals(session).lastCheckpointVersionId = "v1";
    const state = await session.undoLastImplementation("v1");
    const restored = state.messages.find(
      (message) => message.role === "system" && message.kind === "text",
    );
    expect(restored?.content).toContain("Restored");
    expect(restored?.content).toContain("abc12345dead");
    expect(internals(session).checkpoints.has("v1")).toBe(false);
    expect(state.agent.phase).toBe("idle");
  });
});

describe("ProjectSession.reacceptImplementation guard", () => {
  it("refuses an acceptance-only re-run without retained staging", async () => {
    const { deps } = mockDeps(mockSettings());
    const session = lightweightSession(deps, tmpDir);
    internals(session).proposal = { id: "v1", status: "approved" };
    await expect(session.reacceptImplementation("v1")).rejects.toThrow(/No retained staged edits/);
  });

  it("refuses when the retained failure was not an acceptance-call failure", async () => {
    const { deps } = mockDeps(mockSettings());
    const session = lightweightSession(deps, tmpDir);
    internals(session).proposal = { id: "v1", status: "approved" };
    internals(session).retainedImplementations.set("v1", {
      versionId: "v1",
      stage: "acceptance",
      reason: "criterion not met",
      projectChecks: [],
      edits: [{ path: "src/a.ts", content: "x", originalExists: true, originalContent: "y" }],
      summary: "",
      notes: [],
      warnings: [],
      reacceptOnly: false,
      retainedAt: new Date().toISOString(),
    });
    await expect(session.reacceptImplementation("v1")).rejects.toThrow(/No retained staged edits/);
  });
});

describe("ProjectSession operation mutual exclusion (mid-change 14)", () => {
  it("refuses conflicting entries while an implementation runs, leaving it untouched", async () => {
    const { deps } = mockDeps(mockSettings());
    const session = lightweightSession(deps, tmpDir);
    const inner = internals(session);
    inner.scanStatus.firstScanComplete = true;
    const message = inner.addMessage("user", "text", "Do the thing");
    const running = inner.operations.tryAcquire("implement");
    expect(running).not.toBeNull();

    await expect(session.scan()).rejects.toThrow(/Cannot start a scan while an implementation/);
    await expect(session.retrySemantic()).rejects.toThrow(/while an implementation is running/);
    await expect(session.mergeIntent()).rejects.toThrow(/while an implementation is running/);
    await expect(session.sendMessage("another turn")).rejects.toThrow(
      /while an implementation is running/,
    );
    await expect(session.retryImplementation("v1")).rejects.toThrow(
      /while an implementation is running/,
    );
    await expect(session.reacceptImplementation("v1")).rejects.toThrow(
      /while an implementation is running/,
    );
    await expect(session.undoLastImplementation()).rejects.toThrow(
      /while an implementation is running/,
    );
    await expect(session.approveProposal("v1")).rejects.toThrow(
      /while an implementation is running/,
    );
    expect(() => session.deleteMessage(message.id)).toThrow(/while an implementation is running/);

    // The running operation was never aborted or displaced by the refusals.
    expect(running?.signal.aborted).toBe(false);
    expect(inner.operations.current?.kind).toBe("implement");
    expect(inner.messages).toHaveLength(1);
    running?.release();
  });

  it("cancelAgent exposes a cancelling state and repeat presses are no-ops", () => {
    const { deps, events } = mockDeps(mockSettings());
    const session = lightweightSession(deps, tmpDir);
    const inner = internals(session);
    const running = inner.operations.tryAcquire("implement");
    inner.agentStatus = { phase: "implementing", message: "working" };

    session.cancelAgent();
    expect(running?.signal.aborted).toBe(true);
    expect(session.getState().agent.cancelling).toBe(true);
    const eventCount = events.length;
    session.cancelAgent();
    // No second state blast for a repeat Stop press.
    expect(events.length).toBe(eventCount);

    running?.release();
    expect(session.getState().agent.cancelling).toBe(false);
  });

  it("close() seals emit: no events leave a closed session", () => {
    const { deps, events } = mockDeps(mockSettings());
    const session = lightweightSession(deps, tmpDir);
    const inner = internals(session);
    inner.emitState();
    expect(events.length).toBeGreaterThan(0);
    const stamped = events[events.length - 1] as { projectRoot?: string; seq?: number };
    expect(stamped.projectRoot).toBe(tmpDir);
    expect(stamped.seq).toBeGreaterThan(0);

    session.close();
    const countAtClose = events.length;
    inner.emitState();
    inner.emitState();
    expect(events.length).toBe(countAtClose);
  });

  it("committed cancellation copy says landed + WAL state, never plain cancelled", () => {
    expect(committedCancellationKey(false)).toBe("session.implementationCommittedCancelled");
    expect(committedCancellationKey(true)).toBe("session.implementationCommittedWalRecorded");
    const zh = translate("zh", committedCancellationKey(false), { count: 2 });
    expect(zh).toContain("已经落盘");
    expect(zh).toContain("WAL");
    expect(zh).not.toBe(translate("zh", "session.implementationCancelled"));
    const en = translate("en", committedCancellationKey(true), { count: 1 });
    expect(en).toContain("landed on disk");
    expect(en).toContain("WAL");
  });
});

describe("compaction + proposal persistence (mid-change 15/16)", () => {
  function readySession(providerOverrides: Record<string, unknown> = {}): ProjectSession {
    const provider = {
      kind: "openai-compatible",
      baseUrl: "https://provider.test/v1",
      model: "test-model",
      hasApiKey: true,
      contextWindow: 8_000,
      compactionRatio: 0.8,
      compactionMode: "trim",
      ...providerOverrides,
    } as AppSettings["provider"];
    const { deps } = mockDeps(mockSettings(provider));
    const session = lightweightSession(deps, tmpDir);
    const inner = internals(session);
    inner.scanStatus.firstScanComplete = true;
    inner.scanResult = {};
    inner.rag = {
      plan: () => ({ summary: "", candidates: [], query: "", createdAt: "" }),
      vectorizerStatus: () => ({ vectorizer: "feature-hash", degraded: true, reason: "missing" }),
    };
    inner.skills = { promptFor: () => "" };
    return session;
  }

  function planDraft(title: string, nodeName: string): unknown {
    return {
      kind: "plan",
      title,
      goal: `${title} goal`,
      tasks: [{ title: `Wire ${title}`, acceptance: ["it works"], files: ["src/a.ts"] }],
      nodeIntents: [],
      ops: [
        {
          op: "node.add",
          node: {
            level: "L0",
            kind: "module",
            parentId: null,
            name: nodeName,
            path: "src",
            file: "src/a.ts",
            symbol: "",
            responsibility: "test module",
          },
        },
      ],
      reuseQuery: "",
      assistantMessage: `Plan: ${title}`,
    };
  }

  function seedLongHistory(session: ProjectSession, marker = "earliest-decision"): void {
    const inner = internals(session);
    inner.addMessage("user", "text", "继续");
    inner.addMessage("assistant", "text", `${"a".repeat(3_000)} ${marker}`);
    for (let turn = 1; turn <= 10; turn += 1) {
      inner.addMessage("user", "text", `turn ${turn} ${"u".repeat(1_200)}`);
      inner.addMessage("assistant", "text", `answer ${turn} ${"b".repeat(1_200)}`);
    }
    inner.addMessage("user", "text", "继续");
    inner.addMessage("assistant", "text", "recent answer");
  }

  it(
    "persists the summary with the chat and deletes compacted turns by id",
    async () => {
      plannerMock.plan.mockReset();
      plannerMock.plan.mockResolvedValue({
        kind: "chat",
        title: "ok",
        goal: "",
        tasks: [],
        nodeIntents: [],
        ops: [],
        reuseQuery: "",
        assistantMessage: "ok",
      });
      const session = readySession();
      seedLongHistory(session);

      await session.sendMessage("next request please");

      const inner = internals(session);
      // The recent identical "继续" survives: deletion is by id, not content.
      expect(inner.messages.filter((message) => message.content === "继续")).toHaveLength(1);
      expect(inner.conversationSummary).toContain("earliest-decision");
      expect(inner.compactionCount).toBe(1);

      // Restart: history AND summary both come back from chat.json.
      const raw = JSON.parse(readFileSync(join(tmpDir, ".jin", "cache", "chat.json"), "utf8")) as {
        version: number;
        conversationSummary: string;
      };
      expect(raw.version).toBe(2);
      expect(raw.conversationSummary).toContain("earliest-decision");
      const restarted = readySession();
      const loaded = internals(restarted).loadChat();
      expect(loaded.conversationSummary).toContain("earliest-decision");
      expect(loaded.compactionCount).toBe(1);
      expect(loaded.messages.some((message) => message.content === "继续")).toBe(true);
    },
    MULTI_SESSION_TEST_TIMEOUT_MS,
  );

  it("second compaction merges the previous summary instead of overwriting it", async () => {
    plannerMock.plan.mockReset();
    plannerMock.plan.mockResolvedValue({
      kind: "chat",
      title: "ok",
      goal: "",
      tasks: [],
      nodeIntents: [],
      ops: [],
      reuseQuery: "",
      assistantMessage: "ok",
    });
    const session = readySession();
    const inner = internals(session);
    inner.conversationSummary = "EARLIEST-DECISION-XYZ: use SQLite";
    inner.compactionCount = 1;
    seedLongHistory(session, "second-wave-marker");

    await session.sendMessage("another request");

    expect(inner.conversationSummary).toContain("EARLIEST-DECISION-XYZ");
    expect(inner.conversationSummary).toContain("second-wave-marker");
    expect(inner.compactionCount).toBe(2);
  });

  it("compaction is cancellable after the user message is on screen, deleting nothing", async () => {
    plannerMock.plan.mockReset();
    let summarizeStarted = false;
    compactionMock.summarize = (_config, _older, options) =>
      new Promise<string>((_resolve, reject) => {
        summarizeStarted = true;
        options.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      });
    try {
      const session = readySession({ compactionMode: "llm" });
      seedLongHistory(session);
      const inner = internals(session);
      const beforeIds = inner.messages.map((message) => message.id);

      const pending = session.sendMessage("please compact then plan");
      // User message is visible while compaction is still running.
      for (let i = 0; i < 50 && !summarizeStarted; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      expect(summarizeStarted).toBe(true);
      expect(inner.messages.some((message) => message.content === "please compact then plan")).toBe(
        true,
      );

      session.cancelAgent();
      const state = await pending;

      // Nothing compacted away, no summary written, planner never ran.
      for (const id of beforeIds) {
        expect(inner.messages.some((message) => message.id === id)).toBe(true);
      }
      expect(inner.conversationSummary).toBe("");
      expect(inner.compactionCount).toBe(0);
      expect(plannerMock.plan).not.toHaveBeenCalled();
      expect(state.agent.phase).toBe("idle");
      expect(
        inner.messages.some((message) => message.content.includes("Compaction cancelled")),
      ).toBe(true);
    } finally {
      compactionMock.summarize = null;
    }
  });

  it("context usage口径 matches the backend compaction threshold", () => {
    const session = readySession({ contextWindow: 128_000, compactionRatio: 0.8 });
    const inner = internals(session);
    inner.addMessage("user", "text", "hello context");
    const context = session.getState().context;
    // 45% of 128k*0.8 — the value compaction actually triggers at, not 80%.
    expect(context.compactionThresholdTokens).toBe(46_080);
    expect(context.conversationTokens).toBeGreaterThan(0);
    expect(context.compacted).toBe(false);
    inner.conversationSummary = "summary";
    inner.compactionCount = 2;
    const after = session.getState().context;
    expect(after.compacted).toBe(true);
    expect(after.compactionCount).toBe(2);
  });

  it("parseChatCache reads the legacy array format and the new object format", () => {
    const legacy = parseChatCache(
      JSON.stringify([{ id: "1", role: "user", kind: "text", content: "hi", createdAt: "x" }]),
    );
    expect(legacy.messages).toHaveLength(1);
    expect(legacy.conversationSummary).toBe("");
    const current = parseChatCache(
      JSON.stringify({ version: 2, messages: [], conversationSummary: "s", compactionCount: 3 }),
    );
    expect(current.conversationSummary).toBe("s");
    expect(current.compactionCount).toBe(3);
    expect(parseChatCache("{broken").messages).toEqual([]);
  });

  it("parseChatCache keeps structured tool events/reasoning and tolerates legacy messages", () => {
    const parsed = parseChatCache(
      JSON.stringify({
        version: 2,
        messages: [
          { id: "old", role: "assistant", kind: "text", content: "legacy", createdAt: "x" },
          {
            id: "new",
            role: "assistant",
            kind: "implementation",
            content: "done",
            createdAt: "x",
            toolEvents: [
              {
                id: "e1",
                tool: "run_shell",
                worker: "[1/2] A",
                status: "success",
                argsPreview: "pnpm test",
                resultText: "all green",
                startedAt: "2026-12-21T00:00:00.000Z",
                endedAt: "2026-12-21T00:00:02.000Z",
                durationMs: 2000,
              },
              { id: "bad", tool: "x", status: "nope", startedAt: "x" },
            ],
            reasoning: "thought about it",
            reasoningMs: 1500,
          },
          {
            id: "junk",
            role: "assistant",
            kind: "text",
            content: "junk fields",
            createdAt: "x",
            toolEvents: "not-an-array",
            reasoning: 42,
            reasoningMs: -5,
          },
        ],
      }),
    );
    expect(parsed.messages).toHaveLength(3);
    expect(parsed.messages[0]?.toolEvents).toBeUndefined();
    expect(parsed.messages[0]?.reasoning).toBeUndefined();
    expect(parsed.messages[1]?.toolEvents).toHaveLength(1);
    expect(parsed.messages[1]?.toolEvents?.[0]).toMatchObject({
      tool: "run_shell",
      worker: "[1/2] A",
      durationMs: 2000,
    });
    expect(parsed.messages[1]?.reasoning).toBe("thought about it");
    expect(parsed.messages[1]?.reasoningMs).toBe(1500);
    expect(parsed.messages[2]?.toolEvents).toBeUndefined();
    expect(parsed.messages[2]?.reasoning).toBeUndefined();
    expect(parsed.messages[2]?.reasoningMs).toBeUndefined();
  });

  it("parseChatCache keeps a valid acceptance report, drops a malformed one, tolerates legacy", () => {
    const report = {
      version: 1,
      outcome: "fail",
      failureStage: "project-checks",
      gates: [
        {
          id: "assertions",
          status: "fail",
          authority: "deterministic",
          hardFailure: true,
          checks: [{ name: "assertion: grep TODO", status: "fail", detail: "no match" }],
          passed: 0,
          failed: 1,
          skipped: 0,
        },
        { id: "bogus-gate", status: "pass", checks: [] },
      ],
      intercepts: [],
      otherChecks: [],
      ledger: {
        committed: false,
        fileCount: 1,
        files: ["src/a.ts"],
        addedLines: 2,
        deletedLines: 1,
        tokens: null,
        durationMs: 900,
      },
    };
    const parsed = parseChatCache(
      JSON.stringify({
        version: 2,
        messages: [
          {
            id: "old",
            role: "assistant",
            kind: "implementation",
            content: "legacy",
            details: "check lines",
            createdAt: "x",
          },
          {
            id: "new",
            role: "assistant",
            kind: "error",
            content: "failed",
            details: "evidence",
            createdAt: "x",
            acceptanceReport: report,
          },
          {
            id: "junk",
            role: "assistant",
            kind: "error",
            content: "junk report",
            details: "still here",
            createdAt: "x",
            acceptanceReport: { version: 99, gates: "nope" },
          },
        ],
      }),
    );
    expect(parsed.messages).toHaveLength(3);
    expect(parsed.messages[0]?.acceptanceReport).toBeUndefined();
    expect(parsed.messages[0]?.details).toBe("check lines");
    expect(parsed.messages[1]?.acceptanceReport?.gates).toHaveLength(1);
    expect(parsed.messages[1]?.acceptanceReport?.gates[0]?.hardFailure).toBe(true);
    expect(parsed.messages[1]?.acceptanceReport?.ledger.tokens).toBeNull();
    expect(parsed.messages[2]?.acceptanceReport).toBeUndefined();
    expect(parsed.messages[2]?.details).toBe("still here");
  });

  async function sessionWithProposal(): Promise<{ session: ProjectSession; proposalId: string }> {
    mkdirSync(join(tmpDir, "src"), { recursive: true });
    writeFileSync(join(tmpDir, "src", "a.ts"), "export const a = 1;\n", "utf8");
    plannerMock.plan.mockReset();
    plannerMock.plan.mockResolvedValue(planDraft("Add reset", "ResetModule"));
    const session = readySession({ contextWindow: 128_000 });
    const state = await session.sendMessage("add a reset button");
    expect(state.proposal?.status).toBe("in_review");
    return { session, proposalId: state.proposal?.id as string };
  }

  it(
    "persists the pending proposal and restores it after restart, validating baseHash",
    async () => {
      const { proposalId } = await sessionWithProposal();
      const proposalFile = join(tmpDir, ".jin", "cache", "proposal.json");
      expect(existsSync(proposalFile)).toBe(true);

      const restarted = readySession({ contextWindow: 128_000 });
      const restored = internals(restarted).loadPersistedProposal();
      expect(restored?.id).toBe(proposalId);
      expect(restored?.status).toBe("in_review");
      expect(restarted.getState().proposal?.id).toBe(proposalId);

      // Architecture moved while away: restore as stale, never silently approvable.
      const envelope = JSON.parse(readFileSync(proposalFile, "utf8")) as {
        proposal: { baseHash: string };
      };
      envelope.proposal.baseHash = "moved-architecture";
      writeFileSync(proposalFile, JSON.stringify(envelope), "utf8");
      const staleSession = readySession({ contextWindow: 128_000 });
      const stale = internals(staleSession).loadPersistedProposal();
      expect(stale?.status).toBe("stale");
      expect(staleSession.getState().proposal?.staleReason).toBe("architecture");

      // Already decided in the WAL: the lingering cache file is discarded.
      const decidedSession = readySession({ contextWindow: 128_000 });
      internals(decidedSession).snapshot.versions[proposalId] = { status: "rejected" };
      expect(internals(decidedSession).loadPersistedProposal()).toBeNull();
      expect(existsSync(proposalFile)).toBe(false);
    },
    MULTI_SESSION_TEST_TIMEOUT_MS,
  );

  it("detects code drift at approval, marks stale, and guards scan/send overwrites", async () => {
    const { session, proposalId } = await sessionWithProposal();
    writeFileSync(join(tmpDir, "src", "a.ts"), "export const a = 2; // hand edit\n", "utf8");

    await expect(session.approveProposal(proposalId)).rejects.toThrow(
      /Source code changed during review/,
    );
    const inner = internals(session);
    expect(inner.proposal?.status).toBe("stale");
    expect(inner.proposal?.staleReason).toBe("code");
    expect(inner.proposal?.driftedPaths).toEqual(["src/a.ts"]);
    const envelope = JSON.parse(
      readFileSync(join(tmpDir, ".jin", "cache", "proposal.json"), "utf8"),
    ) as { proposal: { status: string } };
    expect(envelope.proposal.status).toBe("stale");

    // Neither a menu scan nor a fresh chat turn may silently overwrite it.
    await expect(session.scan()).rejects.toThrow(/before rescanning/);
    await expect(session.sendMessage("something else")).rejects.toThrow(
      /Approve or reject the current proposal/,
    );
    await expect(session.mergeIntent()).rejects.toThrow(/before drafting a merge intent/);
    (session as unknown as { pendingSemanticUnrefined: unknown }).pendingSemanticUnrefined = {
      files: [{}],
      modules: [],
    };
    await expect(session.retrySemantic()).rejects.toThrow(/before rescanning/);
    expect(inner.proposal?.id).toBe(proposalId);
  });

  it("stale re-plan carries the original plan structure into the planner prompt", async () => {
    const { session, proposalId } = await sessionWithProposal();
    writeFileSync(join(tmpDir, "src", "a.ts"), "export const a = 2; // hand edit\n", "utf8");
    await expect(session.approveProposal(proposalId)).rejects.toThrow(/stale/);

    const captured: Array<{ request: string; history: Array<{ content: string }> }> = [];
    plannerMock.plan.mockReset();
    plannerMock.plan.mockImplementation(
      async (
        _config: unknown,
        request: string,
        context: { history: Array<{ content: string }> },
      ) => {
        captured.push({ request, history: context.history });
        return planDraft("Add reset v2", "ResetModuleV2");
      },
    );

    const state = await session.replanStaleProposal(proposalId, "keep it minimal");

    expect(state.proposal?.status).toBe("in_review");
    expect(state.proposal?.id).not.toBe(proposalId);
    expect(captured).toHaveLength(1);
    expect(captured[0]?.request).toBe("add a reset button");
    const historyText = (captured[0]?.history ?? []).map((message) => message.content).join("\n");
    expect(historyText).toContain("Add reset");
    expect(historyText).toContain("Wire Add reset");
    expect(historyText).toContain("it works");
    expect(historyText).toContain("src/a.ts");
    expect(historyText).toContain("keep it minimal");
    // The stale version was retired in the WAL as rejected/superseded.
    expect(internals(session).snapshot.versions[proposalId]?.status).toBe("rejected");
    // The fresh proposal is the persisted one now.
    const envelope = JSON.parse(
      readFileSync(join(tmpDir, ".jin", "cache", "proposal.json"), "utf8"),
    ) as { proposal: { id: string; status: string } };
    expect(envelope.proposal.id).toBe(state.proposal?.id);
    expect(envelope.proposal.status).toBe("in_review");
  });

  it("request changes revises incrementally and supersedes the original in the WAL", async () => {
    const { session, proposalId } = await sessionWithProposal();
    const captured: Array<{ request: string; history: Array<{ content: string }> }> = [];
    plannerMock.plan.mockReset();
    plannerMock.plan.mockImplementation(
      async (
        _config: unknown,
        request: string,
        context: { history: Array<{ content: string }> },
      ) => {
        captured.push({ request, history: context.history });
        return planDraft("Add reset revised", "ResetModuleRevised");
      },
    );

    const feedback = "do not touch src/b.ts; make the test an integration test";
    const state = await session.requestProposalChanges(proposalId, feedback);

    // A fresh proposal replaces the original for review.
    expect(state.proposal?.status).toBe("in_review");
    expect(state.proposal?.id).not.toBe(proposalId);
    // The planner got the original request plus the original plan structure
    // and the feedback, with keep-unmentioned-parts instructions — not a
    // blank-slate regeneration.
    expect(captured).toHaveLength(1);
    expect(captured[0]?.request).toBe("add a reset button");
    const historyText = (captured[0]?.history ?? []).map((message) => message.content).join("\n");
    expect(historyText).toContain("Add reset");
    expect(historyText).toContain("Wire Add reset");
    expect(historyText).toContain("it works");
    expect(historyText).toContain("src/a.ts");
    expect(historyText).toContain(feedback);
    expect(historyText).toContain("keep every part the feedback does not mention");
    // The original was retired only once the revision existed, recorded
    // rejected/superseded in the WAL with the feedback as the note.
    expect(internals(session).snapshot.versions[proposalId]?.status).toBe("rejected");
    const wal = readFileSync(join(tmpDir, ".jin", "wal.jsonl"), "utf8");
    expect(wal).toContain("Superseded by a revised proposal after requested changes");
    expect(wal).toContain(feedback);
    // Chat shows the feedback turn and that the old proposal was superseded.
    expect(
      state.messages.some(
        (message) => message.role === "user" && message.content.includes(feedback),
      ),
    ).toBe(true);
    expect(
      state.messages.some((message) => message.content.includes("was superseded by the revised")),
    ).toBe(true);
    // The revised proposal is the persisted pending one now.
    const envelope = JSON.parse(
      readFileSync(join(tmpDir, ".jin", "cache", "proposal.json"), "utf8"),
    ) as { proposal: { id: string; status: string } };
    expect(envelope.proposal.id).toBe(state.proposal?.id);
    expect(envelope.proposal.status).toBe("in_review");
    // Review can show what moved vs the previous proposal (big-change 19).
    expect(state.proposal?.revisionDiff?.previousTitle).toBe("Add reset");
    expect(state.proposal?.revisionDiff?.feedback).toBe(feedback);
    expect(state.proposal?.revisionDiff?.titleChanged).toBe(true);
  });

  it("a revision degrading to chat keeps the original proposal, unretired", async () => {
    const { session, proposalId } = await sessionWithProposal();
    plannerMock.plan.mockReset();
    plannerMock.plan.mockResolvedValue({
      kind: "chat",
      title: "hmm",
      goal: "",
      tasks: [],
      nodeIntents: [],
      ops: [],
      reuseQuery: "",
      assistantMessage: "which file should I avoid?",
    });

    const state = await session.requestProposalChanges(proposalId, "do not touch src/b.ts");

    expect(state.proposal?.id).toBe(proposalId);
    expect(state.proposal?.status).toBe("in_review");
    expect(
      state.messages.some((message) => message.content.includes("original proposal was kept")),
    ).toBe(true);
    // No rejected version was written for a revision that did not land.
    expect(internals(session).snapshot.versions[proposalId]?.status).not.toBe("rejected");
    const envelope = JSON.parse(
      readFileSync(join(tmpDir, ".jin", "cache", "proposal.json"), "utf8"),
    ) as { proposal: { id: string } };
    expect(envelope.proposal.id).toBe(proposalId);
  });

  it("cancelling a revision keeps the original proposal for review", async () => {
    const { session, proposalId } = await sessionWithProposal();
    let plannerStarted = false;
    plannerMock.plan.mockReset();
    plannerMock.plan.mockImplementation(
      (_config: unknown, _request: string, context: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          plannerStarted = true;
          context.signal.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    );

    const pending = session.requestProposalChanges(proposalId, "smaller scope please");
    for (let i = 0; i < 50 && !plannerStarted; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(plannerStarted).toBe(true);
    session.cancelAgent();
    const state = await pending;

    expect(state.proposal?.id).toBe(proposalId);
    expect(state.proposal?.status).toBe("in_review");
    expect(internals(session).snapshot.versions[proposalId]?.status).not.toBe("rejected");
  });

  it("a rejection note rides into the next planning turn as structured context", async () => {
    const { session, proposalId } = await sessionWithProposal();
    const reason = "REJECT-REASON-XYZ: never touch src/a.ts, split the task instead";
    await session.rejectProposal(proposalId, reason);

    // Persisted with the chat, so reject → restart → re-describe keeps it.
    const cacheAfterReject = JSON.parse(
      readFileSync(join(tmpDir, ".jin", "cache", "chat.json"), "utf8"),
    ) as { pendingPlanFeedback: string };
    expect(cacheAfterReject.pendingPlanFeedback).toContain(reason);
    expect(cacheAfterReject.pendingPlanFeedback).toContain("Add reset");

    const captured: Array<{ history: Array<{ content: string }> }> = [];
    plannerMock.plan.mockReset();
    plannerMock.plan.mockImplementation(
      async (
        _config: unknown,
        _request: string,
        context: { history: Array<{ content: string }> },
      ) => {
        captured.push({ history: context.history });
        return planDraft("Add reset v2", "ResetModuleV2");
      },
    );
    const state = await session.sendMessage("add a reset button, differently");
    expect(state.proposal?.status).toBe("in_review");
    const historyText = (captured[0]?.history ?? []).map((message) => message.content).join("\n");
    // Rejected plan structure + reason, explicitly not to regenerate it.
    expect(historyText).toContain("Rejection reason (user feedback");
    expect(historyText).toContain(reason);
    expect(historyText).toContain("Wire Add reset");
    expect(historyText).toContain("Do not regenerate the same plan");
    // Consumed once a fresh proposal landed.
    expect(internals(session).pendingPlanFeedback).toBe("");
    const cacheAfterPlan = JSON.parse(
      readFileSync(join(tmpDir, ".jin", "cache", "chat.json"), "utf8"),
    ) as { pendingPlanFeedback: string };
    expect(cacheAfterPlan.pendingPlanFeedback).toBe("");

    // A later rejection without a note does not resurrect the old reason.
    await session.rejectProposal(state.proposal?.id as string);
    captured.length = 0;
    plannerMock.plan.mockReset();
    plannerMock.plan.mockImplementation(
      async (
        _config: unknown,
        _request: string,
        context: { history: Array<{ content: string }> },
      ) => {
        captured.push({ history: context.history });
        return planDraft("Add reset v3", "ResetModuleV3");
      },
    );
    await session.sendMessage("add a reset button, third try");
    const thirdHistory = (captured[0]?.history ?? []).map((message) => message.content).join("\n");
    expect(thirdHistory).not.toContain("Rejection reason (user feedback");
  });

  it("request changes is refused while implementing or without feedback", async () => {
    const { session, proposalId } = await sessionWithProposal();
    const inner = internals(session);

    const running = inner.operations.tryAcquire("implement");
    expect(running).not.toBeNull();
    await expect(session.requestProposalChanges(proposalId, "change it")).rejects.toThrow(
      /while an implementation is running/,
    );
    expect(running?.signal.aborted).toBe(false);
    expect(inner.proposal?.id).toBe(proposalId);
    running?.release();

    await expect(session.requestProposalChanges(proposalId, "   ")).rejects.toThrow(
      /Write the requested changes first/,
    );
    await expect(session.requestProposalChanges("nope", "change it")).rejects.toThrow(
      /No matching proposal/,
    );
    expect(inner.proposal?.id).toBe(proposalId);
    expect(inner.proposal?.status).toBe("in_review");
  });

  it("request changes revises an architecture-only proposal and stays architecture-only", async () => {
    const { session, proposalId } = await sessionWithProposal();
    const inner = internals(session);
    // Simulate a scan-sync proposal: architecture-only, mode architecture,
    // carrying merge-style resolves to prove they survive the revision.
    if (inner.proposal) {
      inner.proposal.architectureOnly = true;
      inner.proposal.intent!.mode = "architecture";
      inner.proposal.intent!.resolves = ["01ARZ3NDEKTSV4RRFFQ69G5FAV"];
    }
    const captured: Array<{ history: Array<{ content: string }> }> = [];
    plannerMock.plan.mockReset();
    plannerMock.plan.mockImplementation(
      async (
        _config: unknown,
        _request: string,
        context: { history: Array<{ content: string }> },
      ) => {
        captured.push({ history: context.history });
        return {
          kind: "plan",
          title: "Sync architecture revised",
          goal: "Sync architecture revised goal",
          // No files: the revision stays architecture-only.
          tasks: [
            { title: "Sync modules", acceptance: ["architecture matches feedback"], files: [] },
          ],
          nodeIntents: [],
          ops: [
            {
              op: "node.add",
              node: {
                level: "L0",
                kind: "module",
                parentId: null,
                name: "SyncedModule",
                path: "src",
                file: "src/a.ts",
                symbol: "",
                responsibility: "synced module",
              },
            },
          ],
          reuseQuery: "",
          assistantMessage: "Plan: Sync architecture revised",
        };
      },
    );

    const feedback = "group the synced modules under one domain";
    const state = await session.requestProposalChanges(proposalId, feedback);

    // Fresh proposal replaces the original, still architecture-only, with
    // the revision diff legible and no blocking scope/acceptance warnings.
    expect(state.proposal?.status).toBe("in_review");
    expect(state.proposal?.id).not.toBe(proposalId);
    expect(state.proposal?.architectureOnly).toBe(true);
    expect(state.proposal?.intent.mode).toBe("architecture");
    expect(state.proposal?.intent.resolves).toEqual(["01ARZ3NDEKTSV4RRFFQ69G5FAV"]);
    expect(state.proposal?.revisionDiff?.feedback).toBe(feedback);
    expect((state.proposal?.warnings ?? []).some((warning) => warning.includes("[Blocking]"))).toBe(
      false,
    );
    // The planner was told the previous ops are architecture facts to
    // preserve, not a code plan to regenerate.
    const historyText = (captured[0]?.history ?? []).map((message) => message.content).join("\n");
    expect(historyText).toContain("architecture-only");
    expect(historyText).toContain("Preserve every op");
    expect(historyText).toContain(feedback);
    // Original retired in the WAL only once the revision existed.
    expect(inner.snapshot.versions[proposalId]?.status).toBe("rejected");
    // Approving the revised architecture-only proposal applies the WAL
    // bundle without implementation and without the empty-scope blocker.
    const approved = await session.approveProposal(state.proposal?.id as string);
    expect(approved.proposal?.status).toBe("approved");
    expect(
      approved.messages.some((message) =>
        message.content.includes("no code implementation is needed"),
      ),
    ).toBe(true);
  });

  it("a failed architecture-only revision keeps the original proposal", async () => {
    const { session, proposalId } = await sessionWithProposal();
    const inner = internals(session);
    if (inner.proposal) {
      inner.proposal.architectureOnly = true;
      inner.proposal.intent!.mode = "architecture";
    }
    plannerMock.plan.mockReset();
    plannerMock.plan.mockResolvedValue({
      kind: "chat",
      title: "hmm",
      goal: "",
      tasks: [],
      nodeIntents: [],
      ops: [],
      reuseQuery: "",
      assistantMessage: "which modules should merge?",
    });

    const state = await session.requestProposalChanges(proposalId, "merge the small modules");

    expect(state.proposal?.id).toBe(proposalId);
    expect(state.proposal?.status).toBe("in_review");
    expect(state.proposal?.architectureOnly).toBe(true);
    expect(inner.snapshot.versions[proposalId]?.status).not.toBe("rejected");
  });

  it("revising architecture-only into a code plan re-enables the approval blockers", async () => {
    const { session, proposalId } = await sessionWithProposal();
    const inner = internals(session);
    if (inner.proposal) {
      inner.proposal.architectureOnly = true;
      inner.proposal.intent!.mode = "architecture";
    }
    plannerMock.plan.mockReset();
    plannerMock.plan.mockResolvedValue({
      kind: "plan",
      title: "Now also change code",
      goal: "Now also change code goal",
      // Files authorized but no acceptance: an ordinary code proposal,
      // so the deterministic-dead-loop blocker must apply in full.
      tasks: [{ title: "Edit a", acceptance: [], files: ["src/a.ts"] }],
      nodeIntents: [],
      ops: [
        {
          op: "node.add",
          node: {
            level: "L0",
            kind: "module",
            parentId: null,
            name: "CodeModule",
            path: "src",
            file: "src/a.ts",
            symbol: "",
            responsibility: "code module",
          },
        },
      ],
      reuseQuery: "",
      assistantMessage: "Plan: Now also change code",
    });

    const state = await session.requestProposalChanges(proposalId, "also fix the code in src/a.ts");

    expect(state.proposal?.id).not.toBe(proposalId);
    expect(state.proposal?.architectureOnly).toBe(false);
    expect(state.proposal?.intent.mode).toBe("code");
    expect((state.proposal?.warnings ?? []).some((warning) => warning.includes("[Blocking]"))).toBe(
      true,
    );
    await expect(session.approveProposal(state.proposal?.id as string)).rejects.toThrow(
      /\[Blocking\]/,
    );
    expect(inner.proposal?.status).toBe("in_review");
  });

  it("a failed re-plan keeps the stale proposal for review", async () => {
    const { session, proposalId } = await sessionWithProposal();
    writeFileSync(join(tmpDir, "src", "a.ts"), "export const a = 2;\n", "utf8");
    await expect(session.approveProposal(proposalId)).rejects.toThrow(/stale/);

    plannerMock.plan.mockReset();
    plannerMock.plan.mockResolvedValue({
      kind: "chat",
      title: "hmm",
      goal: "",
      tasks: [],
      nodeIntents: [],
      ops: [],
      reuseQuery: "",
      assistantMessage: "need more info",
    });
    const state = await session.replanStaleProposal(proposalId);
    expect(state.proposal?.id).toBe(proposalId);
    expect(state.proposal?.status).toBe("stale");
    expect(
      state.messages.some((message) => message.content.includes("stale proposal was kept")),
    ).toBe(true);
  });
});

describe("chat images, corrupt cache, truncation (mid-change 18)", () => {
  function readySession(): ProjectSession {
    const provider = {
      kind: "openai-compatible",
      baseUrl: "https://provider.test/v1",
      model: "test-model",
      hasApiKey: true,
      contextWindow: 128_000,
      compactionRatio: 0.8,
      compactionMode: "trim",
    } as AppSettings["provider"];
    const { deps } = mockDeps(mockSettings(provider));
    const session = lightweightSession(deps, tmpDir);
    const inner = internals(session);
    inner.scanStatus.firstScanComplete = true;
    inner.scanResult = {};
    inner.rag = {
      plan: () => ({ summary: "", candidates: [], query: "", createdAt: "" }),
      vectorizerStatus: () => ({ vectorizer: "feature-hash", degraded: true, reason: "missing" }),
    };
    inner.skills = { promptFor: () => "" };
    return session;
  }

  const png = `data:image/png;base64,${Buffer.from("fake-png").toString("base64")}`;

  it("image-only turn is sent, stored as a file ref, not a data URL", async () => {
    plannerMock.plan.mockReset();
    let seenRequest = "";
    let seenImages: Array<{ dataUrl: string }> = [];
    plannerMock.plan.mockImplementation(
      async (
        _config: unknown,
        request: string,
        context: { images?: Array<{ dataUrl: string }> },
      ) => {
        seenRequest = request;
        seenImages = context?.images ?? [];
        return {
          kind: "chat",
          title: "ok",
          goal: "",
          tasks: [],
          nodeIntents: [],
          ops: [],
          reuseQuery: "",
          assistantMessage: "I see a screenshot.",
        };
      },
    );
    const session = readySession();
    const state = await session.sendMessage("", [png]);
    expect(seenRequest).not.toBe("");
    expect(seenImages).toHaveLength(1);
    expect(seenImages[0]?.dataUrl).toMatch(/^data:image\/png/);
    const user = state.messages.find((message) => message.role === "user");
    expect(user?.images?.[0]).toMatch(/^\.jin\/cache\/images\//);
    expect(state.messages.some((m) => m.content.includes("screenshot"))).toBe(true);
    const raw = readFileSync(join(tmpDir, ".jin", "cache", "chat.json"), "utf8");
    expect(raw).not.toContain("data:image");
  });

  it("rejects an image-only turn whose attachments are all invalid, loudly", async () => {
    plannerMock.plan.mockReset();
    const session = readySession();
    await expect(session.sendMessage("", ["data:text/plain;base64,aGk="])).rejects.toThrow(
      /not a readable image|无法读取/,
    );
    expect(plannerMock.plan).not.toHaveBeenCalled();
  });

  it("@file mentions inject real file content into planner context", async () => {
    mkdirSync(join(tmpDir, "src"), { recursive: true });
    writeFileSync(join(tmpDir, "src", "a.ts"), "export const ANSWER = 42;\n", "utf8");
    plannerMock.plan.mockReset();
    let seenHistory = "";
    plannerMock.plan.mockImplementation(
      async (_config: unknown, _request: string, context: { history?: unknown }) => {
        seenHistory = JSON.stringify(context.history ?? "");
        return {
          kind: "chat",
          title: "ok",
          goal: "",
          tasks: [],
          nodeIntents: [],
          ops: [],
          reuseQuery: "",
          assistantMessage: "42",
        };
      },
    );
    const session = readySession();
    await session.sendMessage("what is in @src/a.ts ?");
    expect(seenHistory).toContain("ANSWER = 42");
  });

  it("planner failure keeps the streamed draft in the error bubble", async () => {
    plannerMock.plan.mockReset();
    plannerMock.plan.mockImplementation(
      async (_config: unknown, _request: string, context: { onDelta?: (text: string) => void }) => {
        context.onDelta?.('{"message":"Half-written plan draft"');
        throw new Error("provider exploded");
      },
    );
    const session = readySession();
    const state = await session.sendMessage("do the thing");
    const error = state.messages.find((message) => message.kind === "error");
    expect(error?.content).toContain("Half-written plan draft");
    expect(error?.content).toContain("provider exploded");
  });

  it("corrupt chat.json is backed up and announced, not silently cleared", () => {
    const cacheDir = join(tmpDir, ".jin", "cache");
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(join(cacheDir, "chat.json"), "{not json!!", "utf8");
    const { deps } = mockDeps(mockSettings());
    const session = lightweightSession(deps, tmpDir);
    internals(session).applyLoadedChat(internals(session).loadChat());
    const state = session.getState();
    expect(state.messages.some((m) => /corrupt|损坏/.test(m.content))).toBe(true);
    expect(state.messages.some((m) => m.content.includes(".bak"))).toBe(true);
    const files = readdirSync(cacheDir);
    expect(files.some((name) => name.startsWith("chat.json.corrupt-"))).toBe(true);
    expect(parseChatCache("{broken").corrupt).toBe(true);
  });

  it("legacy data-URL images migrate to files at load", () => {
    const cacheDir = join(tmpDir, ".jin", "cache");
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(
      join(cacheDir, "chat.json"),
      JSON.stringify({
        version: 2,
        messages: [
          {
            id: "1",
            role: "user",
            kind: "text",
            content: "look",
            images: [png],
            createdAt: "2026-01-01T00:00:00Z",
          },
        ],
        conversationSummary: "",
        compactionCount: 0,
      }),
      "utf8",
    );
    const { deps } = mockDeps(mockSettings());
    const session = lightweightSession(deps, tmpDir);
    internals(session).applyLoadedChat(internals(session).loadChat());
    const user = session.getState().messages.find((message) => message.role === "user");
    expect(user?.images?.[0]).toMatch(/^\.jin\/cache\/images\//);
    const raw = readFileSync(join(cacheDir, "chat.json"), "utf8");
    expect(raw).not.toContain("data:image");
    expect(existsSync(join(cacheDir, "chat.json.pre-image-migration.bak"))).toBe(true);
  });

  it("history truncation is counted and exposed for the banner", () => {
    const { deps } = mockDeps(mockSettings());
    const session = lightweightSession(deps, tmpDir);
    const inner = internals(session);
    for (let index = 0; index < 245; index += 1) {
      inner.addMessage("user", "text", `m${index}`);
    }
    expect(inner.messages).toHaveLength(240);
    expect(session.getState().chatTruncatedCount).toBe(5);
  });
});
