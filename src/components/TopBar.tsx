import {
  AlertTriangle,
  CircleDot,
  GitBranch,
  PanelLeftClose,
  PanelLeftOpen,
  RefreshCw,
  ScanSearch,
  Settings,
  ShieldCheck,
} from "lucide-react";
import { useJin } from "../state/useJin";
import { useT } from "../lib/i18n";
import { BrandMark, Spinner } from "./ui";
import { showScanEntry } from "../lib/scan-gate";
import { formatCount, isReviewing, nextOrdinal, ordinalLabel } from "../lib/utils";

export function TopBar() {
  const t = useT();
  const app = useJin((state) => state.app);
  const gitStatus = useJin((state) => state.gitStatus);
  const busy = useJin((state) => state.busy);
  const intentsCollapsed = useJin((state) => state.intentsCollapsed);
  const toggleIntents = useJin((state) => state.toggleIntents);
  const openSettings = useJin((state) => state.openSettings);
  const scan = useJin((state) => state.scan);
  const refresh = useJin((state) => state.refresh);

  if (!app?.project) return null;
  const project = app.project;
  const reviewing = isReviewing(app.proposal);
  const nodes = app.snapshot ? Object.keys(app.snapshot.nodes).length : 0;
  const files = app.scan.files;
  const latestVersion = app.snapshot
    ? Math.max(0, ...Object.values(app.snapshot.versions).map((v) => v.ordinal ?? 0))
    : 0;
  const scanBusy = busy === t("busy.scanning") || app.scan.phase === "scanning";
  const scanEntry = showScanEntry({
    hasProject: true,
    reviewing,
    emptyProject: app.scan.emptyProject,
    nodeCount: nodes,
  });

  return (
    <header className="glass z-30 flex h-[44px] shrink-0 items-center gap-3 border-x-0 border-t-0 px-3">
      {/* Cluster 1: Brand + Project + Branch + Path */}
      <div className="flex min-w-0 items-center gap-2.5">
        <BrandMark size={24} />
        <div className="flex min-w-0 items-center gap-2">
          <span className="max-w-[180px] truncate text-[13px] font-semibold tracking-tight">
            {project.name}
          </span>
          {(gitStatus?.branch ?? project.gitBranch) ? (
            <span className="chip h-[22px] max-w-[140px] gap-1 px-2 text-[11px]">
              <GitBranch size={10} className="shrink-0 text-[var(--faint)]" />
              <span className="truncate">{gitStatus?.branch ?? project.gitBranch}</span>
            </span>
          ) : null}
          <span
            className="font-mono-ui hidden max-w-[240px] truncate text-[11px] text-[var(--faint)] xl:inline"
            title={project.root}
          >
            {project.root}
          </span>
        </div>
      </div>

      {/* Cluster 2: Compact Architecture Summary */}
      <div className="ml-2 hidden items-center gap-2 rounded-md border border-[var(--border)] bg-[var(--panel-soft)] px-2.5 py-1 lg:flex">
        <span
          className="font-mono-ui text-[11px] text-[var(--muted)]"
          title={t("topbar.nodes.title")}
        >
          {t("topbar.nodes", { display: formatCount(nodes), count: nodes })}
        </span>
        <span className="text-[var(--border-strong)]">·</span>
        <span
          className="font-mono-ui text-[11px] text-[var(--muted)]"
          title={t("topbar.files.title")}
        >
          {t("topbar.files", { display: formatCount(files), count: files })}
        </span>
        <span className="text-[var(--border-strong)]">·</span>
        <span
          className="font-mono-ui text-[11px] text-[var(--muted)]"
          title={t("topbar.wal.title")}
        >
          {t("topbar.wal", { display: latestVersion })}
        </span>
        {app.wal.conflicts.length > 0 ? (
          <>
            <span className="text-[var(--border-strong)]">·</span>
            <span className="font-mono-ui flex items-center gap-1 text-[11px] font-medium text-[var(--danger)]">
              <AlertTriangle size={11} />
              {t("topbar.conflicts", {
                display: formatCount(app.wal.conflicts.length),
                count: app.wal.conflicts.length,
              })}
            </span>
          </>
        ) : null}
      </div>

      {/* Cluster 3 & 4: Status Pill + Actions */}
      <div className="ml-auto flex items-center gap-1.5">
        <div className="mr-1 hidden items-center md:flex">
          <span
            className={`chip ${
              app.scan.phase === "failed"
                ? "chip-danger"
                : reviewing
                  ? "chip-warning"
                  : "chip-success"
            }`}
            title={app.scan.message}
          >
            {scanBusy ? (
              <Spinner size={10} />
            ) : reviewing ? (
              <ShieldCheck size={11} />
            ) : (
              <CircleDot size={10} />
            )}
            {reviewing
              ? t("topbar.inReview", {
                  ordinal: ordinalLabel(app.proposal?.ordinal ?? nextOrdinal(app.snapshot)),
                })
              : app.scan.phase === "scanning"
                ? t("topbar.scanning")
                : app.scan.phase === "failed"
                  ? t("topbar.scanFailed")
                  : t("topbar.files", {
                      display: formatCount(app.scan.files),
                      count: app.scan.files,
                    })}
          </span>
        </div>
        <button
          className="icon-btn"
          onClick={() => void refresh()}
          disabled={Boolean(busy)}
          title={t("topbar.refresh.title")}
          aria-label={t("common.refresh")}
        >
          <RefreshCw size={15} />
        </button>
        {scanEntry ? (
          <button
            className="icon-btn"
            onClick={() => void scan()}
            disabled={Boolean(busy)}
            title={t("topbar.scan.title")}
            aria-label={t("common.scan")}
          >
            {scanBusy ? <Spinner size={15} /> : <ScanSearch size={15} />}
          </button>
        ) : null}
        <span className="mx-0.5 h-5 w-px bg-[var(--border)]" />
        <button
          className={`icon-btn ${intentsCollapsed ? "" : "active"}`}
          onClick={toggleIntents}
          title={intentsCollapsed ? t("topbar.expandIntents") : t("topbar.collapseIntents")}
          aria-label={t("topbar.toggleIntents")}
        >
          {intentsCollapsed ? <PanelLeftOpen size={15} /> : <PanelLeftClose size={15} />}
        </button>
        <button
          className="icon-btn"
          onClick={() => openSettings("general")}
          title={t("topbar.settings")}
          aria-label={t("topbar.openSettings")}
        >
          <Settings size={15} />
        </button>
      </div>
    </header>
  );
}
