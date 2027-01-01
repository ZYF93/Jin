import {
  app,
  BrowserWindow,
  crashReporter,
  dialog,
  ipcMain,
  Menu,
  nativeTheme,
  Notification,
  net,
  protocol,
  screen,
  session as electronSession,
  shell,
  type MessageBoxOptions,
  type MenuItemConstructorOptions,
  type OpenDialogOptions,
} from "electron";
import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { MenuAction } from "../shared/ipc";
import { translate, type MessageKey, type TranslationParams } from "../shared/i18n";
import { RELEASES_FEED_URL, RELEASES_URL } from "../shared/links";
import {
  EMPTY_DELIVERY_METRICS,
  IPC_CHANNELS,
  type AppSettings,
  type AppState,
  type FileContent,
  type FileNode,
  type GitActionResult,
  type GitBranchList,
  type GitCommit,
  type GitCommitDetail,
  type GitStatus,
  type JinEvent,
  type LspInstallResult,
  type MarketplaceSearchResult,
  type McpCallResult,
  type McpConfigScope,
  type McpEditResult,
  type McpImportSourceInfo,
  type McpServerConfig,
  type ProviderModelCatalog,
  type ProviderModelRequest,
  type RecentProject,
  type ReuseCandidate,
  type RtkStatus,
  type DiagnosticsPreview,
  type SandboxStatusInfo,
  type SettingsPatch,
  type ToolsInfo,
  type UpdateState,
  type VersionReplay,
  type ConstraintRule,
  type ConstraintRuleDraft,
  type ImportPreviewInfo,
  type UserProfileInfo,
  type WorktreeInfo,
} from "../shared/ipc";
import {
  importDraftHash,
  importWorkItem,
  intentDraftFromImport,
  safeRepoPath,
  type IntentDraft,
} from "./core/git/import";
import { redactMcpConfig } from "./core/mcp/manager";
import { canonicalExistingPath, sameCanonicalPath } from "./core/canonical-path";
import { uniqueWorktreeSlug, WorktreeService, worktreeSlug } from "./core/git/worktree";
import { UserProfileStore } from "./core/user-profile/profile";
import {
  buildAuthorizationUrl,
  createOAuthState,
  createPkce,
  DEFAULT_REDIRECT_URI,
  discoverOAuthConfig,
  exchangeAuthorizationCode,
  mcpOAuthSecretName,
  oauthOrigin,
  oauthTokenProvider,
  parseOAuthCallback,
  type McpOAuthConfig,
  type OAuthTokenStore,
  type OAuthTokens,
} from "./core/mcp/oauth";
import {
  closeAppDatabase,
  listRecentProjects,
  openAppDatabase,
  recordRecentProject,
  removeRecentProject,
  type AppDatabase,
} from "./core/db/app-db";
import { initProject } from "./core/project/init";
import {
  cachePath,
  configPath,
  ConfigCorruptError,
  jinDir,
  locateProject,
  resetCorruptConfig,
} from "./core/project/config";
import { preflightProjectPaths } from "./core/project/preflight";
import { resolveChatImagePath } from "./core/session/chat-input";
import { ProjectSession } from "./core/session";
import { bgeModelStatus } from "./core/rag/bge";
import {
  LicenseGatedServerError,
  LspMarketplace,
  NoStandaloneServerError,
} from "./core/lsp/marketplace";
import { SettingsStore } from "./core/settings/app-settings";
import { linuxPasswordStoreFlag } from "./core/settings/password-store";
import { WindowSessionRegistry } from "./core/window-registry";
import { isAppNavigation, rendererCsp, rendererWebPreferences } from "./core/window/security";
import { WindowBoundsStore, projectPathFromArgv } from "./core/window/bounds";
import { buildDiagnosticsBundle, diagnosticsFileName } from "./core/diagnostics/diagnostics";
import { nextBadgeCount, TaskNotifyTracker } from "./core/notify/task-notify";
import { resolveKeybindings } from "../shared/keybindings";
import { resolveFeedDownloadUrl, UpdateService } from "./core/update/update-service";
import { currentLlmLogPath, initLlmLog, llmLogDir } from "./core/log/llm-log";
import {
  globalAgentsMdPath,
  readGlobalAgentsMd,
  readGlobalAgentsMdRaw,
  writeGlobalAgentsMd,
} from "./core/rules/agents-md";
import { fetchModelCatalog, ModelCatalogError } from "./core/agent/model-catalog";
import { installRtk } from "./core/agent/rtk-install";
import { configureRtkRuntime, rtkStatus } from "./core/agent/rtk";
import { McpManager } from "./core/mcp/manager";
import { SkillManager, defaultUserSkillRoots } from "./core/skills/manager";
import { installSkill } from "./core/skills/install";
import { DevServerManager } from "./core/runpanel/dev-server";
import {
  gitBranches,
  gitCheckout,
  gitCommit,
  gitFetch,
  gitInit,
  gitLog,
  gitPull,
  gitPush,
  gitShow,
  gitStage,
  gitStatus,
  gitUnstage,
} from "./core/git/service";

const __dirname = fileURLToPath(new URL(".", import.meta.url));

// Local crash dumps only (batch 17): never uploaded; the diagnostics
// bundle inventories them so a user can attach them to a bug report.
try {
  crashReporter.start({ uploadToServer: false, compress: true });
} catch {
  // Crash reporting must never block startup.
}

// Linux secret store: Chromium maps safeStorage's backend from the desktop
// it recognises; Cutefish/Hyprland/sway etc. fall back to basic_text even
// with gnome-keyring running, so secrets degraded to base64. Append
// --password-store before app ready for unrecognised desktops (explicit
// argv flag / JIN_PASSWORD_STORE wins). See core/settings/password-store.ts.
const passwordStoreFlag = linuxPasswordStoreFlag(process.platform, process.env, process.argv);
if (passwordStoreFlag) {
  app.commandLine.appendSwitch("password-store", passwordStoreFlag);
}

// Opt-in CDP access for development and UI smoke tests. Never enabled by default.
const debugPort = process.env.JIN_DEBUG_PORT;
if (debugPort) {
  app.commandLine.appendSwitch("remote-debugging-port", debugPort);
  app.commandLine.appendSwitch("remote-allow-origins", "*");
}

process.env.APP_ROOT = join(__dirname, "..");

// 🚧 Use ['ENV_NAME'] avoid vite:define plugin
export const VITE_DEV_SERVER_URL = process.env["VITE_DEV_SERVER_URL"];
export const MAIN_DIST = join(process.env.APP_ROOT, "dist-electron");
export const RENDERER_DIST = join(process.env.APP_ROOT, "dist");

process.env.VITE_PUBLIC = VITE_DEV_SERVER_URL
  ? join(process.env.APP_ROOT, "public")
  : RENDERER_DIST;

const BUILTIN_TOOLS = [
  "arch.propose",
  "arch.scan",
  "code.read",
  "code.write",
  "code.search",
  "shell.run",
  "test.run",
  "lsp.symbols",
  "git.status",
  "mcp.call",
  "skill.read",
];

/** All live windows by BrowserWindow id (batch 18 multi-window). */
const windows = new Map<number, BrowserWindow>();
/** Long-task completion notifications: one tracker per window + badge. */
const taskTrackers = new Map<number, TaskNotifyTracker>();
/** Unseen completions per window (L11): focus clears only its own. */
const badgeByWindow = new Map<number, number>();

function refreshBadge(): void {
  setBadge([...badgeByWindow.values()].reduce((sum, count) => sum + count, 0));
}

function setBadge(count: number): void {
  try {
    app.setBadgeCount(count);
  } catch {
    // Badge unsupported on this platform; notification still fired.
  }
  try {
    if (process.platform === "darwin") app.dock?.setBadge(count > 0 ? String(count) : "");
  } catch {
    // Dock badge is best-effort.
  }
}

/**
 * Observe agent phases flowing to a window; a long task ending while
 * the window is unfocused raises a system notification + badge.
 */
function observeTaskPhase(windowId: number, event: JinEvent): void {
  const agent =
    event.type === "agent" ? event.status : event.type === "state" ? event.state.agent : null;
  if (!agent) return;
  let tracker = taskTrackers.get(windowId);
  if (!tracker) {
    tracker = new TaskNotifyTracker();
    taskTrackers.set(windowId, tracker);
  }
  const win = windows.get(windowId);
  const focused = Boolean(win && !win.isDestroyed() && win.isFocused() && !win.isMinimized());
  const completion = tracker.observe(agent.phase, agent.message, focused);
  if (!completion) return;
  if (settingsStore?.get().ui.taskNotifications === false) return;
  badgeByWindow.set(windowId, nextBadgeCount(badgeByWindow.get(windowId) ?? 0, "completed"));
  refreshBadge();
  try {
    if (Notification.isSupported()) {
      const notification = new Notification({
        title: completion.phase === "error" ? "Jin — task failed" : "Jin — task complete",
        body: completion.message.slice(0, 200),
      });
      notification.on("click", () => {
        const target = windows.get(windowId);
        if (target && !target.isDestroyed()) {
          if (target.isMinimized()) target.restore();
          target.show();
          target.focus();
        }
      });
      notification.show();
    }
  } catch {
    // Notifications are best-effort; the badge already recorded it.
  }
}
/** D15: per-slot persisted window bounds (userData/window-bounds.json). */
let boundsStore: WindowBoundsStore | null = null;
let nextWindowSlot = 0;
const windowSlots = new Map<number, number>();
function isDirectoryPath(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}
/**
 * True when an argv entry names Jin itself rather than a project: dev
 * launches run `electron . --no-sandbox`, so argv[1] is "." (the repo
 * root, which is also app.getAppPath() unpackaged). Packaged, the app
 * path is the asar and a source-repo directory stays openable.
 */
function isAppOwnPath(path: string): boolean {
  const resolved = resolve(path);
  return (
    sameCanonicalPath(resolved, app.getAppPath()) ||
    sameCanonicalPath(resolved, process.env.APP_ROOT as string)
  );
}
/** One project session per window; one window per project root. */
const sessionRegistry = new WindowSessionRegistry<ProjectSession>();
/**
 * Window context for the current IPC/menu call. IPC handlers are wrapped
 * so every handler (including after awaits) resolves its own window's
 * session; menu/dialog code falls back to the focused window.
 */
const windowContext = new AsyncLocalStorage<{ windowId: number }>();

function currentWindowId(): number | null {
  const fromContext = windowContext.getStore()?.windowId;
  if (fromContext !== undefined && windows.has(fromContext)) return fromContext;
  const focused = BrowserWindow.getFocusedWindow();
  if (focused && windows.has(focused.id)) return focused.id;
  const first = windows.keys().next();
  return first.done ? null : first.value;
}

function currentWindow(): BrowserWindow | null {
  const id = currentWindowId();
  return id === null ? null : (windows.get(id) ?? null);
}

/** Session of the current window (parallel sessions live in other windows). */
function activeSession(): ProjectSession | null {
  const id = currentWindowId();
  return id === null ? null : sessionRegistry.sessionForWindow(id);
}

function runInWindow<T>(windowId: number, fn: () => T): T {
  return windowContext.run({ windowId }, fn);
}
let appDatabase: AppDatabase | null = null;
let settingsStore: SettingsStore | null = null;
let lspMarketplace: LspMarketplace | null = null;
let userProfileStore: UserProfileStore | null = null;
/** One-shot import previews (item 7): confirm consumes, never refetches. */
const importPreviews = new Map<
  string,
  { root: string; draft: IntentDraft; hash: string; createdAt: number }
>();
/** In-flight MCP OAuth flows (item 34), keyed by root + server. */
const oauthPending = new Map<
  string,
  {
    config: McpOAuthConfig;
    resourceUrl: string;
    verifier: string;
    state: string;
    createdAt: number;
  }
>();

function requireUserProfile(): UserProfileStore {
  userProfileStore ??= new UserProfileStore(app.getPath("userData"));
  return userProfileStore;
}

/**
 * MCP OAuth tokens in safeStorage-backed named secrets, never mcp.json.
 * Keyed by server name AND resource origin (audit H1): reusing a name at a
 * different origin can never retrieve the token. Legacy name-only tokens
 * are not read back; the user re-authorizes once.
 */
