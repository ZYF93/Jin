import { FileCode2, GitBranch, Layers3, Settings, ShieldCheck, Sparkles } from "lucide-react";
import { useT } from "../lib/i18n";
import { useJin } from "../state/useJin";
import { nextOrdinal, ordinalLabel } from "../lib/utils";
import { FilePanel } from "./FilePanel";
import { IntentPanel } from "./IntentPanel";
import { RunPanel } from "./RunPanel";
import type { LeftTab } from "../state/useJin";

/**
 * Activity rail + drawer. The drawer only hosts intents/files; Git is a
 * full page and constraints live in Settings (category 8) — there are no
 * compact duplicate panels to fall back to when those pages close.
 */
export function LeftPanel() {
  const t = useT();
  const app = useJin((state) => state.app);
  const collapsed = useJin((state) => state.intentsCollapsed);
  const leftTab = useJin((state) => state.leftTab);
  const setLeftTab = useJin((state) => state.setLeftTab);
  const setIntentsCollapsed = useJin((state) => state.setIntentsCollapsed);
  const openSettings = useJin((state) => state.openSettings);
  const page = useJin((state) => state.page);
  const settingsCategory = useJin((state) => state.settingsCategory);

  const proposal = app?.proposal;
  const drawerTab = leftTab === "files" ? "files" : "intents";
  const drawerTitle = drawerTab === "files" ? t("left.files") : t("left.intentsTab");
  const pendingConstraints = app?.constraints?.proposals.length ?? 0;
  const currentOrdinal = nextOrdinal(app?.snapshot) - 1;
  const drawerTag =
    drawerTab === "intents"
      ? proposal
        ? `WAL ${ordinalLabel(proposal.ordinal)}`
        : currentOrdinal > 0
          ? `WAL ${ordinalLabel(currentOrdinal)}`
          : null
      : null;

  // Clicking the active drawer activity collapses the content panel; the
  // rail itself always stays visible. Git/constraints navigate to their
  // full pages instead of opening a drawer.
  const activate = (tab: LeftTab): void => {
    if (tab === "git" || tab === "constraints") {
      setLeftTab(tab);
      return;
    }
    if (leftTab === tab && !collapsed && page === "workspace") {
      setIntentsCollapsed(true);
      return;
    }
    setLeftTab(tab);
    setIntentsCollapsed(false);
  };

  const titleFor = (tab: LeftTab, label: string): string =>
    leftTab === tab && !collapsed && page === "workspace" ? t("left.collapsePanel") : label;

  const inSettings = page === "settings";
  const constraintsActive = inSettings && settingsCategory === "constraints";
  const toolsActive = inSettings && settingsCategory === "tools";
  const settingsActive = inSettings && !constraintsActive && !toolsActive;

  return (
    <div className="flex min-h-0 shrink-0">
      <aside className="rail flex shrink-0 flex-col items-center gap-1.5 py-2.5">
        <button
          className={`rail-btn ${leftTab === "intents" && !collapsed && page === "workspace" ? "active" : ""}`}
          onClick={() => activate("intents")}
          title={titleFor("intents", t("left.intentsTab"))}
          aria-label={titleFor("intents", t("left.intentsTab"))}
        >
          <Layers3 size={16} />
          {proposal && (proposal.status === "in_review" || proposal.status === "stale") ? (
            <span className="absolute top-1.5 right-1.5 h-1.5 w-1.5 rounded-full bg-[var(--warning)]" />
          ) : null}
        </button>
        <button
          className={`rail-btn ${leftTab === "files" && !collapsed && page === "workspace" ? "active" : ""}`}
          onClick={() => activate("files")}
          title={titleFor("files", t("left.files"))}
          aria-label={titleFor("files", t("left.files"))}
        >
          <FileCode2 size={16} />
        </button>
        <button
          className={`rail-btn ${page === "git" ? "active" : ""}`}
          onClick={() => activate("git")}
          title={t("left.git")}
          aria-label={t("left.git")}
        >
          <GitBranch size={16} />
        </button>
        <button
          className={`rail-btn ${constraintsActive ? "active" : ""}`}
          onClick={() => activate("constraints")}
          title={t("left.constraints")}
          aria-label={t("left.constraints")}
        >
          <ShieldCheck size={16} />
          {pendingConstraints > 0 ? (
            <span className="absolute top-1.5 right-1.5 h-1.5 w-1.5 rounded-full bg-[var(--accent)]" />
          ) : null}
        </button>
        <div className="my-1 h-px w-5 bg-[var(--border)]" />
        <button
          className={`rail-btn ${toolsActive ? "active" : ""}`}
          onClick={() => openSettings("tools")}
          title={t("left.tools")}
          aria-label={t("left.tools")}
        >
          <Sparkles size={15} />
        </button>
        <div className="mt-auto">
          <button
            className={`rail-btn ${settingsActive ? "active" : ""}`}
            onClick={() => openSettings("general")}
            title={t("left.settings")}
            aria-label={t("left.settings")}
          >
            <Settings size={16} />
          </button>
        </div>
      </aside>

      {!collapsed && page === "workspace" ? (
        <aside className="glass flex w-[320px] shrink-0 flex-col overflow-hidden border-y-0 border-l-0 2xl:w-[344px]">
          <div className="flex h-[40px] shrink-0 items-center justify-between border-b border-[var(--border)] px-3">
            <span className="text-[12.5px] font-semibold tracking-tight">{drawerTitle}</span>
            {drawerTag ? (
              <span className="font-mono-ui text-[11px] text-[var(--faint)]">{drawerTag}</span>
            ) : null}
          </div>
          <div className="min-h-0 flex-1 overflow-hidden">
            {drawerTab === "files" ? <FilePanel /> : <IntentPanel />}
          </div>
          <RunPanel />
        </aside>
      ) : null}
    </div>
  );
}
