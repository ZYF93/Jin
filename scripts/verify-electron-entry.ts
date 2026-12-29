/**
 * Real-Electron frontend verification entry (runs in the Electron main
 * process; launched by scripts/verify-electron.mjs).
 *
 * This is the piece unit tests cannot cover: the hidden BrowserWindow
 * driver (capturePage, DOM collector, console/network capture, auth
 * injection into the partition session), the Electron PNG decoder for
 * pixel baselines, and the full runFrontendVerify orchestration around
 * them. Two modes:
 *
 * - Fixture mode (default): builds a throwaway project whose startCommand
 *   serves a page that only renders "Authed" when the injected cookie
 *   arrives, then runs frontend verification twice — first recording
 *   pixel baselines, then comparing against them — with a stub vision
 *   judge that asserts it received a real PNG. Any failed check fails
 *   the run. The vision judge is a STUB: this proves image plumbing,
 *   not that a real model judges well.
 * - Project mode (--project <root> [--workspace <root>]): runs
 *   runFrontendVerify against a real project (its
 *   .jin/frontend-verify.json, build output in the workspace). Vision
 *   judging stays off unless --vision-stub is passed (a real model
 *   judge is wired by the app session, not this script);
 *   --update-baselines records pixel baselines instead of comparing.
 *
 * Output: one `JIN_VERIFY_ELECTRON_OK {json}` or
 * `JIN_VERIFY_ELECTRON_FAIL {json}` line; exit code mirrors it.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { app } from "electron";
import { runFrontendVerify } from "../electron/core/verify/frontend-verify";
import type { VisionJudge } from "../electron/core/verify/vision-judge";

interface Args {
  project?: string;
  workspace?: string;
  artifactDir?: string;
  updateBaselines: boolean;
  visionStub: boolean;
  timeoutMs?: number;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { updateBaselines: false, visionStub: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--project") args.project = argv[++i];
    else if (arg === "--workspace") args.workspace = argv[++i];
    else if (arg === "--artifact-dir") args.artifactDir = argv[++i];
    else if (arg === "--update-baselines") args.updateBaselines = true;
    else if (arg === "--vision-stub") args.visionStub = true;
    else if (arg === "--timeout-ms") args.timeoutMs = Number(argv[++i]);
  }
  return args;
}

const FIXTURE_SERVER = `
import { createServer } from "node:http";
createServer((req, res) => {
  const authed = (req.headers.cookie || "").includes("session=fixture");
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(\`<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Jin verify fixture</title>
<style>body{font-family:sans-serif;margin:16px}button{padding:10px 16px}</style></head>
<body><main><h1>Hello Jin dashboard</h1>
<p id="auth">\${authed ? "Authed" : "Anonymous"}</p>
<button id="btn" type="button">Increment</button>
<p id="count">Count 0</p></main>
<script>
let n = 0;
document.getElementById("btn").addEventListener("click", () => {
  n += 1;
  document.getElementById("count").textContent = "Count " + n;
});
</script></body></html>\`);
}).listen(Number(process.env.PORT), "127.0.0.1");
`;

function makeFixture(): { root: string; workspace: string; cleanup: () => void } {
  const base = mkdtempSync(join(tmpdir(), "jin-verify-electron-"));
  const root = join(base, "project");
  const workspace = join(base, "workspace");
  mkdirSync(join(root, ".jin"), { recursive: true });
  mkdirSync(workspace, { recursive: true });
  writeFileSync(join(workspace, "server.mjs"), FIXTURE_SERVER);
  writeFileSync(
    join(root, ".jin", "frontend-verify.json"),
    JSON.stringify(
      {
        version: 1,
        routes: ["/"],
        startCommand: "node server.mjs",
        auth: { mode: "cookie-env", envVar: "JIN_VERIFY_COOKIE" },
        pixelDiff: { mode: "warn", threshold: 0.01, baselineDir: "baselines" },
      },
      null,
      2,
    ),
  );
  return {
    root,
    workspace,
    cleanup: () => rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }),
  };
}

interface RunSummary {
  label: string;
  checks: Array<{ name: string; status: string; detail: string }>;
  failures: string[];
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2).filter((arg) => arg !== "--"));
  const fixture = args.project ? null : makeFixture();
  const projectRoot = resolve(args.project ?? fixture!.root);
  const workspaceRoot = resolve(args.workspace ?? fixture?.workspace ?? projectRoot);
  const artifactBase =
    args.artifactDir ?? mkdtempSync(join(tmpdir(), "jin-verify-electron-artifacts-"));
  const judged: Array<{ item: string; pngBytes: number }> = [];
  const visionJudge: VisionJudge = async (request) => {
    judged.push({ item: request.item.id, pngBytes: request.imagePng.length });
    if (request.imagePng.length < 1_000) {
      return {
        pass: false,
        issues: [
          {
            severity: "error",
            detail: `screenshot implausibly small (${request.imagePng.length} bytes)`,
          },
        ],
      };
    }
    if (!request.imageDataUrl.startsWith("data:image/png;base64,")) {
      return {
        pass: false,
        issues: [{ severity: "error", detail: "image was not a PNG data URL" }],
      };
    }
    return { pass: true, issues: [] };
  };
  const useVision = fixture !== null || args.visionStub;

  const runs: RunSummary[] = [];
  const runOnce = async (label: string, updateBaselines: boolean): Promise<RunSummary> => {
    const checks = await runFrontendVerify({
      projectRoot,
      workspaceRoot,
      changedPaths: ["src/App.tsx"],
      ...(fixture
        ? {
            browserAssertions: [
              {
                kind: "browser" as const,
                route: "/",
                steps: [
                  { action: "expect-text" as const, text: "Authed" },
                  { action: "click" as const, selector: "#btn" },
                  { action: "expect-text" as const, text: "Count 1" },
                ],
              },
            ],
          }
        : {}),
      artifactDir: join(artifactBase, label),
      env: { ...process.env, JIN_VERIFY_COOKIE: "session=fixture" },
      timeoutMs: args.timeoutMs,
      ...(useVision ? { visionJudge } : {}),
      pixelBaseline: { update: updateBaselines },
    });
    const failures = checks
      .filter((check) => check.status === "fail")
      .map((check) => `${check.name}: ${check.detail.split("\n")[0]}`);
    // A skip in fixture mode means the real driver did not run — that is
    // exactly what this script exists to prove, so it fails the run.
    if (fixture) {
      for (const check of checks.filter((c) => c.status === "skip")) {
        failures.push(
          `${check.name}: unexpected skip in fixture mode: ${check.detail.split("\n")[0]}`,
        );
      }
      const screenshots = checks
        .flatMap((check) => check.artifacts ?? [])
        .filter((artifact) => artifact.kind === "screenshot");
      if (screenshots.length < 2 || screenshots.some((a) => !existsSync(a.path))) {
        failures.push(`expected >=2 screenshot artifacts on disk, got ${screenshots.length}`);
      }
    }
    const summary = {
      label,
      checks: checks.map((check) => ({
        name: check.name,
        status: check.status,
        detail: check.detail.slice(0, 600),
      })),
      failures,
    };
    runs.push(summary);
    return summary;
  };

  try {
    if (fixture) {
      await runOnce("record-baselines", true);
      await runOnce("compare-baselines", false);
    } else {
      await runOnce(args.updateBaselines ? "record-baselines" : "verify", args.updateBaselines);
    }
  } finally {
    fixture?.cleanup();
  }

  const failures = runs.flatMap((run) => run.failures.map((f) => `[${run.label}] ${f}`));
  const payload = {
    mode: fixture ? "fixture" : "project",
    electron: process.versions.electron,
    artifactDir: artifactBase,
    visionJudged: judged,
    runs,
    failures,
  };
  if (failures.length > 0) {
    console.log(`JIN_VERIFY_ELECTRON_FAIL ${JSON.stringify(payload)}`);
    return 1;
  }
  console.log(`JIN_VERIFY_ELECTRON_OK ${JSON.stringify(payload)}`);
  return 0;
}

app.disableHardwareAcceleration();
// The hidden verification windows are the only windows in this process;
// the default window-all-closed quit would destroy a driver window
// mid-check when the previous run's window closes.
app.on("window-all-closed", () => {});
app.on("browser-window-created", (_event, window) => {
  window.on("closed", () => console.error("[verify-electron] window closed"));
  window.webContents.on("render-process-gone", (_e, details) =>
    console.error(`[verify-electron] renderer gone: ${JSON.stringify(details)}`),
  );
});
app
  .whenReady()
  .then(main)
  .then((code) => app.exit(code))
  .catch((error: unknown) => {
    console.log(
      `JIN_VERIFY_ELECTRON_FAIL ${JSON.stringify({
        failures: [error instanceof Error ? (error.stack ?? error.message) : String(error)],
      })}`,
    );
    app.exit(1);
  });
