import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import {
  findOnToolchainPath,
  formatMissingToolchains,
  missingToolchains,
  requiredToolchains,
  toolchainInstallHint,
} from "./toolchain";

const roots: string[] = [];
function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), "jin-toolchain-"));
  roots.push(root);
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe("toolchain preflight", () => {
  it("detects Rust from scope files before Cargo.toml exists (new project)", () => {
    const root = fixture();
    const required = requiredToolchains(root, ["Cargo.toml", "src/main.rs"]);
    expect(required.map((req) => req.command)).toEqual(["cargo"]);
    const missing = missingToolchains(root, ["src/main.rs"], {
      PATH: "/nonexistent",
      HOME: root,
    } as unknown as NodeJS.ProcessEnv);
    expect(missing.map((req) => req.command)).toEqual(["cargo"]);
    expect(formatMissingToolchains(missing)).toContain("rustup");
  });

  it("finds cargo in ~/.cargo/bin even when PATH lacks it (desktop launch)", () => {
    const root = fixture();
    const home = fixture();
    mkdirSync(join(home, ".cargo", "bin"), { recursive: true });
    // Windows resolves bare commands through PATHEXT, so the fixture
    // must carry the .exe a real rustup install ships there.
    const cargoName = process.platform === "win32" ? "cargo.exe" : "cargo";
    writeFileSync(join(home, ".cargo", "bin", cargoName), "#!/bin/sh\n", { mode: 0o755 });
    const env = { PATH: "/usr/bin", HOME: home } as unknown as NodeJS.ProcessEnv;
    expect(findOnToolchainPath("cargo", env)).toBe(join(home, ".cargo", "bin", cargoName));
    expect(missingToolchains(root, ["Cargo.toml"], env)).toEqual([]);
  });

  it("detects markers and package managers on disk, hints name the install", () => {
    const root = fixture();
    writeFileSync(join(root, "go.mod"), "module x\n", "utf8");
    writeFileSync(join(root, "pnpm-lock.yaml"), "", "utf8");
    const commands = requiredToolchains(root).map((req) => req.command);
    expect(commands).toContain("go");
    expect(commands).toContain("pnpm");
    expect(toolchainInstallHint("cargo")).toContain("rustup");
    expect(toolchainInstallHint("cargo.exe")).toContain("Rust");
    expect(toolchainInstallHint("some-random-tool")).toBeNull();
  });
});
