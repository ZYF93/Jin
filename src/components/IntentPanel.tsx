import {
  AlertTriangle,
  ArrowUpRight,
  BookOpen,
  CheckCircle2,
  ChevronRight,
  Circle,
  CircleDot,
  Code2,
  Gauge,
  GitCommitHorizontal,
  GitPullRequest,
  History,
  Plug,
  RotateCcw,
  ScanSearch,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Wrench,
  XCircle,
} from "lucide-react";
import { useState } from "react";
import type { VersionState } from "../../shared/ledger/types";
import {
  failedConformance,
  hasFailedDrift,
  latestImplementation,
} from "../../shared/arch/conformance";
import { visibleChecks } from "../../shared/chat";
import type { ProposalView } from "../../shared/ipc";
import { isProviderConfigured } from "../../shared/provider";
import { useT } from "../lib/i18n";
import {
  formatCost,
  formatCount,
  formatDate,
  formatDuration,
  formatRate,
  formatRelative,
  isAgentWorkingPhase,
  isReviewing,
  localizeCheckDetail,
  localizeCheckName,
  localizeEvidence,
  localizeReuseReason,
  localizeReuseSummary,
  ordinalLabel,
  riskText,
  statusLabel,
  statusTone,
} from "../lib/utils";
import { useJin } from "../state/useJin";

