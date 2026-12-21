import { memo, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Search,
  Wrench,
  XCircle,
} from "lucide-react";
import type { ChatMessageKind, ChatToolEvent } from "../../../shared/ipc";
import type { MessageKey } from "../../../shared/i18n";
import { useT } from "../../lib/i18n";
import { Spinner } from "../ui";

/**
 * Structured tool-event cards for the right-hand Chat column.
 *
 * Three layers of depth (chat design 2026-12-21): a one-line summary
 * (tool name / argument preview / status / duration), expanded arguments
 * and result, then the raw JSON record. Success collapses by default;
 * running and failed calls stay open so errors are never hidden.
 * Consecutive read-only probes aggregate into one counted group.
 */

const READ_ONLY_TOOLS = new Set([
  "grep",
  "search_code",
  "glob",
  "read_file",
  "lsp_symbols",
  "lsp_diagnostics",
  "todo_read",
  "fetch_url",
  "web_search",
  "view_image",
  "architecture",
]);

export function isReadOnlyTool(tool: string): boolean {
  return READ_ONLY_TOOLS.has(tool);
}

const TOOL_LABEL_KEYS: Record<string, MessageKey> = {
  grep: "chat.toolName.grep",
  search_code: "chat.toolName.search_code",
  glob: "chat.toolName.glob",
  read_file: "chat.toolName.read_file",
  write_file: "chat.toolName.write_file",
  apply_patch: "chat.toolName.apply_patch",
  delete_file: "chat.toolName.delete_file",
  run_shell: "chat.toolName.run_shell",
  run_checks: "chat.toolName.run_checks",
  lsp_symbols: "chat.toolName.lsp_symbols",
  lsp_diagnostics: "chat.toolName.lsp_diagnostics",
  todo_write: "chat.toolName.todo_write",
  todo_read: "chat.toolName.todo_read",
  fetch_url: "chat.toolName.fetch_url",
  web_search: "chat.toolName.web_search",
  view_image: "chat.toolName.view_image",
  architecture: "chat.toolName.architecture",
  jin_coder: "chat.toolName.jin_coder",
};

const ERROR_CATEGORY_KEYS: Record<string, MessageKey> = {
  scope: "chat.toolError.scope",
  whitelist: "chat.toolError.scope",
  constraint: "chat.toolError.constraint",
  sandbox: "chat.toolError.sandbox",
  permission: "chat.toolError.permission",
  timeout: "chat.toolError.timeout",
  provider: "chat.toolError.provider",
  network: "chat.toolError.network",
  not_found: "chat.toolError.not_found",
  validation: "chat.toolError.validation",
  cancelled: "chat.toolError.cancelled",
  canceled: "chat.toolError.cancelled",
  unknown: "chat.toolError.unknown",
};

/** i18n key for a backend error category, or null when unmapped. */
export function errorCategoryKey(category: string | undefined): MessageKey | null {
  if (!category) return null;
  return ERROR_CATEGORY_KEYS[category.trim().toLowerCase().replace(/-/g, "_")] ?? null;
}

