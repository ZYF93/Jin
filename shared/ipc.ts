import type { ArchDiff, NodeChange, RiskHint } from "./arch/diff";
import type {
  ArchEdge,
  ArchNode,
  ArchOp,
  ArchSnapshot,
  Decision,
  FoldResult,
  Intent,
  Touch,
  VersionStatus,
  WalConflict,
} from "./ledger/types";
import type { Language } from "./i18n";
import type { WaitProgress, WorkerStreamSection } from "./wait-progress";
import type { ProposalRevisionDiff } from "./plan-revision-diff";
import type { ConstraintRule, ConstraintState } from "./constraints";
import type { AcceptanceReport } from "./acceptance-report";
import type { KeybindingOverrides } from "./keybindings";
import type { ArchEditSet } from "./arch-edit";
import type { ArchHealth, ArchHealthTrendPoint } from "./arch-health";
import type { DocumentHealthReport } from "./document-health";

export type { KeybindingCommand, KeybindingOverrides, Keybindings } from "./keybindings";

export type { ConstraintProposal, ConstraintRule, ConstraintState } from "./constraints";
export type {
  AcceptanceGate,
  AcceptanceGateCheck,
  AcceptanceGateId,
  AcceptanceGateStatus,
  AcceptanceReport,
  ConstraintIntercept,
  LandingLedger,
} from "./acceptance-report";

export type { ProposalRevisionDiff } from "./plan-revision-diff";

export type { WaitProgress, WorkerStreamSection } from "./wait-progress";

export type { Language } from "./i18n";
export type ThemeMode = "dark" | "light" | "system";
export type GlassStrength = "off" | "subtle" | "medium" | "strong";

export interface RecentProject {
  path: string;
  name: string;
  lastOpenedAt: string;
}

export interface ProjectInfo {
  root: string;
  name: string;
  languages: string[];
  scanRoots: string[];
  gitBranch: string | null;
  initialized: boolean;
}

export type ReasoningEffort = "auto" | "low" | "medium" | "high";
/** L0 scan input strategy: full facts first, or start degraded to save tokens. */
export type L0InputStrategy = "full" | "balanced" | "frugal";

export interface ProviderSettings {
  kind: "none" | "openai-compatible" | "openai-responses" | "anthropic" | "gemini" | "ollama";
  baseUrl: string;
  model: string;
  hasApiKey: boolean;
  /** Reasoning effort forwarded to OpenAI-compatible providers. */
  reasoningEffort?: ReasoningEffort;
  /** Model context window in tokens, used by the composer meter and planner budget. */
  contextWindow?: number;
  /** Fraction of the context window at which Jin compresses architecture context. */
  compactionRatio?: number;
  /** How Jin shrinks the conversation when it outgrows the context budget. */
  compactionMode?: "auto" | "trim" | "llm";
  /** Optional USD price per million prompt tokens, used for local cost metrics. */
  inputPricePerMillion?: number;
  /** Optional USD price per million completion tokens, used for local cost metrics. */
  outputPricePerMillion?: number;
  /**
   * Optional USD price per million prompt-cache READ tokens. Absent =
   * unconfigured: cached tokens bill at the input rate and no savings are
   * claimed (never invent a discount). 0 is a real price (free reads).
   */
  cacheReadPricePerMillion?: number;
  /** Optional USD price per million prompt-cache WRITE tokens; absent = input rate. */
  cacheWritePricePerMillion?: number;
  /** Optional JSON web-search endpoint (Brave/Tavily/SearXNG) for the web_search tool. */
  searchEndpoint?: string;
  /** API key sent as Bearer to the search endpoint, stored like the provider key. */
  searchApiKeySet?: boolean;
  /** Extra headers sent with every provider request (custom gateways/proxies). */
  customHeaders?: Record<string, string>;
  /** True when a search API key is stored. */
  hasSearchApiKey?: boolean;
}

/** One model advertised by a provider's model endpoint. */
export interface ProviderModel {
  id: string;
  name: string;
  /** `auto` is always present; extra values are advertised by the model/provider. */
  reasoningEfforts: ReasoningEffort[];
  /**
   * Where `reasoningEfforts` came from: provider metadata, a known model-family
   * inference, or Jin's permissive default for models with no metadata.
   */
  reasoningSource?: "remote" | "inferred" | "default";
  contextWindow?: number;
  /** True when the model accepts image input. */
  vision?: boolean;
}

/** Remote model and capability catalog for the settings and composer pickers. */
export interface ProviderModelCatalog {
  provider: ProviderSettings["kind"];
  models: ProviderModel[];
  fetchedAt: string;
  warning?: string;
}

/** Draft provider details used to fetch models before settings are saved. */
export interface ProviderModelRequest {
  kind: ProviderSettings["kind"];
  baseUrl: string;
  /** `undefined` uses the stored key, `null` explicitly performs an anonymous request. */
  apiKey?: string | null;
}

/** A saved provider endpoint the user can switch back to with one click. */
export interface ProviderProfile {
  id: string;
  name: string;
  kind: ProviderSettings["kind"];
  baseUrl: string;
  model: string;
  reasoningEffort: ReasoningEffort;
  contextWindow?: number;
  /** API key is stored encrypted under its own key, not inlined here. */
  hasApiKey: boolean;
}

/**
 * Explicit per-tier model mapping for phase routing (batch B item 3).
 * Empty string = use the main provider model for that tier. Cheap runs
 * facet/summary/repair/acceptance, standard scan-L1/readonly, strong
 * plan/scan-L0/implement. Same endpoint/key; only the model name moves.
 */
export interface ModelTierModels {
  cheap: string;
  standard: string;
  strong: string;
}

