import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
// Native canonical form: plain realpathSync keeps Windows 8.3 spellings
// (RUNNER~1) that the profile canonicalisation no longer emits.
import { canonicalExistingPath } from "../canonical-path";
import {
  buildSandboxEnv,
  detectNetworkIsolation,
  diffWorkspaceWrites,
  isSecretEnvName,
  snapshotWorkspaceWrites,
  wrapWithNetworkIsolation,
} from "./sandbox";

const roots: string[] = [];

/**
 * A path as it appears inside an SBPL string literal: backslashes and
 * quotes are escaped. On POSIX tmpdirs this is the identity, but a
 * Windows root (C:\Users\…) appears doubled in the profile — asserting
 * the raw path there fails even though the profile is correct.
 */
function sbplPath(path: string): string {
  return path.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), "jin-sandbox-"));
  roots.push(root);
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "a.ts"), "export const a = 1;\n", "utf8");
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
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
    expect(env.PATH?.startsWith("/usr/bin")).toBe(true);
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

  it("completes the toolchain: cargo bin on PATH, rustup home, cache links", () => {
    const root = fixture();
    const realHome = mkdtempSync(join(tmpdir(), "jin-real-home-"));
    roots.push(realHome);
    mkdirSync(join(realHome, ".cargo", "bin"), { recursive: true });
    writeFileSync(join(realHome, ".cargo", "bin", "cargo"), "#!/bin/sh\n", "utf8");
    mkdirSync(join(realHome, ".cargo", "registry"), { recursive: true });
    writeFileSync(join(realHome, ".cargo", "credentials.toml"), 'token = "x"\n', "utf8");
    mkdirSync(join(realHome, ".rustup"), { recursive: true });
    // Desktop-launched Jin: PATH has no ~/.cargo/bin (the cargo-not-found bug).
    const env = buildSandboxEnv(root, {
      PATH: "/usr/bin",
      HOME: realHome,
    } as unknown as NodeJS.ProcessEnv);
    expect(env.PATH).toContain(join(realHome, ".cargo", "bin"));
    expect(env.RUSTUP_HOME).toBe(join(realHome, ".rustup"));
    const sandboxHome = join(root, ".jin", "cache", "sandbox-home");
    expect(env.CARGO_HOME).toBe(join(sandboxHome, ".cargo"));
    // Registry cache linked for offline builds; credentials never linked.
    expect(readlinkSync(join(sandboxHome, ".cargo", "registry"))).toBe(
      join(realHome, ".cargo", "registry"),
    );
    expect(existsSync(join(sandboxHome, ".cargo", "credentials.toml"))).toBe(false);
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
    // Toolchain roots are platform paths: /usr on POSIX, Program Files on
    // Windows (resolve("/usr/bin/node") there is C:\\usr\\bin\\node).
    const toolchainNode =
      process.platform === "win32"
        ? join(process.env.ProgramFiles ?? "C:\\Program Files", "nodejs", "node.exe")
        : "/usr/bin/node";
    expect(classifyReadTier(root, toolchainNode, home)).toBe("toolchain");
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
    expect(profile).toContain(sbplPath(join(canonicalExistingPath(home), ".ssh")));
  });

  it("builds a macOS write-whitelist profile scoped to the root", async () => {
    const { macosSandboxProfile, wrapSandboxedCommand } = await import("./sandbox");
    const root = fixture();
    const profile = macosSandboxProfile(root);
    expect(profile).toContain("(deny network*)");
    expect(profile).toContain("(deny file-write*)");
    expect(profile).toContain(
      `(allow file-write* (subpath "${sbplPath(canonicalExistingPath(root))}")`,
    );
    const wrapped = wrapSandboxedCommand("/bin/sh", ["-c", "ls"], root, {
      platform: "darwin",
      runProbe: () => true,
    });
    expect(wrapped.executable).toBe("sandbox-exec");
    expect(wrapped.filesystemIsolation).toBe("sandbox-exec");
    expect(wrapped.networkIsolation).toBe("sandbox-exec");
  });

  it("macOS profile names canonical paths, not symlink aliases of the root", async () => {
    // The kernel matches SBPL subpaths against the resolved path: an allow
    // for /var/folders/… never matches writes to /private/var/folders/…,
    // which denied every in-workspace write on macOS.
    if (process.platform === "win32") return;
    const { macosSandboxProfile } = await import("./sandbox");
    const root = fixture();
    const alias = `${root}-alias`;
    symlinkSync(root, alias, "dir");
    roots.push(alias);
    const profile = macosSandboxProfile(alias);
    expect(profile).toContain(
      `(allow file-write* (subpath "${sbplPath(canonicalExistingPath(root))}")`,
    );
    expect(profile).toContain(
      `(allow file-write* (subpath "${sbplPath(join(canonicalExistingPath(root), ".jin", "cache"))}")`,
    );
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

describe("sandbox hardening (19/20)", () => {
  it("extra vars cannot override the redirect or inject execution hooks", () => {
    const root = fixture();
    const env = buildSandboxEnv(root, { PATH: "/usr/bin" } as unknown as NodeJS.ProcessEnv, {
      CI: "1",
      HOME: "/home/real-user",
      TMPDIR: "/tmp",
      PATH: "/evil/bin",
      LD_PRELOAD: "/evil.so",
      NODE_OPTIONS: "--require /evil.js",
      GIT_DIR: "/evil/.git",
      DATABASE_URL: "postgres://u:p@host/db",
    });
    expect(env.CI).toBe("1");
    expect(env.HOME).toBe(join(root, ".jin", "cache", "sandbox-home"));
    expect(env.PATH?.startsWith("/usr/bin")).toBe(true);
    expect(env.PATH).not.toContain("/evil/bin");
    expect(env.LD_PRELOAD).toBeUndefined();
    expect(env.NODE_OPTIONS).toBeUndefined();
    expect(env.GIT_DIR).toBeUndefined();
    expect(env.DATABASE_URL).toBeUndefined();
    expect(isSecretEnvName("DATABASE_URL")).toBe(true);
    expect(isSecretEnvName("MY_APIKEY")).toBe(true);
  });

  it("node_modules symlink target and .git/hooks are read-only in wraps; .env masked", async () => {
    const { macosSandboxProfile, protectedWritePaths, sensitiveReadPaths, wrapSandboxedCommand } =
      await import("./sandbox");
    const root = fixture();
    const outside = fixture();
    mkdirSync(join(outside, "pkg"), { recursive: true });
    symlinkSync(outside, join(root, "node_modules"));
    mkdirSync(join(root, ".git", "hooks"), { recursive: true });
    writeFileSync(join(root, ".git", "config"), "[core]\n", "utf8");
    writeFileSync(join(root, ".env"), "SECRET=1\n", "utf8");
    writeFileSync(join(root, ".env.example"), "SECRET=\n", "utf8");
    expect(protectedWritePaths(root).map(({ path }) => path)).toContain(
      join(root, ".git", "hooks"),
    );
    const sensitive = sensitiveReadPaths(root, outside).map(({ path }) => path);
    expect(sensitive).toContain(join(root, ".env"));
    expect(sensitive).not.toContain(join(root, ".env.example"));
    // bwrap: ro-bind for both, never a writable bind of the target.
    let calls = 0;
    const bwrap = wrapSandboxedCommand("/bin/sh", ["-c", "ls"], root, {
      platform: "linux",
      runProbe: () => {
        calls += 1;
        return calls === 2;
      },
    });
    const joined = bwrap.args.join(" ");
    // The bind target is canonicalized (realpath of the symlink target):
    // on macOS `outside` is /var/folders/… but the target binds as
    // /private/var/folders/….
    const outsideReal = canonicalExistingPath(outside);
    expect(joined).toContain(`--ro-bind ${outsideReal} ${outsideReal}`);
    expect(joined).not.toContain(`--bind ${outsideReal} ${outsideReal}`);
    expect(joined).toContain(`--ro-bind ${join(root, ".git", "hooks")}`);
    // macOS: deny after allow for hooks + node_modules target.
    const profile = macosSandboxProfile(root, outside);
    expect(
      profile.indexOf(sbplPath(join(canonicalExistingPath(root), ".git", "hooks"))),
    ).toBeGreaterThan(profile.indexOf("(allow file-write*"));
    expect(profile).toContain(`(deny file-write*`);
    expect(profile).not.toContain(
      `(allow file-write* (subpath "${sbplPath(canonicalExistingPath(root))}") (subpath "${sbplPath(outsideReal)}")`,
    );
  });

  it("allowNetwork keeps filesystem isolation and reports network none", async () => {
    const { sandboxStatus, wrapSandboxedCommand } = await import("./sandbox");
    const root = fixture();
    const wrapped = wrapSandboxedCommand("node", ["server.mjs"], root, {
      platform: "linux",
      allowNetwork: true,
      runProbe: () => true,
    });
    expect(wrapped.args[0]).toBe("-rm");
    expect(wrapped.networkIsolation).toBe("none");
    expect(wrapped.filesystemIsolation).toBe("unshare-mount");
    expect(wrapped.readIsolation).toBe("sensitive-masked");
    const degraded = sandboxStatus(root, { platform: "win32", runProbe: () => false });
    expect(degraded.degraded).toBe(true);
    expect(degraded.warning).toMatch(/degraded/);
  });

  it("write detection flags .git/hooks and .jin config changes", () => {
    const root = fixture();
    mkdirSync(join(root, ".git", "hooks"), { recursive: true });
    mkdirSync(join(root, ".jin", "cache"), { recursive: true });
    writeFileSync(join(root, ".jin", "frontend-verify.json"), "{}\n", "utf8");
    const before = snapshotWorkspaceWrites(root);
    writeFileSync(join(root, ".git", "hooks", "pre-commit"), "#!/bin/sh\n", "utf8");
    writeFileSync(join(root, ".jin", "frontend-verify.json"), '{"x":1}\n', "utf8");
    writeFileSync(join(root, ".jin", "cache", "churn.txt"), "ok\n", "utf8");
    const after = snapshotWorkspaceWrites(root);
    const diff = diffWorkspaceWrites(root, before, after, [
      ".git/hooks/pre-commit",
      ".jin/frontend-verify.json",
    ]);
    expect(diff.violations).toContain(".git/hooks/pre-commit");
    expect(diff.violations).toContain(".jin/frontend-verify.json");
    expect(diff.changedPaths).not.toContain(".jin/cache/churn.txt");
  });
});

import { windowsHelperCandidates, wrapSandboxedCommand } from "./sandbox";

describe("windows helper discovery + fail-closed (audit H6)", () => {
  it("candidates include process.resourcesPath (extraResources layout)", () => {
    const candidates = windowsHelperCandidates({
      env: {} as NodeJS.ProcessEnv,
      resourcesPath: "C:\\Program Files\\Jin\\resources",
    });
    expect(candidates[0]).toContain("resources");
    expect(candidates[0]).toContain("jin-sandbox-helper.exe");
  });

  it("requireIsolation throws instead of returning a bare command", () => {
    const root = fixture();
    expect(() =>
      wrapSandboxedCommand("echo", ["hi"], root, {
        platform: "win32",
        env: {} as NodeJS.ProcessEnv,
        resourcesPath: join(root, "nope"),
        fileExists: () => false,
        runProbe: () => false,
        requireIsolation: true,
      }),
    ).toThrow(/fail-closed/);
  });
});
