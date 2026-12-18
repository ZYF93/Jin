import { ProviderError, completeText, type ProviderConfig } from "../agent/provider";
import {
  compactionThresholdTokens,
  estimateMessagesTokens,
  estimateTokens,
} from "../../../shared/context-budget";

// Token estimation and the compaction threshold live in shared/context-budget
// so the renderer usage bar and this backend trigger use one口径.
export { estimateMessagesTokens, estimateTokens };

export interface CompactableMessage {
  /** Chat message id, when known: compaction deletes by id, never by content. */
  id?: string;
  role: string;
  content: string;
}

export interface CompactionPolicy {
  /** Model context window in tokens. */
  contextWindow: number;
  /** Fraction of the context window Jin is allowed to fill. */
  ratio: number;
  /** Recent turns kept verbatim (a turn is a user message plus replies). */
  keepTurns: number;
}

export const DEFAULT_COMPACTION_POLICY: CompactionPolicy = {
  contextWindow: 128_000,
  ratio: 0.8,
  keepTurns: 8,
};

/**
 * Conversation budget. The architecture snapshot, skills and AGENTS.md consume
 * a large, fixed share of the window, so compaction starts well before the raw
 * model limit: at 45% of the usable budget.
 */
export function compactionThreshold(policy: CompactionPolicy): number {
  return compactionThresholdTokens(policy.contextWindow, policy.ratio);
}

/** True when the recent history alone has outgrown the conversation budget. */
export function shouldCompact(
  messages: readonly CompactableMessage[],
  policy: CompactionPolicy,
): boolean {
  return estimateMessagesTokens(messages) > compactionThreshold(policy);
}

/**
 * Split messages into the part to summarize and the recent turns to keep. A
 * turn boundary is a user message; summaries always start at one so the kept
 * history reads as a coherent conversation.
 */
export function splitForCompaction<T extends CompactableMessage>(
  messages: readonly T[],
  keepTurns: number,
): { older: T[]; recent: T[] } {
  if (messages.length === 0) return { older: [], recent: [] };
  const keep = Math.max(1, keepTurns);
  let userTurns = 0;
  let cut = messages.length;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.role !== "user") continue;
    userTurns += 1;
    if (userTurns >= keep) {
      cut = index;
      break;
    }
  }
  return { older: messages.slice(0, cut), recent: messages.slice(cut) };
}

const SUMMARY_INSTRUCTIONS = `You are compacting a coding-assistant conversation so it fits a smaller context window.
Write a factual handoff summary for the next turn. Use these exact sections, in this order, and nothing else:

## Goal
What the user is trying to achieve, in 1-3 sentences.

## Decisions
Decisions, constraints and conventions agreed so far (one per line, newest last). Include explicit user preferences.

## Work completed
Files created or changed, commands run, and their outcomes.

## Open questions
Unresolved problems, failing tests, or choices the user must still make.

## Next steps
What the assistant was about to do next.

Keep every concrete detail (paths, symbols, commands, numbers). Omit pleasantries and repetition. Do not invent facts.`;

/**
 * Transcript handed to the summarizer. A second compaction must include the
 * previous handoff summary as input: summarizing only the newly-older turns
 * and overwriting the old summary silently loses the earliest decisions.
 */
export function buildSummaryTranscript(
  older: readonly CompactableMessage[],
  previousSummary = "",
): string {
  const transcript = older
    .map((message) => `${message.role === "user" ? "User" : "Assistant"}: ${message.content}`)
    .join("\n\n");
  const previous = previousSummary.trim();
  if (!previous) return transcript;
  return [
    "Previous handoff summary (from an earlier compaction — preserve every decision, constraint and open question in it, merging in the newer turns below; do not drop the earliest decisions):",
    previous,
    "Newer conversation turns to fold into the summary:",
    transcript,
  ].join("\n\n");
}

/** Ask the model to summarize the older half of a conversation. */
export async function summarizeConversation(
  config: ProviderConfig,
  older: readonly CompactableMessage[],
  options: { signal?: AbortSignal; phase?: string; previousSummary?: string } = {},
): Promise<string> {
  const transcript = buildSummaryTranscript(older, options.previousSummary);
  return completeText(config, SUMMARY_INSTRUCTIONS, transcript, {
    temperature: 0.1,
    maxTokens: 2_000,
    signal: options.signal,
    phase: options.phase ?? "compact",
    timeoutMs: 90_000,
  });
}

/** Render the stored summary for injection into planner prompts. */
export function summaryPrompt(summary: string): string {
  return summary.trim()
    ? `Earlier conversation, compacted to a handoff summary:\n${summary.trim()}`
    : "";
}

export type CompactionMode = "trim" | "llm" | "auto";

/**
 * Local, model-free reduction of the older half of a conversation. Used when
 * the context is over budget but the model cannot (or should not) be trusted
 * to write a summary — e.g. no provider key, offline, or the user prefers
 * determinism. It keeps: user requests verbatim, proposal conclusions, and a
 * clipped assistant tail; it drops the long assistant reasoning/tool chatter
 * in between.
 */
