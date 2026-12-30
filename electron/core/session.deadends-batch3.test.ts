import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { runHooks } from "./agent/hooks";
import { buildSandboxEnv } from "./agent/sandbox";
import { closeAppDatabase, getSetting, openAppDatabase, setSetting } from "./db/app-db";
import { LspMarketplace } from "./lsp/marketplace";
import { McpManager } from "./mcp/manager";
import { configPath, readConfigWithWarnings } from "./project/config";
import { initProject } from "./project/init";
import {
  globalAgentsMdPath,
  readGlobalAgentsMd,
  readGlobalAgentsMdRaw,
  writeGlobalAgentsMd,
} from "./rules/agents-md";
import { parseChatCache, ProjectSession, type SessionDeps } from "./session";
import { removeTempDir, TeardownTracker } from "./session-test-teardown";
import { parseProposalFileDetailed } from "./session/proposal-store";
import { SettingsStore } from "./settings/app-settings";

process.env.JIN_QUIET = "1";

const roots: string[] = [];
const teardown = new TeardownTracker();

/** Open an app db tracked for close-before-remove teardown (Windows EPERM). */
function trackedAppDatabase(path: string): ReturnType<typeof openAppDatabase> {
  const app = openAppDatabase(path);
  teardown.trackClose(() => closeAppDatabase(app));
  return app;
}

function tempRoot(prefix = "jin-batch3-"): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

afterEach(() => {
  // Close tracked dbs/sessions first: an open SQLite handle (jin.db, the
  // project index) locks its file on Windows and rmSync EPERMs.
  teardown.closeAll();
  for (const root of roots.splice(0)) removeTempDir(root);
});

function corruptBackups(dir: string, base: string): string[] {
  return readdirSync(dir).filter((name) => name.startsWith(`${base}.corrupt-`));
}

function mockDeps(): SessionDeps {
  return {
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
        apiKey: "test-key",
        reasoningEffort: "auto",
        contextWindow: 128_000,
        compactionRatio: 0.8,
        compactionMode: "auto",
        inputPricePerMillion: 0,
        outputPricePerMillion: 0,
        searchEndpoint: "",
        searchApiKey: null,
        customHeaders: {},
      }),
    },
    recentProjects: () => [],
    emit: () => undefined,
    marketplace: { specs: () => [], warning: () => null },
  } as unknown as SessionDeps;
}

function projectRoot(): string {
  const root = tempRoot("jin-batch3-project-");
  mkdirSync(join(root, ".jin", "cache"), { recursive: true });
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "index.ts"), "export const x = 1;\n", "utf8");
  return root;
}

describe("batch 3 #8: corrupt settings JSON", () => {
  it("backs up the raw value, warns, keeps a stable actorId, and refuses overwrite", () => {
    const root = tempRoot();
    const app = trackedAppDatabase(join(root, "jin.db"));
    const corrupt = '{"identity":{"actorId":"user:original"},"provider":{broken';
    setSetting(app, "app.settings.v1", corrupt);
    const settings = new SettingsStore(app);

    const first = settings.get();
    expect(first.storageWarning).toMatch(/corrupt/i);
    expect(first.storageWarning).toContain("app.settings.v1.corrupt-");
    // The temporary identity must not drift between reads.
    expect(settings.get().identity.actorId).toBe(first.identity.actorId);
    // Raw corrupt text is preserved under the backup key named in the warning.
    const backupKey = /app\.settings\.v1\.corrupt-[\w-]+/.exec(first.storageWarning ?? "")?.[0];
    expect(backupKey).toBeTruthy();
    expect(getSetting(app, backupKey as string)).toBe(corrupt);

    expect(() => settings.save({ theme: "light" })).toThrow(/corrupt/i);
    expect(getSetting(app, "app.settings.v1")).toBe(corrupt);

    // Explicit reset is the user-handled recovery path; the backup survives it.
    const reset = settings.save({ resetDefaults: true });
    expect(reset.storageWarning ?? null).toBeNull();
    expect(getSetting(app, backupKey as string)).toBe(corrupt);
    expect(settings.save({ theme: "light" }).theme).toBe("light");
  });

  it("treats a non-object settings value as corrupt instead of resetting", () => {
    const root = tempRoot();
    const app = trackedAppDatabase(join(root, "jin.db"));
    setSetting(app, "app.settings.v1", '["not","settings"]');
    const settings = new SettingsStore(app);
    expect(settings.get().storageWarning).toMatch(/corrupt/i);
    expect(() => settings.save({ theme: "light" })).toThrow(/corrupt/i);
    expect(getSetting(app, "app.settings.v1")).toBe('["not","settings"]');
  });
});

