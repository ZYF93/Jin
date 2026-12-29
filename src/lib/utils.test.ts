import { describe, expect, it } from "vite-plus/test";
import type { ArchDiff, RiskHint } from "../../shared/arch/diff";
import { translate, type Language } from "../../shared/i18n";
import {
  diffVisibleCounts,
  attachmentsAfterDispatch,
  draftAfterFailedDispatch,
  draftWithRestoredTexts,
  draftForProject,
  enqueueTurn,
  isAgentSettledPhase,
  isAgentWorkingPhase,
  isImeComposing,
  isChatActionCurrent,
  isRetryDisabled,
  localizeCheckDetail,
  localizeCheckName,
  localizeEvidence,
  localizeReuseReason,
  localizeReuseSummary,
  precedingUserMessage,
  proposalTaskIssues,
  proposalWarnings,
  riskText,
  shouldAcceptJinEvent,
  shouldApplyExecuteResult,
  shouldRestoreSentDraft,
  shouldFlushQueue,
  shouldSubmitOnEnter,
  stripIpcErrorPrefix,
  undoBlockedReason,
  withProjectDraft,
} from "./utils";
import type { ChatMessage, ProposalView } from "../../shared/ipc";

function translator(language: Language) {
  return (key: Parameters<typeof translate>[1], params?: Parameters<typeof translate>[2]) =>
    translate(language, key, params);
}

function diff(patch: Partial<ArchDiff> = {}): ArchDiff {
  return {
    nodes: {},
    edges: {},
    colors: {},
    summary: { added: 0, removed: 0, modified: 0, affected: 0 },
    ...patch,
  };
}

const removalRisk: RiskHint = {
  id: "risk:removals",
  level: "high",
  title: "2 nodes removed",
  detail: "stored english detail",
};

describe("riskText", () => {
  it("uses structured risk ids and diff counts in both languages", () => {
    const graphDiff = diff({ summary: { added: 0, removed: 2, modified: 0, affected: 2 } });

    expect(riskText(removalRisk, graphDiff, translator("zh"))).toEqual({
      title: "移除了 2 个节点",
      detail: "移除架构节点也会移除它们的包含/依赖边。请确认代码及其调用方会一起退役。",
    });
    expect(riskText(removalRisk, graphDiff, translator("en")).title).toBe("2 nodes removed");
  });

  it("keeps unknown future hints readable", () => {
    const future: RiskHint = {
      id: "risk:future",
      level: "low",
      title: "Future risk",
      detail: "Future detail",
    };
    expect(riskText(future, diff(), translator("zh"))).toEqual({
      title: "Future risk",
      detail: "Future detail",
    });
  });
});

describe("localizeReuse", () => {
  it("translates generated reuse summaries and reasons", () => {
    expect(
      localizeReuseSummary(
        "Found 2 existing units worth reusing before writing new code.",
        translator("zh"),
      ),
    ).toBe("发现 2 个可复用的现有单元，写新代码前应先考虑。");
    expect(
      localizeReuseSummary(
        "No close existing implementation found; new code may be justified, but explain why reuse is not possible.",
        translator("zh"),
      ),
    ).toBe("未找到接近的现有实现；新增代码可能是合理的，但需要说明为什么无法复用。");
    expect(
      localizeReuseReason("Matches parser, token in the scanned source.", translator("zh")),
    ).toBe("与扫描源码中的 parser, token 匹配。");
  });

  it("keeps source-authored responsibilities verbatim", () => {
    expect(localizeReuseReason("Parses the WAL format.", translator("zh"))).toBe(
      "Parses the WAL format.",
    );
  });
});

describe("localizeCheckDetail", () => {
  it("translates reuse-guard checks", () => {
    expect(
      localizeCheckDetail(
        "No close reuse candidate was found; new code is allowed.",
        translator("zh"),
      ),
    ).toBe("未找到接近的复用候选；允许新增代码。");
    expect(
      localizeCheckDetail(
        "Reused or updated candidate file(s): src/a.ts, src/b.ts.",
        translator("zh"),
      ),
    ).toBe("已复用或更新候选文件：src/a.ts, src/b.ts。");
    expect(
      localizeCheckDetail(
        "ReusePlan listed 2 candidate(s) (src/a.ts, src/b.ts), but the implementation changed none. Verify that new code does not duplicate them.",
        translator("zh"),
      ),
    ).toBe(
      "复用计划列出了 2 个候选（src/a.ts, src/b.ts），但实现未改动其中任何文件。请确认新代码没有重复它们。",
    );
  });

  it("translates built-in check names but not script names", () => {
    expect(localizeCheckName("architecture conformance", translator("zh"))).toBe("架构一致性");
    expect(localizeCheckName("project checks", translator("zh"))).toBe("项目检查");
    expect(localizeCheckName("reuse", translator("zh"))).toBe("复用检查");
    expect(localizeCheckName("typecheck", translator("zh"))).toBe("typecheck");
  });

  it("translates a timed-out prefix and leaves command output alone", () => {
    expect(localizeCheckDetail("Timed out\nboom", translator("zh"))).toBe("超时\nboom");
    expect(localizeCheckDetail("error TS2322: type mismatch", translator("zh"))).toBe(
      "error TS2322: type mismatch",
    );
  });
});

