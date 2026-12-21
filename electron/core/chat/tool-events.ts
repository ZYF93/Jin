import type { ChatToolEvent } from "../../../shared/ipc";

/**
 * Structured tool-event data layer for the chat timeline.
 *
 * The Eko callback used to clip tool arguments/results to one-line previews
 * at the source, so the UI could never expand a call. This module is the
 * single policy point for what full detail may travel to the renderer and
 * to disk: secret-shaped text is redacted, every field is byte-capped
 * (head+tail kept, truncation marked), start/result pairs become one
 * ChatToolEvent card, and a per-message total cap keeps chat.json and
 * AppState broadcasts bounded.
 */

/** Cap for the redacted JSON of full tool arguments (raw-record layer). */
export const MAX_ARGS_JSON_BYTES = 8 * 1024;
/** Cap for one tool result text (diff / terminal output / error). */
export const MAX_RESULT_TEXT_BYTES = 32 * 1024;
/** Cap for the reasoning text kept on the stream and the final message. */
export const MAX_REASONING_BYTES = 32 * 1024;
/** Tool events kept per task (stream); oldest completed drop first. */
export const MAX_TOOL_EVENTS_PER_TASK = 200;
/**
 * Total byte budget for one message's toolEvents (argsJson + resultText).
 * 200 events at the per-field caps could otherwise reach megabytes in
 * chat.json and in every state broadcast; over budget, the oldest result
 * texts are truncated first (marked), never silently dropped whole.
 */
export const MAX_TOOL_EVENTS_TOTAL_BYTES = 512 * 1024;

const REDACTED = "[redacted]";

/**
 * One tool call / result / error observation from the agent runtime.
 * `detail` is the legacy one-line preview (activity feed compatibility);
 * `params`/`result` carry the full payload for the structured card.
 * Entries without a phase are plain activity rows (todo, repair notice)
 * and never become tool events.
 */
export interface ToolActivityInput {
  tool: string;
  detail: string;
  isError?: boolean;
  phase?: "start" | "result" | "error";
  /** Full tool arguments (phase "start"). */
  params?: unknown;
  /** Full tool result, or the error message text (phase "result"/"error"). */
  result?: unknown;
  /** Worker lane label when parallel workers run (e.g. "[1/3] title"). */
  worker?: string;
}

/** UTF-8 byte length without allocating an encoded copy per check. */
export function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
  }
  return bytes;
}

/** Longest prefix of `text` fitting in `maxBytes` UTF-8 bytes. */
function headByBytes(text: string, maxBytes: number): string {
  let bytes = 0;
  let end = 0;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    const size = code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
    if (bytes + size > maxBytes) break;
    bytes += size;
    end += char.length;
  }
  return text.slice(0, end);
}

/** Longest suffix of `text` fitting in `maxBytes` UTF-8 bytes. */
function tailByBytes(text: string, maxBytes: number): string {
  const chars = Array.from(text);
  let bytes = 0;
  let start = chars.length;
  while (start > 0) {
    const char = chars[start - 1] as string;
    const code = char.codePointAt(0) ?? 0;
    const size = code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
    if (bytes + size > maxBytes) break;
    bytes += size;
    start -= 1;
  }
  return chars.slice(start).join("");
}

export interface CappedText {
  text: string;
  truncated: boolean;
}

/**
 * Cap text to a byte budget keeping head (60%) and tail (40%) — the start
 * of a diff/command and the end of terminal output / an error are the
 * parts worth keeping. The marker states how much was omitted.
 */
export function capText(text: string, maxBytes: number): CappedText {
  const total = utf8ByteLength(text);
  if (total <= maxBytes) return { text, truncated: false };
  const marker = `\n… [truncated ${total} bytes total] …\n`;
  const budget = Math.max(0, maxBytes - utf8ByteLength(marker));
  const head = headByBytes(text, Math.floor(budget * 0.6));
  const tail = tailByBytes(text, budget - utf8ByteLength(head));
  return { text: `${head}${marker}${tail}`, truncated: true };
}

/** Cap reasoning text (head+tail, 32KB) for stream and persisted message. */
export function capReasoning(text: string): string {
  return capText(text, MAX_REASONING_BYTES).text;
}

const SECRET_PATTERNS: Array<{ pattern: RegExp; replace: string }> = [
  // PEM private key blocks, whole block.
  {
    pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    replace: REDACTED,
  },
  // Provider API keys: sk-…, sk-ant-…, sk-proj-… (also inside commands).
  { pattern: /\bsk-[A-Za-z0-9_-]{8,}\b/g, replace: REDACTED },
  // GitHub / Slack / Google / AWS key shapes.
  { pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, replace: REDACTED },
  { pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, replace: REDACTED },
  { pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, replace: REDACTED },
  { pattern: /\bAIza[A-Za-z0-9_-]{20,}\b/g, replace: REDACTED },
  { pattern: /\bAKIA[0-9A-Z]{16}\b/g, replace: REDACTED },
  // JWTs.
  {
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    replace: REDACTED,
  },
  // Authorization: Bearer/Basic <token> and bare Bearer <token>.
  { pattern: /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, replace: `$1 ${REDACTED}` },
  // URL credentials: scheme://user:password@host
  { pattern: /(\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:)[^\s/@]+(@)/gi, replace: `$1${REDACTED}$2` },
];