export interface AppSettings {
  /** Interface and native-menu language. WAL content keeps its authored language. */
  language: Language;
  theme: ThemeMode;
  glass: GlassStrength;
  provider: ProviderSettings;
  /** Recent, named provider endpoints the user can re-apply instantly. */
  providerProfiles: ProviderProfile[];
  agent: {
    /** Refine L1 kinds, responsibilities and domain tags with the configured model during a manual scan. */
    semanticScan: boolean;
    temperature: number;
    maxTokens: number;
    /**
     * Maximum independent sub-agent workers a single implementation can spawn.
     * 0 means "auto" (Jin splits only when tasks are genuinely independent,
     * up to 3). Set to 1 to always use a single worker regardless of tasks.
     */
    maxWorkers: number;
    /**
     * Compress tool output before it enters the model context via RTK
     * (https://github.com/rtk-ai/rtk). Jin asks the RTK CLI to rewrite
     * supported shell commands so their output is compact; when RTK is
     * missing, a rewrite is declined, or it fails, the command runs
     * unchanged.
     */
    rtkCompression: boolean;
    /**
     * Startup smoke check during implementation verification. "off" (default,
     * conservative: a start/dev script may bind ports, write files, or need
     * real credentials) or "auto": when package.json has a start (preferred)
     * or dev script, briefly launch it in the isolated workspace and require
     * it to stay alive for the probe window.
     */
    smokeTest: "off" | "auto";
    /**
     * Pixel-baseline diff during frontend verification. "warn" (default)
     * compares against committed baselines and reports over-threshold
     * diffs without failing; "hard" gates (needs a threshold in
     * .jin/frontend-verify.json); "off" skips the layer. A project
     * config pixelDiff.mode overrides this when present.
     */
    pixelDiffMode: "off" | "warn" | "hard";
    /**
     * One-shot: the next frontend verification records fresh pixel
     * baselines instead of comparing (only when that run passes), then
     * Jin clears this flag. Set from Settings "update baselines".
     */
    pixelUpdateBaselines: boolean;
    /**
     * Vision-model judging of frontend screenshots. "auto" (default)
     * judges only when the model preset is known vision-capable; "on"
     * forces judging (for vision models Jin does not know); "off" never
     * sends screenshots to a model.
     */
    visionVerify: "auto" | "on" | "off";
    /**
     * Restricted execution for agent shell commands and project checks:
     * environment whitelist (secret-looking variables stripped), HOME/TMPDIR
     * redirected into the workspace, best-effort network isolation where the
     * platform supports it (Linux unshare / macOS sandbox-exec; Windows
     * only via a detected native helper), credential-store read masking,
     * and post-run write-scope detection. Default ON (docs/sandbox.md);
     * projects needing private registries/tokens or network installs can
     * turn it off, and a stored explicit false is preserved.
     */
    sandbox: boolean;
    /** Max tool steps for one implementation worker (default 32). */
    maxSteps: number;
    /** Automatic repair rounds after failing project checks (default 2). */
    repairRounds: number;
    /** Per-command timeout for agent shell / checks, seconds (default 120). */
    commandTimeoutSeconds: number;
    /** Token budget for one architecture-design scan pass (default 200,000). */
    scanTokenBudget: number;
    /** How much LSP detail the L0 design round is fed (default "full"). */
    l0InputStrategy: L0InputStrategy;
    /** L0 retry attempts with diagnosis before blocking (default 3). */
    l0MaxAttempts: number;
    /** Announce the pre-scan cost estimate when it exceeds 100k tokens. */
    scanEstimateNotice: boolean;
    /** Show used/budget tokens in scan progress. */
    scanProgressTokens: boolean;
    /** Per-tier phase-routing models; empty tier = main model. */
    modelTiers?: ModelTierModels;
    /** Hard token budget for one implementation run (default 2,000,000). */
    implementationTokenBudget?: number;
    /** USD budget for one implementation run; 0/absent = unset. */
    implementationBudgetUsd?: number;
  };
  identity: {
    actorId: string;
    name: string;
    email: string;
  };
  ui: {
    reduceMotion: boolean;
    /** Interface font scale, 0.85–1.3 (default 1). */
    fontScale: number;
    /** Shortcut overrides by command id; absent = default, null = unbound. */
    keybindings: KeybindingOverrides;
    /**
     * System notification + Dock/taskbar badge when a long agent task
     * (>=30s) finishes while the window is unfocused. Default on.
     */
    taskNotifications: boolean;
  };
  updates: {
    /** Check the configured feed shortly after launch. */
    autoCheck: boolean;
    /** Generic provider feed URL. Empty means use electron-builder's app-update.yml. */
    feedUrl: string;
  };
  /**
   * Non-null when the stored settings value is corrupt: defaults are shown
   * in memory, the raw value was backed up under a `.corrupt-<ts>` key, and
   * saves are refused until the user fixes it or resets to defaults.
   */
  storageWarning?: string | null;
  secretStorage?: { encrypted: boolean; backend?: string | null; warning?: string | null };
}

export interface SettingsPatch {
  language?: Language;
  theme?: ThemeMode;
  glass?: GlassStrength;
  providerKind?: ProviderSettings["kind"];
  providerBaseUrl?: string;
  providerModel?: string;
  providerReasoningEffort?: ReasoningEffort;
  /** Model context window in tokens. */
  providerContextWindow?: number;
  /** Fraction of the context window used as Jin's compaction threshold. */
  providerCompactionRatio?: number;
  /** USD per million prompt tokens. */
  providerInputPrice?: number;
  /** USD per million completion tokens. */
  providerOutputPrice?: number;
  /** USD per million cache-read tokens; null clears back to unconfigured. */
  providerCacheReadPrice?: number | null;
  /** USD per million cache-write tokens; null clears back to unconfigured. */
  providerCacheWritePrice?: number | null;
  /** JSON web-search endpoint for the agent's web_search tool. */
  providerSearchEndpoint?: string;
  /** Omit to leave unchanged; pass null to delete the stored search key. */
  searchApiKey?: string | null;
  /** Extra headers sent with every provider request, merged over the defaults. */
  providerCustomHeaders?: Record<string, string>;
  /** Omit to leave unchanged; pass null to delete the stored key. */
  apiKey?: string | null;
  /** How Jin shrinks an over-budget conversation: local trim, LLM summary, or auto. */
  providerCompactionMode?: "auto" | "trim" | "llm";
  /** Save the current provider as a named, reusable profile (deduped by name). */
  saveProviderProfile?: { id?: string; name: string };
  /** Delete a saved provider profile by id. */
  deleteProviderProfileId?: string;
  semanticScan?: boolean;
  temperature?: number;
  maxTokens?: number;
  /** Maximum parallel sub-agent workers for one implementation (0 = auto). */
  agentMaxWorkers?: number;
  /** Compress shell/test output through the RTK proxy before model context. */
  agentRtkCompression?: boolean;
  /** Startup smoke check mode for implementation verification. */
  agentSmokeTest?: "off" | "auto";
  /** Restricted execution (env whitelist + best-effort network isolation). */
  agentSandbox?: boolean;
  agentPixelDiffMode?: "off" | "warn" | "hard";
  agentPixelUpdateBaselines?: boolean;
  agentVisionVerify?: "auto" | "on" | "off";
  uiTaskNotifications?: boolean;
  agentMaxSteps?: number;
  agentRepairRounds?: number;
  agentCommandTimeoutSeconds?: number;
  agentScanTokenBudget?: number;
  agentL0InputStrategy?: L0InputStrategy;
  agentL0MaxAttempts?: number;
  agentScanEstimateNotice?: boolean;
  agentScanProgressTokens?: boolean;
  /** Patch one or more tier models (empty string clears back to main). */
  agentModelTiers?: Partial<ModelTierModels>;
  agentImplementationTokenBudget?: number;
  agentImplementationBudgetUsd?: number;
  uiFontScale?: number;
  /** Replace saved provider profiles wholesale (config import; keys never travel). */
  importProviderProfiles?: ProviderProfile[];
  /** Reset every setting to defaults; stored keys and identity are preserved. */
  resetDefaults?: boolean;
  userName?: string;
  userEmail?: string;
  reduceMotion?: boolean;
  /** Replace shortcut overrides wholesale (validated + de-conflicted). */
  keybindings?: KeybindingOverrides;
  updateAutoCheck?: boolean;
  updateFeedUrl?: string;
}

export type UpdateStatus =
  | "idle"
  | "checking"
  | "available"
  | "not-available"
  | "downloading"
  | "downloaded"
  | "error"
  | "disabled";

export type UpdateReason =
  | "development"
  | "no-feed"
  | "unsupported"
  | "module-missing"
  | "feed-unreachable"
  | null;

/** Cross-platform auto-update state. The feed is generic, so any static host works. */
export interface UpdateState {
  status: UpdateStatus;
  currentVersion: string;
  availableVersion: string | null;
  percent: number | null;
  bytesPerSecond: number | null;
  transferred: number | null;
  total: number | null;
  checkedAt: string | null;
  message: string | null;
  reason: UpdateReason;
  canCheck: boolean;
  canDownload: boolean;
  canInstall: boolean;
  feedUrl: string | null;
  /**
   * When the native updater is unavailable (dev build / unsupported module)
   * but a feed is reachable, the update is surfaced by fetching the feed
   * directly. This holds the installer URL the user opens to update manually.
   */
  downloadUrl: string | null;
  /** True when the state came from the direct-feed fallback rather than electron-updater. */
  manual: boolean;
}

export interface FileNode {
  name: string;
  /** Project-relative path. Directories use `/` separators and no trailing slash. */
  path: string;
  type: "file" | "directory";
  size?: number;
  extension?: string;
  children?: FileNode[];
}

