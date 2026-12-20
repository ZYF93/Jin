import { useState } from "react";
import {
  AlertTriangle,
  Check,
  Copy,
  FolderOpen,
  Pencil,
  Play,
  ShieldCheck,
  Trash2,
  X,
} from "lucide-react";
import {
  describeConstraintRule,
  type ConstraintProposal,
  type ConstraintRule,
  type ConstraintRuleKind,
} from "../../shared/constraints";
import type { ConstraintPreview, ConstraintRuleDraft } from "../../shared/ipc";
import { copyText, errorMessage } from "../lib/utils";
import { ToggleSwitch } from "./ui";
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
        {rule.interceptCount ? ` · ${rule.interceptCount}` : ""}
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

/* ------------------------------------------------------------------ */
/* Full constraint library (settings category 8). Same ConstraintState */
/* source as the compact left panel above: approve/reject/toggle in   */
/* either place is immediately consistent in the other.               */
/* ------------------------------------------------------------------ */

type Lang = "en" | "zh";
const L = (lang: Lang, zh: string, en: string): string => (lang === "zh" ? zh : en);

const KIND_LABEL: Record<ConstraintRuleKind, [string, string]> = {
  "forbidden-import": ["禁止 import", "Forbidden import"],
  "forbidden-pattern": ["禁止写法", "Forbidden pattern"],
  command: ["命令检查", "Command check"],
};

interface DraftForm {
  kind: ConstraintRuleKind;
  name: string;
  from: string;
  to: string;
  pattern: string;
  paths: string;
  command: string;
  expectExitCode: string;
}

const EMPTY_FORM: DraftForm = {
  kind: "forbidden-import",
  name: "",
  from: "",
  to: "",
  pattern: "",
  paths: "",
  command: "",
  expectExitCode: "0",
};

function formFromRule(rule: ConstraintRule): DraftForm {
  return {
    ...EMPTY_FORM,
    kind: rule.kind,
    name: rule.name,
    ...(rule.kind === "forbidden-import" ? { from: rule.from, to: rule.to } : {}),
    ...(rule.kind === "forbidden-pattern"
      ? { pattern: rule.pattern, paths: (rule.paths ?? []).join(", ") }
      : {}),
    ...(rule.kind === "command"
      ? { command: rule.command, expectExitCode: String(rule.expectExitCode ?? 0) }
      : {}),
  };
}

function draftFromForm(form: DraftForm): ConstraintRuleDraft {
  if (form.kind === "forbidden-import") {
    return { kind: form.kind, name: form.name, from: form.from, to: form.to };
  }
  if (form.kind === "forbidden-pattern") {
    const paths = form.paths
      .split(/[,\n]/)
      .map((path) => path.trim())
      .filter(Boolean);
    return {
      kind: form.kind,
      name: form.name,
      pattern: form.pattern,
      ...(paths.length ? { paths } : {}),
    };
  }
  const expect = Number.parseInt(form.expectExitCode, 10);
  return {
    kind: form.kind,
    name: form.name,
    command: form.command,
    ...(Number.isInteger(expect) ? { expectExitCode: expect } : {}),
  };
}

