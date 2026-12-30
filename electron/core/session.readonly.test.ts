import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { tmpdir } from "node:os";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ProjectSession, parseChatCache } from "./session";
import { removeTempDir, TeardownTracker } from "./session-test-teardown";
import type { SessionDeps } from "./session";
import type { AppSettings, JinEvent } from "../../shared/ipc";
import type { ProviderConfig } from "./agent/provider";

process.env.JIN_QUIET = "1";

const plannerMock = vi.hoisted(() => ({ plan: vi.fn() }));
vi.mock("./agent/llm-planner", () => ({ planWithProvider: plannerMock.plan }));

const ekoMock = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock("./agent/eko-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./agent/eko-runtime")>();
  return { ...actual, runEkoCoder: ekoMock.run };
});

function mockSettings(): unknown {
  const provider = {
    kind: "openai-compatible",
    baseUrl: "https://provider.test/v1",
    model: "test-model",
    hasApiKey: true,
    contextWindow: 128_000,
    compactionRatio: 0.8,
    compactionMode: "trim",
  } as AppSettings["provider"];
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
    providerConfig: (): ProviderConfig =>
      ({
        ...provider,
        apiKey: "test-key",
      }) as ProviderConfig,
  };
}

interface SessionInternals {
  scanStatus: { firstScanComplete: boolean };
  scanResult: unknown;
  rag: unknown;
  skills: unknown;
  snapshot: { versions: Record<string, unknown> };
  proposal: { id: string; status: string } | null;
  messages: Array<{ role: string; kind: string; content: string; mode?: string }>;
}

function internals(session: ProjectSession): SessionInternals {
  return session as unknown as SessionInternals;
}

let tmpDir: string;
const teardown = new TeardownTracker();

