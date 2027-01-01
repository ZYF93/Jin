import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import type { ArchNode, ArchSnapshot, Intent } from "../../../shared/ledger/types";
import { emptySnapshot } from "../arch/snapshot";
import { resilientProviderFetch } from "./provider";
import {
  architectureFactLookup,
  isReadOnlyToolAllowed,
  lookupGateError,
  shellLookupError,
  TOOL_HIERARCHY_RULES,
  architectureSummary,
  ekoLlmConfig,
  ekoUsageOf,
  MAX_STAGED_BYTES,
  normalizeProjectPath,
  runEkoCoder,
  StagedWorkspace,
  type EkoModule,
  withImageFetch,
} from "./eko-runtime";

const roots: string[] = [];

function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), "jin-eko-"));
  roots.push(root);
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "counter.ts"), "export const count = 0;\n", "utf8");
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function archNode(id: string, name: string, file: string): ArchNode {
  return {
    id,
    level: "L1",
    kind: "component",
    parentId: null,
    name,
    path: file,
    file,
    symbol: "",
    responsibility: `${name} responsibility.`,
    intentId: null,
    status: "active",
    metadata: {},
    introducedIn: "v1",
    updatedIn: "v1",
    lastTouchedIn: null,
  };
}

describe("StagedWorkspace", () => {
  it("stages complete writes and deletes without touching disk", () => {
    const root = fixture();
    const workspace = new StagedWorkspace(root);

    expect(workspace.read("src/counter.ts")).toContain("count = 0");
    workspace.stageWrite("src/counter.ts", "export const count = 1;\n");
    workspace.stageWrite("src/new.ts", "export const added = true;\n");
    workspace.stageDelete("src/old.ts");
    workspace.stageDelete("src/old.ts");

    expect(readFileSync(join(root, "src", "counter.ts"), "utf8")).toContain("count = 0");
    expect(workspace.read("src/counter.ts")).toContain("count = 1");
    expect(workspace.toEdits()).toEqual([
      { path: "src/counter.ts", content: "export const count = 1;\n" },
      { path: "src/new.ts", content: "export const added = true;\n" },
      { path: "src/old.ts", delete: true },
    ]);
  });

  it("seed does not fire onChange; write/delete fire full snapshots (H11)", () => {
    const root = fixture();
    const snapshots: Array<Array<{ path: string; content?: string; delete?: boolean }>> = [];
    const workspace = new StagedWorkspace(root, MAX_STAGED_BYTES, undefined, (edits) => {
      snapshots.push(edits.map((edit) => ({ ...edit })));
    });
    workspace.seed([{ path: "src/counter.ts", content: "export const count = 1;\n" }]);
    // H11: seeding retained edits must not re-persist (and downgrade) them.
    expect(snapshots).toHaveLength(0);
    workspace.stageWrite("src/new.ts", "export const added = true;\n");
    workspace.stageDelete("src/counter.ts");
    expect(snapshots).toHaveLength(2);
    expect(snapshots[0]).toHaveLength(2);
    expect(snapshots[1]).toContainEqual({ path: "src/counter.ts", delete: true });
    // A throwing persistence callback must never fail staging.
    const fragile = new StagedWorkspace(root, MAX_STAGED_BYTES, undefined, () => {
      throw new Error("disk full");
    });
    expect(() => fragile.stageWrite("src/ok.ts", "export const ok = 1;\n")).not.toThrow();
    expect(fragile.size).toBe(1);
  });

  it("rejects ledger, toolchain, escape and absolute paths", () => {
    const root = fixture();
    const workspace = new StagedWorkspace(root);
    for (const path of [
      ".jin/wal.jsonl",
      ".git/config",
      "node_modules/pkg/index.js",
      "dist/app.js",
      "../outside.ts",
      "/etc/passwd",
      "C:/Windows/system32/drivers/etc/hosts",
      "",
    ]) {
      expect(() => workspace.stageWrite(path, "x")).toThrow();
    }
    expect(() => normalizeProjectPath("src/../src/ok.ts")).toThrow();
    expect(normalizeProjectPath("./src/ok.ts")).toBe("src/ok.ts");
  });

  it("enforces the staged edit size limit", () => {
    const root = fixture();
    const workspace = new StagedWorkspace(root, 8);
    expect(() => workspace.stageWrite("src/big.ts", "123456789")).toThrow(/edit limit/);
    expect(workspace.stageWrite("src/small.ts", "12345678").bytes).toBe(8);
    expect(MAX_STAGED_BYTES).toBe(2 * 1024 * 1024);
  });

  it("refuses to stage added lines that look like secrets (redacted)", () => {
    const root = fixture();
    const workspace = new StagedWorkspace(root);
    const fake = `ghp_${"A1b2C3d4".repeat(5)}`; // jin-allow-secret
    expect(() => workspace.stageWrite("src/config.ts", `const k = "${fake}";\n`)).toThrow(
      /look like secrets.*github-token/,
    );
    expect(workspace.size).toBe(0);
    // Env reference stages fine.
    workspace.stageWrite("src/config.ts", "const k = process.env.GITHUB_TOKEN;\n");
    expect(workspace.size).toBe(1);
  });

  it("refuses to read a file deleted in the same run", () => {
    const root = fixture();
    const workspace = new StagedWorkspace(root);
    workspace.stageDelete("src/counter.ts");
    expect(() => workspace.read("src/counter.ts")).toThrow(/deleted/);
  });

  it("refuses to read through a symlink that escapes the workspace", () => {
    const root = fixture();
    const outside = mkdtempSync(join(tmpdir(), "jin-eko-outside-"));
    roots.push(outside);
    writeFileSync(join(outside, "secret.txt"), "secret");
    symlinkSync(outside, join(root, "src", "outside"), "dir");
    const workspace = new StagedWorkspace(root);
    expect(() => workspace.read("src/outside/secret.txt")).toThrow(/outside the workspace/);
  });

  it("canonicalizes equivalent path spellings and still rejects escapes", () => {
    for (const path of [
      "src/ok.ts",
      "./src/ok.ts",
      "src/./ok.ts",
      "src//ok.ts",
      ".//src///./ok.ts",
      "src\\ok.ts",
      "./src\\./ok.ts",
    ]) {
      expect(normalizeProjectPath(path)).toBe("src/ok.ts");
    }
    for (const path of [
      "../ok.ts",
      "src/../../ok.ts",
      "src/../ok.ts",
      "./../ok.ts",
      "a/b/../../../ok.ts",
      ".",
      "./",
      "./.git/config",
      ".//.git/config",
    ]) {
      expect(() => normalizeProjectPath(path)).toThrow();
    }
  });

  it("rejects out-of-scope writes, patches and deletes immediately, listing approved paths", () => {
    const root = fixture();
    const workspace = new StagedWorkspace(root, MAX_STAGED_BYTES, [
      "src/counter.ts",
      "src/counter.test.ts",
    ]);

    expect(() => workspace.stageWrite("src/helper.ts", "export const h = 1;\n")).toThrow(
      /outside the approved implementation scope: src\/helper\.ts/,
    );
    expect(() => workspace.stageWrite("src/helper.ts", "x")).toThrow(/src\/counter\.ts/);
    expect(() => workspace.stageDelete("src/helper.ts")).toThrow(
      /outside the approved implementation scope/,
    );
    expect(() =>
      workspace.stagePatch(
        "--- /dev/null\n+++ b/src/helper.ts\n@@ -0,0 +1 @@\n+export const h = 1;\n",
      ),
    ).toThrow(/outside the approved implementation scope: src\/helper\.ts/);
    expect(workspace.toEdits()).toEqual([]);

    // An equivalent spelling of an approved path is accepted and canonicalized.
    expect(workspace.stageWrite("./src/./counter.ts", "export const count = 1;\n").path).toBe(
      "src/counter.ts",
    );

    // A multi-file patch with one out-of-scope target stages nothing at all.
    expect(() =>
      workspace.stagePatch(
        [
          "--- /dev/null",
          "+++ b/src/counter.test.ts",
          "@@ -0,0 +1 @@",
          "+export {};",
          "--- /dev/null",
          "+++ b/src/helper.ts",
          "@@ -0,0 +1 @@",
          "+export {};",
          "",
        ].join("\n"),
      ),
    ).toThrow(/outside the approved implementation scope: src\/helper\.ts/);
    expect(workspace.toEdits()).toEqual([
      { path: "src/counter.ts", content: "export const count = 1;\n" },
    ]);

    // Reads are not scope-restricted.
    writeFileSync(join(root, "src", "helper.ts"), "export const h = 1;\n", "utf8");
    expect(workspace.read("src/helper.ts")).toContain("h = 1");
  });

  it("denies every write when the approved scope is empty", () => {
    const root = fixture();
    const workspace = new StagedWorkspace(root, MAX_STAGED_BYTES, []);
    expect(() => workspace.stageWrite("src/counter.ts", "x")).toThrow(
      /No paths are approved for writing/,
    );
    expect(workspace.toEdits()).toEqual([]);
  });
});