function RuleDraftFields({
  form,
  setForm,
  lang,
}: {
  form: DraftForm;
  setForm: (patch: Partial<DraftForm>) => void;
  lang: Lang;
}) {
  return (
    <div className="mt-2 grid gap-2 sm:grid-cols-2">
      <label className="block">
        <span className="label">{L(lang, "规则名", "Rule name")}</span>
        <input
          className="field"
          value={form.name}
          onChange={(event) => setForm({ name: event.target.value })}
          placeholder={L(lang, "如：界面层不碰数据库", "e.g. UI must not touch the DB")}
        />
      </label>
      {form.kind === "forbidden-import" ? (
        <>
          <label className="block">
            <span className="label">{L(lang, "谁受约束（路径前缀）", "From (path prefix)")}</span>
            <input
              className="field font-mono-ui"
              value={form.from}
              onChange={(event) => setForm({ from: event.target.value })}
              placeholder="src/ui"
            />
          </label>
          <label className="block sm:col-span-2">
            <span className="label">
              {L(lang, "不许 import（正则）", "Must not import (regex)")}
            </span>
            <input
              className="field font-mono-ui"
              value={form.to}
              onChange={(event) => setForm({ to: event.target.value })}
              placeholder="db|database|prisma"
            />
          </label>
        </>
      ) : form.kind === "forbidden-pattern" ? (
        <>
          <label className="block">
            <span className="label">
              {L(lang, "禁止写法（正则）", "Forbidden pattern (regex)")}
            </span>
            <input
              className="field font-mono-ui"
              value={form.pattern}
              onChange={(event) => setForm({ pattern: event.target.value })}
              placeholder="console\\.log"
            />
          </label>
          <label className="block">
            <span className="label">
              {L(
                lang,
                "范围（路径前缀/ glob，逗号分隔，可空）",
                "Scope (prefixes/globs, comma separated)",
              )}
            </span>
            <input
              className="field font-mono-ui"
              value={form.paths}
              onChange={(event) => setForm({ paths: event.target.value })}
              placeholder="src, electron/core"
            />
          </label>
        </>
      ) : (
        <>
          <label className="block">
            <span className="label">{L(lang, "命令（单行）", "Command (single line)")}</span>
            <input
              className="field font-mono-ui"
              value={form.command}
              onChange={(event) => setForm({ command: event.target.value })}
              placeholder="vp check"
            />
          </label>
          <label className="block">
            <span className="label">{L(lang, "期望退出码", "Expected exit code")}</span>
            <input
              className="field font-mono-ui"
              type="number"
              min={0}
              max={255}
              value={form.expectExitCode}
              onChange={(event) => setForm({ expectExitCode: event.target.value })}
            />
          </label>
        </>
      )}
    </div>
  );
}