/**
 * key=value / "key": "value" assignments for secret-named keys. Quoted
 * values always redact; bare values must look secret-shaped (long, or
 * mixed letters+digits) so ordinary code like `token = response.token`
 * or `password = readPassword()` survives in diffs.
 */
const SECRET_ASSIGNMENT =
  /(["']?\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|id[_-]?token|token|password|passwd|client[_-]?secret|secret|authorization|credential)s?\b["']?\s*[:=]\s*)("[^"\n]*"|'[^'\n]*'|[A-Za-z0-9._~+/=-]{8,})/gi;

function redactAssignments(text: string): string {
  return text.replace(SECRET_ASSIGNMENT, (match, prefix: string, value: string) => {
    const quoted = value.startsWith('"') || value.startsWith("'");
    if (quoted) {
      const inner = value.slice(1, -1);
      if (!inner || inner === REDACTED) return match;
      return `${prefix}${value[0]}${REDACTED}${value[0]}`;
    }
    const secretShaped =
      value.length >= 16 || (/[A-Za-z]/.test(value) && /[0-9]/.test(value) && value.length >= 10);
    return secretShaped ? `${prefix}${REDACTED}` : match;
  });
}

/**
 * Redact secret-shaped substrings from free text (shell commands, terminal
 * output, error messages, file content in results). Shape-based only: a
 * bare high-entropy string with no key name or known prefix is not caught,
 * which is why args also get key-based redaction before stringifying.
 */
export function redactSecrets(text: string): string {
  let out = text;
  for (const { pattern, replace } of SECRET_PATTERNS) {
    out = out.replace(pattern, replace);
  }
  return redactAssignments(out);
}

const SECRET_KEY =
  /api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|token|password|passwd|secret|authorization|credential|private[_-]?key/i;

/** Deep-copy a value with secret-named keys' values replaced. */
function redactValue(value: unknown, depth: number): unknown {
  if (depth > 6) return "[…]";
  if (Array.isArray(value)) return value.map((item) => redactValue(item, depth + 1));
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      out[key] =
        SECRET_KEY.test(key) && (typeof entry === "string" || typeof entry === "number")
          ? REDACTED
          : redactValue(entry, depth + 1);
    }
    return out;
  }
  if (typeof value === "string") return redactSecrets(value);
  return value;
}

/**
 * Redacted, capped JSON of full tool arguments for the raw-record layer.
 * Undefined when there are no arguments worth showing.
 */
export function argsToJson(params: unknown): string | undefined {
  if (params === undefined || params === null) return undefined;
  if (
    typeof params === "object" &&
    !Array.isArray(params) &&
    Object.keys(params as Record<string, unknown>).length === 0
  ) {
    return undefined;
  }
  let json: string;
  try {
    json = JSON.stringify(redactValue(params, 0), null, 2) ?? "";
  } catch {
    json = "[unserializable arguments]";
  }
  if (!json) return undefined;
  return capText(redactSecrets(json), MAX_ARGS_JSON_BYTES).text;
}

/** Plain text of a tool result: string, MCP-style content parts, or JSON. */
export function extractResultText(result: unknown): string {
  if (result === undefined || result === null) return "";
  if (typeof result === "string") return result;
  if (result instanceof Error) return result.message;
  if (typeof result === "object") {
    const record = result as { content?: unknown; text?: unknown; message?: unknown };
    if (Array.isArray(record.content)) {
      const parts = record.content
        .map((part) =>
          part !== null &&
          typeof part === "object" &&
          typeof (part as { text?: unknown }).text === "string"
            ? (part as { text: string }).text
            : "",
        )
        .filter(Boolean);
      if (parts.length > 0) return parts.join("\n");
    }
    if (typeof record.content === "string") return record.content;
    if (typeof record.text === "string") return record.text;
    try {
      return JSON.stringify(result, null, 2) ?? "";
    } catch {
      return "[unserializable result]";
    }
  }
  return typeof result === "number" || typeof result === "boolean" || typeof result === "bigint"
    ? String(result)
    : "";
}

/**
 * Human-readable error category key for the card header. Keys are stable
 * identifiers the UI maps to copy; classification is keyword-based over
 * the (already extracted) error text, most specific first.
 */