export function formatToolDuration(ms: number | undefined): string | null {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return null;
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1_000).toFixed(1)}s`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1_000);
  return `${minutes}m ${seconds}s`;
}

export type ToolEventGroup =
  | { kind: "single"; event: ChatToolEvent }
  | { kind: "group"; events: ChatToolEvent[] };

/** Aggregate runs of >=2 consecutive read-only probes into one group. */
export function groupToolEvents(events: readonly ChatToolEvent[]): ToolEventGroup[] {
  const groups: ToolEventGroup[] = [];
  let run: ChatToolEvent[] = [];
  const flush = (): void => {
    if (run.length >= 2) groups.push({ kind: "group", events: run });
    else if (run.length === 1) groups.push({ kind: "single", event: run[0] as ChatToolEvent });
    run = [];
  };
  for (const event of events) {
    if (isReadOnlyTool(event.tool)) {
      run.push(event);
    } else {
      flush();
      groups.push({ kind: "single", event });
    }
  }
  flush();
  return groups;
}

function CopyButton({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-[var(--faint)] transition-colors hover:text-[var(--text)]"
      title={label}
      aria-label={label}
      onClick={() => {
        void (async () => {
          try {
            await navigator.clipboard.writeText(text);
            setCopied(true);
            setTimeout(() => setCopied(false), 1200);
          } catch {
            /* clipboard unavailable */
          }
        })();
      }}
    >
      {copied ? <Check size={11} className="text-[var(--success)]" /> : <Copy size={11} />}
    </button>
  );
}

/** Result text with diff lines tinted; plain pre otherwise. Never wraps. */
function ResultPre({ text }: { text: string }) {
  const looksLikeDiff = /^(@@ |--- |\+\+\+ )/m.test(text);
  if (!looksLikeDiff) {
    return (
      <pre className="max-h-64 overflow-auto whitespace-pre font-mono-ui text-[11px] leading-relaxed text-[var(--muted)]">
        {text}
      </pre>
    );
  }
  return (
    <pre className="max-h-64 overflow-auto whitespace-pre font-mono-ui text-[11px] leading-relaxed">
      {text.split("\n").map((line, index) => (
        <span
          key={index}
          className={`block ${
            line.startsWith("+") && !line.startsWith("+++")
              ? "bg-[var(--success)]/[0.08] text-[var(--success)]"
              : line.startsWith("-") && !line.startsWith("---")
                ? "bg-[var(--danger)]/[0.08] text-[var(--danger)]"
                : line.startsWith("@@")
                  ? "text-[var(--accent)]"
                  : "text-[var(--muted)]"
          }`}
        >
          {line || " "}
        </span>
      ))}
    </pre>
  );
}

function SectionLabel({
  label,
  copyText,
  copyLabel,
}: {
  label: string;
  copyText: string;
  copyLabel: string;
}) {
  return (
    <div className="mb-1 flex items-center gap-1 text-[10px] font-semibold tracking-wide text-[var(--faint)] uppercase">
      <span className="min-w-0 flex-1 truncate">{label}</span>
      <CopyButton text={copyText} label={copyLabel} />
    </div>
  );
}

export const ToolEventCard = memo(function ToolEventCard({ event }: { event: ChatToolEvent }) {
  const t = useT();
  // Success collapses, running/failed open. The initial state only: a call
  // that settles while watched stays as the user left it.
  const [open, setOpen] = useState(event.status !== "success");
  const [rawOpen, setRawOpen] = useState(false);
  const failed = event.status === "error" || Boolean(event.isError);
  const running = event.status === "running";
  const labelKey = TOOL_LABEL_KEYS[event.tool];
  const duration = formatToolDuration(event.durationMs);
  const categoryKey = failed ? errorCategoryKey(event.errorCategory) : null;
  const argsText = event.argsJson ?? event.argsPreview;
  const rawText = JSON.stringify(event, null, 2);

  return (
    <div
      className={`overflow-hidden rounded-lg border ${
        failed
          ? "border-[var(--danger)]/35 bg-[var(--danger)]/[0.05]"
          : running
            ? "border-[var(--warning)]/35 bg-[var(--warning)]/[0.04]"
            : "border-[var(--border)] bg-[var(--panel)]"
      }`}
    >
      <button
        type="button"
        className="flex w-full min-w-0 items-center gap-1.5 px-2 py-1.5 text-left text-[11px] leading-snug"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
      >
        {running ? (
          <Spinner size={11} className="shrink-0 text-[var(--warning)]" />
        ) : failed ? (
          <XCircle size={12} className="shrink-0 text-[var(--danger)]" />
        ) : (
          <Check size={12} className="shrink-0 text-[var(--success)]" />
        )}
        <span
          className={`shrink-0 font-medium ${failed ? "text-[var(--danger)]" : "text-[var(--text)]"}`}
        >
          {labelKey ? t(labelKey) : event.tool}
        </span>
        <span className="min-w-0 flex-1 truncate font-mono-ui text-[10.5px] text-[var(--faint)]">
          {event.argsPreview}
        </span>
        {event.worker ? (
          <span className="chip h-[17px] shrink-0 px-1.5 text-[10px]">
            {t("chat.workerLabel", { name: event.worker })}
          </span>
        ) : null}
        {running ? (
          <span className="shrink-0 text-[10.5px] text-[var(--warning)]">
            {t("chat.toolRunning")}
          </span>
        ) : failed ? (
          <span className="shrink-0 text-[10.5px] text-[var(--danger)]">
            {t("chat.toolFailed")}
          </span>
        ) : null}
        {duration ? (
          <span className="shrink-0 font-mono-ui text-[10.5px] text-[var(--faint)]">
            {duration}
          </span>
        ) : null}
        {open ? (
          <ChevronDown size={12} className="shrink-0 text-[var(--faint)]" />
        ) : (
          <ChevronRight size={12} className="shrink-0 text-[var(--faint)]" />
        )}
      </button>
      {open ? (
        <div className="space-y-2 border-t border-[var(--border)] px-2 py-2">
          {failed && (categoryKey || event.errorCategory) ? (
            <div className="flex items-start gap-1.5 text-[11px] leading-relaxed text-[var(--danger)]">
              <AlertTriangle size={11} className="mt-0.5 shrink-0" />
              <span>{categoryKey ? t(categoryKey) : event.errorCategory}</span>
            </div>
          ) : null}
          {argsText ? (
            <div>
              <SectionLabel
                label={t("chat.toolArgs")}
                copyText={argsText}
                copyLabel={t("chat.copyToolArgs")}
              />
              <div className="rounded-md bg-[var(--code-bg)] p-2">
                <pre className="max-h-40 overflow-auto whitespace-pre font-mono-ui text-[11px] leading-relaxed text-[var(--muted)]">
                  {argsText}
                </pre>
              </div>
            </div>
          ) : null}
          {event.resultText ? (
            <div>
              <SectionLabel
                label={t("chat.toolResult")}
                copyText={event.resultText}
                copyLabel={t("chat.copyToolResult")}
              />
              <div className="rounded-md bg-[var(--code-bg)] p-2">
                <ResultPre text={event.resultText} />
              </div>
              {event.resultTruncated ? (
                <div className="mt-1 text-[10.5px] leading-relaxed text-[var(--warning)]">
                  {t("chat.toolTruncated")}
                </div>
              ) : null}
            </div>
          ) : null}
          <div>
            <button
              type="button"
              className="flex items-center gap-1 text-[10.5px] text-[var(--faint)] transition-colors hover:text-[var(--text)]"
              onClick={() => setRawOpen((value) => !value)}
              aria-expanded={rawOpen}
            >
              {rawOpen ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
              {t("chat.toolRaw")}
            </button>
            {rawOpen ? (
              <div className="mt-1">
                <SectionLabel
                  label={t("chat.toolRaw")}
                  copyText={rawText}
                  copyLabel={t("chat.copyToolRaw")}
                />
                <div className="rounded-md bg-[var(--code-bg)] p-2">
                  <pre className="max-h-64 overflow-auto whitespace-pre font-mono-ui text-[10.5px] leading-relaxed text-[var(--faint)]">
                    {rawText}
                  </pre>
                </div>
              </div>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
});

function ToolEventGroupCard({ events }: { events: ChatToolEvent[] }) {
  const t = useT();
  const failedCount = events.filter((event) => event.status === "error" || event.isError).length;
  const running = events.some((event) => event.status === "running");
  // Groups open by default (cards inside stay collapsed on success); a
  // group containing a failure is never folded away unseen.
  const [open, setOpen] = useState(true);
  return (
    <div
      className={`overflow-hidden rounded-lg border ${
        failedCount > 0 ? "border-[var(--danger)]/35" : "border-[var(--border)]"
      } bg-[var(--panel-soft)]`}
    >
      <button
        type="button"
        className="flex w-full min-w-0 items-center gap-1.5 px-2 py-1.5 text-left text-[11px]"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
      >
        <Search size={11} className="shrink-0 text-[var(--accent)]" />
        <span className="min-w-0 flex-1 truncate font-medium text-[var(--muted)]">
          {t("chat.toolGroupReadonly", { count: events.length })}
        </span>
        {running ? (
          <span className="flex shrink-0 items-center gap-1 text-[10.5px] text-[var(--warning)]">
            <Spinner size={10} />
            {t("chat.toolGroupRunning")}
          </span>
        ) : null}
        {failedCount > 0 ? (
          <span className="shrink-0 text-[10.5px] text-[var(--danger)]">
            {t("chat.toolGroupFailed", { count: failedCount })}
          </span>
        ) : null}
        {open ? (
          <ChevronDown size={12} className="shrink-0 text-[var(--faint)]" />
        ) : (
          <ChevronRight size={12} className="shrink-0 text-[var(--faint)]" />
        )}
      </button>
      {open ? (
        <div className="space-y-1 border-t border-[var(--border)] p-1.5">
          {events.map((event) => (
            <ToolEventCard key={event.id} event={event} />
          ))}
        </div>
      ) : null}
    </div>
  );
}

/** Indented tool-card stack with the left rail that separates it from prose. */
export function ToolEventList({ events }: { events: readonly ChatToolEvent[] }) {
  if (events.length === 0) return null;
  return (
    <div className="ml-1 space-y-1 border-l-2 border-[var(--border)] pl-2.5">
      {groupToolEvents(events).map((group) =>
        group.kind === "group" ? (
          <ToolEventGroupCard key={group.events[0]?.id} events={group.events} />
        ) : (
          <ToolEventCard key={group.event.id} event={group.event} />
        ),
      )}
    </div>
  );
}

/**
 * Reasoning disclosure: expanded while streaming, folded to a one-line
 * summary with duration once settled. A manual toggle always wins over
 * the phase-driven default.
 */
export function ReasoningBlock({
  text,
  durationMs,
  streaming = false,
  startedAt,
}: {
  text: string;
  durationMs?: number;
  streaming?: boolean;
  startedAt?: string;
}) {
  const t = useT();
  const [open, setOpen] = useState(streaming);
  const userToggled = useRef(false);
  const [now, setNow] = useState(() => Date.now());
  const preRef = useRef<HTMLPreElement>(null);
  const stick = useRef(true);

  useEffect(() => {
    if (!userToggled.current) setOpen(streaming);
  }, [streaming]);
  useEffect(() => {
    if (!streaming || !startedAt) return;
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [streaming, startedAt]);
  useEffect(() => {
    const element = preRef.current;
    if (element && open && stick.current) element.scrollTop = element.scrollHeight;
  }, [text, open]);

  if (!text.trim()) return null;
  const liveMs =
    streaming && startedAt ? Math.max(0, now - new Date(startedAt).getTime()) : undefined;
  const duration = formatToolDuration(durationMs ?? liveMs);
  const snippet =
    text
      .split("\n")
      .find((line) => line.trim())
      ?.trim()
      .slice(0, 72) ?? "";

  return (
    <div className="ml-1 border-l-2 border-[#7c6bb0]/50 pl-2.5">
      <button
        type="button"
        className="flex w-full min-w-0 items-center gap-1.5 py-0.5 text-left text-[11px] text-[var(--faint)]"
        onClick={() => {
          userToggled.current = true;
          setOpen((value) => !value);
        }}
        aria-expanded={open}
      >
        <Brain size={11} className="shrink-0 text-[#a793d6]" />
        <span className="shrink-0 font-semibold">
          {duration && !streaming ? t("chat.thoughtFor", { duration }) : t("chat.thinking")}
        </span>
        {duration && streaming ? (
          <span className="shrink-0 font-mono-ui text-[10.5px]">{duration}</span>
        ) : null}
        {!open && snippet ? (
          <span className="min-w-0 flex-1 truncate italic">{snippet}</span>
        ) : null}
        {open ? (
          <ChevronDown size={12} className="ml-auto shrink-0" />
        ) : (
          <ChevronRight size={12} className="ml-auto shrink-0" />
        )}
      </button>
      {open ? (
        <pre
          ref={preRef}
          onScroll={(event) => {
            const element = event.currentTarget;
            stick.current = element.scrollHeight - element.scrollTop - element.clientHeight < 32;
          }}
          className="mt-1 max-h-40 overflow-y-auto whitespace-pre-wrap break-words text-[11px] italic leading-relaxed text-[var(--faint)]"
        >
          {text}
        </pre>
      ) : null}
    </div>
  );
}

/**
 * Legacy message details (pre-structured-events history): the existing
 * folded summary + `[✓]/[✗]` tool-log text. When structured toolEvents
 * are present the log part is suppressed to avoid showing calls twice;
 * the summary/checks part still renders.
 */
export function LegacyDetails({
  details,
  kind,
  suppressToolLog = false,
}: {
  details: string;
  kind: ChatMessageKind;
  suppressToolLog?: boolean;
}) {
  const t = useT();
  const sep = "\n---\n";
  const idx = details.lastIndexOf(sep);
  const summaryPart = idx >= 0 ? details.slice(0, idx) : details;
  const toolLogPart = idx >= 0 ? details.slice(idx + sep.length) : "";
  const toolLines = toolLogPart.split("\n").filter((line) => line.trim());
  const showLog = !suppressToolLog && toolLines.length > 0;
  if (!summaryPart.trim() && !showLog) return null;
  return (
    <details className="message-details">
      <summary>
        <Wrench size={11} className="mr-1 inline-block align-[-1px]" />
        {kind === "implementation" ? t("chat.toolCalls") : t("chat.details")}
      </summary>
      <div className="message-details-body">
        {summaryPart.trim() ? <pre>{summaryPart.trim()}</pre> : null}
        {showLog ? (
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
                    <span className="shrink-0 font-medium text-[var(--text)]">{toolName}</span>
                    <span className="min-w-0 flex-1 truncate text-[var(--faint)]">
                      {toolDetail}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
        ) : null}
      </div>
    </details>
  );
}