export function ConstraintLibrarySection() {
  const app = useJin((state) => state.app);
  const busy = useJin((state) => state.busy);
  const refresh = useJin((state) => state.refresh);
  const notify = useJin((state) => state.notify);
  const approveConstraintProposal = useJin((state) => state.approveConstraintProposal);
  const rejectConstraintProposal = useJin((state) => state.rejectConstraintProposal);
  const deleteConstraint = useJin((state) => state.deleteConstraint);
  const proposeConstraint = useJin((state) => state.proposeConstraint);
  const proposeInvariantTest = useJin((state) => state.proposeInvariantTest);
  const lang: Lang = app?.settings.language === "zh" ? "zh" : "en";

  const [form, setFormState] = useState<DraftForm>(EMPTY_FORM);
  const [manualMode, setManualMode] = useState<"template" | "correction" | "invariant">("template");
  const [correction, setCorrection] = useState("");
  const [invariant, setInvariant] = useState("");
  const [preview, setPreview] = useState<ConstraintPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ id: string; form: DraftForm } | null>(null);
  const [disabling, setDisabling] = useState<{ id: string; reason: string } | null>(null);

  const constraints = app?.constraints;
  const rules = constraints?.rules ?? [];
  const proposals = constraints?.proposals ?? [];
  const enabled = rules.filter((rule) => rule.enabled);
  const disabled = rules.filter((rule) => !rule.enabled);
  const intercepts = rules.reduce((sum, rule) => sum + (rule.interceptCount ?? 0), 0);
  const projectRoot = app?.project?.root ?? "";
  const constraintsFile = projectRoot
    ? `${projectRoot}/.jin/constraints.json`
    : ".jin/constraints.json";

  const setForm = (patch: Partial<DraftForm>): void => {
    setFormState((current) => ({ ...current, ...patch }));
    setPreview(null);
  };

  const run = async (action: () => Promise<unknown>): Promise<boolean> => {
    setError(null);
    try {
      await action();
      await refresh();
      return true;
    } catch (caught) {
      setError(errorMessage(caught));
      return false;
    }
  };

  const saveManual = async (): Promise<void> => {
    if (await run(() => window.jin.addConstraintRule(draftFromForm(form)))) {
      setFormState(EMPTY_FORM);
      setPreview(null);
      notify("success", L(lang, "约束已保存并启用", "Constraint saved and enabled"));
    }
  };

  const runPreview = async (): Promise<void> => {
    setError(null);
    try {
      setPreview(await window.jin.previewConstraintRule(draftFromForm(form)));
    } catch (caught) {
      setPreview(null);
      setError(errorMessage(caught));
    }
  };

  const saveEditedAndApprove = async (proposal: ConstraintProposal): Promise<void> => {
    if (!editing || editing.id !== proposal.id) return;
    const ok = await run(async () => {
      await window.jin.updateConstraintProposal(proposal.id, draftFromForm(editing.form));
      await window.jin.approveConstraintProposal(proposal.id);
    });
    if (ok) setEditing(null);
  };

  const toggle = async (rule: ConstraintRule, next: boolean, reason?: string): Promise<void> => {
    if (await run(() => window.jin.toggleConstraint(rule.id, next, reason))) {
      setDisabling(null);
    }
  };

  const ruleRow = (rule: ConstraintRule) => (
    <div key={rule.id} className="inner-panel p-3">
      <div className="flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-[13px] font-semibold">{rule.name}</span>
        <span className="chip h-[19px] shrink-0 px-1.5 text-[10.5px]">
          {L(lang, KIND_LABEL[rule.kind][0], KIND_LABEL[rule.kind][1])}
        </span>
        <span className="shrink-0 text-[11.5px] text-[var(--muted)]">
          <strong className="text-[var(--accent)]">{rule.interceptCount ?? 0}</strong>{" "}
          {L(lang, "次拦截", "intercepts")}
        </span>
        <ToggleSwitch
          checked={rule.enabled}
          label={rule.name}
          onToggle={(next) => {
            if (next) void toggle(rule, true);
            else setDisabling({ id: rule.id, reason: "" });
          }}
        />
        <button
          type="button"
          className="btn h-7 px-2 text-[11px] text-[var(--danger)]"
          disabled={Boolean(busy)}
          onClick={() => void deleteConstraint(rule.id)}
        >
          <Trash2 size={12} />
          {L(lang, "删除", "Delete")}
        </button>
      </div>
      <div className="font-mono-ui mt-1 text-[11.5px] break-words text-[var(--muted)]">
        {describeConstraintRule(rule)}
      </div>
      <div className="mt-0.5 text-[11px] text-[var(--faint)]">
        {L(lang, "来源", "Source")} {rule.source}
        {rule.approvedBy
          ? ` · ${L(lang, "批准人", "approved by")} ${rule.approvedBy}${rule.approvedAt ? ` ${rule.approvedAt.slice(0, 10)}` : ""}`
          : rule.createdAt
            ? ` · ${rule.createdAt.slice(0, 10)}`
            : ""}
        {!rule.enabled && rule.disabledAt
          ? ` · ${L(lang, "停用于", "disabled")} ${rule.disabledAt.slice(0, 10)}${rule.disabledReason ? `（${rule.disabledReason}）` : ""}`
          : ""}
        {rule.lastInterceptAt
          ? ` · ${L(lang, "最近拦截", "last intercept")} ${rule.lastInterceptAt.slice(0, 10)}`
          : ""}
      </div>
      {disabling?.id === rule.id ? (
        <div className="mt-2 flex items-center gap-2">
          <input
            className="field flex-1"
            value={disabling.reason}
            onChange={(event) => setDisabling({ id: rule.id, reason: event.target.value })}
            placeholder={L(
              lang,
              "停用原因（可选，记审计）",
              "Reason for disabling (optional, audited)",
            )}
          />
          <button
            type="button"
            className="btn h-8 text-[11.5px]"
            onClick={() => void toggle(rule, false, disabling.reason)}
          >
            {L(lang, "确认停用", "Disable")}
          </button>
          <button
            type="button"
            className="btn btn-ghost h-8 text-[11.5px]"
            onClick={() => setDisabling(null)}
          >
            {L(lang, "取消", "Cancel")}
          </button>
        </div>
      ) : null}
    </div>
  );

  return (
    <div className="space-y-5">
      <div className="grid grid-cols-2 gap-2.5 lg:grid-cols-4">
        {[
          [
            L(lang, "待批准提议", "Pending"),
            proposals.length,
            L(lang, "未批准不生效，模型不能自落盘", "Not enforced until approved"),
          ],
          [
            L(lang, "已启用", "Enabled"),
            enabled.length,
            L(lang, "每次实现验收必跑", "Run on every acceptance"),
          ],
          [
            L(lang, "已停用", "Disabled"),
            disabled.length,
            L(lang, "保留记录，可重新启用", "Kept, can re-enable"),
          ],
          [
            L(lang, "累计拦截", "Intercepts"),
            intercepts,
            L(lang, "规则拦下违规的次数（自埋点起）", "Violations caught since instrumentation"),
          ],
        ].map(([label, value, detail]) => (
          <div key={String(label)} className="inner-panel p-3">
            <div className="text-[11px] text-[var(--faint)]">{label}</div>
            <div className="mt-0.5 text-[19px] font-bold">{value}</div>
            <div className="text-[11px] text-[var(--muted)]">{detail}</div>
          </div>
        ))}
      </div>

      {constraints?.error ? (
        <div className="rounded-lg border border-[var(--warning)]/35 bg-[var(--warning)]/[0.07] p-3 text-[12px] leading-relaxed">
          <span className="flex items-center gap-1.5 font-semibold text-[var(--warning)]">
            <AlertTriangle size={13} />
            {L(lang, "约束文件有问题", "Constraint file problem")}
          </span>
          <span className="mt-1 block break-words">{constraints.error}</span>
        </div>
      ) : null}
      {error ? (
        <div className="rounded-lg border border-[var(--danger)]/30 bg-[var(--danger)]/[0.06] p-3 text-[12px] text-[var(--danger)]">
          {error}
        </div>
      ) : null}

      <section>
        <div className="panel-title mb-2">
          {L(lang, "待批准提议", "Pending proposals")} · {proposals.length}
        </div>
        {proposals.length === 0 ? (
          <p className="text-[12px] text-[var(--faint)]">
            {L(lang, "没有待批准的提议。", "No pending proposals.")}
          </p>
        ) : (
          <div className="grid gap-2.5 lg:grid-cols-2">
            {proposals.map((proposal) => (
              <div
                key={proposal.id}
                className="inner-panel border-[var(--accent)]/35 bg-[var(--accent)]/[0.05] p-3"
              >
                <div className="text-[11.5px] font-semibold text-[var(--warning)]">
                  {L(lang, "来源", "Source")}: {proposal.source}
                  {proposal.createdAt ? ` · ${proposal.createdAt.slice(0, 10)}` : ""}
                </div>
                <div className="mt-1 text-[13.5px] font-semibold">{proposal.rule.name}</div>
                {proposal.correctionText ? (
                  <div className="mt-1 border-l-[3px] border-[var(--border)] pl-2.5 text-[12px] leading-relaxed text-[var(--muted)]">
                    {L(lang, "你的原话", "Your words")}: {proposal.correctionText}
                  </div>
                ) : null}
                <div className="font-mono-ui mt-1.5 text-[11.5px] break-words text-[var(--muted)]">
                  {describeConstraintRule(proposal.rule)}
                </div>
                {proposal.fileDraft ? (
                  <div className="font-mono-ui mt-1 text-[11.5px] text-[var(--muted)]">
                    {L(lang, "批准将写入", "Approval writes")}: {proposal.fileDraft.path}
                  </div>
                ) : null}
                {editing?.id === proposal.id ? (
                  <>
                    <RuleDraftFields
                      form={editing.form}
                      lang={lang}
                      setForm={(patch) =>
                        setEditing({ id: proposal.id, form: { ...editing.form, ...patch } })
                      }
                    />
                    <div className="mt-2 flex gap-2">
                      <button
                        type="button"
                        className="btn btn-primary h-8 text-[11.5px]"
                        disabled={Boolean(busy)}
                        onClick={() => void saveEditedAndApprove(proposal)}
                      >
                        <Check size={12} />
                        {L(lang, "改后批准启用", "Save edits & approve")}
                      </button>
                      <button
                        type="button"
                        className="btn h-8 text-[11.5px]"
                        onClick={() => setEditing(null)}
                      >
                        {L(lang, "取消编辑", "Cancel edit")}
                      </button>
                    </div>
                  </>
                ) : (
                  <div className="mt-2.5 flex flex-wrap gap-2">
                    <button
                      type="button"
                      className="btn btn-primary h-8 text-[11.5px]"
                      disabled={Boolean(busy)}
                      onClick={() => void approveConstraintProposal(proposal.id)}
                    >
                      <Check size={12} />
                      {L(lang, "批准启用", "Approve")}
                    </button>
                    <button
                      type="button"
                      className="btn h-8 text-[11.5px]"
                      disabled={Boolean(busy)}
                      onClick={() =>
                        setEditing({ id: proposal.id, form: formFromRule(proposal.rule) })
                      }
                    >
                      <Pencil size={12} />
                      {L(lang, "改后再批", "Edit then approve")}
                    </button>
                    <button
                      type="button"
                      className="btn h-8 text-[11.5px] text-[var(--danger)]"
                      disabled={Boolean(busy)}
                      onClick={() => void rejectConstraintProposal(proposal.id)}
                    >
                      <X size={12} />
                      {L(lang, "拒绝", "Reject")}
                    </button>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </section>

      <section>
        <div className="panel-title mb-2">
          {L(lang, "已启用", "Enabled")} · {enabled.length}
        </div>
        {enabled.length === 0 ? (
          <p className="text-[12px] text-[var(--faint)]">
            {L(lang, "还没有启用的规则。", "No enabled rules yet.")}
          </p>
        ) : (
          (Object.keys(KIND_LABEL) as ConstraintRuleKind[])
            .filter((kind) => enabled.some((rule) => rule.kind === kind))
            .map((kind) => (
              <div key={kind} className="mb-3">
                <div className="mb-1.5 text-[11px] font-semibold tracking-wide text-[var(--faint)] uppercase">
                  {L(lang, KIND_LABEL[kind][0], KIND_LABEL[kind][1])}
                </div>
                <div className="space-y-2">
                  {enabled.filter((rule) => rule.kind === kind).map(ruleRow)}
                </div>
              </div>
            ))
        )}
      </section>

      {disabled.length > 0 ? (
        <section>
          <div className="panel-title mb-2">
            {L(lang, "已停用", "Disabled")} · {disabled.length}
          </div>
          <div className="space-y-2 opacity-80">{disabled.map(ruleRow)}</div>
        </section>
      ) : null}

      <section>
        <div className="panel-title mb-2">{L(lang, "手动新增", "Add manually")}</div>
        <div className="inner-panel p-3">
          <div className="segmented flex-wrap">
            {(Object.keys(KIND_LABEL) as ConstraintRuleKind[]).map((kind) => (
              <button
                key={kind}
                type="button"
                className={manualMode === "template" && form.kind === kind ? "active" : ""}
                onClick={() => {
                  setManualMode("template");
                  setForm({ kind });
                }}
              >
                {L(lang, KIND_LABEL[kind][0], KIND_LABEL[kind][1])}
              </button>
            ))}
            <button
              type="button"
              className={manualMode === "correction" ? "active" : ""}
              onClick={() => setManualMode("correction")}
            >
              {L(lang, "从纠正文本生成", "From correction text")}
            </button>
            <button
              type="button"
              className={manualMode === "invariant" ? "active" : ""}
              onClick={() => setManualMode("invariant")}
            >
              {L(lang, "不变量测试", "Invariant test")}
            </button>
          </div>

          {manualMode === "template" ? (
            <>
              <RuleDraftFields form={form} setForm={setForm} lang={lang} />
              <p className="mt-2 text-[11.5px] leading-relaxed text-[var(--muted)]">
                {L(
                  lang,
                  "试跑预览先对当前代码跑一遍报命中数（命令类不执行），避免一启用全仓飘红。手动新增是你亲手定的规矩，直接启用；模型提议的必须走上面的批准。",
                  "Preview counts current-code hits first (command rules are not executed). Manual rules enable immediately; model proposals still need approval above.",
                )}
              </p>
              {preview ? (
                <div className="font-mono-ui mt-2 rounded-lg border border-[var(--border)] bg-[var(--panel-soft)] p-2.5 text-[11.5px] whitespace-pre-wrap text-[var(--muted)]">
                  {preview.hits === null
                    ? preview.detail
                    : `${L(lang, "命中", "Hits")}: ${preview.hits}\n${preview.detail}`}
                </div>
              ) : null}
              <div className="mt-2.5 flex gap-2">
                <button
                  type="button"
                  className="btn h-8 text-[11.5px]"
                  onClick={() => void runPreview()}
                >
                  <Play size={12} />
                  {L(lang, "试跑预览", "Preview")}
                </button>
                <button
                  type="button"
                  className="btn btn-primary h-8 text-[11.5px]"
                  disabled={!form.name.trim()}
                  onClick={() => void saveManual()}
                >
                  <Check size={12} />
                  {L(lang, "保存并启用", "Save & enable")}
                </button>
              </div>
            </>
          ) : manualMode === "correction" ? (
            <>
              <textarea
                className="field mt-2 min-h-[64px] w-full resize-y p-2 text-[12px]"
                value={correction}
                onChange={(event) => setCorrection(event.target.value)}
                placeholder={L(
                  lang,
                  "写下你的纠正，Jin 提炼成待批准提议…",
                  "Write your correction; Jin drafts a proposal…",
                )}
              />
              <button
                type="button"
                className="btn btn-primary mt-2 h-8 text-[11.5px]"
                disabled={Boolean(busy) || !correction.trim()}
                onClick={() =>
                  void proposeConstraint(correction).then((ok) => {
                    if (ok) setCorrection("");
                  })
                }
              >
                {L(lang, "生成提议待批", "Draft proposal")}
              </button>
            </>
          ) : (
            <>
              <textarea
                className="field mt-2 min-h-[64px] w-full resize-y p-2 text-[12px]"
                value={invariant}
                onChange={(event) => setInvariant(event.target.value)}
                placeholder={L(
                  lang,
                  "描述一个不变量，生成 property 测试模板提议…",
                  "Describe an invariant for a property-test template…",
                )}
              />
              <button
                type="button"
                className="btn btn-primary mt-2 h-8 text-[11.5px]"
                disabled={Boolean(busy) || !invariant.trim()}
                onClick={() =>
                  void proposeInvariantTest(invariant).then((ok) => {
                    if (ok) setInvariant("");
                  })
                }
              >
                {L(lang, "生成不变量提议", "Draft invariant proposal")}
              </button>
            </>
          )}
        </div>
      </section>

      <section>
        <div className="panel-title mb-2">{L(lang, "存放与版本化", "Storage & versioning")}</div>
        <div className="inner-panel flex flex-wrap items-center gap-2 p-3">
          <div className="min-w-0 flex-1">
            <div className="font-mono-ui truncate text-[12px]">{constraintsFile}</div>
            <div className="mt-0.5 text-[11px] text-[var(--faint)]">
              {L(
                lang,
                "version 1 · 随仓库提交、团队共享 · 原子写 · 文件损坏时验收硬失败并明说，绝不静默放行、也不覆盖损坏文件。不随恢复默认/导出配置走。",
                "version 1 · committed with the repo · atomic writes · a corrupt file hard-fails acceptance and is never silently overwritten. Not part of reset/export.",
              )}
            </div>
          </div>
          <button
            type="button"
            className="btn h-8 text-[11.5px]"
            onClick={() =>
              void run(() => window.jin.openInExternalEditor(".jin/constraints.json")).then(
                (ok) => {
                  if (!ok) {
                    setError(
                      L(
                        lang,
                        "文件还不存在（新增第一条规则后生成）",
                        "File does not exist yet (created with the first rule)",
                      ),
                    );
                  }
                },
              )
            }
          >
            <FolderOpen size={12} />
            {L(lang, "打开文件", "Open file")}
          </button>
          <button
            type="button"
            className="btn h-8 text-[11.5px]"
            onClick={() =>
              void copyText(constraintsFile).then((ok) =>
                notify(
                  ok ? "success" : "error",
                  ok ? L(lang, "路径已复制", "Path copied") : L(lang, "复制失败", "Copy failed"),
                ),
              )
            }
          >
            <Copy size={12} />
            {L(lang, "复制路径", "Copy path")}
          </button>
        </div>
        <div className="mt-2.5 rounded-lg border border-[#2c4a6b] bg-[#101c29] p-3 text-[12px] leading-relaxed text-[#a9cdf2]">
          {L(
            lang,
            "不可关说明：已启用约束没有「本次跳过」——验收失败是硬失败，模型裁判无权放行；提议未批准不生效，模型不能自落盘。要临时放宽，只能在这里停用该条（记审计）。启用约束会注入 planner/implementation prompt，模型动手前就知道规矩。",
            "No per-run skip: an enabled constraint failing acceptance is a hard failure the model cannot override; unapproved proposals never enforce, and the model cannot write rules itself. To relax temporarily, disable the rule here (audited). Enabled rules are injected into planner/implementation prompts.",
          )}
        </div>
      </section>
    </div>
  );
}
