#!/usr/bin/env node
/**
 * Per-arch native binary guard (audit M25).
 *
 * electron-builder is configured for x64 + arm64 on all three platforms,
 * but nothing verified that the native binaries inside each artifact
 * match the target arch:
 *
 * - onnxruntime-node 1.30 ships no darwin/x64 prebuild (upstream dropped
 *   Intel Macs), so the mac x64 artifact packaged fine and silently
 *   degraded RAG to feature-hash at runtime;
 * - the Windows sandbox helper is a single .exe — an x64 helper inside
 *   the win arm64 artifact would never run, and the old guard only
 *   checked existence, never the PE machine type.
 *
 * This guard parses the actual binary headers (ELF e_machine, Mach-O
 * cputype, PE COFF machine) instead of trusting directory names.
 *
 *   node scripts/check-native-arch.mjs                 # all 6 targets
 *   node scripts/check-native-arch.mjs --platform win32 --arch arm64
 *   node scripts/check-native-arch.mjs --strict        # mac-x64 gap fails too
 *   node scripts/check-native-arch.mjs --require-helper
 *
 * Exit codes: 0 = every checked target has arch-matching natives
 * (the known darwin/x64 onnx gap is a loud DEGRADED warning, not a
 * failure, unless --strict); 1 = missing/mismatched native binary.
 *
 * Options for tests/fixtures: --onnx-root <dir> (dir containing
 * napi-v6/<platform>/<arch>/), --helper <path to jin-sandbox-helper.exe>.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const TARGETS = [
  { platform: "darwin", arch: "arm64" },
  { platform: "darwin", arch: "x64" },
  { platform: "win32", arch: "x64" },
  { platform: "win32", arch: "arm64" },
  { platform: "linux", arch: "x64" },
  { platform: "linux", arch: "arm64" },
];

/** Known upstream gap: onnxruntime-node >= 1.30 has no darwin/x64 build. */
export const KNOWN_DEGRADED = new Set(["darwin/x64"]);

/**
 * Arch of a native binary from its header, or null when unrecognized.
 * Handles ELF (linux .so/.node), Mach-O thin + fat (darwin .dylib/.node;
 * fat returns the first slice arch list joined with "+"), and PE (win
 * .dll/.exe/.node).
 */
export function binaryArch(buffer) {
  if (buffer.length < 20) return null;
  // ELF: 0x7f 'E' 'L' 'F', e_machine is u16 at 18 (endianness at byte 5).
  if (buffer[0] === 0x7f && buffer[1] === 0x45 && buffer[2] === 0x4c && buffer[3] === 0x46) {
    const machine = buffer[5] === 2 ? buffer.readUInt16BE(18) : buffer.readUInt16LE(18);
    if (machine === 0x3e) return "x64"; // EM_X86_64
    if (machine === 0xb7) return "arm64"; // EM_AARCH64
    if (machine === 0x03) return "ia32"; // EM_386
    if (machine === 0x28) return "arm"; // EM_ARM
    return `elf-machine-0x${machine.toString(16)}`;
  }
  // Mach-O fat: 0xcafebabe (BE) / 0xbebafeca (LE); slices follow.
  const magicBE = buffer.readUInt32BE(0);
  if (magicBE === 0xcafebabe || magicBE === 0xcafebabf) {
    const count = buffer.readUInt32BE(4);
    const archs = [];
    const entrySize = magicBE === 0xcafebabf ? 32 : 20;
    for (let i = 0; i < count; i += 1) {
      const offset = 8 + i * entrySize;
      if (offset + 4 > buffer.length) break;
      archs.push(machCpuArch(buffer.readUInt32BE(offset)));
    }
    return archs.filter(Boolean).join("+") || null;
  }
  // Mach-O thin 64: 0xfeedfacf (LE file starts cf fa ed fe).
  if (magicBE === 0xcffaedfe || magicBE === 0xfeedfacf) {
    const cpu = magicBE === 0xcffaedfe ? buffer.readUInt32LE(4) : buffer.readUInt32BE(4);
    return machCpuArch(cpu);
  }
  // PE: 'MZ', e_lfanew u32 at 0x3c, 'PE\0\0' then COFF machine u16.
  if (buffer[0] === 0x4d && buffer[1] === 0x5a && buffer.length > 0x40) {
    const peOffset = buffer.readUInt32LE(0x3c);
    if (
      peOffset + 6 <= buffer.length &&
      buffer[peOffset] === 0x50 &&
      buffer[peOffset + 1] === 0x45 &&
      buffer[peOffset + 2] === 0 &&
      buffer[peOffset + 3] === 0
    ) {
      const machine = buffer.readUInt16LE(peOffset + 4);
      if (machine === 0x8664) return "x64"; // IMAGE_FILE_MACHINE_AMD64
      if (machine === 0xaa64) return "arm64"; // IMAGE_FILE_MACHINE_ARM64
      if (machine === 0x14c) return "ia32";
      return `pe-machine-0x${machine.toString(16)}`;
    }
  }
  return null;
}