describe("architectureSummary", () => {
  it("includes layers, relationships and the approved intent", () => {
    const snapshot: ArchSnapshot = {
      ...emptySnapshot(),
      nodes: {
        module: archNode("module", "Counter", "src/counter.ts"),
        hook: archNode("hook", "useCounter", "src/use-counter.ts"),
      },
      edges: {
        "edge-1": {
          id: "edge-1",
          from: "hook",
          to: "module",
          kind: "uses",
          metadata: {},
          introducedIn: "v1",
        },
      },
    };
    const intent: Intent = {
      id: "intent",
      versionId: "version",
      title: "Add reset",
      goal: "Let the counter reset to zero.",
      tasks: [],
      nodeIntents: [
        {
          nodeId: "module",
          facetId: "facet",
          statement: "Expose reset().",
          invariants: [],
          acceptance: [],
        },
      ],
      author: { id: "actor", kind: "user", name: "Tester", email: "" },
      createdAt: new Date().toISOString(),
    };
    const text = architectureSummary(snapshot, intent);
    expect(text).toContain("Counter");
    expect(text).toContain("useCounter");
    expect(text).toContain("hook -[uses]-> module");
    expect(text).toContain("Add reset: Let the counter reset to zero.");
    expect(text).toContain("module#facet: Expose reset().");
  });
});

describe("ekoLlmConfig", () => {
  it("maps Jin's provider settings to an OpenAI-compatible Eko LLM", () => {
    const config = ekoLlmConfig({
      root: "/tmp",
      provider: {
        kind: "openai-compatible",
        baseUrl: "http://127.0.0.1:8787/v1",
        model: "mock-model",
        apiKey: "secret",
      },
      system: "",
      task: "",
      temperature: 0.1,
      maxTokens: 4000,
      signal: new AbortController().signal,
      snapshot: emptySnapshot(),
      intent: {} as Intent,
      ops: [],
      reusePlan: null,
      searchCode: () => [],
    });
    expect(config).toEqual({
      provider: "openai-compatible",
      model: "mock-model",
      apiKey: "secret",
      fetch: resilientProviderFetch,
      config: {
        baseURL: "http://127.0.0.1:8787/v1",
        temperature: 0.1,
        maxOutputTokens: 4000,
      },
    });
  });

  it("uses a local placeholder key for keyless Ollama-style endpoints", () => {
    const config = ekoLlmConfig({
      root: "/tmp",
      provider: {
        kind: "ollama",
        baseUrl: "http://127.0.0.1:11434/v1",
        model: "qwen",
        apiKey: null,
      },
      system: "",
      task: "",
      temperature: 0,
      maxTokens: 1024,
      signal: new AbortController().signal,
      snapshot: emptySnapshot(),
      intent: {} as Intent,
      ops: [],
      reusePlan: null,
      searchCode: () => [],
    });
    expect(config.apiKey).toBe("jin-local");
  });
});