describe("batch 3 #9: corrupt mcp.json", () => {
  it("warns, backs up the original (env secrets included), and refuses edits", () => {
    const root = projectRoot();
    const userRoot = tempRoot("jin-batch3-mcp-user-");
    const corrupt = '{"mcpServers":{"x":{"command":"node","env":{"TOKEN":"sekrit"}},}}';
    writeFileSync(join(root, ".jin", "mcp.json"), corrupt, "utf8");

    const manager = new McpManager(root, userRoot);
    const warnings = manager.warnings().join("\n");
    expect(warnings).toMatch(/mcp\.json.*corrupt|corrupt.*mcp\.json/i);
    expect(warnings).toContain("mcp.json.corrupt-");
    const backups = corruptBackups(join(root, ".jin"), "mcp.json");
    expect(backups).toHaveLength(1);
    expect(readFileSync(join(root, ".jin", backups[0] as string), "utf8")).toBe(corrupt);

    expect(() => manager.upsertServer("project", "y", { command: "node" })).toThrow(/corrupt/i);
    expect(() => manager.removeServer("project", "x")).toThrow(/corrupt/i);
    expect(() => manager.setServerDisabled("project", "x", true)).toThrow(/corrupt/i);
    expect(readFileSync(join(root, ".jin", "mcp.json"), "utf8")).toBe(corrupt);
    // Repeated warnings must not spam more backups.
    manager.warnings();
    expect(corruptBackups(join(root, ".jin"), "mcp.json")).toHaveLength(1);
  });

  it("refuses to overwrite a wrong-shaped mcpServers value", () => {
    const root = projectRoot();
    const userRoot = tempRoot("jin-batch3-mcp-user-");
    const raw = JSON.stringify({ mcpServers: ["x"] });
    writeFileSync(join(root, ".jin", "mcp.json"), raw, "utf8");
    const manager = new McpManager(root, userRoot);
    expect(manager.warnings().join("\n")).toMatch(/mcpServers/);
    expect(() => manager.upsertServer("project", "y", { command: "node" })).toThrow(
      /corrupt|mcpServers/i,
    );
    expect(readFileSync(join(root, ".jin", "mcp.json"), "utf8")).toBe(raw);
    expect(corruptBackups(join(root, ".jin"), "mcp.json")).toHaveLength(1);
  });
});

describe("batch 3 #10: corrupt LSP registry", () => {
  it("warns, backs up, and refuses install/uninstall instead of orphaning extensions", async () => {
    const root = tempRoot("jin-batch3-lsp-");
    const corrupt = '[{"id":"a.b","directory":"/ext/a.b"},]';
    writeFileSync(join(root, "installed.json"), corrupt, "utf8");
    const marketplace = new LspMarketplace(root);

    expect(marketplace.installed()).toEqual([]);
    expect(marketplace.warning()).toMatch(/installed\.json.*corrupt|corrupt.*installed\.json/i);
    expect(marketplace.warning()).toContain("installed.json.corrupt-");
    const backups = corruptBackups(root, "installed.json");
    expect(backups).toHaveLength(1);
    expect(readFileSync(join(root, backups[0] as string), "utf8")).toBe(corrupt);

    await expect(marketplace.install("ms-python.vscode-pylance")).rejects.toThrow(/corrupt/i);
    expect(() => marketplace.uninstall("a.b")).toThrow(/corrupt/i);
    expect(readFileSync(join(root, "installed.json"), "utf8")).toBe(corrupt);
  });

  it("warns about dropped malformed entries and refuses to rewrite over them", () => {
    const root = tempRoot("jin-batch3-lsp-");
    const raw = JSON.stringify([
      {
        id: "a.b",
        publisher: "a",
        name: "b",
        displayName: "B",
        version: "1.0.0",
        installedAt: "2026-01-01T00:00:00.000Z",
        directory: join(root, "a.b-1.0.0"),
        kind: "node",
        entry: "server.js",
        args: [],
        language: "B",
        extensions: [".b"],
      },
      { id: "broken.entry" },
    ]);
    writeFileSync(join(root, "installed.json"), raw, "utf8");
    const marketplace = new LspMarketplace(root);
    expect(marketplace.installed().map((record) => record.id)).toEqual(["a.b"]);
    expect(marketplace.warning()).toMatch(/malformed|dropped|ignored/i);
    expect(() => marketplace.uninstall("a.b")).toThrow(/malformed|corrupt/i);
    expect(readFileSync(join(root, "installed.json"), "utf8")).toBe(raw);
  });
});

