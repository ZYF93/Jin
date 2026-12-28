import { describe, expect, it } from "vite-plus/test";
import type { ArchNode, ArchSnapshot } from "../../../shared/ledger/types";
import { emptySnapshot } from "../arch/snapshot";
import { ProviderError } from "./provider";
import {
  architectureSummary,
  plannerContextBudget,
  planWithProvider,
  uiTasksMissingAssertions,
} from "./llm-planner";
import { normalizePlan, planApprovalBlockers } from "./normalize-plan";
import type { PlanDraft } from "./plan-types";

process.env.JIN_QUIET = "1";

function node(partial: Partial<ArchNode> & Pick<ArchNode, "id" | "level" | "name">): ArchNode {
  return {
    kind: partial.level === "L0" ? "module" : partial.level === "L1" ? "component" : "method",
    parentId: null,
    path: "",
    file: "",
    symbol: "",
    responsibility: "Responsibility",
    intentId: null,
    status: "active",
    metadata: {},
    introducedIn: "v1",
    updatedIn: "v1",
    lastTouchedIn: null,
    ...partial,
  };
}

function populatedSnapshot(): ArchSnapshot {
  const snapshot = emptySnapshot();
  snapshot.nodes["l0:system"] = node({
    id: "l0:system",
    level: "L0",
    kind: "system",
    name: "Jin",
    responsibility: "Root system",
  });
  snapshot.nodes["l0:module"] = node({
    id: "l0:module",
    level: "L0",
    name: "Architecture",
    parentId: "l0:system",
    path: "src/arch",
  });
  for (let index = 0; index < 30; index += 1) {
    const id = `l1:${index}`;
    snapshot.nodes[id] = node({
      id,
      level: "L1",
      name: `Unit${index}`,
      parentId: "l0:module",
      file: `src/arch/unit-${index}.ts`,
      responsibility: `A deliberately verbose responsibility line for unit ${index}.`,
    });
    snapshot.nodes[`facet:${index}`] = node({
      id: `facet:${index}`,
      level: "facet",
      name: `field${index}`,
      parentId: id,
      file: `src/arch/unit-${index}.ts`,
      symbol: `field${index}`,
    });
  }
  return snapshot;
}

describe("plannerContextBudget", () => {
  it("scales with the context window and compaction ratio", () => {
    expect(plannerContextBudget(128_000, 0.8)).toBe(204_800);
    expect(plannerContextBudget(32_000, 0.5)).toBe(32_000);
  });

  it("clamps tiny and invalid windows to a usable floor", () => {
    expect(plannerContextBudget(1_000, 0.1)).toBe(8_000);
    expect(plannerContextBudget(0, 0)).toBe(8_000);
    expect(plannerContextBudget(Number.NaN, 0.8)).toBe(8_000);
  });
});

describe("architectureSummary", () => {
  it("keeps every node when no budget is supplied", () => {
    const summary = architectureSummary(populatedSnapshot());

    expect(summary).toContain("l0:system");
    expect(summary).toContain("l1:29");
    expect(summary).toContain("facet:29");
    expect(summary).toContain("L1 (30):");
    expect(summary).toContain("Facets (30):");
    expect(summary).not.toContain("compacted");
  });

  it("compacts L1 and facets while preserving L0 anchors", () => {
    const summary = architectureSummary(populatedSnapshot(), 900);

    expect(summary).toContain("l0:system");
    expect(summary).toContain("l0:module");
    expect(summary).toContain("L1 (30):");
    expect(summary).toContain("Facets (30):");
    expect(summary).toMatch(/compacted \d+ L1 and \d+ facet nodes/);
    expect(summary).not.toContain("facet:29");
  });
});