export function classifyToolError(tool: string, text: string): string {
  const haystack = `${tool}\n${text}`.toLowerCase();
  if (/cancel|abort|interrupted by user/.test(haystack)) return "cancelled";
  if (
    /out of scope|not in (the )?approved|approved write scope|whitelist|outside the (approved|allowed)/.test(
      haystack,
    )
  ) {
    return "scope";
  }
  if (/constraint|hook (blocked|vetoed|rejected)|blocked by (a )?hook/.test(haystack)) {
    return "constraint";
  }
  if (/timed out|timeout|etimedout|deadline exceeded/.test(haystack)) return "timeout";
  if (
    /rate limit|too many requests|\b429\b|invalid api key|unauthorized|\b401\b|\b403\b|provider|upstream|overloaded|\b50[0-9]\b/.test(
      haystack,
    )
  ) {
    return "provider";
  }
  if (/enoent|no such file|not found|does not exist/.test(haystack)) return "not-found";
  if (/eacces|eperm|permission denied|access denied|read-only/.test(haystack)) {
    return "permission";
  }
  if (/invalid (argument|parameter|input|json|schema)|validation|required/.test(haystack)) {
    return "validation";
  }
  return "unknown";
}

function eventBytes(event: ChatToolEvent): number {
  return (
    utf8ByteLength(event.argsPreview) +
    utf8ByteLength(event.argsJson ?? "") +
    utf8ByteLength(event.resultText ?? "")
  );
}

/**
 * Enforce the per-message total budget by truncating the oldest result
 * texts first (head kept, truncation marked). Events themselves are never
 * dropped here — the card list stays complete, only bulky payloads shrink.
 */
export function capToolEventsTotal(
  events: readonly ChatToolEvent[],
  maxBytes: number = MAX_TOOL_EVENTS_TOTAL_BYTES,
): ChatToolEvent[] {
  let total = events.reduce((sum, event) => sum + eventBytes(event), 0);
  if (total <= maxBytes) return [...events];
  const out = events.map((event) => ({ ...event }));
  for (const event of out) {
    if (total <= maxBytes) break;
    const result = event.resultText ?? "";
    const resultBytes = utf8ByteLength(result);
    if (resultBytes <= 256) continue;
    const keep = Math.max(256, resultBytes - (total - maxBytes));
    const capped = capText(result, keep);
    total -= resultBytes - utf8ByteLength(capped.text);
    event.resultText = capped.text;
    event.resultTruncated = true;
  }
  // Still over (argsJson alone): shrink oldest argsJson the same way.
  for (const event of out) {
    if (total <= maxBytes) break;
    const args = event.argsJson ?? "";
    const argsBytes = utf8ByteLength(args);
    if (argsBytes <= 256) continue;
    const keep = Math.max(256, argsBytes - (total - maxBytes));
    const capped = capText(args, keep);
    total -= argsBytes - utf8ByteLength(capped.text);
    event.argsJson = capped.text;
  }
  return out;
}

/** Drop oldest events past the per-task cap, completed ones first. */
function capEventCount(events: ChatToolEvent[]): ChatToolEvent[] {
  let out = events;
  while (out.length > MAX_TOOL_EVENTS_PER_TASK) {
    const completed = out.findIndex((event) => event.status !== "running");
    out = out.filter((_, index) => index !== (completed >= 0 ? completed : 0));
  }
  return out;
}

/**
 * Fold one runtime observation into the task's tool events. Start/result
 * pair FIFO per (worker, tool): parallel workers never steal each other's
 * results, and repeated calls to the same tool complete in call order.
 * A result with no matching start (stream began mid-run, start dropped by
 * the cap) becomes a standalone completed card rather than vanishing.
 */
