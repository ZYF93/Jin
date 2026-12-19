import { useState } from "react";
import { AlertTriangle, Check, ShieldCheck, Trash2, X } from "lucide-react";
import { describeConstraintRule, type ConstraintRule } from "../../shared/constraints";
import type { MessageKey } from "../../shared/i18n";
import { useT } from "../lib/i18n";
import { useJin } from "../state/useJin";

/**
 * Standing constraints: pending correction proposals (approve/reject),
 * enabled/disabled rules (toggle/delete), and the manual
 * correction-to-proposal entry. A proposal is never enforced until it is
 * approved here; enabled rules run as deterministic checks on every
 * implementation.
 */
function RuleBody({ rule }: { rule: ConstraintRule }) {
  const t = useT();
  return (
    <>
      <div className="flex items-center gap-1.5">
        <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-[var(--text)]">
          {rule.name}
        </span>
        <span className="chip h-[19px] shrink-0 px-1.5 text-[10.5px]">
          {t(`constraint.kind.${rule.kind}` as MessageKey)}
        </span>
      </div>
      <div className="font-mono-ui mt-1 text-[11px] leading-relaxed break-words text-[var(--muted)]">
        {describeConstraintRule(rule)}
      </div>
      <div className="mt-0.5 text-[10.5px] text-[var(--faint)]">
        {t("constraint.source", { source: rule.source })}
      </div>
    </>
  );
}

