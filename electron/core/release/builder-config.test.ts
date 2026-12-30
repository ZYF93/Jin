import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { parse } from "yaml";
/** D23/D25: builder config really carries multi-arch targets + helper. */
describe("electron-builder config", () => {
  const config = parse(
    readFileSync(join(process.cwd(), "electron-builder.json5"), "utf8").replace(
      /^\s*\/\/.*$/gm,
      "",
    ),
  ) as {
    [platform: string]: {
      target: Array<{ arch: string[] }>;
      artifactName: string;
      extraResources?: Array<{ from: string; to: string }>;
    };
  };
  it("every platform builds x64 and arm64 with arch in artifact names", () => {
    for (const platform of ["mac", "win", "linux"]) {
      const targets = config[platform]?.target ?? [];
      expect(targets.length).toBeGreaterThan(0);
      for (const target of targets) {
        expect([...target.arch].sort()).toEqual(["arm64", "x64"]);
      }
      expect(config[platform]?.artifactName).toContain("${arch}");
    }
  });
  it("windows ships the sandbox helper from the Release build dir", () => {
    const resources = config.win?.extraResources ?? [];
    const helper = resources.find((entry) => entry.to === "jin-sandbox-helper.exe");
    expect(helper?.from).toBe("native/windows-sandbox-helper/build/Release/jin-sandbox-helper.exe");
  });
  it("retired panels are gone or empty stubs, and unreferenced (D24)", () => {
    // Snapshot pushes cannot delete remote files, so the three retired
    // panels may still exist on the remote as empty stubs (`export {};`).
    // Absent (local) and empty-stub (remote/CI) are both fine; any real
    // content is not.
    for (const name of ["SettingsDialog", "GitPanel", "ConstraintPanel"]) {
      const path = join(process.cwd(), "src/components", `${name}.tsx`);
      if (existsSync(path)) {
        const body = readFileSync(path, "utf8")
          .replace(/\/\*[\s\S]*?\*\//g, "")
          .replace(/^\s*\/\/.*$/gm, "")
          .trim();
        expect(body, `${name}.tsx must stay an empty stub`).toMatch(/^export\s*\{\s*\};?$/);
      }
    }
    // Unreferenced means no import of the retired modules anywhere in the
    // shipped source — not just the files being absent. (Historical
    // comments mentioning the names are fine; imports are not.)
    const offenders: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (/\.tsx?$/.test(entry.name) && !entry.name.endsWith(".test.ts")) {
          const text = readFileSync(path, "utf8");
          if (/from\s+["'][^"']*(SettingsDialog|GitPanel|ConstraintPanel)["']/.test(text)) {
            offenders.push(path);
          }
        }
      }
    };
    for (const root of ["src", "electron", "shared"]) walk(join(process.cwd(), root));
    expect(offenders).toEqual([]);
  });
});

/** Minimal PE header with the given COFF machine type. */
function peFixture(machine: number): Buffer {
  const buffer = Buffer.alloc(0x80);
  buffer[0] = 0x4d; // M
  buffer[1] = 0x5a; // Z
  buffer.writeUInt32LE(0x40, 0x3c); // e_lfanew
  buffer.write("PE\0\0", 0x40, "latin1");
  buffer.writeUInt16LE(machine, 0x44);
  return buffer;
}

/** Minimal ELF header with the given e_machine. */
function elfFixture(machine: number): Buffer {
  const buffer = Buffer.alloc(64);
  buffer[0] = 0x7f;
  buffer.write("ELF", 1, "latin1");
  buffer[5] = 1; // little-endian
  buffer.writeUInt16LE(machine, 18);
  return buffer;
}

function runArchGuard(args: string[]): { status: number; output: string } {
  try {
    const output = execFileSync(
      process.execPath,
      [join(process.cwd(), "scripts/check-native-arch.mjs"), ...args],
      { encoding: "utf8" },
    );
    return { status: 0, output };
  } catch (error) {
    const failed = error as { status?: number; stdout?: string; stderr?: string };
    return { status: failed.status ?? 1, output: `${failed.stdout ?? ""}${failed.stderr ?? ""}` };
  }
}

describe("check-native-arch guard (M25)", () => {
  it("fails when the helper PE arch does not match the win target", () => {
    const dir = mkdtempSync(join(tmpdir(), "jin-arch-"));
    try {
      const onnxRoot = join(dir, "onnx");
      const bindingDir = join(onnxRoot, "napi-v6", "win32", "arm64");
      mkdirSync(bindingDir, { recursive: true });
      writeFileSync(join(bindingDir, "onnxruntime_binding.node"), peFixture(0xaa64));
      const helper = join(dir, "jin-sandbox-helper.exe");
      writeFileSync(helper, peFixture(0x8664)); // x64 helper, arm64 target

      const mismatch = runArchGuard([
        "--platform",
        "win32",
        "--arch",
        "arm64",
        "--onnx-root",
        onnxRoot,
        "--helper",
        helper,
      ]);
      expect(mismatch.status).toBe(1);
      expect(mismatch.output).toContain("PE machine is x64, expected arm64");

      writeFileSync(helper, peFixture(0xaa64));
      const matching = runArchGuard([
        "--platform",
        "win32",
        "--arch",
        "arm64",
        "--onnx-root",
        onnxRoot,
        "--helper",
        helper,
      ]);
      expect(matching.status).toBe(0);
      expect(matching.output).toContain("jin-sandbox-helper.exe PE machine is arm64");
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
    // Spawns node subprocesses; under full-suite load 5s default timed out.
  }, 30_000);

  it("fails on a binding whose header arch contradicts its directory", () => {
    const dir = mkdtempSync(join(tmpdir(), "jin-arch-"));
    try {
      const onnxRoot = join(dir, "onnx");
      const bindingDir = join(onnxRoot, "napi-v6", "linux", "arm64");
      mkdirSync(bindingDir, { recursive: true });
      // x64 ELF (EM_X86_64=0x3e) sitting in the arm64 directory.
      writeFileSync(join(bindingDir, "onnxruntime_binding.node"), elfFixture(0x3e));
      const result = runArchGuard([
        "--platform",
        "linux",
        "--arch",
        "arm64",
        "--onnx-root",
        onnxRoot,
      ]);
      expect(result.status).toBe(1);
      expect(result.output).toContain("header arch is x64, expected arm64");
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
    // Spawns node subprocesses; under full-suite load 5s default timed out.
  }, 30_000);

  it("reports darwin/x64 as explicit degradation, failing only under --strict", () => {
    const dir = mkdtempSync(join(tmpdir(), "jin-arch-"));
    try {
      const relaxed = runArchGuard([
        "--platform",
        "darwin",
        "--arch",
        "x64",
        "--onnx-root",
        join(dir, "empty"),
      ]);
      expect(relaxed.status).toBe(0);
      expect(relaxed.output).toContain("DEGRADED darwin/x64");
      expect(relaxed.output).toContain("feature-hash");

      const strict = runArchGuard([
        "--platform",
        "darwin",
        "--arch",
        "x64",
        "--onnx-root",
        join(dir, "empty"),
        "--strict",
      ]);
      expect(strict.status).toBe(1);
      expect(strict.output).toContain("FAIL darwin/x64");

      // Any other missing binding is a hard failure even without --strict.
      const missing = runArchGuard([
        "--platform",
        "linux",
        "--arch",
        "x64",
        "--onnx-root",
        join(dir, "empty"),
      ]);
      expect(missing.status).toBe(1);
      expect(missing.output).toContain("FAIL linux/x64");
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
    // Spawns node subprocesses; under full-suite load 5s default timed out.
  }, 30_000);
});