describe("localizeEvidence", () => {
  it("translates persisted main-process evidence", () => {
    expect(localizeEvidence("Observed updated node fees at src/fees.ts", translator("zh"))).toBe(
      "已观察到更新后的节点 fees，位于 src/fees.ts",
    );
    expect(localizeEvidence("Undeclared source node l1:new", translator("en"))).toBe(
      "Undeclared source node l1:new",
    );
  });

  it("leaves command output untouched", () => {
    expect(localizeEvidence("error TS2322: type mismatch", translator("zh"))).toBe(
      "error TS2322: type mismatch",
    );
    expect(localizeCheckDetail("Passed", translator("zh"))).toBe("通过");
    expect(localizeCheckDetail("command output", translator("zh"))).toBe("command output");
  });
});

describe("IME Enter handling", () => {
  it("never submits while composing (candidate-confirm Enter)", () => {
    expect(shouldSubmitOnEnter({ key: "Enter", isComposing: true })).toBe(false);
    expect(shouldSubmitOnEnter({ key: "Enter", keyCode: 229 })).toBe(false);
    expect(isImeComposing({ isComposing: true })).toBe(true);
    expect(isImeComposing({ keyCode: 229 })).toBe(true);
    expect(isImeComposing({})).toBe(false);
    expect(isImeComposing(undefined)).toBe(false);
  });

  it("submits on plain Enter only", () => {
    expect(shouldSubmitOnEnter({ key: "Enter" })).toBe(true);
    expect(shouldSubmitOnEnter({ key: "Enter", shiftKey: true })).toBe(false);
    expect(shouldSubmitOnEnter({ key: "a" })).toBe(false);
  });
});

describe("agent settled / queue", () => {
  it("treats error as settled so queued turns flush after a failure", () => {
    expect(isAgentSettledPhase("error")).toBe(true);
    expect(isAgentSettledPhase("idle")).toBe(true);
    expect(isAgentSettledPhase(undefined)).toBe(true);
    expect(isAgentSettledPhase("planning")).toBe(false);
    // Read-only answering owns the conversation (turns queue behind it)
    // but is not planning: the UI renders it as a message, not a plan box.
    expect(isAgentSettledPhase("answering")).toBe(false);
    expect(isAgentWorkingPhase("answering")).toBe(true);
    expect(isAgentWorkingPhase("idle")).toBe(false);
    expect(isAgentSettledPhase("implementing")).toBe(false);
    expect(isAgentSettledPhase("verifying")).toBe(false);
  });

  it("reports the queue length after enqueueing, not one more", () => {
    const first = enqueueTurn<string>([], "a");
    expect(first).toEqual({ queue: ["a"], count: 1 });
    const second = enqueueTurn(first.queue, "b");
    expect(second).toEqual({ queue: ["a", "b"], count: 2 });
  });
});

describe("shouldRestoreSentDraft", () => {
  it("restores a failed send only into an untouched composer", () => {
    expect(shouldRestoreSentDraft("")).toBe(true);
    expect(shouldRestoreSentDraft("   ")).toBe(true);
    // Fresh input typed while the turn ran must never be overwritten.
    expect(shouldRestoreSentDraft("next question")).toBe(false);
  });

  it("restores dispatched text only into an untouched box", () => {
    // Request-changes draft / constraint correction / invariant inputs
    // clear at dispatch; a failed round brings the text back only when
    // nothing new was typed meanwhile.
    expect(draftAfterFailedDispatch("", "please revise")).toBe("please revise");
    expect(draftAfterFailedDispatch("  ", "please revise")).toBe("please revise");
    // Fresh input is kept AND the failed text is appended, never lost.
    expect(draftAfterFailedDispatch("next draft", "please revise")).toBe(
      "next draft\n\nplease revise",
    );
    expect(draftAfterFailedDispatch("please revise", "please revise")).toBe("please revise");
  });
});