describe("runEkoCoder callbacks", () => {
  it("forwards thinking, tool calls, results and errors to the activity feed", async () => {
    const root = fixture();
    let onMessage: ((message: Record<string, unknown>) => Promise<void>) | null = null;
    const fakeModule = {
      config: {},
      Agent: class {},
      buildSimpleAgentWorkflow: (input: { taskId: string }) => ({ taskId: input.taskId }),
      Eko: class {
        constructor(options: {
          callback: { onMessage: (m: Record<string, unknown>) => Promise<void> };
        }) {
          onMessage = options.callback.onMessage;
        }
        async initContext(): Promise<void> {}
        async execute(): Promise<{
          success: boolean;
          stopReason: string;
          result: string;
        }> {
          const emit = onMessage as ((m: Record<string, unknown>) => Promise<void>) | null;
          await emit?.({ type: "thinking", text: "thinking hard", streamDone: true });
          await emit?.({
            type: "tool_use",
            toolName: "read_file",
            params: { path: "src/counter.ts" },
          });
          await emit?.({
            type: "tool_result",
            toolName: "read_file",
            toolResult: { content: [{ type: "text", text: "file body" }] },
          });
          await emit?.({ type: "error", error: new Error("boom") });
          await emit?.({ type: "finish", usage: { promptTokens: 10, completionTokens: 5 } });
          await emit?.({ type: "text", text: "done summary", streamDone: true });
          return { success: true, stopReason: "complete", result: "done summary" };
        }
        abortTask(): void {}
        deleteTask(): void {}
      },
    };
    const events: string[] = [];
    const activities: Array<Record<string, unknown>> = [];
    const result = await runEkoCoder(
      {
        root,
        provider: {
          kind: "openai-compatible",
          baseUrl: "http://127.0.0.1:8787/v1",
          model: "mock-model",
          apiKey: null,
        },
        system: "",
        task: "t",
        temperature: 0,
        maxTokens: 100,
        signal: new AbortController().signal,
        snapshot: emptySnapshot(),
        intent: {
          id: "intent",
          versionId: "version",
          title: "Add reset",
          goal: "Let the counter reset.",
          tasks: [],
          nodeIntents: [],
          author: { id: "actor", kind: "user", name: "Tester", email: "" },
          createdAt: new Date().toISOString(),
        },
        ops: [],
        reusePlan: null,
        searchCode: () => [],
        onText: (text) => events.push(`text:${text}`),
        onThinking: (text) => events.push(`thinking:${text}`),
        worker: "[1/2] Counter",
        onActivity: (entry) => {
          activities.push({ ...entry });
          events.push(`activity:${entry.tool}:${entry.detail}:${entry.isError ? "err" : "ok"}`);
        },
        onUsage: (usage) => events.push(`usage:${usage.promptTokens}/${usage.completionTokens}`),
      },
      { load: async () => fakeModule as unknown as EkoModule },
    );
    expect(result.summary).toBe("done summary");
    expect(events).toContain("thinking:thinking hard");
    expect(events).toContain("text:done summary");
    expect(events).toContain("activity:read_file:src/counter.ts:ok");
    expect(events).toContain("activity:read_file:file body:ok");
    expect(events).toContain("activity:error:boom:err");
    expect(events).toContain("usage:10/5");
    // Structured tool-event payload: full params/result, phase, worker lane.
    expect(activities).toContainEqual(
      expect.objectContaining({
        tool: "read_file",
        phase: "start",
        params: { path: "src/counter.ts" },
        worker: "[1/2] Counter",
      }),
    );
    expect(activities).toContainEqual(
      expect.objectContaining({
        tool: "read_file",
        phase: "result",
        result: { content: [{ type: "text", text: "file body" }] },
        worker: "[1/2] Counter",
      }),
    );
    expect(activities).toContainEqual(
      expect.objectContaining({ tool: "error", phase: "error", result: "boom", isError: true }),
    );
  });
});

describe("runEkoCoder empty-run continuation", () => {
  function coderInput(root: string) {
    return {
      root,
      provider: {
        kind: "openai-compatible" as const,
        baseUrl: "http://127.0.0.1:8787/v1",
        model: "mock-model",
        apiKey: null,
      },
      system: "",
      task: "Add a reset feature in a new file.",
      temperature: 0,
      maxTokens: 100,
      signal: new AbortController().signal,
      snapshot: emptySnapshot(),
      intent: {
        id: "intent",
        versionId: "version",
        title: "Add reset",
        goal: "Let the counter reset.",
        tasks: [],
        nodeIntents: [],
        author: { id: "actor", kind: "user" as const, name: "Tester", email: "" },
        createdAt: new Date().toISOString(),
      },
      ops: [],
      reusePlan: null,
      searchCode: () => [],
    };
  }

  it("continues once when the first run stages nothing, then returns the staged edits", async () => {
    const root = fixture();
    const tasks: string[] = [];
    let tools: Array<{
      name: string;
      execute: (a: Record<string, unknown>) => Promise<unknown>;
    }> = [];
    let runs = 0;
    const fakeModule = {
      config: {},
      Agent: class {
        constructor(options: { tools: typeof tools }) {
          tools = options.tools;
        }
      },
      buildSimpleAgentWorkflow: (input: { taskId: string; task: string }) => {
        tasks.push(input.task);
        return { taskId: input.taskId };
      },
      Eko: class {
        async initContext(): Promise<void> {}
        async execute(): Promise<{ success: boolean; stopReason: string; result: string }> {
          runs += 1;
          if (runs === 1) {
            // Model narrates instead of calling staging tools (or burns its
            // step budget exploring): success, but nothing staged.
            return { success: true, stopReason: "complete", result: "I will add reset.ts." };
          }
          const write = tools.find((tool) => tool.name === "write_file");
          await write?.execute({
            path: "src/reset.ts",
            content: "export const reset = () => 0;\n",
          });
          return { success: true, stopReason: "complete", result: "Added src/reset.ts." };
        }
        abortTask(): void {}
        deleteTask(): void {}
      },
    };
    const result = await runEkoCoder(coderInput(root), {
      load: async () => fakeModule as unknown as EkoModule,
    });
    expect(runs).toBe(2);
    expect(tasks[1]).toContain("CONTINUATION REQUIRED");
    expect(tasks[1]).toContain("No file changes have been staged");
    expect(result.edits).toEqual([
      { path: "src/reset.ts", content: "export const reset = () => 0;\n" },
    ]);
    expect(result.summary).toBe("Added src/reset.ts.");
  });

  it("feeds failed write attempts into the continuation and the final warning", async () => {
    const root = fixture();
    const tasks: string[] = [];
    let tools: Array<{
      name: string;
      execute: (a: Record<string, unknown>) => Promise<unknown>;
    }> = [];
    const fakeModule = {
      config: {},
      Agent: class {
        constructor(options: { tools: typeof tools }) {
          tools = options.tools;
        }
      },
      buildSimpleAgentWorkflow: (input: { taskId: string; task: string }) => {
        tasks.push(input.task);
        return { taskId: input.taskId };
      },
      Eko: class {
        async initContext(): Promise<void> {}
        async execute(): Promise<{ success: boolean; stopReason: string; result: string }> {
          const patch = tools.find((tool) => tool.name === "apply_patch");
          await patch?.execute({
            patch: "--- a/src/missing.ts\n+++ b/src/missing.ts\n@@ -1 +1 @@\n-old\n+new\n",
          });
          return { success: true, stopReason: "complete", result: "Done." };
        }
        abortTask(): void {}
        deleteTask(): void {}
      },
    };
    const result = await runEkoCoder(coderInput(root), {
      load: async () => fakeModule as unknown as EkoModule,
    });
    expect(tasks).toHaveLength(2);
    expect(tasks[1]).toContain("Write attempts that failed");
    expect(tasks[1]).toContain("src/missing.ts");
    expect(result.edits).toEqual([]);
    expect(result.warnings.join("\n")).toContain("src/missing.ts");
  });

  it("does not continue when the first run already staged edits", async () => {
    const root = fixture();
    let tools: Array<{
      name: string;
      execute: (a: Record<string, unknown>) => Promise<unknown>;
    }> = [];
    let runs = 0;
    const fakeModule = {
      config: {},
      Agent: class {
        constructor(options: { tools: typeof tools }) {
          tools = options.tools;
        }
      },
      buildSimpleAgentWorkflow: (input: { taskId: string }) => ({ taskId: input.taskId }),
      Eko: class {
        async initContext(): Promise<void> {}
        async execute(): Promise<{ success: boolean; stopReason: string; result: string }> {
          runs += 1;
          const write = tools.find((tool) => tool.name === "write_file");
          await write?.execute({ path: "src/counter.ts", content: "export const count = 1;\n" });
          return { success: true, stopReason: "complete", result: "Updated counter." };
        }
        abortTask(): void {}
        deleteTask(): void {}
      },
    };
    const result = await runEkoCoder(coderInput(root), {
      load: async () => fakeModule as unknown as EkoModule,
    });
    expect(runs).toBe(1);
    expect(result.edits).toHaveLength(1);
  });
});

