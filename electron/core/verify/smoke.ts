import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import type { ImplementationCheck } from "../../../shared/ledger/types";
import {
  buildSandboxEnv,
  detectNetworkIsolation,
  wrapWithNetworkIsolation,
  type NetworkIsolation,
} from "../agent/sandbox";
import { packageManagerFor } from "./verify";

/**
 * Lightweight runtime verification: briefly launch the project's own
 * start/dev script in the isolated implementation workspace and require it
 * to stay alive for a short probe window (or print a ready/listening line
 * sooner). This catches "compiles and tests pass, but the app crashes on
 * boot" — the class of failure typecheck/test/lint cannot see.
 *
 * Honest limits, also stated in the check detail:
 * - Liveness is not correctness: a process that hangs before serving, or
 *   serves errors, still passes. No HTTP request is made (the script may
 *   not be a server at all).
 * - `PORT`/`HOST` are injected best-effort; scripts that hard-code a port
 *   ignore them and may collide with a dev server the user already runs.
 *   That is why this is opt-in (settings `agent.smokeTest`, default off)
 *   and only ever runs in the isolated workspace copy.
 * - The process group is always killed when the probe ends, pass or fail.
 */

export const DEFAULT_SMOKE_PROBE_MS = 8_000;
const MAX_OUTPUT_BYTES = 32 * 1024;
const READY_PATTERN =
  /\b(?:ready|listening|started|server running|running at|localhost|127\.0\.0\.1)\b/i;

export interface SmokeCheckOptions {
  signal?: AbortSignal;
  /** Probe window; tests shorten it. Clamped to 200ms..30s. */
  probeMs?: number;
  /** Run under the restricted-execution env/network rules. */
  sandbox?: boolean;
  /** Injectable network-isolation level for tests. */
  networkIsolation?: NetworkIsolation;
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
  const port = await freePort();
  if (options.signal?.aborted) throw abortError();
  const manager = packageManagerFor(root);
  const isWindows = process.platform === "win32";
  const baseCommand = isWindows ? `${manager}.cmd` : manager;
  const isolation: NetworkIsolation = options.sandbox
    ? (options.networkIsolation ?? detectNetworkIsolation())
    : "none";
  const wrapped = wrapWithNetworkIsolation(baseCommand, ["run", script], isolation);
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
    const started = Date.now();
    const child = spawn(wrapped.executable, wrapped.args, {
      cwd: root,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      detached: !isWindows,
    });
    const tail = (): string => output.trim().slice(-2_000);
    const finish = (check: ImplementationCheck): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      killTree(child);
      resolveCheck(check);
    };
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      killTree(child);
      rejectCheck(abortError());
    };
    const timer = setTimeout(() => {
      const seconds = Math.round((Date.now() - started) / 100) / 10;
      finish({
        name,
        status: "pass",
        detail:
          `\`${manager} run ${script}\` stayed alive for the ${seconds}s probe window ` +
          `(liveness only; no ready output parsed, no HTTP request made). ` +
          `PORT=${port} was injected best-effort — a script that hard-codes its own port ignores it. ` +
          `Process group killed after the probe.` +
          (options.sandbox ? ` Network isolation: ${isolation}.` : "") +
          (tail() ? `\n${tail()}` : ""),
      });
    }, probeMs);
    timer.unref?.();
    if (options.signal?.aborted) {
      onAbort();
      return;
    }
    options.signal?.addEventListener("abort", onAbort, { once: true });
    const onData = (chunk: Buffer): void => {
      output = (output + chunk.toString("utf8")).slice(-MAX_OUTPUT_BYTES);
      if (!settled && READY_PATTERN.test(output)) {
        const seconds = Math.round((Date.now() - started) / 100) / 10;
        finish({
          name,
          status: "pass",
          detail:
            `\`${manager} run ${script}\` printed ready/listening output after ${seconds}s ` +
            `and was still alive. PORT=${port} was injected best-effort — a script that ` +
            `hard-codes its own port ignores it. Process group killed after the probe.` +
            (options.sandbox ? ` Network isolation: ${isolation}.` : "") +
            (tail() ? `\n${tail()}` : ""),
        });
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
      if (settled) return;
      const seconds = Math.round((Date.now() - started) / 100) / 10;
      finish({
        name,
        status: "fail",
        detail:
          `\`${manager} run ${script}\` exited after ${seconds}s (exit ${code ?? "killed"}) ` +
          `before the ${Math.round(probeMs / 100) / 10}s probe window ended; a start/dev ` +
          `script is expected to keep running.${tail() ? `\n${tail()}` : ""}`,
      });
    });
  });
}
