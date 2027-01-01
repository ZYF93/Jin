import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { closeAppDatabase, openAppDatabase, setSetting } from "../db/app-db";
import { removeTempDir, TeardownTracker } from "../session-test-teardown";
import { SettingsStore } from "./app-settings";

const roots: string[] = [];
const teardown = new TeardownTracker();

function store(): { settings: SettingsStore; app: ReturnType<typeof openAppDatabase> } {
  const root = mkdtempSync(join(tmpdir(), "jin-settings-"));
  roots.push(root);
  const app = openAppDatabase(join(root, "jin.db"));
  teardown.trackClose(() => closeAppDatabase(app));
  return { settings: new SettingsStore(app), app };
}

afterEach(() => {
  teardown.closeAll();
  for (const root of roots.splice(0)) removeTempDir(root);
});

describe("agent smokeTest/sandbox settings", () => {
  it("defaults smokeTest off and sandbox ON (opt-out, docs/sandbox.md)", () => {
    const { settings } = store();
    expect(settings.get().agent.smokeTest).toBe("off");
    expect(settings.get().agent.sandbox).toBe(true);
  });

  it("round-trips patches", () => {
    const { settings } = store();
    const saved = settings.save({ agentSmokeTest: "auto", agentSandbox: true });
    expect(saved.agent.smokeTest).toBe("auto");
    expect(saved.agent.sandbox).toBe(true);
    const back = settings.save({ agentSmokeTest: "off", agentSandbox: false });
    expect(back.agent.smokeTest).toBe("off");
    expect(back.agent.sandbox).toBe(false);
  });

  it("normalizes invalid stored values back to the defaults", () => {
    const { settings, app } = store();
    settings.get(); // materialize defaults
    setSetting(
      app,
      "app.settings.v1",
      JSON.stringify({ agent: { smokeTest: "sometimes", sandbox: "yes" } }),
    );
    const loaded = settings.get();
    expect(loaded.agent.smokeTest).toBe("off");
    // Invalid stored value falls back to the (now on) default.
    expect(loaded.agent.sandbox).toBe(true);
  });

  it("ignores invalid patch values", () => {
    const { settings } = store();
    settings.save({ agentSmokeTest: "auto", agentSandbox: true });
    const saved = settings.save({
      agentSmokeTest: "bogus" as never,
      agentSandbox: "bogus" as never,
    });
    expect(saved.agent.smokeTest).toBe("auto");
    expect(saved.agent.sandbox).toBe(true);
  });
});

describe("model tiers + implementation budgets (items 3/33)", () => {
  it("defaults: tiers empty (= main model), 2M token budget, USD unset", () => {
    const { settings } = store();
    const agent = settings.get().agent;
    expect(agent.modelTiers).toEqual({ cheap: "", standard: "", strong: "" });
    expect(agent.implementationTokenBudget).toBe(2_000_000);
    expect(agent.implementationBudgetUsd).toBe(0);
  });

  it("partial tier patches merge; clearing returns to the main model; budgets clamp", () => {
    const { settings } = store();
    const saved = settings.save({ agentModelTiers: { cheap: " cheap-m " } });
    expect(saved.agent.modelTiers).toEqual({ cheap: "cheap-m", standard: "", strong: "" });
    const merged = settings.save({
      agentModelTiers: { strong: "strong-m" },
      agentImplementationTokenBudget: 1,
      agentImplementationBudgetUsd: 25,
    });
    expect(merged.agent.modelTiers).toEqual({ cheap: "cheap-m", standard: "", strong: "strong-m" });
    expect(merged.agent.implementationTokenBudget).toBe(10_000);
    expect(merged.agent.implementationBudgetUsd).toBe(25);
    const cleared = settings.save({ agentModelTiers: { cheap: "" } });
    expect(cleared.agent.modelTiers?.cheap).toBe("");
    expect(cleared.agent.modelTiers?.strong).toBe("strong-m");
  });
});

