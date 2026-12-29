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

describe("wrapSandboxedCommand filesystem isolation", () => {
  it("prefers unshare mount namespace on Linux when the probe passes", async () => {
    const { wrapSandboxedCommand } = await import("./sandbox");
    const root = fixture();
    const wrapped = wrapSandboxedCommand("/bin/sh", ["-c", "ls"], root, {
      platform: "linux",
      runProbe: () => true,
    });
    expect(wrapped.executable).toBe("unshare");
    expect(wrapped.args[0]).toBe("-rmn");
    expect(wrapped.networkIsolation).toBe("unshare");
    expect(wrapped.filesystemIsolation).toBe("unshare-mount");
    // Mount script binds the root read-write and remounts the rest ro.
    expect(wrapped.args.join("\n")).toContain("remount,ro,bind");
  });

  it("falls back to bwrap, then network-only, then none on Linux", async () => {
    const { wrapSandboxedCommand } = await import("./sandbox");
    const root = fixture();
    // unshare-mount probe fails, bwrap+net passes.
    let calls = 0;
    const bwrapNet = wrapSandboxedCommand("/bin/sh", ["-c", "ls"], root, {
      platform: "linux",
      runProbe: () => {
        calls += 1;
        return calls === 2;
      },
    });
    expect(bwrapNet.executable).toBe("bwrap");
    expect(bwrapNet.args).toContain("--ro-bind");
    expect(bwrapNet.args).toContain("--unshare-net");
    expect(bwrapNet.filesystemIsolation).toBe("bwrap");
    expect(bwrapNet.networkIsolation).toBe("unshare");
    // Only network-only unshare passes.
    calls = 0;
    const netOnly = wrapSandboxedCommand("/bin/sh", ["-c", "ls"], root, {
      platform: "linux",
      runProbe: (command, args) => command === "unshare" && args[0] === "-rn",
    });
    expect(netOnly.networkIsolation).toBe("unshare");
    expect(netOnly.filesystemIsolation).toBe("none");
    // Nothing passes: honest none/none, command unwrapped.
    const none = wrapSandboxedCommand("/bin/sh", ["-c", "ls"], root, {
      platform: "linux",
      runProbe: () => false,
    });
    expect(none).toEqual({
      executable: "/bin/sh",
      args: ["-c", "ls"],
      networkIsolation: "none",
      filesystemIsolation: "none",
      readIsolation: "none",
    });
  });

  it("reports none on Windows when no helper exists (detection only)", async () => {
    const { wrapSandboxedCommand } = await import("./sandbox");
    const root = fixture();
    let probed = false;
    const wrapped = wrapSandboxedCommand("cmd.exe", ["/c", "dir"], root, {
      platform: "win32",
      runProbe: () => {
        probed = true;
        return true;
      },
    });
    expect(wrapped.networkIsolation).toBe("none");
    expect(wrapped.filesystemIsolation).toBe("none");
    expect(wrapped.readIsolation).toBe("none");
    expect(probed).toBe(false);
  });

  it("uses a Windows helper only when it exists and its self-test passes", async () => {
    const { wrapSandboxedCommand } = await import("./sandbox");
    const root = fixture();
    const helper = "C:\\jin\\jin-sandbox-helper.exe";
    const wrapped = wrapSandboxedCommand("cmd.exe", ["/c", "dir"], root, {
      platform: "win32",
      helperPath: helper,
      fileExists: (path) => path === helper,
      runProbe: (command, args) => command === helper && args[0] === "--self-test",
    });
    expect(wrapped.executable).toBe(helper);
    expect(wrapped.args).toContain("--deny-network");
    expect(wrapped.args).toContain("--mask-sensitive-reads");
    expect(wrapped.networkIsolation).toBe("windows-helper");
    expect(wrapped.filesystemIsolation).toBe("windows-helper");
    expect(wrapped.readIsolation).toBe("windows-helper");
    // Exists but self-test fails: never used, honest none.
    const rejected = wrapSandboxedCommand("cmd.exe", ["/c", "dir"], root, {
      platform: "win32",
      helperPath: helper,
      fileExists: () => true,
      runProbe: () => false,
    });
    expect(rejected.executable).toBe("cmd.exe");
    expect(rejected.networkIsolation).toBe("none");
  });

  it("masks credential stores in Linux/macOS wraps and classifies read tiers", async () => {
    const { classifyReadTier, macosSandboxProfile, sensitiveReadPaths, wrapSandboxedCommand } =
      await import("./sandbox");
    const root = fixture();
    const home = fixture();
    mkdirSync(join(home, ".ssh"), { recursive: true });
    writeFileSync(join(home, ".npmrc"), "//registry/:_authToken=x\n", "utf8");
    const sensitive = sensitiveReadPaths(root, home).map(({ path }) => path);
    expect(sensitive).toContain(join(home, ".ssh"));
    expect(sensitive).toContain(join(home, ".npmrc"));
    expect(classifyReadTier(root, join(root, "src", "a.ts"), home)).toBe("workspace");
    expect(classifyReadTier(root, join(home, ".ssh", "id_rsa"), home)).toBe("sensitive");
    expect(classifyReadTier(root, "/usr/bin/node", home)).toBe("toolchain");
    expect(classifyReadTier(root, join(home, "notes.txt"), home)).toBe("outside");
    // Linux unshare wrap passes existing sensitive paths to the mount script.
    const linux = wrapSandboxedCommand("/bin/sh", ["-c", "ls"], root, {
      platform: "linux",
      homeDir: home,
      runProbe: () => true,
    });
    expect(linux.readIsolation).toBe("sensitive-masked");
    expect(linux.args).toContain(join(home, ".ssh"));
    expect(linux.args).toContain(join(home, ".npmrc"));
    // macOS profile denies reading them.
    const profile = macosSandboxProfile(root, home);
    expect(profile).toContain("(deny file-read*");
    expect(profile).toContain(join(home, ".ssh"));
  });

  it("builds a macOS write-whitelist profile scoped to the root", async () => {
    const { macosSandboxProfile, wrapSandboxedCommand } = await import("./sandbox");
    const root = fixture();
    const profile = macosSandboxProfile(root);
    expect(profile).toContain("(deny network*)");
    expect(profile).toContain("(deny file-write*)");
    expect(profile).toContain(`(allow file-write* (subpath "${root}")`);
    const wrapped = wrapSandboxedCommand("/bin/sh", ["-c", "ls"], root, {
      platform: "darwin",
      runProbe: () => true,
    });
    expect(wrapped.executable).toBe("sandbox-exec");
    expect(wrapped.filesystemIsolation).toBe("sandbox-exec");
    expect(wrapped.networkIsolation).toBe("sandbox-exec");
  });

  it("actually blocks writes outside the root on Linux when unshare works", async () => {
    if (process.platform !== "linux") return;
    const { spawnSync } = await import("node:child_process");
    const { existsSync } = await import("node:fs");
    const { wrapSandboxedCommand } = await import("./sandbox");
    const root = fixture();
    const outside = fixture();
    const wrapped = wrapSandboxedCommand(
      "/bin/sh",
      ["-c", `echo inside > inside.txt; echo evil > ${join(outside, "evil.txt")} || echo BLOCKED`],
      root,
    );
    if (wrapped.filesystemIsolation === "none") return; // mechanism unavailable here
    const result = spawnSync(wrapped.executable, wrapped.args, {
      cwd: root,
      encoding: "utf8",
      timeout: 10_000,
    });
    expect(result.stdout).toContain("BLOCKED");
    expect(existsSync(join(root, "inside.txt"))).toBe(true);
    expect(existsSync(join(outside, "evil.txt"))).toBe(false);
  });
});
