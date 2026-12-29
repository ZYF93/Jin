import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import type { BrowserAssertion, ImplementationCheck } from "../../../shared/ledger/types";
import { validateShellCommand } from "../agent/shell";
import { buildSandboxEnv, wrapSandboxedCommand } from "../agent/sandbox";
import {
  runBrowserVerify,
  serveStaticDirectory,
  type BrowserAuthInjection,
  type BrowserDriverFactory,
  type StaticServer,
} from "./browser-verify";
import { bundleResultToCheck, evaluateBundleBudget, scanBuildOutput } from "./bundle-budget";
import {
  loadFrontendVerifyConfig,
  resolveAuthMaterial,
  resolveEnvProfile,
  type FrontendVerifyConfig,
} from "./frontend-config";
import {
  comparePixelBaseline,
  createElectronPngDecoder,
  DEFAULT_PIXEL_BASELINE_DIR,
  updatePixelBaseline,
  type PngDecoder,
} from "./pixel-baseline";
import { judgeScreenshot, type VisionJudge } from "./vision-judge";
import {
  buildVisionVerifyInput,
  DEFAULT_VIEWPORTS,
  planScreenshots,
  type ScreenshotPlanItem,
} from "./visual-verify";

/**
 * Frontend verification orchestration: the deterministic stage's browser
 * layer, wired into the session pipeline next to project checks, plan
 * assertions, standing constraints, and the startup smoke check.
 *
 * What runs, in order:
 * 1. `.jin/frontend-verify.json` is loaded from the REAL project root (the
 *    isolated workspace deliberately has no `.jin/`). A config that exists
 *    but is invalid is a hard failure — silently ignoring it would verify
 *    against the wrong routes/env and call it a pass.
 * 2. Env profile + auth material are resolved from the process environment
 *    (`${ENV:NAME}` references / `auth.envVar`). Values transit memory
 *    only: they are scrubbed from every check detail and never written to
 *    an artifact or the config file.
 * 3. `mockSeedCommand`, when configured, runs once in the workspace under
 *    the shell guard (single line, project-relative, no destructive
 *    patterns), with a timeout and process-group cleanup; under sandbox
 *    mode it gets the full sandbox wrap.
 * 4. A server for the NEW code: `startCommand` (spawned in the workspace,
 *    polled until it answers HTTP, killed afterwards), else the config
 *    `baseUrl` (an already-running loopback server), else the build output
 *    (`bundleDir`, or `dist`/`build`/`out` at the workspace root or next
 *    to a changed frontend file — monorepo packages) served statically.
 *    Build output is only ever read from the workspace: serving the real
 *    project's stale `dist/` would verify yesterday's code.
 * 5. Browser checks at desktop + mobile viewports: plan `browserAssertions`
 *    (each at both viewports unless it pins one), plus config routes not
 *    already covered by an assertion, plus a default `/` runtime check
 *    when neither exists. Console/page/network errors, blank DOM, step
 *    failures, and responsive/a11y subset errors are hard failures;
 *    screenshots/console/DOM artifacts land in `artifactDir`.
 * 6. Bundle budgets, when configured, over the same build output.
 *
 * Honest limits, stated in the check details themselves:
 * - No build output and no server: an explicit `skip` (runtime-only) or
 *   `fail` (plan browser assertions were approved but cannot run) — never
 *   a pass. The frontend-evidence gate still applies on top.
 * - Screenshots are evidence artifacts. When the caller wires a
 *   `visionJudge` (vision-judge.ts), each screenshot is attached to that
 *   judge and its verdict becomes a `visual:<item>` check; without one
 *   the vision input is assembled and named in the detail, but no model
 *   judges the image and the detail says so. Pixel diff runs when the
 *   config declares `pixelDiff` (or the caller passes `pixelBaseline`):
 *   captures are compared with committed baselines under the project
 *   (default `.jin/frontend-verify-baselines`), and baselines are only
 *   (re)written on explicit update (`pixelBaseline.update` or
 *   `JIN_UPDATE_PIXEL_BASELINES=1`), never auto-created by a verify run.
 * - `startCommand` under sandbox mode drops network/filesystem isolation
 *   (the browser sits outside the sandbox, so an isolated server's
 *   loopback is unreachable — see frontend-config `assessLoopbackAccess`);
 *   the env whitelist/redirect stays, and the detail says so.
 */

