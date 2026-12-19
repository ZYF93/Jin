import { memo, useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowDown,
  ArrowRight,
  ArrowUp,
  Bot,
  Brain,
  CheckCircle2,
  Clock,
  Copy,
  Check,
  RefreshCw,
  RotateCcw,
  GitPullRequest,
  MessageSquare,
  ScanSearch,
  ShieldCheck,
  Sparkles,
  Undo2,
  User,
  Wrench,
  X,
  XCircle,
} from "lucide-react";
import type { ChatMessage } from "../../shared/ipc";
import type { MessageKey } from "../../shared/i18n";
import { useT } from "../lib/i18n";
import {
  formatTime,
  isRetryDisabled,
  isReviewing,
  ordinalLabel,
  precedingUserMessage,
  undoBlockedReason,
} from "../lib/utils";
import { isProviderConfigured } from "../../shared/provider";
import { useJin } from "../state/useJin";
import { MAX_CHAT_MESSAGES, chatImageUrl } from "../../shared/chat";
import { ChatComposer } from "./ChatComposer";
import { WaitProgressRow } from "./WaitProgress";
import { MarkdownContent } from "./MarkdownContent";
import { Spinner } from "./ui";

function messageTone(message: ChatMessage): string {
  if (message.role === "system") return "border-transparent bg-transparent";
  if (message.kind === "error") return "border-[var(--danger)]/30 bg-[var(--danger)]/[0.06]";
  if (message.kind === "proposal") return "border-[var(--warning)]/28 bg-[var(--warning)]/[0.05]";
  if (message.kind === "implementation")
    return "border-[var(--success)]/28 bg-[var(--success)]/[0.05]";
  if (message.kind === "scan") return "border-[var(--border)] bg-[var(--panel-strong)]";
  if (message.role === "user") return "border-[var(--accent)]/25 bg-[var(--accent-soft)]";
  return "border-[var(--border)] bg-[var(--panel-strong)]";
}

function MessageIcon({ message }: { message: ChatMessage }) {
  const cls = "h-[18px] w-[18px]";
  if (message.kind === "error") return <XCircle size={13} className="text-[var(--danger)]" />;
  if (message.kind === "proposal")
    return <GitPullRequest size={13} className="text-[var(--warning)]" />;
  if (message.kind === "implementation")
    return <CheckCircle2 size={13} className="text-[var(--success)]" />;
  if (message.kind === "scan") return <ScanSearch size={13} className="text-[var(--accent)]" />;
  if (message.role === "user") return <User size={13} className="text-[var(--accent)]" />;
  if (message.role === "assistant") return <Bot size={13} className="text-[var(--accent)]" />;
  return <Sparkles size={13} className={cls} />;
}

const ROLE_KEYS: Record<string, MessageKey> = {
  user: "role.user",
  assistant: "role.assistant",
  system: "role.system",
  tool: "role.tool",
};

/**
 * One transcript row. Memoized and subscribed only to primitive flags so
 * stream deltas (45ms cadence) never re-render settled bubbles.
 */