describe("batch 3 #11: global AGENTS.md truncation", () => {
  it("Settings reads the full file; only prompt injection truncates at 16k", () => {
    const dir = tempRoot("jin-batch3-agents-");
    const big = `${"x".repeat(20_000)} END-MARKER`;
    writeGlobalAgentsMd(dir, big);
    // The Settings editor must see (and re-save) the whole file.
    expect(readGlobalAgentsMdRaw(dir)).toContain("END-MARKER");
    writeGlobalAgentsMd(dir, readGlobalAgentsMdRaw(dir));
    expect(readFileSync(globalAgentsMdPath(dir), "utf8")).toContain("END-MARKER");
    // Prompt-facing read still clips.
    expect(readGlobalAgentsMd(dir)).toContain("truncated after 16000");
    expect(readGlobalAgentsMd(dir)).not.toContain("END-MARKER");
  });

  it("raw read refuses binary content instead of masquerading as empty", () => {
    const dir = tempRoot("jin-batch3-agents-");
    writeFileSync(globalAgentsMdPath(dir), "a\0b", "utf8");
    expect(() => readGlobalAgentsMdRaw(dir)).toThrow(/binary/i);
  });

  it("refuses to save over the storage cap instead of silently slicing", () => {
    const dir = tempRoot("jin-batch3-agents-");
    writeGlobalAgentsMd(dir, "keep me");
    expect(() => writeGlobalAgentsMd(dir, "y".repeat(200_001))).toThrow(/200000|too long/i);
    expect(readFileSync(globalAgentsMdPath(dir), "utf8")).toBe("keep me\n");
  });
});

describe("batch 3 #12: corrupt hooks.json + sandbox symlink", () => {
  it("fails closed: a corrupt hooks file blocks pre-tool and before-implement", async () => {
    const root = projectRoot();
    const corrupt = '{"hooks":[{"event":"preToolUse","command":"exit 1",}]}';
    writeFileSync(join(root, ".jin", "hooks.json"), corrupt, "utf8");

    const pre = await runHooks({ root, event: "preToolUse", tool: "run_shell", args: {} });
    expect(pre.blocked).toBe(true);
    expect(pre.message).toMatch(/hooks\.json.*corrupt|corrupt.*hooks\.json/i);
    const before = await runHooks({ root, event: "beforeImplement" });
    expect(before.blocked).toBe(true);
    const post = await runHooks({ root, event: "postToolUse", tool: "run_shell", args: {} });
    expect(post.warning ?? post.message).toMatch(/corrupt/i);

    const backups = corruptBackups(join(root, ".jin"), "hooks.json");
    expect(backups).toHaveLength(1);
    expect(readFileSync(join(root, ".jin", backups[0] as string), "utf8")).toBe(corrupt);
    expect(readFileSync(join(root, ".jin", "hooks.json"), "utf8")).toBe(corrupt);
  });

  it("blocks when a hook entry is malformed (a typo must not drop a safety gate)", async () => {
    const root = projectRoot();
    writeFileSync(
      join(root, ".jin", "hooks.json"),
      JSON.stringify({ hooks: [{ event: "preToolUse" }] }),
      "utf8",
    );
    const pre = await runHooks({ root, event: "preToolUse", tool: "run_shell", args: {} });
    expect(pre.blocked).toBe(true);
    expect(pre.message).toMatch(/malformed|invalid/i);
  });

  it("announces corrupt hooks in chat on project open", () => {
    const root = projectRoot();
    writeFileSync(join(root, ".jin", "hooks.json"), "{broken", "utf8");
    const session = teardown.track(new ProjectSession(root, mockDeps()));
    try {
      const text = session
        .getState()
        .messages.map((message) => message.content)
        .join("\n");
      expect(text).toMatch(/hooks\.json/i);
      expect(text).toMatch(/corrupt|损坏/i);
      expect(text).toContain("hooks.json.corrupt-");
    } finally {
      session.close();
    }
  });

  it("refuses a sandbox HOME symlink that escapes the workspace", () => {
    const root = projectRoot();
    const outside = tempRoot("jin-batch3-outside-");
    mkdirSync(join(root, ".jin", "cache"), { recursive: true });
    symlinkSync(outside, join(root, ".jin", "cache", "sandbox-home"));
    expect(() =>
      buildSandboxEnv(root, { PATH: "/usr/bin" } as unknown as NodeJS.ProcessEnv),
    ).toThrow(/symlink|escapes/i);
    expect(readdirSync(outside)).toEqual([]);
  });

  it("refuses a symlinked .jin/cache that escapes the workspace", () => {
    const root = projectRoot();
    const outside = tempRoot("jin-batch3-outside-");
    rmSync(join(root, ".jin", "cache"), {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    });
    symlinkSync(outside, join(root, ".jin", "cache"));
    expect(() =>
      buildSandboxEnv(root, { PATH: "/usr/bin" } as unknown as NodeJS.ProcessEnv),
    ).toThrow(/symlink|escapes/i);
    expect(readdirSync(outside)).toEqual([]);
  });
});