function mcpTokenStore(): OAuthTokenStore {
  return {
    load: (serverName, origin) => {
      const raw = requireSettings().getSecret(mcpOAuthSecretName(serverName, origin));
      if (!raw) return null;
      try {
        const parsed = JSON.parse(raw) as OAuthTokens;
        return typeof parsed.accessToken === "string" ? parsed : null;
      } catch {
        return null;
      }
    },
    save: (serverName, tokens, origin) =>
      requireSettings().setSecret(mcpOAuthSecretName(serverName, origin), JSON.stringify(tokens)),
    clear: (serverName, origin) =>
      requireSettings().setSecret(mcpOAuthSecretName(serverName, origin), null),
  };
}
let updateService: UpdateService | null = null;
let applicationInitialized = false;
/** Monotonic sequence stamped on every project event sent to the renderer. */
let eventSeq = 0;
/**
 * Global skills/MCP managers used when no project session is open.
 * Skills are always visible from the user-level roots
 * (~/.config/jin/skills, ~/.agents/skills, ~/.cc-switch/skills).
 * MCP servers come from ~/.config/jin/mcp.json (user scope).
 */
let globalSkills: SkillManager | null = null;
/** D39: one managed dev server per project root. */
const devServers = new Map<string, DevServerManager>();
function devServerFor(root: string): DevServerManager {
  let manager = devServers.get(root);
  if (!manager) {
    manager = new DevServerManager(root);
    devServers.set(root, manager);
  }
  return manager;
}
let globalMcp: McpManager | null = null;

function globalToolsInfo(): ToolsInfo {
  const skills = globalSkills?.list() ?? [];
  const mcpServers = globalMcp?.list() ?? [];
  return {
    builtin: BUILTIN_TOOLS,
    skills,
    mcpServers,
    mcpWarnings: globalMcp?.warnings() ?? [],
    lspWarnings: lspMarketplace?.warning() ? [lspMarketplace.warning() as string] : [],
    updatedAt: nowIso(),
  };
}

function t(key: MessageKey, params?: TranslationParams): string {
  const language = settingsStore?.get().language ?? "en";
  return translate(language, key, params);
}

function nowIso(): string {
  return new Date().toISOString();
}

function emptyTools(): ToolsInfo {
  return globalToolsInfo();
}

function recentProjects(): RecentProject[] {
  return appDatabase ? listRecentProjects(appDatabase, 10) : [];
}

function emptySettings(): AppSettings {
  if (settingsStore) return settingsStore.get();
  return {
    language: "en",
    theme: "dark",
    glass: "subtle",
    provider: {
      kind: "none",
      baseUrl: "",
      model: "",
      hasApiKey: false,
      reasoningEffort: "auto",
      contextWindow: 128_000,
      compactionRatio: 0.8,
    },
    providerProfiles: [],
    agent: {
      semanticScan: true,
      temperature: 0.2,
      maxTokens: 8000,
      maxWorkers: 0,
      rtkCompression: false,
      smokeTest: "off",
      pixelDiffMode: "warn",
      pixelUpdateBaselines: false,
      visionVerify: "auto",
      sandbox: false,
      maxSteps: 32,
      repairRounds: 2,
      commandTimeoutSeconds: 120,
      scanTokenBudget: 200_000,
      l0InputStrategy: "full",
      l0MaxAttempts: 3,
      scanEstimateNotice: true,
      scanProgressTokens: true,
      modelTiers: { cheap: "", standard: "", strong: "" },
      implementationTokenBudget: 2_000_000,
      implementationBudgetUsd: 0,
    },
    identity: { actorId: "user:uninitialized", name: t("common.jinUser"), email: "" },
    ui: { reduceMotion: false, fontScale: 1, keybindings: {}, taskNotifications: true },
    updates: { autoCheck: true, feedUrl: "" },
  };
}

function emptyState(): AppState {
  return {
    project: null,
    snapshot: null,
    proposal: null,
    messages: [],
    settings: emptySettings(),
    recentProjects: recentProjects(),
    scan: {
      phase: "idle",
      files: 0,
      symbols: 0,
      nodes: 0,
      edges: 0,
      message: t("scan.idle"),
      updatedAt: null,
      semanticRetryPending: false,
      firstScanComplete: false,
    },
    lsp: [],
    tools: emptyTools(),
    wal: {
      records: 0,
      conflicts: [],
      warnings: [],
      lastRecordId: null,
    },
    metrics: {
      approval: {
        count: 0,
        averageMs: null,
        medianMs: null,
        approved: 0,
        rejected: 0,
        approvalRate: null,
        rolledBack: 0,
        rollbackRate: null,
      },
      drift: { implemented: 0, drifted: 0, rate: null },
      reuse: { applicable: 0, passed: 0, skipped: 0, failed: 0, rate: null },
      usage: {
        calls: 0,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        costUsd: 0,
        pricedCalls: 0,
      },
      delivery: { ...EMPTY_DELIVERY_METRICS },
    },
    context: {
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      model: emptySettings().provider.model,
      updatedAt: null,
      conversationTokens: 0,
      contextWindow: emptySettings().provider.contextWindow ?? 128_000,
      compactionThresholdTokens: 0,
      compactionCount: 0,
      compacted: false,
      truncated: false,
    },
    agent: { phase: "idle", message: t("scan.ready") },
    fold: null,
    chatTruncatedCount: 0,
    constraints: { rules: [], proposals: [], error: null },
    rag: (() => {
      const status = bgeModelStatus();
      return status === "available"
        ? { vectorizer: "bge" as const, degraded: false, reason: null }
        : { vectorizer: "feature-hash" as const, degraded: true, reason: status };
    })(),
  };
}

function sessionState(): AppState {
  const session = activeSession();
  return session ? session.getState() : emptyState();
}

/** State of a specific window (never falls back to a different window). */
function stateForWindow(windowId: number | null): AppState {
  const session = windowId === null ? null : sessionRegistry.sessionForWindow(windowId);
  return session ? session.getState() : emptyState();
}

function sendEvent(event: JinEvent, windowId?: number): void {
  const targetId = windowId ?? currentWindowId();
  const win = targetId === null ? null : windows.get(targetId);
  if (!win || win.isDestroyed()) return;
  observeTaskPhase(win.id, event);
  // Stamp project events with a global monotonic seq (+ projectRoot when the
  // session did not already stamp it) so the renderer can drop expired or
  // previous-project events after a switch.
  if (
    event.type === "state" ||
    event.type === "state-patch" ||
    event.type === "agent" ||
    event.type === "stream" ||
    event.type === "chat-delete"
  ) {
    eventSeq += 1;
    const session = targetId === null ? null : sessionRegistry.sessionForWindow(targetId);
    const projectRoot = event.projectRoot ?? session?.root;
    win.webContents.send(IPC_CHANNELS.event, {
      ...event,
      ...(projectRoot ? { projectRoot } : {}),
      seq: eventSeq,
    });
    return;
  }
  win.webContents.send(IPC_CHANNELS.event, event);
}

/** App-level events (updates, settings-driven state) go to every window. */
function broadcastEvent(event: JinEvent): void {
  for (const windowId of windows.keys()) sendEvent(event, windowId);
}

function broadcastState(): void {
  // Through each session when one is open so the emitted-state version and
  // domain-patch base stay in sync; the empty state has no session base.
  for (const windowId of windows.keys()) {
    runInWindow(windowId, () => {
      const session = activeSession();
      if (session) session.emitFullState();
      else sendEvent({ type: "state", state: sessionState() }, windowId);
    });
  }
  if (windows.size === 0) {
    const session = activeSession();
    if (session) session.emitFullState();
  }
}

function requireSession(): ProjectSession {
  const session = activeSession();
  if (!session) throw new Error(t("error.openProjectFirst"));
  return session;
}

function requireSettings(): SettingsStore {
  if (!settingsStore) throw new Error(t("error.settingsNotReady"));
  return settingsStore;
}

function requireDatabase(): AppDatabase {
  if (!appDatabase) throw new Error(t("error.databaseNotReady"));
  return appDatabase;
}

function requireMarketplace(): LspMarketplace {
  if (!lspMarketplace) throw new Error(t("error.marketplaceNotReady"));
  return lspMarketplace;
}

function requireUpdateService(): UpdateService {
  if (!updateService) {
    throw new Error(t("settings.updateChecking"));
  }
  return updateService;
}

function applyNativeTheme(theme: AppSettings["theme"]): void {
  nativeTheme.themeSource = theme;
}

function showMessage(options: MessageBoxOptions) {
  const win = currentWindow();
  // A modal dialog parented to a not-yet-shown window (startup argv
  // project, before ready-to-show) can flash and become unreachable,
  // leaving the app apparently hung. Show the parent first.
  if (win && !win.isDestroyed() && !win.isVisible()) win.show();
  return win ? dialog.showMessageBox(win, options) : dialog.showMessageBox(options);
}

function showOpenDialog(options: OpenDialogOptions) {
  const win = currentWindow();
  return win ? dialog.showOpenDialog(win, options) : dialog.showOpenDialog(options);
}

async function pickProjectDirectory(title: string): Promise<string | null> {
  const result = await showOpenDialog({
    title,
    properties: ["openDirectory", "createDirectory"],
    buttonLabel: t("dialog.chooseFolder"),
  });
  return result.canceled ? null : (result.filePaths[0] ?? null);
}

async function confirmInitialize(root: string): Promise<boolean> {
  const result = await showMessage({
    type: "question",
    title: t("dialog.initializeTitle"),
    message: t("dialog.initializeMessage", { root }),
    detail: t("dialog.initializeDetail"),
    buttons: [t("dialog.initialize"), t("common.cancel")],
    defaultId: 0,
    cancelId: 1,
    noLink: true,
  });
  return result.response === 0;
}

/**
 * Canonical project identity: symlinks (and macOS /var -> /private/var)
 * must not let the same project open twice under two spellings, with two
 * sessions double-writing one WAL/index. Falls back to the lexical path
 * when the target vanished between the existence check and here.
 */
function canonicalProjectPath(path: string): string {
  try {
    // Native: plain realpathSync keeps a Windows 8.3 spelling, so the
    // same project opened via RUNNER~1 and via runneradmin would get
    // two windows/sessions double-writing one WAL.
    return canonicalExistingPath(path);
  } catch {
    return resolve(path);
  }
}

/** Window owning a canonical root, tolerating pre-canonical session roots. */
function windowForCanonicalRoot(root: string): number | null {
  const direct = sessionRegistry.windowForRoot(root);
  if (direct !== null) return direct;
  for (const windowId of sessionRegistry.windowIds()) {
    const session = sessionRegistry.sessionForWindow(windowId);
    if (session && sameCanonicalPath(session.root, root)) return windowId;
  }
  return null;
}

/**
 * Open serialization (multi-window race): opens in the SAME window queue
 * behind each other (two interleaved opens used to attach/rollback over
 * each other), and a root being opened in one window is reserved until
 * that open settles — a second window opening the same project waits,
 * then focuses the owner instead of racing a second session into
 * existence between the owner check and the attach.
 */
const windowOpenChains = new Map<number, Promise<unknown>>();
const pendingProjectOpens = new Map<
  string,
  { windowId: number | null; done: Promise<void>; release: () => void }
>();

function openProjectPath(
  inputPath: string,
  options: { initialize?: boolean; configResetTried?: boolean } = {},
): Promise<AppState> {
  const windowId = currentWindowId();
  const chainKey = windowId ?? 0;
  const previous = windowOpenChains.get(chainKey) ?? Promise.resolve();
  const run = previous
    .catch(() => undefined)
    .then(() =>
      windowId === null
        ? openProjectPathQueued(inputPath, options, null)
        : runInWindow(windowId, () => openProjectPathQueued(inputPath, options, windowId)),
    );
  windowOpenChains.set(chainKey, run);
  void run
    .catch(() => undefined)
    .finally(() => {
      if (windowOpenChains.get(chainKey) === run) windowOpenChains.delete(chainKey);
    });
  return run;
}