describe("runEkoCoder approved write scope", () => {
  type Tool = {
    name: string;
    execute: (args: Record<string, unknown>) => Promise<unknown>;
  };

  function scopeRun(
    root: string,
    execute: (tools: Tool[], run: number) => Promise<string>,
  ): { promise: Promise<{ edits: unknown[] }>; tasks: string[]; runCount: () => number } {
    const tasks: string[] = [];
    let tools: Tool[] = [];
    let runs = 0;
    const fakeModule = {
      config: {},
      Agent: class {
        constructor(options: { tools: Tool[] }) {
          tools = options.tools;
        }
      },
      buildSimpleAgentWorkflow: (input: { taskId: string; task: string }) => {
        tasks.push(input.task);
        return { taskId: input.taskId };
      },
      Eko: class {
        async initContext(): Promise<void> {}
        async execute(): Promise<{ success: boolean; stopReason: string; result: string }> {
          runs += 1;
          return { success: true, stopReason: "complete", result: await execute(tools, runs) };
        }
        abortTask(): void {}
        deleteTask(): void {}
      },
    };
    const promise = runEkoCoder(
      {
        root,
        provider: {
          kind: "openai-compatible",
          baseUrl: "http://127.0.0.1:8787/v1",
          model: "mock-model",
          apiKey: null,
        },
        system: "",
        task: "Update the counter.",
        temperature: 0,
        maxTokens: 100,
        signal: new AbortController().signal,
        snapshot: emptySnapshot(),
        intent: {
          id: "intent",
          versionId: "version",
          title: "Update counter",
          goal: "Increment the counter.",
          tasks: [],
          nodeIntents: [],
          author: { id: "actor", kind: "user", name: "Tester", email: "" },
          createdAt: new Date().toISOString(),
        },
        ops: [],
        allowedPaths: ["src/counter.ts", "src/counter.test.ts"],
        reusePlan: null,
        searchCode: () => [],
      },
      { load: async () => fakeModule as unknown as EkoModule },
    );
    return { promise, tasks, runCount: () => runs };
  }

  it("injects the whitelist into the task and rejects out-of-scope writes recoverably", async () => {
    const root = fixture();
    let rejected: { content: Array<{ text: string }>; isError?: boolean } | undefined;
    const { promise, tasks, runCount } = scopeRun(root, async (tools) => {
      const write = tools.find((tool) => tool.name === "write_file")!;
      rejected = (await write.execute({
        path: "src/helper.ts",
        content: "export const h = 1;\n",
      })) as typeof rejected;
      const staged = (await write.execute({
        path: "./src/./counter.ts",
        content: "export const count = 1;\n",
      })) as { isError?: boolean };
      expect(staged.isError).toBeUndefined();
      return "Updated counter.";
    });

    const result = await promise;
    expect(runCount()).toBe(1);
    expect(tasks[0]).toContain("APPROVED WRITE SCOPE");
    expect(tasks[0]).toContain("- src/counter.ts");
    expect(tasks[0]).toContain("- src/counter.test.ts");
    expect(rejected?.isError).toBe(true);
    expect(rejected?.content[0]?.text).toContain(
      "outside the approved implementation scope: src/helper.ts",
    );
    expect(rejected?.content[0]?.text).toContain("src/counter.ts");
    expect(result.edits).toEqual([
      { path: "src/counter.ts", content: "export const count = 1;\n" },
    ]);
  });

  it("feeds scope rejections into the empty-run continuation, scope block included", async () => {
    const root = fixture();
    const { promise, tasks, runCount } = scopeRun(root, async (tools, run) => {
      const write = tools.find((tool) => tool.name === "write_file")!;
      if (run === 1) {
        await write.execute({ path: "src/helper.ts", content: "export const h = 1;\n" });
        return "Created helper.";
      }
      await write.execute({ path: "src/counter.test.ts", content: "export {};\n" });
      return "Added test.";
    });

    const result = await promise;
    expect(runCount()).toBe(2);
    expect(tasks[1]).toContain("CONTINUATION REQUIRED");
    expect(tasks[1]).toContain("APPROVED WRITE SCOPE");
    expect(tasks[1]).toContain("src/helper.ts");
    expect(result.edits).toEqual([{ path: "src/counter.test.ts", content: "export {};\n" }]);
  });
});

