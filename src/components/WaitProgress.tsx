import { useEffect, useState } from "react";
import type { WaitProgress as WaitProgressData } from "../../shared/ipc";
import { formatElapsed, waitProgressPercent } from "../../shared/wait-progress";
import { useT } from "../lib/i18n";

/**
 * Unified waiting row (mid-change 18): stage label + sub-progress bar
 * (batch/step/script x/y when known) + elapsed clock ticked locally from
 * startedAt + cancellable hint. Used by the agent card, scan card, and
 * top bar so every long wait reads the same way.
 */
export function WaitProgressRow({
  progress,
  compact = false,
}: {
  progress: WaitProgressData | null | undefined;
  compact?: boolean;
}) {
  const t = useT();
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!progress) return;
    const timer = window.setInterval(() => setTick((value) => value + 1), 1000);
    return () => window.clearInterval(timer);
  }, [progress?.startedAt]);
  if (!progress) return null;
  const percent = waitProgressPercent(progress);
  const elapsed = formatElapsed(Date.now() - progress.startedAt);
  return (
    <div className={compact ? "min-w-0" : "mt-1.5"}>
      <div className="flex min-w-0 items-center gap-1.5 text-[11px] text-[var(--muted)]">
        <span className="min-w-0 truncate">{progress.label}</span>
        {progress.detail ? (
          <span className="min-w-0 truncate text-[var(--faint)]">· {progress.detail}</span>
        ) : null}
        <span className="font-mono-ui ml-auto shrink-0 text-[10.5px] text-[var(--faint)]">
          {t("wait.elapsed", { time: elapsed })}
        </span>
      </div>
      {percent !== null ? (
        <div
          className="mt-1 h-1 overflow-hidden rounded-full bg-[var(--border)]"
          role="progressbar"
          aria-valuenow={percent}
          aria-valuemin={0}
          aria-valuemax={100}
        >
          <div
            className="h-full rounded-full bg-[var(--accent)] transition-[width] duration-300"
            style={{ width: `${percent}%` }}
          />
        </div>
      ) : null}
      {!compact && progress.cancellable ? (
        <div className="mt-0.5 text-[10.5px] text-[var(--faint)]">{t("wait.cancellable")}</div>
      ) : null}
    </div>
  );
}
