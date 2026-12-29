import { describe, expect, it } from "vite-plus/test";
import type { AppSettings } from "../../shared/ipc";
import {
  SETTINGS_ENTRIES,
  categoryForLegacyTab,
  filterSettingsEntries,
  patchFromImportedConfig,
  settingsExportPayload,
} from "./settings-page-model";

describe("settings search", () => {
  it("matches across categories by Chinese title and keyword", () => {
    const budget = filterSettingsEntries(SETTINGS_ENTRIES, "预算");
    expect(budget.map((entry) => entry.id)).toContain("scanBudget");
    expect(budget.every((entry) => entry.category === "scan")).toBe(true);

    const sandbox = filterSettingsEntries(SETTINGS_ENTRIES, "sandbox");
    expect(sandbox.map((entry) => entry.id)).toEqual(["sandbox"]);

    const key = filterSettingsEntries(SETTINGS_ENTRIES, "密钥");
    expect(new Set(key.map((entry) => entry.category)).size).toBeGreaterThan(1);
  });

  it("returns nothing for an empty query and covers all eight categories", () => {
    expect(filterSettingsEntries(SETTINGS_ENTRIES, "  ")).toEqual([]);
    expect(new Set(SETTINGS_ENTRIES.map((entry) => entry.category)).size).toBe(8);
  });

  it("maps legacy dialog tabs onto the new categories", () => {
    expect(categoryForLegacyTab("provider")).toBe("model");
    expect(categoryForLegacyTab("team")).toBe("git");
    expect(categoryForLegacyTab("tools")).toBe("tools");
    expect(categoryForLegacyTab("general")).toBe("model");
  });
});

const settings = {
  language: "zh",
  theme: "dark",
  glass: "subtle",
  provider: {
    kind: "openai-compatible",
    baseUrl: "https://api.example.com/v1",
    model: "m1",
    hasApiKey: true,
    hasSearchApiKey: true,
    reasoningEffort: "auto",
    contextWindow: 128000,
    compactionRatio: 0.8,
    compactionMode: "auto",
    inputPricePerMillion: 1,
    outputPricePerMillion: 2,
    searchEndpoint: "",
    customHeaders: {},
  },
  providerProfiles: [
    {
      id: "p1",
      name: "main",
      kind: "openai-compatible",
      baseUrl: "https://api.example.com/v1",
      model: "m1",
      reasoningEffort: "auto",
      hasApiKey: true,
    },
  ],
  agent: {
    semanticScan: true,
    temperature: 0.2,
    maxTokens: 8000,
    maxWorkers: 0,
    rtkCompression: false,
    smokeTest: "off",
    pixelDiffMode: "warn",
    pixelUpdateBaselines: false,
    visionVerify: "auto",
    sandbox: false,
    maxSteps: 32,
    repairRounds: 2,
    commandTimeoutSeconds: 120,
    scanTokenBudget: 200000,
    l0InputStrategy: "full",
    l0MaxAttempts: 3,
    scanEstimateNotice: true,
    scanProgressTokens: true,
  },
  identity: { actorId: "user:x:1", name: "tester", email: "" },
  ui: { reduceMotion: false, fontScale: 1, keybindings: {}, taskNotifications: true },
  updates: { autoCheck: true, feedUrl: "https://example.com/feed" },
} as AppSettings;

describe("config export/import", () => {
  it("exports without secrets and round-trips through import", () => {
    const payload = settingsExportPayload(settings);
    const text = JSON.stringify(payload);
    expect(text).not.toContain('hasApiKey":true');
    expect(text).not.toContain("actorId");

    const patch = patchFromImportedConfig(JSON.parse(text) as unknown);
    expect(patch?.providerModel).toBe("m1");
    expect(patch?.agentScanTokenBudget).toBe(200000);
    expect(patch?.agentMaxSteps).toBe(32);
    // Import clears stored keys so an old key never goes to a new endpoint.
    expect(patch?.apiKey).toBeNull();
    expect(patch?.searchApiKey).toBeNull();
    expect(patch?.importProviderProfiles?.[0]?.hasApiKey).toBe(false);
  });

  it("strips secret-looking custom headers from export and import", () => {
    const withHeaders = {
      ...settings,
      provider: {
        ...settings.provider,
        customHeaders: {
          Authorization: "Bearer secret-token",
          "X-Api-Key": "sk-live",
          Cookie: "session=abc",
          "X-Custom-Auth": "hunter2",
          "X-Request-Id": "req-1",
          "Anthropic-Beta": "tools-2024",
        },
      },
    } as AppSettings;
    const payload = settingsExportPayload(withHeaders);
    const text = JSON.stringify(payload);
    expect(text).not.toContain("secret-token");
    expect(text).not.toContain("sk-live");
    expect(text).not.toContain("session=abc");
    expect(text).not.toContain("hunter2");
    expect(text).toContain("req-1");
    expect(text).toContain("tools-2024");

    const patch = patchFromImportedConfig({
      app: "jin-settings",
      provider: {
        baseUrl: "https://other.example.com/v1",
        customHeaders: { Authorization: "Bearer planted", "X-Trace": "t1" },
      },
    });
    expect(patch?.providerCustomHeaders).toEqual({ "X-Trace": "t1" });
    expect(patch?.apiKey).toBeNull();
    expect(patch?.searchApiKey).toBeNull();
  });

  it("rejects foreign or malformed files", () => {
    expect(patchFromImportedConfig(null)).toBeNull();
    expect(patchFromImportedConfig({ app: "other" })).toBeNull();
    expect(patchFromImportedConfig({ app: "jin-settings" })).toBeNull();
  });
});
