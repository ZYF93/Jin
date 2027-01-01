import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeftRight,
  ChevronRight,
  Command,
  Download,
  FileCode2,
  FolderOpen,
  FolderPlus,
  GitBranch,
  GitPullRequest,
  History,
  Layers3,
  ListTree,
  MoonStar,
  PanelLeft,
  RefreshCw,
  ScanSearch,
  Settings,
  ShieldCheck,
  Square,
  Undo2,
  XCircle,
} from "lucide-react";
import type { MessageKey } from "../../shared/i18n";
import {
  formatAccelerator,
  matchesAccelerator,
  resolveKeybindings,
  type KeybindingCommand,
} from "../../shared/keybindings";
import { useLanguage, useT } from "../lib/i18n";
import { showScanEntry } from "../lib/scan-gate";
import { isImeComposing, isReviewing } from "../lib/utils";
import { useJin } from "../state/useJin";

interface PaletteCommand {
  id: string;
  group: MessageKey;
  label: MessageKey;
  labelParams?: Record<string, string>;
  icon: typeof Command;
  /** Registry command whose resolved binding is shown, when rebindable. */
  binding?: KeybindingCommand;
  shortcut?: string;
  keywords?: string;
  enabled: boolean;
  run: () => void;
}

function platform(): "darwin" | "other" {
  return typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform)
    ? "darwin"
    : "other";
}

/**
 * Clamp the highlighted index into the current (enabled, filtered) list.
 * The list shrinks without a query change when a command's `enabled`
 * flips while the palette is open (agent finishes, proposal resolves);
 * an unclamped index then highlights nothing and Enter runs nothing.
 */
export function clampActiveIndex(active: number, length: number): number {
  if (length <= 0) return 0;
  if (!Number.isFinite(active) || active < 0) return 0;
  return Math.min(Math.floor(active), length - 1);
}

/** Subsequence fuzzy match: "opnprj" matches "Open project". */
export function fuzzyMatch(needle: string, haystack: string): boolean {
  if (!needle) return true;
  let index = 0;
  for (const char of haystack.toLowerCase()) {
    if (char === needle[index]) index += 1;
    if (index >= needle.length) return true;
  }
  return index >= needle.length;
}

