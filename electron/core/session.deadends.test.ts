import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { ProjectSession, type SessionDeps } from "./session";
import { removeTempDir, TeardownTracker } from "./session-test-teardown";

process.env.JIN_QUIET = "1";

// Session construction opens the SQLite index and loads WAL/chat; under
// full-suite parallel load single cases already took 1.4-3.1s against the
// 5s default, so give this file a per-test timeout sized to that work.
const SESSION_TEST_TIMEOUT_MS = 15_000;

let tmpDir: string;
const teardown = new TeardownTracker();

beforeEach(() => {
  tmpDir = join(tmpdir(), `jin-deadends-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  mkdirSync(join(tmpDir, ".jin", "cache"), { recursive: true });
  mkdirSync(join(tmpDir, "src"), { recursive: true });
  writeFileSync(join(tmpDir, "src", "index.ts"), "export const x = 1;\n", "utf8");
});

afterEach(() => {
  teardown.closeAll();
  if (existsSync(tmpDir)) removeTempDir(tmpDir);
  vi.restoreAllMocks();
});

function makeSession(): ProjectSession {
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
  return teardown.track(new ProjectSession(tmpDir, deps));
}

describe("dead-end audit batch 2 (session level)", () => {
  it(
    "corrupt index.db: project opens, bad file preserved, user told in chat",
    () => {
      writeFileSync(join(tmpDir, ".jin", "cache", "index.db"), "garbage", "utf8");
      const session = makeSession();
      try {
        const state = session.getState();
        const text = state.messages.map((message) => message.content).join("\n");
        expect(text).toMatch(/index\.db.*corrupt|corrupt.*index/i);
        expect(text).toContain("index.db.corrupt-");
        expect(state.project?.root).toBe(tmpDir);
      } finally {
        session.close();
      }
    },
    SESSION_TEST_TIMEOUT_MS,
  );

  it(
    "project mcp.json null entry: opens, warning in tools state, valid server listed",
    () => {
      writeFileSync(
        join(tmpDir, ".jin", "mcp.json"),
        JSON.stringify({ mcpServers: { broken: null, good: { command: "node" } } }),
        "utf8",
      );
      const session = makeSession();
      try {
        const tools = session.getTools();
        expect(tools.mcpServers.map((server) => server.name)).toContain("good");
        expect(tools.mcpServers.map((server) => server.name)).not.toContain("broken");
        expect((tools.mcpWarnings ?? []).join("\n")).toContain('"broken"');
      } finally {
        session.close();
      }
    },
    SESSION_TEST_TIMEOUT_MS,
  );

  it(
    "clearProjectCache removes index.db and rebuilds; chat/WAL untouched",
    () => {
      writeFileSync(join(tmpDir, ".jin", "wal.jsonl"), "", "utf8");
      const session = makeSession();
      try {
        const cache = join(tmpDir, ".jin", "cache");
        writeFileSync(join(cache, "chat.json"), "{}", "utf8");
        writeFileSync(join(cache, "shell-audit.jsonl"), "{}\n", "utf8");
        const walBefore = readFileSync(join(tmpDir, ".jin", "wal.jsonl"), "utf8");
        const cleared = session.clearProjectCache();
        expect(cleared.removed).toContain("index.db");
        // Fresh index reopened in place and the session still answers state.
        expect(existsSync(join(cache, "index.db"))).toBe(true);
        expect(session.getState().project?.root).toBe(tmpDir);
        expect(readFileSync(join(cache, "chat.json"), "utf8")).toBe("{}");
        expect(readFileSync(join(cache, "shell-audit.jsonl"), "utf8")).toBe("{}\n");
        expect(readFileSync(join(tmpDir, ".jin", "wal.jsonl"), "utf8")).toBe(walBefore);
      } finally {
        session.close();
      }
    },
    SESSION_TEST_TIMEOUT_MS,
  );

  it(
    ".jin shape anomaly fails session construction with path and remedy",
    () => {
      rmSync(join(tmpDir, ".jin"), {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 100,
      });
      writeFileSync(join(tmpDir, ".jin"), "oops", "utf8");
      expect(() => makeSession()).toThrow(join(tmpDir, ".jin"));
      expect(readFileSync(join(tmpDir, ".jin"), "utf8")).toBe("oops");
    },
    SESSION_TEST_TIMEOUT_MS,
  );
});