describe("batch 3 #13: corrupt proposal.json", () => {
  it("detailed parse distinguishes corrupt JSON and old formats", () => {
    expect(parseProposalFileDetailed("{broken").error).toMatch(/JSON|corrupt/i);
    expect(parseProposalFileDetailed(JSON.stringify({ version: 0, proposal: {} })).error).toMatch(
      /version|format/i,
    );
    expect(parseProposalFileDetailed("{broken").proposal).toBeNull();
  });

  it("backs up, announces, and never overwrites the corrupt proposal cache", () => {
    const root = projectRoot();
    const cache = join(root, ".jin", "cache");
    const corrupt = '{"version":1,"proposal":{"id":"v1",}}';
    writeFileSync(join(cache, "proposal.json"), corrupt, "utf8");
    const session = teardown.track(new ProjectSession(root, mockDeps()));
    try {
      const state = session.getState();
      expect(state.proposal).toBeNull();
      const text = state.messages.map((message) => message.content).join("\n");
      expect(text).toMatch(/proposal\.json/i);
      expect(text).toMatch(/corrupt|损坏/i);
      expect(text).toContain("proposal.json.corrupt-");
      const backups = corruptBackups(cache, "proposal.json");
      expect(backups).toHaveLength(1);
      expect(readFileSync(join(cache, backups[0] as string), "utf8")).toBe(corrupt);
      // A later persist cycle (decided/absent proposal clears the file)
      // must not delete or overwrite the corrupt original.
      const internals = session as unknown as { persistProposal(): void };
      internals.persistProposal();
      expect(readFileSync(join(cache, "proposal.json"), "utf8")).toBe(corrupt);
    } finally {
      session.close();
    }
  });
});

describe("batch 3 #14: config fallbacks are explicit", () => {
  it("empty config file warns that defaults replaced everything", () => {
    const root = projectRoot();
    writeFileSync(configPath(root), "", "utf8");
    const { config, warnings } = readConfigWithWarnings(root);
    expect(config.scan.roots.length).toBeGreaterThan(0);
    expect(warnings.join("\n")).toMatch(/empty/i);
    expect(warnings.join("\n")).toMatch(/default/i);
    // The file itself is never rewritten by a read.
    expect(readFileSync(configPath(root), "utf8")).toBe("");
  });

  it("wrong types and scan.roots: [] warn with the fallback that was used", () => {
    const root = projectRoot();
    writeFileSync(
      configPath(root),
      [
        "version: 1",
        "project:",
        "  name: 42",
        "  languages: typescript",
        "scan:",
        "  roots: []",
        "  ignore: node_modules",
        "approval:",
        "  required: zero",
        "ui:",
        "  theme: neon",
        "",
      ].join("\n"),
      "utf8",
    );
    const { config, warnings } = readConfigWithWarnings(root);
    const text = warnings.join("\n");
    expect(text).toMatch(/scan\.roots/);
    expect(text).toContain(config.scan.roots.join(", "));
    expect(text).toMatch(/project\.name/);
    expect(text).toMatch(/project\.languages/);
    expect(text).toMatch(/approval\.required/);
    expect(text).toMatch(/ui\.theme/);
    expect(config.scan.roots).not.toEqual([]);
  });

  it("announces config fallbacks in chat on project open", () => {
    const root = projectRoot();
    writeFileSync(configPath(root), "scan:\n  roots: []\n", "utf8");
    const session = teardown.track(new ProjectSession(root, mockDeps()));
    try {
      const text = session
        .getState()
        .messages.map((message) => message.content)
        .join("\n");
      expect(text).toMatch(/config\.yaml/i);
      expect(text).toMatch(/scan\.roots/);
    } finally {
      session.close();
    }
  });

  it("force init backs up a corrupt config before overwriting it", () => {
    const root = projectRoot();
    const corrupt = "scan: [unclosed\n";
    writeFileSync(configPath(root), corrupt, "utf8");
    initProject(root, { force: true });
    const backups = corruptBackups(join(root, ".jin"), "config.yaml");
    expect(backups).toHaveLength(1);
    expect(readFileSync(join(root, ".jin", backups[0] as string), "utf8")).toBe(corrupt);
    expect(readFileSync(configPath(root), "utf8")).not.toBe(corrupt);
  });
});