export interface FileContent {
  path: string;
  content: string;
  language: string;
  size: number;
  truncated: boolean;
}

/** One changed path as reported by Git. */
export interface GitChange {
  path: string;
  /** Porcelain status letter: M, A, D, R, C, U, or ? for untracked. */
  status: string;
  staged: boolean;
}

export type GitErrorKind = "not-repo" | "git-missing" | "ownership" | "corrupt" | "error";

export interface GitStatus {
  isRepo: boolean;
  /** Why isRepo is false; null when it is a repo. Never collapse these. */
  errorKind: GitErrorKind | null;
  /** Repository top level; the project may be a subdirectory. */
  root: string;
  branch: string | null;
  detached: boolean;
  upstream: string | null;
  ahead: number;
  behind: number;
  clean: boolean;
  staged: GitChange[];
  unstaged: GitChange[];
  untracked: GitChange[];
  conflicted: GitChange[];
  remotes: string[];
  message: string | null;
}

/** One local or remote-tracking branch. Remote names keep their remote prefix. */
export interface GitBranch {
  name: string;
  current: boolean;
  remote: boolean;
}

export interface GitBranchList {
  current: string | null;
  detached: boolean;
  local: GitBranch[];
  remote: GitBranch[];
}

export type GitDirtyCheckoutAction = "carry" | "stash";

export interface GitCommit {
  hash: string;
  shortHash: string;
  subject: string;
  author: string;
  email: string;
  date: string;
  refs: string[];
}

export interface GitCommitDetail extends GitCommit {
  body: string;
  files: Array<{ status: string; path: string }>;
  patch: string;
  truncated: boolean;
}

export interface GitActionResult {
  status: GitStatus;
  message: string;
}

export type ScanPhase = "idle" | "scanning" | "ready" | "failed";

export interface ScanStatus {
  phase: ScanPhase;
  files: number;
  symbols: number;
  nodes: number;
  edges: number;
  message: string;
  updatedAt: string | null;
  /**
   * True when the last semantic pass left at least one node with a structural
   * (non-LLM) description, so the user can retry just those units.
   */
  semanticRetryPending: boolean;
  /** True when the user explicitly proceeded with an incomplete architecture. */
  architectureIncomplete?: boolean;
  /**
   * True once the initial architecture has been fully described by the model
   * and established. While false the project is still in its first scan and
   * chat / proposals are blocked until it completes.
   */
  firstScanComplete: boolean;
  /**
   * True only while the project root is genuinely empty (nothing but
   * Jin/VCS scaffolding): a brand-new project grows its architecture
   * from the first chat requirement, so scan entry points stay hidden.
   * Adding files and reopening clears it, restoring the scan-to-import
   * entry; an established architecture (nodes > 0) also re-enables
   * rescan regardless of this flag.
   */
  emptyProject?: boolean;
  /** Unified waiting model while scanning (stage + batch x/y + elapsed). */
  progress?: WaitProgress | null;
  /**
   * Architecture-vs-code drift verdict from the last structural scan
   * (batch B item 5). Present whenever drift is not fresh — including
   * minor, which used to be recorded silently. The banner offers an
   * incremental rescan of `scopeFiles`; that rescan still passes the
   * L0 hard gate, it only narrows which units are re-described.
   */
  drift?: ArchitectureDriftBanner | null;
}

/** Renderer-facing drift summary (full verdict stays in the session). */
export interface ArchitectureDriftBanner {
  severity: "minor" | "major" | "stale";
  recommendation: "incremental" | "full";
  warning: string;
  orphanedNodes: number;
  missingSymbols: number;
  uncoveredFiles: number;
  changedFiles: number;
  /** Incremental rescan scope: files/nodes/modules to revisit. */
  scopeFiles: string[];
  scopeNodeIds: string[];
  scopeModuleIds: string[];
}

export type LspAvailability = "available" | "missing" | "unknown";

export interface LspStatus {
  id: string;
  language: string;
  server: string;
  command: string;
  status: LspAvailability;
  installHint: string;
  detail: string;
  /** `path` means a system-installed server; `marketplace` means a VSIX download; `bundled` means shipped with the app. */
  source?: "path" | "marketplace" | "bundled";
  extensionId?: string;
  version?: string;
  /** File extensions covered by this server. */
  extensions?: string[];
  installedAt?: string;
}

/** One VS Code Marketplace extension row in Settings → Tools. */
export interface MarketplaceExtension {
  id: string;
  publisher: string;
  name: string;
  displayName: string;
  description: string;
  version: string;
  installs: number;
  rating: number;
  lastUpdated: string;
  iconUrl?: string;
  verified: boolean;
  installed: boolean;
  installedVersion?: string;
  /** Set after Jin detected a standalone language-server entry. */
  server?: string | null;
}

export interface MarketplaceSearchResult {
  total: number;
  extensions: MarketplaceExtension[];
}

export interface LspInstallResult {
  ok: boolean;
  message: string;
  extension: MarketplaceExtension | null;
  lsp: LspStatus[];
}

export interface McpServerConfig {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  transport?: "stdio" | "http" | "sse";
  disabled?: boolean;
  headers?: Record<string, string>;
  auth?: {
    type?: "oauth";
    authorizationUrl?: string;
    tokenUrl?: string;
    clientId?: string;
    scopes?: string[];
    redirectUri?: string;
  };
}

export interface McpResourceInfo {
  uri: string;
  name: string;
  description: string;
  mimeType: string;
}

export interface McpPromptInfo {
  name: string;
  description: string;
  arguments: Array<{ name: string; description: string; required: boolean }>;
}

export interface McpHealth {
  state: "unknown" | "healthy" | "degraded" | "down" | "unauthorized";
  lastOkAt: string | null;
  lastError: string | null;
  consecutiveFailures: number;
  nextRetryAt: string | null;
}

export type McpConfigScope = "user" | "project";

/** One import source advertised by `mcpImportSources`. */
export interface McpImportSourceInfo {
  id: "codex" | "opencode" | "claude" | "antigravity";
  label: string;
  path: string | null;
}

/** A server imported from a foreign config, ready to be committed to a layer. */
export interface McpImportedServer {
  name: string;
  config: McpServerConfig;
}

/** Result of an import / edit operation. */
export interface McpEditResult {
  ok: boolean;
  message: string;
  imported?: string[];
}

export interface McpServerInfo {
  name: string;
  transport: "stdio" | "http" | "sse";
  target: string;
  status: "configured" | "ready" | "error" | "disabled";
  tools: string[];
  error: string | null;
  /** resources/list snapshot (item 34); empty when unsupported/unrefreshed. */
  resources?: McpResourceInfo[];
  /** prompts/list snapshot (item 34). */
  prompts?: McpPromptInfo[];
  /** Initialize capability keys, e.g. ["prompts", "resources", "tools"]. */
  capabilities?: string[];
  health?: McpHealth;
  /** True when an OAuth token is stored for this server (value never leaves main). */
  oauthAuthorized?: boolean;
}

export interface SkillInfo {
  name: string;
  description: string;
  scope: "project" | "user";
  path: string;
  /** D35: from skill.json manifest when present. */
  version?: string | null;
  /** D35: Ed25519-signed bundle (unsigned still installs, default approval). */
  signed?: boolean;
}
export interface DevServerStateInfo {
  root: string;
  command: string | null;
  status: "stopped" | "starting" | "running" | "exited" | "error";
  pid: number | null;
  port: number | null;
  previewUrl: string | null;
  startedAt: string | null;
  exitCode: number | null;
  logs: string[];
}
export interface SkillInstallResultInfo {
  name: string;
  version: string | null;
  signed: boolean;
  verified: boolean;
  path: string;
  replacedVersion: string | null;
}