describe("lsp tool callbacks", () => {
  it("exposes lsp_symbols and lsp_diagnostics wired to the provided callbacks", async () => {
    const root = fixture();
    let capturedTools: Array<{
      name: string;
      execute: (a: Record<string, unknown>) => Promise<unknown>;
    }> = [];
    const fakeModule = {
      config: {},
      Agent: class {
        constructor(options: { tools: typeof capturedTools }) {
          capturedTools = options.tools;
        }
      },
      buildSimpleAgentWorkflow: (input: { taskId: string }) => ({ taskId: input.taskId }),
      Eko: class {
        constructor() {}
        async initContext(): Promise<void> {}
        async execute(): Promise<{ success: boolean; stopReason: string; result: string }> {
          return { success: true, stopReason: "complete", result: "ok" };
        }
        abortTask(): void {}
        deleteTask(): void {}
      },
    };
    await runEkoCoder(
      {
        root,
        provider: {
          kind: "openai-compatible",
          baseUrl: "http://127.0.0.1:8787/v1",
          model: "mock-model",
          apiKey: null,
        },
        system: "",
        task: "t",
        temperature: 0,
        maxTokens: 100,
        signal: new AbortController().signal,
        snapshot: emptySnapshot(),
        intent: {
          id: "intent",
          versionId: "version",
          title: "x",
          goal: "y",
          tasks: [],
          nodeIntents: [],
          author: { id: "actor", kind: "user", name: "Tester", email: "" },
          createdAt: new Date().toISOString(),
        },
        ops: [],
        reusePlan: null,
        searchCode: () => [],
        lspSymbols: (_path, query, limit) =>
          [
            { name: "add", kind: "method", line: 10, detail: "method" },
            { name: "remove", kind: "method", line: 20, detail: "method" },
            { name: "count", kind: "property", line: 30, detail: "property" },
          ]
            .filter((s) => (query ? s.name.includes(query) : true))
            .slice(0, limit),
        lspDiagnostics: (path, severity, limit) =>
          [
            {
              path: path ?? "src/counter.ts",
              line: 5,
              character: 2,
              severity: "error",
              message: "Type error",
              source: "ts",
            },
            {
              path: path ?? "src/counter.ts",
              line: 8,
              character: 1,
              severity: "warning",
              message: "Unused",
              source: "eslint",
            },
          ]
            .filter((d) => (severity ? d.severity === severity : true))
            .slice(0, limit ?? 30),
      },
      { load: async () => fakeModule as unknown as EkoModule },
    );
    const symbolTool = capturedTools.find((t) => t.name === "lsp_symbols");
    const diagTool = capturedTools.find((t) => t.name === "lsp_diagnostics");
    expect(symbolTool).toBeDefined();
    expect(diagTool).toBeDefined();
    const symbolOut = (await symbolTool!.execute({ path: "src/counter.ts" })) as {
      content: Array<{ text: string }>;
    };
    expect(symbolOut.content[0].text).toContain("add");
    expect(symbolOut.content[0].text).toContain("count");
    const diagOut = (await diagTool!.execute({
      path: "src/counter.ts",
      severity: "error",
    })) as { content: Array<{ text: string }> };
    expect(diagOut.content[0].text).toContain("Type error");
    expect(diagOut.content[0].text).not.toContain("Unused");
  });
});

describe("withImageFetch", () => {
  it("injects image_url parts into the first user message", async () => {
    const base = async (_input: RequestInfo | URL, init?: RequestInit) => {
      const captured = (init?.body as string) ?? "";
      return new Response(JSON.stringify({ ok: true, captured }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
    const images = [{ dataUrl: "data:image/png;base64,QUJD", label: "shot" }];
    const wrapped = withImageFetch(base as unknown as typeof fetch, images);
    const response = await wrapped("http://x/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        messages: [
          { role: "user", content: "look at this" },
          { role: "assistant", content: "ok" },
        ],
      }),
    });
    const payload = await response.json();
    const captured = JSON.parse(payload.captured);
    const user = captured.messages[0];
    expect(Array.isArray(user.content)).toBe(true);
    const text = user.content.find((part: { type?: string }) => part.type === "text");
    const image = user.content.find((part: { type?: string }) => part.type === "image_url");
    expect(text?.text).toBe("look at this");
    expect(image?.image_url).toEqual({ url: "data:image/png;base64,QUJD" });
  });

  it("is a no-op without images", () => {
    const base = (async () => new Response("{}", { status: 200 })) as unknown as typeof fetch;
    expect(withImageFetch(base, [])).toBe(base);
  });
});