export function CommandPalette() {
  const t = useT();
  const language = useLanguage();
  const open = useJin((state) => state.commandOpen);
  const setOpen = useJin((state) => state.setCommandOpen);
  const app = useJin((state) => state.app);
  const openProject = useJin((state) => state.openProject);
  const createProject = useJin((state) => state.createProject);
  const closeProject = useJin((state) => state.closeProject);
  const scan = useJin((state) => state.scan);
  const refresh = useJin((state) => state.refresh);
  const setLeftTab = useJin((state) => state.setLeftTab);
  const setIntentsCollapsed = useJin((state) => state.setIntentsCollapsed);
  const setReviewOpen = useJin((state) => state.setReviewOpen);
  const approveProposal = useJin((state) => state.approveProposal);
  const rejectProposal = useJin((state) => state.rejectProposal);
  const expandAllL0 = useJin((state) => state.expandAllL0);
  const collapseAllL0 = useJin((state) => state.collapseAllL0);
  const openSettings = useJin((state) => state.openSettings);
  const toggleIntents = useJin((state) => state.toggleIntents);
  const saveSettings = useJin((state) => state.saveSettings);
  const openNewWindow = useJin((state) => state.openNewWindow);
  const exportDiagnostics = useJin((state) => state.exportDiagnostics);
  const cancelAgent = useJin((state) => state.cancelAgent);
  const undoImplementation = useJin((state) => state.undoImplementation);
  const retrySemantic = useJin((state) => state.retrySemantic);
  const checkForUpdates = useJin((state) => state.checkForUpdates);

  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  const hasProject = Boolean(app?.project);
  const bindings = resolveKeybindings(app?.settings.ui.keybindings);
  const agentBusy = Boolean(app && app.agent.phase !== "idle" && app.agent.phase !== "error");
  const proposal = app?.proposal ?? null;
  const reviewing = isReviewing(proposal);
  const scanEntry = showScanEntry({
    hasProject,
    reviewing,
    emptyProject: app?.scan.emptyProject,
    nodeCount: app?.snapshot ? Object.keys(app.snapshot.nodes).length : 0,
  });
  const l0Ids = useMemo(
    () =>
      Object.values(app?.snapshot?.nodes ?? {})
        .filter((node) => node.level === "L0")
        .map((node) => node.id),
    [app?.snapshot],
  );

  const commands = useMemo<PaletteCommand[]>(() => {
    const run = (action: () => void) => () => {
      setOpen(false);
      action();
    };
    return [
      {
        id: "open-project",
        group: "command.group.project",
        label: "command.openProject",
        icon: FolderOpen,
        binding: "openProject",
        enabled: true,
        run: run(() => void openProject()),
      },
      {
        id: "new-project",
        group: "command.group.project",
        label: "command.newProject",
        icon: FolderPlus,
        binding: "newProject",
        enabled: true,
        run: run(() => void createProject()),
      },
      {
        id: "close-project",
        group: "command.group.project",
        label: "command.closeProject",
        binding: "closeProject",
        icon: XCircle,
        enabled: hasProject,
        run: run(() => void closeProject()),
      },
      {
        id: "scan",
        group: "command.group.project",
        label: "command.scan",
        icon: ScanSearch,
        binding: "scan",
        enabled: scanEntry,
        run: run(() => void scan()),
      },
      {
        id: "refresh",
        group: "command.group.project",
        label: "command.refresh",
        icon: RefreshCw,
        enabled: hasProject,
        run: run(() => void refresh()),
      },
      {
        id: "intents",
        group: "command.group.navigate",
        label: "command.intents",
        icon: ListTree,
        enabled: hasProject,
        run: run(() => {
          setLeftTab("intents");
          setIntentsCollapsed(false);
        }),
      },
      {
        id: "files",
        group: "command.group.navigate",
        label: "command.files",
        icon: FileCode2,
        enabled: hasProject,
        run: run(() => {
          setLeftTab("files");
          setIntentsCollapsed(false);
        }),
      },
      {
        id: "git",
        group: "command.group.navigate",
        label: "command.git",
        icon: GitBranch,
        enabled: hasProject,
        run: run(() => setLeftTab("git")),
      },
      {
        id: "constraints",
        group: "command.group.navigate",
        label: "command.constraints",
        icon: ShieldCheck,
        enabled: true,
        run: run(() => openSettings("constraints")),
      },
      {
        id: "review",
        group: "command.group.review",
        label: "command.review",
        icon: GitPullRequest,
        enabled: reviewing,
        run: run(() => setReviewOpen(true)),
      },
      {
        id: "approve",
        group: "command.group.review",
        label: "command.approve",
        icon: ShieldCheck,
        binding: "approve",
        enabled: proposal?.status === "in_review",
        run: run(() => void approveProposal()),
      },
      {
        id: "reject",
        group: "command.group.review",
        label: "command.reject",
        binding: "reject",
        icon: XCircle,
        enabled: reviewing,
        run: run(() => void rejectProposal()),
      },
      {
        id: "expand-all",
        group: "command.group.view",
        label: "command.expandAll",
        icon: Layers3,
        enabled: hasProject && l0Ids.length > 0,
        run: run(() => expandAllL0(l0Ids)),
      },
      {
        id: "collapse-all",
        group: "command.group.view",
        label: "command.collapseAll",
        icon: PanelLeft,
        enabled: hasProject,
        run: run(() => collapseAllL0()),
      },
      {
        id: "toggle-intents",
        group: "command.group.view",
        label: "command.toggleIntents",
        icon: PanelLeft,
        binding: "toggleIntents",
        enabled: hasProject,
        run: run(() => toggleIntents()),
      },
      {
        id: "settings",
        group: "command.group.preferences",
        label: "command.settings",
        icon: Settings,
        binding: "settings",
        enabled: true,
        run: run(() => openSettings("general")),
      },
      {
        id: "new-window",
        group: "command.group.project",
        label: "command.newWindow",
        icon: FolderPlus,
        binding: "newWindow",
        keywords: "window parallel project 窗口 并行",
        enabled: true,
        run: run(() => void openNewWindow()),
      },
      ...(app?.recentProjects ?? [])
        .filter((project) => project.path !== app?.project?.root)
        .slice(0, 5)
        .map((project): PaletteCommand => ({
          id: `recent-${project.path}`,
          group: "command.group.recent",
          label: "command.recentProject",
          labelParams: { name: project.name },
          icon: History,
          keywords: project.path,
          enabled: true,
          run: run(() => void openProject(project.path)),
        })),
      {
        id: "cancel-agent",
        group: "command.group.review",
        label: "command.cancelAgent",
        icon: Square,
        keywords: "stop cancel 停止 取消",
        enabled: agentBusy,
        run: run(() => void cancelAgent()),
      },
      {
        id: "undo-implementation",
        group: "command.group.review",
        label: "command.undoImplementation",
        icon: Undo2,
        keywords: "undo rollback 撤销 回滚",
        enabled: hasProject && !reviewing,
        run: run(() => void undoImplementation()),
      },
      {
        id: "retry-semantic",
        group: "command.group.project",
        label: "command.retrySemantic",
        icon: RefreshCw,
        keywords: "semantic retry 语义 重试",
        enabled: hasProject && !reviewing,
        run: run(() => void retrySemantic()),
      },
      {
        id: "toggle-theme",
        group: "command.group.preferences",
        label: "command.toggleTheme",
        icon: MoonStar,
        keywords: "theme dark light 主题 深色 浅色",
        enabled: true,
        run: run(() => {
          void saveSettings({ theme: app?.settings.theme === "dark" ? "light" : "dark" });
        }),
      },
      {
        id: "check-updates",
        group: "command.group.preferences",
        label: "command.checkUpdates",
        icon: RefreshCw,
        keywords: "update version 更新 版本",
        enabled: true,
        run: run(() => void checkForUpdates()),
      },
      {
        id: "export-diagnostics",
        group: "command.group.preferences",
        label: "command.exportDiagnostics",
        icon: Download,
        keywords: "diagnostics crash log 诊断 崩溃 日志",
        enabled: true,
        run: run(() => void exportDiagnostics()),
      },
      {
        id: "language",
        group: "command.group.preferences",
        label: "command.toggleLanguage",
        icon: ArrowLeftRight,
        shortcut: language === "en" ? "中文" : "English",
        enabled: true,
        run: run(() => {
          void saveSettings({ language: language === "en" ? "zh" : "en" });
        }),
      },
    ];
  }, [
    agentBusy,
    app?.project?.root,
    app?.recentProjects,
    app?.settings.theme,
    approveProposal,
    cancelAgent,
    checkForUpdates,
    exportDiagnostics,
    openNewWindow,
    retrySemantic,
    undoImplementation,
    closeProject,
    collapseAllL0,
    createProject,
    expandAllL0,
    hasProject,
    l0Ids,
    language,
    openProject,
    openSettings,
    proposal?.status,
    refresh,
    rejectProposal,
    reviewing,
    saveSettings,
    scan,
    scanEntry,
    setIntentsCollapsed,
    setLeftTab,
    setOpen,
    setReviewOpen,
    toggleIntents,
  ]);

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return commands.filter((command) => {
      if (!command.enabled) return false;
      if (!needle) return true;
      const haystack = `${t(command.label, command.labelParams)} ${command.keywords ?? ""} ${command.id}`;
      return haystack.toLowerCase().includes(needle) || fuzzyMatch(needle, haystack);
    });
  }, [commands, query, t]);

  const activeIndex = clampActiveIndex(active, filtered.length);

  useEffect(() => {
    if (active !== activeIndex) setActive(activeIndex);
  }, [active, activeIndex]);

  useEffect(() => {
    if (!open) {
      setQuery("");
      setActive(0);
      return;
    }
    const timer = window.setTimeout(() => inputRef.current?.focus(), 0);
    return () => window.clearTimeout(timer);
  }, [open]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (
        matchesAccelerator(
          event,
          resolveKeybindings(useJin.getState().app?.settings.ui.keybindings).commandPalette,
          platform(),
        )
      ) {
        event.preventDefault();
        setOpen(!useJin.getState().commandOpen);
        return;
      }
      if (!useJin.getState().commandOpen) return;
      // Enter mid-composition confirms the IME candidate, not the command.
      if (isImeComposing(event)) return;
      if (event.key === "Escape") {
        event.preventDefault();
        setOpen(false);
        return;
      }
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setActive((index) =>
          filtered.length === 0
            ? 0
            : (clampActiveIndex(index, filtered.length) + 1) % filtered.length,
        );
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        setActive((index) =>
          filtered.length === 0
            ? 0
            : (clampActiveIndex(index, filtered.length) - 1 + filtered.length) % filtered.length,
        );
        return;
      }
      if (event.key === "Enter") {
        event.preventDefault();
        filtered[clampActiveIndex(active, filtered.length)]?.run();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [active, filtered, setOpen]);

  useEffect(() => {
    setActive(0);
  }, [query]);

  if (!open) return null;

  let lastGroup: MessageKey | null = null;

  return (
    <div
      className="overlay z-[70]"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) setOpen(false);
      }}
    >
      <div
        className="modal mt-[12vh] w-full max-w-[560px] self-start"
        role="dialog"
        aria-modal="true"
        aria-label={t("command.title")}
      >
        <div className="flex items-center gap-2.5 border-b border-[var(--border)] px-4 py-3">
          <Command size={15} className="text-[var(--accent)]" />
          <input
            ref={inputRef}
            className="w-full bg-transparent text-[13px] outline-none placeholder:text-[var(--faint)]"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={t("command.placeholder")}
            aria-label={t("command.title")}
            role="combobox"
            aria-expanded="true"
            aria-controls="command-palette-list"
            aria-activedescendant={
              filtered[activeIndex] ? `command-palette-${filtered[activeIndex].id}` : undefined
            }
          />
          <span className="kbd">Esc</span>
        </div>
        <div className="max-h-[52vh] overflow-y-auto p-2" role="listbox" id="command-palette-list">
          {filtered.length === 0 ? (
            <div className="px-3 py-6 text-center text-[12px] text-[var(--muted)]">
              {t("command.noResults")}
            </div>
          ) : (
            filtered.map((command, index) => {
              const Icon = command.icon;
              const showGroup = command.group !== lastGroup;
              lastGroup = command.group;
              return (
                <div key={command.id}>
                  {showGroup ? (
                    <div className="px-2.5 pt-3 pb-1 text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--faint)]">
                      {t(command.group)}
                    </div>
                  ) : null}
                  <button
                    id={`command-palette-${command.id}`}
                    role="option"
                    aria-selected={index === activeIndex}
                    className={`flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-[12.5px] transition-colors ${
                      index === activeIndex
                        ? "bg-[var(--accent-soft)] text-[var(--text)]"
                        : "text-[var(--muted)] hover:bg-[var(--control)]"
                    }`}
                    onMouseEnter={() => setActive(index)}
                    onClick={command.run}
                  >
                    <Icon size={14} className="shrink-0 text-[var(--accent)]" />
                    <span className="flex-1">{t(command.label, command.labelParams)}</span>
                    {command.binding && bindings[command.binding] ? (
                      <span className="font-mono-ui text-[11px] text-[var(--faint)]">
                        {formatAccelerator(bindings[command.binding], platform())}
                      </span>
                    ) : command.shortcut ? (
                      <span className="font-mono-ui text-[11px] text-[var(--faint)]">
                        {command.shortcut}
                      </span>
                    ) : (
                      <ChevronRight size={13} className="text-[var(--faint)]" />
                    )}
                  </button>
                </div>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