describe("dispatch-window guards (2026-12-23 evening review)", () => {
  it("removes only the dispatched attachments, keeping ones added meanwhile", () => {
    const sent = [{ name: "a.png" }, { name: "b.png" }];
    const added = { name: "c.png" };
    expect(attachmentsAfterDispatch([...sent, added], sent)).toEqual([added]);
    expect(attachmentsAfterDispatch(sent, sent)).toEqual([]);
  });

  it("appends restored texts (seed / queued turns) without eating the draft", () => {
    expect(draftWithRestoredTexts("", ["one", "two"])).toBe("one\n\ntwo");
    expect(draftWithRestoredTexts("draft", ["one"])).toBe("draft\n\none");
    expect(draftWithRestoredTexts("one", ["one"])).toBe("one");
    expect(draftWithRestoredTexts("draft", [])).toBe("draft");
  });

  it("applies an execute result only for the project it was dispatched in", () => {
    const base = { startRoot: "/a", currentRoot: "/a", resultRoot: "/a" };
    expect(shouldApplyExecuteResult(base)).toBe(true);
    // Switched away mid-turn: the old project's state must not paint over B.
    expect(shouldApplyExecuteResult({ ...base, currentRoot: "/b" })).toBe(false);
    expect(shouldApplyExecuteResult({ ...base, resultRoot: "/b" })).toBe(false);
    // No project at dispatch and none in the result (settings saves).
    expect(shouldApplyExecuteResult({ startRoot: null, currentRoot: null, resultRoot: null })).toBe(
      true,
    );
    expect(shouldApplyExecuteResult({ startRoot: null, currentRoot: "/b", resultRoot: null })).toBe(
      false,
    );
    // Intentional project switch: only the latest switch may apply.
    expect(
      shouldApplyExecuteResult({
        startRoot: "/a",
        currentRoot: "/a",
        resultRoot: "/b",
        allowProjectChange: true,
        switchSeq: 2,
        latestSwitchSeq: 2,
      }),
    ).toBe(true);
    expect(
      shouldApplyExecuteResult({
        startRoot: "/a",
        currentRoot: "/c",
        resultRoot: "/b",
        allowProjectChange: true,
        switchSeq: 1,
        latestSwitchSeq: 2,
      }),
    ).toBe(false);
  });
});

describe("stripIpcErrorPrefix", () => {
  it("keeps only the readable part of Electron IPC errors", () => {
    expect(
      stripIpcErrorPrefix(
        "Error invoking remote method 'jin:send-message': Error: Provider timed out",
      ),
    ).toBe("Provider timed out");
    expect(
      stripIpcErrorPrefix(
        "Error invoking remote method \"jin:scan\": Error invoking remote method 'jin:scan': Error: boom",
      ),
    ).toBe("boom");
  });

  it("leaves ordinary messages untouched", () => {
    expect(stripIpcErrorPrefix("Provider timed out")).toBe("Provider timed out");
    expect(stripIpcErrorPrefix("Error: something failed")).toBe("Error: something failed");
  });
});

function proposalWithTasks(
  tasks: ProposalView["intent"]["tasks"],
  architectureOnly = false,
): Pick<ProposalView, "intent" | "architectureOnly"> {
  return {
    architectureOnly,
    intent: {
      id: "intent-1",
      versionId: "v1",
      title: "T",
      goal: "G",
      tasks,
      nodeIntents: [],
      author: { kind: "agent", id: "planner" } as ProposalView["intent"]["author"],
      createdAt: "2026-01-01T00:00:00.000Z",
    },
  };
}