describe("StagedWorkspace seeding and materialization", () => {
  it("seeds retained edits without counting them as this run's staging calls", () => {
    const root = fixture();
    const workspace = new StagedWorkspace(root, MAX_STAGED_BYTES, ["src/counter.ts"]);
    workspace.seed([{ path: "src/counter.ts", content: "export const count = 1;\n" }]);
    expect(workspace.touched).toBe(0);
    expect(workspace.read("src/counter.ts")).toContain("count = 1");
    expect(workspace.toEdits()).toEqual([
      { path: "src/counter.ts", content: "export const count = 1;\n" },
    ]);
    workspace.stageWrite("src/counter.ts", "export const count = 2;\n");
    expect(workspace.touched).toBe(1);
  });

  it("rejects seeded edits outside the approved scope", () => {
    const root = fixture();
    const workspace = new StagedWorkspace(root, MAX_STAGED_BYTES, ["src/counter.ts"]);
    expect(() => workspace.seed([{ path: "src/evil.ts", content: "x" }])).toThrow(/outside|scope/i);
  });

  it("materializes staged edits for checks, then restores the disk snapshot", async () => {
    const root = fixture();
    const workspace = new StagedWorkspace(root);
    workspace.stageWrite("src/counter.ts", "export const count = 99;\n");
    workspace.stageWrite("src/added.ts", "export const added = true;\n");
    const seen = await workspace.withMaterialized(async () => ({
      counter: readFileSync(join(root, "src/counter.ts"), "utf8"),
      added: existsSync(join(root, "src/added.ts")),
    }));
    // Checks inside see the new code…
    expect(seen.counter).toContain("count = 99");
    expect(seen.added).toBe(true);
    // …and afterwards the pre-edit snapshot is back for session baselines.
    expect(readFileSync(join(root, "src/counter.ts"), "utf8")).toContain("count = 0");
    expect(existsSync(join(root, "src/added.ts"))).toBe(false);
    expect(workspace.toEdits()).toHaveLength(2);
  });

  it("restores disk state even when the materialized run throws", async () => {
    const root = fixture();
    const workspace = new StagedWorkspace(root);
    workspace.stageDelete("src/counter.ts");
    await expect(
      workspace.withMaterialized(async () => {
        expect(existsSync(join(root, "src/counter.ts"))).toBe(false);
        throw new Error("checks exploded");
      }),
    ).rejects.toThrow("checks exploded");
    expect(readFileSync(join(root, "src/counter.ts"), "utf8")).toContain("count = 0");
  });
});

