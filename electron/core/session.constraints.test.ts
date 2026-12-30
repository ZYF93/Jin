import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import type { AppSettings } from "../../shared/ipc";
import { evaluateConstraints } from "./constraints/evaluate";
import { ProjectSession, type SessionDeps } from "./session";
import { removeTempDir, TeardownTracker } from "./session-test-teardown";
import { foldWal } from "./wal/fold";
import { loadWal } from "./wal/io";

process.env.JIN_QUIET = "1";

let root: string;
const teardown = new TeardownTracker();

function deps(): SessionDeps {
  const provider: AppSettings["provider"] = {
    kind: "none",
    baseUrl: "",
    model: "",
    hasApiKey: false,
  };
  return {
    settings: {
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
      isAgentConfigured: () => false,
      providerConfig: () => ({ ...provider, apiKey: null }),
    },
    recentProjects: () => [],
    emit: () => undefined,
  } as unknown as SessionDeps;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "jin-session-constraints-"));
  mkdirSync(join(root, ".jin"), { recursive: true });
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "a.ts"), 'import _ from "lodash";\n', "utf8");
});

afterEach(() => {
  teardown.closeAll();
  removeTempDir(root);
});

describe("ProjectSession constraints", () => {
  it("a proposal is not enforced until approved; approval enables and audits it", async () => {
    const session = teardown.track(ProjectSession.lightweight(deps(), root));
    const proposed = await session.proposeConstraint("不要用 lodash");
    expect(proposed.constraints.rules).toEqual([]);
    expect(proposed.constraints.proposals).toHaveLength(1);
    expect(proposed.messages[proposed.messages.length - 1]?.content).toContain("not enforced yet");

    // Pending proposal does not fail evaluation of the offending code.
    expect(await evaluateConstraints(root, proposed.constraints.rules)).toEqual([]);

    const proposalId = proposed.constraints.proposals[0]?.id as string;
    const approved = await session.approveConstraintProposal(proposalId);
    expect(approved.constraints.proposals).toEqual([]);
    expect(approved.constraints.rules).toHaveLength(1);
    expect(approved.constraints.rules[0]?.enabled).toBe(true);

    const checks = await evaluateConstraints(root, approved.constraints.rules);
    expect(checks[0]?.status).toBe("fail");

    // WAL audit: proposed + approved constraint records, fold stays clean.
    const wal = loadWal(join(root, ".jin", "wal.jsonl"));
    expect(wal.errors).toEqual([]);
    expect(wal.records.map((record) => record.t)).toEqual(["constraint", "constraint"]);
    const folded = foldWal(wal.records);
    expect(folded.conflicts).toEqual([]);
    expect(Object.keys(folded.snapshot.versions)).toEqual([]);
  });

  it("reject, toggle, and delete round-trip through the store with audit records", async () => {
    const session = teardown.track(ProjectSession.lightweight(deps(), root));
    const proposed = await session.proposeConstraint("不要用 lodash");
    const rejected = await session.rejectConstraintProposal(
      proposed.constraints.proposals[0]?.id as string,
    );
    expect(rejected.constraints.proposals).toEqual([]);
    expect(rejected.constraints.rules).toEqual([]);

    const again = await session.proposeConstraint("不要用 lodash");
    const approved = await session.approveConstraintProposal(
      again.constraints.proposals[0]?.id as string,
    );
    const ruleId = approved.constraints.rules[0]?.id as string;

    const disabled = await session.toggleConstraint(ruleId, false);
    expect(disabled.constraints.rules[0]?.enabled).toBe(false);
    expect(await evaluateConstraints(root, disabled.constraints.rules)).toEqual([]);

    const deleted = await session.deleteConstraint(ruleId);
    expect(deleted.constraints.rules).toEqual([]);
    const wal = loadWal(join(root, ".jin", "wal.jsonl"));
    expect(
      wal.records.map((record) => (record.t === "constraint" ? record.payload.action : record.t)),
    ).toEqual(["proposed", "rejected", "proposed", "approved", "toggled", "deleted"]);
  });

  it("duplicate corrections do not stack duplicate proposals", async () => {
    const session = teardown.track(ProjectSession.lightweight(deps(), root));
    await session.proposeConstraint("不要用 lodash");
    const second = await session.proposeConstraint("不要用 lodash");
    expect(second.constraints.proposals).toHaveLength(1);
    expect(second.messages[second.messages.length - 1]?.content).toContain("already covered");
  });

  it("drafting failure is explicit and writes nothing", async () => {
    const session = teardown.track(ProjectSession.lightweight(deps(), root));
    await expect(session.proposeConstraint("be better please")).rejects.toThrow(/Could not draft/);
    expect(existsSync(join(root, ".jin", "constraints.json"))).toBe(false);
  });

  it("unknown proposal/rule ids throw", async () => {
    const session = teardown.track(ProjectSession.lightweight(deps(), root));
    await expect(session.approveConstraintProposal("nope")).rejects.toThrow();
    await expect(session.toggleConstraint("nope", true)).rejects.toThrow();
    await expect(session.deleteConstraint("nope")).rejects.toThrow();
  });

  it("corrupt constraints file surfaces in state without crashing getState", () => {
    writeFileSync(join(root, ".jin", "constraints.json"), "{ broken", "utf8");
    const session = teardown.track(ProjectSession.lightweight(deps(), root));
    const state = session.getState();
    expect(state.constraints.error).toContain("not valid JSON");
    expect(readFileSync(join(root, ".jin", "constraints.json"), "utf8")).toBe("{ broken");
  });
});

