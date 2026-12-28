import { AlertTriangle, Check, CircleSlash, MinusCircle, ShieldCheck, XCircle } from "lucide-react";
import type {
  AcceptanceGate,
  AcceptanceGateCheck,
  AcceptanceReport,
} from "../../../shared/acceptance-report";
import type { MessageKey } from "../../../shared/i18n";
import { useT } from "../../lib/i18n";
import { formatToolDuration } from "./ToolEventCard";

/**
 * Structured acceptance card for implementation outcome messages: the four
 * pipeline gates (project checks / deterministic assertions / standing
 * constraints / model acceptance), constraint intercepts, post-commit
 * checks, and the four-cell landing ledger. Failure opens by default so
 * evidence is never hidden; success collapses to the gate strip. Legacy
 * messages without a report keep rendering their details text instead.
 */

const GATE_KEYS: Record<AcceptanceGate["id"], MessageKey> = {
  "project-checks": "chat.acceptance.gate.project-checks",
  assertions: "chat.acceptance.gate.assertions",
  constraints: "chat.acceptance.gate.constraints",
  "model-acceptance": "chat.acceptance.gate.model-acceptance",
};

const STATUS_KEYS: Record<AcceptanceGate["status"], MessageKey> = {
  pass: "chat.acceptance.status.pass",
  fail: "chat.acceptance.status.fail",
  skip: "chat.acceptance.status.skip",
  "not-run": "chat.acceptance.status.not-run",
};

function GateIcon({ status }: { status: AcceptanceGate["status"] }) {
  if (status === "pass") return <Check size={12} className="shrink-0 text-[var(--success)]" />;
  if (status === "fail") return <XCircle size={12} className="shrink-0 text-[var(--danger)]" />;
  if (status === "skip") return <CircleSlash size={12} className="shrink-0 text-[var(--faint)]" />;
  return <MinusCircle size={12} className="shrink-0 text-[var(--faint)]" />;
}