async function openProjectPathQueued(
  inputPath: string,
  options: { initialize?: boolean; configResetTried?: boolean },
  windowId: number | null,
): Promise<AppState> {
  const selected = resolve(inputPath);
  if (!existsSync(selected)) {
    throw new Error(t("error.folderMissing", { path: selected }));
  }
  if (!statSync(selected).isDirectory()) {
    throw new Error(t("error.notFolder", { path: selected }));
  }
  const canonicalSelected = canonicalProjectPath(selected);
  const located = locateProject(canonicalSelected);
  const root = canonicalProjectPath(located?.root ?? canonicalSelected);
  // Shape/permission preflight: .jin-as-file, config/wal-as-directory and
  // read-only projects fail here with path + remedy, not a bare errno from
  // deep inside init/session construction.
  preflightProjectPaths(root);

  for (;;) {
    if (windowId !== null && !windows.has(windowId)) return emptyState();
    const current = windowId === null ? null : sessionRegistry.sessionForWindow(windowId);
    if (current && canonicalProjectPath(current.root) === root) {
      await current.refresh();
      broadcastState();
      return stateForWindow(windowId);
    }
    // Same project in another window: focus it instead of a second
    // session over the same WAL/index (batch 18).
    const ownerWindow = windowForCanonicalRoot(root);
    if (ownerWindow !== null && ownerWindow !== windowId) {
      const owner = windows.get(ownerWindow);
      if (owner && !owner.isDestroyed()) {
        if (owner.isMinimized()) owner.restore();
        owner.show();
        owner.focus();
        return stateForWindow(windowId);
      }
      // Owner window is gone but its session registration lingered;
      // detach it instead of letting attach() throw on the stale owner.
      sessionRegistry.detach(ownerWindow);
    }
    const pending = pendingProjectOpens.get(root);
    if (!pending || pending.windowId === windowId) break;
    await pending.done;
  }

  let releaseReservation = (): void => undefined;
  const done = new Promise<void>((resolveDone) => {
    releaseReservation = resolveDone;
  });
  pendingProjectOpens.set(root, { windowId, done, release: releaseReservation });
  try {
    return await openProjectPathReserved(root, options, windowId);
  } finally {
    pendingProjectOpens.delete(root);
    releaseReservation();
  }
}

async function openProjectPathReserved(
  root: string,
  options: { initialize?: boolean; configResetTried?: boolean },
  windowId: number | null,
): Promise<AppState> {
  if (!existsSync(configPath(root))) {
    // A bare `.jin/` (partial init, deleted config, moved project) already
    // signals intent to use Jin here: heal it in place, preserving the WAL.
    // Only a project with no `.jin/` at all needs the initialize prompt.
    if (!existsSync(jinDir(root))) {
      const allowed = options.initialize === true || (await confirmInitialize(root));
      if (!allowed) return stateForWindow(windowId);
    }
    initProject(root);
  }
  if (windowId !== null && !windows.has(windowId)) return emptyState();

  // Re-read the window's session after the awaits above: it may have been
  // closed while the initialize/config dialog was up.
  const previous = windowId === null ? null : sessionRegistry.sessionForWindow(windowId);
  let next: ProjectSession;
  try {
    next = new ProjectSession(root, {
      settings: requireSettings(),
      recentProjects,
      // Only the session registered for this window may paint its UI, so
      // a cancelled implementation in the old project cannot stream/state
      // over the new one, and parallel windows never cross-paint. (The
      // session also seals itself on close().)
      emit: (event) => {
        if (windowId !== null && sessionRegistry.sessionForWindow(windowId) === next) {
          sendEvent(event, windowId);
        }
      },
      globalRules: () => readGlobalAgentsMd(app.getPath("userData")),
      userProfile: requireUserProfile(),
      marketplace: requireMarketplace(),
    });
  } catch (error) {
    // Corrupt config.yaml (P2): the error named the remedy but the app
    // offered no button. Offer the exits here — back up + reset, open the
    // file to fix it, or cancel — instead of a dead-end toast.
    if (error instanceof ConfigCorruptError && !options.configResetTried) {
      const choice = await showMessage({
        type: "warning",
        title: t("dialog.configCorruptTitle"),
        message: t("dialog.configCorruptMessage"),
        detail: `${error.message}\n\n${t("dialog.configCorruptDetail")}`,
        buttons: [t("dialog.configBackupReset"), t("dialog.configOpenFile"), t("common.cancel")],
        defaultId: 0,
        cancelId: 2,
        noLink: true,
      });
      if (choice.response === 0) {
        resetCorruptConfig(root);
        // Same reservation: recurse into the reserved path, not the queue.
        return openProjectPathReserved(root, { ...options, configResetTried: true }, windowId);
      }
      if (choice.response === 1) {
        await shell.openPath(error.configFile);
      }
      return stateForWindow(windowId);
    }
    throw error;
  }

  next.mcp.setTokenProvider(
    oauthTokenProvider({
      store: mcpTokenStore(),
      configFor: (serverName) => next.mcp.oauthTarget(serverName),
    }),
  );

  // Register before initialize so its progress events paint this window.
  // The previous session is released (not closed) first; if initialize
  // fails it is reattached untouched, matching the old rollback.
  if (windowId !== null) {
    sessionRegistry.release(windowId);
    try {
      sessionRegistry.attach(windowId, next);
    } catch (error) {
      next.close();
      if (previous && windows.has(windowId)) sessionRegistry.attach(windowId, previous);
      throw error;
    }
  }
  try {
    await next.initialize();
  } catch (error) {
    if (windowId !== null && windows.has(windowId)) {
      sessionRegistry.detach(windowId);
      if (previous) sessionRegistry.attach(windowId, previous);
    } else {
      if (windowId !== null) sessionRegistry.detach(windowId);
      else next.close();
      previous?.close();
    }
    broadcastState();
    throw error;
  }
  if (windowId !== null && !windows.has(windowId)) {
    // Window closed during initialize: do not leak a session registered
    // to a dead window (it would block the project in every other window).
    sessionRegistry.detach(windowId);
    previous?.close();
    return emptyState();
  }
  if (previous && previous !== next) previous.close();
  recordRecentProject(requireDatabase(), {
    path: next.root,
    name: next.config.project.name,
  });
  rebuildApplicationMenu();
  broadcastState();
  return stateForWindow(windowId);
}

async function openProjectFromDialog(): Promise<AppState> {
  const path = await pickProjectDirectory(t("dialog.openProjectTitle"));
  if (!path) return sessionState();
  return openProjectPath(path);
}

async function createProjectFromDialog(): Promise<AppState> {
  const path = await pickProjectDirectory(t("dialog.newProjectTitle"));
  if (!path) return sessionState();
  if (existsSync(join(path, ".jin"))) {
    return openProjectPath(path);
  }
  initProject(path);
  return openProjectPath(path, { initialize: true });
}

function closeProject(): AppState {
  const windowId = currentWindowId();
  if (windowId !== null) sessionRegistry.detach(windowId);
  rebuildApplicationMenu();
  broadcastState();
  return sessionState();
}

async function showMenuError(title: string, error: unknown): Promise<void> {
  const message = error instanceof Error ? error.message : String(error);
  await showMessage({
    type: "error",
    title,
    message,
    buttons: [t("dialog.ok")],
    noLink: true,
  });
}

function sendMenu(action: MenuAction, path?: string): void {
  const event: JinEvent = path ? { type: "menu", action, path } : { type: "menu", action };
  sendEvent(event);
}

async function showAbout(): Promise<void> {
  const detail = t("dialog.aboutDetail", {
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
  });
  const result = await showMessage({
    type: "info",
    title: t("dialog.aboutTitle"),
    message: t("dialog.aboutMessage", { version: app.getVersion() }),
    detail,
    buttons: [t("dialog.ok"), t("menu.releases")],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  });
  if (result.response === 1) {
    void shell.openExternal(RELEASES_URL);
  }
}

async function installDriverFromMenu(): Promise<void> {
  const session = activeSession();
  if (!session) {
    await showMessage({
      type: "info",
      title: t("dialog.noProject"),
      message: t("dialog.installDriverFirst"),
      buttons: [t("dialog.ok")],
    });
    return;
  }
  try {
    const result = await session.installMergeDriver();
    await showMessage({
      type: result.ok ? "info" : "error",
      title: t("dialog.driverTitle"),
      message: result.message,
      buttons: [t("dialog.ok")],
      noLink: true,
    });
  } catch (error) {
    await showMenuError(t("dialog.installDriverError"), error);
  }
}

function recentProjectMenu(): MenuItemConstructorOptions[] {
  const projects = recentProjects();
  if (projects.length === 0) {
    return [{ label: t("menu.noRecent"), enabled: false }];
  }
  return projects.map((project) => ({
    label: project.name,
    sublabel: project.path,
    click: () => {
      void openProjectPath(project.path).catch((error: unknown) =>
        showMenuError(t("dialog.openError"), error),
      );
    },
  }));
}

function buildApplicationMenu(): Menu {
  const isMac = process.platform === "darwin";
  const hasProject = Boolean(activeSession());
  const bindings = resolveKeybindings(settingsStore?.get().ui.keybindings);
  const accel = (command: keyof typeof bindings): string | undefined =>
    bindings[command] ?? undefined;
  const template: MenuItemConstructorOptions[] = [];

  if (isMac) {
    template.push({
      label: app.name,
      submenu: [
        { role: "about", label: t("menu.about") },
        { type: "separator" },
        {
          label: t("menu.settings"),
          accelerator: accel("settings"),
          click: () => sendMenu("settings"),
        },
        { type: "separator" },
        { role: "services", label: t("menu.services") },
        { type: "separator" },
        { role: "hide", label: t("menu.hide") },
        { role: "hideOthers", label: t("menu.hideOthers") },
        { role: "unhide", label: t("menu.showAll") },
        { type: "separator" },
        { role: "quit", label: t("menu.quit") },
      ],
    });
  }

  template.push({
    label: t("menu.file"),
    submenu: [
      {
        label: t("menu.newProject"),
        accelerator: accel("newProject"),
        click: () => {
          void createProjectFromDialog().catch((error: unknown) =>
            showMenuError(t("dialog.createError"), error),
          );
        },
      },
      {
        label: t("menu.openProject"),
        accelerator: accel("openProject"),
        click: () => {
          void openProjectFromDialog().catch((error: unknown) =>
            showMenuError(t("dialog.openError"), error),
          );
        },
      },
      { label: t("menu.openRecent"), submenu: recentProjectMenu() },
      { type: "separator" },
      {
        label: t("command.newWindow"),
        accelerator: accel("newWindow"),
        click: () => {
          createWindow();
        },
      },
      {
        label: t("menu.closeProject"),
        accelerator: accel("closeProject"),
        enabled: hasProject,
        click: () => {
          closeProject();
        },
      },
      ...(isMac
        ? []
        : ([
            { type: "separator" },
            {
              label: t("menu.settings"),
              accelerator: accel("settings"),
              click: () => sendMenu("settings"),
            },
            { type: "separator" },
            { role: "quit", label: t("menu.quit") },
          ] satisfies MenuItemConstructorOptions[])),
    ],
  });

  template.push({
    label: t("menu.edit"),
    submenu: [
      { role: "undo", label: t("menu.undo") },
      { role: "redo", label: t("menu.redo") },
      { type: "separator" },
      { role: "cut", label: t("menu.cut") },
      { role: "copy", label: t("menu.copy") },
      { role: "paste", label: t("menu.paste") },
      { role: "pasteAndMatchStyle", label: t("menu.pasteMatch") },
      { role: "delete", label: t("menu.delete") },
      { role: "selectAll", label: t("menu.selectAll") },
    ],
  });

  template.push({
    label: t("menu.view"),
    submenu: [
      { role: "reload", label: t("menu.reload") },
      { role: "forceReload", label: t("menu.forceReload") },
      ...(VITE_DEV_SERVER_URL
        ? [{ role: "toggleDevTools", label: t("menu.devTools") } as const]
        : []),
      { type: "separator" },
      { role: "resetZoom", label: t("menu.resetZoom") },
      { role: "zoomIn", label: t("menu.zoomIn") },
      { role: "zoomOut", label: t("menu.zoomOut") },
      { type: "separator" },
      { role: "togglefullscreen", label: t("menu.fullscreen") },
    ],
  });

  template.push({
    label: t("menu.project"),
    submenu: [
      {
        label: t("menu.commandPalette"),
        accelerator: accel("commandPalette"),
        click: () => sendMenu("command-palette"),
      },
      { type: "separator" },
      {
        label: t("menu.scan"),
        accelerator: accel("scan"),
        enabled: hasProject,
        click: () => sendMenu("scan"),
      },
      { type: "separator" },
      {
        label: t("menu.approve"),
        accelerator: accel("approve"),
        enabled: hasProject,
        click: () => sendMenu("approve"),
      },
      {
        label: t("menu.reject"),
        accelerator: accel("reject"),
        enabled: hasProject,
        click: () => sendMenu("reject"),
      },
      { type: "separator" },
      {
        label: t("menu.toggleIntents"),
        accelerator: accel("toggleIntents"),
        enabled: hasProject,
        click: () => sendMenu("toggle-intents"),
      },
      { type: "separator" },
      {
        label: t("menu.installDriver"),
        enabled: hasProject,
        click: () => {
          void installDriverFromMenu();
        },
      },
    ],
  });

  template.push({
    label: t("menu.help"),
    submenu: [
      ...(isMac ? [] : ([{ label: t("menu.about"), click: () => void showAbout() }] as const)),
      {
        label: t("menu.releases"),
        click: () => {
          void shell.openExternal(RELEASES_URL);
        },
      },
      {
        label: t("menu.website"),
        click: () => {
          void shell.openExternal(RELEASES_URL.replace(/\/releases$/, ""));
        },
      },
    ],
  });

  return Menu.buildFromTemplate(template);
}

