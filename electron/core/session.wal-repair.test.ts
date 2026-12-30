import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { tmpdir } from "node:os";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ProjectSession } from "./session";
import type { SessionDeps } from "./session";
import { removeTempDir, TeardownTracker } from "./session-test-teardown";
import { makeIntentRecord, serializeRecord } from "./wal/record";
import { ulid } from "./ids/ulid";
import { formatHlc } from "./time/hlc";

process.env.JIN_QUIET = "1";

let tmpDir: string;
const teardown = new TeardownTracker();
let designer: ReturnType<typeof vi.fn>;

beforeEach(() => {
  tmpDir = join(tmpdir(), `jin-wal-repair-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  mkdirSync(join(tmpDir, ".jin"), { recursive: true });
  mkdirSync(join(tmpDir, "src"), { recursive: true });
  writeFileSync(join(tmpDir, "src", "index.ts"), "export const x = 1;\n", "utf8");
  designer = vi.fn(async () => {
    throw new Error("designer must not run in WAL repair mode");
  });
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
    designArchitecture: designer,
  } as unknown as SessionDeps;
  return teardown.track(new ProjectSession(tmpDir, deps));
}

function walFile(): string {
  return join(tmpDir, ".jin", "wal.jsonl");
}

describe("WAL repair mode", () => {
  it("bad line: initialize does not scan, file unchanged, actions refuse", async () => {
    const bad = '{"t":"intent", broken\n<<<<<<< HEAD\n';
    writeFileSync(walFile(), bad, "utf8");
    const session = makeSession();
    await session.initialize();
    expect(designer).not.toHaveBeenCalled();
    expect(readFileSync(walFile(), "utf8")).toBe(bad);
    const state = session.getState() as unknown as {
      wal: { repairMode?: boolean; warnings: string[] };
      messages: { content: string }[];
    };
    expect(state.wal.repairMode).toBe(true);
    expect(state.wal.warnings.join("\n")).toMatch(/line 1|第 1 行/);
    expect(state.messages.map((m) => m.content).join("\n")).toMatch(/read-only|只读/);
    await expect(session.scan()).rejects.toThrow(/read-only|只读/);
    await expect(session.sendMessage("hello")).rejects.toThrow(/read-only|只读/);
    // Read-only Q&A is refused too: its architecture facts come from the WAL
    // fold, which is exactly what repair mode cannot trust. The error must
    // say how to get unstuck, and the WAL stays untouched.
    await expect(session.sendMessage("what does this module do?", [], "readonly")).rejects.toThrow(
      /repair|修复/i,
    );
    await expect(session.mergeIntent()).rejects.toThrow(/read-only|只读/);
    expect(readFileSync(walFile(), "utf8")).toBe(bad);
    session.close();
  });

  it("unknown record type: repair mode advises upgrading Jin", async () => {
    writeFileSync(walFile(), `${JSON.stringify({ t: "future-record" })}\n`, "utf8");
    const session = makeSession();
    await session.initialize();
    expect(designer).not.toHaveBeenCalled();
    const state = session.getState() as unknown as {
      wal: { repairMode?: boolean };
      messages: { content: string }[];
    };
    expect(state.wal.repairMode).toBe(true);
    expect(state.messages.map((m) => m.content).join("\n")).toMatch(/[Uu]pgrade|升级/);
    session.close();
  });

  it("fatal fold conflict (missing parent): repair mode, no scan/append", async () => {
    const versionId = ulid();
    const record = makeIntentRecord(
      {
        id: ulid(),
        versionId,
        actor: { id: "user:test", kind: "user", name: "tester" },
        hlc: formatHlc({ wall: Date.now(), counter: 0, actor: "test" }),
        parents: [ulid()],
      },
      {
        id: ulid(),
        versionId,
        title: "t",
        goal: "g",
        tasks: [],
        nodeIntents: [],
        author: { id: "user:test", kind: "user", name: "tester" },
        createdAt: new Date().toISOString(),
        mode: "architecture",
      } as never,
    );
    const text = `${serializeRecord(record)}\n`;
    writeFileSync(walFile(), text, "utf8");
    const session = makeSession();
    await session.initialize();
    expect(designer).not.toHaveBeenCalled();
    const state = session.getState() as unknown as { wal: { repairMode?: boolean } };
    expect(state.wal.repairMode).toBe(true);
    await expect(session.scan()).rejects.toThrow(/read-only|只读/);
    expect(readFileSync(walFile(), "utf8")).toBe(text);
    session.close();
  });
});