describe("ProjectSession invariant property-test proposals", () => {
  it("drafts a pending proposal without writing the template file", async () => {
    const session = teardown.track(ProjectSession.lightweight(deps(), root));
    const state = await session.proposeInvariantTest("ids are always unique");
    expect(state.constraints.rules).toEqual([]);
    expect(state.constraints.proposals).toHaveLength(1);
    const proposal = state.constraints.proposals[0];
    expect(proposal?.fileDraft?.path).toMatch(/^jin-invariants\//);
    // Nothing on disk until approval.
    expect(existsSync(join(root, proposal?.fileDraft?.path as string))).toBe(false);
    expect(state.messages[state.messages.length - 1]?.content).toContain("Nothing was written");
  });

  it("approval writes the template and enables the command rule", async () => {
    const session = teardown.track(ProjectSession.lightweight(deps(), root));
    const proposed = await session.proposeInvariantTest("ids are always unique");
    const proposal = proposed.constraints.proposals[0];
    const approved = await session.approveConstraintProposal(proposal?.id as string);
    expect(approved.constraints.proposals).toEqual([]);
    expect(approved.constraints.rules).toHaveLength(1);
    expect(approved.constraints.rules[0]?.enabled).toBe(true);
    const file = join(root, proposal?.fileDraft?.path as string);
    expect(existsSync(file)).toBe(true);
    expect(readFileSync(file, "utf8")).toContain("checkInvariant");
  });

  it("rejection discards the draft without writing", async () => {
    const session = teardown.track(ProjectSession.lightweight(deps(), root));
    const proposed = await session.proposeInvariantTest("ids are always unique");
    const proposal = proposed.constraints.proposals[0];
    const rejected = await session.rejectConstraintProposal(proposal?.id as string);
    expect(rejected.constraints.proposals).toEqual([]);
    expect(existsSync(join(root, proposal?.fileDraft?.path as string))).toBe(false);
  });

  it("approval refuses to overwrite a differing existing file and keeps the proposal", async () => {
    const session = teardown.track(ProjectSession.lightweight(deps(), root));
    const proposed = await session.proposeInvariantTest("ids are always unique");
    const proposal = proposed.constraints.proposals[0];
    const file = join(root, proposal?.fileDraft?.path as string);
    const { mkdirSync } = await import("node:fs");
    mkdirSync(join(root, "jin-invariants"), { recursive: true });
    writeFileSync(file, "// hand-written, do not clobber\n", "utf8");
    await expect(session.approveConstraintProposal(proposal?.id as string)).rejects.toThrow(
      /already exists/,
    );
    expect(readFileSync(file, "utf8")).toContain("do not clobber");
    expect(session.getState().constraints.proposals).toHaveLength(1);
    expect(session.getState().constraints.rules).toEqual([]);
  });
});

describe("constraint library management (settings page)", () => {
  it("manual add enables immediately with approver metadata and audit", async () => {
    const session = teardown.track(ProjectSession.lightweight(deps(), root));
    const state = await session.addConstraintRule({
      kind: "forbidden-pattern",
      name: "no lodash",
      pattern: "lodash",
      paths: ["src"],
    });
    expect(state.constraints.rules).toHaveLength(1);
    expect(state.constraints.rules[0]?.enabled).toBe(true);
    expect(state.constraints.rules[0]?.approvedBy).toBe("tester");
    const wal = loadWal(join(root, ".jin", "wal.jsonl"));
    expect(wal.records.map((record) => record.t)).toEqual(["constraint"]);
  });

  it("edit-then-approve rewrites the pending rule before enabling", async () => {
    const session = teardown.track(ProjectSession.lightweight(deps(), root));
    const proposed = await session.proposeConstraint("不要用 lodash");
    const proposalId = proposed.constraints.proposals[0]?.id as string;
    const edited = await session.updateConstraintProposal(proposalId, {
      kind: "forbidden-pattern",
      name: "no lodash in src",
      pattern: "lodash",
      paths: ["src"],
    });
    expect(edited.constraints.proposals[0]?.rule.name).toBe("no lodash in src");
    const approved = await session.approveConstraintProposal(proposalId);
    expect(approved.constraints.rules[0]?.name).toBe("no lodash in src");
    expect(approved.constraints.rules[0]?.approvedBy).toBe("tester");
  });

  it("toggle off records reason; preview counts hits; cache clear keeps constraints", async () => {
    const session = teardown.track(ProjectSession.lightweight(deps(), root));
    const added = await session.addConstraintRule({
      kind: "forbidden-pattern",
      name: "no lodash",
      pattern: "lodash",
    });
    const ruleId = added.constraints.rules[0]?.id as string;
    const disabled = await session.toggleConstraint(ruleId, false, "too noisy");
    expect(disabled.constraints.rules[0]?.disabledReason).toBe("too noisy");
    expect(disabled.constraints.rules[0]?.disabledAt).toBeTruthy();

    const preview = session.previewConstraint({
      kind: "forbidden-pattern",
      name: "probe",
      pattern: "lodash",
    });
    expect(preview.hits).toBe(1);

    mkdirSync(join(root, ".jin", "cache"), { recursive: true });
    writeFileSync(join(root, ".jin", "cache", "arch-progress.json"), "{}", "utf8");
    writeFileSync(join(root, ".jin", "cache", "chat.json"), "{}", "utf8");
    const cleared = session.clearProjectCache();
    expect(cleared.removed).toContain("arch-progress.json");
    expect(existsSync(join(root, ".jin", "cache", "chat.json"))).toBe(true);
    expect(existsSync(join(root, ".jin", "constraints.json"))).toBe(true);
    expect(session.toolAudit()).toEqual([]);
  });

  it("clearProjectCache resets in-memory usage/task metrics, not just files", () => {
    mkdirSync(join(root, ".jin", "cache"), { recursive: true });
    writeFileSync(
      join(root, ".jin", "cache", "usage.json"),
      JSON.stringify({
        version: 1,
        entries: [
          {
            id: "u1",
            at: "2026-01-01T00:00:00.000Z",
            source: "plan",
            model: "m",
            promptTokens: 100,
            completionTokens: 50,
            costUsd: 0,
            priced: false,
          },
        ],
      }),
      "utf8",
    );
    writeFileSync(
      join(root, ".jin", "cache", "task-metrics.json"),
      JSON.stringify({
        version: 1,
        events: [{ id: "e1", at: "2026-01-01T00:00:00.000Z", kind: "undo" }],
      }),
      "utf8",
    );
    const session = teardown.track(ProjectSession.lightweight(deps(), root));
    expect(session.getState().metrics.usage.calls).toBe(1);
    expect(session.getState().metrics.delivery.undos).toBe(1);
    const cleared = session.clearProjectCache();
    expect(cleared.removed).toContain("usage.json");
    expect(cleared.removed).toContain("task-metrics.json");
    expect(session.getState().metrics.usage.calls).toBe(0);
    expect(session.getState().metrics.delivery.undos).toBe(0);
    expect(existsSync(join(root, ".jin", "cache", "usage.json"))).toBe(false);
    expect(existsSync(join(root, ".jin", "cache", "task-metrics.json"))).toBe(false);
  });
});
