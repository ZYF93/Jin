#!/usr/bin/env node
/**
 * Real-Electron frontend verification runner.
 *
 * Bundles scripts/verify-electron-entry.ts (which imports the actual
 * runFrontendVerify + hidden-BrowserWindow driver) with esbuild and
 * launches it in the repo's Electron binary — under `xvfb-run` when
 * there is no display (Linux CI / headless containers). This is the
 * mechanism that proves the Electron adapter actually runs: hidden
 * window, capturePage screenshots, DOM collector, auth injection, and
 * the nativeImage PNG decoder behind pixel baselines. Unit tests use a
 * fake driver and cannot prove any of that.
 *
 * Usage:
 *   node scripts/verify-electron.mjs [--preflight-only]
 *   node scripts/verify-electron.mjs --project <root> [--workspace <root>]
 *       [--artifact-dir <dir>] [--update-baselines] [--vision-stub]
 *       [--timeout-ms <ms>]
 *
 * No arguments = fixture mode (throwaway project, stub vision judge,
 * pixel baseline record + compare). Exit 0 only when the entry reports
 * JIN_VERIFY_ELECTRON_OK; a missing Electron/xvfb is a loud failure,
 * never a silent skip.
 */
import { spawn, spawnSync } from "node:child_process";
import { buildSync } from "esbuild";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TIMEOUT_MS = 180_000;
const require = createRequire(import.meta.url);

function electronBinary() {
  try {
    // The electron package's main export is the binary path in Node.
    const path = require("electron");
    if (typeof path === "string" && existsSync(path)) return path;
  } catch {
    // fall through to the conventional layout
  }
  const fallback = join(repoRoot, "node_modules", "electron", "dist", "electron");
  return existsSync(fallback) ? fallback : null;
}

function hasXvfb() {
  return (
    spawnSync("xvfb-run", ["--help"], { stdio: "ignore" }).status !== null &&
    spawnSync("which", ["xvfb-run"], { stdio: "ignore" }).status === 0
  );
}

function preflight() {
  const electron = electronBinary();
  // The JS API, not node_modules/.bin/esbuild: that shim is a shell
  // script with no extension and cannot spawn on Windows at all.
  const esbuild = join(repoRoot, "node_modules", "esbuild", "lib", "main.js");
  const needsXvfb = process.platform === "linux" && !process.env.DISPLAY;
  const checks = [
    ["electron binary", electron, electron !== null],
    ["esbuild", esbuild, existsSync(esbuild)],
    [
      "display",
      needsXvfb
        ? hasXvfb()
          ? "xvfb-run"
          : "none (no DISPLAY, no xvfb-run)"
        : process.env.DISPLAY || process.platform,
      !needsXvfb || hasXvfb(),
    ],
  ];
  let ok = true;
  for (const [name, detail, pass] of checks) {
    console.log(`preflight ${pass ? "ok" : "FAIL"}: ${name} = ${detail}`);
    if (!pass) ok = false;
  }
  return { ok, electron, needsXvfb };
}

async function main() {
  const args = process.argv.slice(2);
  const { ok, electron, needsXvfb } = preflight();
  if (!ok) {
    console.error(
      "verify-electron preflight failed: install dependencies (vp install) and, on headless Linux, xvfb (xvfb-run). Not counting this as a pass.",
    );
    return 1;
  }
  if (args.includes("--preflight-only")) return 0;

  const workDir = mkdtempSync(join(tmpdir(), "jin-verify-electron-bundle-"));
  const bundle = join(workDir, "verify-electron-entry.cjs");
  try {
    try {
      buildSync({
        entryPoints: [join(repoRoot, "scripts", "verify-electron-entry.ts")],
        bundle: true,
        platform: "node",
        format: "cjs",
        target: "node20",
        external: ["electron"],
        outfile: bundle,
        absWorkingDir: repoRoot,
      });
    } catch {
      console.error("esbuild bundling of verify-electron-entry failed");
      return 1;
    }

    const electronArgs = [
      ...(process.platform === "linux" ? ["--no-sandbox", "--disable-gpu"] : []),
      bundle,
      "--",
      ...args,
    ];
    const command = needsXvfb ? "xvfb-run" : electron;
    const commandArgs = needsXvfb ? ["-a", electron, ...electronArgs] : electronArgs;
    console.log(`[verify-electron] ${command} ${commandArgs.join(" ")}`);

    const result = await new Promise((resolvePromise) => {
      const child = spawn(command, commandArgs, {
        cwd: repoRoot,
        env: { ...process.env, ELECTRON_ENABLE_LOGGING: "1" },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let buffer = "";
      const timer = setTimeout(() => child.kill("SIGKILL"), TIMEOUT_MS);
      child.stdout.on("data", (chunk) => {
        buffer += chunk;
        process.stdout.write(chunk);
      });
      child.stderr.on("data", (chunk) => process.stderr.write(chunk));
      child.on("error", (error) => {
        clearTimeout(timer);
        resolvePromise({ code: 1, buffer, error: error.message });
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        resolvePromise({ code: code ?? 1, buffer });
      });
    });

    if (result.buffer.includes("JIN_VERIFY_ELECTRON_OK") && result.code === 0) {
      console.log("[verify-electron] PASS: real Electron frontend verification ran green");
      return 0;
    }
    console.error(
      `[verify-electron] FAIL (exit ${result.code})${result.error ? `: ${result.error}` : ""}`,
    );
    return 1;
  } finally {
    rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

process.exit(await main());