export interface FrontendVerifyOptions {
  /** Real project root: `.jin/frontend-verify.json` is read from here. */
  projectRoot: string;
  /** Isolated workspace with the staged edits materialized. */
  workspaceRoot: string;
  changedPaths: readonly string[];
  browserAssertions?: readonly BrowserAssertion[];
  /**
   * Evidence directory. The session passes `<root>/.jin/cache/frontend-verify/…`
   * so artifacts survive workspace disposal; default is a temp directory
   * outside the workspace.
   */
  artifactDir?: string;
  signal?: AbortSignal;
  sandbox?: boolean;
  /** Environment source for `${ENV:…}`/auth resolution; default process.env. */
  env?: Record<string, string | undefined>;
  /** Injectable for tests; defaults to the Electron driver. */
  driverFactory?: BrowserDriverFactory;
  /** Per-navigation/step browser timeout. */
  timeoutMs?: number;
  /** mockSeedCommand timeout. Default 60s. */
  commandTimeoutMs?: number;
  /** startCommand readiness timeout. Default 30s. */
  startTimeoutMs?: number;
  /**
   * Vision judge for screenshots (see vision-judge.ts). Only wire one
   * when the acceptance model is vision-capable; absent = screenshots
   * stay evidence-only and the detail says no model judged them.
   */
  visionJudge?: VisionJudge;
  /** Extra acceptance criteria handed to the vision judge per screenshot. */
  visionCriteria?: readonly string[];
  /**
   * Pixel-baseline overrides. Mode/threshold/baselineDir normally come
   * from `.jin/frontend-verify.json` `pixelDiff`; passing this object
   * enables the layer even without config (mode defaults to "warn").
   * `update` records fresh baselines instead of comparing (also via
   * env `JIN_UPDATE_PIXEL_BASELINES=1`).
   */
  pixelBaseline?: {
    /** Absolute baseline dir; default: config baselineDir under projectRoot. */
    dir?: string;
    update?: boolean;
    /** PNG decoder; default Electron nativeImage (see pixel-baseline.ts). */
    decodePng?: PngDecoder;
    environment?: string;
  };
}

const BUILD_OUTPUT_DIRS = ["dist", "build", "out"] as const;
const MAX_OUTPUT_BYTES = 32 * 1024;

function abortError(): Error {
  const error = new Error("Frontend verification cancelled");
  error.name = "AbortError";
  return error;
}

function killTree(child: ChildProcess): void {
  try {
    if (process.platform === "win32") {
      if (child.pid) {
        spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], {
          stdio: "ignore",
          windowsHide: true,
        });
      }
    } else if (child.pid) {
      process.kill(-child.pid, "SIGKILL");
    }
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {
      // already gone
    }
  }
}

function shellInvocation(command: string): { executable: string; args: string[] } {
  return process.platform === "win32"
    ? { executable: "cmd.exe", args: ["/d", "/s", "/c", command] }
    : { executable: "/bin/sh", args: ["-c", command] };
}

function freePort(): Promise<number> {
  return new Promise((resolvePort) => {
    const server = createServer();
    server.once("error", () => resolvePort(20_000 + Math.floor(Math.random() * 20_000)));
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port =
        address && typeof address === "object"
          ? address.port
          : 20_000 + Math.floor(Math.random() * 20_000);
      server.close(() => resolvePort(port));
    });
  });
}