export interface McpCallResult {
  server: string;
  tool: string;
  isError: boolean;
  content: unknown;
  durationMs: number;
}

/** Result of probing the RTK CLI for the settings panel. */
export interface RtkStatus {
  installed: boolean;
  /** First line of `rtk --version`, when the probe succeeded. */
  version: string | null;
  /** Resolved binary path, when one was found. */
  path: string | null;
  /** `path` when RTK is on PATH, `managed` when it is Jin's own install. */
  source: "path" | "managed" | null;
}

export interface ToolsInfo {
  builtin: string[];
  skills: SkillInfo[];
  mcpServers: McpServerInfo[];
  /** Skipped invalid mcp.json entries / wrong shapes, for Settings display. */
  mcpWarnings?: string[];
  /** Corrupt LSP extension registry (installed.json), for Settings display. */
  lspWarnings?: string[];
  updatedAt: string;
}

export interface WalInfo {
  records: number;
  conflicts: WalConflict[];
  warnings: string[];
  lastRecordId: string | null;
  /** WAL damaged/fatal: read-only repair mode, no scan/chat/merge/append. */
  repairMode?: boolean;
}

/**
 * WAL decision outcomes. `count`/durations cover intent creation → first
 * approval (rejected turns excluded, non-monotonic clocks ignored).
 * `approvalRate` is approved / (approved + rejected) over every decision
 * in the ledger — rejected includes proposals superseded by a revision or
 * re-plan, so it measures review friction, not just user refusal.
 * `rollbackRate` is rolled_back / approved: the share of approved versions
 * later withdrawn after implementation. Null when the denominator is 0.
 */
export interface ApprovalMetrics {
  count: number;
  averageMs: number | null;
  medianMs: number | null;
  approved: number;
  rejected: number;
  approvalRate: number | null;
  rolledBack: number;
  rollbackRate: number | null;
}

/** Drift among versions whose latest implementation was checked. */
export interface DriftMetrics {
  implemented: number;
  drifted: number;
  rate: number | null;
}

/** Structural reuse guard results from each version's latest implementation. */
export interface ReuseMetrics {
  applicable: number;
  passed: number;
  skipped: number;
  failed: number;
  rate: number | null;
}

/** Local provider usage ledger. Cost is priced with the settings at call time. */
export interface UsageMetrics {
  calls: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  costUsd: number;
  /** Number of calls recorded while prompt/completion prices were configured. */
  pricedCalls: number;
  /** Prompt tokens served from provider prompt cache (subset of promptTokens). */
  cachedPromptTokens?: number;
  /** Prompt tokens written to provider prompt cache (subset of promptTokens). */
  cacheWriteTokens?: number;
  /** cachedPromptTokens / promptTokens, 0..1; null when no prompt tokens. */
  cacheHitRate?: number | null;
  /**
   * USD saved by cache reads vs the input rate, summed at record time.
   * Only counts calls recorded while a cache-read price was configured.
   */
  cacheSavingsUsd?: number;
}

/**
 * Live sandbox isolation state for the settings toggle: what a sandboxed
 * command would actually get on this machine. `degraded` = the toggle is
 * on but at least one axis fell back to "none" (fail-open), e.g. Windows
 * without a native helper — the UI must warn instead of showing bare ON.
 */
export interface SandboxStatusInfo {
  enabled: boolean;
  networkIsolation: string;
  filesystemIsolation: string;
  readIsolation: string;
  degraded: boolean;
  warning: string | null;
}

/** Redacted diagnostics bundle preview (same content export writes). */
export interface DiagnosticsPreview {
  fileName: string;
  /** Pretty-printed redacted JSON, exactly what export would save. */
  json: string;
  /** Top-level section names present in the bundle. */
  sections: string[];
  bytes: number;
}

/**
 * Delivery outcomes recorded locally since task-metrics instrumentation
 * landed (`.jin/cache/task-metrics.json`). Unlike approval/drift/reuse this
 * is NOT derivable from the WAL — failed/cancelled attempts and repair
 * rounds never reach the ledger — so a project with no event file reports
 * zeroes/nulls with `since: null`, never reconstructed history. Counts cover
 * only events recorded on this machine from `since` onwards.
 */
export interface DeliveryMetrics {
  /** Implementation attempts recorded (pass + fail + cancelled). */
  tasks: number;
  passed: number;
  failed: number;
  cancelled: number;
  /**
   * Share of completed attempts (pass + fail; cancelled excluded) that
   * passed acceptance with zero repair rounds. Null with no completed task.
   */
  firstPassRate: number | null;
  /** Numerator of firstPassRate: completed attempts passed with zero repair rounds. */
  firstPass: number;
  /** Denominator of firstPassRate: completed attempts (pass + fail). */
  completed: number;
  /** Mean provider tokens per implementation attempt. Null with no tasks. */
  averageTokensPerTask: number | null;
  /** Mean repair rounds per implementation attempt. Null with no tasks. */
  averageRepairRounds: number | null;
  /**
   * Model acceptance verdicts over recorded attempts: pass / (pass + fail).
   * Attempts where acceptance never ran ("none" — deterministic assertions
   * only, or the run died first) are excluded from both sides. Null when
   * no attempt produced a verdict.
   */
  acceptancePassed: number;
  acceptanceFailed: number;
  acceptanceRate: number | null;
  /** Review "request changes" revisions recorded. */
  requestChanges: number;
  /** Successful undo/rollback operations recorded. */
  undos: number;
  /** Scan runs recorded (complete + partial + failed/cancelled). */
  scans: number;
  scansPartial: number;
  /** Mean provider tokens per scan. Null with no scans. */
  averageScanTokens: number | null;
  /** ISO time of the first recorded event; null = nothing recorded yet. */
  since: string | null;
}

export const EMPTY_DELIVERY_METRICS: DeliveryMetrics = {
  tasks: 0,
  passed: 0,
  failed: 0,
  cancelled: 0,
  firstPassRate: null,
  firstPass: 0,
  completed: 0,
  averageTokensPerTask: null,
  averageRepairRounds: null,
  acceptancePassed: 0,
  acceptanceFailed: 0,
  acceptanceRate: null,
  requestChanges: 0,
  undos: 0,
  scans: 0,
  scansPartial: 0,
  averageScanTokens: null,
  since: null,
};

/** One metrics suggestion (batch B item 32). Suggestion only — never auto-applied. */
export interface MetricsInsight {
  id: string;
  kind: "model-selection" | "budget" | "delivery" | "insufficient-data";
  severity: "info" | "warn";
  message: string;
  /** Sample behind the conclusion. */
  sampleSize: number;
  /** Minimum sample the conclusion required. */
  minimumSample: number;
}

export interface MetricsInsights {
  suggestions: MetricsInsight[];
  sampleSizes: { completedTasks: number; scans: number; modelsWithMinSample: number };
  minimumSamples: { tasks: number; modelTasks: number; scans: number };
}

export interface ProjectMetrics {
  approval: ApprovalMetrics;
  drift: DriftMetrics;
  reuse: ReuseMetrics;
  usage: UsageMetrics;
  delivery: DeliveryMetrics;
  /** Closed-loop suggestions with sample sizes (item 32). */
  insights?: MetricsInsights;
}

export type AgentPhase = "idle" | "planning" | "answering" | "implementing" | "verifying" | "error";

export interface AgentStatus {
  phase: AgentPhase;
  message: string;
  versionId?: string;
  /**
   * True after Stop was pressed while the operation is still tearing down.
   * The phase stays at its working value until the operation settles, so the
   * UI can show a real "cancelling" state instead of only a toast.
   */
  cancelling?: boolean;
  /** Unified waiting model while working (stage + sub-progress + elapsed). */
  progress?: WaitProgress | null;
}

