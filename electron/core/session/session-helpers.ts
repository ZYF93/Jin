import type { MessageKey } from "../../../shared/i18n";
import type { AgentStatus, ChatMessage, ScanStatus } from "../../../shared/ipc";
import type { WalRecord } from "../../../shared/ledger/types";
import { sanitizeAcceptanceReport } from "../../../shared/acceptance-report";
import { trimChatMessages } from "../../../shared/chat";
import { capReasoning, sanitizeToolEvents } from "../chat/tool-events";
import { parseHlc, type Hlc } from "../time/hlc";

/**
 * Pure helpers extracted from session.ts (E批 12): streaming preview,
 * stopped/cancelled message composition, chat.json cache parsing and
 * empty status factories. No behaviour change; session.ts re-exports the
 * public names so existing imports keep working.
 */

export function nowIso(): string {
  return new Date().toISOString();
}

export function unique<T>(items: readonly T[]): T[] {
  return [...new Set(items)];
}

/**
 * Pull a human-readable JSON string field out of a partially streamed JSON
 * document. Planner models emit `message` (or `goal`) before the ops array, so
 * the chat can show meaningful prose while the rest of the object is arriving.
 */
export function streamingPreview(raw: string, fields: readonly string[]): string {
  for (const field of fields) {
    const match = new RegExp(`"${field}"\\s*:\\s*"`).exec(raw);
    if (!match) continue;
    let index = match.index + match[0].length;
    let text = "";
    while (index < raw.length) {
      const char = raw[index] as string;
      if (char === '"') break;
      if (char !== "\\") {
        text += char;
        index += 1;
        continue;
      }
      const escape = raw[index + 1];
      if (escape === undefined) break;
      const simple: Record<string, string> = {
        '"': '"',
        "\\": "\\",
        "/": "/",
        b: "\b",
        f: "\f",
        n: "\n",
        r: "\r",
        t: "\t",
      };
      if (escape in simple) {
        text += simple[escape];
        index += 2;
        continue;
      }
      if (escape === "u") {
        const hex = raw.slice(index + 2, index + 6);
        if (hex.length < 4) break;
        text += String.fromCharCode(Number.parseInt(hex, 16) || 0);
        index += 6;
        continue;
      }
      text += escape;
      index += 2;
    }
    if (text.trim()) return text;
  }
  return "";
}

/**
 * Compose the message body for a turn the user stopped. Whatever the model had
 * already streamed is kept verbatim so stopping never throws away readable
 * work; the "stopped" marker is appended below it.
 */
export function stoppedMessage(partial: string | undefined, marker: string): string {
  const kept = partial?.trim() ?? "";
  return kept ? `${kept}\n\n${marker}` : marker;
}

/**
 * Message key for a cancellation that arrived after the file transaction
 * committed. It must never read as a plain "cancelled": the files already
 * landed, and whether a WAL implementation record exists decides what the
 * user needs to check next.
 */
export function committedCancellationKey(walRecorded: boolean): MessageKey {
  return walRecorded
    ? "session.implementationCommittedWalRecorded"
    : "session.implementationCommittedCancelled";
}

export function latestHlc(records: readonly WalRecord[]): Hlc | null {
  let best: Hlc | null = null;
  for (const record of records) {
    try {
      const hlc = parseHlc(record.hlc);
      if (!best || hlc.wall > best.wall || (hlc.wall === best.wall && hlc.counter > best.counter)) {
        best = hlc;
      }
    } catch {
      // A malformed record is reported by the WAL parser; ignore its clock here.
    }
  }
  return best;
}

export function emptyScanStatus(message: string): ScanStatus {
  return {
    phase: "idle",
    files: 0,
    symbols: 0,
    nodes: 0,
    edges: 0,
    message,
    updatedAt: null,
    semanticRetryPending: false,
    firstScanComplete: false,
  };
}

function isChatMessage(value: unknown): value is ChatMessage {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as ChatMessage).id === "string" &&
    typeof (value as ChatMessage).content === "string" &&
    ["user", "assistant", "system", "tool"].includes((value as ChatMessage).role)
  );
}

/**
 * Normalize a persisted message's structured turn data on load: legacy
 * messages have no toolEvents/reasoning and pass through untouched; new
 * fields are validated, re-capped and re-redacted so a hand-edited or
 * oversized chat.json cannot bloat state broadcasts. Invalid fields drop
 * instead of rejecting the whole message.
 */