describe("settings page additions (constants opened as settings)", () => {
  it("defaults match the former code constants", () => {
    const { settings } = store();
    const agent = settings.get().agent;
    expect(agent.maxSteps).toBe(32);
    expect(agent.repairRounds).toBe(2);
    expect(agent.commandTimeoutSeconds).toBe(120);
    expect(agent.scanTokenBudget).toBe(200_000);
    expect(agent.l0InputStrategy).toBe("full");
    expect(agent.l0MaxAttempts).toBe(3);
    expect(agent.scanEstimateNotice).toBe(true);
    expect(agent.scanProgressTokens).toBe(true);
    expect(settings.get().ui.fontScale).toBe(1);
  });

  it("round-trips and clamps patches", () => {
    const { settings } = store();
    const saved = settings.save({
      agentMaxSteps: 999,
      agentRepairRounds: -1,
      agentCommandTimeoutSeconds: 30,
      agentScanTokenBudget: 500_000,
      agentL0InputStrategy: "frugal",
      agentL0MaxAttempts: 5,
      agentScanEstimateNotice: false,
      uiFontScale: 1.2,
    });
    expect(saved.agent.maxSteps).toBe(128);
    expect(saved.agent.repairRounds).toBe(0);
    expect(saved.agent.commandTimeoutSeconds).toBe(30);
    expect(saved.agent.scanTokenBudget).toBe(500_000);
    expect(saved.agent.l0InputStrategy).toBe("frugal");
    expect(saved.agent.l0MaxAttempts).toBe(5);
    expect(saved.agent.scanEstimateNotice).toBe(false);
    expect(saved.ui.fontScale).toBe(1.2);
  });

  it("reset restores defaults, keeps identity, clears stored keys", () => {
    const { settings, app } = store();
    settings.save({ userName: "keeper", agentMaxSteps: 64 });
    // Seed a stored key directly: safeStorage is unavailable in tests.
    setSetting(
      app,
      "app.provider.apiKey.v1",
      `b64:${Buffer.from("secret-value").toString("base64")}`,
    );
    expect(settings.get().provider.hasApiKey).toBe(true);
    const reset = settings.save({ resetDefaults: true });
    expect(reset.agent.maxSteps).toBe(32);
    expect(reset.identity.name).toBe("keeper");
    // Orphaned keys must not survive a reset into the next provider.
    expect(reset.provider.hasApiKey).toBe(false);
    expect(settings.getProviderApiKey()).toBeNull();
  });

  it("imported profiles never claim a stored key", () => {
    const { settings } = store();
    const saved = settings.save({
      importProviderProfiles: [
        {
          id: "p1",
          name: "imported",
          kind: "openai-compatible",
          baseUrl: "https://api.example.com/v1",
          model: "m1",
          reasoningEffort: "auto",
          hasApiKey: true,
        },
      ],
    });
    expect(saved.providerProfiles).toHaveLength(1);
    expect(saved.providerProfiles[0]?.hasApiKey).toBe(false);
  });
});

describe("sandbox migration, provider switch, feedUrl, atomic save", () => {
  it("migrates legacy sandbox:false to ON once, preserves explicit opt-out", () => {
    const { settings, app } = store();
    settings.get();
    // Legacy stored value: explicit-looking false, no migration marker.
    setSetting(app, "app.settings.v1", JSON.stringify({ agent: { sandbox: false } }));
    expect(settings.get().agent.sandbox).toBe(true);
    const optedOut = settings.save({ agentSandbox: false });
    expect(optedOut.agent.sandbox).toBe(false);
    expect(settings.get().agent.sandbox).toBe(false);
  });

  it("provider switch clears the old key and headers; same endpoint keeps it", () => {
    const { settings } = store();
    settings.save({
      providerKind: "openai-compatible",
      providerBaseUrl: "https://api-a.example.com/v1",
      apiKey: "key-for-a",
      providerCustomHeaders: { Authorization: "Bearer a" },
    });
    expect(settings.getProviderApiKey()).toBe("key-for-a");
    // Unrelated patch with same endpoint values: key kept.
    settings.save({ providerModel: "m2" });
    expect(settings.getProviderApiKey()).toBe("key-for-a");
    // Switch endpoint without a new key: old key/headers cleared.
    const switched = settings.save({ providerBaseUrl: "https://api-b.example.com/v1" });
    expect(settings.getProviderApiKey()).toBeNull();
    expect(switched.provider.hasApiKey).toBe(false);
    expect(switched.provider.customHeaders).toEqual({});
    // Switch with a new key in the same patch: new key stored.
    settings.save({ providerBaseUrl: "https://api-c.example.com/v1", apiKey: "key-for-c" });
    expect(settings.getProviderApiKey()).toBe("key-for-c");
  });

  it("refuses non-HTTPS / credential-bearing feed URLs", () => {
    const { settings, app } = store();
    const before = settings.get().updates.feedUrl;
    expect(settings.save({ updateFeedUrl: "http://evil.example.com/feed" }).updates.feedUrl).toBe(
      before,
    );
    expect(
      settings.save({ updateFeedUrl: "https://user:pw@evil.example.com/feed" }).updates.feedUrl,
    ).toBe(before);
    expect(settings.save({ updateFeedUrl: "file:///etc/passwd" }).updates.feedUrl).toBe(before);
    expect(
      settings.save({ updateFeedUrl: "https://updates.example.com/jin/" }).updates.feedUrl,
    ).toBe("https://updates.example.com/jin");
    // Stored malicious value falls back to the default on read.
    setSetting(
      app,
      "app.settings.v1",
      JSON.stringify({ updates: { feedUrl: "http://evil.example.com/x" } }),
    );
    expect(settings.get().updates.feedUrl).toBe(before);
  });

  it("settings + secret writes are atomic (failure rolls both back)", () => {
    const { settings, app } = store();
    settings.save({
      providerKind: "openai-compatible",
      providerBaseUrl: "https://api-a.example.com/v1",
      apiKey: "key-for-a",
    });
    // Fail the settings-row write inside the transaction.
    app.db.exec(
      "CREATE TRIGGER fail_settings BEFORE UPDATE ON settings " +
        "WHEN NEW.key = 'app.settings.v1' BEGIN SELECT RAISE(ABORT, 'boom'); END",
    );
    expect(() =>
      settings.save({ providerBaseUrl: "https://api-b.example.com/v1", apiKey: "key-for-b" }),
    ).toThrow();
    app.db.exec("DROP TRIGGER fail_settings");
    // Neither the new endpoint nor the new key landed.
    expect(settings.get().provider.baseUrl).toBe("https://api-a.example.com/v1");
    expect(settings.getProviderApiKey()).toBe("key-for-a");
  });
});