describe("planWithProvider classification", () => {
  const config = {
    kind: "openai-compatible" as const,
    baseUrl: "https://provider.test/v1",
    model: "test-model",
    apiKey: null,
    reasoningEffort: "auto" as const,
    contextWindow: 128_000,
    compactionRatio: 0.8,
    inputPricePerMillion: 0,
    outputPricePerMillion: 0,
  };

  async function withResponse(
    payload: Record<string, unknown>,
    run: (body: Record<string, unknown>) => Promise<void>,
  ): Promise<void> {
    const original = globalThis.fetch;
    let requestBody: Record<string, unknown> = {};
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      for (const key of Object.keys(requestBody)) delete requestBody[key];
      Object.assign(
        requestBody,
        JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Record<string, unknown>,
      );
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify(payload) } }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;
    try {
      await run(requestBody);
    } finally {
      globalThis.fetch = original;
    }
  }

  it("returns a conversational reply without creating a proposal", async () => {
    await withResponse({ kind: "chat", message: "Hello from the model." }, async () => {
      const draft = await planWithProvider(config, "Hi, how are you?", {
        snapshot: emptySnapshot(),
        skills: "",
        reuseSummary: "",
      });
      expect(draft.kind).toBe("chat");
      expect(draft.assistantMessage).toBe("Hello from the model.");
      expect(draft.ops).toEqual([]);
      expect(draft.nodeIntents).toEqual([]);
      expect(draft.tasks).toEqual([]);
    });
  });

  it("keeps planning behavior and passes recent history to the model", async () => {
    await withResponse(
      {
        kind: "plan",
        title: "Add a unit",
        goal: "Add the unit",
        message: "Review this change",
        tasks: [
          {
            title: "Add the unit",
            acceptance: ["The unit returns a value"],
            files: ["src/unit.ts", "src/unit.test.ts"],
            dependsOn: [],
          },
        ],
        nodeIntents: [],
        ops: [],
      },
      async (body) => {
        const draft = await planWithProvider(config, "Now add it", {
          snapshot: emptySnapshot(),
          skills: "",
          reuseSummary: "",
          history: [
            { role: "user", content: "We discussed a new unit." },
            { role: "assistant", content: "Understood." },
          ],
        });
        expect(draft.kind).toBe("plan");
        expect(draft.title).toBe("Add a unit");
        expect(draft.tasks[0]?.files).toEqual(["src/unit.ts", "src/unit.test.ts"]);
        const messages = body.messages as Array<{ role: string; content: string }>;
        const user = messages.find((message) => message.role === "user");
        expect(user?.content).toContain("Assistant: Understood.");
        expect(user?.content).toContain("Now add it");
      },
    );
  });

  it("injects AGENTS.md rules into the planning prompt", async () => {
    await withResponse(
      { kind: "plan", title: "T", goal: "G", ops: [], tasks: [], nodeIntents: [] },
      async (body) => {
        await planWithProvider(config, "Change it", {
          snapshot: emptySnapshot(),
          skills: "",
          reuseSummary: "",
          rules: "Always use pnpm. Never touch .jin/.",
        });
        const messages = body.messages as Array<{ role: string; content: string }>;
        const user = messages.find((message) => message.role === "user");
        expect(user?.content).toContain("Rules from AGENTS.md (must be respected):");
        expect(user?.content).toContain("Always use pnpm. Never touch .jin/.");
      },
    );
  });

  it("treats a response without a kind as a plan for compatibility", async () => {
    await withResponse({ title: "Legacy", goal: "Legacy plan", ops: [] }, async () => {
      const draft = await planWithProvider(config, "Change it", {
        snapshot: emptySnapshot(),
        skills: "",
        reuseSummary: "",
      });
      expect(draft.kind).toBe("plan");
      expect(draft.title).toBe("Legacy");
    });
  });

  it("unwraps a single nested container object", async () => {
    await withResponse(
      {
        data: {
          kind: "plan",
          title: "Wrapped",
          goal: "Wrapped goal",
          ops: [],
          nodeIntents: [],
          tasks: [],
        },
      },
      async () => {
        const draft = await planWithProvider(config, "Change it", {
          snapshot: emptySnapshot(),
          skills: "",
          reuseSummary: "",
        });
        expect(draft.kind).toBe("plan");
        expect(draft.title).toBe("Wrapped");
      },
    );
  });

  it("accepts common title/goal aliases", async () => {
    await withResponse(
      { kind: "plan", name: "Aliased", description: "Aliased goal", ops: [] },
      async () => {
        const draft = await planWithProvider(config, "Change it", {
          snapshot: emptySnapshot(),
          skills: "",
          reuseSummary: "",
        });
        expect(draft.kind).toBe("plan");
        expect(draft.title).toBe("Aliased");
        expect(draft.goal).toBe("Aliased goal");
      },
    );
  });

  it("repairs once when the first response lacks title and goal", async () => {
    const original = globalThis.fetch;
    const payloads = [
      { message: "Let me think about it." },
      { kind: "plan", title: "Repaired", goal: "Repaired goal", ops: [], tasks: [] },
    ];
    let call = 0;
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      const payload = payloads[Math.min(call, payloads.length - 1)];
      call += 1;
      if (call === 2) {
        const rawBody = typeof init?.body === "string" ? init.body : "{}";
        const messages = JSON.parse(rawBody).messages as Array<{
          content: string;
        }>;
        expect(messages[messages.length - 1]?.content).toContain("title");
      }
      return new Response(
        JSON.stringify({ choices: [{ message: { content: JSON.stringify(payload) } }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;
    try {
      const draft = await planWithProvider(config, "Change it", {
        snapshot: emptySnapshot(),
        skills: "",
        reuseSummary: "",
      });
      expect(draft.kind).toBe("plan");
      expect(draft.title).toBe("Repaired");
    } finally {
      globalThis.fetch = original;
    }
  });

  it("reports the raw model JSON when the schema still does not match", async () => {
    await withResponse({ kind: "plan", summary: "No title here" }, async () => {
      let failure: unknown;
      try {
        await planWithProvider(config, "Change it", {
          snapshot: emptySnapshot(),
          skills: "",
          reuseSummary: "",
        });
      } catch (error) {
        failure = error;
      }
      expect(failure).toBeInstanceOf(ProviderError);
      expect((failure as Error).message).toContain("missing title or goal");
      expect((failure as { details?: string }).details).toContain("No title here");
    });
  });

  it("surfaces a plan answer that only asks a question as a chat reply", async () => {
    await withResponse(
      {
        kind: "plan",
        message: "Which file should the unit live in? The architecture has two candidates.",
        tasks: [],
        nodeIntents: [],
        ops: [],
      },
      async () => {
        const draft = await planWithProvider(config, "Add it somewhere", {
          snapshot: emptySnapshot(),
          skills: "",
          reuseSummary: "",
        });
        expect(draft.kind).toBe("chat");
        expect(draft.assistantMessage).toContain("Which file");
        expect(draft.ops).toEqual([]);
      },
    );
  });

  it("keeps a real plan with a goal even when it has no ops", async () => {
    await withResponse(
      {
        kind: "plan",
        title: "Document the module",
        goal: "Add a README for the module",
        message: "Review the documentation intent",
        tasks: [{ title: "Write the README", acceptance: ["README exists"] }],
        nodeIntents: [],
        ops: [],
      },
      async () => {
        const draft = await planWithProvider(config, "Document it", {
          snapshot: emptySnapshot(),
          skills: "",
          reuseSummary: "",
        });
        expect(draft.kind).toBe("plan");
        expect(draft.title).toBe("Document the module");
      },
    );
  });
});

describe("planner parse drops and empty plans", () => {
  const config = {
    kind: "openai-compatible" as const,
    baseUrl: "https://provider.test/v1",
    model: "test-model",
    apiKey: "test-key",
    reasoningEffort: "auto" as const,
    contextWindow: 128_000,
    compactionRatio: 0.8,
    inputPricePerMillion: 0,
    outputPricePerMillion: 0,
  };

  async function draftFor(payload: Record<string, unknown>) {
    const original = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({ choices: [{ message: { content: JSON.stringify(payload) } }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      )) as typeof fetch;
    try {
      return await planWithProvider(config, "Change it", {
        snapshot: emptySnapshot(),
        skills: "",
        reuseSummary: "",
      });
    } finally {
      globalThis.fetch = original;
    }
  }

  it("counts dropped illegal ops and fields in warnings instead of silently continuing", async () => {
    const draft = await draftFor({
      kind: "plan",
      title: "Add a unit",
      goal: "Add the unit",
      message: "Review",
      tasks: [
        {
          title: "Add the unit",
          acceptance: ["works", 42],
          files: ["src/unit.ts"],
          dependsOn: [],
        },
        { acceptance: ["no title"] },
      ],
      nodeIntents: [{ nodeId: "", statement: "missing id" }],
      ops: [
        { op: "node.add", node: { level: "L9", kind: "component", name: "Bad" } },
        { op: "node.explode", id: "x" },
        "not-an-op",
        {
          op: "node.add",
          node: {
            id: "new:unit",
            level: "L1",
            kind: "component",
            parentId: null,
            name: "Unit",
            path: "src/unit.ts",
            file: "src/unit.ts",
            symbol: "",
            responsibility: "Does the thing",
            status: "planned",
            metadata: {},
          },
        },
      ],
    });
    expect(draft.kind).toBe("plan");
    expect(draft.ops).toHaveLength(1);
    expect(draft.warnings?.join("\n")).toContain("丢弃了 3 条不合法的架构操作");
    expect(draft.warnings?.join("\n")).toContain("丢弃了 1 条不合法的任务");
    expect(draft.warnings?.join("\n")).toContain("丢弃了 1 条不合法的节点意图");
    expect(draft.warnings?.join("\n")).toContain("丢弃了 1 个不合法的字段");
  });

  it("annotates a chat reply that carried discarded plan ops", async () => {
    const draft = await draftFor({
      kind: "chat",
      message: "Sure, done.",
      ops: [{ op: "node.remove", id: "x" }],
      tasks: [{ title: "Sneaky", acceptance: ["done"] }],
    });
    expect(draft.kind).toBe("chat");
    expect(draft.ops).toEqual([]);
    expect(draft.assistantMessage).toContain("未生成计划");
    expect(draft.assistantMessage).toContain("2 条计划内容");
    expect(draft.warnings?.join("\n")).toContain("已丢弃");
  });

  it("marks an empty plan (title/goal only) as 未生成计划 in warnings", async () => {
    const draft = await draftFor({
      kind: "plan",
      title: "Do something",
      goal: "Something",
      message: "Review",
      tasks: [],
      nodeIntents: [],
      ops: [],
    });
    expect(draft.warnings?.join("\n")).toContain("未生成计划");
  });

  it("marks a plan answer missing title/goal as 未生成计划 when downgraded to chat", async () => {
    const draft = await draftFor({
      kind: "plan",
      message: "Which file should it live in?",
      tasks: [],
      nodeIntents: [],
      ops: [],
    });
    expect(draft.kind).toBe("chat");
    expect(draft.assistantMessage).toContain("未生成计划");
    expect(draft.assistantMessage).toContain("Which file");
  });
});

describe("normalizePlan blocking validation", () => {
  function plan(partial: Partial<PlanDraft>): PlanDraft {
    return {
      kind: "plan",
      title: "Change",
      goal: "Change it",
      tasks: [],
      nodeIntents: [],
      ops: [],
      reuseQuery: "",
      assistantMessage: "Review",
      ...partial,
    };
  }

  it("warns blocking when tasks authorize no files and no op points at a file", () => {
    const normalized = normalizePlan(
      plan({
        tasks: [{ title: "Edit", acceptance: ["it works"], files: [] }],
      }),
      emptySnapshot(),
      "v1",
    );
    expect(normalized.warnings.join("\n")).toContain("【阻断】");
    expect(normalized.warnings.join("\n")).toContain("没有授权任何源文件路径");
    expect(normalized.warnings.join("\n")).not.toContain("验收标准");
  });

  it("warns blocking when acceptance criteria are empty everywhere", () => {
    const normalized = normalizePlan(
      plan({
        tasks: [{ title: "Edit", acceptance: [], files: ["src/unit.ts"] }],
      }),
      emptySnapshot(),
      "v1",
    );
    expect(normalized.warnings.join("\n")).toContain("没有任何验收标准");
    expect(normalized.warnings.join("\n")).not.toContain("源文件路径");
  });

  it("does not warn when files and acceptance are present, or an op authorizes the file", () => {
    const withFiles = normalizePlan(
      plan({
        tasks: [{ title: "Edit", acceptance: ["it works"], files: ["src/unit.ts"] }],
      }),
      emptySnapshot(),
      "v1",
    );
    expect(withFiles.warnings).toEqual([]);

    const viaOp = normalizePlan(
      plan({
        tasks: [{ title: "Edit", acceptance: ["it works"], files: [] }],
        ops: [
          {
            op: "node.add",
            node: {
              id: "new:unit",
              level: "L1",
              kind: "component",
              parentId: null,
              name: "Unit",
              path: "src/unit.ts",
              file: "src/unit.ts",
              symbol: "",
              responsibility: "Does the thing",
              status: "planned",
              metadata: {},
            },
          },
        ],
      }),
      emptySnapshot(),
      "v1",
    );
    expect(viaOp.warnings.join("\n")).not.toContain("【阻断】");
  });

  it("merges planner warnings and shares blocker wording with the approve guard", () => {
    const normalized = normalizePlan(
      plan({
        tasks: [{ title: "Edit", acceptance: [], files: [] }],
        warnings: ["解析时丢弃了 2 条不合法的架构操作"],
      }),
      emptySnapshot(),
      "v1",
    );
    expect(normalized.warnings[0]).toContain("丢弃了 2 条");
    expect(planApprovalBlockers({ scopeEmpty: true, acceptanceEmpty: true })).toHaveLength(2);
    expect(planApprovalBlockers({ scopeEmpty: false, acceptanceEmpty: false })).toEqual([]);
  });
});

describe("planner repair labelling + language (mid-change 18)", () => {
  const config = {
    kind: "openai-compatible" as const,
    baseUrl: "https://provider.test/v1",
    model: "test-model",
    apiKey: "test-key",
    reasoningEffort: "auto" as const,
    contextWindow: 128_000,
    compactionRatio: 0.8,
    inputPricePerMillion: 0,
    outputPricePerMillion: 0,
  };

  it("fires onRepair before the extra schema-repair call", async () => {
    const original = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      const content =
        calls === 1
          ? JSON.stringify({ kind: "plan" })
          : JSON.stringify({ kind: "chat", message: "repaired" });
      return new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    try {
      let repairs = 0;
      const draft = await planWithProvider(config, "hi", {
        snapshot: emptySnapshot(),
        skills: "",
        reuseSummary: "",
        language: "en",
        onRepair: () => {
          repairs += 1;
        },
      });
      expect(calls).toBe(2);
      expect(repairs).toBe(1);
      expect(draft.assistantMessage).toBe("repaired");
    } finally {
      globalThis.fetch = original;
    }
  });

  it("blocker warnings follow the requested language", () => {
    const en = planApprovalBlockers({ scopeEmpty: true, acceptanceEmpty: true }, "en");
    expect(en.join("\n")).toContain("[Blocking]");
    expect(en.join("\n")).not.toContain("阻断");
    const zh = planApprovalBlockers({ scopeEmpty: true, acceptanceEmpty: false }, "zh");
    expect(zh[0]).toContain("阻断");
  });
});

describe("planner deterministic assertions", () => {
  const config = {
    kind: "openai-compatible" as const,
    baseUrl: "https://provider.test/v1",
    model: "test-model",
    apiKey: "test-key",
    reasoningEffort: "auto" as const,
    contextWindow: 128_000,
    compactionRatio: 0.8,
    inputPricePerMillion: 0,
    outputPricePerMillion: 0,
  };

  it("parses task/node-intent assertions and counts invalid ones as drops", async () => {
    const original = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  kind: "plan",
                  title: "Add unit",
                  goal: "Add it",
                  message: "Review",
                  tasks: [
                    {
                      title: "Add unit",
                      acceptance: [],
                      assertions: [
                        { kind: "export-exists", path: "src/unit.ts", symbol: "createUnit" },
                        { kind: "grep", pattern: "([" },
                        { kind: "file-exists", path: "../escape.ts" },
                      ],
                      files: ["src/unit.ts"],
                      dependsOn: [],
                    },
                  ],
                  nodeIntents: [],
                  ops: [],
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )) as typeof fetch;
    try {
      const draft = await planWithProvider(config, "Add it", {
        snapshot: emptySnapshot(),
        skills: "",
        reuseSummary: "",
      });
      expect(draft.tasks[0]?.assertions).toEqual([
        { kind: "export-exists", path: "src/unit.ts", symbol: "createUnit" },
      ]);
      expect(draft.warnings?.join("\n")).toContain("2");
      // Assertions alone satisfy the empty-acceptance blocker in normalize.
      const normalized = normalizePlan(draft, emptySnapshot(), "v1");
      expect(normalized.warnings.join("\n")).not.toContain("验收标准");
    } finally {
      globalThis.fetch = original;
    }
  });

  it("normalize passes node-intent assertions through and counts them as acceptance", () => {
    const snapshot = populatedSnapshot();
    const existingId = Object.keys(snapshot.nodes)[0] as string;
    const normalized = normalizePlan(
      {
        kind: "plan",
        title: "T",
        goal: "G",
        tasks: [{ title: "Edit", acceptance: [], files: ["src/unit.ts"] }],
        nodeIntents: [
          {
            nodeId: existingId,
            statement: "s",
            invariants: [],
            acceptance: [],
            assertions: [{ kind: "file-exists", path: "src/unit.ts" }],
          },
        ],
        ops: [],
        reuseQuery: "",
        assistantMessage: "Review",
      },
      snapshot,
      "v1",
    );
    expect(normalized.nodeIntents[0]?.assertions).toEqual([
      { kind: "file-exists", path: "src/unit.ts" },
    ]);
    expect(normalized.warnings.join("\n")).not.toContain("验收标准");
  });
});

describe("frontend planner checklist + UI assertions", () => {
  it("flags UI tasks without executable assertions only", () => {
    expect(
      uiTasksMissingAssertions([
        { title: "Panel", files: ["src/Panel.tsx"] },
        { title: "Panel2", files: ["src/Panel2.tsx"], assertions: [{ kind: "grep" }] },
        {
          title: "Panel3",
          files: ["src/Panel3.tsx"],
          browserAssertions: [{ kind: "browser", route: "/" }],
        },
        { title: "Logic", files: ["src/logic.ts"] },
        { title: "Style", files: ["src/app.css"], assertions: [] },
      ]),
    ).toEqual(["Panel", "Style"]);
  });
});

describe("frontend checklist reaches the planner prompt", () => {
  it("injects loading/error/empty/disabled/permission/i18n/ripple and warns on assertion-less UI tasks", async () => {
    const original = globalThis.fetch;
    let systemPrompt = "";
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
        messages?: Array<{ role: string; content: string }>;
      };
      systemPrompt = body.messages?.find((m) => m.role === "system")?.content ?? "";
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  kind: "plan",
                  title: "Add panel",
                  goal: "Add panel",
                  message: "Review",
                  tasks: [
                    {
                      title: "Add panel",
                      acceptance: ["Panel shows data"],
                      files: ["src/Panel.tsx"],
                      dependsOn: [],
                    },
                  ],
                  nodeIntents: [],
                  ops: [],
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;
    try {
      const draft = await planWithProvider(
        {
          kind: "openai-compatible",
          baseUrl: "https://provider.test/v1",
          model: "test-model",
          apiKey: "test-key",
        } as never,
        "Add a panel",
        { snapshot: emptySnapshot(), skills: "", reuseSummary: "", language: "en" },
      );
      for (const term of [
        "loading state",
        "error state",
        "empty state",
        "disabled",
        "permission",
        "i18n",
        "ripple",
      ]) {
        expect(systemPrompt.toLowerCase()).toContain(term);
      }
      expect(draft.warnings?.join("\n")).toContain("UI assertion missing");
      expect(draft.warnings?.join("\n")).toContain("Add panel");
    } finally {
      globalThis.fetch = original;
    }
  });
});