function normalizeChatMessage(message: ChatMessage): ChatMessage {
  const normalized: ChatMessage = { ...message };
  const toolEvents = sanitizeToolEvents(message.toolEvents);
  if (toolEvents) normalized.toolEvents = toolEvents;
  else delete normalized.toolEvents;
  if (typeof message.reasoning === "string" && message.reasoning) {
    normalized.reasoning = capReasoning(message.reasoning);
  } else {
    delete normalized.reasoning;
  }
  if (
    typeof message.reasoningMs === "number" &&
    Number.isFinite(message.reasoningMs) &&
    message.reasoningMs >= 0
  ) {
    normalized.reasoningMs = Math.floor(message.reasoningMs);
  } else {
    delete normalized.reasoningMs;
  }
  // Legacy messages carry no mode (they are change turns); a hand-edited or
  // future mode value drops instead of rendering as a mode Jin does not know.
  if (message.mode !== "change" && message.mode !== "readonly") {
    delete normalized.mode;
  }
  // Structured acceptance report: malformed sub-entries drop inside the
  // sanitizer; a fundamentally malformed field drops whole and the message
  // degrades to its details text instead of being lost.
  const acceptanceReport = sanitizeAcceptanceReport(message.acceptanceReport);
  if (acceptanceReport) normalized.acceptanceReport = acceptanceReport;
  else delete normalized.acceptanceReport;
  return normalized;
}

export interface ChatCache {
  messages: ChatMessage[];
  /** Handoff summary of compacted older turns; persisted with the messages
   * so a restart keeps both (previously the summary was memory-only while
   * the compacted messages were already deleted on disk — both were lost). */
  conversationSummary: string;
  compactionCount: number;
  /**
   * Rejected-plan structure + rejection reason awaiting the next planning
   * turn (mid-change 13). Persisted with the chat so reject → restart →
   * re-describe still cannot regenerate the rejected plan verbatim;
   * cleared once a fresh proposal is produced.
   */
  pendingPlanFeedback: string;
  /** Cumulative older messages trimmed by the history cap. */
  chatTruncatedCount: number;
  /** True when chat.json existed but could not be parsed as a chat cache. */
  corrupt?: boolean;
  /** Backup file name when a corrupt chat.json was preserved. */
  corruptBackup?: string;
  /** True when preserving the corrupt original failed: never overwrite it. */
  corruptBackupFailed?: boolean;
  /** Damaged entries/fields dropped while parsing a readable chat.json. */
  shapeWarnings?: string[];
  /** Legacy data-URL images migrated to files during load. */
  migratedImages?: number;
}

/** Parse chat.json: current object format, or the legacy bare message array. */
export function parseChatCache(text: string): ChatCache {
  const empty: ChatCache = {
    messages: [],
    conversationSummary: "",
    compactionCount: 0,
    pendingPlanFeedback: "",
    chatTruncatedCount: 0,
  };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Corrupt is reported, never silently treated as an empty history:
    // loadChat backs the file up and tells the user.
    return { ...empty, corrupt: true };
  }
  const shapeWarnings: string[] = [];
  const collect = (rawMessages: unknown[]): ChatMessage[] => {
    const valid = rawMessages.filter(isChatMessage);
    const dropped = rawMessages.length - valid.length;
    if (dropped > 0) {
      shapeWarnings.push(
        `${dropped} invalid chat entr${dropped === 1 ? "y was" : "ies were"} dropped`,
      );
    }
    return valid.map(normalizeChatMessage);
  };
  if (Array.isArray(parsed)) {
    const trimmed = trimChatMessages(collect(parsed));
    return {
      ...empty,
      messages: trimmed.messages,
      chatTruncatedCount: trimmed.dropped,
      ...(shapeWarnings.length > 0 ? { shapeWarnings } : {}),
    };
  }
  if (typeof parsed !== "object" || parsed === null) return { ...empty, corrupt: true };
  const record = parsed as Record<string, unknown>;
  // An object without a messages array is not an empty history — it is a
  // damaged/foreign file, and treating it as empty would let the next
  // persist overwrite whatever it actually held.
  if (!Array.isArray(record.messages)) return { ...empty, corrupt: true };
  const trimmed = trimChatMessages(collect(record.messages));
  const stringField = (name: string): string => {
    const value = record[name];
    if (value === undefined) return "";
    if (typeof value === "string") return value;
    shapeWarnings.push(`${name} was not a string and was dropped`);
    return "";
  };
  const countField = (name: string): number => {
    const value = record[name];
    if (value === undefined) return 0;
    if (typeof value === "number" && Number.isFinite(value) && value > 0) {
      return Math.floor(value);
    }
    if (value !== 0) shapeWarnings.push(`${name} was not a non-negative number and was dropped`);
    return 0;
  };
  const conversationSummary = stringField("conversationSummary");
  const pendingPlanFeedback = stringField("pendingPlanFeedback");
  const compactionCount = countField("compactionCount");
  const chatTruncatedCount = countField("chatTruncatedCount") + trimmed.dropped;
  return {
    messages: trimmed.messages,
    chatTruncatedCount,
    conversationSummary,
    compactionCount,
    pendingPlanFeedback,
    ...(shapeWarnings.length > 0 ? { shapeWarnings } : {}),
  };
}

export function emptyAgentStatus(message: string): AgentStatus {
  return { phase: "idle", message };
}
