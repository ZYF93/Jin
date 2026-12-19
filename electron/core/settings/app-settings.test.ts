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
  it("defaults smokeTest off and sandbox off (conservative)", () => {
    const { settings } = store();
    expect(settings.get().agent.smokeTest).toBe("off");
    expect(settings.get().agent.sandbox).toBe(false);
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
    expect(loaded.agent.sandbox).toBe(false);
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