describe("planner browser assertions", () => {
  const config = {
    kind: "openai-compatible" as const,
    baseUrl: "https://provider.test/v1",
    model: "test-model",
    apiKey: "test-key",
    reasoningEffort: "auto" as const,
    contextWindow: 128_000,
    compactionRatio: 0.8,
    inputPricePerMillion: 0,
    outputPricePerMillion: 0,
  };

  it("parses task/node-intent browserAssertions, drops invalid DSL, teaches it in the prompt", async () => {
    const original = globalThis.fetch;
    let systemPrompt = "";
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
        messages?: Array<{ role: string; content: string }>;
      };
      systemPrompt = body.messages?.find((m) => m.role === "system")?.content ?? "";
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  kind: "plan",
                  title: "Add panel",
                  goal: "Add it",
                  message: "Review",
                  tasks: [
                    {
                      title: "Add panel",
                      acceptance: [],
                      browserAssertions: [
                        {
                          kind: "browser",
                          route: "/panel",
                          steps: [{ action: "expect-text", text: "Panel" }],
                        },
                        { kind: "browser", route: "https://evil.example/" },
                        { kind: "browser", route: "/", script: "alert(1)" },
                      ],
                      files: ["src/Panel.tsx"],
                      dependsOn: [],
                    },
                  ],
                  nodeIntents: [
                    {
                      nodeId: "new:panel",
                      statement: "s",
                      invariants: [],
                      acceptance: [],
                      browserAssertions: [{ kind: "browser", route: "/#/panel" }],
                    },
                  ],
                  ops: [],
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;
    try {
      const draft = await planWithProvider(config, "Add it", {
        snapshot: emptySnapshot(),
        skills: "",
        reuseSummary: "",
      });
      expect(draft.tasks[0]?.browserAssertions).toEqual([
        {
          kind: "browser",
          route: "/panel",
          steps: [{ action: "expect-text", text: "Panel" }],
        },
      ]);
      expect(draft.nodeIntents[0]?.browserAssertions).toEqual([
        { kind: "browser", route: "/#/panel" },
      ]);
      // The two invalid DSL entries count as dropped fields, and the UI
      // task is not flagged: a browser assertion is its executable assertion.
      expect(draft.warnings?.join("\n")).toContain("2");
      expect(draft.warnings?.join("\n") ?? "").not.toContain("Add panel");
      expect(systemPrompt).toContain('"browserAssertions"');
      expect(systemPrompt).toContain("expect-text");
      expect(systemPrompt).toContain("NO script/evaluate field");
      // Browser assertions alone satisfy the empty-acceptance blocker.
      const normalized = normalizePlan(draft, emptySnapshot(), "v1");
      expect(normalized.warnings.join("\n")).not.toContain("验收标准");
    } finally {
      globalThis.fetch = original;
    }
  });
});