export type ChatRole = "user" | "assistant" | "system" | "tool";

export type ChatMessageKind = "text" | "proposal" | "implementation" | "scan" | "error";

/**
 * Which flow a chat turn ran: "change" drafts a proposal for review;
 * "readonly" is pure Q&A with read-only tools — no proposal, no WAL version.
 * Legacy messages have no mode and are change turns.
 */
export type ChatMode = "change" | "readonly";

/** Structured tool call event: one card per call, paired start/result. */
export interface ChatToolEvent {
  id: string;
  tool: string;
  worker?: string;
  status: "running" | "success" | "error";
  /** One-line argument preview for the collapsed card. */
  argsPreview: string;
  /** Redacted, capped JSON of full arguments (raw-record layer). */
  argsJson?: string;
  /** Redacted, capped result text (diff / terminal / hits / error). */
  resultText?: string;
  resultTruncated?: boolean;
  isError?: boolean;
  /** Human-readable error category key, e.g. scope/timeout/provider. */
  errorCategory?: string;
  startedAt: string;
  endedAt?: string;
  durationMs?: number;
}

export interface ChatMessage {
  id: string;
  role: ChatRole;
  kind: ChatMessageKind;
  content: string;
  /** Turn mode (new data; legacy messages lack it and mean "change"). */
  mode?: ChatMode;
  /** Structured tool events for this turn (new data; legacy messages lack it). */
  toolEvents?: ChatToolEvent[];
  /** Full reasoning text for this turn, capped, when available. */
  reasoning?: string;
  reasoningMs?: number;
  /** Images attached to the turn: project-relative paths or data URLs. */
  images?: string[];
  createdAt: string;
  proposalId?: string;
  details?: string;
  /**
   * Structured acceptance report (four gates / constraint intercepts /
   * landing ledger) for implementation outcomes. Legacy messages lack it
   * and degrade to the details text; a malformed field drops on load.
   */
  acceptanceReport?: AcceptanceReport;
  /** An inline affordance rendered inside the bubble (e.g. a scan retry action). */
  action?:
    | "retry-scan"
    | "use-partial-scan"
    | "retry-implementation"
    | "continue-implementation"
    | "reaccept-implementation"
    | "open-lsp-settings";
}

/** One visible tool call or error row inside the streaming activity feed. */
export interface ChatStreamActivity {
  id: string;
  tool: string;
  /** Compact argument/result preview, e.g. `read_file src/app.ts`. */
  detail: string;
  isError?: boolean;
  at: string;
}

/**
 * Transient token stream rendered under the chat history. It is never persisted:
 * the completed assistant message replaces it once the turn settles.
 */
export interface ChatStream {
  id: string;
  label: string;
  content: string;
  /** Accumulated model thinking/reasoning text, shown dimmed. */
  reasoning: string;
  phase: "thinking" | "responding";
  /** Tool calls and errors observed so far in this turn (open, OpenCode-style). */
  activity: ChatStreamActivity[];
  /** Structured paired tool events (cards); activity kept for legacy rows. */
  toolEvents?: ChatToolEvent[];
  reasoningStartedAt?: string;
  createdAt: string;
  versionId?: string;
  /** Per-worker draft sections; parallel workers never overwrite each other. */
  workerSections?: WorkerStreamSection[];
  /** Unified waiting model for this stream's operation. */
  progress?: WaitProgress | null;
}

export interface ReuseCandidate {
  path: string;
  symbol: string;
  score: number;
  reason: string;
  snippet: string;
}

export interface ReusePlan {
  query: string;
  summary: string;
  candidates: ReuseCandidate[];
  createdAt: string;
}

export interface ProposalView {
  /** The version id is also the proposal id. */
  id: string;
  intent: Intent;
  ops: ArchOp[];
  touches: Touch[];
  /** Reviewed snapshots, included so the renderer can draw the graph diff. */
  baseSnapshot: ArchSnapshot;
  targetSnapshot: ArchSnapshot;
  baseHash: string;
  targetHash: string;
  diffHash: string;
  diff: ArchDiff;
  risks: RiskHint[];
  /** Planner/normalize warnings (dropped ops, approval blockers); shown in review. */
  warnings: string[];
  reusePlan: ReusePlan | null;
  createdAt: string;
  status: "in_review" | "stale" | "approved" | "rejected";
  /** Scan syncs and imports are graph-only; drift amendments also trigger implementation. */
  architectureOnly: boolean;
  /**
   * Old-vs-new summary when this proposal replaced a previous one via
   * "request changes" / stale re-plan; shown at the top of review.
   */
  revisionDiff?: ProposalRevisionDiff;
  /** Why the proposal went stale: architecture moved, or in-scope code was hand-edited. */
  staleReason?: "architecture" | "code" | "conflicts";
  /** In-scope files whose content drifted from the proposal's code baseline. */
  driftedPaths?: string[];
  /**
   * Exact write whitelist approval grants (task files + op/touch/node-intent
   * files + auto test companions), computed by the same scope function the
   * implementation enforces — the review UI must not under-report it.
   */
  authorizedPaths: string[];
  /**
   * Pre-implementation cost estimate shown at review (batch B item 33):
   * token range, USD only when prices are known, over-budget flagged
   * before approval instead of discovered mid-run.
   */
  costEstimate?: {
    estimatedTokens: number;
    lowTokens: number;
    highTokens: number;
    estimatedCostUsd: number | null;
    priceKnown: boolean;
    overTokenBudget: boolean;
    overUsdBudget: boolean;
    basis: string[];
    summary: string;
  } | null;
  /** Version ordinal this proposal will take, from its base snapshot. */
  ordinal: number;
}

/** Read-only reconstruction of one WAL version, used by the history replay dialog. */
export interface VersionReplay {
  versionId: string;
  ordinal: number | null;
  status: VersionStatus;
  intent: Intent;
  decision: Decision | null;
  baseSnapshot: ArchSnapshot;
  targetSnapshot: ArchSnapshot;
  diff: ArchDiff;
  baseHash: string;
  targetHash: string;
  diffHash: string;
  /** True when this version's ops were applied to the live architecture fold. */
  applied: boolean;
  warnings: string[];
}

/**
 * Conversation context footprint, shown in the chat composer. `used`口径 is
 * the estimated conversation size (summary + history) against the same
 * compaction threshold the backend triggers on — not the last arbitrary
 * provider call, which jumped and reset to zero between calls.
 */
export interface ContextUsage {
  /** Last provider call's prompt tokens (diagnostic only, not the bar). */
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  model: string;
  updatedAt: string | null;
  /** Estimated tokens of summary + conversation history right now. */
  conversationTokens: number;
  /** Model context window the threshold was computed from. */
  contextWindow: number;
  /** Token budget at which compaction triggers (shared口径 with backend). */
  compactionThresholdTokens: number;
  /** How many times this conversation has been compacted. */
  compactionCount: number;
  /** A handoff summary of compacted turns is in effect. */
  compacted: boolean;
  /** History selection currently omits/clips older turns to fit the budget. */
  truncated: boolean;
}

