import { create } from "zustand";
import type {
  AppState,
  ArchitectureNodeDetail,
  AppSettings,
  ChatMode,
  ChatStream,
  JinEvent,
  FileContent,
  FileNode,
  GitActionResult,
  GitBranchList,
  GitCommit,
  GitCommitDetail,
  GitStatus,
  InvariantTargetDraft,
  LspInstallResult,
  MarketplaceSearchResult,
  MenuAction,
  McpConfigScope,
  McpEditResult,
  McpImportSourceInfo,
  McpServerConfig,
  ProposalView,
  SettingsPatch,
  ToolsInfo,
  UpdateState,
  VersionReplay,
} from "../../shared/ipc";
import { setLanguage, t } from "../lib/i18n";
import { showScanEntry } from "../lib/scan-gate";
import { applyAppStatePatch } from "../../shared/state-patch";
import {
  draftForProject,
  draftWithRestoredTexts,
  enqueueTurn,
  errorMessage,
  isAgentSettledPhase,
  isAgentWorkingPhase,
  isReviewing,
  shouldAcceptJinEvent,
  shouldApplyExecuteResult,
  shouldFlushQueue,
  stripIpcErrorPrefix,
  withProjectDraft,
  type ProjectDrafts,
} from "../lib/utils";

export type LeftTab = "intents" | "files" | "git" | "constraints";
export type SettingsTab = "general" | "provider" | "team" | "tools";
export type SettingsCategory =
  | "model"
  | "safety"
  | "scan"
  | "tools"
  | "git"
  | "look"
  | "data"
  | "constraints";
export type AppPage = "workspace" | "settings" | "git";
export type ToastKind = "info" | "success" | "error";

export interface Toast {
  id: number;
  kind: ToastKind;
  message: string;
}

export type ExpandedL0 = Record<string, true>;

/** A chat turn typed while the agent was still working; sent when it settles. */
export interface QueuedTurn {
  text: string;
  images?: string[];
  /** Mode captured at send time; switching the chip later never rewrites it. */
  mode: ChatMode;
}

/** Phases during which the agent owns the conversation and new turns queue. */
export const isAgentWorking = isAgentWorkingPhase;

/**
 * True when the agent owns nothing and a queued turn may start right away.
 * Includes the error phase: a failed turn is finished, so queued turns flush
 * instead of being stranded behind it.
 */
export const isAgentSettled = isAgentSettledPhase;

interface JinStore {
  app: AppState | null;
  ready: boolean;
  startupError: string | null;
  busy: string | null;
  toasts: Toast[];
  intentsCollapsed: boolean;
  /** L0 modules whose L1 units are currently revealed. */
  expandedL0: ExpandedL0;
  leftTab: LeftTab;
  selectedNodeId: string | null;
  /** On-demand architecture detail for the selected node (C batch 8). */
  nodeDetail: ArchitectureNodeDetail | null;
  loadNodeDetail: (nodeId: string | null) => Promise<void>;
  /** Direct-relation focus mode on the architecture canvas. */
  focusNodeId: string | null;
  /** Render the bundled demo architecture instead of a project. */
  demoGraph: boolean;
  settingsOpen: boolean;
  settingsTab: SettingsTab;
  settingsCategory: SettingsCategory;
  page: AppPage;
  commandOpen: boolean;
  reviewOpen: boolean;
  /** Node selected in the review dialog, synced both ways with the canvas. */
  reviewSelectedNodeId: string | null;
  /** Sidebar click asking the review canvas to expand + center a module. */
  reviewFocusRequest: { nodeId: string; nonce: number } | null;
  selectedVersionId: string | null;
  versionReplay: VersionReplay | null;
  versionReplayLoading: boolean;
  versionReplayError: string | null;
  fileTree: FileNode | null;
  fileTreeLoading: boolean;
  selectedFile: string | null;
  selectedLine: number | null;
  fileContent: FileContent | null;
  fileLoading: boolean;
  fileError: string | null;
  /** Transient assistant text from the current planning/implementation turn. */
  stream: ChatStream | null;
  /**
   * Turns typed while the agent was still working. They flush automatically
   * once the agent settles — unless the user pressed Stop, which holds the
   * queue (`queueHeldAfterStop`) until an explicit resume.
   */
  queue: QueuedTurn[];
  /** True after Stop with queued turns pending: they must not auto-send. */
  queueHeldAfterStop: boolean;
  /** True while a Stop press is tearing the running operation down. */
  cancelling: boolean;
  /** Composer drafts isolated per project root. */
  drafts: ProjectDrafts;
  /** Composer mode per project root (absent = "change"), like drafts. */
  chatModes: Record<string, ChatMode>;
  /**
   * Constraint drafting inputs per project root. Kept in the store (not
   * component state) so a failed draft restores even after switching
   * projects unmounted the constraint library.
   */
  constraintDrafts: Record<
    string,
    {
      correction: string;
      invariant: string;
      invariantModule?: string;
      invariantExport?: string;
      invariantSecondary?: string;
    }
  >;
  /** Text to refill the composer with (e.g. after undoing a message). */
  composerSeed: string;
  update: UpdateState | null;
  gitStatus: GitStatus | null;
  gitBranches: GitBranchList | null;
  gitCommits: GitCommit[];
  gitDetail: GitCommitDetail | null;
  gitDetailHash: string | null;
  gitLoading: boolean;
  /** Remembered history depth; git actions reload at this limit, not 30. */
  gitHistoryLimit: number;
  gitBranchesLoading: boolean;
  gitDetailLoading: boolean;
  gitAction: string | null;
  gitError: string | null;