function RiskList({ proposal }: { proposal: ProposalView }) {
  const t = useT();
  if (proposal.risks.length === 0) {
    return (
      <div className="flex items-center gap-2 text-[11.5px] text-[var(--success)]">
        <CheckCircle2 size={13} /> {t("intent.noRisks")}
      </div>
    );
  }
  return (
    <div className="space-y-1.5">
      {proposal.risks.map((risk) => {
        const copy = riskText(risk, proposal.diff, t);
        return (
          <div
            key={risk.id}
            className={[
              "flex items-start gap-2 rounded-lg border px-2.5 py-2",
              risk.level === "high"
                ? "border-[var(--danger)]/30 bg-[var(--danger)]/[0.06]"
                : risk.level === "medium"
                  ? "border-[var(--warning)]/30 bg-[var(--warning)]/[0.06]"
                  : "border-[var(--border)] bg-[var(--panel)]",
            ].join(" ")}
          >
            {risk.level === "high" ? (
              <ShieldAlert size={13} className="mt-0.5 shrink-0 text-[var(--danger)]" />
            ) : (
              <AlertTriangle
                size={13}
                className={`mt-0.5 shrink-0 ${
                  risk.level === "medium" ? "text-[var(--warning)]" : "text-[var(--faint)]"
                }`}
              />
            )}
            <div className="min-w-0">
              <div className="text-[12px] font-medium leading-snug">{copy.title}</div>
              <div className="mt-0.5 text-[11px] leading-relaxed text-[var(--muted)]">
                {copy.detail}
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}

function DiffStat({ proposal }: { proposal: ProposalView }) {
  const t = useT();
  const { added, removed, modified } = proposal.diff.summary;
  return (
    <div className="grid grid-cols-3 gap-1.5">
      <div className="rounded-lg border border-[var(--border)] bg-[var(--panel)] px-2 py-2 text-center">
        <div className="font-mono-ui text-[15px] font-semibold text-[var(--success)]">+{added}</div>
        <div className="mt-0.5 text-[11px] text-[var(--muted)]">{t("review.added")}</div>
      </div>
      <div className="rounded-lg border border-[var(--border)] bg-[var(--panel)] px-2 py-2 text-center">
        <div className="font-mono-ui text-[15px] font-semibold text-[var(--danger)]">
          −{removed}
        </div>
        <div className="mt-0.5 text-[11px] text-[var(--muted)]">{t("review.removed")}</div>
      </div>
      <div className="rounded-lg border border-[var(--border)] bg-[var(--panel)] px-2 py-2 text-center">
        <div className="font-mono-ui text-[15px] font-semibold text-[var(--warning)]">
          ~{modified}
        </div>
        <div className="mt-0.5 text-[11px] text-[var(--muted)]">{t("review.modified")}</div>
      </div>
    </div>
  );
}

function ProposalCard({ proposal }: { proposal: ProposalView }) {
  const t = useT();
  const reviewOpen = useJin((state) => state.reviewOpen);
  const setReviewOpen = useJin((state) => state.setReviewOpen);
  const rejectProposal = useJin((state) => state.rejectProposal);
  const busy = useJin((state) => state.busy);
  const stale = proposal.status === "stale";
  const ordinal = ordinalLabel(proposal.ordinal);

  // The exact authorization approval grants (task files + op/touch/
  // node-intent files + auto test companions), computed backend-side by
  // the same scope function implementation enforces.
  const whitelist = new Set<string>(proposal.authorizedPaths ?? []);
  const [showWhitelist, setShowWhitelist] = useState(false);

  const changeFor = (path: string): string => {
    for (const change of Object.values(proposal.diff.nodes)) {
      const node = change.after ?? change.before;
      if (node?.file === path) {
        return change.change === "added" ? "+" : change.change === "removed" ? "−" : "~";
      }
    }
    return "";
  };

  return (
    <div className="inner-panel overflow-hidden border-[var(--border-strong)]">
      <div className="flex items-center gap-2 border-b border-[var(--border)] bg-[var(--panel)] px-3 py-2">
        <span className={`chip ${stale ? "chip-danger" : "chip-warning"}`}>
          {stale ? <XCircle size={11} /> : <GitPullRequest size={11} />}
          {stale ? t("intent.staleReview") : t("intent.inReview")}
        </span>
        <span className="font-mono-ui text-[11px] text-[var(--muted)]">{ordinal}</span>
        <span className="ml-auto font-mono-ui text-[11px] text-[var(--faint)]">
          {formatRelative(proposal.createdAt)}
        </span>
      </div>
      <div className="p-3">
        <h3 className="text-[13.5px] leading-snug font-semibold tracking-tight">
          {proposal.intent.title}
        </h3>
        <p className="mt-1.5 line-clamp-3 text-[12px] leading-relaxed text-[var(--muted)]">
          {proposal.intent.goal}
        </p>
        <div className="mt-3">
          <DiffStat proposal={proposal} />
        </div>
        {proposal.costEstimate ? (
          <div
            className={`mt-2 flex items-center gap-1.5 text-[11.5px] ${
              proposal.costEstimate.overTokenBudget || proposal.costEstimate.overUsdBudget
                ? "text-[var(--danger)]"
                : "text-[var(--muted)]"
            }`}
            title={proposal.costEstimate.basis.join("; ")}
          >
            <Gauge size={12} className="shrink-0" />
            {t("intent.costEstimate")}: {proposal.costEstimate.summary}
            {proposal.costEstimate.overTokenBudget || proposal.costEstimate.overUsdBudget
              ? ` (${t("intent.costOverBudget")})`
              : ""}
          </div>
        ) : null}

        {whitelist.size > 0 ? (
          <div className="mt-3">
            <button
              className="flex w-full items-center justify-between text-[11px] font-medium text-[var(--muted)] transition-colors hover:text-[var(--text)]"
              onClick={() => setShowWhitelist((current) => !current)}
            >
              <span>{t("intent.fileWhitelist", { count: whitelist.size })}</span>
              <ChevronRight
                size={13}
                className={`transition-transform ${showWhitelist ? "rotate-90" : ""}`}
              />
            </button>
            {showWhitelist ? (
              <div className="mt-1.5 space-y-1">
                {[...whitelist].map((path) => {
                  const mark = changeFor(path);
                  return (
                    <div
                      key={path}
                      className="flex items-center justify-between rounded-md border border-[var(--border)] bg-[var(--panel)] px-2.5 py-1.5"
                    >
                      <span className="font-mono-ui truncate text-[11px] text-[var(--text)]">
                        {path}
                      </span>
                      {mark ? (
                        <span
                          className={`font-mono-ui ml-2 shrink-0 text-[11px] ${
                            mark === "+"
                              ? "text-[var(--success)]"
                              : mark === "−"
                                ? "text-[var(--danger)]"
                                : "text-[var(--warning)]"
                          }`}
                        >
                          {mark}
                        </span>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            ) : null}
          </div>
        ) : null}

        <div className="mt-3">
          <div className="mb-1.5 flex items-center gap-1.5">
            <span className="panel-title">{t("intent.risks")}</span>
            <span className="chip h-[20px] px-1.5 text-[11px]">{proposal.risks.length}</span>
          </div>
          <RiskList proposal={proposal} />
        </div>
        {proposal.reusePlan ? (
          <div className="mt-3 flex items-center gap-1.5 text-[11.5px] text-[var(--muted)]">
            <Code2 size={12} className="text-[var(--faint)]" />
            {t("intent.reusePlanCandidates", {
              count: proposal.reusePlan.candidates.length,
            })}
          </div>
        ) : null}
        <div className="mt-3.5 flex flex-col gap-2">
          <button
            className="btn btn-primary w-full"
            onClick={() => setReviewOpen(true)}
            disabled={reviewOpen}
          >
            <ShieldCheck size={14} />
            {stale ? t("review.replan") : t("intent.inspectReview")}
          </button>
          <button
            className="btn btn-danger w-full"
            disabled={Boolean(busy)}
            onClick={() => void rejectProposal()}
          >
            {t("common.reject")}
          </button>
        </div>
        {stale ? (
          <p className="mt-2.5 text-[11.5px] leading-relaxed text-[var(--danger)]">
            {t("intent.staleNote")}
          </p>
        ) : null}
      </div>
    </div>
  );
}

function ImplementationChecks({ version }: { version: VersionState }) {
  const t = useT();
  const snapshot = useJin((state) => state.app?.snapshot);
  const last = snapshot ? latestImplementation(snapshot, version) : null;
  if (!last) return null;
  const checks = last.checks ?? [];
  // Failures first: a capped view must never hide a failed check.
  const { visible, hidden, hiddenFailures } = visibleChecks(checks, 4);
  const failed = failedConformance(last);
  return (
    <div className="mt-2.5 space-y-1">
      <div className="flex items-center gap-1.5 text-[11px] text-[var(--faint)]">
        <GitCommitHorizontal size={11} />
        {t("intent.implCommit", {
          commit: last.gitCommit || t("intent.uncommitted"),
        })}
      </div>
      {visible.map((check) => (
        <div key={`${last.id}:${check.name}`} className="flex items-start gap-1.5 text-[11.5px]">
          {check.status === "pass" ? (
            <CheckCircle2 size={12} className="mt-0.5 shrink-0 text-[var(--success)]" />
          ) : check.status === "fail" ? (
            <XCircle size={12} className="mt-0.5 shrink-0 text-[var(--danger)]" />
          ) : (
            <Circle size={12} className="mt-0.5 shrink-0 text-[var(--faint)]" />
          )}
          <span className="min-w-0 text-[var(--muted)]">
            <span className="font-medium text-[var(--text)]">
              {localizeCheckName(check.name, t)}
            </span>{" "}
            {localizeCheckDetail(check.detail, t)}
          </span>
        </div>
      ))}
      {hidden > 0 ? (
        <div className="pl-[18px] text-[11px] text-[var(--faint)]">
          {hiddenFailures > 0
            ? t("intent.checksHiddenFailures", { count: hidden, failures: hiddenFailures })
            : t("intent.checksHidden", { count: hidden })}
        </div>
      ) : null}
      {failed.length > 0 ? (
        <div className="space-y-0.5 pl-[18px]">
          {failed.slice(0, 3).map((result, index) => (
            <div
              key={`${result.opId}:${index}`}
              className="line-clamp-2 text-[11px] leading-relaxed text-[var(--faint)]"
            >
              {result.evidence[0]
                ? localizeEvidence(result.evidence[0], t)
                : t("intent.conformanceFailed")}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function VersionRow({ version, current }: { version: VersionState; current: boolean }) {
  const t = useT();
  const snapshot = useJin((state) => state.app?.snapshot);
  const app = useJin((state) => state.app);
  const busy = useJin((state) => state.busy);
  const retryImplementation = useJin((state) => state.retryImplementation);
  const cancelVersion = useJin((state) => state.cancelVersion);
  const amendArchitecture = useJin((state) => state.amendArchitecture);
  const selectVersion = useJin((state) => state.selectVersion);
  const selected = useJin((state) => state.selectedVersionId === version.id);
  const replay = useJin((state) => state.versionReplay);
  const replayLoading = useJin((state) => state.versionReplayLoading);
  const replayError = useJin((state) => state.versionReplayError);
  const intent = snapshot?.intents[version.intentId];
  const selectedReplay = selected && replay?.versionId === version.id ? replay : null;
  const configured = isProviderConfigured(app?.settings.provider);
  const idle = app?.agent.phase === "idle" || app?.agent.phase === "error";
  // Mirror the backend entry guards: no retry/cancel/amend while a scan
  // runs, a proposal awaits decision, or the WAL is in repair mode —
  // those clicks only produced error toasts.
  const blocked =
    !idle ||
    app?.scan.phase === "scanning" ||
    isReviewing(app?.proposal ?? null) ||
    app?.wal.repairMode === true;
  const canRetry =
    configured &&
    !blocked &&
    intent?.mode !== "architecture" &&
    ["approved", "pending_implementation", "implemented", "verified"].includes(version.status);
  const canCancel =
    !blocked &&
    (version.status === "pending_implementation" ||
      version.status === "approved" ||
      version.status === "implemented" ||
      version.status === "verified");
  const canAmend =
    !blocked &&
    version.status === "implemented" &&
    hasFailedDrift(snapshot ? latestImplementation(snapshot, version) : null);
  return (
    <details
      className={`group border-b border-[var(--border)] last:border-0 ${
        selected ? "bg-[var(--accent-soft)]" : ""
      }`}
    >
      <summary
        className="hover-row flex cursor-pointer list-none items-start gap-2 px-3 py-2.5"
        onClick={() => void selectVersion(version.id)}
      >
        <span className="font-mono-ui mt-0.5 w-8 shrink-0 text-[11.5px] font-semibold text-[var(--accent)]">
          {version.ordinal ? `v${version.ordinal}` : "v—"}
        </span>
        <div className="min-w-0 flex-1">
          <div className="truncate text-[12px] font-medium">
            {intent?.title ?? t("common.unknownIntent")}
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-1.5">
            {(() => {
              const pendingImpl = version.status === "pending_implementation";
              const label = pendingImpl
                ? t("status.pending_implementation")
                : statusLabel(version.status);
              const chipClass = pendingImpl
                ? "chip-warning"
                : statusTone(version.status) === "success"
                  ? "chip-success"
                  : statusTone(version.status) === "danger"
                    ? "chip-danger"
                    : statusTone(version.status) === "accent"
                      ? "chip-accent"
                      : "";
              return (
                <span className={`chip h-[20px] px-1.5 text-[11px] ${chipClass}`}>{label}</span>
              );
            })()}
            <span className="text-[11px] text-[var(--faint)]">
              {formatDate(version.updatedAt || version.createdAt)}
            </span>
            {current ? (
              <span className="chip h-[20px] px-1.5 text-[11px]">{t("common.current")}</span>
            ) : null}
            {selected ? (
              <span className="chip chip-accent h-[20px] px-1.5 text-[11px]">
                {t("common.diff")}
              </span>
            ) : null}
          </div>
        </div>
        <ChevronRight
          size={13}
          className="mt-1 shrink-0 text-[var(--faint)] transition-transform group-open:rotate-90"
        />
      </summary>
      <div className="px-3 pb-3 pl-[48px]">
        {intent?.goal ? (
          <p className="text-[11.5px] leading-relaxed text-[var(--muted)]">{intent.goal}</p>
        ) : null}
        {intent && intent.tasks.length > 0 ? (
          <div className="mt-2 space-y-1">
            {intent.tasks.slice(0, 3).map((task) => (
              <div
                key={task.id}
                className="flex items-start gap-1.5 text-[11px] text-[var(--muted)]"
              >
                <span className="mt-1.5 h-1 w-1 shrink-0 rounded-full bg-[var(--faint)]" />
                <span>{task.title}</span>
              </div>
            ))}
          </div>
        ) : null}
        {selected ? (
          <div className="mt-2">
            {replayLoading ? (
              <div className="flex items-center gap-1.5 text-[11px] text-[var(--faint)]">
                <span className="status-dot live" />
                {t("intent.reconstructing")}
              </div>
            ) : replayError ? (
              <div className="text-[11px] leading-relaxed text-[var(--danger)]">{replayError}</div>
            ) : selectedReplay ? (
              <div className="rounded-lg border border-[var(--border)] bg-[var(--panel)] p-2">
                <div className="flex items-center gap-2 font-mono-ui text-[11px]">
                  <span className="text-[var(--success)]">
                    +{selectedReplay.diff.summary.added}
                  </span>
                  <span className="text-[var(--danger)]">
                    −{selectedReplay.diff.summary.removed}
                  </span>
                  <span className="text-[var(--warning)]">
                    ~{selectedReplay.diff.summary.modified}
                  </span>
                  <span className="ml-auto font-sans text-[11px] text-[var(--faint)]">
                    {selectedReplay.applied ? t("common.applied") : t("common.notApplied")}
                  </span>
                </div>
                <div className="mt-1 text-[11px] text-[var(--faint)]">
                  {selectedReplay.warnings.length > 0
                    ? t("intent.replayWarnings", {
                        count: selectedReplay.warnings.length,
                      })
                    : t("intent.hashesMatch")}
                </div>
              </div>
            ) : null}
          </div>
        ) : null}
        <ImplementationChecks version={version} />
        <div className="mt-2.5 flex flex-wrap gap-1.5">
          {canAmend ? (
            <button
              className="btn h-7 px-2.5 text-[11px]"
              disabled={Boolean(busy)}
              onClick={() => void amendArchitecture(version.id)}
            >
              <ScanSearch size={11} />
              {t("intent.amend")}
            </button>
          ) : null}
          {canRetry ? (
            <button
              className="btn h-7 px-2.5 text-[11px]"
              disabled={Boolean(busy)}
              onClick={() => void retryImplementation(version.id)}
            >
              <RotateCcw size={11} />
              {version.implementations.length > 0 ? t("intent.reRun") : t("intent.implement")}
            </button>
          ) : null}
          {canCancel ? (
            <button
              className="btn h-7 px-2.5 text-[11px] text-[var(--danger)]"
              disabled={Boolean(busy)}
              title={
                version.status === "implemented" || version.status === "verified"
                  ? t("intent.rollbackVersionHint")
                  : t("intent.cancelVersionHint")
              }
              onClick={() => void cancelVersion(version.id)}
            >
              <XCircle size={11} />
              {version.status === "implemented" || version.status === "verified"
                ? t("intent.rollbackVersion")
                : t("intent.cancelVersion")}
            </button>
          ) : null}
        </div>
      </div>
    </details>
  );
}

function HistorySection() {
  const t = useT();
  const snapshot = useJin((state) => state.app?.snapshot);
  if (!snapshot) return null;
  const versions = Object.values(snapshot.versions).sort(
    (a, b) => (b.ordinal ?? 0) - (a.ordinal ?? 0),
  );
  const current = versions.find((version) =>
    ["approved", "pending_implementation", "implemented", "verified"].includes(version.status),
  );
  return (
    <section>
      <div className="mb-2 flex items-center gap-2">
        <History size={13} className="text-[var(--faint)]" />
        <span className="panel-title">{t("intent.history")}</span>
        <span className="chip ml-auto h-[20px] px-1.5 text-[11px]">{versions.length}</span>
      </div>
      {versions.length === 0 ? (
        <div className="rounded-lg border border-dashed border-[var(--border)] px-3 py-4 text-center text-[11.5px] text-[var(--faint)]">
          {t("intent.noVersions")}
        </div>
      ) : (
        <div className="inner-panel overflow-hidden">
          {versions.map((version) => (
            <VersionRow key={version.id} version={version} current={version.id === current?.id} />
          ))}
        </div>
      )}
    </section>
  );
}

function DeliveryMetrics() {
  const t = useT();
  const app = useJin((state) => state.app);
  if (!app) return null;
  const { approval, drift, reuse, usage, delivery } = app.metrics;
  return (
    <div className="inner-panel p-2.5">
      <div className="flex items-center gap-2">
        <Gauge size={12} className="text-[var(--accent)]" />
        <span className="panel-title">{t("intent.deliveryMetrics")}</span>
        <span className="ml-auto text-[11px] text-[var(--faint)]">{t("intent.localUsage")}</span>
      </div>
      <div className="mt-2 grid grid-cols-2 gap-px overflow-hidden rounded-md border border-[var(--border)] bg-[var(--border)]">
        <div className="bg-[var(--panel)] px-2.5 py-2">
          <div className="text-[11px] text-[var(--faint)]">{t("intent.approvalMedian")}</div>
          <div className="font-mono-ui mt-0.5 text-[13px] font-semibold">
            {formatDuration(approval.medianMs)}
          </div>
          <div className="mt-0.5 text-[11px] text-[var(--faint)]">
            {approval.count > 0
              ? t("intent.approvedCount", { count: approval.count })
              : t("intent.noApprovals")}
          </div>
        </div>
        <div className="bg-[var(--panel)] px-2.5 py-2">
          <div className="text-[11px] text-[var(--faint)]">{t("intent.driftRate")}</div>
          <div className="font-mono-ui mt-0.5 text-[13px] font-semibold">
            {formatRate(drift.rate)}
          </div>
          <div className="mt-0.5 text-[11px] text-[var(--faint)]">
            {drift.implemented > 0
              ? t("intent.implementedCount", {
                  drifted: drift.drifted,
                  implemented: drift.implemented,
                })
              : t("intent.noImplementations")}
          </div>
        </div>
        <div className="bg-[var(--panel)] px-2.5 py-2">
          <div className="text-[11px] text-[var(--faint)]">{t("intent.reusePass")}</div>
          <div className="font-mono-ui mt-0.5 text-[13px] font-semibold">
            {formatRate(reuse.rate)}
          </div>
          <div className="mt-0.5 text-[11px] text-[var(--faint)]">
            {reuse.applicable > 0
              ? t("intent.reuseApplicable", {
                  passed: reuse.passed,
                  applicable: reuse.applicable,
                })
              : reuse.skipped > 0
                ? t("intent.reuseSkipped", { count: reuse.skipped })
                : t("intent.notChecked")}
          </div>
        </div>
        <div className="bg-[var(--panel)] px-2.5 py-2">
          <div className="text-[11px] text-[var(--faint)]">{t("intent.tokens")}</div>
          <div className="font-mono-ui mt-0.5 text-[13px] font-semibold">
            {formatCount(usage.totalTokens)}
          </div>
          <div className="mt-0.5 text-[11px] text-[var(--faint)]">
            {usage.calls > 0
              ? t("intent.usageCalls", {
                  cost: formatCost(usage.costUsd, usage.pricedCalls > 0),
                  count: usage.calls,
                })
              : t("intent.noProviderCalls")}
          </div>
        </div>
        <div className="bg-[var(--panel)] px-2.5 py-2">
          <div className="text-[11px] text-[var(--faint)]">{t("intent.firstPass")}</div>
          <div className="font-mono-ui mt-0.5 text-[13px] font-semibold">
            {formatRate(delivery.firstPassRate)}
          </div>
          <div className="mt-0.5 text-[11px] text-[var(--faint)]">
            {delivery.tasks > 0
              ? t("intent.firstPassDetail", {
                  passed: delivery.firstPass,
                  tasks: delivery.completed,
                  repair: delivery.averageRepairRounds ?? 0,
                })
              : t("intent.noDeliveryYet")}
          </div>
        </div>
        <div className="bg-[var(--panel)] px-2.5 py-2">
          <div className="text-[11px] text-[var(--faint)]">{t("intent.avgTokensPerTask")}</div>
          <div className="font-mono-ui mt-0.5 text-[13px] font-semibold">
            {delivery.averageTokensPerTask === null
              ? formatRate(null)
              : formatCount(delivery.averageTokensPerTask)}
          </div>
          <div className="mt-0.5 text-[11px] text-[var(--faint)]">
            {t("intent.deliveryCounts", {
              changes: delivery.requestChanges,
              undos: delivery.undos,
            })}
          </div>
        </div>
        <div className="bg-[var(--panel)] px-2.5 py-2">
          <div className="text-[11px] text-[var(--faint)]">{t("intent.scans")}</div>
          <div className="font-mono-ui mt-0.5 text-[13px] font-semibold">
            {formatCount(delivery.scans)}
          </div>
          <div className="mt-0.5 text-[11px] text-[var(--faint)]">
            {t("intent.scansDetail", {
              partial: delivery.scansPartial,
              tokens:
                delivery.averageScanTokens === null
                  ? formatRate(null)
                  : formatCount(delivery.averageScanTokens),
            })}
          </div>
        </div>
        <div className="bg-[var(--panel)] px-2.5 py-2">
          <div className="text-[11px] text-[var(--faint)]">{t("intent.deliveryMetrics")}</div>
          <div className="mt-0.5 text-[11px] leading-relaxed text-[var(--faint)]">
            {delivery.since
              ? t("intent.deliverySince", { date: delivery.since.slice(0, 10) })
              : t("intent.noDeliveryYet")}
          </div>
        </div>
      </div>
    </div>
  );
}

function ProjectHealth() {
  const t = useT();
  const app = useJin((state) => state.app);
  const openSettings = useJin((state) => state.openSettings);
  const busy = useJin((state) => state.busy);
  const mergeIntent = useJin((state) => state.mergeIntent);
  const retrySemantic = useJin((state) => state.retrySemantic);
  const scan = useJin((state) => state.scan);
  if (!app) return null;
  const reviewing = isReviewing(app.proposal);
  const missing = app.lsp.filter((server) => server.status === "missing");
  const warnings = [...new Set([...app.wal.warnings, ...(app.fold?.warnings ?? [])])];
  const conflicts = app.wal.conflicts;
  return (
    <section className="space-y-2">
      <div className="flex items-center gap-2">
        <Wrench size={13} className="text-[var(--faint)]" />
        <span className="panel-title">{t("intent.projectHealth")}</span>
      </div>

      <div className="inner-panel grid grid-cols-2 gap-px overflow-hidden bg-[var(--border)]">
        <div className="bg-[var(--panel)] px-2.5 py-2">
          <div className="text-[11px] text-[var(--faint)]">{t("intent.sourceFiles")}</div>
          <div className="font-mono-ui mt-0.5 text-[13px] font-semibold">
            {formatCount(app.scan.files)}
          </div>
        </div>
        <div className="bg-[var(--panel)] px-2.5 py-2">
          <div className="text-[11px] text-[var(--faint)]">{t("intent.symbols")}</div>
          <div className="font-mono-ui mt-0.5 text-[13px] font-semibold">
            {formatCount(app.scan.symbols)}
          </div>
        </div>
        <div className="bg-[var(--panel)] px-2.5 py-2">
          <div className="text-[11px] text-[var(--faint)]">{t("intent.graphEdges")}</div>
          <div className="font-mono-ui mt-0.5 text-[13px] font-semibold">
            {formatCount(app.scan.edges)}
          </div>
        </div>
        <div className="bg-[var(--panel)] px-2.5 py-2">
          <div className="text-[11px] text-[var(--faint)]">{t("intent.walRecords")}</div>
          <div className="font-mono-ui mt-0.5 text-[13px] font-semibold">
            {formatCount(app.wal.records)}
          </div>
        </div>
      </div>
      <div className="flex items-center gap-1.5 text-[11px] text-[var(--faint)]">
        <ScanSearch size={12} />
        {app.scan.message}
      </div>
      {app.scan.drift && !reviewing ? (
        <div className="rounded-lg border border-[var(--warning)]/30 bg-[var(--warning)]/[0.06] p-2.5">
          <div className="flex items-center gap-1.5 text-[11.5px] font-medium text-[var(--warning)]">
            <AlertTriangle size={13} className="shrink-0" />
            {t("intent.driftBanner", { severity: app.scan.drift.severity })} ·{" "}
            {t("intent.driftScope", { count: app.scan.drift.scopeFiles.length })}
          </div>
          <p className="mt-1 text-[11.5px] leading-relaxed text-[var(--muted)]">
            {app.scan.drift.warning}
          </p>
          <button
            className="btn mt-2 h-7 w-full text-[11px]"
            onClick={() => void scan({ incremental: app.scan.drift?.recommendation !== "full" })}
            disabled={
              Boolean(busy) || isAgentWorkingPhase(app.agent.phase) || app.scan.phase === "scanning"
            }
          >
            <ScanSearch size={12} />
            {app.scan.drift.recommendation === "full"
              ? t("intent.fullRescan")
              : t("intent.incrementalRescan")}
          </button>
        </div>
      ) : null}
      {app.scan.semanticRetryPending && !reviewing ? (
        <button
          className="flex w-full items-center gap-2 rounded-lg border border-[var(--warning)]/30 bg-[var(--warning)]/[0.06] px-2.5 py-2 text-left text-[11.5px] text-[var(--muted)] transition-colors hover:border-[var(--warning)]/50 hover:bg-[var(--warning)]/[0.1] disabled:opacity-50"
          onClick={() => void retrySemantic()}
          disabled={
            Boolean(busy) || isAgentWorkingPhase(app.agent.phase) || app.scan.phase === "scanning"
          }
        >
          <ScanSearch size={13} className="shrink-0 text-[var(--warning)]" />
          {t("session.semanticPartialButton")}
        </button>
      ) : null}

      <DeliveryMetrics />

      {app.wal.repairMode ? (
        <div className="rounded-lg border border-[var(--danger)]/30 bg-[var(--danger)]/[0.06] p-2.5 text-[11.5px] leading-relaxed text-[var(--muted)]">
          <strong className="font-semibold text-[var(--danger)]">{t("scan.walParseErrors")}</strong>{" "}
          — {t("intent.walRepairNote")}
        </div>
      ) : null}
      {conflicts.length > 0 ? (
        <div className="rounded-lg border border-[var(--danger)]/30 bg-[var(--danger)]/[0.06] p-2.5">
          <button
            className="flex w-full items-start gap-2 text-left"
            onClick={() => openSettings("team")}
          >
            <ShieldAlert size={13} className="mt-0.5 shrink-0 text-[var(--danger)]" />
            <span className="text-[11.5px] leading-relaxed text-[var(--muted)]">
              <strong className="font-semibold text-[var(--danger)]">
                {t("intent.walConflicts", { count: conflicts.length })}
              </strong>{" "}
              — {t("intent.walConflictsNote")}
            </span>
          </button>
          {!isReviewing(app.proposal) && !app.wal.repairMode ? (
            <button
              className="btn mt-2 h-7 w-full text-[11px]"
              disabled={Boolean(busy)}
              onClick={() => void mergeIntent()}
            >
              <GitPullRequest size={12} />
              {t("intent.createMergeIntent")}
            </button>
          ) : null}
        </div>
      ) : null}

      {warnings.length > 0 ? (
        <details className="inner-panel px-2.5 py-2">
          <summary className="cursor-pointer text-[11.5px] font-medium text-[var(--warning)]">
            {t("intent.walWarnings", { count: warnings.length })}
          </summary>
          <div className="mt-1.5 space-y-1">
            {warnings.slice(0, 5).map((warning) => (
              <div key={warning} className="text-[11px] leading-relaxed text-[var(--muted)]">
                {warning}
              </div>
            ))}
            {warnings.length > 5 ? (
              <div className="text-[11px] leading-relaxed text-[var(--faint)]">
                {t("intent.warningsHidden", { count: warnings.length - 5 })}
              </div>
            ) : null}
          </div>
        </details>
      ) : null}

      <button
        className="hover-row flex w-full items-center gap-2.5 rounded-lg border border-[var(--border)] px-2.5 py-2 text-left"
        onClick={() => openSettings("tools")}
      >
        <Plug size={13} className="shrink-0 text-[var(--accent)]" />
        <div className="min-w-0 flex-1">
          <div className="text-[12px] font-medium">
            {missing.length > 0
              ? t("intent.lspMissing", { count: missing.length })
              : t("intent.lspReady")}
          </div>
          <div className="mt-0.5 truncate text-[11px] text-[var(--faint)]">
            {t("intent.toolsSummary", {
              skills: app.tools.skills.length,
              mcp: app.tools.mcpServers.length,
            })}
          </div>
        </div>
        <ArrowUpRight size={13} className="shrink-0 text-[var(--faint)]" />
      </button>
    </section>
  );
}

export function IntentPanel() {
  const t = useT();
  const app = useJin((state) => state.app);
  const proposal = app?.proposal ?? null;
  const reviewing = isReviewing(proposal);
  const setReviewOpen = useJin((state) => state.setReviewOpen);
  const retryImplementation = useJin((state) => state.retryImplementation);
  const cancelVersion = useJin((state) => state.cancelVersion);
  const agentPhase = app?.agent.phase ?? "idle";
  const busy = useJin((state) => state.busy);
  const providerConfigured = isProviderConfigured(app?.settings.provider);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-3">
        {proposal && reviewing ? <ProposalCard proposal={proposal} /> : null}

        {proposal && proposal.status === "approved" ? (
          <div className="inner-panel p-3">
            <div className="flex items-center gap-2">
              {(() => {
                const version = app?.snapshot?.versions[proposal.id];
                const pendingImpl = version?.status === "pending_implementation";
                return pendingImpl ? (
                  <CircleDot size={14} className="shrink-0 text-[var(--warning)]" />
                ) : (
                  <ShieldCheck size={14} className="text-[var(--success)]" />
                );
              })()}
              <span className="text-[12.5px] font-semibold">{t("intent.latestApproval")}</span>
              {(() => {
                const version = app?.snapshot?.versions[proposal.id];
                const pendingImpl = version?.status === "pending_implementation";
                return pendingImpl ? (
                  <span className="chip chip-warning ml-auto h-[20px] px-1.5 text-[11px]">
                    {t("status.pending_implementation")}
                  </span>
                ) : (
                  <span className="chip chip-success ml-auto h-[20px] px-1.5 text-[11px]">
                    {t("intent.approved")}
                  </span>
                );
              })()}
            </div>
            <div className="mt-1.5 line-clamp-2 text-[12px] text-[var(--muted)]">
              {proposal.intent.title}
            </div>
            {providerConfigured &&
            !proposal.architectureOnly &&
            proposal.intent.mode !== "architecture" &&
            app?.scan.phase !== "scanning" &&
            !app?.wal.repairMode &&
            (agentPhase === "idle" || agentPhase === "error") ? (
              <button
                className="btn mt-2.5 h-8 w-full text-[11.5px]"
                disabled={Boolean(busy)}
                onClick={() => void retryImplementation(proposal.id)}
              >
                <RotateCcw size={12} />
                {t("intent.reRunImplementation")}
              </button>
            ) : null}
            {["pending_implementation", "approved"].includes(
              app?.snapshot?.versions[proposal.id]?.status ?? "",
            ) &&
            app?.scan.phase !== "scanning" &&
            !app?.wal.repairMode &&
            (agentPhase === "idle" || agentPhase === "error") ? (
              <button
                className="btn mt-1.5 h-8 w-full text-[11.5px] text-[var(--danger)]"
                disabled={Boolean(busy)}
                title={t("intent.cancelVersionHint")}
                onClick={() => void cancelVersion(proposal.id)}
              >
                <XCircle size={12} />
                {t("intent.cancelVersion")}
              </button>
            ) : null}
          </div>
        ) : null}

        {proposal && proposal.status === "rejected" ? (
          <div className="inner-panel flex items-center gap-2.5 p-3">
            <XCircle size={14} className="shrink-0 text-[var(--danger)]" />
            <div className="min-w-0 flex-1">
              <div className="text-[12px] font-semibold">{t("intent.latestRejected")}</div>
              <div className="truncate text-[11px] text-[var(--faint)]">
                {proposal.intent.title}
              </div>
            </div>
          </div>
        ) : null}

        {!proposal || (!reviewing && proposal.status !== "approved") ? (
          <div className="rounded-xl border border-dashed border-[var(--border)] bg-[var(--panel-soft)] p-4">
            <div className="flex items-center gap-2">
              <Sparkles size={14} className="text-[var(--accent)]" />
              <span className="text-[12.5px] font-semibold">{t("intent.startTitle")}</span>
            </div>
            <p className="mt-1.5 text-[11.5px] leading-relaxed text-[var(--muted)]">
              {t("intent.startDetail")}
            </p>
            <div className="mt-3 flex flex-wrap gap-1.5">
              <span className="chip h-[22px] text-[11px]">{t("intent.exampleFeature")}</span>
              <span className="chip h-[22px] text-[11px]">{t("intent.exampleRefactor")}</span>
              <span className="chip h-[22px] text-[11px]">{t("intent.exampleDrift")}</span>
            </div>
          </div>
        ) : null}

        {proposal && reviewing && proposal.reusePlan ? (
          <details className="inner-panel px-3 py-2.5">
            <summary className="flex cursor-pointer list-none items-center gap-2 text-[12px] font-medium text-[var(--muted)]">
              <BookOpen size={13} />
              {t("review.reusePlan", {
                count: proposal.reusePlan.candidates.length,
              })}
              <ChevronRight size={13} className="ml-auto" />
            </summary>
            <p className="mt-2 text-[11.5px] leading-relaxed text-[var(--faint)]">
              {localizeReuseSummary(proposal.reusePlan.summary, t)}
            </p>
            <div className="mt-2 space-y-1.5">
              {proposal.reusePlan.candidates.slice(0, 5).map((candidate) => (
                <div
                  key={`${candidate.path}:${candidate.symbol}`}
                  className="rounded-lg border border-[var(--border)] bg-[var(--panel)] p-2"
                >
                  <div className="font-mono-ui flex items-center gap-1.5 text-[11px] text-[var(--text)]">
                    <Code2 size={11} className="text-[var(--accent)]" />
                    <span className="truncate">{candidate.path}</span>
                  </div>
                  <div className="mt-0.5 line-clamp-1 text-[11px] text-[var(--faint)]">
                    {localizeReuseReason(candidate.reason, t)}
                  </div>
                </div>
              ))}
            </div>
            <button
              className="btn mt-2.5 h-8 w-full text-[11.5px]"
              onClick={() => setReviewOpen(true)}
            >
              {t("intent.inspectReview")}
            </button>
          </details>
        ) : null}

        <HistorySection />
        <ProjectHealth />
      </div>
      <div className="flex shrink-0 items-center gap-2 border-t border-[var(--border)] px-3 py-2 text-[11px] text-[var(--faint)]">
        <span className="status-dot success" />
        <span className="truncate">
          {app?.scan.phase === "ready" ? t("intent.factsReady") : t("intent.factsPending")}
        </span>
        <span className="ml-auto font-mono-ui">
          {app?.scan.updatedAt
            ? t("intent.updated", { time: formatRelative(app.scan.updatedAt) })
            : t("intent.notScanned")}
        </span>
      </div>
    </div>
  );
}