export interface AppState {
  project: ProjectInfo | null;
  snapshot: ArchSnapshot | null;
  proposal: ProposalView | null;
  messages: ChatMessage[];
  settings: AppSettings;
  recentProjects: RecentProject[];
  scan: ScanStatus;
  lsp: LspStatus[];
  tools: ToolsInfo;
  wal: WalInfo;
  metrics: ProjectMetrics;
  context: ContextUsage;
  agent: AgentStatus;
  fold: {
    conflicts: WalConflict[];
    warnings: string[];
  } | null;
  /** Older chat messages trimmed by the history cap (0 = nothing trimmed). */
  chatTruncatedCount: number;
  /** Standing constraint rules + pending correction proposals for this project. */
  constraints: ConstraintState;
  /**
   * Live retrieval vectorizer. `degraded` means BGE embeddings are not in
   * use (model missing / unpulled LFS pointer / truncated / ONNX load
   * failure) and retrieval runs on feature-hash vectors — shown on the
   * settings data page instead of degrading silently.
   */
  /**
   * Emitted-state version this state is the base for (C batch 8 domain
   * patches). Absent on the no-project empty state and older payloads.
   */
  stateVersion?: number;
  rag: {
    vectorizer: "bge" | "feature-hash";
    degraded: boolean;
    reason: "missing" | "lfs-pointer" | "too-small" | "invalid-onnx" | "load-failed" | null;
  };
}

/**
 * On-demand architecture detail for one node (C batch 8): fetched when the
 * user selects a node instead of deriving everything from the full snapshot
 * on every render. `snapshotRecordId` lets the renderer cache per snapshot
 * revision and drop stale detail after the architecture moves.
 */
export interface ArchitectureNodeDetail {
  node: ArchNode;
  parent: ArchNode | null;
  children: ArchNode[];
  incoming: ArchEdge[];
  outgoing: ArchEdge[];
  intent: Intent | null;
  snapshotRecordId: string | null;
}

export type MenuAction =
  | "open-project"
  | "new-project"
  | "settings"
  | "scan"
  | "toggle-intents"
  | "toggle-chat"
  | "approve"
  | "reject"
  | "command-palette"
  | "about";

/**
 * Events originating from a project session carry the session's projectRoot
 * and a monotonic seq. The renderer drops expired events (seq at or below
 * the last applied one) and stream/chat-delete events belonging to a
 * different project than the one on screen, so a previous project's late
 * events can never paint over the current project after a switch. App-level
 * events (menu/update/error) carry neither field.
 */
export interface JinEventStamp {
  projectRoot?: string;
  seq?: number;
}

export type JinEvent =
  | ({ type: "state"; state: AppState; stateVersion?: number } & JinEventStamp)
  | ({ type: "agent"; status: AgentStatus; state: AppState; stateVersion?: number } & JinEventStamp)
  /**
   * Domain patch (C batch 8): only changed light domains ride along;
   * snapshot/proposal/messages changes always use the full "state" event,
   * so a renderer that ignores this type still sees structural changes.
   * `baseVersion` is the emitted-state version the patch diffs against; a
   * renderer not holding exactly that base must resync via getState().
   */
  | ({
      type: "state-patch";
      patch: Partial<AppState>;
      domains: string[];
      baseVersion: number;
      stateVersion: number;
    } & JinEventStamp)
  | ({ type: "stream"; stream: ChatStream | null } & JinEventStamp)
  | { type: "update"; update: UpdateState }
  | { type: "menu"; action: MenuAction; path?: string }
  | ({ type: "chat-delete"; messageId: string } & JinEventStamp)
  | { type: "error"; message: string };

/**
 * The only IPC surface between the renderer and the main process. Keep these
 * names stable: preload exposes them as the typed `window.jin` bridge.
 */
/** Item 7: PR/issue import preview (editable before confirm). */
export interface ImportPreviewInfo {
  previewId: string;
  kind: "issue" | "pull";
  owner: string;
  repo: string;
  number: number;
  url: string;
  author: string;
  state: string;
  labels: string[];
  title: string;
  goal: string;
  acceptance: string[];
  files: string[];
  source: string;
  hasToken: boolean;
}

export interface ImportConfirmDraft {
  title: string;
  goal: string;
  acceptance: string[];
  files: string[];
}

/** Item 8: git worktree task. */
export interface WorktreeInfo {
  path: string;
  branch: string | null;
  head: string | null;
  isMain: boolean;
  locked: boolean;
  dirty: boolean | null;
  taskTitle: string | null;
}

/** Item 30/38 reports are defined in their shared modules; re-exported here. */
export type { DocumentHealthReport } from "./document-health";
export type { ArchHealth, ArchHealthTrendPoint } from "./arch-health";
export type { ArchEditSet } from "./arch-edit";

/** Item 37: cross-project user profile views (no code content, ever). */
export interface UserProfileInfo {
  constraints: ConstraintRule[];
  preferences: Array<{
    id: string;
    text: string;
    status: "pending" | "confirmed";
    evidence: string;
    observations: number;
    updatedAt: string;
  }>;
  projects: Array<{
    root: string;
    name: string;
    shareCode: boolean;
    nodeCount: number;
    updatedAt: string;
  }>;
  corruptError: string | null;
}

export interface CrossProjectHit {
  projectRoot: string;
  projectName: string;
  nodeName: string;
  level: string;
  kind: string;
  responsibility: string;
  file?: string;
  score: number;
}

export const IPC_CHANNELS = {
  getState: "jin:get-state",
  openProject: "jin:open-project",
  createProject: "jin:create-project",
  closeProject: "jin:close-project",
  openNewWindow: "jin:open-new-window",
  exportDiagnostics: "jin:export-diagnostics",
  previewDiagnostics: "jin:preview-diagnostics",
  getSandboxStatus: "jin:get-sandbox-status",
  chooseProjectDirectory: "jin:choose-project-directory",
  refresh: "jin:refresh",
  scan: "jin:scan",
  retrySemantic: "jin:retry-semantic",
  acceptPartialScan: "jin:accept-partial-scan",
  amendArchitecture: "jin:amend-architecture",
  mergeIntent: "jin:merge-intent",
  sendMessage: "jin:send-message",
  approveProposal: "jin:approve-proposal",
  rejectProposal: "jin:reject-proposal",
  replanStaleProposal: "jin:replan-stale-proposal",
  requestProposalChanges: "jin:request-proposal-changes",
  proposeConstraint: "jin:propose-constraint",
  proposeInvariantTest: "jin:propose-invariant-test",
  approveConstraintProposal: "jin:approve-constraint-proposal",
  rejectConstraintProposal: "jin:reject-constraint-proposal",
  toggleConstraint: "jin:toggle-constraint",
  deleteConstraint: "jin:delete-constraint",
  addConstraintRule: "jin:add-constraint-rule",
  updateConstraintProposal: "jin:update-constraint-proposal",
  previewConstraintRule: "jin:preview-constraint-rule",
  clearProjectCache: "jin:clear-project-cache",
  toolAudit: "jin:tool-audit",
  retryImplementation: "jin:retry-implementation",
  reacceptImplementation: "jin:reaccept-implementation",
  replayVersion: "jin:replay-version",
  getArchitectureNode: "jin:get-architecture-node",
  cancelAgent: "jin:cancel-agent",
  getFileTree: "jin:get-file-tree",
  readFile: "jin:read-file",
  openInExternalEditor: "jin:open-in-external-editor",
  getSettings: "jin:get-settings",
  saveSettings: "jin:save-settings",
  getLlmLogPath: "jin:get-llm-log-path",
  openLlmLogFolder: "jin:open-llm-log-folder",
  getGlobalAgentsMd: "jin:get-global-agents-md",
  saveGlobalAgentsMd: "jin:save-global-agents-md",
  getTools: "jin:get-tools",
  refreshTools: "jin:refresh-tools",
  installSkill: "jin:install-skill",
  devServerState: "jin:dev-server-state",
  devServerStart: "jin:dev-server-start",
  devServerStop: "jin:dev-server-stop",
  mcpImportSources: "jin:mcp-import-sources",
  mcpReadImport: "jin:mcp-read-import",
  mcpImport: "jin:mcp-import",
  mcpUpsert: "jin:mcp-upsert",
  mcpRemove: "jin:mcp-remove",
  mcpToggle: "jin:mcp-toggle",
  mcpReadLayer: "jin:mcp-read-layer",
  rtkStatus: "jin:rtk-status",
  installRtk: "jin:install-rtk",
  searchExtensions: "jin:search-extensions",
  installLspExtension: "jin:install-lsp-extension",
  uninstallLspExtension: "jin:uninstall-lsp-extension",
  searchCode: "jin:search-code",
  listModels: "jin:list-models",
  mcpCall: "jin:mcp-call",
  importPreview: "jin:import-preview",
  importConfirm: "jin:import-confirm",
  githubTokenStatus: "jin:github-token-status",
  setGithubToken: "jin:set-github-token",
  worktreeList: "jin:worktree-list",
  worktreeCreateTask: "jin:worktree-create-task",
  worktreeRemove: "jin:worktree-remove",
  proposeArchitectureEdit: "jin:propose-architecture-edit",
  documentHealth: "jin:document-health",
  archHealth: "jin:arch-health",
  mcpResources: "jin:mcp-resources",
  mcpReadResource: "jin:mcp-read-resource",
  mcpPrompts: "jin:mcp-prompts",
  mcpGetPrompt: "jin:mcp-get-prompt",
  mcpOauthStart: "jin:mcp-oauth-start",
  mcpOauthComplete: "jin:mcp-oauth-complete",
  userProfile: "jin:user-profile",
  userConstraintAdd: "jin:user-constraint-add",
  userConstraintToggle: "jin:user-constraint-toggle",
  userConstraintDelete: "jin:user-constraint-delete",
  preferenceConfirm: "jin:preference-confirm",
  preferenceReject: "jin:preference-reject",
  crossProjectSearch: "jin:cross-project-search",
  crossProjectShareCode: "jin:cross-project-share-code",
  undoImplementation: "jin:undo-implementation",
  cancelVersion: "jin:cancel-version",
  deleteChatMessage: "jin:delete-chat-message",
  gitStatus: "jin:git-status",
  gitInit: "jin:git-init",
  removeRecentProject: "jin:remove-recent-project",
  gitBranches: "jin:git-branches",
  gitCheckout: "jin:git-checkout",
  gitLog: "jin:git-log",
  gitShow: "jin:git-show",
  gitStage: "jin:git-stage",
  gitUnstage: "jin:git-unstage",
  gitCommit: "jin:git-commit",
  gitPush: "jin:git-push",
  gitPull: "jin:git-pull",
  gitFetch: "jin:git-fetch",
  installMergeDriver: "jin:install-merge-driver",
  mergeInstructions: "jin:merge-instructions",
  getUpdateState: "jin:get-update-state",
  checkForUpdates: "jin:check-for-updates",
  downloadUpdate: "jin:download-update",
  installUpdate: "jin:install-update",
  event: "jin:event",
} as const;