function machCpuArch(cpu) {
  if (cpu === 0x01000007) return "x64"; // CPU_TYPE_X86_64
  if (cpu === 0x0100000c) return "arm64"; // CPU_TYPE_ARM64
  if (cpu === 0x00000007) return "ia32";
  if (cpu === 0x0000000c) return "arm";
  return `mach-cpu-0x${cpu.toString(16)}`;
}

function archMatches(actual, expected) {
  return actual !== null && actual.split("+").includes(expected);
}

function parseArgs(argv) {
  const options = { strict: false, requireHelper: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--strict") options.strict = true;
    else if (arg === "--require-helper") options.requireHelper = true;
    else if (arg === "--platform") options.platform = argv[++i];
    else if (arg === "--arch") options.arch = argv[++i];
    else if (arg === "--onnx-root") options.onnxRoot = argv[++i];
    else if (arg === "--helper") options.helper = argv[++i];
    else {
      console.error(`unknown argument: ${arg}`);
      process.exit(2);
    }
  }
  return options;
}

export function checkNativeArch(options = {}) {
  const onnxRoot = options.onnxRoot ?? join(repoRoot, "node_modules/onnxruntime-node/bin");
  const helperPath =
    options.helper ??
    join(repoRoot, "native/windows-sandbox-helper/build/Release/jin-sandbox-helper.exe");
  const targets = TARGETS.filter(
    (target) =>
      (!options.platform || target.platform === options.platform) &&
      (!options.arch || target.arch === options.arch),
  );
  const lines = [];
  let failures = 0;
  let warnings = 0;

  for (const { platform, arch } of targets) {
    const key = `${platform}/${arch}`;
    const dir = join(onnxRoot, "napi-v6", platform, arch);
    const binding = join(dir, "onnxruntime_binding.node");
    if (!existsSync(binding)) {
      if (KNOWN_DEGRADED.has(key) && !options.strict) {
        warnings += 1;
        lines.push(
          `DEGRADED ${key}: onnxruntime-node ships no ${key} prebuild (upstream dropped it); ` +
            `this artifact will run RAG on feature-hash vectors. Settings shows the degradation; ` +
            `pass --strict to fail the build instead.`,
        );
      } else {
        failures += 1;
        lines.push(`FAIL ${key}: missing onnxruntime binding at ${binding}`);
      }
    } else {
      const actual = binaryArch(readFileSync(binding));
      if (archMatches(actual, arch)) {
        lines.push(`ok   ${key}: onnxruntime_binding.node is ${actual}`);
      } else {
        failures += 1;
        lines.push(
          `FAIL ${key}: onnxruntime_binding.node header arch is ${actual ?? "unrecognized"}, expected ${arch}`,
        );
      }
      // The shared library next to the binding must match too.
      for (const name of readdirSync(dir)) {
        if (
          !/\.(dll|dylib|so)(\.\d+)*$/.test(name) ||
          name.startsWith("libonnxruntime_providers")
        ) {
          continue;
        }
        if (!name.includes("onnxruntime")) continue;
        const libArch = binaryArch(readFileSync(join(dir, name)));
        if (!archMatches(libArch, arch)) {
          failures += 1;
          lines.push(
            `FAIL ${key}: ${name} header arch is ${libArch ?? "unrecognized"}, expected ${arch}`,
          );
        }
      }
    }

    if (platform === "win32") {
      if (!existsSync(helperPath)) {
        if (options.requireHelper) {
          failures += 1;
          lines.push(`FAIL ${key}: jin-sandbox-helper.exe missing at ${helperPath}`);
        } else {
          warnings += 1;
          lines.push(
            `warn ${key}: jin-sandbox-helper.exe not built (${helperPath}); ` +
              `scripts/check-windows-helper.mjs guards dist:win, --require-helper guards here.`,
          );
        }
      } else {
        const helperArch = binaryArch(readFileSync(helperPath));
        if (archMatches(helperArch, arch)) {
          lines.push(`ok   ${key}: jin-sandbox-helper.exe PE machine is ${helperArch}`);
        } else {
          failures += 1;
          lines.push(
            `FAIL ${key}: jin-sandbox-helper.exe PE machine is ${helperArch ?? "unrecognized"}, ` +
              `expected ${arch} — an ${helperArch} helper inside the ${arch} artifact cannot run. ` +
              `Build the helper per-arch and package the matching one.`,
          );
        }
      }
    }
  }
  return { lines, failures, warnings, targets: targets.length };
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const result = checkNativeArch(options);
  for (const line of result.lines) console.log(line);
  if (result.targets === 0) {
    console.error("no targets matched --platform/--arch");
    process.exit(2);
  }
  if (result.failures > 0) {
    console.error(
      `check-native-arch: ${result.failures} failure(s), ${result.warnings} warning(s)`,
    );
    process.exit(1);
  }
  console.log(
    `check-native-arch: all ${result.targets} target(s) arch-verified` +
      (result.warnings ? ` with ${result.warnings} explicit degradation warning(s) above` : ""),
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