describe("proposalTaskIssues", () => {
  const task = (patch: Partial<ProposalView["intent"]["tasks"][number]>) => ({
    id: "task-1",
    title: "Do it",
    status: "pending" as const,
    dependsOn: [],
    acceptance: ["works"],
    files: ["src/a.ts"],
    ...patch,
  });
  const withScope = (
    tasks: ProposalView["intent"]["tasks"],
    authorizedPaths: string[],
    patch: Partial<ProposalView["intent"]> = {},
  ) => {
    const proposal = proposalWithTasks(tasks);
    return { ...proposal, intent: { ...proposal.intent, ...patch }, authorizedPaths };
  };

  it("mirrors the backend guard: plan-wide scope and intent-wide acceptance", () => {
    expect(proposalTaskIssues(withScope([task({})], ["src/a.ts"])).blocked).toBe(false);
    // A task without files does not block when ops/touches authorize paths.
    expect(proposalTaskIssues(withScope([task({ files: [] })], ["src/a.ts"])).blocked).toBe(false);
    // No authorized path anywhere blocks, even if a task lists files the
    // backend scope computation dropped.
    const noScope = proposalTaskIssues(withScope([task({})], []));
    expect(noScope).toMatchObject({ scopeEmpty: true, blocked: true });
    // One task without acceptance does not block when another carries it,
    // and node-intent invariants count as acceptance too.
    expect(
      proposalTaskIssues(
        withScope([task({ acceptance: ["  "] }), task({ id: "task-2" })], ["src/a.ts"]),
      ).blocked,
    ).toBe(false);
    expect(
      proposalTaskIssues(
        withScope([task({ acceptance: [] })], ["src/a.ts"], {
          nodeIntents: [
            { nodeId: "n1", statement: "s", invariants: ["holds"], acceptance: [] },
          ] as ProposalView["intent"]["nodeIntents"],
        }),
      ).blocked,
    ).toBe(false);
    const noAcceptance = proposalTaskIssues(
      withScope([task({ acceptance: ["  "] })], ["src/a.ts"]),
    );
    expect(noAcceptance).toMatchObject({ acceptanceEmpty: true, blocked: true });
  });

  it("blocks UI tasks without an executable assertion, like the backend", () => {
    const ui = proposalTaskIssues(withScope([task({ files: ["src/App.tsx"] })], ["src/App.tsx"]));
    expect(ui.blocked).toBe(true);
    expect(ui.issues[0]).toMatchObject({ title: "Do it", missingUiAssertion: true });
    const withAssertion = proposalTaskIssues(
      withScope(
        [
          task({
            files: ["src/App.tsx"],
            assertions: [{ kind: "command", command: "pnpm build" }] as never,
          }),
        ],
        ["src/App.tsx"],
      ),
    );
    expect(withAssertion.blocked).toBe(false);
  });

  it("exempts architecture-only and architecture-mode proposals", () => {
    expect(
      proposalTaskIssues(proposalWithTasks([task({ files: [], acceptance: [] })], true)).blocked,
    ).toBe(false);
    expect(
      proposalTaskIssues(
        withScope([task({ files: [], acceptance: [] })], [], { mode: "architecture" }),
      ).blocked,
    ).toBe(false);
    expect(proposalTaskIssues(null).blocked).toBe(false);
    // No tasks alone does not block when scope + acceptance exist elsewhere.
    expect(
      proposalTaskIssues(
        withScope([], ["src/a.ts"], {
          nodeIntents: [
            { nodeId: "n1", statement: "s", invariants: [], acceptance: ["ok"] },
          ] as ProposalView["intent"]["nodeIntents"],
        }),
      ),
    ).toMatchObject({ noTasks: true, blocked: false });
  });
});

describe("isChatActionCurrent", () => {
  const msg = (patch: Partial<ChatMessage>): ChatMessage => ({
    id: "m1",
    role: "assistant",
    kind: "error",
    content: "x",
    createdAt: "2026-01-01T00:00:00.000Z",
    ...patch,
  });

  it("expires plain error retry once the conversation moved on", () => {
    const error = msg({ id: "e1" });
    expect(isChatActionCurrent({ message: error, messages: [error] })).toBe(true);
    expect(
      isChatActionCurrent({
        message: error,
        messages: [error, msg({ id: "u1", role: "user", kind: "text" })],
      }),
    ).toBe(false);
  });

  it("expires scan retry after completion and superseded duplicates", () => {
    const first = msg({ id: "s1", kind: "scan", action: "retry-scan" });
    const second = msg({ id: "s2", kind: "scan", action: "retry-scan" });
    expect(
      isChatActionCurrent({ message: first, messages: [first, second], firstScanComplete: false }),
    ).toBe(false);
    expect(
      isChatActionCurrent({ message: second, messages: [first, second], firstScanComplete: false }),
    ).toBe(true);
    expect(
      isChatActionCurrent({
        message: second,
        messages: [first, second],
        firstScanComplete: true,
        semanticRetryPending: false,
      }),
    ).toBe(false);
    // Accepted-partial: complete but retry still pending stays live.
    expect(
      isChatActionCurrent({
        message: second,
        messages: [first, second],
        firstScanComplete: true,
        semanticRetryPending: true,
      }),
    ).toBe(true);
  });

  it("expires implementation retry for settled versions and later outcomes", () => {
    const retry = msg({ id: "r1", action: "retry-implementation", proposalId: "v1" });
    expect(
      isChatActionCurrent({
        message: retry,
        messages: [retry],
        versionStatus: "pending_implementation",
      }),
    ).toBe(true);
    for (const status of ["verified", "cancelled", "rolled_back", "rejected"] as const) {
      expect(
        isChatActionCurrent({ message: retry, messages: [retry], versionStatus: status }),
      ).toBe(false);
    }
    const landed = msg({ id: "i1", kind: "implementation", proposalId: "v1" });
    expect(
      isChatActionCurrent({
        message: retry,
        messages: [retry, landed],
        versionStatus: "implemented",
      }),
    ).toBe(false);
  });
});

