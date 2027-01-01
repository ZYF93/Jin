import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { tmpdir } from "node:os";
import { mkdirSync, rmSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ProjectSession } from "./session";
import { removeTempDir, TeardownTracker } from "./session-test-teardown";
import type { SessionDeps } from "./session";
import { RagService } from "./rag/rag";
import { inProcessRagClient } from "./worker/rag-worker";
import type { JinEvent } from "../../shared/ipc";
import type { ProviderConfig } from "./agent/provider";
import type { ArchitectureDesignInput, ArchitectureDesignResult } from "./scan/arch-agent";

process.env.JIN_QUIET = "1";

// Every test here constructs ProjectSessions (SQLite index + WAL + chat
// load) and/or runs a structural scan; under full-suite parallel load
// the 5s default flakes, so each test carries an explicit per-test
// timeout tiered by session count instead of raising the global default.
const SESSION_TEST_TIMEOUT_MS = 15_000;
const MULTI_SESSION_TEST_TIMEOUT_MS = 30_000;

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
      agent: { semanticScan: true, temperature: 0.2, maxTokens: 8000, maxWorkers: 0 },
      identity: { actorId: "user:test", name: "tester", email: "" },
      ui: { reduceMotion: false },
      updates: { autoCheck: false, feedUrl: "" },
    }),
    isAgentConfigured: () => true,
    providerConfig: (): ProviderConfig => ({
      kind: "openai-compatible",
      baseUrl: "https://provider.test/v1",
      model: "test-model",
      apiKey: "test-key",
    }),
  };
}

/**
 * A deterministic architecture designer for tests. When `fillAll` is true it
 * gives every scanned node a responsibility; otherwise it leaves L1/facet
 * nodes undescribed (empty) to exercise the "incomplete" path.
 */
function makeDesigner(
  fillAll: boolean,
): (input: ArchitectureDesignInput) => Promise<ArchitectureDesignResult> {
  return async (input) => {
    const scan = input.scan;
    // A successful design is authoritative and complete; a failed one leaves
    // the structural scan untouched (applied:false) to exercise the retry path.
    if (!fillAll) {
      return {
        scan,
        designed: [],
        warnings: ["design failed"],
        applied: false,
        complete: false,
        pending: { l1Files: ["src/index.ts"], facetEntities: [] },
        attempted: { l1Files: {}, facetEntities: {} },
        summary: "failed",
      } as unknown as ArchitectureDesignResult;
    }
    const nodes = scan.nodes.map((node) => {
      if (node.kind === "system" || node.kind === "external") return node;
      return {
        ...node,
        responsibility: `${node.name} does what it says for the system.`,
        metadata: { ...node.metadata, semantic: true },
      };
    });
    const files = scan.files.map((file) => ({
      ...file,
      responsibility: `${file.title} role.`,
    }));
    return {
      scan: { ...scan, nodes, files },
      designed: nodes,
      warnings: [],
      applied: true,
      complete: true,
      summary: "complete",
    } as unknown as ArchitectureDesignResult;
  };
}

let tmpDir: string;
const teardown = new TeardownTracker();

