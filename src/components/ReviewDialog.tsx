import {
  AlertTriangle,
  CheckCircle2,
  GitPullRequest,
  Layers3,
  ShieldCheck,
  X,
  XCircle,
} from "lucide-react";
import { useState } from "react";
import type { EdgeChange, NodeChange, RiskHint } from "../../shared/arch/diff";
import type { MessageKey } from "../../shared/i18n";
import type { ProposalView } from "../../shared/ipc";
import { useT } from "../lib/i18n";
import {
  formatRelative,
  isReviewing,
  localizeReuseReason,
  localizeReuseSummary,
  nextOrdinal,
  ordinalLabel,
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
  return (
    <div className="inner-panel p-2.5">
      <div className="flex items-center gap-2">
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
      </div>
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
                <div
                  key={change.id}
                  className="rounded-md border border-[var(--border)] bg-[var(--panel)] px-2 py-1.5"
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
                </div>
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
  return (
    <div className="rounded-md border border-[var(--border)] bg-[var(--panel)] px-2.5 py-2">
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
    </div>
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
  return (
    <div className="flex items-center gap-1.5 rounded-md border border-[var(--border)] bg-[var(--panel)] px-2.5 py-1.5">
      <span className={`font-mono-ui text-[11px] font-bold ${chipClass}`}>{glyph}</span>
      <span className="font-mono-ui min-w-0 flex-1 truncate text-[11px] text-[var(--text)]">
        {fromName}
        <span className="text-[var(--faint)]"> -[{edge.kind}]→ </span>
        {toName}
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
  const [expanded, setExpanded] = useState(true);
  const nodeChanges = Object.values(proposal.diff.nodes);
  const edgeChanges = Object.values(proposal.diff.edges);
  const total = nodeChanges.length + edgeChanges.length;
  if (total === 0) return null;
  const shown = total > 14 ? 10 : total;
  const nodeShown = nodeChanges.slice(0, shown);
  const edgeShown = edgeChanges.slice(
    0,
    shown > nodeChanges.length ? shown - nodeChanges.length : shown,
  );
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
      {expanded ? (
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
          {total > shown ? (
            <div className="text-[10.5px] text-[var(--faint)]">
              {t("review.moreChanges", { count: total - shown })}
            </div>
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

function ReviewDetails({ proposal }: { proposal: ProposalView }) {
  const t = useT();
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

  return (
    <div className="space-y-4 p-4">
      {stale ? (
        <div className="rounded-lg border border-[var(--danger)]/30 bg-[var(--danger)]/[0.06] p-3 text-[11.5px] leading-relaxed text-[var(--muted)]">
          <strong className="font-semibold text-[var(--danger)]">
            {t("review.staleBannerStrong")}
          </strong>{" "}
          {t("review.staleBanner")}
        </div>
      ) : null}

      <section>
        <div className="flex items-center gap-2">
          <span className="chip chip-warning">
            <GitPullRequest size={11} /> {stale ? t("review.stale") : t("review.inReview")}
          </span>
          <span className="font-mono-ui text-[11px] text-[var(--muted)]">
            {ordinalLabel(nextOrdinal(proposal.baseSnapshot))}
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

      <DiffChangesSection proposal={proposal} t={t} />

      <section>
        <div className="panel-title mb-2">{t("review.tasks")}</div>
        <div className="space-y-2">
          {intent.tasks.map((task) => (
            <div key={task.id} className="inner-panel flex items-start gap-2.5 p-2.5">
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
              </div>
            </div>
          ))}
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
  const [note, setNote] = useState("");

  const reviewing = isReviewing(proposal);
  const stale = proposal?.status === "stale";
  const canApprove = Boolean(proposal && reviewing && !stale);

  const close = (): void => setReviewOpen(false);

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
                ordinal: ordinalLabel(nextOrdinal(proposal.baseSnapshot)),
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
              placeholder={t("review.notePlaceholder")}
              value={note}
              onChange={(event) => setNote(event.target.value)}
              disabled={Boolean(busy)}
            />
            <button
              className="btn h-9"
              disabled={Boolean(busy)}
              onClick={() => void rejectProposal(note.trim() || undefined)}
            >
              <X size={13} />
              {t("common.reject")}
            </button>
            <button
              className="btn btn-primary h-9 px-4"
              disabled={!canApprove || Boolean(busy)}
              onClick={() => void approveProposal(note.trim() || undefined)}
              title={
                stale
                  ? t("review.staleApproveHint")
                  : proposal.architectureOnly
                    ? t("review.approveArchitectureHint")
                    : t("review.approveHint")
              }
            >
              {busy === t("busy.approving") ? <Spinner size={13} /> : <ShieldCheck size={14} />}
              {proposal.architectureOnly
                ? t("review.approveArchitecture")
                : t("review.approveImplement")}
            </button>
          </div>
        </>
      ) : null}
    </Modal>
  );
}