export function applyToolActivity(
  events: readonly ChatToolEvent[],
  entry: ToolActivityInput,
  now: Date,
  makeId: () => string,
): ChatToolEvent[] {
  if (!entry.phase) return [...events];
  const at = now.toISOString();
  const tool = entry.tool.slice(0, 60);
  const worker = entry.worker?.slice(0, 120) || undefined;
  let out = events.map((event) => ({ ...event }));

  if (entry.phase === "start") {
    const argsJson = argsToJson(entry.params);
    out.push({
      id: makeId(),
      tool,
      ...(worker ? { worker } : {}),
      status: "running",
      argsPreview: redactSecrets(entry.detail).slice(0, 300),
      ...(argsJson !== undefined ? { argsJson } : {}),
      startedAt: at,
    });
    return capToolEventsTotal(capEventCount(out));
  }

  const rawText = extractResultText(entry.result) || entry.detail;
  const capped = capText(redactSecrets(rawText), MAX_RESULT_TEXT_BYTES);
  const isError = entry.phase === "error" || entry.isError === true;

  if (entry.phase === "error") {
    out.push({
      id: makeId(),
      tool,
      ...(worker ? { worker } : {}),
      status: "error",
      argsPreview: redactSecrets(entry.detail).slice(0, 300),
      resultText: capped.text,
      ...(capped.truncated ? { resultTruncated: true } : {}),
      isError: true,
      errorCategory: classifyToolError(tool, rawText),
      startedAt: at,
      endedAt: at,
      durationMs: 0,
    });
    return capToolEventsTotal(capEventCount(out));
  }

  const runningIndex = out.findIndex(
    (event) =>
      event.status === "running" && event.tool === tool && (event.worker ?? undefined) === worker,
  );
  if (runningIndex >= 0) {
    const event = out[runningIndex] as ChatToolEvent;
    event.status = isError ? "error" : "success";
    event.resultText = capped.text;
    if (capped.truncated) event.resultTruncated = true;
    if (isError) {
      event.isError = true;
      event.errorCategory = classifyToolError(tool, rawText);
    }
    event.endedAt = at;
    event.durationMs = Math.max(0, now.getTime() - Date.parse(event.startedAt));
  } else {
    out.push({
      id: makeId(),
      tool,
      ...(worker ? { worker } : {}),
      status: isError ? "error" : "success",
      argsPreview: "",
      resultText: capped.text,
      ...(capped.truncated ? { resultTruncated: true } : {}),
      ...(isError ? { isError: true, errorCategory: classifyToolError(tool, rawText) } : {}),
      startedAt: at,
      endedAt: at,
    });
  }
  return capToolEventsTotal(capEventCount(out));
}

/**
 * Settle events for persistence on the assistant message: a call still
 * running when the turn ends (cancel, failure elsewhere, runtime quirk)
 * must not spin forever in history — it closes as error/interrupted with
 * no fabricated result text. Total budget enforced for chat.json volume.
 */
export function finalizeToolEvents(events: readonly ChatToolEvent[], now: Date): ChatToolEvent[] {
  const at = now.toISOString();
  const settled = events.map((event) =>
    event.status === "running"
      ? {
          ...event,
          status: "error" as const,
          isError: true,
          errorCategory: "interrupted",
          endedAt: at,
          durationMs: Math.max(0, now.getTime() - Date.parse(event.startedAt)),
        }
      : { ...event },
  );
  return capToolEventsTotal(settled);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function sanitizeToolEvent(value: unknown): ChatToolEvent | null {
  if (!isRecord(value)) return null;
  if (typeof value.id !== "string" || !value.id) return null;
  if (typeof value.tool !== "string" || !value.tool) return null;
  if (value.status !== "running" && value.status !== "success" && value.status !== "error") {
    return null;
  }
  if (typeof value.startedAt !== "string" || !value.startedAt) return null;
  const cappedResult =
    typeof value.resultText === "string"
      ? capText(redactSecrets(value.resultText), MAX_RESULT_TEXT_BYTES)
      : undefined;
  return {
    id: value.id.slice(0, 64),
    tool: value.tool.slice(0, 60),
    ...(typeof value.worker === "string" && value.worker
      ? { worker: value.worker.slice(0, 120) }
      : {}),
    status: value.status,
    argsPreview:
      typeof value.argsPreview === "string" ? redactSecrets(value.argsPreview).slice(0, 300) : "",
    ...(typeof value.argsJson === "string" && value.argsJson
      ? { argsJson: capText(redactSecrets(value.argsJson), MAX_ARGS_JSON_BYTES).text }
      : {}),
    ...(cappedResult ? { resultText: cappedResult.text } : {}),
    ...(value.resultTruncated === true || cappedResult?.truncated ? { resultTruncated: true } : {}),
    ...(value.isError === true ? { isError: true } : {}),
    ...(typeof value.errorCategory === "string" && value.errorCategory
      ? { errorCategory: value.errorCategory.slice(0, 40) }
      : {}),
    startedAt: value.startedAt.slice(0, 40),
    ...(typeof value.endedAt === "string" && value.endedAt
      ? { endedAt: value.endedAt.slice(0, 40) }
      : {}),
    ...(typeof value.durationMs === "number" &&
    Number.isFinite(value.durationMs) &&
    value.durationMs >= 0
      ? { durationMs: Math.floor(value.durationMs) }
      : {}),
  };
}

/**
 * Validate toolEvents read back from disk (or handed to addMessage):
 * malformed entries drop, fields re-capped and re-redacted, count and
 * total budgets enforced. Undefined when nothing usable remains, so
 * legacy messages simply have no field.
 */
export function sanitizeToolEvents(value: unknown): ChatToolEvent[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const events = value
    .map(sanitizeToolEvent)
    .filter((event): event is ChatToolEvent => event !== null);
  if (events.length === 0) return undefined;
  return capToolEventsTotal(capEventCount(events));
}
