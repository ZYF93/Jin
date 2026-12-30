import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { createServer } from "node:net";
import { join } from "node:path";
import type { ImplementationCheck } from "../../../shared/ledger/types";
import {
  buildSandboxEnv,
  wrapSandboxedCommand,
  wrapWithNetworkIsolation,
  type FilesystemIsolation,
  type NetworkIsolation,
} from "../agent/sandbox";
import { commandInvocation } from "../agent/shell";
import { packageManagerFor } from "./verify";

/**
 * Lightweight runtime verification: briefly launch the project's own
 * start/dev script in the isolated implementation workspace and require it
 * to stay alive for a short probe window (or print a ready/listening line
 * sooner). This catches "compiles and tests pass, but the app crashes on
 * boot" — the class of failure typecheck/test/lint cannot see.
 *
 * HTTP probe: while the process runs, `GET /` is polled ONLY on the
 * injected PORT (pre-probed free before spawn, so an answer is
 * attributable to the child). Ports the script merely prints are never
 * probed or credited — they may belong to another server the user
 * already runs, and crediting them verified that server, not this
 * script. A response below 500 on the injected port passes early;
 * only-5xx responses fail at the window end (the server is up but broken);
 * no HTTP response at all still passes on liveness in the default "auto"
 * mode, because the script may not be an HTTP server — the detail says no
 * HTTP answer was seen. `http: "require"` makes no-HTTP a failure for
 * projects known to serve HTTP. Under sandbox network isolation the
 * child's loopback lives in another namespace and is unreachable from
 * here, so the HTTP probe is skipped and the detail says so instead of
 * reporting a misleading no-answer.
 *
 * Honest limits, also stated in the check detail:
 * - Liveness/HTTP-200 on `/` is not correctness: routes, auth, and data
 *   are unchecked.
 * - `PORT`/`HOST` are injected best-effort; scripts that hard-code a port
 *   ignore them. Their printed port is named in the detail as
 *   unattributed, never probed. Ready/listening output alone never
 *   passes early either (a script can print "ready" and then crash, or
 *   print it about something else): without an HTTP answer on the
 *   injected port the full probe window must elapse alive. This is
 *   opt-in (settings `agent.smokeTest`, default off) and only ever
 *   runs in the isolated workspace copy.
 * - The process group is always killed when the probe ends, pass or fail.
 */

export const DEFAULT_SMOKE_PROBE_MS = 8_000;
const MAX_OUTPUT_BYTES = 32 * 1024;
const READY_PATTERN =
  /\b(?:ready|listening|server running|running at|started server|server started)\b/i;
const NOT_READY_PATTERN =
  /\b(?:not ready|failed to (?:start|listen)|error|exception|eaddrinuse)\b/i;
const OUTPUT_PORT_PATTERN = /(?:localhost|127\.0\.0\.1):(\d{2,5})\b/g;
const HTTP_POLL_MS = 250;
const HTTP_TIMEOUT_MS = 800;

export interface SmokeCheckOptions {
  signal?: AbortSignal;
  /** Probe window; tests shorten it. Clamped to 200ms..30s. */
  probeMs?: number;
  /** Run under the restricted-execution env/network/filesystem rules. */
  sandbox?: boolean;
  /** Injectable network-isolation level for tests. */
  networkIsolation?: NetworkIsolation;
  /**
   * HTTP probe mode: "auto" (default) passes on liveness without HTTP,
   * "require" fails without an HTTP response, "off" never probes.
   */
  http?: "auto" | "require" | "off";
  /** Path to GET for the HTTP probe. Default "/". */
  httpPath?: string;
}

function abortError(): Error {
  const error = new Error("Smoke check cancelled");
  error.name = "AbortError";
  return error;
}

/** Ask the OS for a free high port, then release it for the child. */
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

/** One HTTP GET; resolves the status code, or null on any error/timeout. */
function probeHttp(port: number, path: string): Promise<number | null> {
  return new Promise((resolveStatus) => {
    const req = httpRequest(
      { host: "127.0.0.1", port, path, method: "GET", timeout: HTTP_TIMEOUT_MS },
      (res) => {
        res.resume();
        res.on("end", () => resolveStatus(res.statusCode ?? null));
        res.on("error", () => resolveStatus(res.statusCode ?? null));
      },
    );
    req.on("timeout", () => {
      req.destroy();
      resolveStatus(null);
    });
    req.on("error", () => resolveStatus(null));
    req.end();
  });
}

/**
 * Run the startup smoke check against `root` (the isolated workspace).
 * No start/dev script is a skip with the reason, never a silent pass.
 * Cancellation kills the process group and rejects with an AbortError, like
 * the other project checks, so a stopped run records nothing.
 */