  initialize: () => Promise<void>;
  notify: (kind: ToastKind, message: string) => void;
  dismissToast: (id: number) => void;
  openProject: (path?: string) => Promise<void>;
  createProject: () => Promise<void>;
  closeProject: () => Promise<void>;
  openNewWindow: () => Promise<void>;
  exportDiagnostics: () => Promise<void>;
  refresh: () => Promise<void>;
  scan: (options?: { incremental?: boolean }) => Promise<void>;
  /** Retry the LLM description over units the last semantic pass left structural. */
  retrySemantic: () => Promise<void>;
  acceptPartialScan: () => Promise<void>;
  amendArchitecture: (versionId: string) => Promise<void>;
  mergeIntent: () => Promise<void>;
  /** True when the turn was sent or queued; false keeps composer text. */
  sendMessage: (text: string, images?: string[], mode?: ChatMode) => Promise<boolean>;
  /** Set the composer mode for one project (applies to the next send). */
  setChatMode: (root: string | null, mode: ChatMode) => void;
  /** Send the oldest queued turn when the agent has settled; no-op otherwise. */
  flushQueue: () => Promise<void>;
  /** Drop every queued turn without sending. */
  clearQueue: () => void;
  /** Explicitly resume a queue held after Stop. */
  resumeQueue: () => void;
  /** Store the composer draft for one project (isolated from other projects). */
  setDraft: (root: string | null, text: string) => void;
  setConstraintDraft: (
    root: string | null,
    field:
      | "correction"
      | "invariant"
      | "invariantModule"
      | "invariantExport"
      | "invariantSecondary",
    text: string,
  ) => void;
  /** Drop one queued turn without sending. */
  removeQueued: (index: number) => void;
  /** Swap two queued turns so the user controls the send order. */
  moveQueued: (from: number, to: number) => void;
  approveProposal: (note?: string) => Promise<boolean>;
  rejectProposal: (note?: string) => Promise<boolean>;
  /** One-click re-plan of the stale proposal with its original plan as context. */
  replanStaleProposal: (note?: string) => Promise<boolean>;
  /**
   * Request changes to the pending proposal: incremental revision from the
   * original plan + feedback. Resolves true only when a revised proposal
   * replaced the original (so callers can clear their feedback draft).
   */
  requestProposalChanges: (feedback: string) => Promise<boolean>;
  retryImplementation: (versionId?: string) => Promise<void>;
  /** Draft a pending constraint proposal from a correction; never auto-enabled. */
  proposeConstraint: (correctionText: string) => Promise<boolean>;
  /** Draft a pending property-test proposal from an invariant description. */
  proposeInvariantTest: (invariantText: string, target?: InvariantTargetDraft) => Promise<boolean>;
  approveConstraintProposal: (id: string) => Promise<void>;
  rejectConstraintProposal: (id: string) => Promise<void>;
  toggleConstraint: (id: string, enabled: boolean) => Promise<void>;
  deleteConstraint: (id: string) => Promise<void>;
  /** Acceptance-only re-run against retained staged edits. */
  reacceptImplementation: (versionId?: string) => Promise<void>;
  undoImplementation: (versionId?: string) => Promise<void>;
  /** Recall a chat message: drop it and every later message from the history. */
  deleteMessage: (id: string, versionId?: string) => Promise<void>;
  cancelAgent: () => Promise<void>;
  saveSettings: (patch: SettingsPatch) => Promise<boolean>;
  refreshTools: () => Promise<ToolsInfo | null>;
  mcpImportSources: () => Promise<McpImportSourceInfo[]>;
  mcpReadImport: (
    source: McpImportSourceInfo["id"],
  ) => Promise<Array<{ name: string; config: McpServerConfig }>>;
  mcpImport: (
    source: McpImportSourceInfo["id"],
    scope: McpConfigScope,
    names?: string[],
  ) => Promise<McpEditResult | null>;
  mcpUpsert: (
    scope: McpConfigScope,
    name: string,
    config: McpServerConfig,
  ) => Promise<McpEditResult | null>;
  mcpRemove: (scope: McpConfigScope, name: string) => Promise<McpEditResult | null>;
  mcpToggle: (
    scope: McpConfigScope,
    name: string,
    disabled: boolean,
  ) => Promise<McpEditResult | null>;
  mcpReadLayer: (
    scope: McpConfigScope,
  ) => Promise<Array<{ name: string; config: McpServerConfig }> | null>;
  /** Probe RTK for the settings status row. */
  rtkStatus: () => Promise<import("../../shared/ipc").RtkStatus>;
  /** Download and install RTK, then re-probe it. */
  installRtk: () => Promise<import("../../shared/ipc").RtkStatus | null>;
  searchExtensions: (query: string, limit?: number) => Promise<MarketplaceSearchResult | null>;
  installLspExtension: (id: string) => Promise<LspInstallResult | null>;
  uninstallLspExtension: (id: string) => Promise<LspInstallResult | null>;
  installMergeDriver: () => Promise<{ ok: boolean; message: string } | null>;
  getMergeInstructions: () => Promise<string | null>;
  checkForUpdates: () => Promise<void>;
  downloadUpdate: () => Promise<void>;
  installUpdate: () => Promise<void>;
  loadFileTree: () => Promise<void>;
  openFile: (path: string, line?: number) => Promise<void>;
  loadGit: () => Promise<void>;
  loadGitBranches: () => Promise<void>;
  loadGitHistory: (limit?: number) => Promise<void>;
  selectGitCommit: (hash: string | null) => Promise<void>;
  checkoutGit: (
    name: string,
    create?: boolean,
    dirtyAction?: "carry" | "stash",
  ) => Promise<boolean>;
  stageGit: (paths?: string[]) => Promise<boolean>;
  unstageGit: (paths?: string[]) => Promise<boolean>;
  commitGit: (message: string) => Promise<boolean>;
  pushGit: () => Promise<boolean>;
  pullGit: () => Promise<boolean>;
  fetchGit: () => Promise<boolean>;
  initGit: () => Promise<boolean>;
  removeRecentProject: (path: string) => Promise<void>;
  setIntentsCollapsed: (collapsed: boolean) => void;
  toggleIntents: () => void;
  setExpandedL0: (id: string, expanded: boolean) => void;
  toggleExpandedL0: (id: string) => void;
  expandAllL0: (ids: string[]) => void;
  collapseAllL0: () => void;
  setLeftTab: (tab: LeftTab) => void;
  setSelectedNode: (id: string | null) => void;
  setFocusNode: (id: string | null) => void;
  setDemoGraph: (enabled: boolean) => void;
  openSettings: (tab?: SettingsTab | SettingsCategory) => void;
  setPage: (page: AppPage) => void;
  setSettingsOpen: (open: boolean) => void;
  setComposerSeed: (text: string) => void;
  setSettingsTab: (tab: SettingsTab) => void;
  setSettingsCategory: (category: SettingsCategory) => void;
  setCommandOpen: (open: boolean) => void;
  setReviewOpen: (open: boolean) => void;
  focusReviewNode: (nodeId: string) => void;
  setReviewSelectedNode: (nodeId: string | null) => void;
  /** Cancel a pending-implementation version / roll back an implemented one. */
  cancelVersion: (versionId: string) => Promise<void>;
  selectVersion: (versionId: string | null) => Promise<void>;
  handleMenu: (action: MenuAction) => void;
}

let started: Promise<void> | null = null;
let unsubscribe: (() => void) | null = null;
let toastSequence = 0;
/** Last applied project-event seq; older events are dropped as stale. */
let lastEventSeq = 0;
/** Latest intentional project switch; older switch results never apply. */
let latestSwitchSeq = 0;
/**
 * Emitted-state version of the app state currently applied (C batch 8).
 * A state-patch only applies on top of its exact baseVersion; anything else
 * (invoke result from another base, project switch, empty state) resyncs.
 */
let appliedStateVersion: number | null = null;
let stateResyncInFlight = false;
/** Which execute() call currently owns the busy flag. */
let busyOwnerSeq = 0;

