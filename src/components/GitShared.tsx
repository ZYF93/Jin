import { Check, ChevronLeft, GitBranch } from "lucide-react";
import type { GitBranch as GitBranchInfo } from "../../shared/ipc";
import { useT } from "../lib/i18n";
import { formatRelative } from "../lib/utils";
import { useJin } from "../state/useJin";
import { Spinner } from "./ui";

/**
 * Shared Git building blocks for the full-page Git view. (The old compact
 * left-drawer Git panel is gone; GitPage is the only Git surface.)
 */

export function statusTone(status: string): string {
  if (status === "A" || status === "?") return "text-[var(--success)]";
  if (status === "D" || status === "U") return "text-[var(--danger)]";
  if (status === "R" || status === "C") return "text-[var(--violet)]";
  return "text-[var(--warning)]";
}

/** Patch view for the commit selected via selectGitCommit; shared with GitPage. */
export function GitCommitDetailView({ onBack }: { onBack?: () => void }) {
  const t = useT();
  const detail = useJin((state) => state.gitDetail);
  const detailLoading = useJin((state) => state.gitDetailLoading);
  const selectCommit = useJin((state) => state.selectGitCommit);
  return (
    <div className="space-y-2.5">
      <button
        className="flex items-center gap-1 text-[11.5px] text-[var(--muted)] hover:text-[var(--text)]"
        onClick={() => {
          void selectCommit(null);
          onBack?.();
        }}
      >
        <ChevronLeft size={12} /> {t("git.history")}
      </button>
      {detailLoading || !detail ? (
        <div className="flex items-center justify-center gap-2 py-6 text-[11.5px] text-[var(--faint)]">
          <Spinner size={13} /> {t("git.loading")}
        </div>
      ) : (
        <>
          <div className="inner-panel p-3">
            <div className="font-mono-ui text-[11px] text-[var(--accent)]">{detail.shortHash}</div>
            <div className="mt-1 text-[12.5px] font-semibold break-words">{detail.subject}</div>
            {detail.body ? (
              <p className="mt-1.5 text-[11.5px] whitespace-pre-wrap text-[var(--muted)]">
                {detail.body}
              </p>
            ) : null}
            <div className="mt-2 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[11px] text-[var(--faint)]">
              <span>{detail.author}</span>
              <span>{formatRelative(detail.date)}</span>
              <span>{t("git.filesChanged", { count: detail.files.length })}</span>
            </div>
          </div>
          <pre className="max-h-[360px] overflow-auto rounded-lg border border-[var(--border)] bg-[var(--code-bg)] p-2.5 font-mono-ui text-[11px] leading-relaxed whitespace-pre text-[var(--muted)]">
            {detail.patch || t("git.detailEmpty")}
          </pre>
        </>
      )}
    </div>
  );
}

export function BranchSection({
  title,
  branches,
  current,
  upstream,
  busy,
  onSwitch,
}: {
  title: string;
  branches: GitBranchInfo[];
  current: string | null;
  upstream: string | null;
  busy: boolean;
  onSwitch: (name: string) => void;
}) {
  if (branches.length === 0) return null;
  return (
    <div className="mb-2">
      <div className="px-1.5 py-1 text-[11px] font-semibold tracking-wide text-[var(--faint)] uppercase">
        {title}
      </div>
      {branches.map((branch) => {
        const active = branch.remote ? branch.name === upstream : branch.name === current;
        return (
          <button
            key={branch.name}
            className={`flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left ${
              active
                ? "bg-[var(--accent-soft)] text-[var(--text)]"
                : "text-[var(--muted)] hover:bg-[var(--control)]"
            }`}
            onClick={() => onSwitch(branch.name)}
            disabled={busy || active}
            title={branch.name}
          >
            <GitBranch
              size={11}
              className={active ? "text-[var(--accent)]" : "text-[var(--faint)]"}
            />
            <span className="min-w-0 flex-1 truncate font-mono-ui text-[11.5px]">
              {branch.name}
            </span>
            {active ? <Check size={11} className="text-[var(--accent)]" /> : null}
          </button>
        );
      })}
    </div>
  );
}
