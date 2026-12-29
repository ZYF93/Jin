import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { tmpdir } from "node:os";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Intent } from "../../../shared/ledger/types";
import {
  buildRejectedContext,
  buildReplanContext,
  buildRevisionContext,
  captureCodeBaseline,
  codeDriftPaths,
  parseProposalFile,
  restoreDecision,
  serializeProposalFile,
} from "./proposal-store";

let root: string;

beforeEach(() => {
  root = join(tmpdir(), `jin-proposal-store-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "a.ts"), "export const a = 1;\n", "utf8");
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe("code baseline drift detection", () => {
  it("detects hand edits, creations and deletions in scope during review", () => {
    const baseline = captureCodeBaseline(root, ["src/a.ts", "src/new.ts"]);
    expect(baseline["src/new.ts"]).toBeNull();
    expect(codeDriftPaths(root, baseline)).toEqual([]);

    writeFileSync(join(root, "src", "a.ts"), "export const a = 2; // hand edit\n", "utf8");
    expect(codeDriftPaths(root, baseline)).toEqual(["src/a.ts"]);

    writeFileSync(join(root, "src", "a.ts"), "export const a = 1;\n", "utf8");
    writeFileSync(join(root, "src", "new.ts"), "export const n = 1;\n", "utf8");
    expect(codeDriftPaths(root, baseline)).toEqual(["src/new.ts"]);

    rmSync(join(root, "src", "a.ts"));
    expect(codeDriftPaths(root, baseline)).toEqual(["src/a.ts", "src/new.ts"]);
  });

  it("ignores paths escaping the project and missing baselines", () => {
    const baseline = captureCodeBaseline(root, ["../outside.ts", "src/a.ts"]);
    expect(Object.keys(baseline)).toEqual(["src/a.ts"]);
    expect(codeDriftPaths(root, undefined)).toEqual([]);
  });
});

const emptySnapshot = {
  schemaVersion: 1,
  nodes: {},
  edges: {},
  intents: {},
  touches: {},
  versions: {},
  decisions: {},
  implementations: {},
  lastRecordId: null,
  recordCount: 0,
};
const persisted = {
  id: "v1",
  intent: {
    id: "i1",
    versionId: "v1",
    title: "T",
    goal: "G",
    tasks: [],
    nodeIntents: [],
    author: { kind: "human", id: "u1", name: "U" },
    createdAt: "2026-01-01T00:00:00.000Z",
  },
  ops: [],
  touches: [],
  baseSnapshot: emptySnapshot,
  targetSnapshot: emptySnapshot,
  baseHash: "base-1",
  targetHash: "target-1",
  diffHash: "diff-1",
  diff: { colors: {}, summary: { added: 0, removed: 0, modified: 0, affected: 0 } },
  risks: [],
  reusePlan: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  status: "in_review",
  codeBaseline: { "src/a.ts": "abc" },
};

describe("proposal file round-trip", () => {
  it("serializes and parses back, including the code baseline", () => {
    const parsed = parseProposalFile(serializeProposalFile(persisted));
    expect(parsed?.id).toBe("v1");
    expect(parsed?.codeBaseline).toEqual({ "src/a.ts": "abc" });
  });

  it("rejects malformed, decided, or wrong-version cache files", () => {
    expect(parseProposalFile("{not json")).toBeNull();
    expect(parseProposalFile(JSON.stringify({ version: 2, proposal: persisted }))).toBeNull();
    expect(
      parseProposalFile(serializeProposalFile({ ...persisted, status: "approved" })),
    ).toBeNull();
    expect(parseProposalFile(serializeProposalFile({ ...persisted, ops: "nope" }))).toBeNull();
    expect(parseProposalFile(serializeProposalFile({ id: "v1" }))).toBeNull();
  });
});

describe("restoreDecision (baseHash + drift validation on restore)", () => {
  it("restores in_review only when architecture and code still match", () => {
    expect(
      restoreDecision({
        baseHash: "b",
        currentBaseHash: "b",
        driftedPaths: [],
        alreadyDecided: false,
      }),
    ).toEqual({ action: "restore", status: "in_review" });
  });

  it("marks architecture drift stale instead of silently restoring", () => {
    expect(
      restoreDecision({
        baseHash: "b",
        currentBaseHash: "changed",
        driftedPaths: [],
        alreadyDecided: false,
      }),
    ).toEqual({ action: "restore", status: "stale", staleReason: "architecture" });
  });

  it("marks code drift stale and discards already-decided versions", () => {
    expect(
      restoreDecision({
        baseHash: "b",
        currentBaseHash: "b",
        driftedPaths: ["src/a.ts"],
        alreadyDecided: false,
      }),
    ).toEqual({ action: "restore", status: "stale", staleReason: "code" });
    expect(
      restoreDecision({
        baseHash: "b",
        currentBaseHash: "b",
        driftedPaths: [],
        alreadyDecided: true,
      }),
    ).toEqual({ action: "discard", reason: "already-decided" });
  });
});

describe("buildReplanContext", () => {
  it("carries the original plan structure, stale reason and note into the prompt", () => {
    const intent = {
      id: "i1",
      versionId: "v1",
      title: "Add reset",
      goal: "Reset button",
      tasks: [
        {
          id: "t1",
          title: "Wire button",
          status: "pending",
          dependsOn: [],
          acceptance: ["clicking resets"],
          files: ["src/a.ts"],
        },
      ],
      nodeIntents: [{ nodeId: "n1", statement: "keep API stable" }],
      author: { id: "user:test", kind: "user", name: "tester" },
      createdAt: "2026-01-01T00:00:00.000Z",
      mode: "code",
    } as unknown as Intent;
    const context = buildReplanContext({
      intent,
      ops: [],
      touches: [],
      staleReason: "code",
      driftedPaths: ["src/a.ts"],
      note: "keep it minimal",
      originalRequest: "add a reset button please",
    });
    expect(context).toContain("Add reset");
    expect(context).toContain("Wire button");
    expect(context).toContain("clicking resets");
    expect(context).toContain("keep API stable");
    expect(context).toContain("src/a.ts");
    expect(context).toContain("keep it minimal");
    expect(context).toContain("add a reset button please");
    expect(context).toContain("do not assume the old file contents");
  });
});

describe("buildRevisionContext / buildRejectedContext (mid-change 13)", () => {
  const intent = {
    id: "i1",
    versionId: "v1",
    title: "Add reset",
    goal: "Reset button",
    tasks: [
      {
        id: "t1",
        title: "Wire button",
        status: "pending",
        dependsOn: [],
        acceptance: ["clicking resets"],
        files: ["src/a.ts"],
      },
    ],
    nodeIntents: [{ nodeId: "n1", statement: "keep API stable" }],
    author: { id: "user:test", kind: "user", name: "tester" },
    createdAt: "2026-01-01T00:00:00.000Z",
    mode: "code",
  } as unknown as Intent;

  it("revision context carries plan structure + feedback and keep-unmentioned instruction", () => {
    const context = buildRevisionContext({
      intent,
      ops: [],
      touches: [],
      feedback: "do not touch src/b.ts; integration test instead",
      originalRequest: "add a reset button please",
    });
    expect(context).toContain("Wire button");
    expect(context).toContain("clicking resets");
    expect(context).toContain("keep API stable");
    expect(context).toContain("do not touch src/b.ts; integration test instead");
    expect(context).toContain("keep every part the feedback does not mention");
    expect(context).toContain("add a reset button please");
  });

  it("architecture-only revision context tells the planner to preserve the sync ops", () => {
    const context = buildRevisionContext({
      intent,
      ops: [],
      touches: [],
      feedback: "group the synced modules under one domain",
      architectureOnly: true,
    });
    expect(context).toContain("architecture-only");
    expect(context).toContain("Preserve every op");
    expect(context).toContain("tasks without files");
    expect(context).toContain("group the synced modules under one domain");
    // Ordinary revisions do not carry the architecture-only instruction.
    const ordinary = buildRevisionContext({ intent, ops: [], touches: [], feedback: "x" });
    expect(ordinary).not.toContain("Preserve every op");
  });

  it("rejected context carries the reason and forbids regenerating the same plan", () => {
    const context = buildRejectedContext({
      intent,
      ops: [],
      touches: [],
      feedback: "wrong module entirely",
    });
    expect(context).toContain("wrong module entirely");
    expect(context).toContain("Do not regenerate the same plan");
    expect(context).toContain("Wire button");
  });
});

describe("H16 deep proposal validation", () => {
  it("inner shape damage is corrupt (null), not a restore that throws later", () => {
    const noTasks = {
      ...persisted,
      intent: { ...persisted.intent, tasks: undefined },
    };
    expect(parseProposalFile(serializeProposalFile(noTasks))).toBeNull();
    const noVersions = {
      ...persisted,
      baseSnapshot: { ...emptySnapshot, versions: undefined },
    };
    expect(parseProposalFile(serializeProposalFile(noVersions))).toBeNull();
    const badOp = { ...persisted, ops: [{ op: "node.add", node: { id: "n1" } }] };
    expect(parseProposalFile(serializeProposalFile(badOp))).toBeNull();
    const badTask = {
      ...persisted,
      intent: { ...persisted.intent, tasks: [{ id: "t1", title: "x", status: "bogus" }] },
    };
    expect(parseProposalFile(serializeProposalFile(badTask))).toBeNull();
    // The well-formed fixture still round-trips.
    expect(parseProposalFile(serializeProposalFile(persisted))?.id).toBe("v1");
  });
});
