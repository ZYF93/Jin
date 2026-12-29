import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { openAppDatabase, setSetting } from "../db/app-db";
import { SettingsStore } from "./app-settings";

const roots: string[] = [];

function store(): { settings: SettingsStore; app: ReturnType<typeof openAppDatabase> } {
  const root = mkdtempSync(join(tmpdir(), "jin-settings-"));
  roots.push(root);
  const app = openAppDatabase(join(root, "jin.db"));
  return { settings: new SettingsStore(app), app };
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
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

  it("reset restores defaults but keeps identity and stored keys", () => {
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
    expect(reset.provider.hasApiKey).toBe(true);
    expect(settings.getProviderApiKey()).toBe("secret-value");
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
