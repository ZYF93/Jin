import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { backupCorruptFileOnce } from "../corrupt-backup";
import { commandInvocation } from "./shell";

const execFileAsync = promisify(execFile);

export type HookEvent = "preToolUse" | "postToolUse" | "beforeImplement";

export interface HookRule {
  event: HookEvent;
  /** Regex matched against the tool name; empty means every tool. */
  matcher: string;
  command: string;
  /** Arguments passed without a shell, so `node` + `["script.js"]` works on Windows too. */
  args?: string[];
  /** Blocks the tool when the command exits non-zero (preToolUse only). */
  blockOnError?: boolean;
}

export interface HooksConfig {
  hooks: HookRule[];
}

const HOOK_EVENTS: ReadonlySet<HookEvent> = new Set([
  "preToolUse",
  "postToolUse",
  "beforeImplement",
]);

export interface HooksConfigState {
  hooks: HookRule[];
  /**
   * Non-null when hooks.json exists but could not be fully used (corrupt
   * JSON, wrong shape, or malformed entries). Hooks can be a safety gate,
   * so this state fails closed: pre-tool / before-implement calls block
   * with this message instead of silently running ungated.
   */
  error: string | null;
  /** Backup file name when the corrupt original was preserved. */
  backup: string | null;
}

/** Parse `.jin/hooks.json`, reporting damage instead of silently emptying. */
export function parseHooksConfigDetailed(text: string): HooksConfigState {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch (error) {
    return {
      hooks: [],
      error: `hooks.json is corrupt: invalid JSON (${error instanceof Error ? error.message : String(error)})`,
      backup: null,
    };
  }
  const list =
    typeof parsed === "object" && parsed !== null
      ? (parsed as { hooks?: unknown }).hooks
      : undefined;
  if (!Array.isArray(list)) {
    return {
      hooks: [],
      error: 'hooks.json is corrupt: the top level must be an object with a "hooks" array',
      backup: null,
    };
  }
  const hooks: HookRule[] = [];
  let dropped = 0;
  for (const entry of list) {
    if (typeof entry !== "object" || entry === null) {
      dropped += 1;
      continue;
    }
    const record = entry as Record<string, unknown>;
    const event = record.event;
    const command = record.command;
    if (typeof event !== "string" || !HOOK_EVENTS.has(event as HookEvent)) {
      dropped += 1;
      continue;
    }
    if (typeof command !== "string" || !command.trim()) {
      dropped += 1;
      continue;
    }
    const args =
      Array.isArray(record.args) && record.args.every((arg) => typeof arg === "string")
        ? (record.args as string[]).slice(0, 64).map((arg) => arg.slice(0, 4_000))
        : undefined;
    if (record.args !== undefined && args === undefined) {
      dropped += 1;
      continue;
    }
    hooks.push({
      event: event as HookEvent,
      matcher: typeof record.matcher === "string" ? record.matcher : "",
      command: command.slice(0, 4_000),
      ...(args ? { args } : {}),
      ...(typeof record.blockOnError === "boolean" ? { blockOnError: record.blockOnError } : {}),
    });
  }
  return {
    hooks,
    error:
      dropped > 0
        ? `hooks.json contained ${dropped} malformed hook entr${dropped === 1 ? "y" : "ies"} that were ignored`
        : null,
    backup: null,
  };
}

/** Parse `.jin/hooks.json`. Missing or malformed files yield an empty config. */
export function parseHooksConfig(text: string): HooksConfig {
  return { hooks: parseHooksConfigDetailed(text).hooks };
}

/**
 * Load `.jin/hooks.json` with health. A missing file is an empty config; a
 * corrupt one is backed up (once per distinct content — this runs around
 * every tool call) and reported, never silently treated as "no hooks".
 */
export function loadHooksState(root: string): HooksConfigState {
  const path = join(root, ".jin", "hooks.json");
  if (!existsSync(path)) return { hooks: [], error: null, backup: null };
  let text: string;
  try {
    if (!statSync(path).isFile()) {
      return {
        hooks: [],
        error: "hooks.json is corrupt: it must be a file but is a directory or special file",
        backup: null,
      };
    }
    text = readFileSync(path, "utf8");
  } catch (error) {
    return {
      hooks: [],
      error: `hooks.json could not be read (${error instanceof Error ? error.message : String(error)})`,
      backup: null,
    };
  }
  const state = parseHooksConfigDetailed(text);
  if (!state.error) return state;
  let backup: string | null = null;
  try {
    backup = backupCorruptFileOnce(path, text);
  } catch {
    backup = null;
  }
  return {
    ...state,
    backup,
    error:
      `${state.error}. ` +
      (backup
        ? `The original was backed up to ${backup}; `
        : "Backing it up failed, so the original is being kept untouched; ") +
      `fix .jin/hooks.json to re-enable hooks. Tool calls are blocked until then ` +
      `(fail-closed: a safety hook must never silently stop applying).`,
  };
}

export function loadHooksConfig(root: string): HooksConfig {
  return { hooks: loadHooksState(root).hooks };
}

