import { describe, expect, it } from "vite-plus/test";
import type { AppState } from "./ipc";
import { applyAppStatePatch, diffAppState, fingerprintAppState } from "./state-patch";

function state(overrides: Partial<AppState> = {}): AppState {
  return {
    project: {
      root: "/p",
      name: "p",
      languages: [],
      scanRoots: ["."],
      gitBranch: null,
      initialized: true,
    },
    snapshot: null,
    proposal: null,
    messages: [],
    settings: { language: "en" },
    recentProjects: [],
    scan: {
      phase: "idle",
      files: 0,
      symbols: 0,
      nodes: 0,
      edges: 0,
      message: "",
      updatedAt: null,
      semanticRetryPending: false,
      firstScanComplete: false,
    },
    lsp: [],
    tools: { builtin: [], skills: [], mcpServers: [], updatedAt: "" },
    wal: { records: 0, conflicts: [], warnings: [], lastRecordId: null },
    metrics: {},
    context: {},
    agent: { phase: "idle", message: "" },
    fold: null,
    chatTruncatedCount: 0,
    constraints: { rules: [], proposals: [], error: null },
    rag: { vectorizer: "feature-hash", degraded: true, reason: "missing" },
    ...overrides,
  } as unknown as AppState;
}

describe("diffAppState (domain patches)", () => {
  it("sends only the light domains that changed (progress tick)", () => {
    const before = state();
    const after = state({
      agent: { phase: "planning", message: "step 3" } as AppState["agent"],
      scan: { ...before.scan, message: "scanning" },
    });
    const diff = diffAppState(fingerprintAppState(before), after);
    expect(diff.heavy).toBe(false);
    expect(diff.domains.sort()).toEqual(["agent", "scan"]);
    expect(diff.patch.snapshot).toBeUndefined();
    expect(diff.patch.messages).toBeUndefined();
    const applied = applyAppStatePatch(before, diff.patch);
    expect(applied.agent.message).toBe("step 3");
    expect(applied.messages).toBe(before.messages);
  });

  it("forces a full state when messages change, including in-place push", () => {
    const before = state();
    const base = fingerprintAppState(before);
    // The session pushes into the same array; the retained fingerprints —
    // not a retained state reference — must still see the new message.
    before.messages.push({ id: "m1", role: "user", content: "hi" } as AppState["messages"][number]);
    const diff = diffAppState(base, before);
    expect(diff.heavy).toBe(true);
    expect(diff.domains).toContain("messages");
  });

  it("forces a full state on snapshot/proposal change, not on proposal rebuild", () => {
    const proposal = {
      id: "v1",
      status: "in_review",
      baseHash: "a",
      targetHash: "b",
      diffHash: "c",
      warnings: [],
      authorizedPaths: [],
    } as unknown as AppState["proposal"];
    const before = state({ proposal });
    const rebuilt = state({ proposal: { ...proposal } as AppState["proposal"] });
    expect(diffAppState(fingerprintAppState(before), rebuilt).domains).toEqual([]);
    const stale = state({
      proposal: { ...proposal, status: "stale", staleReason: "code" } as AppState["proposal"],
    });
    const diff = diffAppState(fingerprintAppState(before), stale);
    expect(diff.heavy).toBe(true);
    expect(diff.domains).toEqual(["proposal"]);
  });

  it("first emit (no base) is always heavy/full", () => {
    const diff = diffAppState(null, state());
    expect(diff.heavy).toBe(true);
  });

  it("no change produces an empty light patch", () => {
    const before = state();
    const diff = diffAppState(fingerprintAppState(before), state());
    expect(diff.heavy).toBe(false);
    expect(diff.domains).toEqual([]);
    expect(diff.patch).toEqual({});
  });
});
