import { ArrowRight, Pencil, RefreshCw, ShieldCheck, X } from "lucide-react";
import { useT } from "../lib/i18n";
import { isReviewing, ordinalLabel } from "../lib/utils";
import { useJin } from "../state/useJin";

export function ReviewBar() {
  const t = useT();
  const proposal = useJin((state) => state.app?.proposal ?? null);
  const setReviewOpen = useJin((state) => state.setReviewOpen);
  const rejectProposal = useJin((state) => state.rejectProposal);
  const replanStaleProposal = useJin((state) => state.replanStaleProposal);
  const busy = useJin((state) => state.busy);

  if (!proposal || !isReviewing(proposal)) return null;
  const stale = proposal.status === "stale";
  const { added, removed, modified } = proposal.diff.summary;
  const ordinal = ordinalLabel(proposal.ordinal);

  return (
    <div
      className={`flex shrink-0 items-center gap-3 border-b px-4 py-2.5 ${
        stale
          ? "border-[var(--danger)]/25 bg-[var(--danger)]/[0.06]"
          : "border-[var(--warning)]/25 bg-[var(--warning)]/[0.05]"
      }`}
    >
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2.5">
          <span
            className={`h-2 w-2 shrink-0 rounded-full ${stale ? "bg-[var(--danger)]" : "bg-[var(--warning)]"}`}
            aria-hidden="true"
          />
          <p className="min-w-0 truncate text-[12.5px] font-medium">
            {stale
              ? t(
                  proposal.staleReason === "code"
                    ? "reviewbar.staleCodeTitle"
                    : "reviewbar.staleTitle",
                )
              : t("reviewbar.pendingText", {
                  ordinal,
                  added,
                  updated: modified,
                  removed,
                })}
          </p>
        </div>
        <div className="mt-1 flex items-center gap-2 font-mono-ui text-[11px] text-[var(--faint)]">
          <span className="text-[var(--success)]">+{added}</span>
          <span className="text-[var(--danger)]">−{removed}</span>
          <span className="text-[var(--warning)]">~{modified}</span>
          <span>·</span>
          <span className="font-sans">
            {t("reviewbar.risks", {
              count: proposal.risks.length,
              display: proposal.risks.length,
            })}
          </span>
          {proposal.reusePlan ? (
            <>
              <span>·</span>
              <span className="font-sans">
                {t("reviewbar.reuse", {
                  count: proposal.reusePlan.candidates.length,
                  display: proposal.reusePlan.candidates.length,
                })}
              </span>
            </>
          ) : null}
          {stale ? (
            <>
              <span>·</span>
              <span className="font-sans text-[var(--danger)]">{t("reviewbar.staleNote")}</span>
            </>
          ) : null}
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        <button
          className="btn h-8 px-3 text-[11.5px]"
          disabled={Boolean(busy)}
          onClick={() => void rejectProposal()}
        >
          <X size={12} />
          {t("common.reject")}
        </button>
        {stale ? (
          <button
            className="btn btn-primary h-8 px-3 text-[11.5px]"
            disabled={Boolean(busy)}
            onClick={() => void replanStaleProposal()}
            title={t("review.replanHint")}
          >
            <RefreshCw size={12} />
            {t("reviewbar.replan")}
          </button>
        ) : (
          // Entry point only: the feedback input lives in the review
          // dialog (and the composer draft can be sent as feedback too).
          // Architecture-only proposals revise the same way.
          <button
            className="btn h-8 px-3 text-[11.5px]"
            disabled={Boolean(busy)}
            onClick={() => setReviewOpen(true)}
            title={t("review.requestChangesHint")}
          >
            <Pencil size={12} />
            {t("reviewbar.requestChanges")}
          </button>
        )}
        <button
          className={`${stale ? "btn" : "btn btn-primary"} h-8 px-3 text-[11.5px]`}
          onClick={() => setReviewOpen(true)}
        >
          <ShieldCheck size={12} />
          {stale
            ? t("review.staleApprove")
            : proposal.architectureOnly
              ? t("common.approve")
              : t("review.approveImplement")}
          <ArrowRight size={12} />
        </button>
      </div>
    </div>
  );
}