function rebuildApplicationMenu(): void {
  Menu.setApplicationMenu(buildApplicationMenu());
}

function registerIpcHandlers(): void {
  // Every handler runs inside its sender window's context (batch 18), so
  // requireSession()/sessionState() resolve that window's parallel
  // session even after awaits. Unknown senders are REJECTED (audit L12):
  // only Jin's own windows, on an app URL (file:// or the dev server),
  // may invoke IPC — no fallback to the focused window's session.
  const handle = (channel: string, listener: (event: any, ...args: any[]) => unknown): void => {
    ipcMain.handle(channel, (event, ...args) => {
      const owner = BrowserWindow.fromWebContents(event.sender);
      const senderUrl = event.senderFrame?.url ?? event.sender.getURL();
      if (!owner || !windows.has(owner.id) || !isAppNavigation(senderUrl, VITE_DEV_SERVER_URL)) {
        throw new Error(`IPC ${channel} rejected: unknown sender`);
      }
      return runInWindow(owner.id, () => listener(event, ...args));
    });
  };
  handle(IPC_CHANNELS.getState, () => sessionState());

  handle(IPC_CHANNELS.openProject, async (_event, path?: unknown) => {
    if (typeof path === "string" && path.trim()) return openProjectPath(path);
    return openProjectFromDialog();
  });

  handle(IPC_CHANNELS.createProject, () => createProjectFromDialog());

  handle(IPC_CHANNELS.closeProject, () => closeProject());

  handle(IPC_CHANNELS.openNewWindow, () => {
    createWindow();
  });

  const buildCurrentDiagnostics = (): Record<string, unknown> => {
    const session = activeSession();
    const logTails: Array<{ name: string; text: string }> = [];
    try {
      for (const name of readdirSync(llmLogDir()).sort().slice(-2)) {
        try {
          logTails.push({ name, text: readFileSync(join(llmLogDir(), name), "utf8") });
        } catch {
          // A log vanishing mid-export must not fail the bundle.
        }
      }
    } catch {
      // No log directory yet.
    }
    const crashDumps: Array<{ name: string; sizeBytes: number; modifiedAt: string }> = [];
    try {
      const dumpDir = app.getPath("crashDumps");
      for (const name of readdirSync(dumpDir).sort().slice(-20)) {
        try {
          const stat = statSync(join(dumpDir, name));
          if (stat.isFile()) {
            crashDumps.push({ name, sizeBytes: stat.size, modifiedAt: stat.mtime.toISOString() });
          }
        } catch {
          // Skip unreadable dump entries.
        }
      }
    } catch {
      // Crash dumps unavailable on this platform/run.
    }
    const state = session?.getState();
    return buildDiagnosticsBundle({
      generatedAt: nowIso(),
      appVersion: app.getVersion(),
      packaged: app.isPackaged,
      platform: process.platform,
      arch: process.arch,
      versions: {
        electron: process.versions.electron,
        chrome: process.versions.chrome,
        node: process.versions.node,
      },
      settings: requireSettings().get(),
      rag: state ? { ...state.rag, execution: session?.ragExecutionStatus() } : null,
      sandbox: requireSettings().sandboxStatus(session?.root ?? homedir()),
      usage: state?.metrics.usage ?? null,
      agent: state?.agent ?? null,
      windowCount: windows.size,
      projectRoot: session?.root ?? null,
      logTails,
      crashDumps,
      homeDir: homedir(),
    });
  };

  handle(IPC_CHANNELS.previewDiagnostics, async (): Promise<DiagnosticsPreview> => {
    const bundle = buildCurrentDiagnostics();
    const json = `${JSON.stringify(bundle, null, 2)}\n`;
    return {
      fileName: diagnosticsFileName(),
      json,
      sections: Object.keys(bundle),
      bytes: Buffer.byteLength(json, "utf8"),
    };
  });

  handle(IPC_CHANNELS.getSandboxStatus, async (): Promise<SandboxStatusInfo> => {
    const session = activeSession();
    return requireSettings().sandboxStatus(session?.root ?? homedir());
  });

  handle(IPC_CHANNELS.exportDiagnostics, async (): Promise<string | null> => {
    const bundle = buildCurrentDiagnostics();
    const win = currentWindow();
    // Preview/confirm gate (audit M24): every export path (Settings and
    // command palette alike) shows what the bundle contains first.
    const confirmOptions = {
      type: "warning" as const,
      buttons: ["Export", "Cancel"],
      defaultId: 1,
      cancelId: 1,
      title: t("command.exportDiagnostics"),
      message: "Export diagnostics bundle?",
      detail:
        `Sections: ${Object.keys(bundle).join(", ")}.\n` +
        "Log tails may contain prompt/response previews (your code and conversation). " +
        "Secrets are redacted, but review the file before sharing it.",
    };
    const confirm = win
      ? await dialog.showMessageBox(win, confirmOptions)
      : await dialog.showMessageBox(confirmOptions);
    if (confirm.response !== 0) return null;
    const options = {
      title: t("command.exportDiagnostics"),
      defaultPath: diagnosticsFileName(),
      filters: [{ name: "JSON", extensions: ["json"] }],
    };
    const result = win
      ? await dialog.showSaveDialog(win, options)
      : await dialog.showSaveDialog(options);
    if (result.canceled || !result.filePath) return null;
    writeFileSync(result.filePath, `${JSON.stringify(bundle, null, 2)}\n`, "utf8");
    return result.filePath;
  });

  handle(IPC_CHANNELS.chooseProjectDirectory, () =>
    pickProjectDirectory(t("dialog.chooseProjectTitle")),
  );

  handle(IPC_CHANNELS.refresh, async () => requireSession().refresh());

  handle(IPC_CHANNELS.scan, async (_event, options?: { incremental?: boolean }) =>
    requireSession().scan({ incremental: options?.incremental === true }),
  );

  handle(IPC_CHANNELS.retrySemantic, async () => requireSession().retrySemantic());

  handle(IPC_CHANNELS.acceptPartialScan, async () => requireSession().acceptPartialScan());

  handle(IPC_CHANNELS.amendArchitecture, async (_event, versionId: unknown) => {
    if (typeof versionId !== "string" || !versionId) {
      throw new Error(t("error.versionIdRequired"));
    }
    return requireSession().amendArchitecture(versionId);
  });

  handle(IPC_CHANNELS.mergeIntent, async () => requireSession().mergeIntent());

  handle(
    IPC_CHANNELS.sendMessage,
    async (_event, text: unknown, images: unknown, mode: unknown): Promise<AppState> => {
      if (typeof text !== "string") throw new Error(t("error.messageTextString"));
      const attached = Array.isArray(images)
        ? images.filter((value): value is string => typeof value === "string").slice(0, 8)
        : [];
      // Anything but the exact read-only marker is a change turn, so an old
      // renderer (no mode argument) keeps its original behavior.
      return requireSession().sendMessage(
        text,
        attached,
        mode === "readonly" ? "readonly" : "change",
      );
    },
  );

  handle(IPC_CHANNELS.approveProposal, async (_event, id: unknown, note: unknown) => {
    if (typeof id !== "string") throw new Error(t("error.proposalIdString"));
    return requireSession().approveProposal(id, typeof note === "string" ? note : "");
  });

  handle(IPC_CHANNELS.rejectProposal, async (_event, id: unknown, note: unknown) => {
    if (typeof id !== "string") throw new Error(t("error.proposalIdString"));
    return requireSession().rejectProposal(id, typeof note === "string" ? note : "");
  });

  handle(IPC_CHANNELS.replanStaleProposal, async (_event, id: unknown, note: unknown) => {
    if (typeof id !== "string") throw new Error(t("error.proposalIdString"));
    return requireSession().replanStaleProposal(id, typeof note === "string" ? note : "");
  });

  handle(IPC_CHANNELS.requestProposalChanges, async (_event, id: unknown, feedback: unknown) => {
    if (typeof id !== "string") throw new Error(t("error.proposalIdString"));
    return requireSession().requestProposalChanges(
      id,
      typeof feedback === "string" ? feedback : "",
    );
  });

  handle(
    IPC_CHANNELS.proposeConstraint,
    async (_event, correctionText: unknown, source: unknown) => {
      if (typeof correctionText !== "string") throw new Error(t("error.constraintTextRequired"));
      return requireSession().proposeConstraint(
        correctionText,
        typeof source === "string" && source ? source : "manual",
      );
    },
  );

  handle(
    IPC_CHANNELS.proposeInvariantTest,
    async (_event, invariantText: unknown, target: unknown) => {
      if (typeof invariantText !== "string") throw new Error(t("error.invariantTextRequired"));
      // Shape-check only; path/identifier validation lives in
      // draftInvariantTest so every entry point gets the same rules.
      const draft =
        target &&
        typeof target === "object" &&
        typeof (target as { modulePath?: unknown }).modulePath === "string"
          ? {
              modulePath: (target as { modulePath: string }).modulePath,
              ...(typeof (target as { exportName?: unknown }).exportName === "string"
                ? { exportName: (target as { exportName: string }).exportName }
                : {}),
              ...(typeof (target as { secondaryExportName?: unknown }).secondaryExportName ===
              "string"
                ? {
                    secondaryExportName: (target as { secondaryExportName: string })
                      .secondaryExportName,
                  }
                : {}),
            }
          : undefined;
      return requireSession().proposeInvariantTest(invariantText, draft);
    },
  );
  handle(IPC_CHANNELS.approveConstraintProposal, async (_event, id: unknown) => {
    if (typeof id !== "string") throw new Error(t("error.constraintProposalUnknown"));
    return requireSession().approveConstraintProposal(id);
  });

  handle(IPC_CHANNELS.rejectConstraintProposal, async (_event, id: unknown) => {
    if (typeof id !== "string") throw new Error(t("error.constraintProposalUnknown"));
    return requireSession().rejectConstraintProposal(id);
  });

  handle(
    IPC_CHANNELS.toggleConstraint,
    async (_event, id: unknown, enabled: unknown, reason: unknown) => {
      if (typeof id !== "string") throw new Error(t("error.constraintUnknown"));
      return requireSession().toggleConstraint(
        id,
        enabled === true,
        typeof reason === "string" ? reason : undefined,
      );
    },
  );

  handle(IPC_CHANNELS.addConstraintRule, async (_event, draft: unknown) => {
    if (typeof draft !== "object" || draft === null) throw new Error(t("error.constraintUnknown"));
    return requireSession().addConstraintRule(draft as never);
  });

  handle(IPC_CHANNELS.updateConstraintProposal, async (_event, id: unknown, draft: unknown) => {
    if (typeof id !== "string" || typeof draft !== "object" || draft === null) {
      throw new Error(t("error.constraintProposalUnknown"));
    }
    return requireSession().updateConstraintProposal(id, draft as never);
  });

  handle(IPC_CHANNELS.previewConstraintRule, (_event, draft: unknown) => {
    if (typeof draft !== "object" || draft === null) throw new Error(t("error.constraintUnknown"));
    return requireSession().previewConstraint(draft as never);
  });

  handle(IPC_CHANNELS.clearProjectCache, () => requireSession().clearProjectCache());

  handle(IPC_CHANNELS.toolAudit, (_event, limit: unknown) =>
    requireSession().toolAudit(typeof limit === "number" ? limit : 50),
  );

  handle(IPC_CHANNELS.deleteConstraint, async (_event, id: unknown) => {
    if (typeof id !== "string") throw new Error(t("error.constraintUnknown"));
    return requireSession().deleteConstraint(id);
  });

  handle(IPC_CHANNELS.retryImplementation, async (_event, versionId: unknown) => {
    if (versionId !== undefined && typeof versionId !== "string") {
      throw new Error(t("error.versionIdString"));
    }
    return requireSession().retryImplementation(versionId);
  });

  handle(IPC_CHANNELS.reacceptImplementation, async (_event, versionId: unknown) => {
    if (versionId !== undefined && typeof versionId !== "string") {
      throw new Error(t("error.versionIdString"));
    }
    return requireSession().reacceptImplementation(versionId);
  });

  handle(IPC_CHANNELS.replayVersion, (_event, versionId: unknown): VersionReplay => {
    if (typeof versionId !== "string" || !versionId) {
      throw new Error(t("error.versionIdRequired"));
    }
    return requireSession().replayVersion(versionId);
  });

  handle(IPC_CHANNELS.cancelAgent, () => {
    requireSession().cancelAgent();
  });

  handle(IPC_CHANNELS.getFileTree, (): FileNode => requireSession().getFileTree());

  handle(IPC_CHANNELS.getArchitectureNode, (_event, nodeId: unknown) => {
    if (typeof nodeId !== "string" || !nodeId) return null;
    return activeSession()?.architectureNodeDetail(nodeId) ?? null;
  });

  handle(IPC_CHANNELS.readFile, (_event, path: unknown): FileContent => {
    if (typeof path !== "string" || !path) {
      throw new Error(t("error.filePathRequired"));
    }
    return requireSession().readFile(path);
  });

  handle(IPC_CHANNELS.openInExternalEditor, async (_event, path: unknown) => {
    if (typeof path !== "string" || !path) {
      throw new Error(t("error.filePathRequired"));
    }
    const absolute = requireSession().resolveExternalFile(path);
    const error = await shell.openPath(absolute);
    if (error) throw new Error(error);
  });

  handle(IPC_CHANNELS.getSettings, (): AppSettings => requireSettings().get());
  handle(IPC_CHANNELS.getLlmLogPath, (): string => currentLlmLogPath());
  handle(IPC_CHANNELS.openLlmLogFolder, async (): Promise<void> => {
    const dir = llmLogDir();
    if (!dir) throw new Error(t("error.logsUnavailable"));
    const error = await shell.openPath(dir);
    if (error) throw new Error(error);
  });
  handle(IPC_CHANNELS.getGlobalAgentsMd, () => {
    const dir = app.getPath("userData");
    // The Settings editor gets the full stored file; only prompt injection
    // clips at 16k. Returning the clipped text here made saving from
    // Settings truncate the original file.
    return { content: readGlobalAgentsMdRaw(dir), path: globalAgentsMdPath(dir) };
  });
  handle(IPC_CHANNELS.saveGlobalAgentsMd, (_event, content: unknown) => {
    if (typeof content !== "string") throw new Error(t("error.settingsObject"));
    const path = writeGlobalAgentsMd(app.getPath("userData"), content);
    return { path };
  });
  handle(IPC_CHANNELS.saveSettings, (_event, patch: unknown): AppSettings => {
    if (typeof patch !== "object" || patch === null || Array.isArray(patch)) {
      throw new Error(t("error.settingsObject"));
    }
    const settings = requireSettings().save(patch as SettingsPatch);
    applyNativeTheme(settings.theme);
    for (const session of sessionRegistry.sessions()) {
      session.setConfigTheme(settings.theme, settings.glass);
    }
    // Only the window that saved settings resumes its pending
    // implementation notice; saving a theme in one window must not
    // surface (or restart) pending work in every other project window.
    activeSession()?.resumePendingImplementation();
    if (updateService) {
      updateService.configure({
        autoCheck: settings.updates.autoCheck,
        feedUrl: settings.updates.feedUrl || RELEASES_FEED_URL,
      });
    }
    rebuildApplicationMenu();
    broadcastState();
    return settings;
  });

  handle(IPC_CHANNELS.getUpdateState, (): UpdateState => requireUpdateService().getState());
  handle(IPC_CHANNELS.checkForUpdates, (): Promise<UpdateState> => requireUpdateService().check());
  handle(IPC_CHANNELS.downloadUpdate, (): Promise<UpdateState> =>
    requireUpdateService().download(),
  );
  handle(IPC_CHANNELS.installUpdate, (): void => {
    const state = requireUpdateService().getState();
    // Manual feed fallback: hand the installer URL off to the OS only
    // after re-validating it against the feed origin/scheme (audit M22).
    if (state.downloadUrl && state.status === "available") {
      const safe = resolveFeedDownloadUrl(state.feedUrl, state.downloadUrl);
      if (!safe) throw new Error("Update download URL failed validation; not opening it.");
      void shell.openExternal(safe);
      return;
    }
    if (!requireUpdateService().install()) {
      throw new Error(t("settings.updateError", { message: t("error.noDownloadedUpdate") }));
    }
  });

  handle(IPC_CHANNELS.getTools, (): ToolsInfo => activeSession()?.getTools() ?? globalToolsInfo());

  // D39 run panel: dev server for the current window's project.
  handle(IPC_CHANNELS.devServerState, () => {
    const session = activeSession();
    return session ? devServerFor(session.root).getState() : null;
  });
  handle(IPC_CHANNELS.devServerStart, async (_event, command?: unknown) => {
    const session = activeSession();
    if (!session) return null;
    return devServerFor(session.root).start(
      typeof command === "string" && command ? command : undefined,
    );
  });
  handle(IPC_CHANNELS.devServerStop, async () => {
    const session = activeSession();
    return session ? devServerFor(session.root).stop() : null;
  });

  // D35: install/update a skill bundle into the user skill root.
  // Default-approved (no modal); signed-but-tampered bundles are refused
  // inside installSkill. No path = native directory picker.
  handle(IPC_CHANNELS.installSkill, async (_event, path?: unknown) => {
    let source = typeof path === "string" && path ? path : null;
    if (!source) {
      const picked = await dialog.showOpenDialog({ properties: ["openDirectory"] });
      source = picked.canceled ? null : (picked.filePaths[0] ?? null);
      if (!source) return null;
    }
    return installSkill(source, join(homedir(), ".config", "jin", "skills"));
  });

  handle(IPC_CHANNELS.refreshTools, async (): Promise<ToolsInfo> => {
    const session = activeSession();
    if (session) return session.refreshTools();
    if (globalMcp) {
      await globalMcp.refresh();
      return globalToolsInfo();
    }
    return globalToolsInfo();
  });

  // ── MCP config editing / import (user + project scope) ─────────────────
  /**
   * Resolve the McpManager that owns a given scope:
   *  - "user":    globalMcp (always present; ~/.config/jin).
   *  - "project": activeSession.mcp when a project is open; otherwise the
   *    global manager's user layer.
   */
  function mcpForScope(scope: McpConfigScope): McpManager | null {
    if (scope === "user") return globalMcp;
    const session = activeSession();
    if (session?.mcp) return session.mcp;
    // No open project → fall back to user scope so the Settings UI can still
    // write to ~/.config/jin/mcp.json.
    return globalMcp;
  }

  handle(
    IPC_CHANNELS.mcpImportSources,
    (): McpImportSourceInfo[] => globalMcp?.importSources() ?? [],
  );

  handle(
    IPC_CHANNELS.mcpReadImport,
    (_event, source: unknown): Array<{ name: string; config: McpServerConfig }> => {
      if (typeof source !== "string") return [];
      const record = globalMcp?.readImportSource(source as McpImportSourceInfo["id"]) ?? {};
      // Env secrets from other tools' configs never reach the renderer.
      return Object.entries(record).map(([name, config]) => ({
        name,
        config: redactMcpConfig(config),
      }));
    },
  );

  handle(
    IPC_CHANNELS.mcpImport,
    async (_event, source: unknown, scope: unknown, names: unknown): Promise<McpEditResult> => {
      if (typeof source !== "string") {
        return { ok: false, message: t("error.mcpImportSourceRequired") };
      }
      const target = mcpForScope(scope === "project" ? "project" : "user");
      if (!target) return { ok: false, message: t("error.mcpNoConfigLayer") };
      try {
        const result = target.importFromSource(
          source as McpImportSourceInfo["id"],
          scope === "project" ? "project" : "user",
          Array.isArray(names)
            ? (names as unknown[]).filter((item): item is string => typeof item === "string")
            : undefined,
        );
        await target.refresh();
        return {
          ok: true,
          message: `Imported ${result.total} MCP server(s) from ${source}.`,
          imported: result.imported,
        };
      } catch (error) {
        return {
          ok: false,
          message: error instanceof Error ? error.message : String(error),
        };
      }
    },
  );

  handle(
    IPC_CHANNELS.mcpUpsert,
    async (_event, scope: unknown, name: unknown, config: unknown): Promise<McpEditResult> => {
      if (typeof name !== "string" || !name) {
        return { ok: false, message: t("error.mcpServerNameRequired") };
      }
      if (typeof config !== "object" || config === null) {
        return { ok: false, message: t("error.mcpServerConfigObject") };
      }
      const target = mcpForScope(scope === "project" ? "project" : "user");
      if (!target) return { ok: false, message: t("error.mcpNoConfigLayer") };
      try {
        target.upsertServer(
          scope === "project" ? "project" : "user",
          name,
          config as McpServerConfig,
        );
      } catch (error) {
        return { ok: false, message: error instanceof Error ? error.message : String(error) };
      }
      await target.refresh();
      return { ok: true, message: `MCP server ${name} saved.` };
    },
  );

  handle(
    IPC_CHANNELS.mcpRemove,
    async (_event, scope: unknown, name: unknown): Promise<McpEditResult> => {
      if (typeof name !== "string" || !name) {
        return { ok: false, message: t("error.mcpServerNameRequired") };
      }
      const target = mcpForScope(scope === "project" ? "project" : "user");
      if (!target) return { ok: false, message: t("error.mcpNoConfigLayer") };
      let removed: boolean;
      try {
        removed = target.removeServer(scope === "project" ? "project" : "user", name);
      } catch (error) {
        return { ok: false, message: error instanceof Error ? error.message : String(error) };
      }
      await target.refresh();
      return {
        ok: removed,
        message: removed
          ? `MCP server ${name} removed.`
          : `MCP server ${name} was not found in this layer.`,
      };
    },
  );

  handle(
    IPC_CHANNELS.mcpToggle,
    async (_event, scope: unknown, name: unknown, disabled: unknown): Promise<McpEditResult> => {
      if (typeof name !== "string" || !name) {
        return { ok: false, message: t("error.mcpServerNameRequired") };
      }
      const target = mcpForScope(scope === "project" ? "project" : "user");
      if (!target) return { ok: false, message: t("error.mcpNoConfigLayer") };
      let ok: boolean;
      try {
        ok = target.setServerDisabled(
          scope === "project" ? "project" : "user",
          name,
          disabled === true,
        );
      } catch (error) {
        return { ok: false, message: error instanceof Error ? error.message : String(error) };
      }
      await target.refresh();
      return { ok, message: ok ? `MCP server ${name} ${disabled ? "disabled" : "enabled"}.` : "" };
    },
  );

  handle(
    IPC_CHANNELS.mcpReadLayer,
    (_event, scope: unknown): Array<{ name: string; config: McpServerConfig }> => {
      const target = mcpForScope(scope === "project" ? "project" : "user");
      if (!target) return [];
      return target.readLayer(scope === "project" ? "project" : "user");
    },
  );

  handle(IPC_CHANNELS.rtkStatus, (): RtkStatus => rtkStatus());

  handle(IPC_CHANNELS.installRtk, async (): Promise<RtkStatus> =>
    installRtk().catch((error: unknown) => {
      throw new Error(
        t("error.rtkInstall", { message: error instanceof Error ? error.message : String(error) }),
      );
    }),
  );

  handle(
    IPC_CHANNELS.searchExtensions,
    async (_event, query: unknown, limit: unknown): Promise<MarketplaceSearchResult> => {
      if (typeof query !== "string") throw new Error(t("error.queryString"));
      const pageSize =
        typeof limit === "number" && Number.isFinite(limit)
          ? Math.max(1, Math.min(30, Math.trunc(limit)))
          : 12;
      return requireMarketplace().search(query, pageSize);
    },
  );

  handle(
    IPC_CHANNELS.installLspExtension,
    async (_event, id: unknown): Promise<LspInstallResult> => {
      if (typeof id !== "string" || !id) throw new Error(t("error.extensionId"));
      try {
        const outcome = await requireMarketplace().install(id);
        const lsp = activeSession()?.refreshLsp() ?? [];
        return {
          ok: true,
          message: t("settings.marketplace.installed", {
            name: outcome.extension.displayName,
            version: outcome.extension.version,
          }),
          extension: outcome.extension,
          lsp,
        };
      } catch (error) {
        if (error instanceof LicenseGatedServerError) {
          return {
            ok: false,
            message: t("settings.marketplace.licenseGated"),
            extension: null,
            lsp: activeSession()?.refreshLsp() ?? [],
          };
        }
        if (error instanceof NoStandaloneServerError) {
          return {
            ok: false,
            message: t("settings.marketplace.noServer"),
            extension: null,
            lsp: activeSession()?.refreshLsp() ?? [],
          };
        }
        return {
          ok: false,
          message: t("settings.marketplace.failed", {
            message: error instanceof Error ? error.message : String(error),
          }),
          extension: null,
          lsp: activeSession()?.refreshLsp() ?? [],
        };
      }
    },
  );

  handle(
    IPC_CHANNELS.uninstallLspExtension,
    async (_event, id: unknown): Promise<LspInstallResult> => {
      if (typeof id !== "string" || !id) throw new Error(t("error.extensionId"));
      let removed;
      try {
        removed = requireMarketplace().uninstall(id);
      } catch (error) {
        // Corrupt registry: refuse with the warning instead of throwing.
        return {
          ok: false,
          message: error instanceof Error ? error.message : String(error),
          extension: null,
          lsp: activeSession()?.refreshLsp() ?? [],
        };
      }
      const lsp = activeSession()?.refreshLsp() ?? [];
      return {
        ok: Boolean(removed),
        message: removed
          ? t("settings.marketplace.uninstalled", { name: removed.displayName })
          : t("settings.marketplace.notInstalled", { id }),
        extension: null,
        lsp,
      };
    },
  );

  handle(
    IPC_CHANNELS.searchCode,
    async (_event, query: unknown, limit: unknown): Promise<ReuseCandidate[]> => {
      if (typeof query !== "string") throw new Error(t("error.queryString"));
      const max = typeof limit === "number" && Number.isFinite(limit) ? limit : 12;
      return requireSession().searchCode(query, Math.max(1, Math.min(30, Math.trunc(max))));
    },
  );

  handle(IPC_CHANNELS.listModels, async (_event, input: unknown): Promise<ProviderModelCatalog> => {
    if (typeof input !== "object" || input === null || Array.isArray(input)) {
      throw new ModelCatalogError(t("error.modelCatalogInvalidRequest"));
    }
    const request = input as Partial<ProviderModelRequest>;
    const allowedKinds: ReadonlySet<ProviderModelRequest["kind"]> = new Set([
      "openai-compatible",
      "openai-responses",
      "anthropic",
      "gemini",
      "ollama",
    ]);
    if (typeof request.kind !== "string" || !allowedKinds.has(request.kind)) {
      throw new ModelCatalogError(t("error.modelCatalogChooseProvider"));
    }
    if (typeof request.baseUrl !== "string" || !request.baseUrl.trim()) {
      throw new ModelCatalogError(t("error.modelCatalogBaseUrl"));
    }
    if (
      request.apiKey !== undefined &&
      request.apiKey !== null &&
      typeof request.apiKey !== "string"
    ) {
      throw new ModelCatalogError(t("error.modelCatalogApiKey"));
    }
    const storedKey = requireSettings().getProviderApiKey();
    const apiKey =
      request.apiKey === undefined
        ? storedKey
        : request.apiKey === null
          ? null
          : request.apiKey.trim() || null;
    return fetchModelCatalog({
      kind: request.kind,
      baseUrl: request.baseUrl.trim(),
      apiKey,
    });
  });

  handle(
    IPC_CHANNELS.mcpCall,
    async (_event, server: unknown, tool: unknown, args: unknown): Promise<McpCallResult> => {
      if (typeof server !== "string" || !server) {
        throw new Error(t("error.mcpServer"));
      }
      if (typeof tool !== "string" || !tool) throw new Error(t("error.mcpTool"));
      if (
        args !== undefined &&
        (typeof args !== "object" || args === null || Array.isArray(args))
      ) {
        throw new Error(t("error.mcpArgs"));
      }
      return requireSession().callMcpTool(
        server,
        tool,
        (args as Record<string, unknown> | undefined) ?? {},
      );
    },
  );

  handle(IPC_CHANNELS.undoImplementation, async (_event, versionId: unknown): Promise<AppState> =>
    requireSession().undoLastImplementation(
      typeof versionId === "string" && versionId ? versionId : undefined,
    ),
  );

  handle(IPC_CHANNELS.cancelVersion, async (_event, versionId: unknown): Promise<AppState> => {
    if (typeof versionId !== "string" || !versionId) {
      throw new Error(t("error.unknownVersionShort"));
    }
    return requireSession().cancelVersion(versionId);
  });

  handle(IPC_CHANNELS.deleteChatMessage, (_event, id: unknown): AppState => {
    if (typeof id !== "string" || !id) throw new Error(t("error.messageIdString"));
    return requireSession().deleteMessage(id);
  });

  handle(IPC_CHANNELS.gitStatus, (): Promise<GitStatus> =>
    gitStatus(requireSession().root, requireSettings().get().language),
  );

  handle(IPC_CHANNELS.gitInit, () =>
    gitInit(requireSession().root, requireSettings().get().language),
  );

  handle(IPC_CHANNELS.removeRecentProject, (_event, path: unknown): AppState => {
    if (typeof path !== "string" || !path) throw new Error(t("error.folderMissing", { path: "" }));
    removeRecentProject(requireDatabase(), path);
    rebuildApplicationMenu();
    broadcastState();
    return sessionState();
  });

  handle(IPC_CHANNELS.gitBranches, (): Promise<GitBranchList> =>
    gitBranches(requireSession().root),
  );

  handle(
    IPC_CHANNELS.gitCheckout,
    (_event, name: unknown, create: unknown, dirtyAction: unknown): Promise<GitActionResult> => {
      if (typeof name !== "string" || !name.trim()) {
        throw new Error(t("error.gitBranch"));
      }
      if (create !== undefined && typeof create !== "boolean") {
        throw new Error(t("error.gitBranch"));
      }
      if (dirtyAction !== undefined && dirtyAction !== "carry" && dirtyAction !== "stash") {
        throw new Error(t("error.gitBranch"));
      }
      return gitCheckout(requireSession().root, name, create === true, dirtyAction);
    },
  );

  handle(IPC_CHANNELS.gitLog, (_event, limit: unknown): Promise<GitCommit[]> => {
    const count = typeof limit === "number" && Number.isFinite(limit) ? limit : 30;
    return gitLog(requireSession().root, count);
  });

  handle(IPC_CHANNELS.gitShow, (_event, hash: unknown): Promise<GitCommitDetail> => {
    if (typeof hash !== "string" || !hash.trim()) {
      throw new Error(t("error.gitHashRequired"));
    }
    return gitShow(requireSession().root, hash);
  });

  const gitPaths = (value: unknown): string[] | undefined => {
    if (value === undefined) return undefined;
    if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !item)) {
      throw new Error(t("error.gitPaths"));
    }
    if (value.length > 1_000) throw new Error(t("error.gitPaths"));
    return value as string[];
  };

  handle(IPC_CHANNELS.gitStage, (_event, paths: unknown): Promise<GitActionResult> =>
    gitStage(requireSession().root, gitPaths(paths)),
  );

  handle(IPC_CHANNELS.gitUnstage, (_event, paths: unknown): Promise<GitActionResult> =>
    gitUnstage(requireSession().root, gitPaths(paths)),
  );

  handle(IPC_CHANNELS.gitCommit, (_event, message: unknown): Promise<GitActionResult> => {
    if (typeof message !== "string") throw new Error(t("error.gitCommitMessage"));
    return gitCommit(requireSession().root, message);
  });

  handle(IPC_CHANNELS.gitPush, (): Promise<GitActionResult> => gitPush(requireSession().root));

  handle(IPC_CHANNELS.gitPull, (): Promise<GitActionResult> => gitPull(requireSession().root));

  handle(IPC_CHANNELS.gitFetch, (): Promise<GitActionResult> => gitFetch(requireSession().root));

  handle(IPC_CHANNELS.installMergeDriver, async () => {
    const session = activeSession();
    if (!session) {
      return { ok: false, message: t("dialog.openProjectFirst") };
    }
    return session.installMergeDriver();
  });

  // ---- 41-item C group ----------------------------------------------------
  const requireString = (value: unknown, label: string): string => {
    if (typeof value !== "string" || !value.trim()) throw new Error(`${label} is required.`);
    return value;
  };
  const stringList = (value: unknown, label: string): string[] => {
    if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
      throw new Error(`${label} must be a list of strings.`);
    }
    return (value as string[]).slice(0, 200);
  };
  const profileInfo = (): UserProfileInfo => {
    const profile = requireUserProfile();
    return {
      constraints: profile.userConstraints(),
      preferences: profile
        .preferences()
        .filter((preference) => preference.status !== "rejected")
        .map((preference) => ({
          id: preference.id,
          text: preference.text,
          status: preference.status === "confirmed" ? ("confirmed" as const) : ("pending" as const),
          evidence: preference.evidence.join("\n"),
          observations: preference.observations,
          updatedAt: preference.updatedAt,
        })),
      projects: profile.projects().map((project) => ({
        root: project.root,
        name: project.name,
        shareCode: project.shareCode,
        nodeCount: project.nodes.length,
        updatedAt: project.updatedAt,
      })),
      corruptError: profile.error(),
    };
  };
  const worktreeInfos = async (root: string): Promise<WorktreeInfo[]> => {
    const service = new WorktreeService(root);
    const entries = await service.list();
    return entries.map((entry) => {
      let taskTitle: string | null = null;
      try {
        const parsed = JSON.parse(
          readFileSync(join(entry.path, ".jin", "cache", "worktree-task.json"), "utf8"),
        ) as { title?: unknown; baselineWarning?: unknown };
        taskTitle =
          typeof parsed.title === "string"
            ? parsed.title +
              (typeof parsed.baselineWarning === "string" ? ` (${parsed.baselineWarning})` : "")
            : null;
      } catch {
        taskTitle = null;
      }
      return {
        path: entry.path,
        branch: entry.branch,
        head: entry.head,
        isMain: entry.isMain,
        locked: entry.locked,
        dirty: null,
        taskTitle,
      };
    });
  };

  handle(IPC_CHANNELS.githubTokenStatus, () => ({
    hasToken: requireSettings().hasSecret("github.token"),
  }));
  handle(IPC_CHANNELS.setGithubToken, (_event, token: unknown) => {
    if (token !== null && typeof token !== "string") throw new Error("Token must be a string.");
    requireSettings().setSecret("github.token", token);
    return { hasToken: requireSettings().hasSecret("github.token") };
  });
  handle(IPC_CHANNELS.importPreview, async (_event, ref: unknown): Promise<ImportPreviewInfo> => {
    const session = requireSession();
    const token = requireSettings().getSecret("github.token") ?? undefined;
    const item = await importWorkItem(requireString(ref, "Issue/PR reference"), { token });
    const draft = intentDraftFromImport(item);
    const previewId = randomUUID();
    importPreviews.set(previewId, {
      root: session.root,
      draft,
      hash: importDraftHash({
        title: draft.title,
        goal: draft.goal,
        acceptance: draft.acceptance,
        files: draft.tasks[0]?.files ?? [],
      }),
      createdAt: Date.now(),
    });
    // Bound the cache; previews are one-shot and short-lived.
    for (const [id, entry] of importPreviews) {
      if (Date.now() - entry.createdAt > 30 * 60_000 || importPreviews.size > 20) {
        importPreviews.delete(id);
      }
    }
    return {
      previewId,
      kind: item.ref.kind,
      owner: item.ref.owner,
      repo: item.ref.repo,
      number: item.ref.number,
      url: item.url,
      author: item.author,
      state: item.state,
      labels: item.labels,
      title: draft.title,
      goal: draft.goal,
      acceptance: draft.acceptance,
      files: draft.tasks[0]?.files ?? [],
      source: draft.source,
      hasToken: Boolean(token),
    };
  });
  handle(IPC_CHANNELS.importConfirm, (_event, previewId: unknown, draft: unknown): AppState => {
    const session = requireSession();
    const id = requireString(previewId, "Preview id");
    const preview = importPreviews.get(id);
    if (!preview || preview.root !== session.root) {
      throw new Error("Import preview expired; fetch it again before confirming.");
    }
    importPreviews.delete(id);
    if (typeof draft !== "object" || draft === null) throw new Error("Draft is required.");
    const edited = draft as Record<string, unknown>;
    const files = stringList(edited.files, "Files")
      .map((file) => safeRepoPath(file))
      .filter((file): file is string => file !== null);
    // Hash-bound confirm (audit H4): the submitted draft must be exactly
    // what the preview displayed. Any rewrite after preview is refused.
    const submittedHash = importDraftHash({
      title: requireString(edited.title, "Title"),
      goal: requireString(edited.goal, "Goal"),
      acceptance: stringList(edited.acceptance, "Acceptance"),
      files: stringList(edited.files, "Files"),
    });
    if (submittedHash !== preview.hash) {
      throw new Error(
        "Import draft changed after preview; fetch a fresh preview and confirm what it shows.",
      );
    }
    return session.createImportedProposal({
      title: requireString(edited.title, "Title").slice(0, 300),
      goal: requireString(edited.goal, "Goal").slice(0, 20_000),
      acceptance: stringList(edited.acceptance, "Acceptance").filter(Boolean),
      tasks: [
        {
          title: requireString(edited.title, "Title").slice(0, 300),
          acceptance: stringList(edited.acceptance, "Acceptance").filter(Boolean),
          files,
        },
      ],
      source: preview.draft.source,
    });
  });

  handle(IPC_CHANNELS.worktreeList, (): Promise<WorktreeInfo[]> =>
    worktreeInfos(requireSession().root),
  );
  handle(IPC_CHANNELS.worktreeCreateTask, async (_event, title: unknown): Promise<WorktreeInfo> => {
    const session = requireSession();
    const taskTitle = requireString(title, "Task title").trim().slice(0, 200);
    const service = new WorktreeService(session.root);
    const existing = await service.list();
    // H12: de-dupe against registered paths (either separator) AND
    // kept branches, so re-creating a removed same-title task works.
    const slug = uniqueWorktreeSlug(
      worktreeSlug(taskTitle) || "task",
      existing.map((entry) => entry.path),
      await service.listBranches().catch(() => [] as string[]),
    );
    // M11 baseline: worktree branches from HEAD; uncommitted main-tree
    // work does not travel. Say so on the task record + return value.
    const mainChanges = await service.mainTreeChangeCount().catch(() => 0);
    const baselineWarning =
      mainChanges > 0
        ? `from HEAD; ${mainChanges} uncommitted change(s) in the main tree not included`
        : null;
    const created = await service.create({ slug });
    // Record the task inside the worktree (cache, not WAL) so the new
    // window shows what this checkout is for. No model run is started.
    try {
      mkdirSync(join(created.path, ".jin", "cache"), { recursive: true });
      writeFileSync(
        join(created.path, ".jin", "cache", "worktree-task.json"),
        JSON.stringify(
          {
            title: taskTitle,
            branch: created.branch,
            createdAt: new Date().toISOString(),
            ...(baselineWarning ? { baselineWarning } : {}),
          },
          null,
          2,
        ),
      );
    } catch {
      // Task record is advisory; the worktree itself is the deliverable.
    }
    const win = createWindow();
    try {
      await runInWindow(win.id, () => openProjectPath(created.path, { initialize: true }));
    } catch (error) {
      // M11: opening failure must not report success over an empty
      // window; the worktree exists, so name it for manual recovery.
      throw new Error(
        `Worktree created at ${created.path} (branch ${created.branch ?? slug}) but opening it failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    return {
      path: created.path,
      branch: created.branch,
      head: created.head,
      isMain: false,
      locked: created.locked,
      dirty: false,
      taskTitle: baselineWarning ? `${taskTitle} (${baselineWarning})` : taskTitle,
    };
  });
  handle(
    IPC_CHANNELS.worktreeRemove,
    async (_event, path: unknown, force: unknown): Promise<WorktreeInfo[]> => {
      const session = requireSession();
      await new WorktreeService(session.root).remove(requireString(path, "Worktree path"), {
        force: force === true,
      });
      return worktreeInfos(session.root);
    },
  );

  handle(IPC_CHANNELS.proposeArchitectureEdit, (_event, edits: unknown): AppState =>
    requireSession().proposeArchitectureEdit(edits),
  );
  handle(IPC_CHANNELS.documentHealth, () => requireSession().documentHealth());
  handle(IPC_CHANNELS.archHealth, () => requireSession().archHealth());

  handle(IPC_CHANNELS.mcpResources, (_event, server: unknown) =>
    requireSession().mcp.listResources(requireString(server, "MCP server")),
  );
  handle(IPC_CHANNELS.mcpReadResource, (_event, server: unknown, uri: unknown) =>
    requireSession().mcp.readResource(
      requireString(server, "MCP server"),
      requireString(uri, "Resource URI"),
    ),
  );
  handle(IPC_CHANNELS.mcpPrompts, (_event, server: unknown) =>
    requireSession().mcp.listPrompts(requireString(server, "MCP server")),
  );
  handle(IPC_CHANNELS.mcpGetPrompt, (_event, server: unknown, name: unknown, args: unknown) => {
    const promptArgs: Record<string, string> = {};
    if (args !== undefined) {
      if (typeof args !== "object" || args === null || Array.isArray(args)) {
        throw new Error("Prompt arguments must be an object.");
      }
      for (const [key, value] of Object.entries(args as Record<string, unknown>)) {
        promptArgs[key] = String(value);
      }
    }
    return requireSession().mcp.getPrompt(
      requireString(server, "MCP server"),
      requireString(name, "Prompt name"),
      promptArgs,
    );
  });
  handle(IPC_CHANNELS.mcpOauthStart, async (_event, server: unknown) => {
    const session = requireSession();
    const name = requireString(server, "MCP server");
    const target = session.mcp.oauthTarget(name);
    if (!target) throw new Error(`MCP server ${name} has no remote URL for OAuth.`);
    const config = await discoverOAuthConfig(target.resourceUrl, target.config);
    const pkce = createPkce();
    const state = createOAuthState();
    oauthPending.set(`${session.root}\u0000${name}`, {
      config,
      resourceUrl: target.resourceUrl,
      verifier: pkce.verifier,
      state,
      createdAt: Date.now(),
    });
    return {
      authorizationUrl: buildAuthorizationUrl({
        config,
        resourceUrl: target.resourceUrl,
        state,
        pkce,
      }),
      redirectUri: config.redirectUri ?? DEFAULT_REDIRECT_URI,
    };
  });
  handle(
    IPC_CHANNELS.mcpOauthComplete,
    async (_event, server: unknown, callbackUrl: unknown): Promise<ToolsInfo> => {
      const session = requireSession();
      const name = requireString(server, "MCP server");
      const pending = oauthPending.get(`${session.root}\u0000${name}`);
      if (!pending || Date.now() - pending.createdAt > 15 * 60_000) {
        throw new Error("OAuth flow expired; start authorization again.");
      }
      oauthPending.delete(`${session.root}\u0000${name}`);
      const { code } = parseOAuthCallback(
        requireString(callbackUrl, "Callback URL"),
        pending.state,
        pending.config.redirectUri ?? DEFAULT_REDIRECT_URI,
      );
      const tokens = await exchangeAuthorizationCode({
        config: pending.config,
        code,
        verifier: pending.verifier,
        resourceUrl: pending.resourceUrl,
      });
      mcpTokenStore().save(name, tokens, oauthOrigin(pending.resourceUrl));
      return session.refreshTools();
    },
  );

  handle(IPC_CHANNELS.userProfile, (): UserProfileInfo => profileInfo());
  handle(IPC_CHANNELS.userConstraintAdd, (_event, draft: unknown): UserProfileInfo => {
    if (typeof draft !== "object" || draft === null) throw new Error(t("error.constraintUnknown"));
    const typed = draft as ConstraintRuleDraft;
    const base = {
      id: randomUUID(),
      name: requireString(typed.name, "Rule name").slice(0, 200),
      enabled: true,
      source: "manual-user",
      createdAt: new Date().toISOString(),
    };
    const rule: ConstraintRule =
      typed.kind === "forbidden-import"
        ? { ...base, kind: typed.kind, from: typed.from.trim(), to: typed.to.trim() }
        : typed.kind === "forbidden-pattern"
          ? {
              ...base,
              kind: typed.kind,
              pattern: typed.pattern,
              ...(typed.paths?.length ? { paths: typed.paths } : {}),
            }
          : {
              ...base,
              kind: "command",
              command: typed.command.trim(),
              ...(typed.expectExitCode !== undefined
                ? { expectExitCode: typed.expectExitCode }
                : {}),
            };
    requireUserProfile().addUserConstraint(rule);
    return profileInfo();
  });
  handle(
    IPC_CHANNELS.userConstraintToggle,
    (_event, id: unknown, enabled: unknown): UserProfileInfo => {
      requireUserProfile().toggleUserConstraint(requireString(id, "Rule id"), enabled === true);
      return profileInfo();
    },
  );
  handle(IPC_CHANNELS.userConstraintDelete, (_event, id: unknown): UserProfileInfo => {
    requireUserProfile().deleteUserConstraint(requireString(id, "Rule id"));
    return profileInfo();
  });
  handle(IPC_CHANNELS.preferenceConfirm, (_event, id: unknown): UserProfileInfo => {
    requireUserProfile().setPreferenceStatus(requireString(id, "Preference id"), "confirmed");
    return profileInfo();
  });
  handle(IPC_CHANNELS.preferenceReject, (_event, id: unknown): UserProfileInfo => {
    requireUserProfile().setPreferenceStatus(requireString(id, "Preference id"), "rejected");
    return profileInfo();
  });
  handle(IPC_CHANNELS.crossProjectSearch, (_event, query: unknown) =>
    requireUserProfile().searchCrossProject(requireString(query, "Query"), {
      excludeRoot: activeSession()?.root,
    }),
  );
  handle(
    IPC_CHANNELS.crossProjectShareCode,
    (_event, root: unknown, shareCode: unknown): UserProfileInfo => {
      requireUserProfile().setShareCode(requireString(root, "Project root"), shareCode === true);
      return profileInfo();
    },
  );

  handle(IPC_CHANNELS.mergeInstructions, (): string => {
    const session = activeSession();
    if (!session) return t("dialog.openProjectFirst");
    return session.mergeInstructions();
  });
}

/** https anywhere, http only loopback — the only URLs handed to the OS. */
function isSafeExternalUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.username || parsed.password) return false;
    if (parsed.protocol === "https:") return true;
    return (
      parsed.protocol === "http:" && ["localhost", "127.0.0.1", "::1"].includes(parsed.hostname)
    );
  } catch {
    return false;
  }
}

function createWindow(): BrowserWindow {
  // Reuse the smallest free slot: slots used to only grow, so bounds
  // entries accumulated forever and late windows spawned off-screen.
  const usedSlots = new Set(windowSlots.values());
  let slot = 0;
  while (usedSlots.has(slot)) slot += 1;
  nextWindowSlot = Math.max(nextWindowSlot, slot + 1);
  const displays = screen.getAllDisplays().map((d) => d.workArea);
  // Smoke/e2e captures must not depend on the host display: the default
  // 1480x920 window is clamped to the work area, so a 1280-wide xvfb
  // locally and a smaller CI display produced different screenshot
  // sizes and the pixel diff degenerated to ratio=1. Fixed content
  // size (fits a 1024x768 xvfb) in smoke mode only.
  const smoke = process.env.JIN_SMOKE_TEST === "1";
  const bounds = smoke
    ? { x: 0, y: 0, width: 1000, height: 700, maximized: false }
    : (boundsStore?.get(slot, displays) ?? { x: 80, y: 60, width: 1480, height: 920 });
  const win = new BrowserWindow({
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    useContentSize: smoke,
    minWidth: 920,
    minHeight: 640,
    show: false,
    title: "Jin",
    icon: join(
      app.getAppPath(),
      process.platform === "win32" ? "build/icon.ico" : "build/icon.png",
    ),
    backgroundColor: "#0a0d14",
    autoHideMenuBar: false,
    // D14: sandboxed renderer (preload uses only contextBridge/ipcRenderer/webUtils).
    webPreferences: rendererWebPreferences(join(__dirname, "preload.cjs")),
  });
  if (bounds.maximized && !smoke) win.maximize();
  windows.set(win.id, win);
  windowSlots.set(win.id, slot);
  const persistBounds = (): void => {
    if (smoke || win.isDestroyed()) return;
    const normal = win.getNormalBounds();
    boundsStore?.set(slot, { ...normal, maximized: win.isMaximized() });
  };
  win.on("resize", persistBounds);
  win.on("move", persistBounds);
  win.on("maximize", persistBounds);
  win.on("unmaximize", persistBounds);
  win.on("close", persistBounds);

  win.once("ready-to-show", () => {
    win.show();
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    // Only plain https (or loopback http) leaves the app; custom schemes
    // must not reach OS protocol handlers from renderer content.
    if (isSafeExternalUrl(url)) void shell.openExternal(url);
    return { action: "deny" };
  });

  win.webContents.on("will-navigate", (event, url) => {
    if (isAppNavigation(url, VITE_DEV_SERVER_URL)) return;
    event.preventDefault();
    if (isSafeExternalUrl(url)) void shell.openExternal(url);
  });

  win.on("closed", () => {
    windows.delete(win.id);
    taskTrackers.delete(win.id);
    badgeByWindow.delete(win.id);
    refreshBadge();
    windowSlots.delete(win.id);
    // Closing a window closes only its own session; parallel projects in
    // other windows keep running.
    sessionRegistry.detach(win.id);
    rebuildApplicationMenu();
  });
  win.on("focus", () => {
    rebuildApplicationMenu();
    if ((badgeByWindow.get(win.id) ?? 0) > 0) {
      badgeByWindow.set(win.id, nextBadgeCount(badgeByWindow.get(win.id) ?? 0, "focused"));
      refreshBadge();
    }
  });

  if (VITE_DEV_SERVER_URL) {
    void win.loadURL(VITE_DEV_SERVER_URL);
  } else {
    void win.loadFile(join(RENDERER_DIST, "index.html"));
  }

  return win;
}

/** Headless packaged smoke used by CI: verify the renderer and preload load. */
function runPackagedSmoke(win: BrowserWindow): void {
  let settled = false;
  const finish = (ok: boolean, detail: string): void => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    console.log(`JIN_SMOKE_${ok ? "OK" : "FAIL"}: ${detail}`);
    setTimeout(() => app.exit(ok ? 0 : 1), 150);
  };
  const timer = setTimeout(
    () => finish(false, "renderer did not finish loading within 30s"),
    30_000,
  );
  timer.unref?.();
  win.webContents.once("did-fail-load", (_event, code, description, url) => {
    finish(false, `load failed (${code}) ${description} ${url}`);
  });
  win.webContents.once("did-finish-load", () => {
    setTimeout(() => {
      void (async () => {
        const bridge = await win.webContents.executeJavaScript(
          "typeof window.jin?.getState === 'function'",
        );
        // Screenshot hook for scripts/smoke-screenshot.mjs: only inside the
        // JIN_SMOKE_TEST branch, only when JIN_SCREENSHOT_PATH is set. A
        // capture failure fails the smoke — a missing PNG must never read
        // as a visual pass.
        let screenshotNote = "";
        const screenshotPath = process.env.JIN_SCREENSHOT_PATH;
        if (screenshotPath) {
          // Deterministic capture across machines: the UI font stack
          // falls back to whatever system font the host has (Noto
          // locally, DejaVu/Liberation on CI), so pin every element to
          // the bundled Maple Mono, kill animations/transitions, and
          // wait for fonts + two frames before capturing.
          await win.webContents.executeJavaScript(`(async () => {
            const style = document.createElement("style");
            style.textContent =
              "*{font-family:'Maple Mono NL NF CN',monospace !important;" +
              "animation:none !important;transition:none !important;" +
              "caret-color:transparent !important}";
            document.head.appendChild(style);
            await Promise.all([
              document.fonts.load("400 13px 'Maple Mono NL NF CN'"),
              document.fonts.load("700 13px 'Maple Mono NL NF CN'"),
            ]);
            await document.fonts.ready;
            await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
          })()`);
          const image = await win.webContents.capturePage();
          mkdirSync(dirname(resolve(screenshotPath)), { recursive: true });
          writeFileSync(resolve(screenshotPath), image.toPNG());
          screenshotNote = ` screenshot=${resolve(screenshotPath)}`;
        }
        finish(
          bridge === true,
          `bridge=${String(bridge)} version=${app.getVersion()} packaged=${app.isPackaged} platform=${process.platform}${screenshotNote}`,
        );
      })().catch((error: unknown) =>
        finish(false, error instanceof Error ? error.message : String(error)),
      );
    }, 1_000);
  });
}

function initializeApplication(): void {
  boundsStore = new WindowBoundsStore(join(app.getPath("userData"), "window-bounds.json"));
  // D14: strict CSP on every renderer response (dev relaxes for Vite HMR only).
  // Deny web permission requests by default (audit L12): the renderer
  // needs no camera/mic/geolocation/notifications web APIs.
  electronSession.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => {
    callback(permission === "clipboard-sanitized-write");
  });
  electronSession.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    callback({
      responseHeaders: {
        ...details.responseHeaders,
        "Content-Security-Policy": [rendererCsp(Boolean(VITE_DEV_SERVER_URL))],
      },
    });
  });
  initLlmLog(join(app.getPath("userData"), "logs"));
  appDatabase = openAppDatabase(join(app.getPath("userData"), "jin.db"));
  settingsStore = new SettingsStore(appDatabase);
  lspMarketplace = new LspMarketplace(join(app.getPath("userData"), "lsp-extensions"));
  configureRtkRuntime(join(app.getPath("userData"), "bin"));
  // Global (no-project) tool state: user-level skills and MCP servers are
  // always visible in Settings even when no project is open.
  globalSkills = new SkillManager(homedir(), defaultUserSkillRoots());
  globalMcp = new McpManager(join(homedir(), ".config", "jin"));
  globalMcp.setTokenProvider(
    oauthTokenProvider({
      store: mcpTokenStore(),
      configFor: (serverName) => globalMcp?.oauthTarget(serverName) ?? null,
    }),
  );
  const settings = settingsStore.get();
  applyNativeTheme(settings.theme);
  updateService = new UpdateService({
    currentVersion: app.getVersion(),
    packaged: app.isPackaged,
    feedUrl: settings.updates.feedUrl || RELEASES_FEED_URL,
    envFeedUrl: process.env.JIN_UPDATE_FEED_URL,
    autoCheck: settings.updates.autoCheck,
    devConfigPath: join(app.getPath("userData"), "dev-app-update.yml"),
    onState: (update) => broadcastEvent({ type: "update", update }),
  });
  registerIpcHandlers();
  rebuildApplicationMenu();
  const win = createWindow();
  // D15: `jin <dir>` opens that project in the first window.
  const argvProject = projectPathFromArgv(process.argv, isDirectoryPath, isAppOwnPath);
  if (argvProject && process.env.JIN_SMOKE_TEST !== "1") {
    void runInWindow(win.id, () => openProjectPath(argvProject)).catch((error: unknown) =>
      showMenuError(t("dialog.openError"), error),
    );
  }
  applicationInitialized = true;
  if (appDatabase.schemaWarning) {
    void showMessage({
      type: "warning",
      title: t("startup.failed"),
      message: t("startup.schemaNewer", { warning: appDatabase.schemaWarning }),
      buttons: [t("dialog.ok")],
      noLink: true,
    });
  }
  if (appDatabase.recoveredFrom) {
    void showMessage({
      type: "warning",
      title: t("startup.failed"),
      message: t("startup.dbRecovered", { backup: appDatabase.recoveredFrom }),
      buttons: [t("dialog.ok")],
      noLink: true,
    });
  }
  if (process.env.JIN_SMOKE_TEST === "1") {
    runPackagedSmoke(win);
    return;
  }
  void updateService.initialize().then(() => {
    if (!updateService?.autoCheckEnabled) return;
    const timer = setTimeout(() => {
      if (updateService?.getState().canCheck) void updateService.check();
    }, 4_000);
    timer.unref?.();
  });
}

/**
 * Startup must never dead-end as a process with no window and no message
 * (dead-end audit item 4): any initialization failure is shown in a native
 * dialog and the app quits instead of running half-initialized with IPC
 * unregistered. A corrupt jin.db does not reach here — it is quarantined
 * and rebuilt in openAppDatabase, then reported above.
 */
function initializeApplicationOrReport(): boolean {
  try {
    initializeApplication();
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    dialog.showErrorBox(t("startup.failed"), `${t("startup.initFailed")}\n\n${message}`);
    app.quit();
    return false;
  }
}

// Chat images live as files under the project's .jin/cache/images and are
// served to the renderer by name only; the handler resolves against the
// active project and rejects anything outside that directory.
protocol.registerSchemesAsPrivileged([
  { scheme: "jin-image", privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);

const hasLock = app.requestSingleInstanceLock();

if (!hasLock) {
  app.quit();
} else {
  const openExternalProjectPath = (path: string | null): void => {
    // D15: a folder passed by a second launch / Finder open-file opens in
    // its own window when the current one already holds a project.
    const existing = currentWindow();
    const target =
      existing && !sessionRegistry.sessionForWindow(existing.id) ? existing : createWindow();
    if (target.isMinimized()) target.restore();
    target.show();
    target.focus();
    if (path) {
      void runInWindow(target.id, () => openProjectPath(path)).catch((error: unknown) =>
        showMenuError(t("dialog.openError"), error),
      );
    }
  };
  app.on("second-instance", (_event, argv) => {
    if (!applicationInitialized) {
      initializeApplicationOrReport();
      return;
    }
    openExternalProjectPath(projectPathFromArgv(argv, isDirectoryPath, isAppOwnPath));
  });
  // macOS: folder dropped on the Dock icon / opened with Jin.
  app.on("open-file", (event, path) => {
    event.preventDefault();
    if (!applicationInitialized) return;
    openExternalProjectPath(isDirectoryPath(path) ? path : null);
  });

  void app.whenReady().then(() => {
    app.setName("Jin");
    protocol.handle("jin-image", (request) => {
      let name = "";
      try {
        name = decodeURIComponent(new URL(request.url).pathname.replace(/^\//, ""));
      } catch {
        return new Response("bad request", { status: 400 });
      }
      // Any open project's image directory may serve (multi-window).
      for (const session of sessionRegistry.sessions()) {
        const absolute = resolveChatImagePath(cachePath(session.root), `.jin/cache/images/${name}`);
        if (absolute && existsSync(absolute)) {
          return net.fetch(pathToFileURL(absolute).toString());
        }
      }
      return new Response("not found", { status: 404 });
    });
    initializeApplicationOrReport();
  });

  app.on("activate", () => {
    // Dock click after a failed init retries initialization instead of
    // opening a window whose IPC handlers were never registered.
    if (!applicationInitialized) {
      initializeApplicationOrReport();
      return;
    }
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
  });

  app.on("before-quit", () => {
    for (const manager of devServers.values()) void manager.stop();
    sessionRegistry.closeAll();
    if (appDatabase) {
      try {
        closeAppDatabase(appDatabase);
      } catch {
        // best effort
      }
      appDatabase = null;
    }
  });
}
