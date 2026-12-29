#!/usr/bin/env node
/**
 * Packaged-app screenshot smoke (Jin dogfooding).
 *
 * - `--preflight-only`: verifies the build artifacts a screenshot would
 *   need actually exist (dist/index.html, dist-electron/main.js +
 *   preload.cjs) and reports their sizes. Exit 0 when present.
 * - Full mode: launches the unpacked app (JIN_SMOKE_APP or argv[2], same
 *   convention as scripts/smoke-packaged.mjs) with JIN_SMOKE_TEST=1 and
 *   JIN_SCREENSHOT_PATH=<tmp>/jin-smoke.png. The main process
 *   (electron/main.ts, JIN_SMOKE_TEST branch) captures the window with
 *   webContents.capturePage() after the renderer loads and writes the PNG
 *   before quitting; a capture failure fails the smoke.
 *
 * Exit codes:
 *   exit 0 — PNG written and non-empty
 *   exit 2 — app reported JIN_SMOKE_OK but no PNG (capture hook missing in
 *            that build, e.g. an older packaged app)
 *   exit 1 — app failed to launch / smoke failed / preflight failed
 *
 * Usage:
 *   node scripts/smoke-screenshot.mjs --preflight-only
 *   node scripts/smoke-screenshot.mjs [path-to-unpacked-app]
 *   JIN_SMOKE_APP=/path/to/jin node scripts/smoke-screenshot.mjs
 */
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TIMEOUT_MS = 90_000;

function preflight() {
  const required = ["dist/index.html", "dist-electron/main.js", "dist-electron/preload.cjs"];
  let ok = true;
  for (const rel of required) {
    const path = join(repoRoot, rel);
    if (existsSync(path)) {
      console.log(`preflight ok: ${rel} (${statSync(path).size} bytes)`);
    } else {
      ok = false;
      console.error(`preflight FAIL: ${rel} missing — run pnpm build:app first`);
    }
  }
  return ok;
}

async function launchAndCheckScreenshot(appPath) {
  const dir = mkdtempSync(join(tmpdir(), "jin-screenshot-"));
  const pngPath = join(dir, "jin-smoke.png");
  try {
    const output = await new Promise((resolvePromise) => {
      const child = spawn(appPath, [], {
        env: { ...process.env, JIN_SMOKE_TEST: "1", JIN_SCREENSHOT_PATH: pngPath },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let buffer = "";
      const timer = setTimeout(() => child.kill("SIGKILL"), TIMEOUT_MS);
      child.stdout.on("data", (chunk) => (buffer += chunk));
      child.stderr.on("data", (chunk) => (buffer += chunk));
      child.on("error", (error) => {
        clearTimeout(timer);
        resolvePromise({ buffer: `${buffer}\nspawn error: ${error.message}` });
      });
      child.on("close", () => {
        clearTimeout(timer);
        resolvePromise({ buffer });
      });
    });

    if (existsSync(pngPath) && statSync(pngPath).size > 0) {
      console.log(`screenshot ok: ${pngPath} (${statSync(pngPath).size} bytes)`);
      return 0;
    }
    if (output.buffer.includes("JIN_SMOKE_OK")) {
      console.error(
        "app smoke passed but no screenshot was written: the main-process " +
          "capturePage hook for JIN_SCREENSHOT_PATH is not implemented yet " +
          "(see header of scripts/smoke-screenshot.mjs). Not counting this as a pass.",
      );
      return 2;
    }
    console.error(`app did not report JIN_SMOKE_OK; output tail:\n${output.buffer.slice(-2000)}`);
    return 1;
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

const args = process.argv.slice(2);
if (!preflight()) process.exit(1);
if (args.includes("--preflight-only")) process.exit(0);

const appPath = process.env.JIN_SMOKE_APP || args.find((a) => !a.startsWith("--"));
if (!appPath) {
  console.error(
    "no unpacked app given: pass a path or set JIN_SMOKE_APP (preflight passed; " +
      "use --preflight-only if that is all you wanted)",
  );
  process.exit(1);
}
if (!existsSync(appPath)) {
  console.error(`app path does not exist: ${appPath}`);
  process.exit(1);
}
process.exit(await launchAndCheckScreenshot(resolve(appPath)));