function probeHttp(url: string): Promise<number | null> {
  return new Promise((resolveStatus) => {
    const req = httpRequest(url, { method: "GET", timeout: 800 }, (res) => {
      res.resume();
      res.on("end", () => resolveStatus(res.statusCode ?? null));
      res.on("error", () => resolveStatus(res.statusCode ?? null));
    });
    req.on("timeout", () => {
      req.destroy();
      resolveStatus(null);
    });
    req.on("error", () => resolveStatus(null));
    req.end();
  });
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolveSleep, rejectSleep) => {
    if (signal?.aborted) {
      rejectSleep(abortError());
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolveSleep();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      rejectSleep(abortError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Resolve `candidate` inside `root`; null when it escapes. */
function insideRoot(root: string, candidate: string): string | null {
  const absolute = resolve(root, candidate);
  const rel = relative(resolve(root), absolute);
  if (rel.startsWith("..") || rel.split(sep).includes("..")) return null;
  return absolute;
}

function hasIndexHtml(dir: string): boolean {
  try {
    return statSync(join(dir, "index.html")).isFile();
  } catch {
    return false;
  }
}

/**
 * Find servable build output in the workspace: explicit `bundleDir` first
 * (an explicit dir that is missing or has no index.html is an error, not a
 * silent fallback), then root `dist`/`build`/`out`, then the same next to
 * each changed frontend file's ancestors (monorepo package output).
 */
export function findBuildOutput(input: {
  workspaceRoot: string;
  changedPaths: readonly string[];
  bundleDir?: string;
}): { dir: string | null; error?: string; searched: string[] } {
  const searched: string[] = [];
  if (input.bundleDir) {
    const absolute = insideRoot(input.workspaceRoot, input.bundleDir);
    if (!absolute) {
      return {
        dir: null,
        error: `bundleDir "${input.bundleDir}" escapes the workspace; it must be project-relative`,
        searched,
      };
    }
    searched.push(input.bundleDir);
    if (!existsSync(absolute)) {
      return {
        dir: null,
        error: `bundleDir "${input.bundleDir}" does not exist in the workspace (did the build run?)`,
        searched,
      };
    }
    if (!hasIndexHtml(absolute)) {
      return {
        dir: null,
        error: `bundleDir "${input.bundleDir}" has no index.html to serve`,
        searched,
      };
    }
    return { dir: absolute, searched };
  }
  const bases: string[] = [""];
  for (const changed of input.changedPaths) {
    let dir = dirname(changed.replace(/\\/g, "/"));
    while (dir && dir !== ".") {
      if (!bases.includes(dir)) bases.push(dir);
      dir = dirname(dir);
    }
  }
  for (const base of bases) {
    for (const name of BUILD_OUTPUT_DIRS) {
      const relativeDir = base ? `${base}/${name}` : name;
      searched.push(relativeDir);
      const absolute = join(input.workspaceRoot, relativeDir);
      if (hasIndexHtml(absolute)) return { dir: absolute, searched };
    }
  }
  return { dir: null, searched };
}

interface CommandRunResult {
  ok: boolean;
  detail: string;
}

/** Run one configured command to completion (mock seed), bounded + cleaned up. */
async function runConfiguredCommand(input: {
  command: string;
  workspaceRoot: string;
  env: NodeJS.ProcessEnv;
  sandbox: boolean;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<CommandRunResult> {
  validateShellCommand(input.command, input.workspaceRoot);
  const invocation = shellInvocation(input.command);
  let executable = invocation.executable;
  let args = invocation.args;
  let sandboxNote = "";
  if (input.sandbox) {
    const wrapped = wrapSandboxedCommand(executable, args, input.workspaceRoot);
    executable = wrapped.executable;
    args = wrapped.args;
    sandboxNote = ` Sandbox: network=${wrapped.networkIsolation}, filesystem=${wrapped.filesystemIsolation}.`;
  }
  const started = Date.now();
  return new Promise<CommandRunResult>((resolveRun, rejectRun) => {
    let output = "";
    let settled = false;
    const child = spawn(executable, args, {
      cwd: input.workspaceRoot,
      env: input.env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      detached: process.platform !== "win32",
    });
    const tail = (): string => output.trim().slice(-2_000);
    const cleanup = (): void => {
      clearTimeout(timer);
      input.signal?.removeEventListener("abort", onAbort);
    };
    const finish = (result: CommandRunResult): void => {
      if (settled) return;
      settled = true;
      cleanup();
      killTree(child);
      resolveRun(result);
    };
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      killTree(child);
      rejectRun(abortError());
    };
    const timer = setTimeout(() => {
      finish({
        ok: false,
        detail:
          `\`${input.command}\` timed out after ${input.timeoutMs}ms and was killed.${sandboxNote}` +
          (tail() ? `\n${tail()}` : ""),
      });
    }, input.timeoutMs);
    timer.unref?.();
    input.signal?.addEventListener("abort", onAbort, { once: true });
    const onData = (chunk: Buffer): void => {
      output = (output + chunk.toString("utf8")).slice(-MAX_OUTPUT_BYTES);
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.on("error", (error) => {
      finish({ ok: false, detail: `Could not launch \`${input.command}\`: ${error.message}` });
    });
    child.on("close", (code) => {
      const seconds = Math.round((Date.now() - started) / 100) / 10;
      if (code === 0) {
        finish({
          ok: true,
          detail: `\`${input.command}\` completed in ${seconds}s.${sandboxNote}${tail() ? `\n${tail()}` : ""}`,
        });
      } else {
        finish({
          ok: false,
          detail:
            `\`${input.command}\` exited with code ${code ?? "killed"} after ${seconds}s.${sandboxNote}` +
            (tail() ? `\n${tail()}` : ""),
        });
      }
    });
  });
}

interface StartedServer {
  baseUrl: string;
  detail: string;
  stop: () => void;
}

/** Spawn startCommand and poll until it answers HTTP (or exits / times out). */
async function startConfiguredServer(input: {
  command: string;
  workspaceRoot: string;
  env: NodeJS.ProcessEnv;
  sandbox: boolean;
  configuredBaseUrl?: string;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<StartedServer> {
  validateShellCommand(input.command, input.workspaceRoot);
  let baseUrl = input.configuredBaseUrl?.replace(/\/+$/, "");
  let port: number;
  if (baseUrl) {
    try {
      port = Number(new URL(baseUrl).port) || 80;
    } catch {
      throw new Error(`baseUrl is not a valid URL: ${baseUrl}`);
    }
  } else {
    port = await freePort();
    baseUrl = `http://127.0.0.1:${port}`;
  }
  const invocation = shellInvocation(input.command);
  const env: NodeJS.ProcessEnv = {
    ...input.env,
    HOST: "127.0.0.1",
    PORT: String(port),
    JIN_VERIFY_PORT: String(port),
    BROWSER: "none",
  };
  const child = spawn(invocation.executable, invocation.args, {
    cwd: input.workspaceRoot,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    detached: process.platform !== "win32",
  });
  let output = "";
  let exitCode: number | null | undefined;
  child.stdout?.on("data", (chunk: Buffer) => {
    output = (output + chunk.toString("utf8")).slice(-MAX_OUTPUT_BYTES);
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    output = (output + chunk.toString("utf8")).slice(-MAX_OUTPUT_BYTES);
  });
  child.on("close", (code) => {
    exitCode = code;
  });
  child.on("error", () => {
    exitCode = exitCode ?? -1;
  });
  const stop = (): void => killTree(child);
  const sandboxNote = input.sandbox
    ? " Sandbox env whitelist kept, but network/filesystem isolation dropped for this server " +
      "process so the browser (outside the sandbox) can reach its loopback."
    : "";
  const deadline = Date.now() + input.timeoutMs;
  try {
    for (;;) {
      if (input.signal?.aborted) throw abortError();
      const status = await probeHttp(`${baseUrl}/`);
      if (status !== null) {
        return {
          baseUrl,
          detail:
            `\`${input.command}\` serving at ${baseUrl} (HTTP ${status} on /). ` +
            `PORT=${port} was injected best-effort.${sandboxNote}` +
            (output.trim() ? `\n${output.trim().slice(-1_000)}` : ""),
          stop,
        };
      }
      // A dev server that ignores PORT prints its real address; adopt a
      // printed loopback port that answers (only when baseUrl was not
      // configured — a configured baseUrl is the contract).
      if (!input.configuredBaseUrl) {
        for (const match of output.matchAll(/(?:localhost|127\.0\.0\.1):(\d{2,5})\b/g)) {
          const discovered = Number(match[1]);
          if (!discovered || discovered === port || discovered > 65_535) continue;
          const candidate = `http://127.0.0.1:${discovered}`;
          if ((await probeHttp(`${candidate}/`)) !== null) {
            return {
              baseUrl: candidate,
              detail:
                `\`${input.command}\` ignored injected PORT=${port} and printed ${candidate}, ` +
                `which answers HTTP; verifying against it.${sandboxNote}`,
              stop,
            };
          }
        }
      }
      if (exitCode !== undefined) {
        throw new Error(
          `\`${input.command}\` exited (code ${exitCode ?? "killed"}) before answering HTTP at ${baseUrl}.` +
            (output.trim() ? `\n${output.trim().slice(-2_000)}` : ""),
        );
      }
      if (Date.now() >= deadline) {
        throw new Error(
          `\`${input.command}\` did not answer HTTP at ${baseUrl} within ${input.timeoutMs}ms.` +
            (output.trim() ? `\n${output.trim().slice(-2_000)}` : ""),
        );
      }
      await sleep(250, input.signal);
    }
  } catch (error) {
    stop();
    throw error;
  }
}

interface BrowserRun {
  assertion: BrowserAssertion;
  visionItem: ScreenshotPlanItem;
}

function visionItemFor(assertion: BrowserAssertion, viewportName: string): ScreenshotPlanItem {
  const plan = planScreenshots({
    routes: [{ path: assertion.route }],
    viewports: DEFAULT_VIEWPORTS.filter((preset) => preset.name === viewportName),
  });
  const item = plan.items[0];
  if (item) return item;
  const viewport = assertion.viewport ?? { width: 1280, height: 800 };
  return {
    id: `${assertion.route}@${viewportName}`,
    routePath: assertion.route,
    routeName: assertion.name ?? assertion.route,
    viewport: {
      name: viewportName,
      width: viewport.width,
      height: viewport.height,
      deviceScaleFactor: 1,
      isMobile: viewportName === "mobile",
      hasTouch: viewportName === "mobile",
    },
    url: assertion.route,
    fileName: "screenshot.png",
    expectText: [],
    settle: { waitForNetworkIdle: true, delayMs: 300, freezeAnimations: true },
  };
}

/**
 * Run the frontend verification stage. Returns checks for the deterministic
 * stage; cancellation throws AbortError like the other project checks.
 */
export async function runFrontendVerify(
  options: FrontendVerifyOptions,
): Promise<ImplementationCheck[]> {
  if (options.signal?.aborted) throw abortError();
  const checks: ImplementationCheck[] = [];
  const browserAssertions = options.browserAssertions ?? [];
  const envSource = options.env ?? process.env;

  const loaded = loadFrontendVerifyConfig(options.projectRoot);
  if (loaded.status === "invalid") {
    return [
      {
        name: "frontend verify config",
        status: "fail",
        detail:
          `${loaded.path} is invalid; frontend verification refused to guess:\n` +
          loaded.errors.map((error) => `  - ${error}`).join("\n"),
      },
    ];
  }
  const config: FrontendVerifyConfig | null = loaded.status === "ok" ? loaded.config : null;
  if (loaded.status === "ok" && loaded.warnings.length > 0) {
    checks.push({
      name: "frontend verify config",
      status: "pass",
      detail: `Loaded ${loaded.path} with warnings:\n${loaded.warnings.map((w) => `  - ${w}`).join("\n")}`,
    });
  }

  // Resolve env profile + auth material. Secret values are collected for
  // scrubbing; missing references fail by NAME only.
  const secrets: string[] = [];
  let profileEnv: Record<string, string> = {};
  if (config?.defaultEnvProfile) {
    const profile = config.envProfiles[config.defaultEnvProfile];
    if (profile) {
      const resolved = resolveEnvProfile(profile, envSource);
      if (resolved.missing.length > 0) {
        return [
          ...checks,
          {
            name: "frontend verify env",
            status: "fail",
            detail:
              `Env profile "${config.defaultEnvProfile}" references unset environment ` +
              `variable(s): ${resolved.missing.join(", ")}. Set them in the environment; ` +
              "secret values must never be written to .jin/frontend-verify.json.",
          },
        ];
      }
      profileEnv = resolved.env;
      for (const [key, value] of Object.entries(profileEnv)) {
        if (value.length >= 4 && /(KEY|TOKEN|SECRET|PASSWORD|AUTH|COOKIE|SESSION)/i.test(key)) {
          secrets.push(value);
        }
      }
    }
  }
  let auth: BrowserAuthInjection | undefined;
  if (config && config.auth.mode !== "none") {
    const resolved = resolveAuthMaterial(config.auth, envSource);
    if (!resolved.ok || resolved.material === null) {
      return [
        ...checks,
        {
          name: "frontend verify auth",
          status: "fail",
          detail: resolved.ok ? "Auth material resolved empty." : resolved.error,
        },
      ];
    }
    auth = { mode: config.auth.mode, material: resolved.material };
    if (resolved.material.length >= 4) secrets.push(resolved.material);
  }
  const scrub = (text: string): string => {
    let out = text;
    for (const secret of secrets) out = out.split(secret).join("[redacted]");
    return out;
  };
  const finish = (result: ImplementationCheck[]): ImplementationCheck[] =>
    result.map((check) => ({ ...check, detail: scrub(check.detail) }));

  // Command environment: sandbox whitelist when sandboxing (profile values
  // the config explicitly declares are then applied on top — that opt-in is
  // the point of the profile), otherwise the process env plus the profile.
  const commandEnv = (): NodeJS.ProcessEnv => {
    const forced = { CI: "1", NO_COLOR: "1", FORCE_COLOR: "0" };
    if (options.sandbox) {
      return { ...buildSandboxEnv(options.workspaceRoot, process.env, forced), ...profileEnv };
    }
    return { ...process.env, ...forced, ...profileEnv };
  };

  const bundleCheck = (): ImplementationCheck | null => {
    if (!config?.bundleBudgets) return null;
    const found = findBuildOutput({
      workspaceRoot: options.workspaceRoot,
      changedPaths: options.changedPaths,
      bundleDir: config.bundleDir,
    });
    // Budgets scan the output dir even without index.html (a library build
    // has none); only a missing/escaping dir fails here.
    let dir = found.dir;
    if (!dir && config.bundleDir) {
      const absolute = insideRoot(options.workspaceRoot, config.bundleDir);
      if (absolute && existsSync(absolute)) dir = absolute;
    }
    if (!dir) {
      return {
        name: "bundle-budget",
        status: "fail",
        detail:
          `Bundle budgets are configured but no build output was found in the workspace` +
          (found.error ? `: ${found.error}` : ` (searched ${found.searched.join(", ")})`) +
          ". Did the build run?",
      };
    }
    const scan = scanBuildOutput(dir, { gzip: true });
    if (scan.error) {
      return { name: "bundle-budget", status: "fail", detail: scan.error };
    }
    return bundleResultToCheck(evaluateBundleBudget(scan.assets, config.bundleBudgets));
  };

  if (config?.mockSeedCommand) {
    try {
      const seed = await runConfiguredCommand({
        command: config.mockSeedCommand,
        workspaceRoot: options.workspaceRoot,
        env: commandEnv(),
        sandbox: options.sandbox === true,
        timeoutMs: options.commandTimeoutMs ?? 60_000,
        signal: options.signal,
      });
      checks.push({
        name: "frontend mock seed",
        status: seed.ok ? "pass" : "fail",
        detail: seed.detail,
      });
      if (!seed.ok) {
        const bundle = bundleCheck();
        return finish(bundle ? [...checks, bundle] : checks);
      }
    } catch (error) {
      if (options.signal?.aborted) throw abortError();
      checks.push({
        name: "frontend mock seed",
        status: "fail",
        detail: `mockSeedCommand rejected: ${error instanceof Error ? error.message : String(error)}`,
      });
      return finish(checks);
    }
  }

  // Assemble browser runs: plan assertions first (hard gate), then config
  // routes they do not cover, then the default runtime route.
  const runs: BrowserRun[] = [];
  for (const assertion of browserAssertions) {
    if (assertion.viewport) {
      const name =
        assertion.viewport.width === 390 && assertion.viewport.height === 844
          ? "mobile"
          : assertion.viewport.width === 1440 && assertion.viewport.height === 900
            ? "desktop"
            : `${assertion.viewport.width}x${assertion.viewport.height}`;
      runs.push({ assertion, visionItem: visionItemFor(assertion, name) });
    } else {
      for (const preset of DEFAULT_VIEWPORTS) {
        const withViewport: BrowserAssertion = {
          ...assertion,
          viewport: { width: preset.width, height: preset.height },
        };
        runs.push({
          assertion: withViewport,
          visionItem: visionItemFor(withViewport, preset.name),
        });
      }
    }
  }
  const coveredRoutes = new Set(browserAssertions.map((assertion) => assertion.route));
  const configRoutes = (config?.routes ?? []).filter((route) => !coveredRoutes.has(route.path));
  const runtimeRoutes =
    configRoutes.length > 0 ? configRoutes : browserAssertions.length === 0 ? [{ path: "/" }] : [];
  if (runtimeRoutes.length > 0) {
    const plan = planScreenshots({ routes: runtimeRoutes, viewports: DEFAULT_VIEWPORTS });
    for (const warning of plan.warnings) {
      checks.push({ name: "frontend verify routes", status: "skip", detail: warning });
    }
    for (const item of plan.items) {
      runs.push({
        assertion: {
          kind: "browser",
          route: item.routePath,
          name: `${item.routeName} @${item.viewport.name}`,
          viewport: { width: item.viewport.width, height: item.viewport.height },
          ...(item.expectText.length > 0
            ? {
                steps: item.expectText.map((text) => ({
                  action: "expect-text" as const,
                  text,
                })),
              }
            : {}),
        },
        visionItem: item,
      });
    }
  }

  // Obtain a server for the new code.
  let baseUrl: string | null = null;
  let staticServer: StaticServer | null = null;
  let startedServer: StartedServer | null = null;
  try {
    if (config?.startCommand) {
      try {
        startedServer = await startConfiguredServer({
          command: config.startCommand,
          workspaceRoot: options.workspaceRoot,
          env: commandEnv(),
          sandbox: options.sandbox === true,
          configuredBaseUrl: config.baseUrl,
          timeoutMs: options.startTimeoutMs ?? 30_000,
          signal: options.signal,
        });
        baseUrl = startedServer.baseUrl;
        checks.push({
          name: "frontend start command",
          status: "pass",
          detail: startedServer.detail,
        });
      } catch (error) {
        if (options.signal?.aborted) throw abortError();
        checks.push({
          name: "frontend start command",
          status: "fail",
          detail: `startCommand failed: ${error instanceof Error ? error.message : String(error)}`,
        });
        const bundle = bundleCheck();
        return finish(bundle ? [...checks, bundle] : checks);
      }
    } else if (config?.baseUrl) {
      baseUrl = config.baseUrl.replace(/\/+$/, "");
      checks.push({
        name: "frontend verify server",
        status: "pass",
        detail:
          `Verifying against configured baseUrl ${baseUrl} (already-running server; ` +
          "it must serve the current code — Jin did not start it).",
      });
    } else {
      const found = findBuildOutput({
        workspaceRoot: options.workspaceRoot,
        changedPaths: options.changedPaths,
        bundleDir: config?.bundleDir,
      });
      if (!found.dir) {
        const reason =
          found.error ??
          `no build output with index.html found in the workspace (searched ${found.searched.join(", ")}); ` +
            "the real project's existing dist/ is deliberately not served, it would verify stale code";
        if (browserAssertions.length > 0) {
          checks.push({
            name: "frontend verify",
            status: "fail",
            detail:
              `${browserAssertions.length} approved browser assertion(s) could not run: ${reason}. ` +
              "Add a build script that produces dist/build/out, set bundleDir/startCommand/baseUrl " +
              "in .jin/frontend-verify.json, or remove the browser assertions from the plan.",
          });
        } else {
          checks.push({
            name: "frontend verify",
            status: "skip",
            detail:
              `Browser verification NOT run: ${reason}. This skip is not evidence the frontend ` +
              "works; the frontend-evidence gate still applies (passing build / smoke / command " +
              "or browser assertion required, or an explicit waiver).",
          });
        }
        const bundle = bundleCheck();
        return finish(bundle ? [...checks, bundle] : checks);
      }
      staticServer = await serveStaticDirectory(found.dir);
      baseUrl = staticServer.baseUrl;
    }

    const artifactDir =
      options.artifactDir ??
      join(tmpdir(), `jin-frontend-verify-${Date.now()}-${Math.floor(Math.random() * 1e6)}`);
    const browserChecks = await runBrowserVerify({
      baseUrl,
      assertions: runs.map((run) => run.assertion),
      artifactDir,
      timeoutMs: options.timeoutMs,
      signal: options.signal,
      driverFactory: options.driverFactory,
      ...(auth ? { auth } : {}),
    });
    // Visual layer per capture: vision judging (when a judge is wired)
    // and pixel-baseline compare/update (when configured). Sequential:
    // baseline manifest writes must not race each other.
    const pixelMode = config?.pixelDiff?.mode ?? (options.pixelBaseline ? "warn" : undefined);
    const pixelUpdate =
      options.pixelBaseline?.update === true || envSource.JIN_UPDATE_PIXEL_BASELINES === "1";
    let pixelDir: string | null = null;
    if (pixelMode && pixelMode !== "off") {
      if (options.pixelBaseline?.dir) {
        pixelDir = options.pixelBaseline.dir;
      } else {
        const relativeDir = config?.pixelDiff?.baselineDir ?? DEFAULT_PIXEL_BASELINE_DIR;
        pixelDir = insideRoot(options.projectRoot, relativeDir);
        if (!pixelDir) {
          checks.push({
            name: "pixel baseline",
            status: "fail",
            detail: `pixelDiff.baselineDir "${relativeDir}" escapes the project root; pixel comparison refused.`,
          });
        }
      }
    }
    for (const [index, check] of browserChecks.entries()) {
      const run = runs[index];
      if (!run) {
        checks.push(check);
        continue;
      }
      const vision = buildVisionVerifyInput({ item: run.visionItem });
      checks.push({
        ...check,
        detail:
          `${check.detail}\nvision input assembled (${vision.itemId}, ${vision.checklist.length} ` +
          (options.visionJudge
            ? "checklist item(s)); the screenshot was attached to the vision judge — " +
              `verdict in the visual:${vision.itemId} check.`
            : "checklist item(s)); the screenshot artifact is evidence only — no vision model " +
              "judged it in this stage, and the acceptance reviewer cannot see the image."),
      });
      const wantVision = options.visionJudge !== undefined;
      const wantPixel = pixelMode !== undefined && pixelMode !== "off" && pixelDir !== null;
      if (!wantVision && !wantPixel) continue;
      const screenshot = check.artifacts?.find((artifact) => artifact.kind === "screenshot");
      let png: Uint8Array | null = null;
      if (screenshot) {
        try {
          png = new Uint8Array(readFileSync(screenshot.path));
        } catch {
          png = null;
        }
      }
      if (wantVision) {
        checks.push(
          png
            ? await judgeScreenshot({
                judge: options.visionJudge!,
                item: run.visionItem,
                imagePng: png,
                criteria: options.visionCriteria,
                signal: options.signal,
              })
            : {
                name: `visual:${run.visionItem.id}`,
                status: "fail",
                detail:
                  `${run.visionItem.fileName}: no screenshot artifact was captured, so the ` +
                  "vision judge had nothing to judge (failed closed)",
              },
        );
      }
      if (wantPixel && pixelDir) {
        if (!png) {
          checks.push({
            name: `pixel:${run.visionItem.id}`,
            status: pixelMode === "hard" ? "fail" : "skip",
            detail: `${run.visionItem.id}: no screenshot artifact was captured; pixel comparison did not run`,
          });
        } else if (pixelUpdate) {
          const entry = await updatePixelBaseline({
            dir: pixelDir,
            item: run.visionItem,
            png,
            environment: options.pixelBaseline?.environment,
          });
          checks.push({
            name: `pixel:${run.visionItem.id}`,
            status: "pass",
            detail:
              `${run.visionItem.id}: pixel baseline updated at ${join(pixelDir, entry.file)} ` +
              `(sha256 ${entry.sha256}, ${entry.environment}); commit the baseline dir — ` +
              "this run recorded the baseline instead of comparing against it",
          });
        } else {
          checks.push(
            await comparePixelBaseline({
              dir: pixelDir,
              item: run.visionItem,
              png,
              mode: pixelMode,
              threshold: config?.pixelDiff?.threshold,
              decodePng: options.pixelBaseline?.decodePng ?? createElectronPngDecoder(),
              environment: options.pixelBaseline?.environment,
            }),
          );
        }
      }
    }
    const bundle = bundleCheck();
    if (bundle) checks.push(bundle);
    return finish(checks);
  } finally {
    startedServer?.stop();
    if (staticServer) await staticServer.close().catch(() => undefined);
  }
}
