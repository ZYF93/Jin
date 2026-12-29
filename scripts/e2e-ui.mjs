#!/usr/bin/env node
/**
 * D19: Jin's own UI E2E under xvfb + screenshot baseline.
 * Launches the built app (dist/ + dist-electron/, run `pnpm build:app`
 * first) in the repo Electron binary with JIN_SMOKE_TEST=1, which loads
 * the real renderer, asserts the preload bridge, and captures a PNG.
 * The capture is pixel-diffed against tests/e2e/baselines/<platform>/
 * welcome.png (pure-JS PNG decoder below; no native deps). The baseline
 * also ships as welcome.png.b64 text: snapshot pushes cannot carry the
 * binary PNG, so CI decodes the .b64 when the .png is absent.
 *
 *   node scripts/e2e-ui.mjs                 # compare (missing baseline = FAIL)
 *   node scripts/e2e-ui.mjs --update-baseline
 *   node scripts/e2e-ui.mjs --self-test     # PNG diff unit check, no Electron
 *   node scripts/e2e-ui.mjs --threshold 0.02  # allowed differing-pixel ratio (0 = exact)
 *
 * Baselines are per-platform: font rendering differs across OSes, so a
 * Linux baseline must never gate macOS/Windows. A missing xvfb/Electron
 * is a loud failure, never a silent skip.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync, inflateSync } from "node:zlib";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);

// --- minimal PNG codec (8-bit RGB/RGBA, no interlace — capturePage output) ---
function decodePng(buffer) {
  if (buffer.readUInt32BE(0) !== 0x89504e47) throw new Error("not a PNG");
  let offset = 8,
    width = 0,
    height = 0,
    colorType = 6,
    bitDepth = 8;
  const idat = [];
  while (offset < buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString("ascii", offset + 4, offset + 8);
    const data = buffer.subarray(offset + 8, offset + 8 + length);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      if (data[12] !== 0) throw new Error("interlaced PNG unsupported");
    }
    if (type === "IDAT") idat.push(data);
    offset += 12 + length;
  }
  if (bitDepth !== 8 || ![2, 6].includes(colorType))
    throw new Error(`unsupported PNG depth=${bitDepth} type=${colorType}`);
  const channels = colorType === 6 ? 4 : 3;
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const pixels = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const prev = y > 0 ? pixels.subarray((y - 1) * stride, y * stride) : null;
    const out = pixels.subarray(y * stride, (y + 1) * stride);
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? out[x - channels] : 0;
      const b = prev ? prev[x] : 0;
      const c = prev && x >= channels ? prev[x - channels] : 0;
      let value = row[x];
      if (filter === 1) value += a;
      else if (filter === 2) value += b;
      else if (filter === 3) value += (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c,
          pa = Math.abs(p - a),
          pb = Math.abs(p - b),
          pc = Math.abs(p - c);
        value += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      } else if (filter !== 0) throw new Error(`bad PNG filter ${filter}`);
      out[x] = value & 0xff;
    }
  }
  return { width, height, channels, pixels };
}
function encodePng({ width, height, channels, pixels }) {
  const crcTable = (encodePng.table ??= Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  }));
  const chunk = (type, data) => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, "ascii");
    data.copy(out, 8);
    let crc = 0xffffffff;
    for (const byte of out.subarray(4, 8 + data.length))
      crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8);
    out.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 8 + data.length);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = channels === 4 ? 6 : 2;
  const stride = width * channels;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++)
    pixels.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
/** Fraction of pixels differing by >16 in any channel. */
export function pngDiffRatio(a, b) {
  if (a.width !== b.width || a.height !== b.height) return 1;
  const total = a.width * a.height;
  let differing = 0;
  for (let i = 0; i < total; i++) {
    for (let ch = 0; ch < 3; ch++) {
      if (Math.abs(a.pixels[i * a.channels + ch] - b.pixels[i * b.channels + ch]) > 16) {
        differing++;
        break;
      }
    }
  }
  return differing / total;
}

if (process.argv.includes("--self-test")) {
  const base = { width: 4, height: 2, channels: 4, pixels: Buffer.alloc(32, 100) };
  const changed = { ...base, pixels: Buffer.from(base.pixels) };
  changed.pixels[0] = 255;
  const roundTrip = decodePng(encodePng(base));
  const ratio = pngDiffRatio(roundTrip, decodePng(encodePng(changed)));
  console.log(`png self-test: roundTrip=${roundTrip.width}x${roundTrip.height} diffRatio=${ratio}`);
  process.exit(ratio === 1 / 8 ? 0 : 1);
}