describe("proposalWarnings", () => {
  it("reads proposal warnings defensively", () => {
    expect(proposalWarnings({ warnings: ["dropped 2 ops", "", "  "] })).toEqual(["dropped 2 ops"]);
    expect(proposalWarnings({ intent: { warnings: ["from intent"] } })).toEqual(["from intent"]);
    expect(proposalWarnings({})).toEqual([]);
    expect(proposalWarnings(null)).toEqual([]);
    expect(proposalWarnings({ warnings: "nope" })).toEqual([]);
  });
});

describe("diffVisibleCounts", () => {
  it("previews 10 rows collapsed and reveals all rows expanded", () => {
    expect(diffVisibleCounts(20, 5, false)).toEqual({
      nodeShown: 10,
      edgeShown: 0,
      hidden: 15,
      total: 25,
    });
    expect(diffVisibleCounts(20, 5, true)).toEqual({
      nodeShown: 20,
      edgeShown: 5,
      hidden: 0,
      total: 25,
    });
    expect(diffVisibleCounts(6, 9, false)).toEqual({
      nodeShown: 6,
      edgeShown: 4,
      hidden: 5,
      total: 15,
    });
  });

  it("collapses short lists to nothing and expands to everything", () => {
    expect(diffVisibleCounts(3, 2, false)).toEqual({
      nodeShown: 0,
      edgeShown: 0,
      hidden: 5,
      total: 5,
    });
    expect(diffVisibleCounts(3, 2, true).hidden).toBe(0);
    expect(diffVisibleCounts(0, 0, true).total).toBe(0);
  });
});

describe("retry / undo gates", () => {
  it("disables every retry while busy, generating, or scanning", () => {
    expect(isRetryDisabled({ busy: null, phase: "idle", scanPhase: "ready" })).toBe(false);
    expect(isRetryDisabled({ busy: null, phase: "error", scanPhase: "ready" })).toBe(false);
    expect(isRetryDisabled({ busy: "x", phase: "idle", scanPhase: "ready" })).toBe(true);
    expect(isRetryDisabled({ busy: null, phase: "implementing", scanPhase: "ready" })).toBe(true);
    expect(isRetryDisabled({ busy: null, phase: "idle", scanPhase: "scanning" })).toBe(true);
  });

  it("blocks undo during review and while working", () => {
    expect(undoBlockedReason({ busy: null, phase: "idle", reviewing: false })).toBeNull();
    expect(undoBlockedReason({ busy: null, phase: "idle", reviewing: true })).toBe("reviewing");
    expect(undoBlockedReason({ busy: null, phase: "planning", reviewing: false })).toBe("working");
    expect(undoBlockedReason({ busy: "x", phase: "idle", reviewing: false })).toBe("working");
  });
});

describe("precedingUserMessage", () => {
  const row = (id: string, role: ChatMessage["role"]): ChatMessage => ({
    id,
    role,
    kind: role === "user" ? "text" : "error",
    content: id,
    createdAt: "2026-01-01T00:00:00.000Z",
  });

  it("finds the user turn an error belongs to", () => {
    const messages = [
      row("u1", "user"),
      row("a1", "assistant"),
      row("u2", "user"),
      row("e1", "assistant"),
    ];
    expect(precedingUserMessage(messages, 3)?.id).toBe("u2");
    expect(precedingUserMessage(messages, messages.length)?.id).toBe("u2");
    expect(precedingUserMessage(messages, 0)).toBeNull();
  });
});

