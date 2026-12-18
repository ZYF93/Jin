/**
 * Single source of truth for conversation context budgeting, shared by the
 * main process (compaction trigger + history selection) and the renderer
 * (context usage bar). Before this module the UI computed the compaction
 * point as `contextWindow * ratio` while the backend triggered at 45% of
 * that, so the bar showed 80% where compaction actually fired at 36%.
 */

/** Rough token estimate: 4 characters per token is close enough for budgeting. */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  // CJK text packs closer to 1 token per character; blend both estimates.
  const cjk = (text.match(/[\u3400-\u9fff\uf900-\ufaff]/g) ?? []).length;
  const other = text.length - cjk;
  return Math.ceil(cjk * 0.9 + other / 4);
}

export interface BudgetMessage {
  role: string;
  content: string;
}

export function estimateMessagesTokens(messages: readonly BudgetMessage[]): number {
  return messages.reduce((total, message) => total + estimateTokens(message.content), 0);
}

/**
 * Conversation token budget at which compaction triggers. The architecture
 * snapshot, skills and AGENTS.md consume a large, fixed share of the window,
 * so compaction starts well before the raw model limit: at 45% of the usable
 * budget (`contextWindow * ratio`), with a floor so tiny windows still work.
 */
export function compactionThresholdTokens(contextWindow: number, ratio: number): number {
  const usable = Math.max(0, contextWindow) * Math.min(1, Math.max(0.1, ratio));
  return Math.max(6_000, Math.floor(usable * 0.45));
}

export interface SelectedHistory {
  /** Planner-ready history, oldest first (summary + truncation note first). */
  history: Array<{ role: "user" | "assistant"; content: string }>;
  /** True when older messages were omitted or a message was clipped. */
  truncated: boolean;
  omittedCount: number;
  clippedCount: number;
  /** Estimated tokens of the selected history (summary included). */
  tokens: number;
}

const CLIP_MARKER = "\n… [truncated: this message was clipped to fit the context budget]";

/** Clip text to roughly `maxTokens`, always marking the cut. */
export function clipToTokenBudget(text: string, maxTokens: number): string {
  if (estimateTokens(text) <= maxTokens) return text;
  // Binary-search the longest prefix that fits alongside the marker.
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (estimateTokens(text.slice(0, mid) + CLIP_MARKER) <= maxTokens) low = mid;
    else high = mid - 1;
  }
  return text.slice(0, low) + CLIP_MARKER;
}

/**
 * Select conversation history under a token budget, newest first. Replaces
 * the old "last 12 messages, each silently cut at 6000 chars" window:
 * selection is by tokens (filtering happens before selection), a single
 * oversized message is clipped with an explicit marker instead of crowding
 * out everything else, and omitted older turns are announced in-band so the
 * model (and the UI, via `truncated`) knows context was dropped.
 */
export function selectHistoryWithinBudget(
  messages: readonly BudgetMessage[],
  budgetTokens: number,
  options: { summary?: string } = {},
): SelectedHistory {
  const budget = Math.max(500, budgetTokens);
  const summary = options.summary?.trim() ?? "";
  const summaryTokens = summary ? estimateTokens(summary) : 0;
  // Reserve room for the truncation note; it is only emitted when needed.
  const noteReserve = 40;
  let remaining = Math.max(0, budget - summaryTokens - noteReserve);
  // One message may not eat the whole window: cap each at a quarter of the
  // budget (clipped + marked) so recent turns around it survive.
  const perMessageCap = Math.max(400, Math.floor(budget / 4));

  const picked: Array<{ role: "user" | "assistant"; content: string }> = [];
  let omittedCount = 0;
  let clippedCount = 0;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index] as BudgetMessage;
    if (!message.content.trim()) continue;
    const role = message.role === "user" ? ("user" as const) : ("assistant" as const);
    const tokens = estimateTokens(message.content);
    if (tokens <= Math.min(perMessageCap, remaining)) {
      picked.push({ role, content: message.content });
      remaining -= tokens;
      continue;
    }
    if (remaining >= 400) {
      // Clip this message to what is left (marked) rather than dropping the
      // newest context entirely; older messages are then omitted.
      const clipped = clipToTokenBudget(message.content, Math.min(perMessageCap, remaining));
      picked.push({ role, content: clipped });
      clippedCount += 1;
      remaining -= estimateTokens(clipped);
      omittedCount += messages.slice(0, index).filter((older) => older.content.trim()).length;
      break;
    }
    omittedCount += 1;
  }
  picked.reverse();

  const truncated = omittedCount > 0 || clippedCount > 0;
  const history: SelectedHistory["history"] = [];
  if (summary) history.push({ role: "user", content: summary });
  if (truncated) {
    history.push({
      role: "user",
      content:
        `[Context truncated: ${omittedCount} older message(s) omitted` +
        `${clippedCount > 0 ? ` and ${clippedCount} message(s) clipped` : ""} ` +
        `to fit the token budget. Rely on the summary above for earlier decisions; ` +
        `do not assume omitted turns said nothing.]`,
    });
  }
  history.push(...picked);
  return {
    history,
    truncated,
    omittedCount,
    clippedCount,
    tokens: estimateMessagesTokens(history),
  };
}