const ChatBubble = memo(function ChatBubble({
  message,
  retryText,
  retryImages,
}: {
  message: ChatMessage;
  /** Preceding user turn, offered as "retry this turn" on error rows. */
  retryText?: string;
  retryImages?: string[];
}) {
  const t = useT();
  const isCurrentProposal = useJin(
    (state) =>
      Boolean(message.proposalId) &&
      state.app?.proposal?.id === message.proposalId &&
      isReviewing(state.app?.proposal),
  );
  const reviewing = useJin((state) => isReviewing(state.app?.proposal ?? null));
  const setReviewOpen = useJin((state) => state.setReviewOpen);
  const busy = useJin((state) => state.busy);
  const agentPhase = useJin((state) => state.app?.agent.phase);
  const deleteMessage = useJin((state) => state.deleteMessage);
  const setComposerSeed = useJin((state) => state.setComposerSeed);
  const sendMessage = useJin((state) => state.sendMessage);
  const retrySemantic = useJin((state) => state.retrySemantic);
  const acceptPartialScan = useJin((state) => state.acceptPartialScan);
  const retryImplementation = useJin((state) => state.retryImplementation);
  const reacceptImplementation = useJin((state) => state.reacceptImplementation);
  const scanPhase = useJin((state) => state.app?.scan.phase);
  const firstScanComplete = useJin((state) => state.app?.scan.firstScanComplete);
  // Every retry affordance shares one gate: nothing retries while another
  // operation is busy, the agent is generating, or a scan is running.
  const retryDisabled = isRetryDisabled({ busy, phase: agentPhase, scanPhase });
  const isUser = message.role === "user";
  const isSystem = message.role === "system";
  const [copied, setCopied] = useState(false);
  const [confirmingUndo, setConfirmingUndo] = useState(false);
  // Only user turns are recalled: the history rewinds to just before them.
  // Assistant replies (text/implementation/error) keep the conversation
  // intact; proposal and scan rows go through their own review/merge flows.
  // Withdrawing is destructive (truncates later history, rolls back code),
  // so it needs a second confirmation and is disabled while a review is
  // pending or the agent is working.
  const undoBlocked = undoBlockedReason({ busy, phase: agentPhase, reviewing });
  useEffect(() => {
    if (undoBlocked !== null) setConfirmingUndo(false);
  }, [undoBlocked]);
  const doUndo = async (): Promise<void> => {
    setConfirmingUndo(false);
    // Recall the user turn from the visible history; the store resolves the
    // turn's version and restores its checkpoint when one exists.
    await deleteMessage(message.id);
    if (message.content.trim()) setComposerSeed(message.content);
  };
  const copyMessage = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(message.content);
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    } catch {
      /* clipboard unavailable */
    }
  };

  if (isSystem) {
    return (
      <div className="fade-in flex items-start justify-center gap-2 px-4 py-2 text-center">
        <Sparkles size={12} className="mt-0.5 shrink-0 text-[var(--faint)]" />
        <p className="max-w-[92%] text-[11.5px] leading-relaxed text-[var(--faint)]">
          {message.content}
        </p>
      </div>
    );
  }

  return (
    <div className={`fade-in flex gap-2.5 ${isUser ? "flex-row-reverse" : ""}`}>
      <div
        className={`mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-md border border-[var(--border)] ${
          isUser ? "bg-[var(--accent-soft)]" : "bg-[var(--panel-strong)]"
        }`}
      >
        <MessageIcon message={message} />
      </div>
      <div className={`min-w-0 max-w-[calc(100%-34px)] ${isUser ? "text-right" : ""}`}>
        <div className={`rounded-xl border px-3 py-2.5 text-left ${messageTone(message)}`}>
          {message.kind === "error" ? (
            <div className="mb-1 text-[11.5px] font-semibold text-[var(--danger)]">
              {t("chat.requestFailed")}
            </div>
          ) : null}
          {message.content ? (
            <MarkdownContent
              content={message.content}
              className="text-[12.5px] leading-relaxed text-[var(--text)]"
            />
          ) : null}
          {message.images?.length ? (
            <div className="mt-1.5 flex flex-wrap gap-1.5">
              {message.images.map((ref, index) => {
                const url = chatImageUrl(ref);
                return url ? (
                  <img
                    key={`${ref}-${index}`}
                    src={url}
                    alt={t("chat.imageAlt", { index: index + 1 })}
                    className="max-h-28 max-w-[160px] rounded-lg border border-[var(--border)] object-cover"
                    loading="lazy"
                    onError={(event) => {
                      event.currentTarget.style.display = "none";
                      const note = event.currentTarget.nextElementSibling as HTMLElement | null;
                      if (note) note.style.display = "block";
                    }}
                  />
                ) : null;
              })}
              {message.images.map((ref, index) =>
                chatImageUrl(ref) ? (
                  <span
                    key={`missing-${ref}-${index}`}
                    style={{ display: "none" }}
                    className="rounded-md border border-dashed border-[var(--border)] px-2 py-1 text-[11px] text-[var(--faint)]"
                  >
                    {t("chat.imageMissing", { ref })}
                  </span>
                ) : (
                  <span
                    key={`missing-${ref}-${index}`}
                    className="rounded-md border border-dashed border-[var(--border)] px-2 py-1 text-[11px] text-[var(--faint)]"
                  >
                    {t("chat.imageMissing", { ref })}
                  </span>
                ),
              )}
            </div>
          ) : null}
          {isCurrentProposal ? (
            <button
              className="btn btn-primary mt-2.5 h-8 w-full text-[11.5px]"
              onClick={() => setReviewOpen(true)}
            >
              <ShieldCheck size={13} />
              {t("chat.reviewDiff")}
              <ArrowRight size={12} className="ml-auto" />
            </button>
          ) : null}
          {message.details ? (
            <details className="message-details">
              <summary>
                {message.kind === "implementation" ? t("chat.toolCalls") : t("chat.details")}
              </summary>
              <div className="message-details-body">
                {/* Split the details into the summary/checks part and the tool-call log
                    (separated by "---" followed by lines starting with "[✓]" or "[✗]"). */}
                {(() => {
                  const sep = "\n---\n";
                  const idx = message.details!.lastIndexOf(sep);
                  if (idx < 0) {
                    // No tool log; just show the plain pre block.
                    return <pre>{message.details}</pre>;
                  }
                  const summaryPart = message.details!.slice(0, idx);
                  const toolLogPart = message.details!.slice(idx + sep.length);
                  const toolLines = toolLogPart.split("\n").filter((line) => line.trim());
                  return (
                    <>
                      <pre>{summaryPart.trim()}</pre>
                      {toolLines.length > 0 ? (
                        <div className="mt-2 border-t border-[var(--border)] pt-2">
                          <div className="mb-1.5 text-[10px] font-semibold tracking-wide text-[var(--faint)] uppercase">
                            {t("chat.toolCallLog", { count: toolLines.length })}
                          </div>
                          <div className="max-h-44 space-y-0.5 overflow-y-auto rounded-md bg-[var(--code-bg)] p-2">
                            {toolLines.map((line, i) => {
                              const isError = line.startsWith("[✗]");
                              const content = line.slice(4).trim();
                              const dotIdx = content.indexOf(" · ");
                              const toolName = dotIdx >= 0 ? content.slice(0, dotIdx) : content;
                              const toolDetail = dotIdx >= 0 ? content.slice(dotIdx + 3) : "";
                              return (
                                <div
                                  key={i}
                                  className={`flex items-start gap-1.5 font-mono-ui text-[10.5px] leading-snug ${
                                    isError ? "text-[var(--danger)]" : "text-[var(--muted)]"
                                  }`}
                                >
                                  <span
                                    className={`mt-0.5 shrink-0 ${
                                      isError ? "text-[var(--danger)]" : "text-[var(--success)]"
                                    }`}
                                  >
                                    {isError ? "✗" : "✓"}
                                  </span>
                                  <span className="shrink-0 font-medium text-[var(--text)]">
                                    {toolName}
                                  </span>
                                  <span className="min-w-0 flex-1 truncate text-[var(--faint)]">
                                    {toolDetail}
                                  </span>
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      ) : null}
                    </>
                  );
                })()}
              </div>
            </details>
          ) : null}
          {message.kind === "error" && !message.action && (retryText || retryImages?.length) ? (
            <button
              className="btn btn-primary mt-2.5 h-8 w-full text-[11.5px]"
              disabled={retryDisabled || reviewing}
              onClick={() => void sendMessage(retryText ?? "", retryImages)}
            >
              {busy ? <Spinner size={12} /> : <RotateCcw size={12} />}
              {busy ? t("chat.retryingTurn") : t("chat.retryTurn")}
            </button>
          ) : null}
          {message.action === "retry-scan" ? (
            <button
              className="btn btn-primary mt-2.5 h-8 w-full text-[11.5px]"
              disabled={retryDisabled}
              onClick={() => void retrySemantic()}
            >
              {retryDisabled ? <Spinner size={12} /> : <RefreshCw size={12} />}
              {retryDisabled ? t("chat.firstScanRetrying") : t("chat.firstScanRetry")}
            </button>
          ) : null}
          {message.action === "retry-scan" && !firstScanComplete ? (
            <button
              className="btn mt-2 h-8 w-full text-[11.5px]"
              disabled={retryDisabled}
              onClick={() => void acceptPartialScan()}
            >
              {t("chat.usePartialScan")}
            </button>
          ) : null}
          {message.action === "retry-implementation" && message.proposalId ? (
            <div className="mt-2.5">
              <button
                className="btn btn-primary h-8 w-full text-[11.5px]"
                disabled={retryDisabled}
                onClick={() => void retryImplementation(message.proposalId!)}
              >
                {busy ? <Spinner size={12} /> : <RotateCcw size={12} />}
                {busy ? t("chat.retryingImplementation") : t("chat.retryImplementation")}
              </button>
              <div className="mt-1 text-[10.5px] leading-relaxed text-[var(--faint)]">
                {t("chat.retryHint")}
              </div>
            </div>
          ) : null}
          {message.action === "reaccept-implementation" && message.proposalId ? (
            <div className="mt-2.5">
              <button
                className="btn btn-primary h-8 w-full text-[11.5px]"
                disabled={retryDisabled}
                onClick={() => void reacceptImplementation(message.proposalId!)}
              >
                {busy ? <Spinner size={12} /> : <RefreshCw size={12} />}
                {busy ? t("chat.reacceptingImplementation") : t("chat.reacceptImplementation")}
              </button>
              <button
                className="btn mt-1.5 h-8 w-full text-[11.5px]"
                disabled={retryDisabled}
                onClick={() => void retryImplementation(message.proposalId!)}
              >
                {busy ? <Spinner size={12} /> : <RotateCcw size={12} />}
                {busy ? t("chat.retryingImplementation") : t("chat.retryImplementation")}
              </button>
              <div className="mt-1 text-[10.5px] leading-relaxed text-[var(--faint)]">
                {t("chat.reacceptHint")}
              </div>
            </div>
          ) : null}
          {message.action === "continue-implementation" && message.proposalId ? (
            <div className="mt-2.5">
              <button
                className="btn btn-primary h-8 w-full text-[11.5px]"
                disabled={retryDisabled}
                onClick={() => void retryImplementation(message.proposalId!)}
              >
                {busy ? <Spinner size={12} /> : <RotateCcw size={12} />}
                {busy ? t("chat.retryingImplementation") : t("chat.continuePendingImplementation")}
              </button>
            </div>
          ) : null}
        </div>
        <div
          className={`mt-1 flex items-center gap-1.5 px-1 text-[11px] text-[var(--faint)] ${
            isUser ? "justify-end" : ""
          }`}
        >
          <span>{ROLE_KEYS[message.role] ? t(ROLE_KEYS[message.role]) : message.role}</span>
          <span>·</span>
          <span className="font-mono-ui">{formatTime(message.createdAt)}</span>
          {message.proposalId && !isCurrentProposal && !reviewing ? (
            <span>· {t("chat.historical")}</span>
          ) : null}
          {!isSystem ? (
            <button
              type="button"
              className="ml-1 inline-flex h-5 w-5 items-center justify-center rounded text-[var(--faint)] transition-colors hover:text-[var(--text)]"
              onClick={() => void copyMessage()}
              title={t("chat.copy")}
              aria-label={t("chat.copy")}
            >
              {copied ? <Check size={11} className="text-[var(--success)]" /> : <Copy size={11} />}
            </button>
          ) : null}
          {isUser ? (
            <button
              type="button"
              className="ml-0.5 inline-flex h-5 w-5 items-center justify-center rounded text-[var(--faint)] transition-colors hover:text-[var(--text)] disabled:cursor-not-allowed disabled:opacity-35 disabled:hover:text-[var(--faint)]"
              disabled={undoBlocked !== null}
              onClick={() => setConfirmingUndo(true)}
              title={
                undoBlocked === "reviewing"
                  ? t("chat.undoBlockedReview")
                  : undoBlocked === "working"
                    ? t("chat.undoBlockedWorking")
                    : t("chat.undoMessage")
              }
              aria-label={t("chat.undoMessage")}
            >
              <Undo2 size={11} />
            </button>
          ) : null}
        </div>
        {confirmingUndo && undoBlocked === null ? (
          <div className="mt-1.5 rounded-lg border border-[var(--danger)]/30 bg-[var(--danger)]/[0.06] px-2.5 py-2 text-left">
            <p className="text-[11.5px] leading-relaxed text-[var(--muted)]">
              {t("chat.undoConfirm")}
            </p>
            <div className="mt-2 flex justify-end gap-1.5">
              <button
                type="button"
                className="btn h-7 px-2.5 text-[11px]"
                onClick={() => setConfirmingUndo(false)}
              >
                {t("common.cancel")}
              </button>
              <button
                type="button"
                className="btn h-7 border-[var(--danger)]/40 bg-[var(--danger)]/10 px-2.5 text-[11px] text-[var(--danger)] hover:bg-[var(--danger)]/20"
                onClick={() => void doUndo()}
              >
                <Undo2 size={11} />
                {t("chat.undoConfirmAction")}
              </button>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
});

/**
 * Keep a scroll region pinned to its newest content while the user is at
 * the bottom; once they scroll up to read, stop pulling them back down.
 */
function useStickToBottom<T extends HTMLElement>(dependency: unknown) {
  const ref = useRef<T>(null);
  const stuck = useRef(true);
  useEffect(() => {
    const element = ref.current;
    if (element && stuck.current) element.scrollTop = element.scrollHeight;
  }, [dependency]);
  const onScroll = useCallback((): void => {
    const element = ref.current;
    if (!element) return;
    stuck.current = element.scrollHeight - element.scrollTop - element.clientHeight < 32;
  }, []);
  return { ref, onScroll };
}

/**
 * Thinking disclosure whose open state belongs to the user, not the stream
 * phase: it starts open while thinking, but can be folded or expanded at
 * any time and phase changes never override the user's choice. Keyed by
 * stream id at the call site so each turn starts fresh.
 */
function ThinkingDetails({
  initiallyOpen,
  children,
}: {
  initiallyOpen: boolean;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(initiallyOpen);
  return (
    <details
      className="message-details"
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      {children}
    </details>
  );
}

function AgentActivity({
  suppressError = false,
  onStreamGrow,
}: {
  suppressError?: boolean;
  /** Called as streamed content grows so the transcript can follow it. */
  onStreamGrow?: () => void;
}) {
  const t = useT();
  const agent = useJin((state) => state.app?.agent);
  // The in-flight stream (planner draft + reasoning + tool feed) lives inside
  // this card while the agent is working, so there is a single reply bar
  // instead of a separate StreamBubble row. The stream subscription lives
  // here, not in ChatPanel, so deltas re-render only this card.
  const stream = useJin((state) => state.stream);
  const busy = useJin((state) => state.busy);
  const scanPhase = useJin((state) => state.app?.scan.phase);
  const sendMessage = useJin((state) => state.sendMessage);
  const lastUserText = useJin((state) => {
    const messages = state.app?.messages ?? [];
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      if (messages[index]?.role === "user") return messages[index]?.content ?? "";
    }
    return "";
  });
  const activityScroll = useStickToBottom<HTMLDivElement>(
    stream
      ? `${stream.activity.length}:${stream.activity[stream.activity.length - 1]?.detail.length ?? 0}`
      : "",
  );
  const reasoningScroll = useStickToBottom<HTMLPreElement>(stream?.reasoning.length ?? 0);
  const streamSize = stream
    ? stream.content.length + stream.reasoning.length + stream.activity.length
    : 0;
  useEffect(() => {
    if (streamSize > 0) onStreamGrow?.();
  }, [streamSize, onStreamGrow]);
  if (!agent || agent.phase === "idle" || (agent.phase === "error" && suppressError)) {
    return null;
  }
  const retryDisabled = isRetryDisabled({ busy, phase: agent.phase, scanPhase });
  const working =
    agent.phase === "planning" || agent.phase === "implementing" || agent.phase === "verifying";
  const flow = [
    {
      key: "approvalFlow.plan",
      done: agent.phase !== "planning",
      active: agent.phase === "planning",
    },
    {
      key: "approvalFlow.approval",
      done: agent.phase === "implementing" || agent.phase === "verifying",
      active: false,
    },
    {
      key: "approvalFlow.implementation",
      done: agent.phase === "verifying",
      active: agent.phase === "implementing",
    },
    { key: "approvalFlow.verification", done: false, active: agent.phase === "verifying" },
  ] as const;
  return (
    <div className="fade-in flex gap-2.5 px-0.5">
      <div className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-md border border-[var(--border)] bg-[var(--panel-strong)]">
        {agent.phase === "error" ? (
          <AlertTriangle size={13} className="text-[var(--danger)]" />
        ) : (
          <Spinner size={12} className="text-[var(--accent)]" />
        )}
      </div>
      <div className="min-w-0 flex-1">
        <div
          className={`flex items-center gap-2 rounded-xl border px-3 py-2.5 ${
            agent.phase === "error"
              ? "border-[var(--danger)]/30 bg-[var(--danger)]/[0.06]"
              : "border-[var(--border)] bg-[var(--panel-strong)]"
          }`}
        >
          <div className="min-w-0 flex-1">
            <div className="text-[12px] font-semibold">
              {agent.phase === "planning"
                ? t("chat.planning")
                : agent.phase === "implementing"
                  ? t("chat.implementing")
                  : agent.phase === "verifying"
                    ? t("chat.verifying")
                    : t("chat.agentError")}
            </div>
            {agent.message ? (
              <details className="agent-message-details mt-1">
                <summary className="cursor-pointer text-[11px] text-[var(--muted)]">
                  {agent.message}
                </summary>
                <pre className="mt-1.5 max-h-40 overflow-y-auto whitespace-pre-wrap break-words font-mono-ui text-[11px] leading-relaxed text-[var(--faint)]">
                  {agent.message}
                </pre>
              </details>
            ) : null}
            {working ? <WaitProgressRow progress={stream?.progress ?? agent.progress} /> : null}
            {agent.phase === "error" && lastUserText ? (
              <button
                className="btn btn-primary mt-2.5 h-8 w-full text-[11.5px]"
                disabled={retryDisabled}
                onClick={() => {
                  const messages = useJin.getState().app?.messages ?? [];
                  const lastUser = precedingUserMessage(messages, messages.length);
                  if (lastUser) void sendMessage(lastUser.content, lastUser.images);
                }}
              >
                {busy ? <Spinner size={12} /> : <RotateCcw size={12} />}
                {busy ? t("chat.retryingTurn") : t("chat.retryTurn")}
              </button>
            ) : null}
            {stream ? (
              <div className="mt-2 space-y-2">
                {stream.activity.length > 0 ? (
                  <div
                    ref={activityScroll.ref}
                    onScroll={activityScroll.onScroll}
                    className="max-h-28 space-y-1 overflow-y-auto rounded-lg border border-[var(--border)] bg-[var(--panel)] p-2"
                  >
                    {stream.activity.slice(-20).map((entry) => (
                      <div
                        key={entry.id}
                        className="flex min-w-0 items-start gap-2 text-[11px] leading-snug"
                      >
                        {entry.isError ? (
                          <AlertTriangle
                            size={11}
                            className="mt-0.5 shrink-0 text-[var(--danger)]"
                          />
                        ) : (
                          <Wrench size={11} className="mt-0.5 shrink-0 text-[var(--accent)]" />
                        )}
                        <span
                          className={`shrink-0 font-medium ${
                            entry.isError ? "text-[var(--danger)]" : "text-[var(--text)]"
                          }`}
                        >
                          {entry.tool}
                        </span>
                        <span className="min-w-0 flex-1 truncate font-mono-ui text-[var(--faint)]">
                          {entry.detail}
                        </span>
                      </div>
                    ))}
                  </div>
                ) : null}
                {stream.reasoning ? (
                  <ThinkingDetails key={stream.id} initiallyOpen={stream.phase === "thinking"}>
                    <summary className="flex items-center gap-1.5 text-[11px] font-semibold text-[var(--faint)]">
                      <Brain size={11} />
                      {t("chat.thinking")}
                    </summary>
                    <pre
                      ref={reasoningScroll.ref}
                      onScroll={reasoningScroll.onScroll}
                      className="mt-1.5 max-h-40 overflow-y-auto whitespace-pre-wrap break-words text-[11px] italic leading-relaxed text-[var(--faint)]"
                    >
                      {stream.reasoning}
                    </pre>
                  </ThinkingDetails>
                ) : null}
                <div className="break-words text-[12.5px] leading-relaxed text-[var(--text)]">
                  <MarkdownContent content={stream.content || t("chat.streamWaiting")} />
                  <span className="stream-caret" aria-hidden="true" />
                </div>
              </div>
            ) : null}
          </div>
        </div>
        {working ? (
          <ol className="mt-2 grid grid-cols-4 gap-1.5" aria-label={t("approvalFlow.title")}>
            {flow.map((step) => (
              <li
                key={step.key}
                className={`flex min-w-0 items-center gap-1 text-[10.5px] ${
                  step.done
                    ? "text-[var(--success)]"
                    : step.active
                      ? "font-semibold text-[var(--accent)]"
                      : "text-[var(--faint)]"
                }`}
              >
                {step.done ? (
                  <CheckCircle2 size={10} />
                ) : (
                  <span className="h-1.5 w-1.5 rounded-full bg-current" />
                )}
                <span className="truncate">{t(step.key)}</span>
              </li>
            ))}
          </ol>
        ) : null}
        {working ? (
          <div className="mt-1.5 flex items-center gap-1.5 px-1 text-[11px] text-[var(--faint)]">
            <span className="typing-dots">
              <span />
              <span />
              <span />
            </span>
            {t("chat.keepTurn")}
          </div>
        ) : null}
      </div>
    </div>
  );
}

/**
 * Live, in-chat view of a first-scan that is still describing the architecture
 * with the model. It renders only while a project's first scan has not
 * completed and the scan is actively running, so the user sees real progress
 * ("scanning…", "refining…", "retry round N…") instead of a frozen app.
 */
function ScanActivity() {
  const t = useT();
  const scan = useJin((state) => state.app?.scan);
  const project = useJin((state) => state.app?.project);
  const agentPhase = useJin((state) => state.app?.agent.phase);
  // The agent card already shows progress while a turn owns the session.
  if (!project || !scan || scan.phase !== "scanning") return null;
  if (agentPhase === "planning" || agentPhase === "implementing" || agentPhase === "verifying")
    return null;
  return (
    <div className="fade-in flex gap-2.5 px-0.5">
      <div className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-md border border-[var(--border)] bg-[var(--panel-strong)]">
        <Spinner size={12} className="text-[var(--accent)]" />
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2.5 rounded-xl border border-[var(--border)] bg-[var(--panel-strong)] px-3 py-2.5">
          <ScanSearch size={14} className="shrink-0 text-[var(--accent)]" />
          <div className="min-w-0 flex-1">
            <div className="text-[12px] font-semibold">
              {scan.firstScanComplete ? t("common.scan") : t("chat.firstScanRunning")}
            </div>
            <div className="mt-0.5 truncate text-[11px] text-[var(--muted)]">{scan.message}</div>
            <WaitProgressRow progress={scan.progress} />
          </div>
        </div>
      </div>
    </div>
  );
}

export function ChatPanel() {
  const t = useT();
  const app = useJin((state) => state.app);
  const sendMessage = useJin((state) => state.sendMessage);
  const openSettings = useJin((state) => state.openSettings);
  const scrollRef = useRef<HTMLDivElement>(null);
  /** Follow new content while the user is at the bottom of the transcript. */
  const stickToBottom = useRef(true);
  /**
   * Scroll the transcript to the bottom. The effect below is re-invoked on
   * every stream delta; the browser coalesces programmatic scrolls per frame,
   * and sending a message forces the view back to the newest entry.
   */
  const scrollToBottom = useCallback((): void => {
    const container = scrollRef.current;
    if (!container) return;
    container.scrollTo({ top: container.scrollHeight, behavior: "auto" });
  }, []);
  const messages = app?.messages ?? [];
  const agent = app?.agent;
  const proposal = app?.proposal ?? null;
  const reviewing = isReviewing(proposal);
  const working =
    agent?.phase === "planning" || agent?.phase === "implementing" || agent?.phase === "verifying";
  const configured = isProviderConfigured(app?.settings.provider);
  const firstScanPending = Boolean(app?.project) && !app?.scan.firstScanComplete;
  const latestMessage = messages[messages.length - 1];
  const errorAlreadyShown =
    agent?.phase === "error" &&
    latestMessage?.kind === "error" &&
    latestMessage.content.includes(agent.message);
  // The composer stays usable while the agent works: extra turns queue and
  // flush when it settles (Stop holds the queue instead). During a review the input
  // stays editable for drafting; only sending is blocked. Until the first
  // scan fully establishes the architecture, chat is closed and the user
  // must continue the scan.
  const disabled = !app?.project || !configured || firstScanPending;
  const queue = useJin((state) => state.queue);
  const queueHeldAfterStop = useJin((state) => state.queueHeldAfterStop);
  const resumeQueue = useJin((state) => state.resumeQueue);
  const cancelling = useJin((state) => state.cancelling);
  const clearQueue = useJin((state) => state.clearQueue);
  const removeQueued = useJin((state) => state.removeQueued);
  const moveQueued = useJin((state) => state.moveQueued);
  const cancelAgent = useJin((state) => state.cancelAgent);

  // Follow new content while the user is pinned to the bottom. The effect runs
  // after each DOM update with a fresh scrollHeight, and the browser coalesces
  // the programmatic scroll per frame — so this stays smooth without a timer
  // that rapid stream deltas would keep cancelling.
  const forceScrollToBottom = useRef(false);
  useEffect(() => {
    if (!stickToBottom.current && !forceScrollToBottom.current) return;
    forceScrollToBottom.current = false;
    scrollToBottom();
  }, [messages.length, agent?.phase, agent?.message, scrollToBottom]);
  // Stream growth is reported by AgentActivity (the stream subscriber), so
  // this panel does not re-render on every delta just to follow scrolling.
  const followStream = useCallback((): void => {
    if (stickToBottom.current) scrollToBottom();
  }, [scrollToBottom]);

  const submit = async (request: string, images?: string[]): Promise<boolean> => {
    if ((!request && !images?.length) || disabled || reviewing) return false;
    stickToBottom.current = true;
    forceScrollToBottom.current = true;
    return sendMessage(request, images);
  };

  const stopAgent = (): void => {
    if (!working || cancelling) return;
    // Stop means stop: queued turns are held for an explicit resume, never
    // auto-sent when the cancelled operation settles.
    void cancelAgent();
  };

  return (
    <aside className="glass flex w-[376px] shrink-0 flex-col overflow-hidden border-y-0 border-r-0 xl:w-[400px] max-[1080px]:w-[320px]">
      <div className="flex h-[40px] shrink-0 items-center gap-2 border-b border-[var(--border)] px-3.5">
        <MessageSquare size={14} className="text-[var(--accent)]" />
        <span className="text-[12.5px] font-semibold tracking-tight">{t("chat.title")}</span>
        <span className="chip ml-auto h-[22px] gap-1.5 px-2 text-[11px]">
          {working ? (
            <Spinner size={10} />
          ) : (
            <span
              className={`status-dot ${agent?.phase === "error" ? "danger" : configured ? "success" : "warning"}`}
            />
          )}
          {working
            ? cancelling
              ? t("chat.cancelling")
              : agent?.phase === "planning"
                ? t("chat.planning")
                : agent?.phase === "implementing"
                  ? t("chat.implementing")
                  : t("chat.verifying")
            : agent?.phase === "error"
              ? t("chat.error")
              : configured
                ? t("chat.agentReady")
                : t("chat.providerRequiredShort")}
        </span>
      </div>

      <div
        ref={scrollRef}
        className="min-h-0 flex-1 space-y-3 overflow-y-auto px-3 py-3.5"
        onScroll={(event) => {
          const element = event.currentTarget;
          // Treat "near the bottom" as within half a bubble so programmatic
          // scrolls keep the stick flag armed; user scrolls up disarm it.
          stickToBottom.current =
            element.scrollHeight - element.scrollTop - element.clientHeight < 96;
        }}
      >
        {(app?.chatTruncatedCount ?? 0) > 0 ? (
          <div className="rounded-lg border border-[var(--warning)]/25 bg-[var(--warning)]/[0.06] px-2.5 py-2 text-[11.5px] leading-relaxed text-[var(--muted)]">
            {t("chat.historyTruncated", {
              max: MAX_CHAT_MESSAGES,
              count: app?.chatTruncatedCount ?? 0,
            })}
          </div>
        ) : null}
        {messages.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center px-4 text-center">
            <div className="flex h-11 w-11 items-center justify-center rounded-xl border border-[var(--border)] bg-[var(--accent-soft)] text-[var(--accent)]">
              <Sparkles size={20} />
            </div>
            <div className="mt-3 text-[13px] font-semibold">{t("chat.emptyTitle")}</div>
            <p className="mt-1.5 max-w-[260px] text-[12px] leading-relaxed text-[var(--muted)]">
              {configured ? t("chat.emptyDetail") : t("chat.emptyDetailNoProvider")}
            </p>
          </div>
        ) : (
          messages.map((message, index) => {
            const retry =
              message.kind === "error" && !message.action
                ? precedingUserMessage(messages, index)
                : null;
            return (
              <ChatBubble
                key={message.id}
                message={message}
                retryText={retry?.content}
                retryImages={retry?.images}
              />
            );
          })
        )}
        <AgentActivity suppressError={errorAlreadyShown} onStreamGrow={followStream} />
        <ScanActivity />
      </div>

      <div className="shrink-0 border-t border-[var(--border)] p-3">
        {reviewing ? (
          <div className="mb-2.5 flex items-start gap-2 rounded-lg border border-[var(--warning)]/25 bg-[var(--warning)]/[0.06] px-2.5 py-2 text-[11.5px] leading-relaxed text-[var(--muted)]">
            <ShieldCheck size={13} className="mt-0.5 shrink-0 text-[var(--warning)]" />
            {t("chat.reviewPrompt", {
              ordinal: ordinalLabel(proposal?.ordinal),
            })}
          </div>
        ) : null}
        {!configured ? (
          <div className="mb-2.5 flex items-start gap-2 rounded-lg border border-[var(--warning)]/25 bg-[var(--warning)]/[0.06] px-2.5 py-2 text-[11.5px] leading-relaxed text-[var(--muted)]">
            <Sparkles size={13} className="mt-0.5 shrink-0 text-[var(--warning)]" />
            <span className="min-w-0 flex-1">{t("chat.providerRequired")}</span>
            <button
              className="btn h-7 shrink-0 px-2.5 text-[11px]"
              onClick={() => openSettings("provider")}
            >
              {t("chat.configureProvider")}
            </button>
          </div>
        ) : null}
        {queue.length > 0 ? (
          <div className="mb-2.5 rounded-lg border border-[var(--border)] bg-[var(--panel-strong)] px-2.5 py-2">
            <div className="flex items-center gap-1.5 text-[11px] text-[var(--muted)]">
              <Clock size={12} className="shrink-0 text-[var(--accent)]" />
              <span className="min-w-0 flex-1 truncate">
                {t("chat.queued", { count: queue.length })}{" "}
                <span className="text-[var(--faint)]">
                  {queueHeldAfterStop ? t("chat.queueHeldNote") : t("chat.queued.note")}
                </span>
              </span>
              {queueHeldAfterStop ? (
                <button
                  className="btn h-6 shrink-0 px-2 text-[11px]"
                  onClick={resumeQueue}
                  disabled={working}
                >
                  {t("chat.resumeQueue")}
                </button>
              ) : null}
              <button
                className="shrink-0 text-[var(--faint)] transition-colors hover:text-[var(--danger)]"
                onClick={clearQueue}
                title={t("chat.clearQueue")}
                aria-label={t("chat.clearQueue")}
              >
                <X size={12} />
              </button>
            </div>
            <ul className="mt-1.5 space-y-1">
              {queue.map((turn, index) => (
                <li
                  key={index}
                  className="flex items-center gap-1.5 rounded-md border border-[var(--border)] bg-[var(--panel)] px-2 py-1 text-[11px]"
                >
                  <span className="shrink-0 font-mono-ui text-[10.5px] text-[var(--faint)]">
                    {index + 1}
                  </span>
                  <span className="min-w-0 flex-1 truncate text-[var(--muted)]">{turn.text}</span>
                  <button
                    className="shrink-0 text-[var(--faint)] transition-colors hover:text-[var(--text)] disabled:opacity-30"
                    onClick={() => moveQueued(index, index - 1)}
                    disabled={index === 0}
                    title={t("chat.queueMoveUp")}
                    aria-label={t("chat.queueMoveUp")}
                  >
                    <ArrowUp size={11} />
                  </button>
                  <button
                    className="shrink-0 text-[var(--faint)] transition-colors hover:text-[var(--text)] disabled:opacity-30"
                    onClick={() => moveQueued(index, index + 1)}
                    disabled={index === queue.length - 1}
                    title={t("chat.queueMoveDown")}
                    aria-label={t("chat.queueMoveDown")}
                  >
                    <ArrowDown size={11} />
                  </button>
                  <button
                    className="shrink-0 text-[var(--faint)] transition-colors hover:text-[var(--danger)]"
                    onClick={() => removeQueued(index)}
                    title={t("chat.queueRemove")}
                    aria-label={t("chat.queueRemove")}
                  >
                    <X size={11} />
                  </button>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        <ChatComposer
          disabled={disabled}
          reviewing={reviewing}
          working={working}
          onSend={submit}
          onStop={stopAgent}
        />
      </div>
    </aside>
  );
}