describe("shouldAcceptJinEvent (stale / previous-project events)", () => {
  const current = { projectRoot: "/projects/b", lastSeq: 10 };

  it("drops expired events at or below the last applied seq", () => {
    expect(
      shouldAcceptJinEvent(current, { type: "state", projectRoot: "/projects/b", seq: 10 }),
    ).toBe(false);
    expect(
      shouldAcceptJinEvent(current, { type: "state", projectRoot: "/projects/a", seq: 3 }),
    ).toBe(false);
    expect(
      shouldAcceptJinEvent(current, { type: "state", projectRoot: "/projects/b", seq: 11 }),
    ).toBe(true);
  });

  it("drops stream/chat-delete events from the previous project", () => {
    expect(
      shouldAcceptJinEvent(current, { type: "stream", projectRoot: "/projects/a", seq: 11 }),
    ).toBe(false);
    expect(
      shouldAcceptJinEvent(current, { type: "chat-delete", projectRoot: "/projects/a", seq: 11 }),
    ).toBe(false);
    expect(
      shouldAcceptJinEvent(current, { type: "stream", projectRoot: "/projects/b", seq: 11 }),
    ).toBe(true);
    // A domain patch only makes sense on its own project's base state.
    expect(
      shouldAcceptJinEvent(current, { type: "state-patch", projectRoot: "/projects/a", seq: 11 }),
    ).toBe(false);
    expect(
      shouldAcceptJinEvent(current, { type: "state-patch", projectRoot: "/projects/b", seq: 11 }),
    ).toBe(true);
  });

  it("accepts a fresh-seq state event that switches project, and unstamped app events", () => {
    expect(
      shouldAcceptJinEvent(current, { type: "state", projectRoot: "/projects/c", seq: 11 }),
    ).toBe(true);
    expect(shouldAcceptJinEvent(current, { type: "menu" })).toBe(true);
    expect(shouldAcceptJinEvent(current, { type: "error" })).toBe(true);
  });
});

describe("shouldFlushQueue (Stop holds the queue)", () => {
  const base = {
    busy: null,
    phase: "idle" as const,
    reviewing: false,
    heldAfterStop: false,
    queueLength: 1,
  };

  it("flushes when settled and not held", () => {
    expect(shouldFlushQueue(base)).toBe(true);
    expect(shouldFlushQueue({ ...base, phase: "error" })).toBe(true);
  });

  it("never auto-flushes a queue held after Stop", () => {
    expect(shouldFlushQueue({ ...base, heldAfterStop: true })).toBe(false);
    expect(shouldFlushQueue({ ...base, heldAfterStop: true, phase: "error" })).toBe(false);
  });

  it("holds while busy, working, reviewing, or empty", () => {
    expect(shouldFlushQueue({ ...base, busy: "scan" })).toBe(false);
    expect(shouldFlushQueue({ ...base, phase: "implementing" })).toBe(false);
    expect(shouldFlushQueue({ ...base, reviewing: true })).toBe(false);
    expect(shouldFlushQueue({ ...base, queueLength: 0 })).toBe(false);
  });

  it("a queued read-only question may flush during review; a change may not", () => {
    expect(shouldFlushQueue({ ...base, reviewing: true, nextMode: "readonly" })).toBe(true);
    expect(shouldFlushQueue({ ...base, reviewing: true, nextMode: "change" })).toBe(false);
    expect(shouldFlushQueue({ ...base, reviewing: true, nextMode: undefined })).toBe(false);
    // Read-only does not bypass Stop-hold or a running agent.
    expect(
      shouldFlushQueue({ ...base, reviewing: true, nextMode: "readonly", heldAfterStop: true }),
    ).toBe(false);
    expect(
      shouldFlushQueue({ ...base, reviewing: true, nextMode: "readonly", phase: "planning" }),
    ).toBe(false);
  });
});

describe("project drafts", () => {
  it("isolates drafts per project root", () => {
    let drafts = withProjectDraft({}, "/projects/a", "draft for A");
    drafts = withProjectDraft(drafts, "/projects/b", "draft for B");
    expect(draftForProject(drafts, "/projects/a")).toBe("draft for A");
    expect(draftForProject(drafts, "/projects/b")).toBe("draft for B");
    expect(draftForProject(drafts, "/projects/c")).toBe("");
    expect(draftForProject(drafts, null)).toBe("");
    // Clearing A (sent) leaves B untouched.
    drafts = withProjectDraft(drafts, "/projects/a", "");
    expect(draftForProject(drafts, "/projects/a")).toBe("");
    expect(draftForProject(drafts, "/projects/b")).toBe("draft for B");
  });
});
