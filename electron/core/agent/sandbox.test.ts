import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import {
  buildSandboxEnv,
  detectNetworkIsolation,
  diffWorkspaceWrites,
  isSecretEnvName,
  snapshotWorkspaceWrites,
  wrapWithNetworkIsolation,
} from "./sandbox";

const roots: string[] = [];

function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), "jin-sandbox-"));
  roots.push(root);
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "a.ts"), "export const a = 1;\n", "utf8");
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("buildSandboxEnv", () => {
  it("whitelists toolchain vars and strips secret-looking ones", () => {
    const root = fixture();
    const env = buildSandboxEnv(root, {
      PATH: "/usr/bin",
      LANG: "en_US.UTF-8",
      OPENAI_API_KEY: "sk-secret",
      GITHUB_TOKEN: "ghp_secret",
      MY_SECRET: "shh",
      DATABASE_PASSWORD: "pw",
      AWS_ACCESS_KEY_ID: "AKIA",
      SOME_RANDOM_VAR: "nope",
      HOME: "/home/real-user",
    } as unknown as NodeJS.ProcessEnv);
    expect(env.PATH).toBe("/usr/bin");
    expect(env.LANG).toBe("en_US.UTF-8");
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.GITHUB_TOKEN).toBeUndefined();
    expect(env.MY_SECRET).toBeUndefined();
    expect(env.DATABASE_PASSWORD).toBeUndefined();
    expect(env.AWS_ACCESS_KEY_ID).toBeUndefined();
    expect(env.SOME_RANDOM_VAR).toBeUndefined();
    // HOME/TMPDIR are redirected inside the workspace, never the real home.
    expect(env.HOME).toBe(join(root, ".jin", "cache", "sandbox-home"));
    expect(env.TMPDIR).toBe(join(root, ".jin", "cache", "sandbox-tmp"));
  });

  it("extra vars cannot smuggle secrets back in", () => {
    const root = fixture();
    const env = buildSandboxEnv(root, { PATH: "/usr/bin" } as unknown as NodeJS.ProcessEnv, {
      CI: "1",
      NPM_TOKEN: "secret",
    });
    expect(env.CI).toBe("1");
    expect(env.NPM_TOKEN).toBeUndefined();
  });

  it("classifies secret env names", () => {
    expect(isSecretEnvName("OPENAI_API_KEY")).toBe(true);
    expect(isSecretEnvName("auth_token")).toBe(true);
    expect(isSecretEnvName("CLIENT_SECRET")).toBe(true);
    expect(isSecretEnvName("PATH")).toBe(false);
    expect(isSecretEnvName("LANG")).toBe(false);
  });
});

describe("detectNetworkIsolation", () => {
  it("uses unshare on Linux when the probe succeeds", () => {
    expect(detectNetworkIsolation({ platform: "linux", runProbe: () => true })).toBe("unshare");
  });

  it("falls back to none on Linux when unshare is unavailable", () => {
    expect(detectNetworkIsolation({ platform: "linux", runProbe: () => false })).toBe("none");
  });

  it("uses sandbox-exec on macOS when present, none when absent", () => {
    expect(detectNetworkIsolation({ platform: "darwin", runProbe: () => true })).toBe(
      "sandbox-exec",
    );
    expect(detectNetworkIsolation({ platform: "darwin", runProbe: () => false })).toBe("none");
  });

  it("reports none on Windows without probing", () => {
    let probed = false;
    const level = detectNetworkIsolation({
      platform: "win32",
      runProbe: () => {
        probed = true;
        return true;
      },
    });
    expect(level).toBe("none");
    expect(probed).toBe(false);
  });

  it("wraps commands per isolation level", () => {
    expect(wrapWithNetworkIsolation("/bin/sh", ["-c", "ls"], "unshare")).toEqual({
      executable: "unshare",
      args: ["-rn", "/bin/sh", "-c", "ls"],
    });
    const mac = wrapWithNetworkIsolation("/bin/sh", ["-c", "ls"], "sandbox-exec");
    expect(mac.executable).toBe("sandbox-exec");
    expect(mac.args[0]).toBe("-p");
    expect(mac.args[1]).toContain("deny network");
    expect(wrapWithNetworkIsolation("/bin/sh", ["-c", "ls"], "none")).toEqual({
      executable: "/bin/sh",
      args: ["-c", "ls"],
    });
  });
});

describe("write-scope detection", () => {
  it("flags writes outside allowedPaths and allows writes inside", () => {
    const root = fixture();
    const before = snapshotWorkspaceWrites(root);
    writeFileSync(join(root, "src", "a.ts"), "export const a = 2;\n", "utf8");
    writeFileSync(join(root, "evil.txt"), "bypass\n", "utf8");
    const after = snapshotWorkspaceWrites(root);
    const diff = diffWorkspaceWrites(root, before, after, ["src/a.ts"]);
    expect(diff.changedPaths).toContain("evil.txt");
    expect(diff.violations).toEqual(["evil.txt"]);
  });

  it("flags deletions outside the scope", () => {
    const root = fixture();
    writeFileSync(join(root, "keep.txt"), "keep\n", "utf8");
    const before = snapshotWorkspaceWrites(root);
    rmSync(join(root, "keep.txt"));
    const after = snapshotWorkspaceWrites(root);
    const diff = diffWorkspaceWrites(root, before, after, ["src/a.ts"]);
    expect(diff.violations).toEqual(["keep.txt"]);
  });

  it("ignores build-output and .jin churn", () => {
    const root = fixture();
    const before = snapshotWorkspaceWrites(root);
    mkdirSync(join(root, "dist"), { recursive: true });
    writeFileSync(join(root, "dist", "bundle.js"), "x", "utf8");
    mkdirSync(join(root, ".jin", "cache"), { recursive: true });
    writeFileSync(join(root, ".jin", "cache", "shell-audit.jsonl"), "{}\n", "utf8");
    const after = snapshotWorkspaceWrites(root);
    const diff = diffWorkspaceWrites(root, before, after, []);
    expect(diff.changedPaths).toEqual([]);
    expect(diff.violations).toEqual([]);
  });

  it("flags symlink escapes even without an allowed set", () => {
    if (process.platform === "win32") return;
    const root = fixture();
    const outside = fixture();
    const before = snapshotWorkspaceWrites(root);
    symlinkSync(outside, join(root, "src", "escape"));
    const after = snapshotWorkspaceWrites(root);
    const diff = diffWorkspaceWrites(root, before, after);
    expect(diff.violations).toEqual(["src/escape"]);
  });

  it("reports truncation when the file bound is hit", () => {
    const root = fixture();
    for (let i = 0; i < 5; i += 1) {
      writeFileSync(join(root, `f${i}.txt`), "x", "utf8");
    }
    const snap = snapshotWorkspaceWrites(root, 2);
    expect(snap.truncated).toBe(true);
    expect(snap.entries.size).toBe(2);
  });
});