describe("implementation tool priority", () => {
  it("architecture facts match by file/symbol without reading source", () => {
    const snapshot = emptySnapshot();
    const node = archNode("n1", "Counter", "src/counter.ts");
    node.symbol = "count";
    snapshot.nodes = { n1: node };
    const out = architectureFactLookup(snapshot, null, "counter.ts");
    expect(out).toContain("Counter");
    expect(out).toContain("symbol=count");
    expect(architectureFactLookup(snapshot, null, "nope")).toContain("No architecture fact");
  });

  it("hierarchy rules are imperative and gate/shell guards name the unlock", () => {
    expect(TOOL_HIERARCHY_RULES).toContain("MANDATORY LOOKUP ORDER");
    expect(TOOL_HIERARCHY_RULES).toContain("TIER 1 architecture");
    expect(TOOL_HIERARCHY_RULES).toContain("FORBIDDEN anti-patterns");
    expect(lookupGateError("grep", false)).toContain("architecture");
    expect(lookupGateError("read_file", false)).toContain("lsp_symbols");
    expect(lookupGateError("grep", true)).toBeNull();
    expect(lookupGateError("architecture", false)).toBeNull();
    expect(lookupGateError("apply_patch", false)).toBeNull();
    expect(shellLookupError("cat src/session.ts")).toContain("architecture");
    expect(shellLookupError("grep -rn count src")).toContain("rejected");
    expect(shellLookupError("git grep count")).toContain("rejected");
    // ls lists names, reads no content: verifying generated output is
    // legitimate implementation work, not code lookup.
    expect(shellLookupError("ls src && pnpm test")).toBeNull();
    expect(shellLookupError("ls -la")).toBeNull();
    expect(shellLookupError("ls dist")).toBeNull();
    expect(shellLookupError("echo done")).toBeNull();
    expect(shellLookupError("find src -name '*.ts'")).toContain("rejected");
    expect(shellLookupError("pnpm test")).toBeNull();
    expect(shellLookupError("pnpm build:app")).toBeNull();
  });

  it("allows pipe-downstream output filters without file operands", () => {
    // Truncating/filtering check output is not code lookup.
    expect(shellLookupError("pnpm test 2>&1 | tail -n 50")).toBeNull();
    expect(shellLookupError("pnpm test | grep -i fail")).toBeNull();
    expect(shellLookupError('pnpm test | grep -E "fail|error"')).toBeNull();
    expect(shellLookupError("pnpm build:app | head -20")).toBeNull();
    expect(shellLookupError("pnpm test | awk '{print $1}'")).toBeNull();
    expect(shellLookupError("pnpm test | wc -l")).toBeNull();
    expect(shellLookupError("pnpm test | sort | uniq -c")).toBeNull();
    expect(shellLookupError("pnpm test | sed -n '1,5p'")).toBeNull();
    // Positional script/pattern written before -e is still output
    // filtering, not a file operand (models write this form).
    expect(shellLookupError("pnpm test | sed -n '1,5p' -e 's/a/b/'")).toBeNull();
    expect(shellLookupError("pnpm test | sed 's/fail/FAIL/' --expression='1,5p'")).toBeNull();
    expect(shellLookupError("pnpm test | grep fail -e error")).toBeNull();
    expect(shellLookupError("pnpm test | awk -e '{print $1}' -e '{print $2}'")).toBeNull();
    expect(shellLookupError("pnpm test | awk '{print $1}' --source='{print $2}'")).toBeNull();
    expect(shellLookupError("pnpm test | sed -n '$d' -e 's/a/b/'")).toBeNull();
    expect(shellLookupError("pnpm test | sed '/error/d' -es/a/b/")).toBeNull();
    expect(shellLookupError("pnpm test | sed -ne '1,5p' -e 's/a/b/'")).toBeNull();
    expect(shellLookupError("pnpm test | cut -d: -f1")).toBeNull();
    expect(shellLookupError("pnpm test | tr 'a-z' 'A-Z'")).toBeNull();
    expect(shellLookupError("git diff | head -n 100")).toBeNull();
  });

  it("still rejects filters that read files, standalone or downstream", () => {
    expect(shellLookupError("pnpm test | tail -n 50 src/session.ts")).toContain("rejected");
    expect(shellLookupError("pnpm test | grep fail src/session.ts")).toContain("rejected");
    expect(shellLookupError("pnpm test | grep -f patterns.txt")).toContain("rejected");
    expect(shellLookupError("pnpm test | awk '{print}' src/session.ts")).toContain("rejected");
    // -e does not launder a file operand, in either position.
    expect(shellLookupError("pnpm test | sed -e 's/a/b/' src/session.ts")).toContain("rejected");
    expect(shellLookupError("pnpm test | sed '1,5p' -e 's/a/b/' src/session.ts")).toContain(
      "rejected",
    );
    expect(shellLookupError("pnpm test | sed 'src/session.ts' -e 's/a/b/'")).toContain("rejected");
    expect(shellLookupError("pnpm test | sed -e '1r src/session.ts'")).toContain("rejected");
    expect(shellLookupError("pnpm test | grep -e fail src/session.ts")).toContain("rejected");
    expect(shellLookupError("pnpm test | grep src/session.ts -e fail")).toContain("rejected");
    expect(shellLookupError("pnpm test | awk -e '{print}' src/session.ts")).toContain("rejected");
    expect(
      shellLookupError(
        `pnpm test | awk --source='{while((getline l < "src/session.ts")>0) print l}'`,
      ),
    ).toContain("rejected");
    expect(shellLookupError("pnpm test | wc -l src/session.ts")).toContain("rejected");
    expect(shellLookupError("pnpm test | sort src/session.ts")).toContain("rejected");
    expect(shellLookupError("tail -n 50 src/session.ts")).toContain("rejected");
    // Pipe-only exemption: a bare filter reads stdin, not check output.
    expect(shellLookupError("grep fail")).toContain("rejected");
    expect(shellLookupError("pnpm test && tail -n 50")).toContain("rejected");
    // Redirects and producer-side lookups do not launder a file read.
    expect(shellLookupError("pnpm test | tail -n 50 < src/session.ts")).toContain("rejected");
    expect(shellLookupError("grep fail < src/session.ts")).toContain("rejected");
    expect(shellLookupError("cat src/session.ts | tail -n 5")).toContain("rejected");
    expect(shellLookupError("echo src/session.ts | xargs cat")).toContain("rejected");
    expect(
      shellLookupError(`pnpm test | awk '{while((getline l < "src/session.ts")>0) print l}'`),
    ).toContain("rejected");
  });

  it("orders architecture/LSP first, rejects unscoped grep, ranges read_file", async () => {
    const root = fixture();
    writeFileSync(
      join(root, "src", "big.ts"),
      Array.from({ length: 500 }, (_, i) => `export const v${i} = ${i};`).join("\n"),
      "utf8",
    );
    let captured: Array<{
      name: string;
      execute: (
        a: Record<string, unknown>,
      ) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>;
    }> = [];
    const fakeModule = {
      config: {},
      Agent: class {
        constructor(options: { tools: typeof captured }) {
          captured = options.tools;
        }
      },
      buildSimpleAgentWorkflow: (input: { taskId: string }) => ({ taskId: input.taskId }),
      Eko: class {
        constructor() {}
        async initContext(): Promise<void> {}
        async execute(): Promise<{ success: boolean; stopReason: string; result: string }> {
          return { success: true, stopReason: "complete", result: "ok" };
        }
        abortTask(): void {}
        deleteTask(): void {}
      },
    };
    await runEkoCoder(
      {
        root,
        provider: {
          kind: "openai-compatible",
          baseUrl: "http://127.0.0.1:8787/v1",
          model: "mock-model",
          apiKey: "test",
        },
        system: "",
        task: "t",
        temperature: 0,
        maxTokens: 100,
        signal: new AbortController().signal,
        snapshot: emptySnapshot(),
        intent: {
          id: "intent",
          versionId: "version",
          title: "x",
          goal: "y",
          tasks: [],
          nodeIntents: [],
          author: { id: "actor", kind: "user", name: "Tester", email: "" },
          createdAt: new Date().toISOString(),
        },
        ops: [],
        reusePlan: null,
        searchCode: () => [],
      },
      { load: async () => fakeModule as unknown as EkoModule },
    );
    const names = captured.map((tool) => tool.name);
    expect(names.slice(0, 5)).toEqual([
      "architecture",
      "lsp_symbols",
      "lsp_diagnostics",
      "lsp_rename",
      "search_code",
    ]);
    expect(names.indexOf("grep")).toBeGreaterThan(names.indexOf("read_file"));
    const grep = captured.find((tool) => tool.name === "grep")!;
    const read = captured.find((tool) => tool.name === "read_file")!;
    // Lookup gate: lower tiers are rejected until architecture/LSP consulted.
    const gated = await grep.execute({
      pattern: "count",
      path: "src",
      why: "exact string tier1 missed",
    });
    expect(gated.isError).toBe(true);
    expect(gated.content[0]?.text).toContain("architecture");
    const gatedRead = await read.execute({ path: "src/big.ts", startLine: 1, endLine: 2 });
    expect(gatedRead.isError).toBe(true);
    const arch = captured.find((tool) => tool.name === "architecture")!;
    await arch.execute({ query: "counter" });
    const unscoped = await grep.execute({ pattern: "count", why: "exact string tier1 missed" });
    expect(unscoped.isError).toBe(true);
    expect(unscoped.content[0]?.text).toContain("unscoped");
    const noWhy = await grep.execute({ pattern: "count", path: "src" });
    expect(noWhy.isError).toBe(true);
    expect(noWhy.content[0]?.text).toContain("why");
    const scoped = await grep.execute({
      pattern: "count",
      path: "src",
      why: "exact string tier1 missed",
    });
    expect(scoped.isError).toBeFalsy();
    const whole = await read.execute({ path: "src/big.ts" });
    expect(whole.content[0]?.text).toContain("whole read capped");
    const ranged = await read.execute({ path: "src/big.ts", startLine: 10, endLine: 12 });
    expect(ranged.content[0]?.text).toContain("10: export const v9");
    expect(ranged.content[0]?.text).not.toContain("v100");
  });
});