export function ConstraintPanel() {
  const t = useT();
  const constraints = useJin((state) => state.app?.constraints);
  const busy = useJin((state) => state.busy);
  const proposeConstraint = useJin((state) => state.proposeConstraint);
  const proposeInvariantTest = useJin((state) => state.proposeInvariantTest);
  const approveConstraintProposal = useJin((state) => state.approveConstraintProposal);
  const rejectConstraintProposal = useJin((state) => state.rejectConstraintProposal);
  const toggleConstraint = useJin((state) => state.toggleConstraint);
  const deleteConstraint = useJin((state) => state.deleteConstraint);
  const [correction, setCorrection] = useState("");
  const [invariant, setInvariant] = useState("");

  const rules = constraints?.rules ?? [];
  const proposals = constraints?.proposals ?? [];
  const error = constraints?.error ?? null;

  const submit = async (): Promise<void> => {
    if (!correction.trim() || busy) return;
    if (await proposeConstraint(correction)) setCorrection("");
  };

  const submitInvariant = async (): Promise<void> => {
    if (!invariant.trim() || busy) return;
    if (await proposeInvariantTest(invariant)) setInvariant("");
  };

  return (
    <div className="h-full overflow-y-auto p-3">
      <p className="text-[11.5px] leading-relaxed text-[var(--muted)]">{t("constraint.hint")}</p>

      {error ? (
        <div className="mt-3 rounded-lg border border-[var(--warning)]/35 bg-[var(--warning)]/[0.07] p-2.5 text-[11.5px] leading-relaxed text-[var(--text)]">
          <span className="flex items-center gap-1.5 font-semibold text-[var(--warning)]">
            <AlertTriangle size={13} />
            {t("constraint.loadError", { message: "" })}
          </span>
          <span className="mt-1 block break-words">{error}</span>
        </div>
      ) : null}

      <section className="mt-4">
        <div className="panel-title mb-2">
          {t("constraint.pending", { count: proposals.length })}
        </div>
        {proposals.length === 0 ? (
          <p className="text-[11.5px] text-[var(--faint)]">{t("constraint.noPending")}</p>
        ) : (
          <div className="space-y-2">
            {proposals.map((proposal) => (
              <div
                key={proposal.id}
                className="inner-panel border-[var(--accent)]/35 bg-[var(--accent)]/[0.05] p-2.5"
              >
                <RuleBody rule={proposal.rule} />
                {proposal.fileDraft ? (
                  <div className="font-mono-ui mt-1 text-[11px] leading-relaxed break-words text-[var(--muted)]">
                    {t("constraint.fileDraft", { path: proposal.fileDraft.path })}
                  </div>
                ) : null}
                {proposal.correctionText ? (
                  <div className="mt-1 text-[11px] leading-relaxed break-words text-[var(--muted)]">
                    {t("constraint.correction", { text: proposal.correctionText })}
                  </div>
                ) : null}
                <div className="mt-2 flex gap-1.5">
                  <button
                    type="button"
                    className="btn btn-primary h-7 px-2.5 text-[11px]"
                    disabled={Boolean(busy)}
                    onClick={() => void approveConstraintProposal(proposal.id)}
                  >
                    <Check size={12} />
                    {t("constraint.approve")}
                  </button>
                  <button
                    type="button"
                    className="btn h-7 px-2.5 text-[11px]"
                    disabled={Boolean(busy)}
                    onClick={() => void rejectConstraintProposal(proposal.id)}
                  >
                    <X size={12} />
                    {t("constraint.reject")}
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      <section className="mt-4">
        <div className="panel-title mb-2">{t("constraint.active", { count: rules.length })}</div>
        {rules.length === 0 ? (
          <p className="text-[11.5px] text-[var(--faint)]">{t("constraint.none")}</p>
        ) : (
          <div className="space-y-2">
            {rules.map((rule) => (
              <div key={rule.id} className="inner-panel p-2.5">
                <RuleBody rule={rule} />
                <div className="mt-2 flex items-center gap-1.5">
                  <span
                    className={`chip h-[19px] px-1.5 text-[10.5px] ${
                      rule.enabled ? "text-[var(--success)]" : "text-[var(--faint)]"
                    }`}
                  >
                    <ShieldCheck size={11} />
                    {rule.enabled ? t("constraint.enabled") : t("constraint.disabled")}
                  </span>
                  <button
                    type="button"
                    className="btn ml-auto h-7 px-2.5 text-[11px]"
                    disabled={Boolean(busy)}
                    onClick={() => void toggleConstraint(rule.id, !rule.enabled)}
                  >
                    {rule.enabled ? t("constraint.disable") : t("constraint.enable")}
                  </button>
                  <button
                    type="button"
                    className="btn h-7 px-2 text-[11px]"
                    disabled={Boolean(busy)}
                    title={t("constraint.delete")}
                    aria-label={t("constraint.delete")}
                    onClick={() => void deleteConstraint(rule.id)}
                  >
                    <Trash2 size={12} />
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      <section className="mt-4">
        <div className="panel-title mb-2">{t("constraint.proposeTitle")}</div>
        <textarea
          className="field min-h-[64px] w-full resize-y p-2 text-[12px]"
          placeholder={t("constraint.proposePlaceholder")}
          value={correction}
          onChange={(event) => setCorrection(event.target.value)}
          disabled={Boolean(busy)}
        />
        <button
          type="button"
          className="btn btn-primary mt-2 h-8 w-full text-[11.5px]"
          disabled={Boolean(busy) || !correction.trim()}
          onClick={() => void submit()}
        >
          {busy === t("busy.proposingConstraint") ? busy : t("constraint.propose")}
        </button>
      </section>

      <section className="mt-4">
        <div className="panel-title mb-2">{t("constraint.invariantTitle")}</div>
        <p className="mb-2 text-[11.5px] leading-relaxed text-[var(--muted)]">
          {t("constraint.invariantHint")}
        </p>
        <textarea
          className="field min-h-[64px] w-full resize-y p-2 text-[12px]"
          placeholder={t("constraint.invariantPlaceholder")}
          value={invariant}
          onChange={(event) => setInvariant(event.target.value)}
          disabled={Boolean(busy)}
        />
        <button
          type="button"
          className="btn btn-primary mt-2 h-8 w-full text-[11.5px]"
          disabled={Boolean(busy) || !invariant.trim()}
          onClick={() => void submitInvariant()}
        >
          {t("constraint.invariantPropose")}
        </button>
      </section>
    </div>
  );
}
