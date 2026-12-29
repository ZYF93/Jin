import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { preferencePromptBlock, UserProfileStore } from "./profile";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function store(): { dir: string; profile: UserProfileStore } {
  const dir = mkdtempSync(join(tmpdir(), "jin-profile-"));
  roots.push(dir);
  return { dir, profile: new UserProfileStore(dir) };
}

describe("user profile (item 37)", () => {
  it("learns preferences as pending until confirmed", () => {
    const { profile } = store();
    const learned = profile.learnFromCorrection("以后都优先用 pnpm，不要用 npm");
    expect(learned?.status).toBe("pending");
    expect(preferencePromptBlock(profile.preferences())).toBe("");
    profile.setPreferenceStatus(learned!.id, "confirmed");
    expect(preferencePromptBlock(profile.preferences())).toContain("pnpm");
    // Re-observing bumps evidence instead of duplicating.
    const again = profile.learnFromCorrection("以后都优先用 pnpm，不要用 npm");
    expect(again?.observations).toBe(2);
    expect(profile.learnFromCorrection("fix the bug please")).toBeNull();
  });

  it("strips file/symbol by default and purges on share off", () => {
    const { profile } = store();
    // M23: no opt-in, no recording at all.
    expect(
      profile.recordProject({
        root: "/tmp/a",
        name: "A",
        constraintNames: [],
        nodes: [],
      }),
    ).toBeNull();
    profile.setProjectOptIn("/tmp/a", "A", true);
    profile.recordProject({
      root: "/tmp/a",
      name: "A",
      constraintNames: ["no-any"],
      nodes: [
        {
          name: "Session",
          level: "L1",
          kind: "module",
          responsibility: "state",
          file: "src/session.ts",
          symbol: "Session",
        },
      ],
    });
    let hits = profile.searchCrossProject("session");
    expect(hits[0]?.file).toBeUndefined();

    profile.setShareCode("/tmp/a", true);
    profile.recordProject({
      root: "/tmp/a",
      name: "A",
      constraintNames: [],
      nodes: [
        {
          name: "Session",
          level: "L1",
          kind: "module",
          responsibility: "state",
          file: "src/session.ts",
          symbol: "Session",
        },
      ],
    });
    hits = profile.searchCrossProject("session.ts");
    expect(hits[0]?.file).toBe("src/session.ts");

    profile.setShareCode("/tmp/a", false);
    expect(profile.searchCrossProject("session.ts")).toEqual([]);
    expect(profile.searchCrossProject("session", { excludeRoot: "/tmp/a" })).toEqual([]);
  });

  it("user constraints validate and toggle", () => {
    const { profile } = store();
    const rule = profile.addUserConstraint({
      id: "r1",
      name: "no console",
      enabled: true,
      source: "manual-user",
      createdAt: new Date().toISOString(),
      kind: "forbidden-pattern",
      pattern: "console\\.log",
    });
    expect(profile.enabledUserConstraints()).toHaveLength(1);
    profile.toggleUserConstraint(rule.id, false);
    expect(profile.enabledUserConstraints()).toHaveLength(0);
  });

  it("corrupt profile is preserved and mutations refuse", () => {
    const { dir, profile } = store();
    writeFileSync(join(dir, "user-profile.json"), "{not json", "utf8");
    expect(profile.error()).toMatch(/corrupt/);
    expect(profile.userConstraints()).toEqual([]);
    expect(() => profile.learnFromCorrection("always use tabs please")).toThrow(/corrupt/);
  });
});

describe("cross-project opt-in + command gate (audit M23)", () => {
  it("shareCode=false in a hand-edited file strips file/symbol on load and search", () => {
    const { dir, profile } = store();
    writeFileSync(
      join(dir, "user-profile.json"),
      JSON.stringify({
        version: 1,
        constraints: [],
        preferences: [],
        projects: [
          {
            root: "/tmp/b",
            name: "B",
            updatedAt: "2026-01-01",
            shareCode: false,
            optedIn: true,
            constraintNames: [],
            nodes: [
              {
                name: "SecretNode",
                level: "L1",
                kind: "module",
                responsibility: "hidden",
                file: "src/secret.ts",
                symbol: "SecretNode",
              },
            ],
          },
        ],
      }),
      "utf8",
    );
    expect(JSON.stringify(profile.projects())).not.toContain("src/secret.ts");
    expect(profile.searchCrossProject("secret.ts")).toEqual([]);
  });

  it("enabled user command constraint lands disabled without confirmation", () => {
    const { profile } = store();
    const rule = profile.addUserConstraint({
      id: "cmd1",
      name: "run tests",
      enabled: true,
      source: "manual-user",
      createdAt: new Date().toISOString(),
      kind: "command",
      command: "npm test",
    } as never);
    expect(rule.enabled).toBe(false);
    const confirmed = profile.addUserConstraint(
      {
        id: "cmd2",
        name: "run tests 2",
        enabled: true,
        source: "manual-user",
        createdAt: new Date().toISOString(),
        kind: "command",
        command: "npm test",
      } as never,
      { confirmCommand: true },
    );
    expect(confirmed.enabled).toBe(true);
  });
});