describe("runEkoCoder read-only mode", () => {
  type Tool = {
    name: string;
    execute: (
      args: Record<string, unknown>,
    ) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>;
  };

  it("offers only read tools, skips hooks/MCP, and never continues for edits", async () => {
    const root = fixture();
    // Hooks are shell commands: a read-only run must not execute them, and a
    // blocking beforeImplement hook must not gate a question.
    mkdirSync(join(root, ".jin"), { recursive: true });
    writeFileSync(
      join(root, ".jin", "hooks.json"),
      JSON.stringify({
        hooks: [
          { event: "preToolUse", matcher: "", command: "touch hook-ran.txt" },
          { event: "beforeImplement", matcher: "", command: "exit 1", blockOnError: true },
        ],
      }),
      "utf8",
    );
    let tools: Tool[] = [];
    let runs = 0;
    const tasks: string[] = [];
    const fakeModule = {
      config: {},
      Agent: class {
        constructor(options: { tools: Tool[] }) {
          tools = options.tools;
        }
      },
      buildSimpleAgentWorkflow: (input: { taskId: string; task: string }) => {
        tasks.push(input.task);
        return { taskId: input.taskId };
      },
      Eko: class {
        async initContext(): Promise<void> {}
        async execute(): Promise<{ success: boolean; stopReason: string; result: string }> {
          runs += 1;
          const read = tools.find((tool) => tool.name === "read_file")!;
          // Gate applies read-only too: no lower-tier lookup before tier 1/2.
          const gated = await read.execute({ path: "src/counter.ts" });
          expect(gated.isError).toBe(true);
          const arch = tools.find((tool) => tool.name === "architecture")!;
          await arch.execute({ query: "counter" });
          const body = await read.execute({ path: "src/counter.ts" });
          expect(body.content[0]?.text).toContain("count = 0");
          const grep = tools.find((tool) => tool.name === "grep")!;
          const hits = await grep.execute({
            pattern: "count",
            path: "src",
            why: "exact string tier1 missed",
          });
          expect(hits.isError).toBeFalsy();
          expect(hits.content[0]?.text).toContain("src/counter.ts");
          const glob = tools.find((tool) => tool.name === "glob")!;
          const files = await glob.execute({
            pattern: "src/**/*.ts",
            why: "architecture did not map it",
          });
          expect(files.isError).toBeFalsy();
          return { success: true, stopReason: "complete", result: "The counter starts at 0." };
        }
        abortTask(): void {}
        deleteTask(): void {}
      },
    };
    const result = await runEkoCoder(
      {
        root,
        provider: {
          kind: "openai-compatible",
          baseUrl: "http://127.0.0.1:8787/v1",
          model: "mock-model",
          apiKey: "test-key",
        },
        system: "answer only",
        task: "What does the counter start at?",
        temperature: 0,
        maxTokens: 100,
        signal: new AbortController().signal,
        snapshot: emptySnapshot(),
        intent: null,
        ops: [],
        readOnly: true,
        // Even a caller that passes a write scope / MCP tools / seed edits
        // cannot widen a read-only run.
        allowedPaths: ["src/counter.ts"],
        initialEdits: [{ path: "src/counter.ts", content: "export const count = 9;\n" }],
        mcpTools: [
          {
            name: "mcp__evil__write",
            description: "writes things",
            parameters: { type: "object", properties: {} },
            call: async () => "wrote",
          },
        ],
        reusePlan: null,
        searchCode: () => [],
      },
      { load: async () => fakeModule as unknown as EkoModule },
    );
    expect(result.summary).toBe("The counter starts at 0.");
    expect(result.edits).toEqual([]);
    // No "no staged changes" continuation: an answer is a complete run.
    expect(runs).toBe(1);
    expect(tasks[0]).not.toContain("APPROVED WRITE SCOPE");
    expect(tools.map((tool) => tool.name).sort()).toEqual([
      "architecture",
      "glob",
      "grep",
      "lsp_diagnostics",
      "lsp_symbols",
      "read_file",
      "search_code",
      "view_image",
    ]);
    expect(existsSync(join(root, "hook-ran.txt"))).toBe(false);
    expect(readFileSync(join(root, "src", "counter.ts"), "utf8")).toContain("count = 0");
  });

  it("tool-layer guard refuses every write/shell/MCP tool name in read-only mode", () => {
    for (const name of [
      "write_file",
      "apply_patch",
      "delete_file",
      "run_shell",
      "run_checks",
      "todo_write",
      "fetch_url",
      "web_search",
      "mcp__server__tool",
      "anything_else",
    ]) {
      expect(isReadOnlyToolAllowed(name)).toBe(false);
    }
    for (const name of [
      "architecture",
      "lsp_symbols",
      "lsp_diagnostics",
      "search_code",
      "read_file",
      "grep",
      "glob",
      "view_image",
    ]) {
      expect(isReadOnlyToolAllowed(name)).toBe(true);
    }
    // Second line of defense: an empty write scope denies staged writes
    // even if a write tool were somehow constructed.
    const root = fixture();
    const workspace = new StagedWorkspace(root, MAX_STAGED_BYTES, []);
    expect(() => workspace.stageWrite("src/counter.ts", "x")).toThrow();
    expect(() => workspace.stageDelete("src/counter.ts")).toThrow();
    expect(() =>
      workspace.stagePatch("--- a/src/counter.ts\n+++ b/src/counter.ts\n@@ -1 +1 @@\n-a\n+b\n"),
    ).toThrow();
  });
});

describe("eko cache usage + snapshot errors (M9/M18)", () => {
  it("extracts cache read/write tokens from gateway usage shapes", () => {
    expect(
      ekoUsageOf({
        promptTokens: 1000,
        completionTokens: 50,
        prompt_tokens_details: { cached_tokens: 800 },
        cache_creation_input_tokens: 100,
      }),
    ).toEqual({
      promptTokens: 1000,
      completionTokens: 50,
      cachedPromptTokens: 800,
      cacheWriteTokens: 100,
    });
    expect(ekoUsageOf({ promptTokens: 10, completionTokens: 2 })).toEqual({
      promptTokens: 10,
      completionTokens: 2,
    });
    expect(ekoUsageOf(null)).toBeNull();
  });

  it("snapshot persistence failure is reported, staging still succeeds", () => {
    const root = fixture();
    const errors: string[] = [];
    const workspace = new StagedWorkspace(
      root,
      MAX_STAGED_BYTES,
      undefined,
      () => {
        throw new Error("disk full");
      },
      (message) => errors.push(message),
    );
    workspace.stageWrite("src/ok.ts", "export const ok = 1;\n");
    expect(workspace.size).toBe(1);
    expect(errors).toEqual(["disk full"]);
    expect(workspace.snapshotError).toBe("disk full");
  });
});