export const useJin = create<JinStore>((set, get) => {
  const notify = (kind: ToastKind, rawMessage: string): void => {
    // Error toasts never show Electron's raw IPC wrapper string.
    const message = kind === "error" ? stripIpcErrorPrefix(rawMessage) : rawMessage;
    const id = ++toastSequence;
    set((state) => ({ toasts: [...state.toasts, { id, kind, message }] }));
    window.setTimeout(() => get().dismissToast(id), kind === "error" ? 7200 : 4200);
  };

  const executeDetailed = async (
    label: string,
    action: () => Promise<AppState>,
    options?: { allowProjectChange?: boolean; switchSeq?: number },
  ): Promise<{ app: AppState; applied: boolean } | undefined> => {
    const startRoot = get().app?.project?.root ?? null;
    const owner = ++busyOwnerSeq;
    set({ busy: label });
    try {
      const app = await action();
      const applied = shouldApplyExecuteResult({
        startRoot,
        currentRoot: get().app?.project?.root ?? null,
        resultRoot: app.project?.root ?? null,
        allowProjectChange: options?.allowProjectChange,
        switchSeq: options?.switchSeq,
        latestSwitchSeq,
      });
      // A result from a project the user switched away from must not paint
      // over the current one; callers that only need "did it succeed"
      // (send, propose) use `applied: false` + a defined result instead of
      // treating the completed work as a failure and restoring drafts.
      if (applied) acceptState(app);
      return { app, applied };
    } catch (error) {
      notify("error", errorMessage(error));
      return undefined;
    } finally {
      // Only the execute that owns the busy flag may clear it: a long turn
      // finishing after a project switch must not clear the new project's
      // busy label or flush its queue.
      if (busyOwnerSeq === owner) {
        set({ busy: null });
        if (get().queue.length > 0) void get().flushQueue();
      }
    }
  };

  const execute = async (
    label: string,
    action: () => Promise<AppState>,
    options?: { allowProjectChange?: boolean; switchSeq?: number },
  ): Promise<AppState | undefined> => {
    const result = await executeDetailed(label, action, options);
    return result?.applied ? result.app : undefined;
  };

  const runGit = async (
    label: string,
    action: () => Promise<GitActionResult>,
  ): Promise<boolean> => {
    const root = get().app?.project?.root ?? null;
    set({ gitAction: label, gitError: null });
    try {
      const result = await action();
      // Project switched mid-action: the result belongs to the old project.
      if ((get().app?.project?.root ?? null) !== root) return true;
      set({
        gitStatus: result.status,
        gitAction: null,
        gitDetail: null,
        gitDetailHash: null,
      });
      notify("success", t("git.actionDone", { action: label }));
      await get().loadGitHistory();
      return true;
    } catch (error) {
      if ((get().app?.project?.root ?? null) !== root) return false;
      const message = errorMessage(error);
      set({ gitAction: null, gitError: message });
      notify("error", `${t("git.error")}: ${message}`);
      return false;
    }
  };

  const acceptState = (next: AppState): void => {
    appliedStateVersion = next.stateVersion ?? null;
    setLanguage(next.settings.language);
    const previous = get().app;
    const previousProject = previous?.project?.root ?? null;
    const nextProject = next.project?.root ?? null;
    const projectChanged = previousProject !== nextProject;
    const previousProposal = previous?.proposal;
    const nextProposal = next.proposal;
    const newProposal =
      nextProposal && isReviewing(nextProposal) && nextProposal.id !== previousProposal?.id;
    const reviewEnded =
      Boolean(previousProposal) && isReviewing(previousProposal) && !isReviewing(nextProposal);
    const latestVersion = Object.values(next.snapshot?.versions ?? {})
      .filter((version) => version.ordinal !== null)
      .sort((left, right) => (right.ordinal ?? 0) - (left.ordinal ?? 0))[0];

    const patch: Partial<JinStore> = { app: next };
    // Cancelling mirrors the backend operation state; a settled phase (or a
    // project switch) clears it.
    patch.cancelling = Boolean(next.agent?.cancelling) && isAgentWorking(next.agent?.phase);
    if (projectChanged) {
      // Queued turns belong to the project being left: never silently drop
      // them. Their text returns to that project's composer draft (images
      // cannot be restored as attachments, which the toast states).
      const queued = get().queue;
      if (queued.length > 0 && previousProject) {
        patch.drafts = withProjectDraft(
          get().drafts,
          previousProject,
          draftWithRestoredTexts(
            draftForProject(get().drafts, previousProject),
            queued.map((turn) => turn.text),
          ),
        );
        notify(
          "info",
          t(
            queued.some((turn) => turn.images?.length)
              ? "chat.queueRestoredNoImages"
              : "chat.queueRestored",
            { count: queued.length },
          ),
        );
      }
      patch.queue = [];
      patch.queueHeldAfterStop = false;
      patch.cancelling = false;
      patch.stream = null;
    }
    if (newProposal) {
      patch.expandedL0 = {};
      patch.selectedVersionId = null;
      patch.versionReplay = null;
      patch.versionReplayError = null;
      patch.selectedNodeId = null;
      patch.focusNodeId = null;
      patch.reviewSelectedNodeId = null;
      patch.reviewFocusRequest = null;
    }
    if (newProposal || reviewEnded) patch.reviewOpen = false;
    if (projectChanged) {
      patch.nodeDetail = null;
      patch.fileTree = null;
      patch.fileTreeLoading = false;
      patch.selectedFile = null;
      patch.selectedLine = null;
      patch.fileContent = null;
      patch.fileError = null;
      patch.fileLoading = false;
      patch.selectedNodeId = null;
      patch.focusNodeId = null;
      patch.demoGraph = false;
      patch.expandedL0 = {};
      patch.leftTab = "intents";
      patch.page = "workspace";
      patch.settingsOpen = false;
      patch.reviewOpen = false;
      patch.selectedVersionId = null;
      patch.versionReplay = null;
      patch.versionReplayLoading = false;
      patch.versionReplayError = null;
      patch.gitStatus = null;
      patch.gitBranches = null;
      patch.gitCommits = [];
      patch.gitDetail = null;
      patch.gitDetailHash = null;
      patch.gitBranchesLoading = false;
      patch.gitError = null;
      patch.gitHistoryLimit = 30;
    }
    set(patch);

    // The canvas is a diff viewer, not a live-snapshot viewer. When a project
    // opens or a review resolves, select the newest version and load its diff.
    const shouldSelectLatest =
      latestVersion &&
      !newProposal &&
      !isReviewing(next.proposal) &&
      (projectChanged || reviewEnded) &&
      get().selectedVersionId === null;
    if (shouldSelectLatest) {
      void get().selectVersion(latestVersion.id);
    }

    if (next.project && get().leftTab === "files" && !get().fileTree) {
      void get().loadFileTree();
    }

    // The agent just settled: flush whatever the user queued while it was
    // working — unless Stop held the queue, in which case flushQueue is a
    // no-op until the user explicitly resumes it.
    if (isAgentWorking(previous?.agent?.phase) && !isAgentWorking(next.agent?.phase)) {
      void get().flushQueue();
    }
    // A resolved review gate also unblocks queued turns.
    if (reviewEnded) {
      void get().flushQueue();
    }
  };

  const handleAgentEvent = (state: AppState): void => {
    acceptState(state);
  };

  return {
    app: null,
    ready: false,
    startupError: null,
    busy: null,
    toasts: [],
    queue: [],
    queueHeldAfterStop: false,
    cancelling: false,
    drafts: {},
    chatModes: {},
    constraintDrafts: {},
    intentsCollapsed: false,
    expandedL0: {},
    leftTab: "intents",
    selectedNodeId: null,
    nodeDetail: null,
    focusNodeId: null,
    demoGraph: new URLSearchParams(window.location.search).get("demo") === "1",
    settingsOpen: false,
    settingsTab: "general",
    settingsCategory: "model",
    page: "workspace",
    commandOpen: false,
    reviewOpen: false,
    reviewSelectedNodeId: null,
    reviewFocusRequest: null,
    selectedVersionId: null,
    versionReplay: null,
    versionReplayLoading: false,
    versionReplayError: null,
    fileTree: null,
    fileTreeLoading: false,
    selectedFile: null,
    selectedLine: null,
    fileContent: null,
    fileLoading: false,
    fileError: null,
    stream: null,
    composerSeed: "",
    update: null,
    gitStatus: null,
    gitBranches: null,
    gitCommits: [],
    gitDetail: null,
    gitDetailHash: null,
    gitLoading: false,
    gitHistoryLimit: 30,
    gitBranchesLoading: false,
    gitDetailLoading: false,
    gitAction: null,
    gitError: null,

    initialize: async () => {
      if (started) return started;
      started = (async () => {
        try {
          if (!window.jin) {
            // Browser preview without the Electron preload bridge: fall back to
            // the built-in demo graph so the UI can be reviewed in a web tab.
            if (new URLSearchParams(window.location.search).get("demo") === "1") {
              set({ ready: true, demoGraph: true });
              return;
            }
            throw new Error(t("error.preload"));
          }
          unsubscribe?.();
          unsubscribe = window.jin.onEvent((event: JinEvent) => {
            // Drop expired / previous-project events: a late stream or state
            // from the project the user switched away from must not paint
            // over the current one.
            if (
              !shouldAcceptJinEvent(
                { projectRoot: get().app?.project?.root ?? null, lastSeq: lastEventSeq },
                event,
              )
            ) {
              return;
            }
            if ("seq" in event && typeof event.seq === "number") {
              lastEventSeq = Math.max(lastEventSeq, event.seq);
            }
            if (event.type === "state") {
              acceptState(event.state);
            } else if (event.type === "state-patch") {
              const current = get().app;
              if (
                current &&
                appliedStateVersion !== null &&
                event.baseVersion === appliedStateVersion
              ) {
                acceptState({
                  ...applyAppStatePatch(current, event.patch),
                  stateVersion: event.stateVersion,
                });
              } else if (!stateResyncInFlight) {
                // Base mismatch: an omitted domain only means "unchanged
                // since baseVersion", which is not the state on screen.
                // Resync with one full getState() instead of guessing.
                stateResyncInFlight = true;
                void window.jin
                  .getState()
                  .then((app) => {
                    if ((app.project?.root ?? null) === (get().app?.project?.root ?? null)) {
                      acceptState(app);
                    }
                  })
                  .catch(() => undefined)
                  .finally(() => {
                    stateResyncInFlight = false;
                  });
              }
            } else if (event.type === "chat-delete") {
              // The main process is authoritative for chat history; mirror its
              // cut (the recalled message and every later one) so the deleted
              // turn disappears everywhere before the fresh state arrives.
              set((state) => {
                if (!state.app) return state;
                const cut = state.app.messages.findIndex(
                  (message) => message.id === event.messageId,
                );
                if (cut < 0) return state;
                return {
                  app: { ...state.app, messages: state.app.messages.slice(0, cut) },
                };
              });
            } else if (event.type === "agent") {
              handleAgentEvent(event.state);
            } else if (event.type === "stream") {
              set({ stream: event.stream });
            } else if (event.type === "update") {
              set({ update: event.update });
            } else if (event.type === "menu") {
              get().handleMenu(event.action);
            } else if (event.type === "error") {
              get().notify("error", event.message);
            }
          });
          const app = await window.jin.getState();
          acceptState(app);
          set({ ready: true, startupError: null });
          if (get().page === "git") void get().loadGit();
          void window.jin
            .getUpdateState()
            .then((update) => set({ update }))
            .catch(() => undefined);
        } catch (error) {
          set({ ready: true, startupError: errorMessage(error) });
        }
      })();
      return started;
    },

    notify,
    dismissToast: (id) => {
      set((state) => ({ toasts: state.toasts.filter((toast) => toast.id !== id) }));
    },

    openProject: async (path) => {
      const switchSeq = ++latestSwitchSeq;
      const app = await execute(t("busy.openingProject"), () => window.jin.openProject(path), {
        allowProjectChange: true,
        switchSeq,
      });
      if (app) set({ reviewOpen: false, demoGraph: false });
    },

    openNewWindow: async () => {
      try {
        await window.jin.openNewWindow();
      } catch (error) {
        get().notify("error", error instanceof Error ? error.message : String(error));
      }
    },

    exportDiagnostics: async () => {
      try {
        const path = await window.jin.exportDiagnostics();
        if (path) get().notify("info", path);
      } catch (error) {
        get().notify("error", error instanceof Error ? error.message : String(error));
      }
    },

    createProject: async () => {
      const switchSeq = ++latestSwitchSeq;
      const app = await execute(t("busy.creatingProject"), () => window.jin.createProject(), {
        allowProjectChange: true,
        switchSeq,
      });
      if (app) set({ reviewOpen: false, demoGraph: false });
    },

    closeProject: async () => {
      const switchSeq = ++latestSwitchSeq;
      const app = await execute(t("busy.closingProject"), () => window.jin.closeProject(), {
        allowProjectChange: true,
        switchSeq,
      });
      if (app) {
        set({
          fileTree: null,
          selectedFile: null,
          selectedLine: null,
          fileContent: null,
          fileError: null,
          selectedNodeId: null,
          reviewOpen: false,
          selectedVersionId: null,
          versionReplay: null,
          versionReplayLoading: false,
          versionReplayError: null,
          expandedL0: {},
          leftTab: "intents",
          gitStatus: null,
          gitBranches: null,
          gitCommits: [],
          gitDetail: null,
          gitDetailHash: null,
          gitBranchesLoading: false,
          gitError: null,
        });
      }
    },

    refresh: async () => {
      await execute(t("busy.refreshing"), () => window.jin.refresh());
    },

    scan: async (options) => {
      const app = get().app;
      // Menu/shortcut entries stay inert where the scan button is
      // hidden: a brand-new empty project and architecture review.
      if (
        app &&
        !showScanEntry({
          hasProject: Boolean(app.project),
          reviewing: isReviewing(app.proposal),
          emptyProject: app.scan.emptyProject,
          nodeCount: app.snapshot ? Object.keys(app.snapshot.nodes).length : 0,
        })
      ) {
        return;
      }
      await execute(t("busy.scanning"), () => window.jin.scan(options));
    },

    retrySemantic: async () => {
      await execute(t("busy.scanning"), () => window.jin.retrySemantic());
    },

    acceptPartialScan: async () => {
      await execute(t("busy.scanning"), () => window.jin.acceptPartialScan());
    },

    amendArchitecture: async (versionId) => {
      const app = await execute(t("busy.amending"), () => window.jin.amendArchitecture(versionId));
      if (app?.proposal) {
        notify("success", t("toast.archAmendmentReady"));
      } else if (app) {
        notify("info", t("toast.noDrift"));
      }
    },

    mergeIntent: async () => {
      const app = await execute(t("busy.merging"), () => window.jin.mergeIntent());
      if (app?.proposal) {
        notify("success", t("toast.mergeIntentReady"));
      }
    },

    sendMessage: async (text, images, mode = "change") => {
      const request = text.trim();
      if (!request && !images?.length) return false;
      // While the agent owns the conversation (or any other operation holds
      // the busy flag) the turn queues instead of colliding; it flushes when
      // the agent settles, unless Stop held the queue. The mode is captured
      // here, at send time — switching the chip afterwards affects only the
      // next message, never a queued or running turn.
      if (isAgentWorking(get().app?.agent?.phase) || get().busy) {
        const { queue, count } = enqueueTurn(get().queue, {
          text: request,
          ...(images?.length ? { images } : {}),
          mode,
        });
        set({ queue });
        notify("info", t("chat.queued", { count }));
        return true;
      }
      const result = await executeDetailed(t("busy.thinking"), () =>
        window.jin.sendMessage(request, images?.length ? images : undefined, mode),
      );
      // Completed in the project it was sent to, even if the user switched
      // away mid-turn and the result was not applied to the UI.
      return result !== undefined;
    },

    setChatMode: (root, mode) => {
      set((state) => ({ chatModes: { ...state.chatModes, [root ?? ""]: mode } }));
    },

    flushQueue: async () => {
      const state = get();
      // Busy means another operation owns the UI; the next opportunity
      // retries. A review gate also holds the turn back. And a queue held
      // after Stop never auto-sends: the user resumes it explicitly.
      if (
        !shouldFlushQueue({
          busy: state.busy,
          phase: state.app?.agent?.phase,
          reviewing: isReviewing(state.app?.proposal ?? null),
          heldAfterStop: state.queueHeldAfterStop,
          queueLength: state.queue.length,
          nextMode: state.queue[0]?.mode,
        })
      ) {
        return;
      }
      const next = state.queue[0];
      if (!next) return;
      const root = state.app?.project?.root ?? null;
      // Take the turn out first so a re-entrant flush cannot send it twice.
      set((current) => ({ queue: current.queue.slice(1) }));
      const sent = await get().sendMessage(next.text, next.images, next.mode);
      if (!sent) {
        // The turn already left the queue; its text goes back to this
        // project's draft instead of vanishing with only an error toast.
        get().setDraft(
          root,
          draftWithRestoredTexts(draftForProject(get().drafts, root), [next.text]),
        );
        notify(
          "error",
          t(next.images?.length ? "chat.queueFlushFailedNoImages" : "chat.queueFlushFailed"),
        );
      }
    },

    clearQueue: () => {
      set({ queue: [], queueHeldAfterStop: false });
    },

    resumeQueue: () => {
      set({ queueHeldAfterStop: false });
      void get().flushQueue();
    },

    setDraft: (root, text) => {
      set((state) => ({ drafts: withProjectDraft(state.drafts, root, text) }));
    },

    setConstraintDraft: (root, field, text) => {
      if (!root) return;
      set((state) => ({
        constraintDrafts: {
          ...state.constraintDrafts,
          [root]: {
            ...state.constraintDrafts[root],
            correction: state.constraintDrafts[root]?.correction ?? "",
            invariant: state.constraintDrafts[root]?.invariant ?? "",
            [field]: text,
          },
        },
      }));
    },

    removeQueued: (index) => {
      set((state) => {
        if (index < 0 || index >= state.queue.length) return state;
        const queue = state.queue.filter((_, i) => i !== index);
        return { queue, queueHeldAfterStop: queue.length > 0 && state.queueHeldAfterStop };
      });
    },

    moveQueued: (from, to) => {
      set((state) => {
        if (
          from === to ||
          from < 0 ||
          to < 0 ||
          from >= state.queue.length ||
          to >= state.queue.length
        ) {
          return state;
        }
        const queue = [...state.queue];
        const [moved] = queue.splice(from, 1);
        if (!moved) return state;
        queue.splice(to, 0, moved);
        return { queue };
      });
    },

    approveProposal: async (note) => {
      const proposal = get().app?.proposal;
      if (!proposal) {
        notify("info", t("toast.noProposalApprove"));
        return false;
      }
      if (proposal.status !== "in_review") {
        notify("error", t("toast.notApprovable"));
        return false;
      }
      const app = await execute(t("busy.approving"), () =>
        window.jin.approveProposal(proposal.id, note),
      );
      if (app) {
        set({ reviewOpen: false });
        const implementationStarted =
          app.agent.phase === "implementing" || app.agent.phase === "verifying";
        notify(
          proposal.architectureOnly || implementationStarted ? "success" : "info",
          proposal.architectureOnly
            ? t("toast.approvedArchitectureOnly")
            : implementationStarted
              ? t("toast.approvedImplementationStarted")
              : t("toast.approvedImplementationPaused"),
        );
      }
      return app !== undefined;
    },

    rejectProposal: async (note) => {
      const proposal = get().app?.proposal;
      if (!proposal) {
        notify("info", t("toast.noProposalReject"));
        return false;
      }
      if (!isReviewing(proposal)) {
        notify("error", t("toast.notRejectable"));
        return false;
      }
      const app = await execute(t("busy.rejecting"), () =>
        window.jin.rejectProposal(proposal.id, note),
      );
      if (app) {
        set({ reviewOpen: false });
        notify("info", t("toast.rejected"));
      }
      return app !== undefined;
    },

    replanStaleProposal: async (note) => {
      const proposal = get().app?.proposal;
      if (!proposal || proposal.status !== "stale") {
        notify("info", t("toast.noStaleProposal"));
        return false;
      }
      const app = await execute(t("busy.replanning"), () =>
        window.jin.replanStaleProposal(proposal.id, note),
      );
      if (app?.proposal && app.proposal.id !== proposal.id) {
        set({ reviewOpen: false });
      }
      return app !== undefined;
    },

    requestProposalChanges: async (feedback) => {
      const proposal = get().app?.proposal;
      const requested = feedback.trim();
      if (!proposal || !isReviewing(proposal) || !requested) {
        notify("info", t("toast.noProposalRevise"));
        return false;
      }
      const result = await executeDetailed(t("busy.revising"), () =>
        window.jin.requestProposalChanges(proposal.id, requested),
      );
      if (!result) return false;
      const revised = Boolean(result.app.proposal && result.app.proposal.id !== proposal.id);
      if (result.applied) {
        notify(revised ? "success" : "info", t(revised ? "toast.revised" : "toast.revisionKept"));
      }
      return revised;
    },

    proposeConstraint: async (correctionText) => {
      const text = correctionText.trim();
      if (!text) return false;
      const result = await executeDetailed(t("busy.proposingConstraint"), () =>
        window.jin.proposeConstraint(text, "manual"),
      );
      if (!result) return false;
      // The proposal landed in the project it was drafted for, even if the
      // user switched away while the model worked.
      if (result.applied) notify("success", t("toast.constraintProposed"));
      return true;
    },

    proposeInvariantTest: async (invariantText, target) => {
      const text = invariantText.trim();
      if (!text) return false;
      const result = await executeDetailed(t("busy.proposingConstraint"), () =>
        window.jin.proposeInvariantTest(text, target),
      );
      if (!result) return false;
      // The proposal landed in the project it was drafted for, even if the
      // user switched away while the model worked.
      if (result.applied) notify("success", t("toast.constraintProposed"));
      return true;
    },

    approveConstraintProposal: async (id) => {
      const app = await execute(t("busy.updatingConstraint"), () =>
        window.jin.approveConstraintProposal(id),
      );
      if (app) notify("success", t("toast.constraintApproved"));
    },

    rejectConstraintProposal: async (id) => {
      const app = await execute(t("busy.updatingConstraint"), () =>
        window.jin.rejectConstraintProposal(id),
      );
      if (app) notify("info", t("toast.constraintRejected"));
    },

    toggleConstraint: async (id, enabled) => {
      const app = await execute(t("busy.updatingConstraint"), () =>
        window.jin.toggleConstraint(id, enabled),
      );
      if (app) notify("success", t("toast.constraintToggled"));
    },

    deleteConstraint: async (id) => {
      const app = await execute(t("busy.updatingConstraint"), () =>
        window.jin.deleteConstraint(id),
      );
      if (app) notify("info", t("toast.constraintDeleted"));
    },

    cancelVersion: async (versionId) => {
      await execute(t("busy.restoring"), () => window.jin.cancelVersion(versionId));
    },

    retryImplementation: async (versionId) => {
      await execute(t("busy.startingImplementation"), () =>
        window.jin.retryImplementation(versionId),
      );
    },

    reacceptImplementation: async (versionId) => {
      await execute(t("busy.reaccepting"), () => window.jin.reacceptImplementation(versionId));
    },

    undoImplementation: async (versionId) => {
      const before = get().app?.messages.length ?? 0;
      const app = await execute(t("busy.restoring"), () =>
        window.jin.undoImplementation(versionId),
      );
      if (!app) return;
      // The backend appends a row only when it acted: either the restored
      // checkpoint (success) or "nothing to restore" (checkpoint already gone).
      const added = app.messages.slice(before);
      if (added.length === 0) return;
      // Success only when the backend actually restored: the missing /
      // nothing-to-restore rows (and a skipped-rescan note) must not
      // read as a successful rollback in the toast.
      const restoredPrefix = t("session.checkpointRestored").split("{")[0] ?? "";
      const restored =
        restoredPrefix.length > 0 &&
        added.some(
          (message) => message.role === "system" && message.content.startsWith(restoredPrefix),
        );
      if (!restored) return;
      notify("success", t("toast.checkpointRestored"));
      // Undo rewrote the working tree; an open Git page must not go stale.
      if (get().page === "git") await get().loadGit();
    },

    deleteMessage: async (id, versionId) => {
      // A user turn has no proposalId of its own: its assistant answer carries
      // the version. Resolve it within the same turn (up to the next user
      // message) before the history is cut, so recalling a user message can
      // still restore that turn's checkpoint.
      const messages = get().app?.messages ?? [];
      const index = messages.findIndex((message) => message.id === id);
      let turnVersion: string | undefined;
      if (index >= 0 && messages[index]?.role === "user") {
        for (let next = index + 1; next < messages.length; next += 1) {
          const message = messages[next];
          if (!message || message.role === "user") break;
          if (message.proposalId) {
            turnVersion = message.proposalId;
            break;
          }
        }
      }
      const target = versionId ?? turnVersion;
      const deleted = await execute(t("chat.messageRecalled"), () =>
        window.jin.deleteChatMessage(id),
      );
      if (!deleted) return;
      notify("info", t("chat.messageRecalled"));
      // If the recalled turn owned an implementation checkpoint, restore the
      // working tree to it. When no checkpoint exists the backend no-ops
      // silently, so recalling a planning-only message never errors.
      if (target) await get().undoImplementation(target);
    },

    cancelAgent: async () => {
      // Repeat Stop presses while cancelling are no-ops: the UI already
      // shows the cancelling state, no toast stacking.
      if (get().cancelling) return;
      const queued = get().queue.length;
      set({
        cancelling: true,
        // Stop means stop: queued turns are held, not auto-sent when the
        // cancelled operation settles. The user resumes them explicitly.
        ...(queued > 0 ? { queueHeldAfterStop: true } : {}),
      });
      try {
        await window.jin.cancelAgent();
        if (queued > 0) {
          notify("info", t("toast.queueHeldAfterStop", { count: queued }));
        } else {
          notify("info", t("toast.cancellationRequested"));
        }
      } catch (error) {
        set({ cancelling: false });
        notify("error", errorMessage(error));
      }
    },

    saveSettings: async (patch) => {
      try {
        const settings = await window.jin.saveSettings(patch);
        setLanguage(settings.language);
        set((state) => (state.app ? { app: { ...state.app, settings } } : { app: state.app }));
        notify("success", t("toast.settingsSaved"));
        return true;
      } catch (error) {
        notify("error", errorMessage(error));
        return false;
      }
    },

    refreshTools: async () => {
      try {
        const tools = await window.jin.refreshTools();
        set((state) => (state.app ? { app: { ...state.app, tools } } : { app: state.app }));
        return tools;
      } catch (error) {
        notify("error", errorMessage(error));
        return null;
      }
    },

    mcpImportSources: async () => {
      try {
        return await window.jin.mcpImportSources();
      } catch (error) {
        notify("error", errorMessage(error));
        return [];
      }
    },

    mcpReadImport: async (source) => {
      try {
        return await window.jin.mcpReadImport(source);
      } catch (error) {
        notify("error", errorMessage(error));
        return [];
      }
    },

    mcpImport: async (source, scope, names) => {
      try {
        const result = await window.jin.mcpImport(source, scope, names);
        if (result.ok) await get().refreshTools();
        notify(result.ok ? "success" : "error", result.message);
        return result;
      } catch (error) {
        notify("error", errorMessage(error));
        return null;
      }
    },

    mcpUpsert: async (scope, name, config) => {
      try {
        const result = await window.jin.mcpUpsert(scope, name, config);
        if (result.ok) await get().refreshTools();
        notify(result.ok ? "success" : "error", result.message);
        return result;
      } catch (error) {
        notify("error", errorMessage(error));
        return null;
      }
    },

    mcpRemove: async (scope, name) => {
      try {
        const result = await window.jin.mcpRemove(scope, name);
        if (result.ok) await get().refreshTools();
        notify(result.ok ? "success" : "error", result.message);
        return result;
      } catch (error) {
        notify("error", errorMessage(error));
        return null;
      }
    },

    mcpToggle: async (scope, name, disabled) => {
      try {
        const result = await window.jin.mcpToggle(scope, name, disabled);
        if (result.ok) await get().refreshTools();
        notify(result.ok ? "success" : "error", result.message);
        return result;
      } catch (error) {
        notify("error", errorMessage(error));
        return null;
      }
    },

    mcpReadLayer: async (scope) => {
      try {
        return await window.jin.mcpReadLayer(scope);
      } catch (error) {
        notify("error", errorMessage(error));
        return null;
      }
    },

    rtkStatus: async () => window.jin.rtkStatus(),

    installRtk: async () => {
      try {
        const status = await window.jin.installRtk();
        notify("info", t("settings.rtkInstalled", { version: status.version ?? "" }));
        return status;
      } catch (error) {
        notify("error", errorMessage(error));
        return null;
      }
    },

    searchExtensions: async (query, limit) => {
      try {
        return await window.jin.searchExtensions(query, limit);
      } catch (error) {
        notify("error", errorMessage(error));
        return null;
      }
    },

    installLspExtension: async (id) => {
      try {
        const result = await window.jin.installLspExtension(id);
        set((state) =>
          state.app && result.lsp.length > 0
            ? { app: { ...state.app, lsp: result.lsp } }
            : { app: state.app },
        );
        notify(result.ok ? "success" : "error", result.message);
        return result;
      } catch (error) {
        notify("error", errorMessage(error));
        return null;
      }
    },

    uninstallLspExtension: async (id) => {
      try {
        const result = await window.jin.uninstallLspExtension(id);
        set((state) =>
          state.app && result.lsp.length > 0
            ? { app: { ...state.app, lsp: result.lsp } }
            : { app: state.app },
        );
        notify(result.ok ? "success" : "error", result.message);
        return result;
      } catch (error) {
        notify("error", errorMessage(error));
        return null;
      }
    },

    installMergeDriver: async () => {
      try {
        const result = await window.jin.installMergeDriver();
        notify(result.ok ? "success" : "error", result.message);
        return result;
      } catch (error) {
        notify("error", errorMessage(error));
        return null;
      }
    },

    getMergeInstructions: async () => {
      try {
        return await window.jin.mergeInstructions();
      } catch (error) {
        notify("error", errorMessage(error));
        return null;
      }
    },

    checkForUpdates: async () => {
      try {
        set({ update: await window.jin.checkForUpdates() });
      } catch (error) {
        notify("error", errorMessage(error));
      }
    },

    downloadUpdate: async () => {
      try {
        set({ update: await window.jin.downloadUpdate() });
      } catch (error) {
        notify("error", errorMessage(error));
      }
    },

    installUpdate: async () => {
      try {
        await window.jin.installUpdate();
      } catch (error) {
        notify("error", errorMessage(error));
      }
    },

    loadFileTree: async () => {
      if (!get().app?.project) {
        set({ fileTree: null, fileTreeLoading: false });
        return;
      }
      set({ fileTreeLoading: true });
      try {
        const fileTree = await window.jin.getFileTree();
        if (get().app?.project) set({ fileTree, fileTreeLoading: false });
      } catch (error) {
        set({ fileTreeLoading: false });
        notify("error", errorMessage(error));
      }
    },

    openFile: async (path, line) => {
      set({
        selectedFile: path,
        selectedLine: Number.isInteger(line) && line && line > 0 ? line : null,
        fileLoading: true,
        fileError: null,
        fileContent: null,
      });
      try {
        const fileContent = await window.jin.readFile(path);
        if (get().selectedFile === path) {
          set({ fileContent, fileLoading: false });
        }
      } catch (error) {
        if (get().selectedFile === path) {
          set({ fileLoading: false, fileError: errorMessage(error) });
        }
      }
    },

    loadGit: async () => {
      const root = get().app?.project?.root ?? null;
      if (!root) {
        set({
          gitStatus: null,
          gitBranches: null,
          gitCommits: [],
          gitDetail: null,
          gitDetailHash: null,
          gitLoading: false,
          gitBranchesLoading: false,
        });
        return;
      }
      set({ gitLoading: true, gitError: null });
      try {
        const [gitStatus, gitCommits] = await Promise.all([
          window.jin.gitStatus(),
          window.jin.gitLog(get().gitHistoryLimit),
        ]);
        // Drop results that land after a project switch.
        if (get().app?.project?.root === root) {
          set({ gitStatus, gitCommits, gitLoading: false });
        }
      } catch (error) {
        if (get().app?.project?.root === root) {
          set({ gitLoading: false, gitError: errorMessage(error) });
        }
      }
    },

    loadGitBranches: async () => {
      const root = get().app?.project?.root ?? null;
      if (!root) {
        set({ gitBranches: null, gitBranchesLoading: false });
        return;
      }
      set({ gitBranchesLoading: true });
      try {
        const gitBranches = await window.jin.gitBranches();
        if (get().app?.project?.root === root) {
          set({ gitBranches, gitBranchesLoading: false });
        }
      } catch (error) {
        if (get().app?.project?.root === root) {
          set({
            gitBranchesLoading: false,
            gitError: errorMessage(error),
          });
        }
      }
    },

    loadGitHistory: async (limit) => {
      const root = get().app?.project?.root ?? null;
      if (!root) return;
      // An explicit limit is remembered; reloads after git actions keep it
      // instead of snapping back to 30.
      const effective = limit ?? get().gitHistoryLimit;
      if (limit !== undefined) set({ gitHistoryLimit: limit });
      try {
        const gitCommits = await window.jin.gitLog(effective);
        if (get().app?.project?.root === root) set({ gitCommits });
      } catch (error) {
        if (get().app?.project?.root === root) set({ gitError: errorMessage(error) });
      }
    },

    selectGitCommit: async (hash) => {
      if (!hash) {
        set({ gitDetail: null, gitDetailHash: null, gitDetailLoading: false });
        return;
      }
      set({ gitDetailHash: hash, gitDetailLoading: true, gitError: null });
      try {
        const detail = await window.jin.gitShow(hash);
        if (get().gitDetailHash === hash) {
          set({ gitDetail: detail, gitDetailLoading: false });
        }
      } catch (error) {
        if (get().gitDetailHash === hash) {
          set({ gitDetailLoading: false, gitError: errorMessage(error) });
        }
      }
    },

    checkoutGit: async (name, create = false, dirtyAction) => {
      const ok = await runGit(t("git.switchBranch"), () =>
        window.jin.gitCheckout(name, create, dirtyAction),
      );
      if (ok) await get().loadGitBranches();
      return ok;
    },

    stageGit: (paths) => runGit(t("git.stage"), () => window.jin.gitStage(paths)),

    unstageGit: (paths) => runGit(t("git.unstage"), () => window.jin.gitUnstage(paths)),

    commitGit: (message) => runGit(t("git.commit"), () => window.jin.gitCommit(message)),

    pushGit: () => runGit(t("git.push"), () => window.jin.gitPush()),

    pullGit: () => runGit(t("git.pull"), () => window.jin.gitPull()),

    fetchGit: async () => {
      const ok = await runGit(t("git.fetch"), () => window.jin.gitFetch());
      // Fetch can create/update remote branches; refresh the branch list.
      if (ok) await get().loadGitBranches();
      return ok;
    },

    initGit: async () => {
      const ok = await runGit(t("git.init"), () => window.jin.gitInit());
      if (ok) await get().loadGitBranches();
      return ok;
    },

    removeRecentProject: async (path) => {
      try {
        const app = await window.jin.removeRecentProject(path);
        set({ app });
      } catch (error) {
        notify("error", errorMessage(error));
      }
    },

    setIntentsCollapsed: (collapsed) => set({ intentsCollapsed: collapsed }),

    toggleIntents: () => set((state) => ({ intentsCollapsed: !state.intentsCollapsed })),

    setExpandedL0: (id, expanded) =>
      set((state) => {
        if (Boolean(state.expandedL0[id]) === expanded) return state;
        const next = { ...state.expandedL0 };
        if (expanded) next[id] = true;
        else delete next[id];
        return { expandedL0: next };
      }),

    toggleExpandedL0: (id) =>
      set((state) => {
        const next = { ...state.expandedL0 };
        if (next[id]) delete next[id];
        else next[id] = true;
        return { expandedL0: next };
      }),

    expandAllL0: (ids) =>
      set({
        expandedL0: Object.fromEntries(ids.map((id) => [id, true as const])),
      }),

    collapseAllL0: () => set({ expandedL0: {} }),

    setLeftTab: (tab) => {
      if (tab === "git") {
        set({ leftTab: tab, page: "git", settingsOpen: false });
        void get().loadGit();
        return;
      }
      if (tab === "constraints") {
        set({
          leftTab: tab,
          page: "settings",
          settingsOpen: true,
          settingsCategory: "constraints",
        });
        return;
      }
      set({ leftTab: tab, page: "workspace", settingsOpen: false });
      if (tab === "files" && !get().fileTree && !get().fileTreeLoading) {
        void get().loadFileTree();
      }
    },

    setSelectedNode: (id) => {
      set({ selectedNodeId: id });
      void get().loadNodeDetail(id);
    },

    loadNodeDetail: async (nodeId) => {
      if (!nodeId || !window.jin?.getArchitectureNode) {
        set({ nodeDetail: null });
        return;
      }
      const root = get().app?.project?.root ?? null;
      const recordId = get().app?.snapshot?.lastRecordId ?? null;
      const cached = get().nodeDetail;
      if (cached?.node.id === nodeId && cached.snapshotRecordId === recordId) return;
      try {
        const detail = await window.jin.getArchitectureNode(nodeId);
        // Drop stale answers: selection or project moved while fetching.
        if (get().selectedNodeId !== nodeId) return;
        if ((get().app?.project?.root ?? null) !== root) return;
        set({ nodeDetail: detail });
      } catch {
        // Detail is an enrichment; the canvas already has the snapshot node.
        if (get().selectedNodeId === nodeId) set({ nodeDetail: null });
      }
    },

    setFocusNode: (id) => set({ focusNodeId: id }),

    setDemoGraph: (enabled) =>
      set({
        demoGraph: enabled,
        selectedNodeId: null,
        focusNodeId: null,
        expandedL0: enabled
          ? {
              "demo:module:catalog": true,
              "demo:module:checkout": true,
              "demo:module:reviews": true,
            }
          : {},
        selectedVersionId: enabled ? null : get().selectedVersionId,
        versionReplay: enabled ? null : get().versionReplay,
      }),

    openSettings: (tab = "general") => {
      const category: SettingsCategory =
        tab === "provider"
          ? "model"
          : tab === "team"
            ? "git"
            : tab === "tools"
              ? "tools"
              : tab === "general"
                ? "model"
                : tab;
      set({
        settingsOpen: true,
        settingsCategory: category,
        page: "settings",
        // Keep leftTab truthful so closing Settings never resurrects a
        // drawer tab for a page that no longer exists.
        leftTab:
          category === "constraints"
            ? "constraints"
            : get().leftTab === "git" || get().leftTab === "constraints"
              ? "intents"
              : get().leftTab,
      });
    },

    setPage: (page) =>
      set((state) => ({
        page,
        settingsOpen: page === "settings",
        ...(page === "git"
          ? { leftTab: "git" as LeftTab }
          : page === "workspace" && (state.leftTab === "git" || state.leftTab === "constraints")
            ? { leftTab: "intents" as LeftTab }
            : {}),
      })),

    setSettingsOpen: (open) =>
      set((state) =>
        open
          ? { settingsOpen: true, page: "settings" as AppPage }
          : {
              settingsOpen: false,
              page: "workspace" as AppPage,
              ...(state.leftTab === "git" || state.leftTab === "constraints"
                ? { leftTab: "intents" as LeftTab }
                : {}),
            },
      ),
    setComposerSeed: (text) => set({ composerSeed: text }),

    setSettingsTab: (tab) => set({ settingsTab: tab }),

    setSettingsCategory: (category) => set({ settingsCategory: category }),

    setCommandOpen: (open) => set({ commandOpen: open }),

    setReviewOpen: (open) => set({ reviewOpen: open }),

    focusReviewNode: (nodeId) =>
      set((state) => ({
        reviewSelectedNodeId: nodeId,
        reviewFocusRequest: { nodeId, nonce: (state.reviewFocusRequest?.nonce ?? 0) + 1 },
      })),

    setReviewSelectedNode: (nodeId) => set({ reviewSelectedNodeId: nodeId }),

    selectVersion: async (versionId) => {
      if (!versionId) {
        set({
          selectedVersionId: null,
          versionReplay: null,
          versionReplayLoading: false,
          versionReplayError: null,
          selectedNodeId: null,
          focusNodeId: null,
          expandedL0: {},
        });
        return;
      }
      if (get().selectedVersionId === versionId && get().versionReplay?.versionId === versionId) {
        // Re-clicking the open version closes it (toggle off). Without this the
        // diff has no way to be dismissed.
        set({
          selectedVersionId: null,
          versionReplay: null,
          versionReplayLoading: false,
          versionReplayError: null,
          selectedNodeId: null,
          focusNodeId: null,
          expandedL0: {},
        });
        return;
      }
      set({
        selectedVersionId: versionId,
        versionReplay: null,
        versionReplayLoading: true,
        versionReplayError: null,
        selectedNodeId: null,
        focusNodeId: null,
        expandedL0: {},
      });
      try {
        const replay = await window.jin.replayVersion(versionId);
        if (get().selectedVersionId === versionId) {
          set({ versionReplay: replay, versionReplayLoading: false });
        }
      } catch (error) {
        if (get().selectedVersionId === versionId) {
          set({
            versionReplayLoading: false,
            versionReplayError: errorMessage(error),
          });
          notify("error", errorMessage(error));
        }
      }
    },

    handleMenu: (action) => {
      switch (action) {
        case "settings":
          get().openSettings("general");
          break;
        case "scan":
          void get().scan();
          break;
        case "toggle-intents":
          get().toggleIntents();
          break;
        case "toggle-chat":
          notify("info", t("toast.chatStaysVisible"));
          break;
        case "command-palette":
          set({ commandOpen: true });
          break;
        case "approve": {
          const proposal = get().app?.proposal;
          if (proposal && proposal.status === "in_review") {
            void get().approveProposal();
          } else {
            notify("info", t("toast.noProposalToApprove"));
          }
          break;
        }
        case "reject": {
          const proposal = get().app?.proposal;
          if (proposal && isReviewing(proposal)) {
            void get().rejectProposal();
          } else {
            notify("info", t("toast.noProposalToReject"));
          }
          break;
        }
        case "open-project":
          void get().openProject();
          break;
        case "new-project":
          void get().createProject();
          break;
        case "about":
          notify("info", t("toast.about"));
          break;
        default:
          break;
      }
    },
  };
});

export function selectProposal(state: JinStore): ProposalView | null {
  return state.app?.proposal ?? null;
}

export function selectSettings(state: JinStore): AppSettings | null {
  return state.app?.settings ?? null;
}
