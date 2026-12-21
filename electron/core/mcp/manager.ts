import { spawn } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { McpCallResult, McpServerInfo } from "../../../shared/ipc";
import { backupCorruptFileOnce } from "../corrupt-backup";

/**
 * An MCP server definition as authored in a config file. `McpManager` persists
 * exactly these records (plus `disabled`) to `<root>/.jin/mcp.json`.
 */
export interface McpServerConfig {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  transport?: "stdio" | "http" | "sse";
  disabled?: boolean;
}

export type McpConfigScope = "user" | "project";

/** One import source for Settings → MCP. Mirrors `McpImportSourceInfo` in ipc.ts. */
export interface McpImportSource {
  id: "codex" | "opencode" | "claude" | "antigravity";
  label: string;
  /** Absolute path the reader probed; `null` when the source is absent. */
  path: string | null;
}

interface McpConfig {
  mcpServers?: Record<string, McpServerConfig>;
}

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: number | string;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

interface ReadConfigResult {
  config: McpConfig;
  warnings: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validate one mcp.json server entry. A null/string/array entry (or a known
 * field with the wrong type) used to crash `configured()` in the manager
 * constructor — user scope took down app startup, project scope took down
 * project open. Invalid entries are now skipped with a warning naming the
 * server and file; valid neighbours keep working.
 */
function validateServerEntry(
  name: string,
  raw: unknown,
  path: string,
  warnings: string[],
): McpServerConfig | null {
  if (!isRecord(raw)) {
    warnings.push(
      `MCP server "${name}" in ${path} was skipped: its entry must be an object ` +
        `(got ${raw === null ? "null" : Array.isArray(raw) ? "an array" : typeof raw}). ` +
        `Fix or remove that entry to re-enable it.`,
    );
    return null;
  }
  const invalid = (field: string, expected: string): null => {
    warnings.push(
      `MCP server "${name}" in ${path} was skipped: "${field}" must be ${expected}. ` +
        `Fix or remove that entry to re-enable it.`,
    );
    return null;
  };
  if (raw.command !== undefined && typeof raw.command !== "string")
    return invalid("command", "a string");
  if (raw.url !== undefined && typeof raw.url !== "string") return invalid("url", "a string");
  if (
    raw.transport !== undefined &&
    raw.transport !== "stdio" &&
    raw.transport !== "http" &&
    raw.transport !== "sse"
  )
    return invalid("transport", '"stdio", "http" or "sse"');
  if (
    raw.args !== undefined &&
    (!Array.isArray(raw.args) || raw.args.some((item) => typeof item !== "string"))
  )
    return invalid("args", "an array of strings");
  if (
    raw.env !== undefined &&
    (!isRecord(raw.env) || Object.values(raw.env).some((value) => typeof value !== "string"))
  )
    return invalid("env", "an object of string values");
  if (raw.disabled !== undefined && typeof raw.disabled !== "boolean")
    return invalid("disabled", "a boolean");
  // Preserve unknown fields verbatim; known fields are type-checked above.
  return raw as McpServerConfig;
}

function readConfig(root: string, scope?: McpConfigScope): ReadConfigResult {
  // Project scope: <root>/.jin/mcp.json. User scope: <root>/mcp.json, where
  // root is ~/.config/jin when no project is open. The two scopes share one
  // file format; a project-level record overrides a same-named user record.
  const dir = scope === "project" ? join(root, ".jin") : root;
  const path = join(dir, "mcp.json");
  if (!existsSync(path)) return { config: {}, warnings: [] };
  if (!statSync(path).isFile()) {
    return {
      config: {},
      warnings: [
        `MCP config at ${path} was ignored: it must be a file but is a directory or special file. ` +
          `Move or rename it aside, then refresh tools.`,
      ],
    };
  }
  const text = readFileSync(path, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch (error) {
    // Corrupt JSON: servers must not silently vanish, and the next edit must
    // not overwrite the original (it may hold env secrets). Back the raw
    // file up once, warn with the backup name, and let write paths refuse.
    return { config: {}, warnings: [corruptWarning(path, text, error)] };
  }
  if (!isRecord(parsed)) {
    return {
      config: {},
      warnings: [
        corruptWarning(path, text, new Error('the top level must be an object with "mcpServers"')),
      ],
    };
  }
  if (parsed.mcpServers === undefined) return { config: {}, warnings: [] };
  if (!isRecord(parsed.mcpServers)) {
    return {
      config: {},
      warnings: [
        corruptWarning(
          path,
          text,
          new Error('"mcpServers" must be an object mapping server names to entries'),
        ),
      ],
    };
  }
  const warnings: string[] = [];
  const servers: Record<string, McpServerConfig> = {};
  for (const [name, raw] of Object.entries(parsed.mcpServers)) {
    const entry = validateServerEntry(name, raw, path, warnings);
    if (entry) servers[name] = entry;
  }
  return { config: { mcpServers: servers }, warnings };
}

/**
 * Warning for a corrupt mcp.json, backing the original up (once per distinct
 * content) so the warning can name the preserved copy. The file may contain
 * env secrets, so the backup stays next to it with the same visibility.
 */
function corruptWarning(path: string, text: string, error: unknown): string {
  const detail = error instanceof Error ? error.message : String(error);
  let backupNote: string;
  try {
    backupNote = `The original was backed up to ${backupCorruptFileOnce(path, text)}`;
  } catch {
    backupNote = "Backing it up failed, so the original is being kept untouched";
  }
  return (
    `MCP config at ${path} is corrupt (${detail}); its servers are not loaded. ` +
    `${backupNote} and Jin will not overwrite it — fix or remove the file, then refresh tools.`
  );
}

/**
 * Raw config for write paths: invalid entries are preserved verbatim when a
 * neighbouring server is added/removed, so a save never silently deletes an
 * entry Jin merely could not use. A corrupt file (unparseable, non-object,
 * or non-object "mcpServers") cannot be preserved this way, so writes
 * refuse outright instead of overwriting the original.
 */
function readRawConfig(root: string, scope: McpConfigScope): Record<string, unknown> {
  const dir = scope === "project" ? join(root, ".jin") : root;
  const path = join(dir, "mcp.json");
  if (!existsSync(path)) return {};
  if (!statSync(path).isFile()) {
    throw new Error(
      `MCP config at ${path} is corrupt: it must be a file but is a directory or special file. ` +
        `Move or rename it aside before editing MCP servers; Jin will not overwrite it.`,
    );
  }
  const text = readFileSync(path, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch (error) {
    throw new Error(corruptWarning(path, text, error));
  }
  if (!isRecord(parsed)) {
    throw new Error(
      corruptWarning(path, text, new Error('the top level must be an object with "mcpServers"')),
    );
  }
  if (parsed.mcpServers !== undefined && !isRecord(parsed.mcpServers)) {
    throw new Error(
      corruptWarning(
        path,
        text,
        new Error('"mcpServers" must be an object mapping server names to entries'),
      ),
    );
  }
  return parsed;
}

function rawServers(raw: Record<string, unknown>): Record<string, unknown> {
  if (!isRecord(raw.mcpServers)) raw.mcpServers = {};
  return raw.mcpServers as Record<string, unknown>;
}

/**
 * Minimal TOML reader for Codex's `~/.codex/config.toml`. Supports just the
 * `[mcp_servers.<name>]` tables Jin needs: `command`, `args`, `env`, `url`.
 * Unknown keys are ignored; parse errors are non-fatal.
 */
export function parseCodexToml(text: string): Record<string, McpServerConfig> {
  const result: Record<string, McpServerConfig> = {};
  let current: McpServerConfig | null = null;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const table = /^\[mcp_servers\.([A-Za-z0-9_.-]+)\]$/.exec(line);
    if (table) {
      current = {};
      result[table[1]] = current;
      continue;
    }
    if (!current) continue;
    const kv = /^([A-Za-z0-9_.-]+)\s*=\s*(.+)$/.exec(line);
    if (!kv) continue;
    const key = kv[1];
    let value: unknown;
    const rest = kv[2].trim();
    if (rest.startsWith("[")) {
      value = rest
        .replace(/[[\]]/g, "")
        .split(",")
        .map((item) => item.trim().replace(/^["']|["']$/g, ""))
        .filter(Boolean);
    } else if (rest.startsWith("{")) {
      const pairs = rest
        .replace(/[{}]/g, "")
        .split(",")
        .map((item) => {
          const [k, v] = item.split("=").map((part) => part?.trim() ?? "");
          return [k?.replace(/^["']|["']$/g, ""), v?.replace(/^["']|["']$/g, "")] as const;
        })
        .filter(([k]) => k);
      value = Object.fromEntries(pairs);
    } else {
      value = rest.replace(/^["']|["']$/g, "");
    }
    switch (key) {
      case "command":
        if (typeof value === "string") current.command = value;
        break;
      case "args":
        if (Array.isArray(value))
          current.args = value.filter((item): item is string => typeof item === "string");
        break;
      case "env":
        if (value && typeof value === "object") {
          const env: Record<string, string> = {};
          for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
            if (typeof v === "string") env[k] = v;
          }
          current.env = env;
        }
        break;
      case "url":
        if (typeof value === "string") current.url = value;
        break;
      default:
        break;
    }
  }
  return result;
}

function writeConfig(root: string, scope: McpConfigScope, config: Record<string, unknown>): void {
  const dir = scope === "project" ? join(root, ".jin") : root;
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "mcp.json");
  writeFileSync(path, JSON.stringify(config, null, 2), "utf8");
}

/**
 * Merge a user-scope and a project-scope config: user servers first, project
 * servers override same-named entries. This is the two-layer model — the
 * user level applies to every project, the project level wins on collision.
 */
function mergedConfig(root: string, userRoot: string): ReadConfigResult {
  const user = readConfig(userRoot, "user");
  const project = readConfig(root, "project");
  const merged: Record<string, McpServerConfig> = { ...user.config.mcpServers };
  for (const [name, server] of Object.entries(project.config.mcpServers ?? {})) {
    merged[name] = { ...merged[name], ...server };
  }
  return {
    config: { mcpServers: merged },
    warnings: [...new Set([...user.warnings, ...project.warnings])],
  };
}

function transportFor(config: McpServerConfig): McpServerInfo["transport"] {
  if (config.transport) return config.transport;
  if (config.url) return config.url.endsWith("/sse") ? "sse" : "http";
  return "stdio";
}

function targetFor(config: McpServerConfig): string {
  if (config.url) return config.url;
  return [config.command ?? "", ...(config.args ?? [])].join(" ").trim();
}

function audit(root: string, entry: Record<string, unknown>): void {
  try {
    const dir = join(root, ".jin", "cache");
    mkdirSync(dir, { recursive: true });
    appendFileSync(
      join(dir, "mcp-audit.jsonl"),
      `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`,
      "utf8",
    );
  } catch {
    // Audit is best-effort; a read-only cache must not break the app.
  }
}

function toolNames(result: unknown): string[] {
  if (typeof result !== "object" || result === null) return [];
  const tools = (result as { tools?: unknown }).tools;
  if (!Array.isArray(tools)) return [];
  return tools
    .map((tool) =>
      typeof tool === "object" &&
      tool !== null &&
      typeof (tool as { name?: unknown }).name === "string"
        ? (tool as { name: string }).name
        : "",
    )
    .filter(Boolean);
}

/** Extract per-tool description + JSON schema from a tools/list payload. */
export function toolMetadata(
  result: unknown,
): Map<string, { description: string; inputSchema: Record<string, unknown> }> {
  const meta = new Map<string, { description: string; inputSchema: Record<string, unknown> }>();
  if (typeof result !== "object" || result === null) return meta;
  const tools = (result as { tools?: unknown }).tools;
  if (!Array.isArray(tools)) return meta;
  for (const tool of tools) {
    if (typeof tool !== "object" || tool === null) continue;
    const record = tool as Record<string, unknown>;
    if (typeof record.name !== "string" || !record.name) continue;
    meta.set(record.name, {
      description: typeof record.description === "string" ? record.description : "",
      inputSchema:
        typeof record.inputSchema === "object" && record.inputSchema !== null
          ? (record.inputSchema as Record<string, unknown>)
          : { type: "object", properties: {} },
    });
  }
  return meta;
}

function parseStdioResponse(line: string): JsonRpcResponse | null {
  try {
    const parsed = JSON.parse(line) as JsonRpcResponse;
    return typeof parsed === "object" && parsed !== null ? parsed : null;
  } catch {
    return null;
  }
}

function mcpAbortError(): Error {
  const error = new Error("MCP call cancelled");
  error.name = "AbortError";
  return error;
}

/**
 * Render captured server stderr for an error message. Keep the head — a
 * startup crash puts its SyntaxError/module error on the first lines, and
 * tail-only truncation once reduced a CI failure to a loader stack fragment
 * with the actual cause cut off — plus the tail for runtime failures.
 */
function formatStderr(stderr: string): string {
  const text = stderr.trim();
  if (!text) return "";
  if (text.length <= 1000) return `: ${text}`;
  return `: ${text.slice(0, 500)}\n…\n${text.slice(-500)}`;
}

async function stdioRequest(
  root: string,
  config: McpServerConfig,
  method: string,
  params: Record<string, unknown>,
  timeoutMs = 6000,
  signal?: AbortSignal,
): Promise<unknown> {
  if (!config.command) throw new Error("stdio server requires a command");
  if (signal?.aborted) throw mcpAbortError();
  return new Promise<unknown>((resolve, reject) => {
    const child = spawn(config.command as string, config.args ?? [], {
      cwd: root,
      env: { ...process.env, ...config.env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let buffer = "";
    let stderr = "";
    let settled = false;
    const onAbort = (): void => finish(mcpAbortError());
    const finish = (error: Error | null, result?: unknown): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      try {
        child.kill();
      } catch {
        // already gone
      }
      if (error) reject(error);
      else resolve(result);
    };
    // Stop kills the MCP child process instead of waiting out the timeout.
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => {
      finish(new Error(`MCP ${method} timed out after ${timeoutMs}ms${formatStderr(stderr)}`));
    }, timeoutMs);
    const send = (value: unknown): void => {
      try {
        child.stdin.write(`${JSON.stringify(value)}\n`);
      } catch {
        finish(new Error("MCP process closed stdin"));
      }
    };
    child.stdout.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      for (;;) {
        const newline = buffer.indexOf("\n");
        if (newline < 0) break;
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        const response = parseStdioResponse(line);
        if (!response) continue;
        if (response.id === 1) {
          if (response.error) {
            finish(new Error(response.error.message ?? "MCP initialize failed"));
            return;
          }
          send({ jsonrpc: "2.0", method: "notifications/initialized", params: {} });
          send({ jsonrpc: "2.0", id: 2, method, params });
        } else if (response.id === 2) {
          if (response.error) {
            finish(new Error(response.error.message ?? `MCP ${method} failed`));
            return;
          }
          finish(null, response.result);
          return;
        } else if (response.error && response.id === undefined) {
          finish(new Error(response.error.message ?? "MCP server error"));
        }
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
      // Keep the head (startup crash cause) and the tail (latest output);
      // formatStderr picks from both ends when reporting.
      if (stderr.length > 4000) stderr = `${stderr.slice(0, 2000)}\n…\n${stderr.slice(-2000)}`;
    });
    // A cancelled call reports cancellation, never the exit/EPIPE that the
    // kill itself causes — error semantics must not depend on which event
    // the runtime delivers first.
    child.stdin.on("error", () => {
      finish(signal?.aborted ? mcpAbortError() : new Error("MCP process closed stdin"));
    });
    child.on("error", (error) => finish(signal?.aborted ? mcpAbortError() : error));
    child.on("exit", (code) => {
      if (!settled) {
        finish(
          signal?.aborted
            ? mcpAbortError()
            : new Error(
                `MCP server exited before ${method}${code === null ? "" : ` (code ${code})`}${formatStderr(stderr)}`,
              ),
        );
      }
    });
    send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "jin", version: "0.1.0" },
      },
    });
  });
}

async function stdioToolsRaw(
  root: string,
  config: McpServerConfig,
  timeoutMs = 6000,
): Promise<unknown> {
  return stdioRequest(root, config, "tools/list", {}, timeoutMs);
}

function eventStreamData(body: string): string[] {
  return body
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trim())
    .filter(Boolean);
}

async function remoteRequest(
  config: McpServerConfig,
  method: string,
  params: Record<string, unknown>,
  timeoutMs = 8000,
  signal?: AbortSignal,
): Promise<unknown> {
  if (!config.url) throw new Error("remote MCP server requires a url");
  if (signal?.aborted) throw mcpAbortError();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const combinedSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  const request = async (
    id: number,
    requestMethod: string,
    requestParams: Record<string, unknown>,
    sessionId?: string,
  ): Promise<{ response: Response; json: JsonRpcResponse }> => {
    const response = await fetch(config.url as string, {
      method: "POST",
      headers: sessionId ? { ...headers, "mcp-session-id": sessionId } : headers,
      body: JSON.stringify({ jsonrpc: "2.0", id, method: requestMethod, params: requestParams }),
      signal: combinedSignal,
    });
    if (!response.ok) throw new Error(`MCP HTTP ${response.status}`);
    const contentType = response.headers.get("content-type") ?? "";
    if (contentType.includes("text/event-stream")) {
      const text = await response.text();
      const data = eventStreamData(text);
      const json = data
        .map((item) => {
          try {
            return JSON.parse(item) as JsonRpcResponse;
          } catch {
            return null;
          }
        })
        .find((item): item is JsonRpcResponse => item !== null && item.id === id);
      if (!json) throw new Error("MCP SSE response did not include the matching request id");
      return { response, json };
    }
    const json = (await response.json()) as JsonRpcResponse;
    return { response, json };
  };
  try {
    const init = await request(1, "initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "jin", version: "0.1.0" },
    });
    if (init.json.error) throw new Error(init.json.error.message ?? "MCP initialize failed");
    const sessionId = init.response.headers.get("mcp-session-id") ?? undefined;
    const result = await request(2, method, params, sessionId);
    if (result.json.error) throw new Error(result.json.error.message ?? `MCP ${method} failed`);
    return result.json.result;
  } finally {
    clearTimeout(timer);
  }
}

async function remoteToolsRaw(config: McpServerConfig, timeoutMs = 8000): Promise<unknown> {
  return remoteRequest(config, "tools/list", {}, timeoutMs);
}

/**
 * MCP manager. Configured servers are connected lazily for a tools snapshot;
 * enabling a server never opens an approval dialog. Every refresh is audited in
 * `.jin/cache/mcp-audit.jsonl`.
 *
 * Two config layers:
 *   - user scope:    `~/.config/jin/mcp.json` — applies to every project.
 *   - project scope: `<projectRoot>/.jin/mcp.json` — overrides same-named
 *     user servers for that project only.
 *
 * When no project is open, the manager operates at the user level only.
 */
export class McpManager {
  private readonly root: string;
  private readonly userRoot: string;
  private cache: McpServerInfo[] = [];
  /** Description + input schema per `server\u0000tool`, from tools/list. */
  private toolMeta = new Map<
    string,
    { description: string; inputSchema: Record<string, unknown> }
  >();

  constructor(root: string, userRoot: string = join(homedir(), ".config", "jin")) {
    this.root = root;
    this.userRoot = userRoot;
    this.cache = this.configured();
  }

  /** Absolute path of the user-level config file (for Settings display). */
  userConfigPath(): string {
    return join(this.userRoot, "mcp.json");
  }

  /** Absolute path of the project-level config file, or null in user scope. */
  projectConfigPath(): string | null {
    if (this.root === this.userRoot) return null;
    return join(this.root, ".jin", "mcp.json");
  }

  /** The import sources Jin can pull MCP servers from. */
  importSources(): McpImportSource[] {
    const home = homedir();
    const codex = join(home, ".codex", "config.toml");
    const opencode = join(home, ".config", "opencode", "opencode.json");
    const claude = join(home, ".claude", "claude_desktop_config.json");
    const antigravity = join(home, ".config", "antigravity", "mcp.json");
    return [
      { id: "codex", label: "Codex", path: existsSync(codex) ? codex : null },
      { id: "opencode", label: "OpenCode", path: existsSync(opencode) ? opencode : null },
      { id: "claude", label: "Claude", path: existsSync(claude) ? claude : null },
      {
        id: "antigravity",
        label: "Antigravity",
        path: existsSync(antigravity) ? antigravity : null,
      },
    ];
  }

  /**
   * Read one import source into `McpServerConfig` records. Codex is TOML,
   * the other three are JSON with `mcpServers` (OpenCode/Claude) or a bare
   * server map (Antigravity). Returns an empty record when the source is
   * absent or malformed.
   */
  readImportSource(id: McpImportSource["id"]): Record<string, McpServerConfig> {
    const source = this.importSources().find((item) => item.id === id);
    if (!source?.path) return {};
    let text: string;
    try {
      text = readFileSync(source.path, "utf8");
    } catch {
      return {};
    }
    if (id === "codex") return parseCodexToml(text);
    try {
      const parsed = JSON.parse(text) as unknown;
      if (typeof parsed !== "object" || parsed === null) return {};
      const record = parsed as Record<string, unknown>;
      const map =
        record.mcpServers && typeof record.mcpServers === "object"
          ? (record.mcpServers as Record<string, unknown>)
          : record;
      const result: Record<string, McpServerConfig> = {};
      for (const [name, raw] of Object.entries(map)) {
        if (typeof name !== "string" || typeof raw !== "object" || raw === null) continue;
        const entry = raw as Record<string, unknown>;
        const config: McpServerConfig = {};
        if (typeof entry.command === "string") config.command = entry.command;
        if (Array.isArray(entry.args)) {
          config.args = entry.args.filter((item): item is string => typeof item === "string");
        }
        if (entry.env && typeof entry.env === "object") {
          const env: Record<string, string> = {};
          for (const [k, v] of Object.entries(entry.env as Record<string, unknown>)) {
            if (typeof v === "string") env[k] = v;
          }
          config.env = env;
        }
        if (typeof entry.url === "string") config.url = entry.url;
        if (typeof entry.url === "string") {
          config.transport = entry.url.endsWith("/sse") ? "sse" : "http";
        }
        if (typeof entry.disabled === "boolean") config.disabled = entry.disabled;
        result[name] = config;
      }
      return result;
    } catch {
      return {};
    }
  }

  /**
   * Import servers from one source into a config layer. Existing servers with
   * the same name are replaced; others are preserved. Audited.
   */
  importFromSource(
    id: McpImportSource["id"],
    scope: McpConfigScope,
    names?: readonly string[],
  ): { imported: string[]; total: number } {
    const incoming = this.readImportSource(id);
    const selected =
      names && names.length > 0
        ? Object.fromEntries(Object.entries(incoming).filter(([name]) => names.includes(name)))
        : incoming;
    const target =
      scope === "project"
        ? readRawConfig(this.root, "project")
        : readRawConfig(this.userRoot, "user");
    Object.assign(rawServers(target), selected);
    writeConfig(scope === "project" ? this.root : this.userRoot, scope, target);
    audit(this.root, {
      server: id,
      action: "import",
      scope,
      names: Object.keys(selected),
    });
    this.cache = this.configured();
    return { imported: Object.keys(selected), total: Object.keys(selected).length };
  }

  /** Read one config layer as editable records. */
  readLayer(scope: McpConfigScope): Array<{ name: string; config: McpServerConfig }> {
    const root = scope === "project" ? this.root : this.userRoot;
    const record = readConfig(root, scope).config.mcpServers ?? {};
    return Object.entries(record).map(([name, config]) => ({ name, config }));
  }

  /**
   * Upsert one server into a config layer. `name` is the display key.
   */
  upsertServer(scope: McpConfigScope, name: string, config: McpServerConfig): McpConfig {
    const target =
      scope === "project"
        ? readRawConfig(this.root, "project")
        : readRawConfig(this.userRoot, "user");
    rawServers(target)[name] = config;
    const dir = scope === "project" ? this.root : this.userRoot;
    writeConfig(dir, scope, target);
    audit(this.root, { server: name, action: "upsert", scope });
    this.cache = this.configured();
    return readConfig(dir, scope).config;
  }

  /** Remove one server from a config layer. */
  removeServer(scope: McpConfigScope, name: string): boolean {
    const root = scope === "project" ? this.root : this.userRoot;
    const raw = readRawConfig(root, scope);
    const servers = rawServers(raw);
    // Raw lookup: even an invalid (skipped) entry can be removed this way.
    if (!(name in servers)) return false;
    delete servers[name];
    writeConfig(root, scope, raw);
    audit(this.root, { server: name, action: "remove", scope });
    this.cache = this.configured();
    return true;
  }

  /** Toggle the `disabled` flag on one server in a config layer. */
  setServerDisabled(scope: McpConfigScope, name: string, disabled: boolean): boolean {
    const root = scope === "project" ? this.root : this.userRoot;
    const raw = readRawConfig(root, scope);
    const servers = rawServers(raw);
    const server = servers[name];
    if (!isRecord(server)) return false;
    server.disabled = disabled;
    writeConfig(root, scope, raw);
    audit(this.root, { server: name, action: disabled ? "disable" : "enable", scope });
    this.cache = this.configured();
    return true;
  }

  /**
   * Entry-level config problems (skipped servers, wrong shapes) from both
   * scopes, read live so fixing the file clears them on the next refresh.
   * Surfaced in ToolsInfo for Settings; never throws.
   */
  warnings(): string[] {
    return mergedConfig(this.root, this.userRoot).warnings;
  }

  /** The merged config the manager actually connects to. */
  configured(): McpServerInfo[] {
    const { config } = mergedConfig(this.root, this.userRoot);
    return Object.entries(config.mcpServers ?? {}).map(([name, server]) => ({
      name,
      transport: transportFor(server),
      target: targetFor(server),
      status: server.disabled ? "disabled" : "configured",
      tools: [],
      error: null,
    }));
  }

  list(): McpServerInfo[] {
    return this.cache;
  }

  async refresh(): Promise<McpServerInfo[]> {
    const { config } = mergedConfig(this.root, this.userRoot);
    const entries = Object.entries(config.mcpServers ?? {});
    const results: McpServerInfo[] = [];
    for (const [name, server] of entries) {
      const base: McpServerInfo = {
        name,
        transport: transportFor(server),
        target: targetFor(server),
        status: server.disabled ? "disabled" : "configured",
        tools: [],
        error: null,
      };
      if (server.disabled) {
        results.push(base);
        continue;
      }
      try {
        const rawTools =
          base.transport === "stdio"
            ? await stdioToolsRaw(this.root, server)
            : await remoteToolsRaw(server);
        const tools = toolNames(rawTools);
        for (const [toolName, meta] of toolMetadata(rawTools)) {
          this.toolMeta.set(`${name}\u0000${toolName}`, meta);
        }
        results.push({ ...base, status: "ready", tools });
        audit(this.root, { server: name, action: "tools/list", tools });
      } catch (error) {
        results.push({
          ...base,
          status: "error",
          error: error instanceof Error ? error.message : String(error),
        });
        audit(this.root, {
          server: name,
          action: "tools/list",
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    this.cache = results;
    return results;
  }

  /**
   * Invoke one MCP tool. Enabling a server never requires approval, but every
   * call is audited with its server, tool and outcome. Arguments are passed
   * through unchanged as MCP `arguments`.
   */
  async call(
    serverName: string,
    toolName: string,
    args: Record<string, unknown> = {},
    timeoutMs = 30_000,
    signal?: AbortSignal,
  ): Promise<McpCallResult> {
    const config = mergedConfig(this.root, this.userRoot).config.mcpServers?.[serverName];
    if (!config) throw new Error(`Unknown MCP server: ${serverName}`);
    if (config.disabled) throw new Error(`MCP server is disabled: ${serverName}`);
    const started = Date.now();
    try {
      const result =
        transportFor(config) === "stdio"
          ? await stdioRequest(
              this.root,
              config,
              "tools/call",
              { name: toolName, arguments: args },
              timeoutMs,
              signal,
            )
          : await remoteRequest(
              config,
              "tools/call",
              { name: toolName, arguments: args },
              timeoutMs,
              signal,
            );
      const record =
        typeof result === "object" && result !== null
          ? (result as { isError?: unknown; content?: unknown })
          : null;
      const callResult: McpCallResult = {
        server: serverName,
        tool: toolName,
        isError: record?.isError === true,
        content: record?.content ?? result,
        durationMs: Date.now() - started,
      };
      audit(this.root, {
        server: serverName,
        action: "tools/call",
        tool: toolName,
        isError: callResult.isError,
        durationMs: callResult.durationMs,
      });
      return callResult;
    } catch (error) {
      audit(this.root, {
        server: serverName,
        action: "tools/call",
        tool: toolName,
        error: error instanceof Error ? error.message : String(error),
        durationMs: Date.now() - started,
      });
      throw error;
    }
  }

  /**
   * MCP tools as first-class agent tools, namespaced `mcp__server__tool`.
   * Descriptions and input schemas come from `tools/list`; a server in error
   * or disabled state contributes no tools. The returned call helpers audit
   * through `call()` and serialize MCP results to plain text for the model.
   */
  agentTools(signal?: AbortSignal): Array<{
    name: string;
    description: string;
    parameters: Record<string, unknown>;
    call: (args: Record<string, unknown>) => Promise<string>;
  }> {
    const tools: Array<{
      name: string;
      description: string;
      parameters: Record<string, unknown>;
      call: (args: Record<string, unknown>) => Promise<string>;
    }> = [];
    for (const server of this.cache) {
      if (server.status !== "ready") continue;
      for (const toolName of server.tools) {
        const meta = this.toolMeta.get(`${server.name}\u0000${toolName}`);
        tools.push({
          name: `mcp__${server.name}__${toolName}`,
          description:
            meta?.description?.slice(0, 800) || `MCP tool ${toolName} from server ${server.name}.`,
          parameters: meta?.inputSchema ?? { type: "object", properties: {} },
          call: async (args: Record<string, unknown>) => {
            // The operation's signal rides along so Stop kills an in-flight
            // MCP call instead of waiting out its 30s timeout.
            const result = await this.call(server.name, toolName, args, 30_000, signal);
            return mcpResultText(result);
          },
        });
      }
    }
    return tools;
  }
}

/** Serialize an MCP call result into model-readable text. */
function mcpResultText(result: McpCallResult): string {
  if (result.isError) {
    const detail = JSON.stringify(result.content).slice(0, 600);
    return `Error: ${detail}`;
  }
  const content = result.content;
  if (Array.isArray(content)) {
    const text = content
      .map((part) =>
        typeof part === "object" && part !== null && (part as { type?: unknown }).type === "text"
          ? (((part as { text?: unknown }).text as string | undefined) ?? "")
          : "",
      )
      .filter(Boolean)
      .join("\n");
    return text || JSON.stringify(content).slice(0, 2_000);
  }
  return JSON.stringify(content, null, 2).slice(0, 4_000);
}