function CheckEvidence({ check }: { check: AcceptanceGateCheck }) {
  const t = useT();
  return (
    <div className="min-w-0">
      <div className="flex items-start gap-1.5 text-[11px] leading-snug">
        <GateIcon status={check.status} />
        <span className="min-w-0 flex-1 font-mono-ui break-words text-[var(--muted)]">
          {check.name}
        </span>
      </div>
      {check.detail ? (
        <pre className="mt-1 max-h-36 overflow-auto rounded-md bg-[var(--code-bg)] p-2 font-mono-ui text-[10.5px] leading-snug whitespace-pre-wrap text-[var(--muted)]">
          {check.detail}
        </pre>
      ) : null}
      {check.artifacts && check.artifacts.length > 0 ? (
        <div className="mt-1 text-[10.5px] leading-snug text-[var(--faint)]">
          <span className="font-semibold">{t("chat.acceptance.artifacts")}</span>
          {check.artifacts.map((artifact) => (
            <div key={`${artifact.path}-${artifact.hash}`} className="font-mono-ui break-all">
              {artifact.kind}
              {artifact.label ? ` (${artifact.label})` : ""}: {artifact.path}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function GateCell({ gate }: { gate: AcceptanceGate }) {
  const t = useT();
  const evidence =
    gate.status === "fail" ? gate.checks.filter((check) => check.status === "fail") : gate.checks;
  return (
    <div
      className={`min-w-0 rounded-md border p-2 ${
        gate.status === "fail"
          ? "border-[var(--danger)]/50 bg-[var(--danger)]/5"
          : "border-[var(--border)]"
      }`}
    >
      <div className="flex items-center gap-1.5 text-[11.5px] font-semibold text-[var(--text)]">
        <GateIcon status={gate.status} />
        <span className="min-w-0 flex-1 truncate">{t(GATE_KEYS[gate.id])}</span>
        <span
          className={
            gate.status === "fail"
              ? "text-[var(--danger)]"
              : gate.status === "pass"
                ? "text-[var(--success)]"
                : "text-[var(--faint)]"
          }
        >
          {t(STATUS_KEYS[gate.status])}
        </span>
      </div>
      {gate.checks.length > 0 ? (
        <div className="mt-0.5 font-mono-ui text-[10.5px] text-[var(--faint)]">
          ✓{gate.passed} ✗{gate.failed} ⌀{gate.skipped}
        </div>
      ) : null}
      {gate.skipReason ? (
        <div className="mt-0.5 text-[11px] leading-snug text-[var(--muted)]">
          {t(`chat.acceptance.skip.${gate.skipReason}` as MessageKey)}
        </div>
      ) : null}
      {gate.hardFailure ? (
        <div className="mt-1 flex items-center gap-1 text-[11px] font-medium text-[var(--danger)]">
          <AlertTriangle size={11} className="shrink-0" />
          {t("chat.acceptance.hardFailure")}
        </div>
      ) : null}
      {evidence.length > 0 ? (
        <div className="mt-1.5 space-y-1.5">
          {evidence.map((check, index) => (
            <CheckEvidence key={`${check.name}-${index}`} check={check} />
          ))}
        </div>
      ) : null}
    </div>
  );
}

export function AcceptanceReportCard({ report }: { report: AcceptanceReport }) {
  const t = useT();
  const failed = report.outcome === "fail";
  const { ledger } = report;
  const cells: Array<{ label: string; value: string }> = [
    { label: t("chat.acceptance.ledgerFiles"), value: String(ledger.fileCount) },
    {
      label: t("chat.acceptance.ledgerLines"),
      value: `+${ledger.addedLines} −${ledger.deletedLines}`,
    },
    {
      label: t("chat.acceptance.ledgerTokens"),
      value: ledger.tokens === null ? t("chat.acceptance.noData") : ledger.tokens.toLocaleString(),
    },
    {
      label: t("chat.acceptance.ledgerDuration"),
      value:
        ledger.durationMs === null
          ? t("chat.acceptance.noData")
          : (formatToolDuration(ledger.durationMs) ?? t("chat.acceptance.noData")),
    },
  ];
  return (
    <details className="message-details" open={failed}>
      <summary>
        <ShieldCheck size={11} className="mr-1 inline-block align-[-1px]" />
        {t("chat.acceptance.title")}
        <span className="ml-2 inline-flex items-center gap-1 align-[-1px]">
          {report.gates.map((gate) => (
            <GateIcon key={gate.id} status={gate.status} />
          ))}
        </span>
        <span className="ml-2 text-[var(--faint)]">
          {ledger.committed ? t("chat.acceptance.landed") : t("chat.acceptance.notLanded")}
        </span>
      </summary>
      <div className="message-details-body space-y-2">
        <div className="grid grid-cols-1 gap-1.5 min-[420px]:grid-cols-2">
          {report.gates.map((gate) => (
            <GateCell key={gate.id} gate={gate} />
          ))}
        </div>
        {report.intercepts.map((intercept, index) => (
          <div
            key={`${intercept.ruleName}-${index}`}
            className="rounded-md border border-[var(--danger)]/50 bg-[var(--danger)]/5 p-2"
          >
            <div className="flex items-center gap-1.5 text-[11.5px] font-semibold text-[var(--danger)]">
              <AlertTriangle size={12} className="shrink-0" />
              {t("chat.acceptance.interceptTitle")} · {intercept.ruleName}
            </div>
            {intercept.description ? (
              <div className="mt-0.5 text-[11px] text-[var(--muted)]">{intercept.description}</div>
            ) : null}
            <div className="mt-0.5 flex flex-wrap gap-x-2 text-[10.5px] text-[var(--faint)]">
              {intercept.source ? (
                <span>{t("chat.acceptance.interceptSource", { source: intercept.source })}</span>
              ) : null}
              {intercept.approvedBy ? (
                <span>
                  {t("chat.acceptance.interceptApprovedBy", { name: intercept.approvedBy })}
                </span>
              ) : null}
              {intercept.ruleKind ? (
                <span className="font-mono-ui">{intercept.ruleKind}</span>
              ) : null}
            </div>
            {intercept.detail ? (
              <pre className="mt-1 max-h-36 overflow-auto rounded-md bg-[var(--code-bg)] p-2 font-mono-ui text-[10.5px] leading-snug whitespace-pre-wrap text-[var(--muted)]">
                {intercept.detail}
              </pre>
            ) : null}
          </div>
        ))}
        {report.otherChecks.length > 0 ? (
          <div className="rounded-md border border-[var(--border)] p-2">
            <div className="mb-1 text-[11.5px] font-semibold text-[var(--text)]">
              {t("chat.acceptance.otherChecks")}
            </div>
            <div className="space-y-1.5">
              {report.otherChecks.map((check, index) => (
                <CheckEvidence key={`${check.name}-${index}`} check={check} />
              ))}
            </div>
          </div>
        ) : null}
        <div>
          <div className="grid grid-cols-4 gap-1.5">
            {cells.map((cell) => (
              <div
                key={cell.label}
                className="min-w-0 rounded-md border border-[var(--border)] px-2 py-1.5 text-center"
              >
                <div className="truncate font-mono-ui text-[12px] font-semibold text-[var(--text)]">
                  {cell.value}
                </div>
                <div className="text-[10px] text-[var(--faint)]">{cell.label}</div>
              </div>
            ))}
          </div>
          {ledger.files.length > 0 ? (
            <div className="mt-1 font-mono-ui text-[10.5px] leading-snug break-all text-[var(--faint)]">
              {ledger.files.join(" · ")}
              {ledger.fileCount > ledger.files.length
                ? ` … +${ledger.fileCount - ledger.files.length}`
                : ""}
            </div>
          ) : null}
        </div>
      </div>
    </details>
  );
}