beforeEach(() => {
  tmpDir = join(tmpdir(), `jin-first-scan-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  mkdirSync(join(tmpDir, ".jin"), { recursive: true });
  mkdirSync(join(tmpDir, "src"), { recursive: true });
  writeFileSync(
    join(tmpDir, "src", "index.ts"),
    "export function mount() {\n  return 'app';\n}\n",
    "utf8",
  );
});

afterEach(() => {
  // Close sessions before removing the tree: scan spawns an LSP child
  // (cwd = tmpDir) and worker threads whose exit is not awaited, so on
  // Windows the removal must also outlast those handles (removeTempDir).
  teardown.closeAll();
  if (existsSync(tmpDir)) removeTempDir(tmpDir);
  vi.restoreAllMocks();
});

function makeSession(
  designer: (input: ArchitectureDesignInput) => Promise<ArchitectureDesignResult>,
): ProjectSession {
  const events: JinEvent[] = [];
  const deps = {
    settings: mockSettings(),
    recentProjects: () => [],
    emit: (event: JinEvent) => events.push(event),
    marketplace: { specs: () => [] },
    designArchitecture: designer,
  } as unknown as SessionDeps;
  const session = teardown.track(ProjectSession.lightweight(deps, tmpDir));
  (session as unknown as { marketplace: unknown }).marketplace = { specs: () => [] };
  (session as unknown as { rag: unknown }).rag = inProcessRagClient(new RagService(null));
  return session;
}

describe("first scan via architecture design agent", () => {
  it(
    "establishes the architecture without a reject step when fully designed",
    async () => {
      const session = makeSession(makeDesigner(true));
      await session.scan();
      const state = session.getState() as {
        scan: { firstScanComplete: boolean; semanticRetryPending: boolean };
      };
      expect(state.scan.firstScanComplete).toBe(true);
      expect(state.scan.semanticRetryPending).toBe(false);
      // No proposal left in review (a complete first scan is committed directly).
      expect((session as unknown as { proposal: unknown }).proposal ?? null).toBe(null);
      // Node responsibilities carry the LLM text, not an empty/local template.
      const nodes = (
        session as unknown as {
          snapshot: { nodes: Record<string, { level: string; responsibility: string }> };
        }
      ).snapshot.nodes;
      const l1 = Object.values(nodes).find((node) => node.level === "L1");
      expect(l1?.responsibility).toBeTruthy();
    },
    SESSION_TEST_TIMEOUT_MS,
  );

  it(
    "blocks chat and flags a retry when the design left nodes undescribed",
    async () => {
      const session = makeSession(makeDesigner(false));
      await session.scan();
      const state = session.getState() as {
        scan: { firstScanComplete: boolean; semanticRetryPending: boolean };
      };
      expect(state.scan.firstScanComplete).toBe(false);
      expect(state.scan.semanticRetryPending).toBe(true);
      await expect(session.sendMessage("hello")).rejects.toThrow(/first scan/i);
    },
    SESSION_TEST_TIMEOUT_MS,
  );

  it(
    "lets a retry complete the first scan and unlock chat",
    async () => {
      // First scan leaves L1/facet undescribed.
      const session = makeSession(makeDesigner(false));
      await session.scan();
      expect(
        (session.getState() as { scan: { firstScanComplete: boolean } }).scan.firstScanComplete,
      ).toBe(false);

      // A successful retry (all filled) establishes the architecture.
      const retryable = session as unknown as {
        pendingSemanticUnrefined: unknown;
        designArchitecture: (input: ArchitectureDesignInput) => Promise<ArchitectureDesignResult>;
      };
      const deps = retryable as unknown as { deps: { designArchitecture?: unknown } };
      deps.deps.designArchitecture = makeDesigner(true);
      await session.retrySemantic();
      expect(
        (session.getState() as { scan: { firstScanComplete: boolean } }).scan.firstScanComplete,
      ).toBe(true);
      // No proposal/approval is created for a completed first scan.
      expect((session as unknown as { proposal: unknown }).proposal ?? null).toBe(null);
    },
    MULTI_SESSION_TEST_TIMEOUT_MS,
  );

  it(
    "keeps a failed first-scan retry blocked without offering approval",
    async () => {
      // Both the scan and the retry leave nodes undescribed (model keeps failing).
      const session = makeSession(makeDesigner(false));
      await session.scan();
      const deps = session as unknown as { deps: { designArchitecture?: unknown } };
      deps.deps.designArchitecture = makeDesigner(false);
      await session.retrySemantic();

      const state = session.getState() as {
        scan: { firstScanComplete: boolean; semanticRetryPending: boolean };
        proposal: { status: string } | null;
      };
      expect(state.scan.firstScanComplete).toBe(false);
      // Still blocked: chat must be refused.
      await expect(session.sendMessage("hello")).rejects.toThrow(/first scan/i);
      // Crucially: NO approval proposal is offered while the first scan is pending.
      expect(state.proposal ?? null).toBe(null);
    },
    MULTI_SESSION_TEST_TIMEOUT_MS,
  );

  it(
    "explicit partial acceptance unlocks chat but stays marked incomplete",
    async () => {
      const session = makeSession(makeDesigner(false));
      await session.scan();
      await session.acceptPartialScan();
      const state = session.getState() as {
        scan: {
          firstScanComplete: boolean;
          semanticRetryPending: boolean;
          architectureIncomplete?: boolean;
        };
      };
      // Unlocked for use, but never presented as a complete scan.
      expect(state.scan.firstScanComplete).toBe(true);
      expect(state.scan.architectureIncomplete).toBe(true);
      expect(state.scan.semanticRetryPending).toBe(true);
    },
    SESSION_TEST_TIMEOUT_MS,
  );

  it(
    "retry entry survives restart via checkpoint pending (accepted partial)",
    async () => {
      const session = makeSession(makeDesigner(false));
      await session.scan();
      await session.acceptPartialScan();

      // Simulate an app restart / project switch-back: a fresh session has
      // no in-memory pending set, but the checkpoint pending queue persists.
      let designerCalls = 0;
      const counting = makeDesigner(true);
      const session2 = makeSession(async (input) => {
        designerCalls += 1;
        return counting(input);
      });
      const state2 = session2 as unknown as {
        scanStatus: { firstScanComplete: boolean; semanticRetryPending: boolean };
        pendingSemanticUnrefined: unknown;
      };
      state2.scanStatus.firstScanComplete = true;
      expect(state2.pendingSemanticUnrefined ?? null).toBe(null);
      await session2.retrySemantic();
      // The retry revived from the checkpoint and actually ran the designer
      // instead of no-oping with the pending work stranded.
      expect(designerCalls).toBe(1);
      expect(
        (session2.getState() as { scan: { semanticRetryPending: boolean } }).scan
          .semanticRetryPending,
      ).toBe(false);
    },
    MULTI_SESSION_TEST_TIMEOUT_MS,
  );
});

describe("partial acceptance recovery", () => {
  it(
    "acceptPartialScan after restart revives from checkpoint instead of no-oping",
    async () => {
      const session = makeSession(makeDesigner(false));
      await session.scan();
      expect(
        (session.getState() as { scan: { firstScanComplete: boolean } }).scan.firstScanComplete,
      ).toBe(false);

      // Restart: no in-memory pending set / scan result, checkpoint only.
      let designerCalls = 0;
      const counting = makeDesigner(true);
      const session2 = makeSession(async (input) => {
        designerCalls += 1;
        return counting(input);
      });
      const state = (await session2.acceptPartialScan()) as {
        scan: {
          firstScanComplete: boolean;
          semanticRetryPending: boolean;
          architectureIncomplete?: boolean;
        };
      };
      expect(designerCalls).toBe(0);
      expect(state.scan.firstScanComplete).toBe(true);
      expect(state.scan.architectureIncomplete).toBe(true);
      expect(state.scan.semanticRetryPending).toBe(true);
    },
    MULTI_SESSION_TEST_TIMEOUT_MS,
  );

  it(
    "acceptPartialScan with nothing pending throws instead of silently no-oping",
    async () => {
      const session = makeSession(makeDesigner(true));
      await expect(session.acceptPartialScan()).rejects.toThrow(/no incomplete first scan/i);
      await session.scan();
      await expect(session.acceptPartialScan()).rejects.toThrow(/no incomplete first scan/i);
    },
    SESSION_TEST_TIMEOUT_MS,
  );
});

describe("empty project (new-project flow)", () => {
  it(
    "initialize on an empty directory scans nothing, calls no model, and unlocks chat",
    async () => {
      rmSync(join(tmpDir, "src"), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      let designerCalls = 0;
      const counting = makeDesigner(true);
      const session = makeSession(async (input) => {
        designerCalls += 1;
        return counting(input);
      });
      await session.initialize();
      expect(designerCalls).toBe(0);
      const state = session.getState() as {
        scan: { firstScanComplete: boolean; phase: string; emptyProject?: boolean };
        messages: Array<{ content: string }>;
      };
      expect(state.scan.firstScanComplete).toBe(true);
      expect(state.scan.phase).toBe("ready");
      // Renderer hides every scan entry while this is true.
      expect(state.scan.emptyProject).toBe(true);
      const text = state.messages.map((m) => m.content).join("\n");
      expect(text).toMatch(/empty project/i);
      expect(text).toMatch(/no model tokens|nothing was scanned/i);
      expect(text).toMatch(/describe what you want to build/i);
    },
    SESSION_TEST_TIMEOUT_MS,
  );

  it(
    "manual scan with zero files makes zero model calls and states the exits",
    async () => {
      rmSync(join(tmpDir, "src"), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      let designerCalls = 0;
      const counting = makeDesigner(true);
      const session = makeSession(async (input) => {
        designerCalls += 1;
        return counting(input);
      });
      await session.scan();
      expect(designerCalls).toBe(0);
      const state = session.getState() as {
        scan: { firstScanComplete: boolean };
        messages: Array<{ content: string }>;
      };
      expect(state.scan.firstScanComplete).toBe(true);
      const text = state.messages.map((m) => m.content).join("\n");
      expect(text).toMatch(/zero model calls/i);
      expect(text).toMatch(/scan again/i);
    },
    SESSION_TEST_TIMEOUT_MS,
  );
  it(
    "empty-project unlock persists across restart even after files are added",
    async () => {
      rmSync(join(tmpDir, "src"), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      const session = makeSession(makeDesigner(true));
      await session.initialize();
      expect(
        (session.getState() as { scan: { firstScanComplete: boolean } }).scan.firstScanComplete,
      ).toBe(true);

      // User adds a file, then restarts before any WAL version exists:
      // chat must stay unlocked with zero model calls.
      mkdirSync(join(tmpDir, "src"), { recursive: true });
      writeFileSync(join(tmpDir, "src", "index.ts"), "export const x = 1;\n", "utf8");
      let designerCalls = 0;
      const counting = makeDesigner(true);
      const session2 = makeSession(async (input) => {
        designerCalls += 1;
        return counting(input);
      });
      await session2.initialize();
      expect(designerCalls).toBe(0);
      const state2 = session2.getState() as {
        scan: { firstScanComplete: boolean; emptyProject?: boolean };
      };
      expect(state2.scan.firstScanComplete).toBe(true);
      // Files now exist: the scan-to-import entry returns.
      expect(state2.scan.emptyProject).toBe(false);
    },
    MULTI_SESSION_TEST_TIMEOUT_MS,
  );
});