export async function runSmokeCheck(
  root: string,
  options: SmokeCheckOptions = {},
): Promise<ImplementationCheck> {
  const name = "smoke: startup";
  if (options.signal?.aborted) throw abortError();
  const packagePath = join(root, "package.json");
  if (!existsSync(packagePath)) {
    return {
      name,
      status: "skip",
      detail: "No package.json found; no start/dev script to smoke-test.",
    };
  }
  let scripts: Record<string, string> = {};
  try {
    const pkg = JSON.parse(readFileSync(packagePath, "utf8")) as {
      scripts?: Record<string, string>;
    };
    scripts = pkg.scripts ?? {};
  } catch {
    return { name, status: "fail", detail: "package.json is not valid JSON." };
  }
  const script =
    typeof scripts.start === "string" && scripts.start.trim()
      ? "start"
      : typeof scripts.dev === "string" && scripts.dev.trim()
        ? "dev"
        : null;
  if (!script) {
    return {
      name,
      status: "skip",
      detail: "No start/dev script in package.json; startup smoke check skipped.",
    };
  }
  const probeMs = Math.max(
    200,
    Math.min(30_000, Math.round(options.probeMs ?? DEFAULT_SMOKE_PROBE_MS)),
  );
  // Pick an injected port that is not already answering: an answer from
  // a pre-existing server must never be credited to the child.
  let port = await freePort();
  for (let attempt = 0; attempt < 5; attempt += 1) {
    if ((await probeHttp(port, "/")) === null) break;
    port = await freePort();
  }
  if (options.signal?.aborted) throw abortError();
  const manager = packageManagerFor(root);
  const isWindows = process.platform === "win32";
  // bun ships bun.exe; npm/pnpm/yarn are .cmd shims on Windows.
  const baseCommand = isWindows ? (manager === "bun" ? "bun.exe" : `${manager}.cmd`) : manager;
  let isolation: NetworkIsolation = "none";
  let filesystemIsolation: FilesystemIsolation = "none";
  // Windows package managers are .cmd shims: spawning one directly
  // throws EINVAL, so route through cmd.exe first, then sandbox-wrap
  // that invocation (a helper then spawns cmd.exe, never the shim).
  const invocation = commandInvocation(
    baseCommand,
    ["run", script],
    process.platform,
    process.env.ComSpec,
    process.env,
    undefined,
    root,
  );
  let wrapped: { executable: string; args: string[] };
  if (options.sandbox && options.networkIsolation === undefined) {
    const result = wrapSandboxedCommand(invocation.executable, invocation.args, root);
    wrapped = result;
    isolation = result.networkIsolation;
    filesystemIsolation = result.filesystemIsolation;
  } else if (options.sandbox) {
    isolation = options.networkIsolation ?? "none";
    wrapped = wrapWithNetworkIsolation(invocation.executable, invocation.args, isolation);
  } else {
    wrapped = { executable: invocation.executable, args: invocation.args };
  }
  const httpMode = options.http ?? "auto";
  const httpPath = options.httpPath?.startsWith("/") ? options.httpPath : "/";
  // A network-isolated child's loopback is unreachable from the host;
  // probing it would only manufacture a false "no HTTP answer".
  const httpSkippedForIsolation = httpMode !== "off" && isolation !== "none";
  const httpEnabled = httpMode !== "off" && !httpSkippedForIsolation;
  const extraEnv = {
    CI: "1",
    NO_COLOR: "1",
    FORCE_COLOR: "0",
    BROWSER: "none",
    HOST: "127.0.0.1",
    PORT: String(port),
  };
  const env = options.sandbox
    ? buildSandboxEnv(root, process.env, extraEnv)
    : { ...process.env, ...extraEnv };

  return new Promise<ImplementationCheck>((resolveCheck, rejectCheck) => {
    let output = "";
    let settled = false;
    let readySeen = false;
    let httpOk: { status: number; port: number } | null = null;
    let httpServerError: { status: number; port: number } | null = null;
    const printedPorts = new Set<number>();
    let exited = false;
    const started = Date.now();
    const child = spawn(wrapped.executable, wrapped.args, {
      cwd: root,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      detached: !isWindows,
      windowsVerbatimArguments:
        invocation.windowsVerbatimArguments && wrapped.executable === invocation.executable,
    });
    const tail = (): string => output.trim().slice(-2_000);
    const seconds = (): number => Math.round((Date.now() - started) / 100) / 10;
    const sandboxNote = options.sandbox
      ? ` Network isolation: ${isolation}; filesystem isolation: ${filesystemIsolation}.`
      : "";
    const httpNote = (): string => {
      if (httpOk)
        return ` HTTP GET ${httpPath} on 127.0.0.1:${httpOk.port} answered ${httpOk.status}.`;
      if (httpSkippedForIsolation) {
        return " HTTP probe skipped: sandbox network isolation puts the child's loopback in another namespace, unreachable from here.";
      }
      if (httpMode === "off") return " HTTP probe off.";
      if (httpServerError) {
        return ` HTTP GET ${httpPath} on 127.0.0.1:${httpServerError.port} answered ${httpServerError.status} (server error) and never recovered within the probe window.`;
      }
      const printed =
        printedPorts.size > 0
          ? ` It printed loopback port(s) ${[...printedPorts].join(", ")}, which were not probed or credited (unattributed — they may belong to another server); make the script honour $PORT to get HTTP credit.`
          : "";
      return ` No HTTP answer on the injected PORT=${port} (the script may not be an HTTP server, or hard-codes its own port).${printed}`;
    };
    const cleanup = (): void => {
      clearTimeout(timer);
      if (pollTimer) clearInterval(pollTimer);
      options.signal?.removeEventListener("abort", onAbort);
    };
    const finish = (check: ImplementationCheck): void => {
      if (settled) return;
      settled = true;
      cleanup();
      killTree(child);
      resolveCheck(check);
    };
    const passDetail = (how: string): string =>
      `\`${manager} run ${script}\` ${how} after ${seconds()}s. ` +
      `PORT=${port} was injected best-effort — a script that hard-codes its own port ignores it.` +
      `${httpNote()} Process group killed after the probe.${sandboxNote}` +
      (tail() ? `\n${tail()}` : "");
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      killTree(child);
      rejectCheck(abortError());
    };
    const timer = setTimeout(() => {
      if (httpOk) {
        finish({ name, status: "pass", detail: passDetail("stayed alive and served HTTP") });
        return;
      }
      if (httpEnabled && httpServerError) {
        finish({
          name,
          status: "fail",
          detail:
            `\`${manager} run ${script}\` stayed alive for the ${seconds()}s probe window but ` +
            `only answered HTTP server errors.${httpNote()}${sandboxNote}` +
            (tail() ? `\n${tail()}` : ""),
        });
        return;
      }
      if (httpEnabled && httpMode === "require") {
        finish({
          name,
          status: "fail",
          detail:
            `\`${manager} run ${script}\` stayed alive for the ${seconds()}s probe window but ` +
            `never answered HTTP, and this check requires an HTTP response.${httpNote()}${sandboxNote}` +
            (tail() ? `\n${tail()}` : ""),
        });
        return;
      }
      finish({
        name,
        status: "pass",
        detail: passDetail(
          readySeen
            ? "printed ready/listening output and stayed alive for the probe window"
            : "stayed alive for the probe window (liveness only; no ready output parsed)",
        ),
      });
    }, probeMs);
    timer.unref?.();
    let pollTimer: NodeJS.Timeout | null = null;
    const pollHttp = async (): Promise<void> => {
      if (settled || httpOk || exited) return;
      const status = await probeHttp(port, httpPath);
      if (settled || exited || status === null) return;
      if (status < 500) {
        httpOk = { status, port };
        finish({ name, status: "pass", detail: passDetail("served HTTP") });
        return;
      }
      httpServerError = { status, port };
    };
    if (httpEnabled) {
      pollTimer = setInterval(() => void pollHttp(), HTTP_POLL_MS);
      pollTimer.unref?.();
      void pollHttp();
    }
    if (options.signal?.aborted) {
      onAbort();
      return;
    }
    options.signal?.addEventListener("abort", onAbort, { once: true });
    const onData = (chunk: Buffer): void => {
      output = (output + chunk.toString("utf8")).slice(-MAX_OUTPUT_BYTES);
      for (const match of output.matchAll(OUTPUT_PORT_PATTERN)) {
        const discovered = Number(match[1]);
        if (discovered > 0 && discovered <= 65_535 && discovered !== port) {
          printedPorts.add(discovered);
        }
      }
      if (!readySeen) {
        // Affirmative ready line only; "not ready"/error lines do not
        // count, and ready output never passes early by itself.
        readySeen = output
          .split("\n")
          .some((line) => READY_PATTERN.test(line) && !NOT_READY_PATTERN.test(line));
      }
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.on("error", (error) => {
      finish({
        name,
        status: "fail",
        detail: `Could not launch \`${manager} run ${script}\`: ${error.message}${tail() ? `\n${tail()}` : ""}`,
      });
    });
    child.on("close", (code) => {
      exited = true;
      if (settled) return;
      finish({
        name,
        status: "fail",
        detail:
          `\`${manager} run ${script}\` exited after ${seconds()}s (exit ${code ?? "killed"}) ` +
          `before the ${Math.round(probeMs / 100) / 10}s probe window ended; a start/dev ` +
          `script is expected to keep running.${httpNote()}${tail() ? `\n${tail()}` : ""}`,
      });
    });
  });
}
