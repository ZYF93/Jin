import { useCallback, useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronUp, ExternalLink, Play, Square, Terminal } from "lucide-react";
import type { DevServerStateInfo } from "../../shared/ipc";
import { useT } from "../lib/i18n";

/**
 * D39 run panel: start/stop the project's dev server, watch its logs,
 * open the detected preview URL. Polls main-process state while open
 * (log lines also feed the agent via DevServerManager.agentSummary).
 */
export function RunPanel() {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [state, setState] = useState<DevServerStateInfo | null>(null);
  const [busy, setBusy] = useState(false);
  const logRef = useRef<HTMLPreElement>(null);

  const refresh = useCallback(async () => {
    try {
      setState(await window.jin.devServerState());
    } catch {
      /* no project */
    }
  }, []);
  useEffect(() => {
    if (open) void refresh();
  }, [open, refresh]);
  useEffect(() => {
    if (!open || !state || (state.status !== "starting" && state.status !== "running")) return;
    const timer = setInterval(() => void refresh(), 1500);
    return () => clearInterval(timer);
  }, [open, state, refresh]);
  useEffect(() => {
    const el = logRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [state?.logs.length]);

  const toggle = async () => {
    setBusy(true);
    try {
      setState(
        state?.status === "running" || state?.status === "starting"
          ? await window.jin.devServerStop()
          : await window.jin.devServerStart(),
      );
    } finally {
      setBusy(false);
    }
  };
  const running = state?.status === "running" || state?.status === "starting";
  return (
    <div className="shrink-0 border-t border-[var(--border)]">
      <button
        type="button"
        className="flex h-9 w-full items-center gap-2 px-3 text-[12px] font-semibold"
        onClick={() => setOpen(!open)}
      >
        <Terminal size={13} />
        {t("runPanel.title")}
        <span
          className={`h-1.5 w-1.5 rounded-full ${state?.status === "running" ? "bg-[var(--success)]" : "bg-[var(--faint)]"}`}
        />
        <span className="ml-auto">
          {open ? <ChevronDown size={13} /> : <ChevronUp size={13} />}
        </span>
      </button>
      {open ? (
        <div className="space-y-2 px-3 pb-3">
          <div className="flex items-center gap-2">
            <button
              type="button"
              className="btn h-7 text-[11px]"
              disabled={busy}
              onClick={() => void toggle()}
            >
              {running ? <Square size={11} /> : <Play size={11} />}
              {t(running ? "runPanel.stop" : "runPanel.start")}
            </button>
            {state?.previewUrl ? (
              <a
                className="btn h-7 text-[11px]"
                href={state.previewUrl}
                target="_blank"
                rel="noreferrer"
              >
                <ExternalLink size={11} /> {state.previewUrl}
              </a>
            ) : (
              <span className="text-[11px] text-[var(--faint)]">
                {state?.status ?? t("runPanel.noProject")}
              </span>
            )}
          </div>
          <pre
            ref={logRef}
            className="font-mono-ui h-36 overflow-auto rounded-lg bg-[var(--panel)] p-2 text-[10.5px] leading-relaxed whitespace-pre-wrap"
          >
            {state?.logs.slice(-200).join("\n") || t("runPanel.emptyLogs")}
          </pre>
        </div>
      ) : null}
    </div>
  );
}