function electronBinary() {
  try {
    const p = require("electron");
    if (typeof p === "string" && existsSync(p)) return p;
  } catch {
    /* fall through */
  }
  const fallback = join(repoRoot, "node_modules/electron/dist/electron");
  return existsSync(fallback) ? fallback : null;
}
const args = process.argv.slice(2);
// M4: --threshold 0 means zero tolerance; the old `Number(...) || 0.01`
// silently relaxed it to 1%. An explicit value is validated, never
// defaulted away.
const thresholdFlag = args.indexOf("--threshold");
const threshold = thresholdFlag >= 0 ? Number(args[thresholdFlag + 1]) : 0.01;
if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1) {
  console.error(
    `e2e-ui FAIL: --threshold must be a number in [0, 1], got ${args[thresholdFlag + 1]}`,
  );
  process.exit(1);
}
const baselineDir = join(repoRoot, "tests/e2e/baselines", process.platform);
const baselinePath = join(baselineDir, "welcome.png");
const baselineB64Path = join(baselineDir, "welcome.png.b64");
function readBaseline() {
  if (existsSync(baselinePath)) return readFileSync(baselinePath);
  if (existsSync(baselineB64Path))
    return Buffer.from(readFileSync(baselineB64Path, "utf8").replace(/\s+/g, ""), "base64");
  return null;
}
for (const rel of ["dist/index.html", "dist-electron/main.js", "dist-electron/preload.cjs"]) {
  if (!existsSync(join(repoRoot, rel))) {
    console.error(`e2e-ui FAIL: ${rel} missing — run pnpm build:app first`);
    process.exit(1);
  }
}
const electron = electronBinary();
if (!electron) {
  console.error("e2e-ui FAIL: electron binary not found (vp install)");
  process.exit(1);
}
const needsXvfb = process.platform === "linux" && !process.env.DISPLAY;
if (needsXvfb && spawnSync("which", ["xvfb-run"]).status !== 0) {
  console.error("e2e-ui FAIL: no DISPLAY and no xvfb-run; not counting as a pass");
  process.exit(1);
}
const workDir = mkdtempSync(join(tmpdir(), "jin-e2e-ui-"));
const shotPath = join(workDir, "welcome.png");
try {
  const electronArgs = [
    ...(process.platform === "linux" ? ["--no-sandbox", "--disable-gpu"] : []),
    // Pin scale + text rasterization so HiDPI/fontconfig differences
    // between a dev box and CI do not move every glyph.
    "--force-device-scale-factor=1",
    "--disable-lcd-text",
    "--font-render-hinting=none",
    repoRoot,
  ];
  const command = needsXvfb ? "xvfb-run" : electron;
  const commandArgs = needsXvfb ? ["-a", electron, ...electronArgs] : electronArgs;
  const result = await new Promise((resolvePromise) => {
    const child = spawn(command, commandArgs, {
      cwd: repoRoot,
      env: {
        ...process.env,
        JIN_SMOKE_TEST: "1",
        JIN_SCREENSHOT_PATH: shotPath,
        XDG_CONFIG_HOME: join(workDir, "config"),
        LANG: "C.UTF-8",
        LC_ALL: "C.UTF-8",
        TZ: "UTC",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let buffer = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), 90_000);
    child.stdout.on("data", (d) => {
      buffer += d;
      process.stdout.write(d);
    });
    child.stderr.on("data", (d) => process.stderr.write(d));
    child.on("close", (code) => {
      clearTimeout(timer);
      resolvePromise({ code: code ?? 1, buffer });
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      resolvePromise({ code: 1, buffer: error.message });
    });
  });
  if (result.code !== 0 || !result.buffer.includes("JIN_SMOKE_OK")) {
    console.error("e2e-ui FAIL: app smoke did not pass");
    process.exit(1);
  }
  if (!existsSync(shotPath)) {
    console.error("e2e-ui FAIL: no screenshot captured");
    process.exit(1);
  }
  const shot = readFileSync(shotPath);
  if (args.includes("--update-baseline")) {
    mkdirSync(baselineDir, { recursive: true });
    writeFileSync(baselinePath, shot);
    writeFileSync(baselineB64Path, `${shot.toString("base64").replace(/(.{76})/g, "$1\n")}\n`);
    console.log(`e2e-ui baseline updated: ${baselinePath} + .b64 (${shot.length} bytes)`);
    process.exit(0);
  }
  const baseline = readBaseline();
  if (!baseline) {
    console.error(
      `e2e-ui FAIL: baseline missing at ${baselinePath} (+.b64); record it with --update-baseline after eyeballing the UI`,
    );
    process.exit(1);
  }
  const baselineImg = decodePng(baseline);
  const shotImg = decodePng(shot);
  if (baselineImg.width !== shotImg.width || baselineImg.height !== shotImg.height) {
    console.error(
      `e2e-ui FAIL: screenshot size ${shotImg.width}x${shotImg.height} != baseline ` +
        `${baselineImg.width}x${baselineImg.height} (display/window size drift, not a UI diff); ` +
        `re-record with --update-baseline only after eyeballing the UI`,
    );
    process.exit(1);
  }
  const ratio = pngDiffRatio(baselineImg, shotImg);
  console.log(
    `e2e-ui screenshot ${shotImg.width}x${shotImg.height} diff ratio=${ratio.toFixed(4)} threshold=${threshold}`,
  );
  if (ratio > threshold) {
    console.error("e2e-ui FAIL: UI diverged from baseline");
    process.exit(1);
  }
  console.log("e2e-ui PASS");
} finally {
  rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