export interface HookRunOptions {
  root: string;
  event: HookEvent;
  tool?: string;
  args?: Record<string, unknown>;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface HookRunResult {
  /** Commands that were executed, in order. */
  ran: string[];
  blocked: boolean;
  message: string;
  /** Corrupt-hooks warning (post-tool runs surface it without blocking). */
  warning?: string;
}

/**
 * Run the hooks registered for an event. Pre-tool hooks can veto a call by
 * exiting non-zero; post-tool hooks are informational and never block.
 *
 * Cancellation: `signal` is handed to the hook child process, so Stop kills
 * a running hook immediately instead of waiting out its 10s timeout (pre +
 * post hooks run serially around every tool, so an unkillable hook pair
 * could park a cancelled implementation for 20s per tool). An aborted run
 * reports blocked with a cancellation message and runs no further hooks.
 */
export async function runHooks(options: HookRunOptions): Promise<HookRunResult> {
  const state = loadHooksState(options.root);
  if (state.error) {
    // Fail closed: a corrupt hooks file may have disabled a safety gate, so
    // pre-tool / before-implement work blocks with the reason. Post-tool
    // hooks are informational and the tool already ran, so they only warn.
    if (options.event === "postToolUse") {
      return { ran: [], blocked: false, message: state.error, warning: state.error };
    }
    return { ran: [], blocked: true, message: state.error, warning: state.error };
  }
  const config: HooksConfig = { hooks: state.hooks };
  const matches = config.hooks.filter((hook) => {
    if (hook.event !== options.event) return false;
    if (!hook.matcher.trim()) return true;
    if (!options.tool) return false;
    try {
      return new RegExp(hook.matcher).test(options.tool);
    } catch {
      return false;
    }
  });
  const ran: string[] = [];
  for (const hook of matches) {
    if (options.signal?.aborted) {
      return { ran, blocked: true, message: "Cancelled" };
    }
    const args = JSON.stringify(options.args ?? {}).slice(0, 4_000);
    try {
      const hookEnv = {
        ...process.env,
        JIN_HOOK_EVENT: options.event,
        JIN_TOOL: options.tool ?? "",
        JIN_TOOL_ARGS: args,
      };
      // npm.cmd/npx/pnpm hooks cannot execFile directly on Windows
      // (EINVAL/ENOENT) and a preToolUse hook would then block every
      // tool; route through the same PATHEXT/batch resolution.
      const invocation = commandInvocation(
        hook.command,
        hook.args ?? [],
        process.platform,
        process.env.ComSpec,
        hookEnv,
        undefined,
        options.root,
      );
      await execFileAsync(invocation.executable, invocation.args, {
        cwd: options.root,
        timeout: options.timeoutMs ?? 10_000,
        maxBuffer: 1024 * 1024,
        // Killing the hook process on abort is the whole point: without the
        // signal the serial pre/post wait ran to its timeout after Stop.
        signal: options.signal,
        env: hookEnv,
        windowsHide: true,
        windowsVerbatimArguments: invocation.windowsVerbatimArguments,
      });
      ran.push(hook.command);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      ran.push(hook.command);
      if (options.signal?.aborted) {
        return { ran, blocked: true, message: "Cancelled" };
      }
      if (hook.blockOnError !== false && options.event === "preToolUse") {
        return { ran, blocked: true, message: `Hook blocked ${options.tool ?? "tool"}: ${detail}` };
      }
    }
  }
  return { ran, blocked: false, message: "" };
}

export interface CustomCommand {
  name: string;
  description: string;
  body: string;
}

/** Load `.jin/commands/*.md` slash commands. `$ARGUMENTS` is replaced by Jin. */
export function loadCustomCommands(root: string): CustomCommand[] {
  const dir = join(root, ".jin", "commands");
  if (!existsSync(dir)) return [];
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  const commands: CustomCommand[] = [];
  for (const file of entries) {
    if (!file.endsWith(".md")) continue;
    const path = join(dir, file);
    try {
      if (!statSync(path).isFile()) continue;
      const text = readFileSync(path, "utf8");
      const front = /^---\n([\s\S]*?)\n---\n?/.exec(text);
      let description = "";
      let body = text;
      if (front) {
        for (const line of front[1].split("\n")) {
          const match = /^description:\s*(.+)$/.exec(line);
          if (match?.[1]) description = match[1].trim();
        }
        body = text.slice(front[0].length);
      }
      commands.push({ name: basename(file, ".md"), description, body: body.trim() });
    } catch {
      continue;
    }
  }
  return commands.sort((a, b) => a.name.localeCompare(b.name));
}

/** Replace `$ARGUMENTS` (and `$1`, `$2`) placeholders in a command body. */
export function expandArguments(body: string, args: string): string {
  const parts = args.trim() ? args.trim().split(/\s+/) : [];
  return body
    .replace(/\$ARGUMENTS/g, args)
    .replace(/\$(\d+)/g, (_match, index: string) => parts[Number(index) - 1] ?? "");
}