describe("A batch settings: pixel/vision/cache prices/notifications", () => {
  it("defaults: pixel warn, vision auto, notifications on, cache prices unconfigured", () => {
    const { settings } = store();
    const loaded = settings.get();
    expect(loaded.agent.pixelDiffMode).toBe("warn");
    expect(loaded.agent.pixelUpdateBaselines).toBe(false);
    expect(loaded.agent.visionVerify).toBe("auto");
    expect(loaded.ui.taskNotifications).toBe(true);
    expect(loaded.provider.cacheReadPricePerMillion).toBeUndefined();
    expect(loaded.provider.cacheWritePricePerMillion).toBeUndefined();
  });

  it("round-trips patches and clears cache prices back to unconfigured", () => {
    const { settings } = store();
    const saved = settings.save({
      agentPixelDiffMode: "hard",
      agentPixelUpdateBaselines: true,
      agentVisionVerify: "on",
      uiTaskNotifications: false,
      providerCacheReadPrice: 0.5,
      providerCacheWritePrice: 6.25,
    });
    expect(saved.agent.pixelDiffMode).toBe("hard");
    expect(saved.agent.pixelUpdateBaselines).toBe(true);
    expect(saved.agent.visionVerify).toBe("on");
    expect(saved.ui.taskNotifications).toBe(false);
    expect(saved.provider.cacheReadPricePerMillion).toBe(0.5);
    expect(settings.providerConfig().cacheWritePricePerMillion).toBe(6.25);

    const cleared = settings.save({
      providerCacheReadPrice: null,
      providerCacheWritePrice: null,
      agentPixelUpdateBaselines: false,
    });
    expect(cleared.provider.cacheReadPricePerMillion).toBeUndefined();
    expect(cleared.agent.pixelUpdateBaselines).toBe(false);
  });

  it("sandboxStatus reports enabled + isolation axes", () => {
    const { settings } = store();
    const status = settings.sandboxStatus(tmpdir());
    expect(status.enabled).toBe(true);
    expect(typeof status.degraded).toBe("boolean");
    expect(status.warning === null).toBe(!status.degraded);
  });
});

describe("secret storage degradation warning (audit H3)", () => {
  it("exposes degraded status and warns once a b64 secret is stored", () => {
    const { settings, app } = store();
    const before = settings.secretStorageStatus();
    expect(before).toHaveProperty("encryptionAvailable");
    expect(before.degradedSecretCount).toBe(0);
    // Simulate the no-keyring fallback form directly.
    setSetting(app, "app.secret.github.token.v1", `b64:${Buffer.from("tok").toString("base64")}`);
    const after = settings.secretStorageStatus();
    expect(after.degraded).toBe(true);
    expect(after.degradedSecretCount).toBe(1);
    expect(after.warning).toMatch(/DEGRADED/);
    // Regression: the degraded-secret warning must not leak into
    // storageWarning — the Settings UI renders that field with the
    // "stored settings are corrupt, saving is refused" template, so a
    // healthy settings value plus a b64 secret showed a false corrupt
    // banner (and the secret warning twice). It travels only via
    // secretStorage.warning.
    const got = settings.get();
    expect(got.storageWarning).toBeNull();
    expect(got.secretStorage?.encrypted).toBe(false);
    expect(got.secretStorage?.warning).toMatch(/DEGRADED/);
    // No OS encryption in the test env: migration is a no-op and the b64
    // row survives untouched (never dropped on a failed re-encrypt).
    expect(settings.migrateDegradedSecrets()).toBe(0);
    expect(settings.secretStorageStatus().degradedSecretCount).toBe(1);
  });
});
