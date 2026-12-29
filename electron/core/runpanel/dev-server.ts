import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
/**
 * Run panel backend (D39): one managed dev server per project root.
 * Start/stop, live log ring buffer, port + preview URL detection from
 * the server's own output (attributed: we inject PORT and prefer it;
 * a printed URL on another port is reported as printed, not probed),
 * and an agent-facing summary so the model can see "server is up at
 * X, last errors are Y" without scraping the UI.
 */
export interface DevServerState {
  root: string;
  command: string | null;
  status: "stopped" | "starting" | "running" | "exited" | "error";
  pid: number | null;
  port: number | null;
  previewUrl: string | null;
  startedAt: string | null;
  exitCode: number | null;
  logs: string[];
}
const MAX_LOG_LINES = 500;
/** Per-line cap: one minified bundle dump must not balloon state (M14). */
export const MAX_LOG_LINE_CHARS = 2_000;
export function detectPreviewUrl(
  logText: string,
  injectedPort: number | null,
): { port: number | null; url: string | null } {
  // M14: a project script can print ANY localhost URL (e.g. another
  // local service's admin port) and the panel would offer it as a
  // clickable preview. When we injected PORT, only that port is a
  // preview; other printed ports stay plain log text.
  const validPort = (port: number | null): port is number =>
    port !== null && Number.isInteger(port) && port > 0 && port <= 65_535;
  const urlMatch = logText.match(
    /https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::(\d+))?(\/[^\s'"]*)?/,
  );
  if (urlMatch) {
    const port = urlMatch[1] ? Number(urlMatch[1]) : injectedPort;
    if (validPort(port) && (injectedPort === null || port === injectedPort)) {
      const rawPath = urlMatch[2] ?? "/";
      const path =
        rawPath.startsWith("/") && !rawPath.startsWith("//") && !rawPath.includes("\\")
          ? rawPath
          : "/";
      return { port, url: `http://localhost:${port}${path}` };
    }
    if (injectedPort !== null) return { port: null, url: null };
  }
  const portMatch = logText.match(
    /(?:listening|running|ready|started)[^\n]*?(?:port|:)\s*(\d{2,5})/i,
  );
  if (portMatch && injectedPort === null && validPort(Number(portMatch[1]))) {
    return { port: Number(portMatch[1]), url: `http://localhost:${portMatch[1]}/` };
  }
  if (injectedPort && /(ready|listening|compiled|started)/i.test(logText)) {
    return { port: injectedPort, url: `http://localhost:${injectedPort}/` };
  }
  return { port: null, url: null };
}
export function defaultDevCommand(root: string): string | null {
  try {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
      scripts?: Record<string, string>;
    };
    const manager = existsSync(join(root, "pnpm-lock.yaml"))
      ? "pnpm"
      : existsSync(join(root, "yarn.lock"))
        ? "yarn"
        : "npm";
    if (pkg.scripts?.dev) return `${manager} run dev`;
    if (pkg.scripts?.start) return `${manager} run start`;
  } catch {
    /* no package.json */
  }
  return null;
}
async function freePort(): Promise<number> {
  return new Promise((resolvePromise, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolvePromise(port));
    });
  });
}
export class DevServerManager {
  private child: ChildProcess | null = null;
  private state: DevServerState;
  private injectedPort: number | null = null;
  /** Generation guard (M14): stale child events never touch new state. */
  private generation = 0;
  private starting: Promise<DevServerState> | null = null;
  private stopping: Promise<DevServerState> | null = null;
  constructor(
    private readonly root: string,
    private readonly onChange?: (state: DevServerState) => void,
  ) {
    this.state = {
      root,
      command: null,
      status: "stopped",
      pid: null,
      port: null,
      previewUrl: null,
      startedAt: null,
      exitCode: null,
      logs: [],
    };
  }
  getState(): DevServerState {
    return { ...this.state, logs: [...this.state.logs] };
  }
  private publish(patch: Partial<DevServerState>): void {
    this.state = { ...this.state, ...patch };
    this.onChange?.(this.getState());
  }
  private appendLog(chunk: string, generation: number): void {
    // Late output from a stopped/replaced child (or after exit) must
    // not resurrect status to running or overwrite the new server.
    if (generation !== this.generation || !this.child) return;
    if (this.state.status !== "starting" && this.state.status !== "running") return;
    const lines = chunk
      .split(/\r?\n/)
      .filter((line) => line.length > 0)
      .map((line) =>
        line.length > MAX_LOG_LINE_CHARS
          ? `${line.slice(0, MAX_LOG_LINE_CHARS)}… [truncated ${line.length - MAX_LOG_LINE_CHARS} chars]`
          : line,
      );
    const logs = [...this.state.logs, ...lines].slice(-MAX_LOG_LINES);
    const detected = detectPreviewUrl(logs.join("\n"), this.injectedPort);
    this.publish({
      logs,
      port: detected.port ?? this.state.port,
      previewUrl: detected.url ?? this.state.previewUrl,
      status: detected.url ? "running" : this.state.status,
    });
  }
  async start(command?: string): Promise<DevServerState> {
    // Concurrent starts share one spawn (M14): the old check-then-await
    // let two starts each spawn, orphaning the first forever.
    if (this.starting) return this.starting;
    if (this.child) return this.getState();
    this.starting = (async (): Promise<DevServerState> => {
      if (this.stopping) await this.stopping.catch(() => undefined);
      if (this.child) return this.getState();
      const resolved = command ?? defaultDevCommand(this.root);
      if (!resolved) {
        this.publish({
          status: "error",
          logs: [
            ...this.state.logs,
            "No dev/start script found in package.json; pass a command explicitly.",
          ],
        });
        return this.getState();
      }
      const generation = ++this.generation;
      this.injectedPort = await freePort();
      if (generation !== this.generation) return this.getState();
      const child = spawn(resolved, {
        cwd: this.root,
        shell: true,
        detached: process.platform !== "win32",
        env: {
          ...process.env,
          PORT: String(this.injectedPort),
          HOST: "127.0.0.1",
          FORCE_COLOR: "0",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      this.child = child;
      this.publish({
        command: resolved,
        status: "starting",
        pid: child.pid ?? null,
        port: null,
        previewUrl: null,
        startedAt: new Date().toISOString(),
        exitCode: null,
        logs: [`$ ${resolved}  (PORT=${this.injectedPort})`],
      });
      child.stdout?.on("data", (d: Buffer) => this.appendLog(d.toString(), generation));
      child.stderr?.on("data", (d: Buffer) => this.appendLog(d.toString(), generation));
      child.on("error", (error) => {
        if (generation !== this.generation) return;
        this.publish({
          status: "error",
          logs: [...this.state.logs, String(error)].slice(-MAX_LOG_LINES),
        });
      });
      child.on("close", (code) => {
        if (this.child === child) this.child = null;
        if (generation !== this.generation) return;
        this.publish({ status: "exited", exitCode: code, pid: null });
      });
      return this.getState();
    })();
    try {
      return await this.starting;
    } finally {
      this.starting = null;
    }
  }

  async stop(): Promise<DevServerState> {
    if (this.stopping) return this.stopping;
    this.stopping = (async (): Promise<DevServerState> => {
      // Invalidate the current generation first: its late logs/close
      // can no longer overwrite a subsequent start's state.
      this.generation += 1;
      const child = this.child;
      this.child = null;
      if (!child) {
        this.publish({ status: "stopped", pid: null, previewUrl: null, port: null });
        return this.getState();
      }
      const killTree = (signal: NodeJS.Signals): void => {
        try {
          if (process.platform === "win32" && child.pid) {
            // shell:true on Windows: killing the shell leaves the real
            // server (grandchild) holding the port. taskkill /T takes
            // the whole tree.
            execFile("taskkill", ["/PID", String(child.pid), "/T", "/F"], () => undefined);
          } else if (child.pid) {
            process.kill(-child.pid, signal);
          } else {
            child.kill(signal);
          }
        } catch {
          try {
            child.kill("SIGKILL");
          } catch {
            /* gone */
          }
        }
      };
      killTree("SIGTERM");
      const exited = await Promise.race([
        new Promise<boolean>((r) => child.once("close", () => r(true))),
        new Promise<boolean>((r) => setTimeout(() => r(false), 3_000)),
      ]);
      if (!exited) killTree("SIGKILL");
      this.publish({ status: "stopped", pid: null, previewUrl: null, port: null });
      return this.getState();
    })();
    try {
      return await this.stopping;
    } finally {
      this.stopping = null;
    }
  }
  /** Compact summary fed to the agent (status, preview, recent errors). */
  agentSummary(maxLogLines = 30): string {
    const errors = this.state.logs
      .filter((line) => /error|exception|failed|EADDRINUSE/i.test(line))
      .slice(-10);
    return [
      `dev server: ${this.state.status}${this.state.command ? ` (${this.state.command})` : ""}`,
      this.state.previewUrl ? `preview: ${this.state.previewUrl}` : "preview: none detected yet",
      errors.length ? `recent errors:\n${errors.join("\n")}` : "recent errors: none",
      `last logs:\n${this.state.logs.slice(-maxLogLines).join("\n")}`,
    ].join("\n");
  }
}
