import {
  AlertTriangle,
  CheckCircle2,
  GitPullRequest,
  Layers3,
  Pencil,
  RefreshCw,
  ShieldCheck,
  X,
  XCircle,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { EdgeChange, NodeChange, RiskHint } from "../../shared/arch/diff";
import type { MessageKey } from "../../shared/i18n";
import type { ProposalRevisionDiff, ProposalView } from "../../shared/ipc";
import { isEmptyRevisionDiff } from "../../shared/plan-revision-diff";
import { describeAssertion, describeBrowserAssertion } from "../../shared/constraints";
import { useT } from "../lib/i18n";
import {
  diffVisibleCounts,
  draftAfterFailedDispatch,
  formatRelative,
  isReviewing,
  localizeReuseReason,
  localizeReuseSummary,
  ordinalLabel,
  proposalTaskIssues,
  proposalWarnings,
  riskText,
} from "../lib/utils";
import { useJin } from "../state/useJin";
import { ArchitectureCanvas } from "./ArchitectureCanvas";
import { Modal, ModalHeader, Spinner } from "./ui";

function RiskIcon({ level }: { level: RiskHint["level"] }) {
  if (level === "high") return <XCircle size={12} className="text-[var(--danger)]" />;
  if (level === "medium") return <AlertTriangle size={12} className="text-[var(--warning)]" />;
  return <CheckCircle2 size={12} className="text-[var(--faint)]" />;
}

function ApprovalFlow({ architectureOnly }: { architectureOnly: boolean }) {
  const t = useT();
  const steps = [
    { label: t("approvalFlow.proposal"), state: "done" },
    { label: t("approvalFlow.approval"), state: "current" },
    ...(architectureOnly
      ? [{ label: t("approvalFlow.graphOnly"), state: "pending" as const }]
      : [
          { label: t("approvalFlow.implementation"), state: "pending" as const },
          { label: t("approvalFlow.verification"), state: "pending" as const },
        ]),
  ] as const;

  return (
    <ol
      className={`grid shrink-0 gap-2 border-b border-[var(--border)] bg-[var(--panel)] px-5 py-3 ${
        architectureOnly ? "grid-cols-3" : "grid-cols-4"
      }`}
      aria-label={t("approvalFlow.title")}
    >
      {steps.map((step, index) => (
        <li key={step.label} className="flex min-w-0 items-center gap-2">
          <span
            className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-full border text-[11px] font-medium ${
              step.state === "done"
                ? "border-[var(--success)]/40 bg-[var(--success)]/10 text-[var(--success)]"
                : step.state === "current"
                  ? "border-[var(--accent)]/50 bg-[var(--accent-soft)] text-[var(--accent)]"
                  : "border-[var(--border)] text-[var(--faint)]"
            }`}
          >
            {step.state === "done" ? <CheckCircle2 size={12} /> : index + 1}
          </span>
          <span
            className={`min-w-0 truncate text-[11.5px] ${
              step.state === "current" ? "font-semibold text-[var(--text)]" : "text-[var(--muted)]"
            }`}
          >
            {step.label}
          </span>
          {index < steps.length - 1 ? (
            <span className="ml-auto h-px min-w-2 flex-1 bg-[var(--border)]" />
          ) : null}
        </li>
      ))}
    </ol>
  );
}

/** Render one L1 node with its own intent plus every facet-level change beneath it. */
function NodeIntentCard({
  l1,
  proposal,
  t,
}: {
  l1: { l1Id: string; nodeIntents: import("../../shared/arch/types").NodeIntent[] };
  proposal: ProposalView;
  t: (key: MessageKey, params?: import("../../shared/i18n").TranslationParams) => string;
}) {
  const l1Node =
    proposal.targetSnapshot.nodes[l1.l1Id] ?? proposal.baseSnapshot.nodes[l1.l1Id] ?? null;
  const l1Change = proposal.diff.nodes[l1.l1Id];
  // Every facet child of this L1 that the proposal touches (added/removed/modified).
  const facetChanges = Object.values(proposal.diff.nodes).filter(
    (change) =>
      change.after?.level === "facet" &&
      (change.after.parentId === l1.l1Id || change.before?.parentId === l1.l1Id),
  );
  const focusReviewNode = useJin((state) => state.focusReviewNode);
  const reviewSelectedNodeId = useJin((state) => state.reviewSelectedNodeId);
  const selected = reviewSelectedNodeId === l1.l1Id;
  return (
    <div
      data-review-node-id={l1.l1Id}
      className={`inner-panel p-2.5 ${selected ? "!border-[var(--accent)]/60" : ""}`}
    >
      <button
        type="button"
        className="flex w-full cursor-pointer items-center gap-2 text-left"
        onClick={() => focusReviewNode(l1.l1Id)}
        title={t("review.focusInGraph")}
      >
        <span className="font-mono-ui truncate text-[12px] font-semibold text-[var(--accent)]">
          {l1Node?.name ?? l1.l1Id}
        </span>
        {l1Change?.change ? (
          <span
            className={`chip h-[20px] px-1.5 text-[10.5px] ${
              l1Change.change === "added"
                ? "text-[var(--success)]"
                : l1Change.change === "removed"
                  ? "text-[var(--danger)]"
                  : "text-[var(--warning)]"
            }`}
          >
            {t(`review.nodeChange.${l1Change.change}` as MessageKey)}
          </span>
        ) : null}
        {l1Node ? (
          <span className="ml-auto font-mono-ui text-[10.5px] text-[var(--faint)]">
            {l1Node.level} · {l1Node.kind}
            {l1Node.file ? ` · ${l1Node.file}` : ""}
          </span>
        ) : null}
      </button>
      {l1Node?.responsibility ? (
        <div className="mt-1 text-[11px] leading-relaxed text-[var(--muted)]">
          {l1Node.responsibility}
        </div>
      ) : null}
      {l1.nodeIntents.map((nodeIntent) => (
        <div key={nodeIntent.facetId ?? "node"} className="mt-2 text-[11.5px]">
          <span className="text-[11px] font-semibold text-[var(--muted)]">
            {t("review.nodeIntentStatement")}
          </span>
          <div className="mt-0.5 leading-relaxed text-[var(--text)]">{nodeIntent.statement}</div>
          {nodeIntent.assertions?.length ? (
            <div className="mt-1 space-y-0.5">
              <span className="text-[11px] font-semibold text-[var(--muted)]">
                {t("review.nodeAssertions")}
              </span>
              {nodeIntent.assertions.map((assertion, index) => (
                <div
                  key={index}
                  className="font-mono-ui flex items-start gap-1.5 text-[11px] leading-relaxed text-[var(--muted)]"
                >
                  <ShieldCheck size={11} className="mt-0.5 shrink-0 text-[var(--accent)]" />
                  <span className="break-words">{describeAssertion(assertion)}</span>
                </div>
              ))}
            </div>
          ) : null}
          {nodeIntent.browserAssertions?.length ? (
            <div className="mt-1 space-y-0.5">
              <span className="text-[11px] font-semibold text-[var(--muted)]">
                {t("review.browserAssertions")}
              </span>
              {nodeIntent.browserAssertions.map((assertion, index) => (
                <div
                  key={index}
                  className="font-mono-ui flex items-start gap-1.5 text-[11px] leading-relaxed text-[var(--muted)]"
                >
                  <ShieldCheck size={11} className="mt-0.5 shrink-0 text-[var(--accent)]" />
                  <span className="break-words">{describeBrowserAssertion(assertion)}</span>
                </div>
              ))}
            </div>
          ) : null}
        </div>
      ))}
      {facetChanges.length > 0 ? (
        <div className="mt-2">
          <div className="text-[11px] font-semibold uppercase tracking-wide text-[var(--faint)]">
            {t("review.facetIntents")} ({facetChanges.length})
          </div>
          <div className="mt-1.5 space-y-1">
            {facetChanges.map((change) => {
              const facet = change.after ?? change.before;
              if (!facet) return null;
              const intentForFacet = l1.nodeIntents.find(
                (nodeIntent) => nodeIntent.facetId === change.id,
              );
              return (
                <button
                  type="button"
                  key={change.id}
                  data-review-node-id={change.id}
                  onClick={() => focusReviewNode(change.id)}
                  title={t("review.focusInGraph")}
                  className={`block w-full cursor-pointer rounded-md border bg-[var(--panel)] px-2 py-1.5 text-left hover:border-[var(--accent)]/45 ${
                    reviewSelectedNodeId === change.id
                      ? "border-[var(--accent)]/60"
                      : "border-[var(--border)]"
                  }`}
                >
                  <div className="flex items-center gap-1.5">
                    <span className="font-mono-ui text-[11.5px] font-semibold text-[var(--text)]">
                      {facet.name}
                    </span>
                    <span
                      className={`chip h-[19px] px-1.5 text-[10.5px] ${
                        change.change === "added"
                          ? "text-[var(--success)]"
                          : change.change === "removed"
                            ? "text-[var(--danger)]"
                            : "text-[var(--warning)]"
                      }`}
                    >
                      {t(`review.nodeChange.${change.change}` as MessageKey)}
                    </span>
                    <span className="ml-auto text-[10.5px] text-[var(--faint)]">{facet.kind}</span>
                  </div>
                  {intentForFacet?.statement ? (
                    <div className="mt-1 text-[11px] leading-relaxed text-[var(--muted)]">
                      {intentForFacet.statement}
                    </div>
                  ) : null}
                  {change.fields.length > 0 ? (
                    <div className="mt-0.5 font-mono-ui text-[10.5px] text-[var(--faint)]">
                      {change.fields.join(", ")}
                    </div>
                  ) : null}
                </button>
              );
            })}
          </div>
        </div>
      ) : l1.nodeIntents.length === 0 ? (
        <div className="mt-1.5 text-[11px] text-[var(--faint)]">{t("review.noFacetChanges")}</div>
      ) : null}
    </div>
  );
}

/** One compact row describing a single node change with field-level diff. */
function NodeChangeRow({
  change,
  t,
}: {
  change: NodeChange;
  t: (key: MessageKey, params?: import("../../shared/i18n").TranslationParams) => string;
}) {
  const node = change.after ?? change.before;
  if (!node) return null;
  const changeLabel_ = t(`review.nodeChange.${change.change}` as MessageKey);
  const chipClass =
    change.change === "added"
      ? "text-[var(--success)]"
      : change.change === "removed"
        ? "text-[var(--danger)]"
        : "text-[var(--warning)]";
  const glyph = change.change === "added" ? "+" : change.change === "removed" ? "−" : "~";
  const focusReviewNode = useJin((state) => state.focusReviewNode);
  const reviewSelectedNodeId = useJin((state) => state.reviewSelectedNodeId);
  return (
    <button
      type="button"
      data-review-node-id={change.id}
      onClick={() => focusReviewNode(change.id)}
      title={t("review.focusInGraph")}
      className={`block w-full cursor-pointer rounded-md border bg-[var(--panel)] px-2.5 py-2 text-left hover:border-[var(--accent)]/45 ${
        reviewSelectedNodeId === change.id ? "border-[var(--accent)]/60" : "border-[var(--border)]"
      }`}
    >
      <div className="flex items-center gap-1.5">
        <span className={`font-mono-ui text-[11px] font-bold ${chipClass}`}>{glyph}</span>
        <span className="font-mono-ui min-w-0 flex-1 truncate text-[11.5px] font-semibold text-[var(--text)]">
          {node.name}
        </span>
        <span className={`chip h-[19px] shrink-0 px-1.5 text-[10.5px] ${chipClass}`}>
          {changeLabel_}
        </span>
        <span className="ml-auto shrink-0 font-mono-ui text-[10px] text-[var(--faint)]">
          {node.level} · {node.kind}
        </span>
      </div>
      {node.file ? (
        <div className="mt-0.5 font-mono-ui truncate text-[10.5px] text-[var(--faint)]">
          {node.file}
        </div>
      ) : null}
      {change.change === "modified" && change.fields.length > 0 ? (
        <div className="mt-1.5 space-y-0.5">
          {change.fields.slice(0, 6).map((field) => {
            const nodeField = (
              node: import("../../shared/arch/types").ArchNode | null,
              f: string,
            ): string => {
              if (!node) return "—";
              switch (f) {
                case "responsibility":
                  return node.responsibility || "—";
                case "name":
                  return node.name || "—";
                case "file":
                  return node.file || "—";
                case "path":
                  return node.path || "—";
                case "symbol":
                  return node.symbol || "—";
                case "status":
                  return node.status || "—";
                case "kind":
                  return node.kind || "—";
                case "level":
                  return node.level || "—";
                case "parentId":
                  return node.parentId || "—";
                default:
                  return "—";
              }
            };
            const beforeVal = nodeField(change.before, field);
            const afterVal = nodeField(change.after, field);
            return (
              <div key={field} className="flex items-baseline gap-1.5 text-[10.5px]">
                <span className="font-mono-ui shrink-0 text-[var(--faint)]">{field}:</span>
                <span className="min-w-0 truncate text-[var(--muted)] line-through decoration-[var(--danger)]/50">
                  {String(beforeVal ?? "—")}
                </span>
                <span className="shrink-0 text-[var(--faint)]">→</span>
                <span className="min-w-0 truncate font-medium text-[var(--text)]">
                  {String(afterVal ?? "—")}
                </span>
              </div>
            );
          })}
          {change.fields.length > 6 ? (
            <div className="text-[10px] text-[var(--faint)]">
              {t("review.moreFields", { count: change.fields.length - 6 })}
            </div>
          ) : null}
        </div>
      ) : null}
      {change.change === "added" && node.responsibility ? (
        <div className="mt-1 truncate text-[10.5px] leading-relaxed text-[var(--muted)]">
          {node.responsibility}
        </div>
      ) : null}
      {change.change === "removed" && node.responsibility ? (
        <div className="mt-1 truncate text-[10.5px] leading-relaxed text-[var(--faint)] line-through">
          {node.responsibility}
        </div>
      ) : null}
    </button>
  );
}

/** One compact row describing a single edge change. */
function EdgeChangeRow({
  change,
  baseSnapshot,
  t,
}: {
  change: EdgeChange;
  baseSnapshot: ProposalView["baseSnapshot"];
  t: (key: MessageKey, params?: import("../../shared/i18n").TranslationParams) => string;
}) {
  const edge = change.after ?? change.before;
  if (!edge) return null;
  const nodes = baseSnapshot.nodes;
  const fromName = nodes[edge.from]?.name ?? edge.from;
  const toName = nodes[edge.to]?.name ?? edge.to;
  const label =
    change.change === "added"
      ? t("review.edgeAdded")
      : change.change === "removed"
        ? t("review.edgeRemoved")
        : t("review.edgeModified");
  const chipClass =
    change.change === "added"
      ? "text-[var(--success)]"
      : change.change === "removed"
        ? "text-[var(--danger)]"
        : "text-[var(--warning)]";
  const glyph = change.change === "added" ? "+" : change.change === "removed" ? "−" : "~";
  const focusReviewNode = useJin((state) => state.focusReviewNode);
  return (
    <div className="flex items-center gap-1.5 rounded-md border border-[var(--border)] bg-[var(--panel)] px-2.5 py-1.5">
      <span className={`font-mono-ui text-[11px] font-bold ${chipClass}`}>{glyph}</span>
      <span className="font-mono-ui min-w-0 flex-1 truncate text-[11px] text-[var(--text)]">
        <button
          type="button"
          className="cursor-pointer hover:text-[var(--accent)] hover:underline"
          onClick={() => focusReviewNode(edge.from)}
          title={t("review.focusInGraph")}
        >
          {fromName}
        </button>
        <span className="text-[var(--faint)]"> -[{edge.kind}]→ </span>
        <button
          type="button"
          className="cursor-pointer hover:text-[var(--accent)] hover:underline"
          onClick={() => focusReviewNode(edge.to)}
          title={t("review.focusInGraph")}
        >
          {toName}
        </button>
      </span>
      <span className={`chip h-[18px] shrink-0 px-1.5 text-[10px] ${chipClass}`}>{label}</span>
    </div>
  );
}

/**
 * A field-level diff section for the review dialog sidebar. Shows every node
 * and edge the proposal touches, with before → after values for modified
 * fields. Collapsed by default when the list is long.
 */
function DiffChangesSection({
  proposal,
  t,
}: {
  proposal: ProposalView;
  t: (key: MessageKey, params?: import("../../shared/i18n").TranslationParams) => string;
}) {
  const nodeChanges = Object.values(proposal.diff.nodes);
  const edgeChanges = Object.values(proposal.diff.edges);
  const total = nodeChanges.length + edgeChanges.length;
  // Long lists start as a 10-row preview; expanding reveals every row.
  const [expanded, setExpanded] = useState(total <= 14);
  if (total === 0) return null;
  const {
    nodeShown: nodeCount,
    edgeShown: edgeCount,
    hidden,
  } = diffVisibleCounts(nodeChanges.length, edgeChanges.length, expanded);
  const nodeShown = nodeChanges.slice(0, nodeCount);
  const edgeShown = edgeChanges.slice(0, edgeCount);
  return (
    <section>
      <div className="mb-1.5 flex items-center gap-2">
        <span className="panel-title">{t("review.nodeChangesTitle")}</span>
        <span className="chip h-[19px] px-1.5 text-[10.5px]">{total}</span>
        <button
          type="button"
          className="ml-auto text-[10.5px] text-[var(--accent)] hover:underline"
          onClick={() => setExpanded((v) => !v)}
        >
          {expanded ? t("review.collapse") : t("review.expand")}
        </button>
      </div>
      <p className="mb-2 text-[10.5px] leading-relaxed text-[var(--faint)]">
        {t("review.nodeChangesHint")}
      </p>
      {expanded || hidden < total ? (
        <div className="space-y-1">
          {nodeShown.map((change) => (
            <NodeChangeRow key={change.id} change={change} t={t} />
          ))}
          {edgeShown.map((change) => (
            <EdgeChangeRow
              key={change.id}
              change={change}
              baseSnapshot={proposal.baseSnapshot}
              t={t}
            />
          ))}
          {hidden > 0 ? (
            <button
              type="button"
              className="text-[11px] font-medium text-[var(--accent)] hover:underline"
              onClick={() => setExpanded(true)}
            >
              {t("review.moreChanges", { count: hidden })} ·{" "}
              {t("review.expandAll", { count: total })}
            </button>
          ) : null}
        </div>
      ) : (
        <div className="text-[10.5px] text-[var(--faint)]">
          {t("review.expandToView", { count: total })}
        </div>
      )}
    </section>
  );
}

/**
 * Old-vs-new summary for a revised proposal (request-changes / stale
 * re-plan): what moved since the version the reviewer already read, so
 * re-review can focus on the delta instead of the whole plan.
 */
function RevisionDiffSection({ diff }: { diff: ProposalRevisionDiff }) {
  const t = useT();
  const lines: string[] = [];
  if (diff.titleChanged || diff.goalChanged) lines.push(t("review.revisionTitleGoal"));
  for (const title of diff.tasksAdded) lines.push(t("review.revisionTaskAdded", { title }));
  for (const title of diff.tasksRemoved) lines.push(t("review.revisionTaskRemoved", { title }));
  for (const task of diff.tasksChanged) {
    lines.push(
      t("review.revisionTaskChanged", {
        title: task.title,
        changes: task.changes
          .map((change) =>
            t(
              change === "files" ? "review.revisionChangeFiles" : "review.revisionChangeAcceptance",
            ),
          )
          .join(", "),
      }),
    );
  }
  if (diff.filesAdded.length)
    lines.push(t("review.revisionFilesAdded", { paths: diff.filesAdded.join(", ") }));
  if (diff.filesRemoved.length)
    lines.push(t("review.revisionFilesRemoved", { paths: diff.filesRemoved.join(", ") }));
  if (diff.opsAdded.length)
    lines.push(t("review.revisionOpsAdded", { ops: diff.opsAdded.join(", ") }));
  if (diff.opsRemoved.length)
    lines.push(t("review.revisionOpsRemoved", { ops: diff.opsRemoved.join(", ") }));
  if (
    diff.nodeIntentsChanged.length ||
    diff.nodeIntentsAdded.length ||
    diff.nodeIntentsRemoved.length
  )
    lines.push(
      t("review.revisionNodeIntents", {
        changed: diff.nodeIntentsChanged.join(", ") || "-",
        added: diff.nodeIntentsAdded.join(", ") || "-",
        removed: diff.nodeIntentsRemoved.join(", ") || "-",
      }),
    );
  return (
    <div className="rounded-lg border border-[var(--accent)]/35 bg-[var(--accent)]/[0.06] p-3">
      <div className="flex items-center gap-1.5 text-[12px] font-semibold text-[var(--accent)]">
        <RefreshCw size={13} />
        {t("review.revisionTitle")}
      </div>
      {diff.feedback ? (
        <p className="mt-1 text-[11.5px] leading-relaxed text-[var(--muted)]">
          {t("review.revisionFeedback", { feedback: diff.feedback })}
        </p>
      ) : null}
      {isEmptyRevisionDiff(diff) ? (
        <p className="mt-1.5 text-[11.5px] leading-relaxed text-[var(--text)]">
          {t("review.revisionEmpty")}
        </p>
      ) : (
        <ul className="mt-1.5 space-y-1">
          {lines.map((line, index) => (
            <li
              key={index}
              className="text-[11.5px] leading-relaxed break-words text-[var(--text)]"
            >
              {line}
            </li>
          ))}
        </ul>
      )}
      {diff.tasksUnchanged > 0 ? (
        <p className="mt-1.5 text-[11px] text-[var(--faint)]">
          {t("review.revisionTasksUnchanged", { count: diff.tasksUnchanged })}
        </p>
      ) : null}
    </div>
  );
}

function ReviewDetails({ proposal }: { proposal: ProposalView }) {
  const t = useT();
  const reviewSelectedNodeId = useJin((state) => state.reviewSelectedNodeId);
  const rootRef = useRef<HTMLDivElement>(null);
  // Canvas → sidebar: keep the clicked module's card in view.
  useEffect(() => {
    if (!reviewSelectedNodeId || !rootRef.current) return;
    rootRef.current
      .querySelector(`[data-review-node-id="${CSS.escape(reviewSelectedNodeId)}"]`)
      ?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [reviewSelectedNodeId]);
  const intent = proposal.intent;
  const nodes = intent.nodeIntents;
  const stale = proposal.status === "stale";
  // Group node intents by their L1 node so each L1 card can also show every
  // facet-level change the proposal makes beneath it.
  const l1Order: string[] = [];
  const l1Intents = new Map<string, import("../../shared/arch/types").NodeIntent[]>();
  for (const nodeIntent of nodes) {
    if (!l1Order.includes(nodeIntent.nodeId)) l1Order.push(nodeIntent.nodeId);
    l1Intents.set(nodeIntent.nodeId, [...(l1Intents.get(nodeIntent.nodeId) ?? []), nodeIntent]);
  }
  const groupedL1 = l1Order.map((l1Id) => ({ l1Id, nodeIntents: l1Intents.get(l1Id) ?? [] }));

  const warnings = proposalWarnings(proposal);
  const taskCheck = proposalTaskIssues(proposal);
  const issueByTask = new Map(taskCheck.issues.map((issue) => [issue.taskId, issue]));

  return (
    <div ref={rootRef} className="space-y-4 p-4">
      {proposal.revisionDiff ? <RevisionDiffSection diff={proposal.revisionDiff} /> : null}

      {warnings.length > 0 ? (
        <div className="rounded-lg border border-[var(--warning)]/35 bg-[var(--warning)]/[0.07] p-3">
          <div className="flex items-center gap-1.5 text-[12px] font-semibold text-[var(--warning)]">
            <AlertTriangle size={13} />
            {t("review.warningsTitle", { count: warnings.length })}
          </div>
          <p className="mt-1 text-[11.5px] leading-relaxed text-[var(--muted)]">
            {t("review.warningsHint")}
          </p>
          <ul className="mt-1.5 space-y-1">
            {warnings.map((warning, index) => (
              <li
                key={index}
                className="flex items-start gap-1.5 text-[11.5px] leading-relaxed text-[var(--text)]"
              >
                <span className="mt-1.5 h-1 w-1 shrink-0 rounded-full bg-[var(--warning)]" />
                <span className="min-w-0 break-words">{warning}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {taskCheck.blocked ? (
        <div className="rounded-lg border border-[var(--danger)]/35 bg-[var(--danger)]/[0.07] p-3">
          <div className="flex items-center gap-1.5 text-[12px] font-semibold text-[var(--danger)]">
            <XCircle size={13} />
            {t("review.planIncomplete")}
          </div>
          <ul className="mt-1.5 space-y-1 text-[11.5px] leading-relaxed text-[var(--muted)]">
            {taskCheck.noTasks ? <li>{t("review.planNoTasks")}</li> : null}
            {taskCheck.issues.map((issue) => (
              <li key={issue.taskId}>
                <span className="font-medium text-[var(--text)]">{issue.title}</span>
                {issue.missingFiles ? <> — {t("review.taskMissingFiles")}</> : null}
                {issue.missingAcceptance ? <> — {t("review.taskMissingAcceptance")}</> : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {stale ? (
        <div className="rounded-lg border border-[var(--danger)]/30 bg-[var(--danger)]/[0.06] p-3 text-[11.5px] leading-relaxed text-[var(--muted)]">
          <strong className="font-semibold text-[var(--danger)]">
            {t("review.staleBannerStrong")}
          </strong>{" "}
          {proposal.staleReason === "code"
            ? t("review.staleCodeBanner", {
                paths: (proposal.driftedPaths ?? []).join(", "),
              })
            : t("review.staleBanner")}
        </div>
      ) : null}

      <section>
        <div className="flex items-center gap-2">
          <span className="chip chip-warning">
            <GitPullRequest size={11} /> {stale ? t("review.stale") : t("review.inReview")}
          </span>
          <span className="font-mono-ui text-[11px] text-[var(--muted)]">
            {ordinalLabel(proposal.ordinal)}
          </span>
          <span className="ml-auto font-mono-ui text-[11px] text-[var(--faint)]">
            {formatRelative(proposal.createdAt)}
          </span>
        </div>
        <h3 className="mt-2.5 text-[16px] leading-tight font-semibold tracking-tight">
          {intent.title}
        </h3>
        <p className="mt-2 text-[12.5px] leading-relaxed text-[var(--muted)]">{intent.goal}</p>
      </section>

      <div className="grid grid-cols-3 gap-2">
        <div className="inner-panel px-2 py-2 text-center">
          <div className="font-mono-ui text-[16px] font-semibold text-[var(--success)]">
            +{proposal.diff.summary.added}
          </div>
          <div className="mt-0.5 text-[11px] text-[var(--muted)]">{t("review.added")}</div>
        </div>
        <div className="inner-panel px-2 py-2 text-center">
          <div className="font-mono-ui text-[16px] font-semibold text-[var(--danger)]">
            −{proposal.diff.summary.removed}
          </div>
          <div className="mt-0.5 text-[11px] text-[var(--muted)]">{t("review.removed")}</div>
        </div>
        <div className="inner-panel px-2 py-2 text-center">
          <div className="font-mono-ui text-[16px] font-semibold text-[var(--warning)]">
            ~{proposal.diff.summary.modified}
          </div>
          <div className="mt-0.5 text-[11px] text-[var(--muted)]">{t("review.modified")}</div>
        </div>
      </div>

      <DiffChangesSection key={proposal.id} proposal={proposal} t={t} />

      <section>
        <div className="panel-title mb-2">{t("review.tasks")}</div>
        <div className="space-y-2">
          {intent.tasks.map((task) => {
            const issue = issueByTask.get(task.id);
            return (
              <div
                key={task.id}
                className={`inner-panel flex items-start gap-2.5 p-2.5 ${
                  issue ? "!border-[var(--danger)]/45 bg-[var(--danger)]/[0.05]" : ""
                }`}
              >
                <span className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded border border-[var(--border-strong)] text-[10px] text-[var(--accent)]">
                  {task.status === "done" ? "✓" : ""}
                </span>
                <div className="min-w-0">
                  <div className="text-[12px] font-medium leading-snug">{task.title}</div>
                  {task.files?.length ? (
                    <div className="font-mono-ui mt-1 text-[11px] leading-relaxed text-[var(--muted)]">
                      {t("common.files")}: {task.files.join(", ")}
                    </div>
                  ) : null}
                  {task.acceptance.length > 0 ? (
                    <div className="mt-1.5 space-y-1">
                      {task.acceptance.map((item) => (
                        <div
                          key={item}
                          className="flex items-start gap-1.5 text-[11px] leading-relaxed text-[var(--muted)]"
                        >
                          <span className="mt-1.5 h-1 w-1 shrink-0 rounded-full bg-[var(--faint)]" />
                          <span>{item}</span>
                        </div>
                      ))}
                    </div>
                  ) : null}
                  {task.assertions?.length ? (
                    <div className="mt-1.5 space-y-1">
                      <div className="text-[11px] font-semibold text-[var(--muted)]">
                        {t("review.assertions")}
                      </div>
                      {task.assertions.map((assertion, index) => (
                        <div
                          key={index}
                          className="font-mono-ui flex items-start gap-1.5 text-[11px] leading-relaxed text-[var(--muted)]"
                        >
                          <ShieldCheck size={11} className="mt-0.5 shrink-0 text-[var(--accent)]" />
                          <span className="break-words">{describeAssertion(assertion)}</span>
                        </div>
                      ))}
                    </div>
                  ) : null}
                  {task.browserAssertions?.length ? (
                    <div className="mt-1.5 space-y-1">
                      <div className="text-[11px] font-semibold text-[var(--muted)]">
                        {t("review.browserAssertions")}
                      </div>
                      {task.browserAssertions.map((assertion, index) => (
                        <div
                          key={index}
                          className="font-mono-ui flex items-start gap-1.5 text-[11px] leading-relaxed text-[var(--muted)]"
                        >
                          <ShieldCheck size={11} className="mt-0.5 shrink-0 text-[var(--accent)]" />
                          <span className="break-words">{describeBrowserAssertion(assertion)}</span>
                        </div>
                      ))}
                    </div>
                  ) : null}
                  {issue?.missingFiles ? (
                    <div className="mt-1.5 flex items-start gap-1.5 text-[11px] font-medium leading-relaxed text-[var(--danger)]">
                      <XCircle size={11} className="mt-0.5 shrink-0" />
                      {t("review.taskMissingFiles")}
                    </div>
                  ) : null}
                  {issue?.missingAcceptance ? (
                    <div className="mt-1 flex items-start gap-1.5 text-[11px] font-medium leading-relaxed text-[var(--danger)]">
                      <XCircle size={11} className="mt-0.5 shrink-0" />
                      {t("review.taskMissingAcceptance")}
                    </div>
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>
      </section>

      <section>
        <div className="panel-title mb-2">
          {t("review.nodeIntents")}{" "}
          <span className="text-[var(--faint)]">
            ({groupedL1.length ? groupedL1.length : nodes.length})
          </span>
        </div>
        {nodes.length === 0 ? (
          <div className="rounded-lg border border-dashed border-[var(--border)] px-3 py-3 text-[11.5px] leading-relaxed text-[var(--faint)]">
            {t("review.structuralOnly")}
          </div>
        ) : groupedL1.length > 0 ? (
          <div className="space-y-2">
            {groupedL1.map((l1) => (
              <NodeIntentCard key={l1.l1Id} l1={l1} proposal={proposal} t={t} />
            ))}
          </div>
        ) : (
          <div className="space-y-2">
            {nodes.map((nodeIntent) => (
              <NodeIntentCard
                key={`${nodeIntent.nodeId}:${nodeIntent.facetId ?? ""}`}
                l1={{ l1Id: nodeIntent.nodeId, nodeIntents: [nodeIntent] }}
                proposal={proposal}
                t={t}
              />
            ))}
          </div>
        )}
      </section>

      <section>
        <div className="mb-2 flex items-center gap-2">
          <span className="panel-title">{t("review.risks")}</span>
          <span className="chip h-[20px] px-1.5 text-[11px]">{proposal.risks.length}</span>
        </div>
        {proposal.risks.length === 0 ? (
          <div className="flex items-center gap-2 text-[11.5px] text-[var(--success)]">
            <CheckCircle2 size={13} /> {t("review.noRisks")}
          </div>
        ) : (
          <div className="space-y-2">
            {proposal.risks.map((risk) => {
              const copy = riskText(risk, proposal.diff, t);
              return (
                <div key={risk.id} className="inner-panel p-2.5">
                  <div className="flex items-start gap-2">
                    <RiskIcon level={risk.level} />
                    <div className="min-w-0">
                      <div className="text-[12px] font-medium leading-snug">{copy.title}</div>
                      <div className="mt-0.5 text-[11px] leading-relaxed text-[var(--muted)]">
                        {copy.detail}
                      </div>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {proposal.reusePlan ? (
        <section>
          <div className="panel-title mb-2">
            {t("review.reusePlan", {
              count: proposal.reusePlan.candidates.length,
            })}
          </div>
          <p className="text-[11.5px] leading-relaxed text-[var(--muted)]">
            {localizeReuseSummary(proposal.reusePlan.summary, t)}
          </p>
          <div className="mt-2 space-y-1.5">
            {proposal.reusePlan.candidates.slice(0, 6).map((candidate) => (
              <div
                key={`${candidate.path}:${candidate.symbol}`}
                className="inner-panel flex items-start gap-2 p-2.5"
              >
                <Layers3 size={13} className="mt-0.5 shrink-0 text-[var(--accent)]" />
                <div className="min-w-0">
                  <div className="font-mono-ui truncate text-[11.5px] text-[var(--text)]">
                    {candidate.path}
                  </div>
                  <div className="mt-0.5 text-[11px] leading-relaxed text-[var(--muted)]">
                    {localizeReuseReason(candidate.reason, t)}
                  </div>
                </div>
              </div>
            ))}
          </div>
        </section>
      ) : null}

      <div className="rounded-lg border border-[var(--border)] bg-[var(--panel-soft)] p-2.5 font-mono-ui text-[11px] leading-relaxed text-[var(--faint)]">
        {t("review.binds", { hash: proposal.diffHash.slice(0, 12) })}
      </div>
    </div>
  );
}

export function ReviewDialog() {
  const t = useT();
  const open = useJin((state) => state.reviewOpen);
  const proposal = useJin((state) => state.app?.proposal ?? null);
  const busy = useJin((state) => state.busy);
  const setReviewOpen = useJin((state) => state.setReviewOpen);
  const approveProposal = useJin((state) => state.approveProposal);
  const rejectProposal = useJin((state) => state.rejectProposal);
  const replanStaleProposal = useJin((state) => state.replanStaleProposal);
  const requestProposalChanges = useJin((state) => state.requestProposalChanges);
  const [note, setNote] = useState("");
  // A note belongs to one proposal; never carry it into the next review.
  // Exception: a note typed while a revision round was running is the
  // user's next draft, and the revised proposal landing must not wipe it.
  const proposalId = proposal?.id;
  useEffect(() => {
    if (!useJin.getState().busy) setNote("");
  }, [proposalId]);

  const reviewing = isReviewing(proposal);
  const stale = proposal?.status === "stale";
  const planBlocked = proposalTaskIssues(proposal).blocked;
  const canApprove = Boolean(proposal && reviewing && !stale && !planBlocked);

  const close = (): void => setReviewOpen(false);

  // Clear the note at dispatch like every other feedback box: it must not
  // sit in a disabled field for the whole round. The input stays editable
  // for the next note; a failed action appends the sent note back.
  const dispatchWithNote = (action: (note: string | undefined) => Promise<boolean>): void => {
    const sent = note;
    setNote("");
    void action(sent.trim() || undefined).then((ok) => {
      if (!ok && sent.trim()) {
        setNote((current) => draftAfterFailedDispatch(current, sent));
      }
    });
  };

  return (
    <Modal
      open={open && Boolean(proposal)}
      onClose={close}
      className="review-modal"
      label={t("review.title")}
    >
      {proposal ? (
        <>
          <ModalHeader
            title={t("review.title")}
            subtitle={t("review.subtitle")}
            onClose={close}
            icon={<Layers3 size={16} />}
          >
            <span className="chip chip-accent">
              {t("review.pending", {
                ordinal: ordinalLabel(proposal.ordinal),
              })}
            </span>
          </ModalHeader>

          <ApprovalFlow architectureOnly={proposal.architectureOnly} />

          <div className="review-grid min-h-0 flex-1">
            <div className="modal-sidebar min-h-0 overflow-y-auto">
              <ReviewDetails proposal={proposal} />
            </div>
            <div className="min-h-0 bg-[var(--panel-soft)]">
              <ArchitectureCanvas compact />
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-2.5 border-t border-[var(--border)] bg-[var(--panel)] px-5 py-3">
            <div className="hidden text-[11px] leading-relaxed text-[var(--faint)] lg:block">
              {proposal.architectureOnly
                ? t("review.architectureOnly")
                : t("review.startsImplementation")}
              <br />
              {t("review.rejectedHistory")}
            </div>
            <input
              className="field ml-auto h-9 w-[220px] text-[12px]"
              placeholder={t("review.feedbackPlaceholder")}
              value={note}
              onChange={(event) => setNote(event.target.value)}
            />
            <button
              className="btn h-9"
              disabled={Boolean(busy)}
              onClick={() => dispatchWithNote(rejectProposal)}
            >
              <X size={13} />
              {t("common.reject")}
            </button>
            {stale ? (
              <button
                className="btn btn-primary h-9 px-4"
                disabled={Boolean(busy)}
                onClick={() => dispatchWithNote(replanStaleProposal)}
                title={t("review.replanHint")}
              >
                {busy === t("busy.replanning") ? <Spinner size={13} /> : <RefreshCw size={14} />}
                {t("review.replan")}
              </button>
            ) : (
              // Request-changes channel: the note field doubles as the
              // feedback input; the plan is revised incrementally and the
              // original stays in review until a revision lands.
              // Architecture-only proposals revise the same way.
              <button
                className="btn h-9 px-4"
                disabled={Boolean(busy) || !note.trim()}
                onClick={() => dispatchWithNote((sent) => requestProposalChanges(sent ?? ""))}
                title={t("review.requestChangesHint")}
              >
                {busy === t("busy.revising") ? <Spinner size={13} /> : <Pencil size={14} />}
                {t("review.requestChanges")}
              </button>
            )}
            <button
              className="btn btn-primary h-9 px-4"
              disabled={!canApprove || Boolean(busy)}
              onClick={() => dispatchWithNote(approveProposal)}
              title={
                stale
                  ? t("review.staleApproveHint")
                  : planBlocked
                    ? t("review.approveBlockedHint")
                    : proposal.architectureOnly
                      ? t("review.approveArchitectureHint")
                      : t("review.approveHint")
              }
            >
              {busy === t("busy.approving") ? <Spinner size={13} /> : <ShieldCheck size={14} />}
              {stale
                ? t("review.staleApprove")
                : planBlocked
                  ? t("review.approveBlocked")
                  : proposal.architectureOnly
                    ? t("review.approveArchitecture")
                    : t("review.approveImplement")}
            </button>
          </div>
        </>
      ) : null}
    </Modal>
  );
}