/** A rule draft from the settings constraint library (id/enabled assigned by main). */
/** Optional target binding for an invariant property draft. */
export interface InvariantTargetDraft {
  /** Project-relative module path, e.g. "src/codec.mjs". */
  modulePath: string;
  /** Named export under test; omit for the default export. */
  exportName?: string;
  /** Inverse export for round-trip invariants. */
  secondaryExportName?: string;
}

export type ConstraintRuleDraft =
  | { kind: "forbidden-import"; name: string; from: string; to: string }
  | { kind: "forbidden-pattern"; name: string; pattern: string; paths?: string[] }
  | { kind: "command"; name: string; command: string; expectExitCode?: number };

export interface ConstraintPreview {
  /** Current-code hits for scan-based rules; null for command rules (never executed in preview). */
  hits: number | null;
  detail: string;
  truncated: boolean;
}

export interface ToolAuditEntry {
  at: string;
  command: string;
  cwd: string;
  rejected?: string;
  rtkCommand?: string;
}

export interface JinBridge {
  getState(): Promise<AppState>;
  openProject(path?: string): Promise<AppState>;
  /** D15: absolute path of a dropped File (sandboxed preload webUtils). */
  getPathForFile(file: File): string;
  createProject(): Promise<AppState>;
  closeProject(): Promise<AppState>;
  /** Open another window with its own parallel project session (batch 18). */
  openNewWindow(): Promise<void>;
  /** Export a redacted diagnostics bundle; returns the saved path or null. */
  exportDiagnostics(): Promise<string | null>;
  /** Preview the exact redacted bundle export would write, without saving. */
  previewDiagnostics(): Promise<DiagnosticsPreview>;
  /** Live sandbox isolation levels for this machine/project (fail-open signal). */
  getSandboxStatus(): Promise<SandboxStatusInfo>;
  chooseProjectDirectory(): Promise<string | null>;
  refresh(): Promise<AppState>;
  scan(options?: { incremental?: boolean }): Promise<AppState>;
  /** Re-run the LLM description over units the last semantic pass could not refine. */
  retrySemantic(): Promise<AppState>;
  /** Explicitly proceed with an incomplete architecture (still marked incomplete). */
  acceptPartialScan(): Promise<AppState>;
  /** Draft an architecture and code repair for a version whose implementation drifted. */
  amendArchitecture(versionId: string): Promise<AppState>;
  /** Draft a merge intent for versions the fold skipped after a Git merge. */
  mergeIntent(): Promise<AppState>;
  sendMessage(text: string, images?: string[], mode?: ChatMode): Promise<AppState>;
  approveProposal(id: string, note?: string): Promise<AppState>;
  rejectProposal(id: string, note?: string): Promise<AppState>;
  /**
   * One-click re-plan of a stale proposal: the original plan structure goes
   * back into the planner prompt and a fresh proposal replaces the stale one
   * (recorded rejected/superseded in the WAL) instead of reject-and-restart.
   */
  replanStaleProposal(id: string, note?: string): Promise<AppState>;
  /**
   * Review "request changes": revise the pending proposal incrementally
   * from its original plan structure + the user's feedback. The original
   * stays in review until a revised proposal exists (then it is recorded
   * rejected/superseded in the WAL); failure keeps the original.
   */
  requestProposalChanges(id: string, feedback: string): Promise<AppState>;
  /**
   * Distill a correction into a pending constraint proposal. The draft is
   * never enforced until approveConstraintProposal; drafting failure is an
   * explicit error, never an invented rule.
   */
  proposeConstraint(correctionText: string, source?: string): Promise<AppState>;
  /**
   * Draft a property-test template for an invariant description as a pending
   * constraint proposal (command rule + file draft). Nothing is written to
   * the project until the user approves the proposal; approval writes the
   * template file and enables the command rule that runs it.
   */
  proposeInvariantTest(invariantText: string, target?: InvariantTargetDraft): Promise<AppState>;
  approveConstraintProposal(id: string): Promise<AppState>;
  rejectConstraintProposal(id: string): Promise<AppState>;
  toggleConstraint(id: string, enabled: boolean, reason?: string): Promise<AppState>;
  deleteConstraint(id: string): Promise<AppState>;
  /** Manually add a standing rule from the settings library; enabled immediately, audited. */
  addConstraintRule(draft: ConstraintRuleDraft): Promise<AppState>;
  /** Edit a pending proposal's rule before approval (改后再批). */
  updateConstraintProposal(id: string, draft: ConstraintRuleDraft): Promise<AppState>;
  /** Dry-run a draft rule against current code without enabling or executing it. */
  previewConstraintRule(draft: ConstraintRuleDraft): Promise<ConstraintPreview>;
  /** Delete all rebuildable cache (index.db, checkpoint/manifest, metrics/usage); WAL, constraints and chat untouched. */
  clearProjectCache(): Promise<{ removed: string[] }>;
  /** Recent shell tool-call audit rows (.jin/cache/shell-audit.jsonl), newest first. */
  toolAudit(limit?: number): Promise<ToolAuditEntry[]>;
  retryImplementation(versionId?: string): Promise<AppState>;
  /**
   * Re-run only the acceptance review against staged edits retained after
   * the acceptance call itself failed; does not re-run the implementation.
   */
  reacceptImplementation(versionId?: string): Promise<AppState>;
  /** Read-only reconstruction of one historical version from the WAL. */
  replayVersion(versionId: string): Promise<VersionReplay>;
  /** On-demand detail for one architecture node; null when unknown/no project. */
  getArchitectureNode(nodeId: string): Promise<ArchitectureNodeDetail | null>;
  cancelAgent(): Promise<void>;
  getFileTree(): Promise<FileNode>;
  readFile(path: string): Promise<FileContent>;
  openInExternalEditor(path: string): Promise<void>;
  getSettings(): Promise<AppSettings>;
  saveSettings(patch: SettingsPatch): Promise<AppSettings>;
  /** Absolute path of today's LLM diagnostics log file (JSONL). */
  getLlmLogPath(): Promise<string>;
  /** Reveal the LLM diagnostics log folder in the OS file manager. */
  openLlmLogFolder(): Promise<void>;
  /** Global AGENTS.md rules file (userData) content and absolute path. */
  getGlobalAgentsMd(): Promise<{ content: string; path: string }>;
  /** Overwrite the global AGENTS.md rules file. */
  saveGlobalAgentsMd(content: string): Promise<{ path: string }>;
  getTools(): Promise<ToolsInfo>;
  refreshTools(): Promise<ToolsInfo>;
  /** D35: install/update a skill bundle (dialog when path omitted). */
  installSkill(path?: string): Promise<SkillInstallResultInfo | null>;
  devServerState(): Promise<DevServerStateInfo | null>;
  devServerStart(command?: string): Promise<DevServerStateInfo | null>;
  devServerStop(): Promise<DevServerStateInfo | null>;
  /** The foreign MCP config files Jin can import from. */
  mcpImportSources(): Promise<McpImportSourceInfo[]>;
  /** Read one import source's servers (preview, no write). */
  mcpReadImport(source: McpImportSourceInfo["id"]): Promise<McpImportedServer[]>;
  /** Import selected servers (or all) into a config layer. */
  mcpImport(
    source: McpImportSourceInfo["id"],
    scope: McpConfigScope,
    names?: string[],
  ): Promise<McpEditResult>;
  /** Create or update one server in a config layer. */
  mcpUpsert(scope: McpConfigScope, name: string, config: McpServerConfig): Promise<McpEditResult>;
  /** Remove one server from a config layer. */
  mcpRemove(scope: McpConfigScope, name: string): Promise<McpEditResult>;
  /** Toggle the `disabled` flag on one server in a config layer. */
  mcpToggle(scope: McpConfigScope, name: string, disabled: boolean): Promise<McpEditResult>;
  /** Read one config layer as editable records. */
  mcpReadLayer(scope: McpConfigScope): Promise<Array<{ name: string; config: McpServerConfig }>>;
  /** Probe the RTK CLI so settings can show whether compression will work. */
  rtkStatus(): Promise<RtkStatus>;
  /** Download and install the latest RTK release into Jin's user-data dir. */
  installRtk(): Promise<RtkStatus>;
  searchExtensions(query: string, limit?: number): Promise<MarketplaceSearchResult>;
  installLspExtension(id: string): Promise<LspInstallResult>;
  uninstallLspExtension(id: string): Promise<LspInstallResult>;
  searchCode(query: string, limit?: number): Promise<ReuseCandidate[]>;
  /** Fetch model ids and capability hints from the configured provider. */
  listModels(request: ProviderModelRequest): Promise<ProviderModelCatalog>;
  mcpCall(server: string, tool: string, args?: Record<string, unknown>): Promise<McpCallResult>;
  importPreview(ref: string): Promise<ImportPreviewInfo>;
  importConfirm(previewId: string, draft: ImportConfirmDraft): Promise<AppState>;
  githubTokenStatus(): Promise<{ hasToken: boolean }>;
  setGithubToken(token: string | null): Promise<{ hasToken: boolean }>;
  worktreeList(): Promise<WorktreeInfo[]>;
  worktreeCreateTask(title: string): Promise<WorktreeInfo>;
  worktreeRemove(path: string, force?: boolean): Promise<WorktreeInfo[]>;
  proposeArchitectureEdit(edits: ArchEditSet): Promise<AppState>;
  documentHealth(): Promise<DocumentHealthReport>;
  archHealth(): Promise<{
    health: ArchHealth;
    trend: ArchHealthTrendPoint[];
    warning: string | null;
  }>;
  mcpResources(server: string): Promise<McpResourceInfo[]>;
  mcpReadResource(server: string, uri: string): Promise<unknown>;
  mcpPrompts(server: string): Promise<McpPromptInfo[]>;
  mcpGetPrompt(server: string, name: string, args?: Record<string, string>): Promise<unknown>;
  mcpOauthStart(server: string): Promise<{ authorizationUrl: string; redirectUri: string }>;
  mcpOauthComplete(server: string, callbackUrl: string): Promise<ToolsInfo>;
  userProfile(): Promise<UserProfileInfo>;
  userConstraintAdd(draft: ConstraintRuleDraft): Promise<UserProfileInfo>;
  userConstraintToggle(id: string, enabled: boolean): Promise<UserProfileInfo>;
  userConstraintDelete(id: string): Promise<UserProfileInfo>;
  preferenceConfirm(id: string): Promise<UserProfileInfo>;
  preferenceReject(id: string): Promise<UserProfileInfo>;
  crossProjectSearch(query: string): Promise<CrossProjectHit[]>;
  crossProjectShareCode(root: string, shareCode: boolean): Promise<UserProfileInfo>;
  undoImplementation(versionId?: string): Promise<AppState>;
  /** Cancel a pending-implementation version or roll back an implemented one. */
  cancelVersion(versionId: string): Promise<AppState>;
  /**
   * Recall a chat message: drop it from the visible history and rewind the
   * planner conversation to the turn before it. No version or WAL is touched.
   */
  deleteChatMessage(id: string): Promise<AppState>;
  gitStatus(): Promise<GitStatus>;
  gitInit(): Promise<GitActionResult>;
  removeRecentProject(path: string): Promise<AppState>;
  gitBranches(): Promise<GitBranchList>;
  /** Switch branches; remote names create a local tracking branch on first use. */
  gitCheckout(
    name: string,
    create?: boolean,
    dirtyAction?: GitDirtyCheckoutAction,
  ): Promise<GitActionResult>;
  gitLog(limit?: number): Promise<GitCommit[]>;
  gitShow(hash: string): Promise<GitCommitDetail>;
  gitStage(paths?: string[]): Promise<GitActionResult>;
  gitUnstage(paths?: string[]): Promise<GitActionResult>;
  gitCommit(message: string): Promise<GitActionResult>;
  gitPush(): Promise<GitActionResult>;
  gitPull(): Promise<GitActionResult>;
  gitFetch(): Promise<GitActionResult>;
  installMergeDriver(): Promise<{ ok: boolean; message: string }>;
  mergeInstructions(): Promise<string>;
  getUpdateState(): Promise<UpdateState>;
  checkForUpdates(): Promise<UpdateState>;
  downloadUpdate(): Promise<UpdateState>;
  installUpdate(): Promise<void>;
  onEvent(listener: (event: JinEvent) => void): () => void;
}

/** Serializable node helper used by the renderer without importing the model. */
export type RendererNodeChange = NodeChange;

/** Re-export a few model types that renderer components use frequently. */
export type { ArchNode, ArchOp, ArchSnapshot, Decision, FoldResult, Intent, VersionStatus };