export function trimConversation(
  older: readonly CompactableMessage[],
  options?: { maxTurns?: number; assistantTailChars?: number },
): string {
  const maxTurns = Math.max(2, Math.min(100, options?.maxTurns ?? 40));
  const tail = Math.max(0, Math.min(8_000, options?.assistantTailChars ?? 900));
  const userLines: string[] = [];
  const assistantLines: string[] = [];
  for (const message of older) {
    const content = message.content.trim();
    if (!content) continue;
    if (message.role === "user") {
      userLines.push(content);
    } else {
      // Keep only the tail of each assistant turn: that is where the result
      // and decision live; the head is tool chatter / reasoning.
      const clipped = content.length > tail ? `…${content.slice(-tail)}` : content;
      assistantLines.push(clipped);
    }
  }
  const trimmedUser = userLines.slice(-maxTurns);
  const droppedUser = userLines.length - trimmedUser.length;
  const parts: string[] = [
    `Earlier conversation, locally trimmed (no model summary): ${older.length} messages reduced to ${trimmedUser.length} user turns and ${assistantLines.length} clipped assistant notes.`,
  ];
  if (droppedUser > 0) parts.push(`${droppedUser} older user turns were dropped.`);
  if (trimmedUser.length > 0)
    parts.push("User requests (newest last):", ...trimmedUser.map((line) => `- ${line}`));
  if (assistantLines.length > 0)
    parts.push(
      "Assistant notes (tails only, in order):",
      ...assistantLines.map((line) => `- ${line}`),
    );
  return parts.join("\n");
}

/**
 * Pick a compaction strategy. `auto` trims locally first and only escalates to
 * an LLM summary when the trimmed text is still over the local budget — this
 * is the "trim until it cannot shrink further, then summarize" behavior.
 */
export function chooseCompaction(
  older: readonly CompactableMessage[],
  mode: CompactionMode,
  localBudget: number,
  previousSummary = "",
): "none" | "trim" | "llm" {
  if (older.length === 0) return "none";
  if (mode === "llm") return "llm";
  if (mode === "trim") return "trim";
  const trimmed = trimConversation(older, { maxTurns: 40, assistantTailChars: 900 });
  return estimateTokens(trimmed) + estimateTokens(previousSummary) <= localBudget ? "trim" : "llm";
}

/**
 * Merge a previous handoff summary with a freshly trimmed one (the local,
 * model-free path). Both halves survive: the earliest decisions in the
 * previous summary are never overwritten by the newer trim. When the pair
 * exceeds the cap, each half is clipped with a marker instead of the tail
 * (the newest decisions) being cut off silently.
 */
export function mergeSummaries(previous: string, fresh: string, maxChars = 24_000): string {
  const old = previous.trim();
  const next = fresh.trim();
  if (!old) return clipSummary(next, maxChars);
  if (!next) return clipSummary(old, maxChars);
  const joined = `${old}\n\n--- Later turns (compacted again) ---\n${next}`;
  if (joined.length <= maxChars) return joined;
  const separator = "\n\n--- Later turns (compacted again) ---\n";
  const marker = "\n… [summary truncated]";
  const half = Math.max(500, Math.floor((maxChars - separator.length - marker.length * 2) / 2));
  const clipHalf = (text: string): string =>
    text.length > half ? `${text.slice(0, half)}${marker}` : text;
  return `${clipHalf(old)}${separator}${clipHalf(next)}`;
}

/**
 * Conversation context injected into implementation workers. Constraints
 * agreed in chat ("don't touch X", "use library Y") often never make it into
 * the intent; without this block they vanish at implementation time. Kept
 * small and marked when clipped so it cannot crowd out the worker context.
 */
export function implementationContextBlock(
  summary: string,
  recentUserMessages: readonly string[],
  options: { maxSummaryChars?: number; maxUserChars?: number; maxUserTurns?: number } = {},
): string {
  const maxSummary = options.maxSummaryChars ?? 4_000;
  const maxUser = options.maxUserChars ?? 800;
  const maxTurns = options.maxUserTurns ?? 3;
  const parts: string[] = [];
  const cleanSummary = summary.trim();
  if (cleanSummary) {
    const clipped =
      cleanSummary.length > maxSummary
        ? `${cleanSummary.slice(0, maxSummary)}\n… [summary truncated for worker context]`
        : cleanSummary;
    parts.push(`Compacted conversation summary (earlier decisions and constraints):\n${clipped}`);
  }
  const recent = recentUserMessages
    .map((message) => message.trim())
    .filter(Boolean)
    .slice(-maxTurns)
    .map((message) =>
      message.length > maxUser ? `${message.slice(0, maxUser)}\n… [truncated]` : message,
    );
  if (recent.length > 0) {
    parts.push(
      `Recent user requests from chat (constraints here may not be in the intent — respect them):\n${recent
        .map((message) => `- ${message}`)
        .join("\n")}`,
    );
  }
  if (parts.length === 0) return "";
  return `Conversation context (from chat, must respect):\n${parts.join("\n\n")}`;
}
/** Cap the summary so a runaway model cannot reintroduce a huge context. */
export function clipSummary(summary: string, maxChars = 24_000): string {
  const clean = summary.trim();
  return clean.length > maxChars ? `${clean.slice(0, maxChars)}\n… [summary truncated]` : clean;
}

export { ProviderError };