beforeEach(() => {
  tmpDir = join(tmpdir(), `jin-readonly-test-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  mkdirSync(join(tmpDir, ".jin"), { recursive: true });
  mkdirSync(join(tmpDir, "src"), { recursive: true });
  writeFileSync(join(tmpDir, "src", "a.ts"), "export const ANSWER = 42;\n", "utf8");
  plannerMock.plan.mockReset();
  ekoMock.run.mockReset();
});

afterEach(() => {
  teardown.closeAll();
  removeTempDir(tmpDir);
});

function readySession(): ProjectSession {
  const events: JinEvent[] = [];
  const deps = {
    settings: mockSettings(),
    recentProjects: () => [],
    emit: (event: JinEvent) => events.push(event),
  } as unknown as SessionDeps;
  const session = teardown.track(ProjectSession.lightweight(deps, tmpDir));
  const inner = internals(session);
  inner.scanStatus.firstScanComplete = true;
  inner.scanResult = {};
  inner.rag = {
    plan: () => ({ summary: "", candidates: [], query: "", createdAt: "" }),
    search: () => [],
    vectorizerStatus: () => ({ vectorizer: "feature-hash", degraded: true, reason: "missing" }),
  };
  inner.skills = { promptFor: () => "" };
  return session;
}

function ekoAnswer(summary: string) {
  return async (input: {
    onText?: (text: string, done: boolean) => void;
    onActivity?: (entry: Record<string, unknown>) => void;
    onUsage?: (usage: { promptTokens: number; completionTokens: number }) => void;
  }) => {
    input.onActivity?.({
      tool: "architecture",
      detail: "a.ts",
      phase: "start",
      params: { query: "a.ts" },
    });
    input.onActivity?.({
      tool: "architecture",
      detail: "facts",
      phase: "result",
      result: { content: [{ type: "text", text: "facts" }] },
    });
    input.onText?.(summary, true);
    input.onUsage?.({ promptTokens: 10, completionTokens: 5 });
    return { edits: [], summary, notes: [], warnings: [], todos: [] };
  };
}

describe("read-only Q&A turns", () => {
  it("answers without planner, proposal, or WAL version; mode lands in history", async () => {
    ekoMock.run.mockImplementation(ekoAnswer("ANSWER is 42 in src/a.ts."));
    const session = readySession();
    const png = `data:image/png;base64,${Buffer.from("fake-png").toString("base64")}`;

    const state = await session.sendMessage("what is in @src/a.ts ?", [png], "readonly");

    expect(plannerMock.plan).not.toHaveBeenCalled();
    expect(state.proposal).toBeNull();
    expect(Object.keys(internals(session).snapshot.versions)).toHaveLength(0);
    expect(existsSync(join(tmpDir, ".jin", "wal.jsonl"))).toBe(false);
    const user = state.messages.find((message) => message.role === "user");
    const assistant = state.messages.find((message) => message.role === "assistant");
    expect(user?.mode).toBe("readonly");
    expect(user?.images?.[0]).toMatch(/^\.jin\/cache\/images\//);
    expect(assistant?.mode).toBe("readonly");
    expect(assistant?.kind).toBe("text");
    expect(assistant?.content).toContain("ANSWER is 42");
    expect(assistant?.toolEvents?.[0]?.tool).toBe("architecture");

    // The runtime is told, explicitly, that this run may not write.
    const input = ekoMock.run.mock.calls[0]?.[0] as {
      readOnly?: boolean;
      allowedPaths?: string[];
      mcpTools?: unknown[];
      task: string;
      images?: Array<{ dataUrl: string }>;
    };
    expect(input.readOnly).toBe(true);
    expect(input.allowedPaths).toEqual([]);
    expect(input.mcpTools ?? []).toEqual([]);
    expect(input.task).toContain("what is in @src/a.ts ?");
    expect(input.task).toContain("ANSWER = 42");
    expect(input.images).toHaveLength(1);

    // Persisted history carries the mode too.
    const raw = JSON.parse(readFileSync(join(tmpDir, ".jin", "cache", "chat.json"), "utf8")) as {
      messages: Array<{ role: string; mode?: string }>;
    };
    expect(raw.messages.find((message) => message.role === "user")?.mode).toBe("readonly");
    expect(raw.messages.find((message) => message.role === "assistant")?.mode).toBe("readonly");
  });

  it("can ask about a pending proposal without disturbing the review", async () => {
    plannerMock.plan.mockResolvedValue({
      kind: "plan",
      title: "Add reset",
      goal: "Add reset goal",
      tasks: [{ title: "Wire Add reset", acceptance: ["it works"], files: ["src/a.ts"] }],
      nodeIntents: [],
      ops: [
        {
          op: "node.add",
          node: {
            level: "L0",
            kind: "module",
            parentId: null,
            name: "ResetModule",
            path: "src",
            file: "src/a.ts",
            symbol: "",
            responsibility: "test module",
          },
        },
      ],
      reuseQuery: "",
      assistantMessage: "Plan: Add reset",
    });
    const session = readySession();
    const planned = await session.sendMessage("add a reset button");
    const proposalId = planned.proposal?.id;
    expect(planned.proposal?.status).toBe("in_review");
    // Change turns stamp their mode explicitly as well.
    expect(planned.messages.find((message) => message.role === "user")?.mode).toBe("change");
    expect(planned.messages.find((message) => message.kind === "proposal")?.mode).toBe("change");
    const versionsBefore = Object.keys(internals(session).snapshot.versions).length;

    ekoMock.run.mockImplementation(ekoAnswer("The proposal adds ResetModule."));
    const state = await session.sendMessage("what does this proposal change?", [], "readonly");

    expect(plannerMock.plan).toHaveBeenCalledTimes(1);
    expect(state.proposal?.id).toBe(proposalId);
    expect(state.proposal?.status).toBe("in_review");
    expect(Object.keys(internals(session).snapshot.versions)).toHaveLength(versionsBefore);
    const input = ekoMock.run.mock.calls[0]?.[0] as { task: string };
    expect(input.task).toContain("Add reset");
  });

  it("reports phase answering (never planning) while the reply streams", async () => {
    const session = readySession();
    const phases: string[] = [];
    ekoMock.run.mockImplementation(
      async (input: { onText?: (text: string, done: boolean) => void }) => {
        phases.push(session.getState().agent.phase);
        input.onText?.("Partial answer", false);
        phases.push(session.getState().agent.phase);
        return { edits: [], summary: "Done.", notes: [], warnings: [], todos: [] };
      },
    );
    const state = await session.sendMessage("why is it like this?", [], "readonly");
    expect(phases).toEqual(["answering", "answering"]);
    expect(state.agent.phase).toBe("idle");
  });

  it("system prompt keeps Jin's identity; read-only is the mode, not the agent", async () => {
    ekoMock.run.mockImplementation(ekoAnswer("你好！"));
    const session = readySession();
    await session.sendMessage("你好", [], "readonly");
    const input = ekoMock.run.mock.calls[0]?.[0] as { system: string };
    expect(input.system).toContain("You are Jin, an architecture-oriented coding agent");
    expect(input.system).toContain("currently in read-only Q&A mode");
    expect(input.system).toContain("never describe yourself as a read-only Q&A agent");
    expect(input.system).toContain("Do not recite the mode restrictions");
    expect(input.system).not.toContain("You are Jin answering a read-only question");
  });

  it("failure lands as a readonly error message, still no proposal", async () => {
    ekoMock.run.mockRejectedValue(new Error("provider exploded"));
    const session = readySession();
    const state = await session.sendMessage("why is it like this?", [], "readonly");
    const error = state.messages.find((message) => message.kind === "error");
    expect(error?.mode).toBe("readonly");
    expect(error?.content).toContain("provider exploded");
    expect(state.proposal).toBeNull();
    expect(state.agent.phase).toBe("error");
  });

  it("stop keeps the partial readonly answer and settles idle", async () => {
    ekoMock.run.mockImplementation(
      (input: { signal: AbortSignal; onText?: (text: string, done: boolean) => void }) =>
        new Promise((_resolve, reject) => {
          input.onText?.("Partial answer", false);
          input.signal.addEventListener("abort", () => reject(new Error("cancelled")));
        }),
    );
    const session = readySession();
    const pending = session.sendMessage("explain everything", [], "readonly");
    for (let i = 0; i < 50 && ekoMock.run.mock.calls.length === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    session.cancelAgent();
    const state = await pending;
    const assistant = state.messages.find((message) => message.role === "assistant");
    expect(assistant?.mode).toBe("readonly");
    expect(assistant?.content).toContain("Partial answer");
    expect(state.agent.phase).toBe("idle");
    expect(state.proposal).toBeNull();
  });

  it("step-budget exhaustion never surfaces Eko's literal Unfinished", async () => {
    ekoMock.run.mockImplementation(ekoAnswer("Unfinished"));
    const session = readySession();
    const state = await session.sendMessage("explain everything", [], "readonly");
    const assistant = state.messages.find((message) => message.role === "assistant");
    expect(assistant?.content).not.toBe("Unfinished");
    expect(assistant?.content).toMatch(/step|步数/i);
  });

  it("refuses before the first scan completes, like change turns", async () => {
    const session = readySession();
    internals(session).scanStatus.firstScanComplete = false;
    await expect(session.sendMessage("hello?", [], "readonly")).rejects.toThrow(/first scan/i);
    expect(ekoMock.run).not.toHaveBeenCalled();
  });

  it("parseChatCache keeps a valid mode and degrades legacy/invalid ones", () => {
    const parsed = parseChatCache(
      JSON.stringify({
        version: 2,
        messages: [
          { id: "old", role: "user", kind: "text", content: "legacy", createdAt: "x" },
          {
            id: "ro",
            role: "assistant",
            kind: "text",
            content: "answer",
            createdAt: "x",
            mode: "readonly",
          },
          {
            id: "bad",
            role: "user",
            kind: "text",
            content: "junk mode",
            createdAt: "x",
            mode: "yolo",
          },
        ],
      }),
    );
    expect(parsed.messages[0]?.mode).toBeUndefined();
    expect(parsed.messages[1]?.mode).toBe("readonly");
    expect(parsed.messages[2]?.mode).toBeUndefined();
  });
});