describe("batch 3 #15: chat.json shape anomalies + backup failure", () => {
  it("object without a messages array is corrupt, not an empty history", () => {
    expect(parseChatCache("{}").corrupt).toBe(true);
    expect(parseChatCache('{"messages":"hi"}').corrupt).toBe(true);
    expect(parseChatCache('{"messages":[]}').corrupt).toBeFalsy();
  });

  it("dropped entries and wrong-typed fields surface as shape warnings", () => {
    const parsed = parseChatCache(
      JSON.stringify({
        version: 2,
        messages: [
          { id: "1", role: "user", kind: "text", content: "hi", createdAt: "x" },
          { bogus: true },
        ],
        conversationSummary: 42,
        compactionCount: "many",
      }),
    );
    expect(parsed.messages).toHaveLength(1);
    expect(parsed.corrupt).toBeFalsy();
    expect((parsed.shapeWarnings ?? []).join("\n")).toMatch(/dropped|invalid/i);
    expect((parsed.shapeWarnings ?? []).join("\n")).toMatch(/conversationSummary/);
  });

  it("shape-anomalous chat.json is backed up and announced on open", () => {
    const root = projectRoot();
    const cache = join(root, ".jin", "cache");
    const raw = JSON.stringify({
      version: 2,
      messages: [
        { id: "1", role: "user", kind: "text", content: "keep me", createdAt: "x" },
        { bogus: true },
      ],
    });
    writeFileSync(join(cache, "chat.json"), raw, "utf8");
    const session = teardown.track(new ProjectSession(root, mockDeps()));
    try {
      const state = session.getState();
      expect(state.messages.some((message) => message.content === "keep me")).toBe(true);
      const text = state.messages.map((message) => message.content).join("\n");
      expect(text).toMatch(/chat\.json/i);
      expect(text).toContain("chat.json.corrupt-");
      const backups = corruptBackups(cache, "chat.json");
      expect(backups).toHaveLength(1);
      expect(readFileSync(join(cache, backups[0] as string), "utf8")).toBe(raw);
    } finally {
      session.close();
    }
  });

  it("when the backup failed, persistChat never overwrites the only original", () => {
    const root = projectRoot();
    const cache = join(root, ".jin", "cache");
    const corrupt = "{not json, only copy";
    writeFileSync(join(cache, "chat.json"), corrupt, "utf8");
    const session = teardown.track(ProjectSession.lightweight(mockDeps(), root));
    const internals = session as unknown as {
      applyLoadedChat(chat: unknown): void;
      persistChat(): void;
      messages: unknown[];
    };
    internals.applyLoadedChat({
      messages: [],
      conversationSummary: "",
      compactionCount: 0,
      pendingPlanFeedback: "",
      chatTruncatedCount: 0,
      corrupt: true,
      corruptBackupFailed: true,
    });
    internals.persistChat();
    expect(readFileSync(join(cache, "chat.json"), "utf8")).toBe(corrupt);
    expect(existsSync(join(cache, "chat.json"))).toBe(true);
    const text = session
      .getState()
      .messages.map((message) => message.content)
      .join("\n");
    expect(text).toMatch(/backing it up failed|备份失败/i);
  });
});
