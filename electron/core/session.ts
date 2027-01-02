import { execFileSync } from "node:child_process";
import { canonicalExistingPath } from "./canonical-path";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  watch,
  writeFileSync,
  type FSWatcher,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, extname, join, resolve, sep } from "node:path";
import type { ArchDiff, RiskHint } from "../../shared/arch/diff";
import { hasFailedDrift, latestImplementation } from "../../shared/arch/conformance";
import { translate, type MessageKey, type TranslationParams } from "../../shared/i18n";
import { isProviderConfigured } from "../../shared/provider";
import type {
  ArchNode,
  ArchNodeDraft,
  ArchOp,
  ArchSnapshot,
  Actor,
  Decision,
  ImplementationCheck,
  ImplementationRecord,
  Intent,
  IntentTask,
  Touch,
  VersionState,
  WalRecord,
  WalConflict,
} from "../../shared/ledger/types";
import type {
  AgentStatus,
  AppState,
  ChatMessage,
  ChatMode,
  ChatStream,
  ChatStreamActivity,
  ContextUsage,
  FileContent,
  FileNode,
  JinEvent,
  LspStatus,
  ProjectInfo,
  ProposalView,
  ReuseCandidate,
  ReusePlan,
  ScanStatus,
  ToolsInfo,
  VersionReplay,
  WalInfo,
  AppSettings,
  ArchitectureDriftBanner,
  ArchitectureNodeDetail,
  ConstraintPreview,
  ConstraintRuleDraft,
  ToolAuditEntry,
} from "../../shared/ipc";
import {
  diffAppState,
  fingerprintAppState,
  type AppStateFingerprints,
} from "../../shared/state-patch";
import { commitFileTransaction, type StagedFileEdit } from "./agent/file-transaction";
import {
  acceptanceCriteria,
  hasAcceptance,
  implementationVerified,
  repairFeedbackFromChecks,
  reviewProposalAcceptance,
  skippedChecks,
} from "./agent/acceptance";
import {
  describeConstraintRule,
  intentAssertions,
  intentBrowserAssertions,
  type ConstraintAudit,
  type ConstraintFileDraft,
  type ConstraintProposal,
  type ConstraintRule,
} from "../../shared/constraints";
import {
  constraintAlreadyKnown,
  constraintState,
  loadConstraints,
  mutateConstraints,
  validateRuleForProject,
} from "./constraints/store";
import {
  evaluateAssertions,
  evaluateConstraints,
  previewConstraintRule,
  scanWorkspaceFiles,
} from "./constraints/evaluate";
import { draftConstraintRule, heuristicConstraintDraft } from "./constraints/propose";
import { draftInvariantTest, type InvariantTarget } from "./constraints/invariant";
import {
  applyIntent,
  hashEdgeForWrite,
  hashNodeForWrite,
  applyTouch,
  cloneSnapshot,
  diffHashForChanges,
  emptySnapshot,
  hashSnapshot,
} from "./arch/snapshot";
import { hashValue } from "./hash/canonical";
import { diffSnapshots, riskHints } from "./arch/diff";
import { previewOps } from "./arch/preview";
import { openJinIndex, type JinIndex } from "./db/jin-index";
import { buildFileTree, readProjectFile, resolveProjectFile } from "./files/tree";
import { ulid } from "./ids/ulid";
import { detectLanguageServers, languageServerSpecFor } from "./lsp/registry";
import { LspClient } from "./lsp/client";
import { collectDiagnosticsForFiles, collectLspFacts } from "./lsp/facts";
import { diagnosticGate } from "./lsp/semantic";
import { LspMarketplace } from "./lsp/marketplace";
import { LspStore } from "./lsp/store";
import type { LspFacts } from "./lsp/client";
import { planWithProvider } from "./agent/llm-planner";
import { normalizePlan, planApprovalBlockers } from "./agent/normalize-plan";
import type { PlanDraft } from "./agent/plan-types";
import { clipPreview, logLlm } from "./log/llm-log";
import { readProjectAgentsMd } from "./rules/agents-md";
import { createCheckpoint, restoreCheckpoint } from "./agent/checkpoint";
import {
  ProviderError,
  type ProviderConfig,
  type ProviderTokenUsage,
  consumeToolsUnsupportedHint,
} from "./agent/provider";
import { ensureConfigWithWarnings, walPath, cachePath, type JinConfig } from "./project/config";
import { isEmptyProjectRoot } from "./project/init";
import { backupCorruptFile } from "./corrupt-backup";
import { loadHooksState } from "./agent/hooks";
import type { ArchProgressState } from "./scan/arch-progress";
import { SessionCacheService } from "./session/cache-service";
import { loadWal, appendRecord, appendRecords } from "./wal/io";
import { foldWal } from "./wal/fold";
import { replayVersion as replayWalVersion } from "./wal/replay";
import { FATAL_WAL_CONFLICTS, planMerge } from "./wal/merge-intent";
import { walHeads } from "./wal/heads";
import {
  makeConstraintRecord,
  makeDecisionRecord,
  makeImplementationRecord,
  makeIntentRecord,
  makeOpRecord,
  makeTouchRecord,
  type RecordBase,
} from "./wal/record";
import { HlcClock, formatHlc } from "./time/hlc";
import { RagService, RagStore } from "./rag/rag";
import { createRagClient, inProcessRagClient, type RagClient } from "./worker/rag-worker";
import { evaluateReuse } from "./rag/reuse-guard";
import { UsageLedger, type UsageSource } from "./metrics/usage";
import { computeProjectMetrics } from "./metrics/metrics";
import { TaskMetricsLedger, type TaskMetricEventInput } from "./metrics/task-metrics";
import { EMPTY_DELIVERY_METRICS } from "../../shared/ipc";
import {
  architectureSummary,
  normalizeProjectPath,
  runEkoCoder,
  TOOL_HIERARCHY_RULES,
} from "./agent/eko-runtime";
import {
  formatFacetIntents,
  implementationScopePaths,
  implementationTaskPaths,
  independentImplementationTasks,
  intentsForScope,
} from "./agent/implementation-scope";
import { formatMissingToolchains, missingToolchains } from "./agent/toolchain";
import {
  createImplementationWorkspace,
  disposeImplementationWorkspace,
  assertIntegrationBaselines,
  withProjectWriteLock,
} from "./agent/workspace";
import { applyUnifiedPatchFile, parseUnifiedPatch } from "./agent/patch";
import {
  formatFailureEvidence,
  formatRepairHistoryEntry,
  frontendEvidenceCheck,
  frontendEvidenceWaiver,
  frontendPaths,
  uiTasksMissingAssertions,
  ImplementationPipelineError,
  materializeStagedEdits,
  runVerificationPipeline,
  toRetainedEdits,
  type ImplementationFailureStage,
  type RetainedImplementation,
} from "./agent/implementation-pipeline";
import {
  OperationRegistry,
  abortError,
  type OperationHandle,
  type OperationKind,
} from "./agent/operation";
import { SkillManager } from "./skills/manager";
import { McpManager } from "./mcp/manager";
import { mcpOAuthSecretName, oauthOrigin } from "./mcp/oauth";
import { diffScanToOps, scanNodeIntents } from "./scan/import";
import type { ScanResult } from "./scan/scanner";
import { listSourceFilesInWorker, scanProjectInWorker } from "./worker/scan-worker";
import { readScanManifest, writeScanManifest } from "./scan/manifest";
import { assessArchitectureDrift, type ArchitectureDrift } from "./scan/drift";
import { TokenBudget, TokenBudgetExceededError } from "./agent/token-budget";
import {
  modelRoutingConfigured,
  normalizeModelTiers,
  resolvePhaseModel,
  type PhaseModelResolution,
} from "./agent/phase-routing";
import type { RoutedTaskKind } from "./agent/model-router";
import {
  BurnTracker,
  estimateImplementationCost,
  type ImplementationCostEstimate,
} from "./agent/cost-estimate";
import {
  changedLineNumbers,
  coverageGateCheck,
  evaluateCoverageGate,
  loadCoverageArtifact,
} from "./verify/coverage-gate";
import { estimateArchitectureDesign, runArchitectureDesignAgent } from "./scan/arch-agent";
import {
  gitState,
  loadJinVerifyConfig,
  runProjectChecks,
  verifyArchitecture,
} from "./verify/verify";
import { runSmokeCheck } from "./verify/smoke";
import { runFrontendVerify } from "./verify/frontend-verify";
import { withOneShotPixelUpdate } from "./verify/pixel-baseline";
import { createProviderVisionJudge } from "./verify/vision-judge";
import { presetFor } from "../../shared/model-presets";
import { installMergeDriver, mergeInstructions } from "./git/merge-driver";
import type { SettingsStore } from "./settings/app-settings";
import {
  compactionThreshold,
  estimateMessagesTokens,
  estimateTokens,
  clipSummary,
  shouldCompact,
  splitForCompaction,
  summarizeConversation,
  summaryPrompt,
  trimConversation,
  chooseCompaction,
  mergeSummaries,
  implementationContextBlock,
  type CompactableMessage,
  type CompactionPolicy,
} from "./session/compaction";
import {
  buildRejectedContext,
  buildReplanContext,
  buildRevisionContext,
  captureCodeBaseline,
  codeDriftPaths,
  parseProposalFileDetailed,
  restoreDecision,
  serializeProposalFile,
  type CodeBaseline,
  type ProposalStaleReason,
} from "./session/proposal-store";
import { compactionThresholdTokens, selectHistoryWithinBudget } from "../../shared/context-budget";
import { trimChatMessages } from "../../shared/chat";
import {
  buildAcceptanceReport,
  sanitizeAcceptanceReport,
  type AcceptanceReport,
} from "../../shared/acceptance-report";
import {
  advanceWaitProgress,
  renderWorkerSections,
  upsertWorkerSection,
  type WaitStage,
  type WorkerStreamSection,
} from "../../shared/wait-progress";
import { mentionContext, migrateMessageImages, prepareChatImages } from "./session/chat-input";
import {
  applyToolActivity,
  capReasoning,
  finalizeToolEvents,
  redactSecrets,
  sanitizeToolEvents,
  type ToolActivityInput,
} from "./chat/tool-events";
import { StatePushCoalescer } from "./session/state-push";
import {
  loadRetained,
  prepareRetainedForPersist,
  pruneRetained,
  retainedPath,
  writeRetained,
  type RetainedDropReason,
} from "./session/retained-store";
import {
  checkpointsPath,
  loadCheckpoints,
  pruneCheckpoints,
  writeCheckpoints,
  type CheckpointDropReason,
} from "./session/checkpoint-store";
import { diffProposalRevision, type ProposalRevisionDiff } from "../../shared/plan-revision-diff";
import {
  describeArchEdits,
  parseArchEditSet,
  validateArchEdits,
  type ArchEditSet,
} from "../../shared/arch-edit";
import {
  archHealthTrend,
  computeArchHealth,
  type ArchHealth,
  type ArchHealthTrendPoint,
} from "../../shared/arch-health";
import { collectGitChurn } from "./metrics/arch-health";
import { binaryDocumentKind, extractBinaryDocument } from "./documents/extract";
import {
  buildDocumentHealth,
  parseGlossary,
  type DocumentFacts,
  type DocumentHealthReport,
} from "./documents/checks";
import { safeRepoPath, type IntentDraft } from "./git/import";
import { stableIds } from "./ids/stable";
import {
  preferencePromptBlock,
  type CrossProjectHit,
  type LearnedPreference,
  type UserProfileStore,
} from "./user-profile/profile";

import {
  committedCancellationKey,
  emptyAgentStatus,
  emptyScanStatus,
  latestHlc,
  nowIso,
  parseChatCache,
  stoppedMessage,
  streamingPreview,
  unique,
  type ChatCache,
} from "./session/session-helpers";
import {
  assembleFileContext,
  diagnosticsBlock,
  symbolWindowContent,
  symbolsByPath,
} from "./session/context-helpers";

export {
  committedCancellationKey,
  parseChatCache,
  stoppedMessage,
  streamingPreview,
  type ChatCache,
} from "./session/session-helpers";

const CHAT_FILE = "chat.json";
const PROPOSAL_FILE = "proposal.json";
const MAX_EDIT_BYTES = 2 * 1024 * 1024;

export interface SessionDeps {
  settings: SettingsStore;
  recentProjects: () => import("../../shared/ipc").RecentProject[];
  emit: (event: JinEvent) => void;
  /** Global AGENTS.md rules content, read fresh per turn. */
  globalRules?: () => string;
  /** Cross-project user profile (item 37): user constraints/preferences/index. */
  userProfile?: UserProfileStore;
  /** Shared app-level VS Code Marketplace store, when available. */
  marketplace?: LspMarketplace;
  /**
   * Architecture design runner. Defaults to the agent-driven designer; inject a
   * deterministic one in tests to avoid the real LLM/Eko runtime.
   */
  designArchitecture?: (
    input: import("./scan/arch-agent").ArchitectureDesignInput,
  ) => Promise<import("./scan/arch-agent").ArchitectureDesignResult>;
}

interface InternalProposal {
  id: string;
  intent: Intent;
  ops: ArchOp[];
  touches: Touch[];
  baseSnapshot: ArchSnapshot;
  targetSnapshot: ArchSnapshot;
  baseHash: string;
  targetHash: string;
  diffHash: string;
  diff: ArchDiff;
  risks: RiskHint[];
  reusePlan: ReusePlan | null;
  createdAt: string;
  status: "in_review" | "stale" | "approved" | "rejected";
  /**
   * Normalize/planner warnings for this proposal (dropped ops, blocking
   * scope/acceptance problems). ProposalView does not expose them yet, so
   * they currently reach the user only via the proposal chat message.
   */
  warnings?: string[];
  opRecordIds?: string[];
  /** Scan syncs and imports are graph-only; drift amendments also trigger implementation. */
  architectureOnly?: boolean;
  /**
   * Hashes of every in-scope source file at proposal creation. Approving
   * re-hashes them: hand edits during review mark the proposal stale
   * instead of silently implementing against new code. Absent for
   * architecture-only proposals (nothing implements) and legacy restores.
   */
  codeBaseline?: CodeBaseline;
  /** Why the proposal went stale, when it has. */
  staleReason?: ProposalStaleReason;
  /** In-scope files that drifted from codeBaseline, when staleReason is code. */
  driftedPaths?: string[];
  /** Original user request that produced this proposal (re-plan context). */
  originalRequest?: string;
  /**
   * Old-vs-new summary when this proposal replaced a previous one via
   * "request changes" / stale re-plan, so review shows what moved instead
   * of forcing a full re-read. Persisted with the proposal.
   */
  revisionDiff?: ProposalRevisionDiff;
}

export class ProjectSession {
  readonly root: string;
  readonly config: JinConfig;
  private readonly deps: SessionDeps;
  private readonly index: JinIndex;
  private records: WalRecord[] = [];
  private snapshot: ArchSnapshot = emptySnapshot();
  private conflicts: WalConflict[] = [];
  private warnings: string[] = [];
  /**
   * WAL damaged (parse errors) or structurally fatal (duplicate-id /
   * missing-parent / cycle): read-only repair mode. No scan, chat, merge,
   * or append may run — appending orphan records after bad lines or
   * rescanning as an "empty project" burns tokens and pollutes the ledger.
   */
  private walRepair: { details: string[]; unknownType: boolean } | null = null;
  private walRepairAnnounced = false;
  private cacheServiceInstance: SessionCacheService | null = null;
  /** Persist-failure warnings already announced (per cache file). */
  private persistFailureNotices = new Set<string>();
  /** LSP ids already prompted about this session (install-or-skip, once each). */
  private readonly announcedMissingLsp = new Set<string>();
  /** Dedup for corrupt-store warnings (constraints/usage). */
  private readonly storeWarningNotices = new Set<string>();
  /** Config values replaced with defaults at open (announced in chat). */
  private configWarnings: string[] = [];
  /**
   * chat.json was corrupt and its backup failed: the file on disk is the
   * only copy, so persistChat must never overwrite it this session.
   */
  private chatPersistBlocked = false;
  /**
   * proposal.json was corrupt/old-format: preserved + announced, and
   * persistProposal must not overwrite or delete it until the user acts.
   */
  private proposalPersistBlocked = false;
  private proposal: InternalProposal | null = null;
  private messages: ChatMessage[] = [];
  private scanStatus: ScanStatus;
  private lsp: LspStatus[] = [];
  private lspStore: LspStore;
  private lastLspFacts: LspFacts | null = null;
  private scanResult: ScanResult | null = null;
  /** Manifest from before the latest refresh (document outline diff base). */
  private previousManifest: ScanResult["manifest"] | null = null;
  private archHealthCache: {
    key: string;
    value: { health: ArchHealth; trend: ArchHealthTrendPoint[]; warning: string | null };
  } | null = null;
  /** Latest architecture-vs-code drift verdict from the structural scan. */
  private lastArchitectureDrift: ArchitectureDrift | null = null;
  private rag: RagClient;
  private readonly skills: SkillManager;
  /** Exposed to the IPC layer so Settings can edit/import MCP server config. */
  readonly mcp: McpManager;
  private readonly marketplace: LspMarketplace;
  private readonly usage: UsageLedger;
  /** Local delivery-event ledger (attempts/scans/undos) for metrics. */
  private readonly taskMetrics: TaskMetricsLedger;
  private tools: ToolsInfo;
  private agentStatus: AgentStatus;
  /** Last provider call's usage; diagnostic only — the context bar口径 is
   * the estimated conversation size computed in getState(). */
  private lastContext: Pick<
    ContextUsage,
    "promptTokens" | "completionTokens" | "totalTokens" | "model" | "updatedAt"
  > = {
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    model: "",
    updatedAt: null,
  };
  /** Short-TTL cache so getState() does not re-hash scope files every emit. */
  private codeDriftCache: { proposalId: string; at: number; paths: string[] } | null = null;
  private clock: HlcClock;
  private actor: Actor;
  private watcher: FSWatcher | null = null;
  private sourceWatchers: FSWatcher[] = [];
  private refreshTimer: NodeJS.Timeout | null = null;
  private sourceTimer: NodeJS.Timeout | null = null;
  private factsRefresh: Promise<void> | null = null;
  /**
   * One-operation-at-a-time registry (mid-change 14). Replaces the old
   * single abortController slot every entry point overwrote: each operation
   * (planning/scan/implement/…) owns its controller, conflicting entries
   * are refused, and Stop always cancels the operation that is running.
   */
  private readonly operations = new OperationRegistry();
  /** Monotonic per-session event sequence, stamped on every emitted event. */
  private eventSeq = 0;
  /**
   * Progress pushes carry the full AppState over IPC, so high-frequency
   * progress callbacks (worker onProgress/onStep, design onProgress) go
   * through this coalescer instead of emitting per tick. Structural
   * emitState() calls flush immediately and supersede pending progress.
   */
  private readonly statePush = new StatePushCoalescer(100, () => this.emitStateNow());
  /**
   * Domain-patch base (C batch 8): fingerprints of the last emitted state
   * and its version. Only emitted states advance the base — getState() /
   * invoke results do not, because the renderer may or may not have applied
   * those; the patch event carries baseVersion so a renderer holding a
   * different base resyncs instead of applying a patch meant for another.
   */
  private lastEmittedFingerprints: AppStateFingerprints | null = null;
  private emittedStateVersion = 0;
  private stream: ChatStream | null = null;
  private streamTimer: NodeJS.Timeout | null = null;
  /** Reasoning wall-clock span for the live stream (first→last change). */
  private streamReasoningStartedAtMs: number | null = null;
  private streamReasoningEndedAtMs: number | null = null;
  private streamReasoningRaw = "";
  private readonly streamId = ulid();
  /** Handoff summary of compacted older turns, injected into planner prompts. */
  private conversationSummary = "";
  /** How many times the conversation has been compacted this session. */
  private compactionCount = 0;
  /** Rejected plan + reason injected into the next planning turn (see ChatCache). */
  private pendingPlanFeedback = "";
  /** Cumulative chat messages trimmed by the history cap (UI notice). */
  private chatTruncatedCount = 0;
  /**
   * Pre-implementation Git checkpoints by version id (best-effort; may be
   * empty). Persisted to `.jin/cache/checkpoints.json` (see
   * checkpoint-store) so undo/rollback still work after a restart or
   * project switch — re-validated against WAL version state, never
   * resurrecting a cancelled/rolled-back version.
   */
  private readonly checkpoints = new Map<string, { hash: string; createdAt: string }>();
  /**
   * checkpoints.json was corrupt/unsupported at open: preserved +
   * announced, and persistCheckpoints must not overwrite or delete it
   * until the user fixes or removes it (same treatment as retained.json).
   */
  private checkpointsPersistBlocked = false;
  /** Most recent checkpoint version, used by the default undo. */
  private lastCheckpointVersionId: string | null = null;
  /**
   * Staged edits + failure evidence retained per version after a failed
   * implementation, so a retry seeds the staging back and injects the
   * failure reason instead of re-running blind, and an acceptance-call
   * failure can be re-accepted alone. Persisted to
   * `.jin/cache/retained.json` (see retained-store) so a restart or
   * project switch restores it — re-validated against WAL version state,
   * never resurrecting a cancelled/rolled-back/implemented version.
   */
  private readonly retainedImplementations = new Map<string, RetainedImplementation>();
  /**
   * retained.json was corrupt/unsupported at open: preserved + announced,
   * and persistRetained must not overwrite or delete it until the user
   * fixes or removes it (same treatment as proposal.json).
   */
  private retainedPersistBlocked = false;
  /** Images attached to the most recent user turn, forwarded to implementations. */
  private lastUserImages: import("./agent/provider").ImageAttachment[] = [];
  /**
   * Units (L0 modules / L1 files / facets) the semantic pass could not refine
   * with an LLM answer. Held so `retrySemantic` can re-run only those; null
   * when the last semantic pass was fully LLM-described.
   */
  /**
   * Nodes that still lack an LLM responsibility after the last architecture
   * design pass, held so a retry can re-design just those. Null when the
   * architecture is fully described by the model.
   */
  private pendingSemanticUnrefined: {
    files: ScanResult["files"];
    modules: ScanResult["nodes"][number][];
  } | null = null;
  private closed = false;
  private branch: string | null = null;
  /** Record ids this process just appended; a watcher echo must not look like a pull. */
  private readonly localWrites = new Set<string>();

  constructor(root: string, deps: SessionDeps) {
    this.root = resolve(root);
    this.deps = deps;
    this.scanStatus = this.emptyScanStatus();
    this.agentStatus = this.emptyAgentStatus();
    // Self-heal a missing config (partial init / deleted file) instead of
    // dead-ending project open; a corrupt config still throws explicitly.
    const loadedConfig = ensureConfigWithWarnings(this.root);
    this.config = loadedConfig.config;
    this.configWarnings = loadedConfig.warnings;
    this.skills = new SkillManager(this.root);
    this.mcp = new McpManager(this.root);
    this.marketplace =
      deps.marketplace ?? new LspMarketplace(join(homedir(), ".config", "jin", "lsp-extensions"));
    this.usage = new UsageLedger(this.root);
    this.taskMetrics = new TaskMetricsLedger(this.root);
    this.actor = this.currentActor();
    const initialHlc = latestHlc([]);
    this.clock = new HlcClock(this.actor.id, initialHlc ?? undefined);
    this.tools = {
      builtin: [
        "arch.propose",
        "arch.scan",
        "code.read",
        "code.write",
        "code.search",
        "lsp.symbols",
        "lsp.diagnostics",
        "lsp.rename",
        "shell.run",
        "test.run",
        "git.status",
        "mcp.call",
        "skill.read",
      ],
      skills: this.skills.list(),
      mcpServers: this.mcp.list(),
      mcpWarnings: this.mcp.warnings(),
      lspWarnings: this.lspRegistryWarnings(),
      updatedAt: nowIso(),
    };
    this.branch = this.readGitBranch();
    this.index = openJinIndex(this.root);
    this.rag = this.makeRagClient();
    this.lspStore = new LspStore(this.index.db);
    this.loadWalIntoState();
    this.applyLoadedChat(this.loadChat());
    if (this.index.recoveredFrom) {
      // One-time recovery event: tell the user in chat (persisted, like the
      // chat-cache corruption notice) instead of silently rebuilding.
      this.addMessage(
        "system",
        "text",
        this.t("index.cacheCorrupt", { backup: this.index.recoveredFrom }),
      );
    }
    if (this.configWarnings.length > 0) {
      this.addMessage(
        "system",
        "text",
        this.t("config.fallbackWarning", { details: this.configWarnings.join("; ") }),
      );
    }
    if (this.usage.corruptBackup) {
      this.addMessage(
        "system",
        "text",
        `Usage ledger was corrupt and has been reset; the original was backed up to ${this.usage.corruptBackup}. Historical token/cost totals start from zero.`,
      );
    }
    const hooksState = loadHooksState(this.root);
    if (hooksState.error) {
      this.addMessage(
        "system",
        "text",
        this.t("hooks.corrupt", { backup: hooksState.backup ?? ".jin/hooks.json" }),
      );
    }
    // Restore a pending-review proposal left by a previous session/project
    // visit, re-validated against the current architecture + code baseline.
    this.proposal = this.loadPersistedProposal();
    // Restore retained staging from a previous session/project visit,
    // aligned with WAL version state (dead versions are discarded, not
    // resurrected) so retry / re-accept work after a restart.
    this.loadRetainedImplementations();
    // Restore pre-implementation checkpoints from a previous session,
    // aligned with WAL version state, so undo/rollback survive a restart.
    this.loadCheckpointsFromDisk();
    this.lsp = detectLanguageServers([], this.marketplace.specs());
    this.startWatcher();
  }

  /** RAG runs in the worker bundle; see worker/rag-worker.ts (batch 14). */
  private makeRagClient(): RagClient {
    return createRagClient({
      dbPath: this.index.path,
      fallbackStore: () => new RagStore(this.index.db),
      onFallback: (reason) =>
        console.warn(`Jin: RAG running in-process (worker unavailable): ${reason}`),
    });
  }

  /** Where RAG actually runs, for the diagnostics bundle. */
  ragExecutionStatus(): { via: "worker" | "fallback"; fallbackReason?: string } {
    return this.rag.executionStatus();
  }

  /** Adopt a loaded chat cache, announcing corruption / image migration. */
  private applyLoadedChat(chat: ChatCache): void {
    this.messages = chat.messages;
    this.conversationSummary = chat.conversationSummary;
    this.compactionCount = chat.compactionCount;
    this.pendingPlanFeedback = chat.pendingPlanFeedback;
    this.chatTruncatedCount = chat.chatTruncatedCount;
    if (chat.corruptBackupFailed) {
      // The corrupt original could not be preserved, so it stays the only
      // copy: block every persist this session instead of overwriting it.
      this.chatPersistBlocked = true;
      this.messages = [
        {
          id: ulid(),
          role: "system",
          kind: "text",
          content: this.t("chat.cacheBackupFailed"),
          createdAt: nowIso(),
        },
        ...this.messages,
      ];
      return;
    }
    if (chat.corruptBackup) {
      const shape = (chat.shapeWarnings ?? []).length > 0;
      this.messages = [
        {
          id: ulid(),
          role: "system",
          kind: "text",
          content: shape
            ? this.t("chat.cacheShapeWarning", {
                backup: chat.corruptBackup,
                details: (chat.shapeWarnings ?? []).join("; "),
              })
            : this.t("chat.cacheCorrupt", { backup: chat.corruptBackup }),
          createdAt: nowIso(),
        },
        ...this.messages,
      ];
      this.persistChat();
    } else if ((chat.migratedImages ?? 0) > 0) {
      // Persist the data-URL → file-ref migration once, at load.
      this.persistChat();
    }
  }

  /**
   * Minimal session backed by an in-memory state only: no WAL file, index,
   * watcher, or settings file is required. Used by unit tests that exercise
   * the chat, recall, and undo flows.
   */
  static lightweight(deps: SessionDeps, root = "/tmp/jin-test-project"): ProjectSession {
    const session = Object.create(ProjectSession.prototype) as ProjectSession;
    const state = session as unknown as Record<string, unknown>;
    state.root = resolve(root);
    state.deps = deps;
    state.records = [];
    state.snapshot = emptySnapshot();
    state.conflicts = [];
    state.warnings = [];
    state.walRepair = null;
    state.walRepairAnnounced = false;
    state.persistFailureNotices = new Set();
    state.configWarnings = [];
    state.chatPersistBlocked = false;
    state.proposalPersistBlocked = false;
    state.proposal = null;
    state.messages = [];
    state.index = {};
    state.lspStore = {};
    state.skills = {};
    state.mcp = {};
    state.marketplace = {};
    state.config = {
      version: 1,
      project: { name: root, languages: [] },
      scan: { roots: [root], ignore: [] },
      approval: { mode: "single", required: 1 },
      ui: { theme: "dark", glass: "subtle" },
    } as unknown as JinConfig;
    state.scanStatus = session.emptyScanStatus();
    state.agentStatus = session.emptyAgentStatus();
    state.lsp = [];
    state.lastLspFacts = null;
    state.scanResult = null;
    state.lastArchitectureDrift = null;
    state.rag = inProcessRagClient(new RagService(null));
    state.usage = new UsageLedger(root);
    state.taskMetrics = new TaskMetricsLedger(root);
    state.tools = { builtin: [], skills: [], mcpServers: [], updatedAt: nowIso() };
    state.lastContext = {
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      model: "",
      updatedAt: null,
    };
    state.clock = new HlcClock("user:test", undefined);
    state.actor = { id: "user:test", kind: "user", name: "test" };
    state.watcher = null;
    state.sourceWatchers = [];
    state.refreshTimer = null;
    state.sourceTimer = null;
    state.factsRefresh = null;
    state.operations = new OperationRegistry();
    state.eventSeq = 0;
    state.lastEmittedFingerprints = null;
    state.emittedStateVersion = 0;
    state.statePush = new StatePushCoalescer(100, () => session.emitStateNow());
    state.stream = null;
    state.streamTimer = null;
    state.streamId = ulid();
    state.conversationSummary = "";
    state.compactionCount = 0;
    state.pendingPlanFeedback = "";
    state.chatTruncatedCount = 0;
    state.codeDriftCache = null;
    state.checkpoints = new Map();
    state.checkpointsPersistBlocked = false;
    state.retainedImplementations = new Map();
    state.retainedPersistBlocked = false;
    state.lastCheckpointVersionId = null;
    state.lastUserImages = [];
    state.closed = false;
    state.branch = null;
    state.localWrites = new Set();
    return session;
  }

  private t(key: MessageKey, params?: TranslationParams): string {
    return translate(this.deps.settings.get().language, key, params);
  }

  private errorMessage(error: unknown): string {
    if (error instanceof ProviderError && error.code === "idle-timeout") {
      return this.t("error.providerIdleTimeout", {
        seconds: error.idleTimeoutSeconds ?? 120,
      });
    }
    if (
      error instanceof ProviderError &&
      error.status === 429 &&
      error.retryAfterSeconds !== undefined
    ) {
      return this.t("error.providerRateLimitWait", { seconds: error.retryAfterSeconds });
    }
    if (error instanceof ProviderError && error.status === 429) {
      return this.t("error.providerRateLimit");
    }
    if (error instanceof ProviderError && error.retryAfterSeconds !== undefined) {
      return this.t("error.providerCircuitOpen", {
        seconds: error.retryAfterSeconds,
      });
    }
    return error instanceof Error ? error.message : String(error);
  }

  private emptyScanStatus(): ScanStatus {
    return emptyScanStatus(this.t("scan.idle"));
  }

  private emptyAgentStatus(): AgentStatus {
    return emptyAgentStatus(this.t("scan.ready"));
  }

  async initialize(): Promise<void> {
    if (this.walRepair) {
      this.announceWalRepair();
      this.emitState();
      return;
    }
    if (this.records.length === 0) {
      // Brand-new empty directory (the "new project" flow): there is
      // nothing to scan, and auto-scanning would burn model tokens
      // describing nothing, then dead-end behind the first-scan gate.
      // Unlock chat immediately and guide the user to write the first
      // requirement; the architecture grows from that plan. Adding files
      // first and rescanning also works — scan() handles the empty case
      // with zero model calls too.
      // A persisted empty-project unlock counts even when files have
      // since been added: the user already chose to grow the
      // architecture from chat, and no WAL version exists yet to prove
      // it. Without the marker a restart re-locked chat behind a scan.
      const trulyEmpty = isEmptyProjectRoot(this.root);
      if (trulyEmpty || this.hasEmptyProjectMarker()) {
        this.persistEmptyProjectMarker();
        this.scanStatus = {
          ...this.scanStatus,
          phase: "ready",
          files: 0,
          symbols: 0,
          nodes: 0,
          edges: 0,
          message: this.t("session.emptyProjectReady"),
          firstScanComplete: true,
          semanticRetryPending: false,
          // Marker + files added since: chat stays unlocked, but the
          // scan-to-import entry returns (emptyProject false).
          emptyProject: trulyEmpty,
        };
        if (this.messages.length === 0) {
          this.addMessage(
            "system",
            "text",
            this.t("session.emptyProjectGuide", { name: this.config.project.name }),
          );
        }
        this.emitState();
        return;
      }
      if (this.messages.length === 0) {
        this.addMessage(
          "system",
          "text",
          this.t("session.openedEmpty", { name: this.config.project.name }),
        );
      }
      try {
        await this.scan();
      } catch (error) {
        this.addMessage(
          "assistant",
          "error",
          this.t("session.initialScanFailed", {
            message: error instanceof Error ? error.message : String(error),
          }),
        );
      }
    } else {
      if (this.messages.length === 0) {
        this.addMessage(
          "system",
          "text",
          this.t("session.openedLoaded", {
            name: this.config.project.name,
            records: this.records.length,
            nodes: Object.keys(this.snapshot.nodes).length,
          }),
        );
      }
      const established = Object.values(this.snapshot.nodes).some((node) => node.level === "L1");
      this.scanStatus = {
        ...this.scanStatus,
        phase: "scanning",
        message: this.t("scan.refreshing"),
        firstScanComplete: established || this.scanStatus.firstScanComplete,
      };
      void this.refreshFacts()
        .then(() => {
          // Restart / switch-back: an incomplete design's pending queue is
          // persisted in the checkpoint — restore the retry entry instead
          // of silently dropping it (the in-memory pending set is gone).
          const checkpoint = this.readCheckpoint();
          if (
            checkpoint.pending.l1Files.length > 0 ||
            checkpoint.pending.facetEntities.length > 0
          ) {
            this.pendingSemanticUnrefined = {
              files: this.scanResult?.files ?? [],
              modules: (this.scanResult?.nodes ?? []).filter(
                (node) => node.level === "L0" && node.kind !== "system" && node.kind !== "external",
              ),
            };
            this.scanStatus = {
              ...this.scanStatus,
              semanticRetryPending: true,
              architectureIncomplete: true,
            };
            this.emitState();
          }
          return this.resumePendingImplementation();
        })
        .catch((error: unknown) => {
          this.scanStatus = {
            ...this.scanStatus,
            phase: "failed",
            message: error instanceof Error ? error.message : String(error),
          };
          this.emitState();
        });
    }
    this.emitState();
  }

  /**
   * Surface a "pending implementation" notice for the newest version that is
   * approved but has no implementation record yet. The notice carries a retry
   * action so any developer who pulled this WAL can continue the architecture
   * implementation manually. It never auto-resumes: the user (or a teammate)
   * decides when to start.
   */
  resumePendingImplementation(): void {
    if (!this.scanResult) return;
    if (this.operations.busy) return;
    const pending = Object.values(this.snapshot.versions)
      .filter((version) => version.status === "pending_implementation")
      .sort((left, right) => (right.ordinal ?? 0) - (left.ordinal ?? 0));
    if (pending.length === 0) return;
    // If we already posted a pending-implementation notice for this version in
    // the current chat, do not duplicate it.
    const alreadyNotified = this.messages.some(
      (message) =>
        message.action === "continue-implementation" &&
        pending.some((version) => message.proposalId === version.id),
    );
    if (alreadyNotified) return;
    for (const version of pending.slice(0, 3)) {
      const intent = this.snapshot.intents[version.intentId];
      if (!intent || intent.mode === "architecture") continue;
      const agentConfigured = this.deps.settings.isAgentConfigured();
      this.addMessage(
        "assistant",
        "text",
        agentConfigured
          ? this.t("session.pendingImplementationNotice", {
              ordinal: `v${version.ordinal ?? "?"}`,
              title: intent.title,
            })
          : this.t("session.pendingImplementationPausedNotice", {
              ordinal: `v${version.ordinal ?? "?"}`,
              title: intent.title,
            }),
        { proposalId: version.id, action: "continue-implementation" },
      );
    }
    this.emitState();
  }

  private currentActor(): Actor {
    const identity = this.deps.settings.get().identity;
    return {
      id: identity.actorId,
      kind: "user",
      name: identity.name || this.t("common.jinUser"),
      ...(identity.email ? { email: identity.email } : {}),
    };
  }

  /**
   * Rates for a model, one口径 for ledger, burn and estimates (M9):
   * main model = user-configured rates INCLUDING cache prices (burn
   * used to omit them, so it disagreed with the ledger and stopped
   * early); routed tier = preset prices; unknown = null (unpriced,
   * never invented, never silently zero).
   */
  private ratesForModel(model: string): {
    inputPerMillion: number;
    outputPerMillion: number;
    cacheReadPerMillion?: number;
    cacheWritePerMillion?: number;
  } | null {
    const provider = this.deps.settings.get().provider;
    if (model === provider.model) {
      const input = provider.inputPricePerMillion ?? 0;
      const output = provider.outputPricePerMillion ?? 0;
      return input > 0 && output > 0
        ? {
            inputPerMillion: input,
            outputPerMillion: output,
            cacheReadPerMillion: provider.cacheReadPricePerMillion,
            cacheWritePerMillion: provider.cacheWritePricePerMillion,
          }
        : null;
    }
    const preset = presetFor(model);
    return preset?.inputPricePerMillion && preset?.outputPricePerMillion
      ? {
          inputPerMillion: preset.inputPricePerMillion,
          outputPerMillion: preset.outputPricePerMillion,
        }
      : null;
  }

  /** Record provider tokens against the prices configured at call time. */
  private recordUsage(source: UsageSource, model: string, usage: ProviderTokenUsage): void {
    const rates = this.ratesForModel(model);
    this.usage.record(source, model, usage, rates ?? { inputPerMillion: 0, outputPerMillion: 0 });
    this.lastContext = {
      promptTokens: usage.promptTokens,
      completionTokens: usage.completionTokens,
      totalTokens: usage.promptTokens + usage.completionTokens,
      model,
      updatedAt: nowIso(),
    };
  }

  /** Cumulative provider tokens; delivery events record deltas of this. */
  private usageTokensTotal(): number {
    return this.usage.totals().totalTokens;
  }

  /**
   * Phase model routing (batch B item 3): resolve the provider for one
   * phase from the tier mapping. Unconfigured tiers resolve to the main
   * model, so behaviour is identical until the user names tier models.
   * Over-budget estimates are surfaced by callers, never downgraded.
   */
  private routedProvider(
    provider: ProviderConfig,
    kind: RoutedTaskKind,
    estimate?: {
      promptTokens?: number;
      completionTokens?: number;
      remainingTokens?: number;
      remainingBudgetUsd?: number;
    },
  ): PhaseModelResolution {
    const settings = this.deps.settings.get();
    return resolvePhaseModel(provider, normalizeModelTiers(settings.agent.modelTiers), {
      kind,
      ...(estimate?.promptTokens !== undefined
        ? { estimatedPromptTokens: estimate.promptTokens }
        : {}),
      ...(estimate?.completionTokens !== undefined
        ? { estimatedCompletionTokens: estimate.completionTokens }
        : {}),
      ...(estimate?.remainingTokens !== undefined
        ? { remainingTokens: estimate.remainingTokens }
        : {}),
      ...(estimate?.remainingBudgetUsd !== undefined
        ? { remainingBudgetUsd: estimate.remainingBudgetUsd }
        : {}),
    });
  }

  /** Renderer drift banner from the latest verdict (item 5). */
  private driftBanner(): ArchitectureDriftBanner | null {
    // H13 banner exit: while a sync proposal is in review, the review
    // IS the exit — re-offering incremental rescan (which a pending
    // proposal blocks) was a dead loop.
    if (this.proposal) return null;
    const drift = this.lastArchitectureDrift;
    if (!drift || drift.severity === "fresh" || !drift.warning) return null;
    return {
      severity: drift.severity,
      recommendation: drift.recommendation === "full" ? "full" : "incremental",
      warning: drift.warning,
      orphanedNodes: drift.orphanedNodes.length,
      missingSymbols: drift.missingSymbols.length,
      uncoveredFiles: drift.uncoveredFiles.length,
      changedFiles:
        drift.manifest.addedFiles.length +
        drift.manifest.removedFiles.length +
        drift.manifest.changedFiles.length,
      scopeFiles: drift.incrementalScope.files.slice(0, 200),
      scopeNodeIds: drift.incrementalScope.nodeIds.slice(0, 200),
      scopeModuleIds: drift.incrementalScope.moduleIds.slice(0, 100),
    };
  }

  /**
   * Pre-implementation cost estimate (item 33) for a proposal: scope
   * size + task/criteria counts, blended with recorded history when
   * enough tasks back it, judged against the configured budgets.
   */
  private proposalCostEstimate(
    proposal: InternalProposal,
    authorizedPaths: readonly string[],
  ): ImplementationCostEstimate {
    const settings = this.deps.settings.get();
    const provider = this.deps.settings.providerConfig();
    const delivery = this.taskMetrics.summary();
    const workers =
      settings.agent.maxWorkers === 1 ? 1 : Math.min(3, Math.max(1, proposal.intent.tasks.length));
    // M16: price each phase at its routed tier model's rates, with the
    // ledger's observed cache hit rate — not everything at strong rates.
    const implementModel = this.routedProvider(provider as ProviderConfig, "implement").provider
      .model;
    const repairModel = this.routedProvider(provider as ProviderConfig, "repair").provider.model;
    const acceptanceModel = this.routedProvider(provider as ProviderConfig, "acceptance").provider
      .model;
    return estimateImplementationCost({
      scopeFiles: authorizedPaths.length,
      tasks: proposal.intent.tasks.length,
      acceptanceCriteria: acceptanceCriteria(proposal.intent).length,
      workers,
      repairRounds: settings.agent.repairRounds ?? 2,
      rates: this.ratesForModel(implementModel),
      tierRates: {
        implement: this.ratesForModel(implementModel),
        repair: this.ratesForModel(repairModel),
        acceptance: this.ratesForModel(acceptanceModel),
      },
      expectedCacheHitRatio: this.usage.totals().cacheHitRate ?? 0,
      historyAverageTokens: delivery.averageTokensPerTask,
      historySamples: delivery.completed,
      tokenBudget: settings.agent.implementationTokenBudget ?? 2_000_000,
      budgetUsd: settings.agent.implementationBudgetUsd ?? 0,
    });
  }

  /** Best-effort delivery-event recording; metrics never break the flow. */
  private recordTaskMetric(event: TaskMetricEventInput): void {
    try {
      this.taskMetrics?.record(event);
    } catch {
      // Telemetry only.
    }
  }

  private readGitBranch(): string | null {
    try {
      return execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
        cwd: this.root,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
    } catch {
      return null;
    }
  }

  private assertWalWritable(): void {
    if (this.walRepair) throw new Error(this.t("error.walRepairMode"));
  }

  /**
   * Surface a cache persist failure once per file (until a later write
   * succeeds): silently swallowing it would let the user believe undo /
   * retained staging survives a restart when it does not.
   */
  private announcePersistFailure(kind: "checkpoint" | "retained", ok: boolean): void {
    if (ok) {
      this.persistFailureNotices.delete(kind);
      return;
    }
    if (this.persistFailureNotices.has(kind)) return;
    this.persistFailureNotices.add(kind);
    this.addMessage(
      "system",
      "text",
      this.t(
        kind === "checkpoint" ? "session.checkpointPersistFailed" : "session.retainedPersistFailed",
      ),
    );
  }

  /** D41: cache persistence lives in SessionCacheService; session delegates. */
  private cacheService(): SessionCacheService {
    if (!this.cacheServiceInstance) {
      this.cacheServiceInstance = new SessionCacheService(this.root, (notice) => {
        if (notice.kind === "empty-project-persist-failed") {
          this.addMessage(
            "system",
            "text",
            this.t("session.emptyProjectPersistFailed", { message: notice.message }),
          );
        } else if (notice.kind === "arch-progress-discarded") {
          this.addMessage(
            "system",
            "error",
            this.t("scan.archProgressDiscarded", { reason: notice.reason, detail: notice.detail }),
          );
        } else {
          this.addMessage(
            "system",
            "error",
            this.t("scan.archProgressWriteFailed", { message: notice.message }),
          );
        }
      });
    }
    return this.cacheServiceInstance;
  }

  private hasEmptyProjectMarker(): boolean {
    return this.cacheService().hasEmptyProjectMarker();
  }

  private persistEmptyProjectMarker(): void {
    this.cacheService().persistEmptyProjectMarker();
  }

  private announceWalRepair(): void {
    if (!this.walRepair || this.walRepairAnnounced) return;
    this.walRepairAnnounced = true;
    const lines = [this.t("scan.walRepairMode", { details: this.walRepair.details.join("; ") })];
    if (this.walRepair.unknownType) lines.push(this.t("scan.walRepairUnknownType"));
    const text = lines.join("\n");
    // Persisted chat survives reopen; do not stack the same banner each open.
    if (!this.messages.some((message) => message.content === text)) {
      this.addMessage("system", "error", text);
    }
  }

  private readCheckpoint(): ArchProgressState {
    return this.cacheService().readCheckpoint();
  }

  private writeCheckpoint(
    nodes: Parameters<SessionCacheService["writeCheckpoint"]>[0],
    extra: Parameters<SessionCacheService["writeCheckpoint"]>[1],
  ): void {
    this.cacheService().writeCheckpoint(nodes, extra);
  }

  /**
   * Apply a WAL load. Parse errors or fatal structural conflicts enter
   * read-only repair mode (records kept for inspection, snapshot empty,
   * original file untouched); returns false in repair mode.
   */
  private applyWalLoad(loaded: ReturnType<typeof loadWal>): boolean {
    if (loaded.errors.length > 0) {
      this.records = loaded.records;
      this.snapshot = emptySnapshot();
      this.conflicts = [];
      this.warnings = loaded.errors.map((error) =>
        this.t("scan.walLine", { line: error.line, message: error.message }),
      );
      this.walRepair = {
        details: this.warnings,
        unknownType: loaded.errors.some((error) => error.message.includes("unknown record type")),
      };
      this.scanStatus = {
        ...this.scanStatus,
        phase: "failed",
        message: this.t("scan.walParseErrors"),
      };
      return false;
    }
    const folded = foldWal(loaded.records);
    this.records = loaded.records;
    this.snapshot = folded.snapshot;
    this.conflicts = folded.conflicts;
    this.warnings = folded.warnings;
    const fatal = folded.conflicts.filter((conflict) => FATAL_WAL_CONFLICTS.has(conflict.code));
    if (fatal.length > 0) {
      this.walRepair = {
        details: fatal.map((conflict) => `${conflict.code}: ${conflict.message}`),
        unknownType: false,
      };
      this.warnings = [...this.warnings, ...this.walRepair.details];
      this.scanStatus = {
        ...this.scanStatus,
        phase: "failed",
        message: this.t("scan.walParseErrors"),
      };
      return false;
    }
    const wasRepair = this.walRepair !== null;
    this.walRepair = null;
    this.walRepairAnnounced = false;
    const max = latestHlc(loaded.records);
    if (max) this.clock.receive(max);
    try {
      this.index.rebuild(loaded.records);
    } catch (error) {
      this.warnings = [
        ...this.warnings,
        this.t("scan.indexRebuild", {
          message: error instanceof Error ? error.message : String(error),
        }),
      ];
    }
    if (wasRepair && !this.closed) {
      this.addMessage("system", "text", this.t("scan.walRepairRecovered"));
    }
    return true;
  }

  private loadWalIntoState(): void {
    this.applyWalLoad(loadWal(walPath(this.root)));
  }

  private refreshFromWal(announce = false): boolean {
    const previous = this.records;
    const previousIds = new Set(previous.map((record) => record.id));
    const loaded = loadWal(walPath(this.root));
    if (!this.applyWalLoad(loaded)) {
      this.announceWalRepair();
      this.emitState();
      return false;
    }
    if (
      this.proposal?.status === "in_review" &&
      hashSnapshot(this.snapshot) !== this.proposal.baseHash
    ) {
      this.markProposalStale("architecture");
    }
    this.pruneRetainedAgainstWal();
    this.pruneCheckpointsAgainstWal();
    if (announce && previous.length > 0 && !this.closed) {
      const incoming = loaded.records.filter(
        (record) => !previousIds.has(record.id) && !this.localWrites.has(record.id),
      );
      if (incoming.length > 0) {
        const versionIds = [...new Set(incoming.map((record) => record.versionId))];
        const labels = versionIds.slice(0, 6).map((versionId) => {
          const version = this.snapshot.versions[versionId];
          if (!version) return versionId.slice(0, 8);
          return `v${version.ordinal ?? "?"} ${this.t(`status.${version.status}` as MessageKey)}`;
        });
        const more =
          versionIds.length > labels.length
            ? this.t("session.pulledMore", { count: versionIds.length - labels.length })
            : "";
        const open = this.openConflicts();
        const conflictText =
          open.length > 0
            ? this.t("session.pulledConflicts", { count: open.length })
            : this.t("session.pulledNoConflicts");
        this.addMessage(
          "system",
          "scan",
          this.t(incoming.length === 1 ? "session.pulled" : "session.pulledPlural", {
            records: incoming.length,
            labels: labels.join(", ") + more,
            conflictText,
          }),
        );
      }
    }
    this.localWrites.clear();
    return true;
  }

  private startWatcher(): void {
    try {
      this.watcher = watch(join(this.root, ".jin"), { persistent: false }, (_event, filename) => {
        const name = String(filename ?? "");
        if (name !== "wal.jsonl" && name !== "config.yaml" && name !== "constraints.json") return;
        if (this.refreshTimer) clearTimeout(this.refreshTimer);
        this.refreshTimer = setTimeout(() => {
          this.refreshTimer = null;
          if (this.closed) return;
          if (name === "config.yaml" || name === "constraints.json") {
            this.emitState();
            return;
          }
          if (this.refreshFromWal(true)) this.emitState();
        }, 180);
      });
    } catch {
      this.watcher = null;
    }
    this.startSourceWatcher();
  }

  /**
   * Watch source roots so LSP facts and the reuse index stay warm between
   * explicit scans. This never writes a WAL proposal by itself; architecture
   * changes still require an Intent and one approval.
   */
  private startSourceWatcher(): void {
    for (const scanRoot of this.config.scan.roots) {
      const absolute = resolve(this.root, scanRoot);
      if (!existsSync(absolute)) continue;
      try {
        const watcher = watch(
          absolute,
          { recursive: true, persistent: false },
          (_event, filename) => {
            const name = String(filename ?? "");
            if (!name) return;
            const parts = name.split(/[\\/]/);
            if (
              parts.some((part) =>
                [".git", ".jin", "node_modules", "dist", "dist-electron", "release"].includes(part),
              )
            ) {
              return;
            }
            this.queueFactsRefresh();
          },
        );
        this.sourceWatchers.push(watcher);
      } catch {
        // Recursive watch is platform-dependent; explicit Scan still works.
      }
    }
  }

  private queueFactsRefresh(): void {
    if (this.sourceTimer) clearTimeout(this.sourceTimer);
    this.sourceTimer = setTimeout(() => {
      this.sourceTimer = null;
      if (this.closed || this.factsRefresh) return;
      // A background facts refresh must never overwrite the scan state of
      // an operation that owns the session (scan/planning/implement/…).
      if (this.operations.busy) return;
      this.factsRefresh = this.refreshFacts()
        .then(() => undefined)
        .catch((error: unknown) => {
          this.scanStatus = {
            ...this.scanStatus,
            phase: "failed",
            message: error instanceof Error ? error.message : String(error),
          };
          this.emitState();
        })
        .finally(() => {
          this.factsRefresh = null;
        });
    }, 500);
  }

  private chatPath(): string {
    return join(cachePath(this.root), CHAT_FILE);
  }

  private loadChat(): ChatCache {
    let text: string;
    try {
      text = readFileSync(this.chatPath(), "utf8");
    } catch {
      return {
        messages: [],
        conversationSummary: "",
        compactionCount: 0,
        pendingPlanFeedback: "",
        chatTruncatedCount: 0,
      };
    }
    const chat = parseChatCache(text);
    if (chat.corrupt || (chat.shapeWarnings ?? []).length > 0) {
      // Preserve the original for inspection instead of silently clearing
      // or normalizing history away; the constructor surfaces a notice
      // naming the backup. If the backup itself fails, the original is the
      // only copy: flag it so persistChat never overwrites it.
      try {
        chat.corruptBackup = backupCorruptFile(this.chatPath(), text);
      } catch {
        chat.corruptBackupFailed = true;
      }
      return chat;
    }
    // Legacy messages may embed data URLs; move the bytes to files once.
    if (
      chat.messages.some((message) => message.images?.some((image) => image.startsWith("data:")))
    ) {
      try {
        writeFileSync(`${this.chatPath()}.pre-image-migration.bak`, text, "utf8");
      } catch {
        // Without the pre-migration backup, persisting the migrated refs
        // could destroy the only copy of the embedded images: block it.
        chat.corruptBackupFailed = true;
        return chat;
      }
      const migration = migrateMessageImages(chat.messages, cachePath(this.root));
      chat.messages = migration.messages;
      chat.migratedImages = migration.migrated + migration.failed;
    }
    return chat;
  }

  /** Persist messages AND the compaction summary together, atomically. */
  private persistChat(): void {
    if (this.chatPersistBlocked) {
      // The corrupt original is the only copy. Only the user removing it
      // (handling the problem) unblocks persistence.
      if (existsSync(this.chatPath())) return;
      this.chatPersistBlocked = false;
    }
    try {
      mkdirSync(cachePath(this.root), { recursive: true });
      const path = this.chatPath();
      const temp = `${path}.${process.pid}.${ulid()}.tmp`;
      const cache: ChatCache & { version: 2 } = {
        version: 2,
        messages: this.messages,
        conversationSummary: this.conversationSummary,
        compactionCount: this.compactionCount,
        pendingPlanFeedback: this.pendingPlanFeedback,
        chatTruncatedCount: this.chatTruncatedCount,
      };
      writeFileSync(temp, JSON.stringify(cache, null, 2), "utf8");
      renameSync(temp, path);
    } catch {
      // Chat history is a convenience cache, not the architecture ledger.
    }
  }

  private proposalPath(): string {
    return join(cachePath(this.root), PROPOSAL_FILE);
  }

  /**
   * Persist the pending-review proposal (in_review/stale) so a restart or
   * project switch restores the review entry point; decided or absent
   * proposals clear the file. Best-effort cache, like chat.json.
   */
  private persistProposal(): void {
    if (this.proposalPersistBlocked) {
      // Corrupt proposal cache preserved at open: never overwrite or delete
      // it. The user fixing/removing the file unblocks persistence.
      if (existsSync(this.proposalPath())) return;
      this.proposalPersistBlocked = false;
    }
    try {
      const proposal = this.proposal;
      if (!proposal || (proposal.status !== "in_review" && proposal.status !== "stale")) {
        try {
          unlinkSync(this.proposalPath());
        } catch {
          // No persisted proposal to clear.
        }
        return;
      }
      mkdirSync(cachePath(this.root), { recursive: true });
      const path = this.proposalPath();
      const temp = `${path}.${process.pid}.${ulid()}.tmp`;
      writeFileSync(temp, serializeProposalFile(proposal), "utf8");
      renameSync(temp, path);
    } catch {
      // A failed cache write must not break the review flow itself.
    }
  }

  /** Replace the current proposal and persist the change in one step. */
  private setProposal(proposal: InternalProposal | null): void {
    this.proposal = proposal;
    this.codeDriftCache = null;
    this.persistProposal();
  }

  /**
   * Restore a persisted pending proposal, re-validated: already decided in
   * the WAL → discard; architecture baseHash moved or in-scope code drifted
   * → restore marked stale (visible, re-plannable), never silently
   * approvable against the wrong base.
   */
  private loadPersistedProposal(): InternalProposal | null {
    let text: string;
    try {
      text = readFileSync(this.proposalPath(), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      // Unreadable (permission, directory, …): warn and never overwrite it.
      this.proposalPersistBlocked = true;
      this.addMessage(
        "system",
        "text",
        this.t("proposal.cacheCorrupt", { backup: ".jin/cache/proposal.json" }),
      );
      return null;
    }
    const { proposal: parsed, error } = parseProposalFileDetailed(text);
    if (!parsed) {
      // Corrupt / old-format pending proposal: back the original up, tell
      // the user, and refuse to overwrite or delete it — it may be the only
      // record of a review the user still wants to recover by hand.
      let backup = ".jin/cache/proposal.json";
      try {
        backup = backupCorruptFile(this.proposalPath(), text);
      } catch {
        // Backup failed: the original stays untouched either way.
      }
      this.proposalPersistBlocked = true;
      this.addMessage(
        "system",
        "text",
        `${this.t("proposal.cacheCorrupt", { backup })} (${error ?? "unknown error"})`,
      );
      return null;
    }
    const proposal = parsed as unknown as InternalProposal;
    const version = this.snapshot.versions[proposal.id];
    const decision = restoreDecision({
      baseHash: proposal.baseHash,
      currentBaseHash: hashSnapshot(this.snapshot),
      driftedPaths: codeDriftPaths(this.root, proposal.codeBaseline),
      alreadyDecided: Boolean(
        version &&
        ["approved", "rejected", "pending_implementation", "implemented", "verified"].includes(
          version.status,
        ),
      ),
    });
    if (decision.action === "discard") {
      this.proposal = null;
      this.persistProposal();
      return null;
    }
    proposal.status = decision.status;
    if (decision.staleReason) {
      proposal.staleReason = decision.staleReason;
      if (decision.staleReason === "code") {
        proposal.driftedPaths = codeDriftPaths(this.root, proposal.codeBaseline);
      }
    }
    this.proposal = proposal;
    // Write back the re-validated status so the file never claims in_review
    // for a proposal that restored stale.
    this.persistProposal();
    return proposal;
  }

  private retainedDropLabel(reason: RetainedDropReason): string {
    if (reason === "expired") return this.t("session.retainedDropExpired");
    if (reason === "over-count") return this.t("session.retainedDropOverCount");
    if (reason === "missing") return this.t("session.retainedDropMissing");
    return this.t(`status.${reason}` as MessageKey);
  }

  /** Announce discarded retained staging; discards are never silent. */
  private announceRetainedDropped(
    dropped: { versionId: string; reason: RetainedDropReason }[],
  ): void {
    if (dropped.length === 0) return;
    const details = dropped
      .map((drop) => {
        const ordinal = this.snapshot.versions[drop.versionId]?.ordinal;
        const label = ordinal ? `v${ordinal}` : drop.versionId.slice(0, 8);
        return `${label} (${this.retainedDropLabel(drop.reason)})`;
      })
      .join(", ");
    this.addMessage("system", "text", this.t("session.retainedDropped", { details }));
  }

  /**
   * Restore retained staging persisted by a previous session. Entries are
   * aligned with WAL version state first: cancelled / rolled-back /
   * implemented / missing versions, expired entries and over-count entries
   * are discarded (and announced), never resurrected. A corrupt file is
   * backed up, announced, and never overwritten. In WAL repair mode the
   * snapshot cannot be trusted, so entries load unpruned and the file is
   * left untouched until the ledger is repaired.
   */
  private loadRetainedImplementations(): void {
    const loaded = loadRetained(cachePath(this.root));
    if (loaded.corrupt) {
      this.retainedPersistBlocked = true;
      this.addMessage(
        "system",
        "text",
        `${this.t("retained.cacheCorrupt", {
          backup: loaded.corrupt.backup ?? ".jin/cache/retained.json",
        })} (${loaded.corrupt.error})`,
      );
      return;
    }
    if (loaded.entries.length === 0) return;
    if (this.walRepair) {
      for (const entry of loaded.entries) {
        this.retainedImplementations.set(entry.versionId, entry);
      }
      return;
    }
    const { kept, dropped } = pruneRetained(loaded.entries, {
      now: Date.now(),
      versionStatus: (versionId) => this.snapshot.versions[versionId]?.status,
    });
    for (const entry of kept) this.retainedImplementations.set(entry.versionId, entry);
    if (dropped.length > 0) {
      // Persist the pruned set so dead staging does not reappear (and get
      // re-announced) on every open.
      this.announcePersistFailure("retained", this.persistRetained().ok);
      this.announceRetainedDropped(dropped);
    }
    for (const entry of kept) {
      // The failure message with its retry/re-accept button normally
      // survives in chat.json; only re-post an entry point when it is gone
      // (chat trimmed/cleared), so reopening a project does not spam chat.
      const hasEntryPoint = this.messages.some(
        (message) =>
          message.proposalId === entry.versionId &&
          (message.action === "retry-implementation" ||
            message.action === "reaccept-implementation" ||
            message.action === "continue-implementation"),
      );
      if (hasEntryPoint) continue;
      this.addMessage(
        "assistant",
        "text",
        entry.edits.length > 0
          ? this.t("session.retainedRestored", { count: entry.edits.length })
          : this.t("session.retainedRestoredEvidenceOnly"),
        {
          proposalId: entry.versionId,
          action: entry.reacceptOnly
            ? ("reaccept-implementation" as const)
            : ("retry-implementation" as const),
        },
      );
    }
  }

  /**
   * Persist the retained map to `.jin/cache/retained.json` atomically,
   * applying the size caps first so memory and disk stay identical.
   * Returns whether the write landed and which versions degraded to
   * evidence-only; callers surface both instead of pretending the staging
   * is safely stored.
   */
  private persistRetained(): { ok: boolean; degraded: string[] } {
    if (this.retainedPersistBlocked) {
      // Corrupt retained.json preserved at open: never overwrite or delete
      // it. The user fixing/removing the file unblocks persistence.
      if (existsSync(retainedPath(cachePath(this.root)))) return { ok: false, degraded: [] };
      this.retainedPersistBlocked = false;
    }
    const { entries, degraded } = prepareRetainedForPersist([
      ...this.retainedImplementations.values(),
    ]);
    this.retainedImplementations.clear();
    for (const entry of entries) this.retainedImplementations.set(entry.versionId, entry);
    try {
      writeRetained(cachePath(this.root), entries);
      return { ok: true, degraded };
    } catch {
      return { ok: false, degraded };
    }
  }

  /**
   * Drop one version's retained staging (successful commit, cancel,
   * rollback) from memory and disk. Only Jin's retained.json is touched —
   * never the user's working tree. If the disk write fails, the stale
   * entry is still discarded on next open by WAL alignment (implemented /
   * cancelled versions never restore).
   */
  private dropRetained(versionId: string): void {
    if (this.retainedImplementations.delete(versionId)) {
      this.announcePersistFailure("retained", this.persistRetained().ok);
    }
  }

  /**
   * Re-align retained staging after a WAL refresh (e.g. a cancel/rollback
   * pulled from a teammate): dead versions lose their staging immediately
   * instead of lingering until the next restart. Skipped in WAL repair
   * mode, where the snapshot cannot be trusted to judge versions.
   */
  private pruneRetainedAgainstWal(): void {
    if (this.walRepair || this.retainedImplementations.size === 0) return;
    const { dropped } = pruneRetained([...this.retainedImplementations.values()], {
      now: Date.now(),
      versionStatus: (versionId) => this.snapshot.versions[versionId]?.status,
    });
    if (dropped.length === 0) return;
    for (const drop of dropped) this.retainedImplementations.delete(drop.versionId);
    this.announcePersistFailure("retained", this.persistRetained().ok);
    this.announceRetainedDropped(dropped);
  }

  private checkpointDropLabel(reason: CheckpointDropReason): string {
    if (reason === "expired") return this.t("session.checkpointDropExpired");
    if (reason === "over-count") return this.t("session.checkpointDropOverCount");
    if (reason === "missing") return this.t("session.checkpointDropMissing");
    return this.t(`status.${reason}` as MessageKey);
  }

  /** Announce discarded checkpoints; discards are never silent. */
  private announceCheckpointsDropped(
    dropped: { versionId: string; reason: CheckpointDropReason }[],
  ): void {
    if (dropped.length === 0) return;
    const details = dropped
      .map((drop) => {
        const ordinal = this.snapshot.versions[drop.versionId]?.ordinal;
        const label = ordinal ? `v${ordinal}` : drop.versionId.slice(0, 8);
        return `${label} (${this.checkpointDropLabel(drop.reason)})`;
      })
      .join(", ");
    this.addMessage("system", "text", this.t("session.checkpointsDropped", { details }));
  }

  /**
   * Restore checkpoints persisted by a previous session. Entries are
   * aligned with WAL version state first: cancelled / rolled-back /
   * rejected / missing versions, expired entries and over-count entries
   * are discarded (and announced), never resurrected. A corrupt file is
   * backed up, announced, and never overwritten. In WAL repair mode the
   * snapshot cannot be trusted, so entries load unpruned and the file is
   * left untouched until the ledger is repaired. The default undo target
   * becomes the newest surviving checkpoint.
   */
  private loadCheckpointsFromDisk(): void {
    const loaded = loadCheckpoints(cachePath(this.root));
    if (loaded.corrupt) {
      this.checkpointsPersistBlocked = true;
      this.addMessage(
        "system",
        "text",
        `${this.t("checkpoint.cacheCorrupt", {
          backup: loaded.corrupt.backup ?? ".jin/cache/checkpoints.json",
        })} (${loaded.corrupt.error})`,
      );
      return;
    }
    if (loaded.entries.length === 0) return;
    if (this.walRepair) {
      for (const entry of loaded.entries) {
        this.checkpoints.set(entry.versionId, { hash: entry.hash, createdAt: entry.createdAt });
      }
    } else {
      const { kept, dropped } = pruneCheckpoints(loaded.entries, {
        now: Date.now(),
        versionStatus: (versionId) => this.snapshot.versions[versionId]?.status,
      });
      for (const entry of kept) {
        this.checkpoints.set(entry.versionId, { hash: entry.hash, createdAt: entry.createdAt });
      }
      if (dropped.length > 0) {
        // Persist the pruned set so dead checkpoints do not reappear (and
        // get re-announced) on every open.
        this.announcePersistFailure("checkpoint", this.persistCheckpoints());
        this.announceCheckpointsDropped(dropped);
      }
    }
    const newest = [...this.checkpoints.entries()].sort(
      (a, b) => Date.parse(b[1].createdAt) - Date.parse(a[1].createdAt),
    )[0];
    this.lastCheckpointVersionId = newest ? newest[0] : null;
  }

  /**
   * Persist the checkpoint map to `.jin/cache/checkpoints.json`
   * atomically. Returns whether the write landed; callers surface a
   * failure instead of pretending undo will survive a restart.
   */
  private persistCheckpoints(): boolean {
    if (this.checkpointsPersistBlocked) {
      // Corrupt checkpoints.json preserved at open: never overwrite or
      // delete it. The user fixing/removing the file unblocks persistence.
      if (existsSync(checkpointsPath(cachePath(this.root)))) return false;
      this.checkpointsPersistBlocked = false;
    }
    try {
      writeCheckpoints(
        cachePath(this.root),
        [...this.checkpoints.entries()].map(([versionId, entry]) => ({
          versionId,
          hash: entry.hash,
          createdAt: entry.createdAt,
        })),
      );
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Re-align checkpoints after a WAL refresh (e.g. a cancel/rollback
   * pulled from a teammate): dead versions lose their checkpoint
   * immediately instead of lingering until the next restart. Skipped in
   * WAL repair mode, where the snapshot cannot be trusted to judge
   * versions.
   */
  private pruneCheckpointsAgainstWal(): void {
    if (this.walRepair || this.checkpoints.size === 0) return;
    const { dropped } = pruneCheckpoints(
      [...this.checkpoints.entries()].map(([versionId, entry]) => ({
        versionId,
        hash: entry.hash,
        createdAt: entry.createdAt,
      })),
      {
        now: Date.now(),
        versionStatus: (versionId) => this.snapshot.versions[versionId]?.status,
      },
    );
    if (dropped.length === 0) return;
    for (const drop of dropped) {
      this.checkpoints.delete(drop.versionId);
      if (this.lastCheckpointVersionId === drop.versionId) this.lastCheckpointVersionId = null;
    }
    this.announcePersistFailure("checkpoint", this.persistCheckpoints());
    this.announceCheckpointsDropped(dropped);
  }

  /** True while a proposal awaits a decision (in review or stale). */
  private hasPendingProposal(): boolean {
    return this.proposal?.status === "in_review" || this.proposal?.status === "stale";
  }

  /**
   * Refuse an entry point that would overwrite a pending proposal. Covers
   * stale too: a menu scan (or a fresh chat turn) must not silently replace
   * a stale proposal the user has not decided on.
   */
  private assertNoPendingProposal(errorKey: MessageKey): void {
    if (this.hasPendingProposal()) throw new Error(this.t(errorKey));
  }

  /** Mark the current proposal stale with a reason and persist it. */
  private markProposalStale(reason: ProposalStaleReason, driftedPaths?: string[]): void {
    const proposal = this.proposal;
    if (!proposal || proposal.status !== "in_review") return;
    proposal.status = "stale";
    proposal.staleReason = reason;
    if (driftedPaths) proposal.driftedPaths = driftedPaths;
    this.persistProposal();
  }

  /**
   * In-scope files that drifted from the proposal's code baseline.
   * Cached briefly for getState(); approval forces a fresh hash.
   */
  private proposalCodeDrift(force = false): string[] {
    const proposal = this.proposal;
    if (!proposal?.codeBaseline || proposal.architectureOnly) return [];
    const now = Date.now();
    if (
      !force &&
      this.codeDriftCache?.proposalId === proposal.id &&
      now - this.codeDriftCache.at < 1_000
    ) {
      return this.codeDriftCache.paths;
    }
    const paths = codeDriftPaths(this.root, proposal.codeBaseline);
    this.codeDriftCache = { proposalId: proposal.id, at: now, paths };
    return paths;
  }

  private addMessage(
    role: ChatMessage["role"],
    kind: ChatMessage["kind"],
    content: string,
    extra: Pick<
      ChatMessage,
      | "proposalId"
      | "details"
      | "images"
      | "action"
      | "toolEvents"
      | "reasoning"
      | "reasoningMs"
      | "mode"
      | "acceptanceReport"
    > = {},
  ): ChatMessage {
    // Structured turn data is re-validated/capped here so every persisted
    // message respects the chat.json volume budget, whoever built it.
    const { toolEvents, reasoning, reasoningMs, acceptanceReport, ...rest } = extra;
    const sanitizedEvents = sanitizeToolEvents(toolEvents);
    const sanitizedReport = sanitizeAcceptanceReport(acceptanceReport);
    const message: ChatMessage = {
      id: ulid(),
      role,
      kind,
      content,
      createdAt: nowIso(),
      ...rest,
      ...(sanitizedEvents ? { toolEvents: sanitizedEvents } : {}),
      ...(sanitizedReport ? { acceptanceReport: sanitizedReport } : {}),
      ...(reasoning?.trim() ? { reasoning: capReasoning(reasoning) } : {}),
      ...(reasoningMs !== undefined && reasoningMs >= 0
        ? { reasoningMs: Math.floor(reasoningMs) }
        : {}),
    };
    this.messages.push(message);
    const trimmed = trimChatMessages(this.messages);
    if (trimmed.dropped > 0) {
      // Counted and persisted so the UI can say history was truncated
      // instead of the head silently vanishing at 240 messages.
      this.messages = trimmed.messages;
      this.chatTruncatedCount += trimmed.dropped;
    }
    this.persistChat();
    return message;
  }

  /**
   * Stamp and forward one event. After close() the session is sealed: a
   * previous project's late events (teardown of a cancelled implementation,
   * watcher echoes) are dropped here instead of painting over the project
   * the user switched to. projectRoot+seq let the renderer drop anything
   * stale that still slips through.
   */
  private emitEvent(event: JinEvent): void {
    if (this.closed) return;
    this.eventSeq += 1;
    this.deps.emit({ ...event, projectRoot: this.root, seq: this.eventSeq } as JinEvent);
  }

  private emitState(): void {
    this.statePush.flushNow();
  }

  /** Agent phase transitions stay full-state events (old-renderer compat). */
  private emitAgentState(): void {
    const state = this.buildState();
    this.emittedStateVersion += 1;
    this.lastEmittedFingerprints = fingerprintAppState(state);
    state.stateVersion = this.emittedStateVersion;
    this.emitEvent({
      type: "agent",
      status: this.agentStatus,
      state,
      stateVersion: this.emittedStateVersion,
    });
  }

  /**
   * Emit the current state as a domain patch when only light domains moved
   * (progress labels, agent/scan status, metrics…); a snapshot/proposal/
   * messages change — or the first emit of the session — sends the full
   * state event exactly as before, so older renderers still receive every
   * structural change and only miss progress labels.
   */
  private emitStateNow(): void {
    const state = this.buildState();
    const diff = diffAppState(this.lastEmittedFingerprints, state);
    const baseVersion = this.emittedStateVersion;
    this.emittedStateVersion += 1;
    this.lastEmittedFingerprints = diff.fingerprints;
    state.stateVersion = this.emittedStateVersion;
    if (diff.heavy) {
      this.emitEvent({ type: "state", state, stateVersion: this.emittedStateVersion });
      return;
    }
    this.emitEvent({
      type: "state-patch",
      patch: diff.patch,
      domains: diff.domains,
      baseVersion,
      stateVersion: this.emittedStateVersion,
    });
  }

  /** Full state broadcast for the IPC layer (settings save, project open). */
  emitFullState(): void {
    const state = this.buildState();
    this.emittedStateVersion += 1;
    this.lastEmittedFingerprints = fingerprintAppState(state);
    state.stateVersion = this.emittedStateVersion;
    this.emitEvent({ type: "state", state, stateVersion: this.emittedStateVersion });
  }

  /** On-demand architecture detail for one node; null when unknown. */
  architectureNodeDetail(nodeId: string): ArchitectureNodeDetail | null {
    const node = this.snapshot.nodes[nodeId];
    if (!node) return null;
    const edges = Object.values(this.snapshot.edges);
    return {
      node,
      parent: node.parentId ? (this.snapshot.nodes[node.parentId] ?? null) : null,
      children: Object.values(this.snapshot.nodes).filter(
        (candidate) => candidate.parentId === nodeId,
      ),
      incoming: edges.filter((edge) => edge.to === nodeId),
      outgoing: edges.filter((edge) => edge.from === nodeId),
      intent: node.intentId ? (this.snapshot.intents[node.intentId] ?? null) : null,
      snapshotRecordId: this.snapshot.lastRecordId,
    };
  }

  /**
   * Throttled/deduped state push for progress ticks. `key` identifies the
   * visible progress (label + counters); repeating it paints nothing new.
   * The trailing emit always carries the latest state, and any structural
   * emitState() supersedes a pending progress push.
   */
  private emitProgressState(key: string): void {
    this.statePush.request(key);
  }

  private operationLabel(kind: OperationKind): string {
    return this.t(`operation.${kind}` as MessageKey);
  }

  /**
   * Acquire the session for one operation or refuse with an actionable
   * message naming the running operation. Refusal never touches the running
   * operation's controller, proposal, or status.
   */
  private acquireOperation(kind: OperationKind, within?: OperationHandle): OperationHandle {
    const handle = this.operations.tryAcquire(kind, within);
    if (!handle) {
      const current = this.operations.current;
      throw new Error(
        this.t("error.operationBusy", {
          current: current ? this.operationLabel(current.kind) : this.operationLabel(kind),
          requested: this.operationLabel(kind),
        }),
      );
    }
    return handle;
  }

  /** Refuse a synchronous entry point while another operation is running. */
  private assertOperationIdle(kind: OperationKind): void {
    const current = this.operations.current;
    if (current) {
      throw new Error(
        this.t("error.operationBusy", {
          current: this.operationLabel(current.kind),
          requested: this.operationLabel(kind),
        }),
      );
    }
  }

  /** Announce a capped provider Retry-After wait instead of hanging silently. */
  private retryWaitMessage(waitMs: number): string {
    return this.t("session.providerRetryWait", { seconds: Math.ceil(waitMs / 1000) });
  }

  /**
   * Unified waiting model (mid-change 18): stage + sub-progress + elapsed
   * (from startedAt, ticked by the renderer) + cancellable, for both the
   * agent and scan surfaces. Advancing a sub-step keeps the operation clock.
   */
  private setAgentWait(
    stage: WaitStage,
    label: string,
    options: { current?: number; total?: number; detail?: string; fresh?: boolean } = {},
  ): void {
    const progress = advanceWaitProgress(options.fresh ? null : this.agentStatus.progress, {
      stage,
      label,
      ...(options.current !== undefined ? { current: options.current } : {}),
      ...(options.total !== undefined ? { total: options.total } : {}),
      ...(options.detail ? { detail: options.detail } : {}),
      cancellable: true,
    });
    this.agentStatus = { ...this.agentStatus, message: label, progress };
    if (this.stream) this.stream = { ...this.stream, progress };
  }

  private setScanWait(
    stage: WaitStage,
    label: string,
    options: { current?: number; total?: number; detail?: string; fresh?: boolean } = {},
  ): void {
    const progress = advanceWaitProgress(options.fresh ? null : this.scanStatus.progress, {
      stage,
      label,
      ...(options.current !== undefined ? { current: options.current } : {}),
      ...(options.total !== undefined ? { total: options.total } : {}),
      ...(options.detail ? { detail: options.detail } : {}),
      cancellable: true,
    });
    this.scanStatus = { ...this.scanStatus, phase: "scanning", message: label, progress };
  }

  private startStream(label: string, versionId?: string): void {
    if (this.streamTimer) {
      clearTimeout(this.streamTimer);
      this.streamTimer = null;
    }
    this.streamReasoningStartedAtMs = null;
    this.streamReasoningEndedAtMs = null;
    this.streamReasoningRaw = "";
    this.stream = {
      id: this.streamId,
      label,
      content: "",
      reasoning: "",
      phase: "thinking",
      activity: [],
      toolEvents: [],
      createdAt: nowIso(),
      ...(versionId ? { versionId } : {}),
      progress: this.agentStatus.progress ?? null,
    };
    this.emitStream();
  }

  /** Replace the transient stream text. Provider deltas are accumulated by callers. */
  private updateStream(
    content: string,
    options: {
      label?: string;
      phase?: ChatStream["phase"];
      reasoning?: string;
      workerSections?: WorkerStreamSection[];
    } = {},
  ): void {
    if (!this.stream) return;
    // Reasoning timing: first non-empty text starts the clock, each change
    // extends it. Callers re-publish the same rendered reasoning on label/
    // content ticks, so compare against the raw text, not the capped copy.
    let reasoningStartedAt = this.stream.reasoningStartedAt;
    if (options.reasoning && options.reasoning !== this.streamReasoningRaw) {
      const now = Date.now();
      if (this.streamReasoningStartedAtMs === null) {
        this.streamReasoningStartedAtMs = now;
        reasoningStartedAt = new Date(now).toISOString();
      }
      this.streamReasoningEndedAtMs = now;
      this.streamReasoningRaw = options.reasoning;
    }
    this.stream = {
      ...this.stream,
      content: content.length > 12_000 ? content.slice(-12_000) : content,
      ...(options.reasoning !== undefined ? { reasoning: capReasoning(options.reasoning) } : {}),
      ...(reasoningStartedAt ? { reasoningStartedAt } : {}),
      label: options.label ?? this.stream.label,
      phase: options.phase ?? this.stream.phase,
      ...(options.workerSections ? { workerSections: options.workerSections } : {}),
      progress: this.agentStatus.progress ?? this.stream.progress ?? null,
    };
    this.scheduleStreamEmit();
  }

  /**
   * Append one tool call / error observation: a legacy activity row (last
   * 100, one-line preview) plus, for phased entries, the structured paired
   * tool event (last 200 per task). Detail previews are redacted too — a
   * shell command preview can carry a Bearer token.
   */
  private pushActivity(entry: ToolActivityInput): void {
    if (!this.stream) return;
    const detail = redactSecrets(entry.detail);
    const row: ChatStreamActivity = {
      id: ulid(),
      tool: entry.tool.slice(0, 60),
      detail: detail.length > 300 ? `${detail.slice(0, 300)}…` : detail,
      at: nowIso(),
      ...(entry.isError ? { isError: true } : {}),
    };
    const activity = [...this.stream.activity, row].slice(-100);
    const toolEvents = entry.phase
      ? applyToolActivity(this.stream.toolEvents ?? [], entry, new Date(), ulid)
      : this.stream.toolEvents;
    this.stream = {
      ...this.stream,
      activity,
      ...(toolEvents ? { toolEvents } : {}),
    };
    this.scheduleStreamEmit();
  }

  /**
   * Structured turn data to attach to the assistant message that replaces
   * the stream: settled tool events, capped reasoning, reasoning span.
   * Call before finishStream(); empty when the turn produced neither.
   */
  private captureStreamExtras(): Pick<ChatMessage, "toolEvents" | "reasoning" | "reasoningMs"> {
    if (!this.stream) return {};
    const toolEvents = finalizeToolEvents(this.stream.toolEvents ?? [], new Date());
    const reasoning = this.stream.reasoning.trim() ? this.stream.reasoning : undefined;
    const reasoningMs =
      reasoning &&
      this.streamReasoningStartedAtMs !== null &&
      this.streamReasoningEndedAtMs !== null
        ? Math.max(0, this.streamReasoningEndedAtMs - this.streamReasoningStartedAtMs)
        : undefined;
    return {
      ...(toolEvents.length > 0 ? { toolEvents } : {}),
      ...(reasoning ? { reasoning } : {}),
      ...(reasoningMs !== undefined ? { reasoningMs } : {}),
    };
  }

  private scheduleStreamEmit(): void {
    if (!this.streamTimer) {
      this.streamTimer = setTimeout(() => {
        this.streamTimer = null;
        this.emitStream();
      }, 45);
      this.streamTimer.unref?.();
    }
  }

  private emitStream(): void {
    this.emitEvent({ type: "stream", stream: this.stream });
  }

  private finishStream(): void {
    if (this.streamTimer) {
      clearTimeout(this.streamTimer);
      this.streamTimer = null;
    }
    this.streamReasoningStartedAtMs = null;
    this.streamReasoningEndedAtMs = null;
    this.streamReasoningRaw = "";
    if (!this.stream) return;
    this.stream = null;
    this.emitStream();
  }

  private proposalStatus(): ProposalView["status"] {
    const proposal = this.proposal;
    if (!proposal) return "approved";
    if (proposal.status === "in_review") {
      if (hashSnapshot(this.snapshot) !== proposal.baseHash) {
        this.markProposalStale("architecture");
      } else {
        // Hand edits to in-scope code during review stale the proposal too:
        // approving would otherwise silently implement against new code.
        const drifted = this.proposalCodeDrift();
        if (drifted.length > 0) this.markProposalStale("code", drifted);
      }
    }
    return proposal.status;
  }

  private proposalView(): ProposalView | null {
    if (!this.proposal) return null;
    const authorizedPaths = [
      ...implementationScopePaths(
        this.proposal.intent,
        this.proposal.ops,
        this.proposal.touches,
        this.proposal.targetSnapshot,
        this.proposal.baseSnapshot,
      ),
    ].sort();
    const architectureOnly = Boolean(
      this.proposal.architectureOnly || this.proposal.intent.mode === "architecture",
    );
    return {
      id: this.proposal.id,
      intent: this.proposal.intent,
      ops: this.proposal.ops,
      touches: this.proposal.touches,
      baseSnapshot: this.proposal.baseSnapshot,
      targetSnapshot: this.proposal.targetSnapshot,
      baseHash: this.proposal.baseHash,
      targetHash: this.proposal.targetHash,
      diffHash: this.proposal.diffHash,
      diff: this.proposal.diff,
      risks: this.proposal.risks,
      warnings: this.proposal.warnings ?? [],
      reusePlan: this.proposal.reusePlan,
      createdAt: this.proposal.createdAt,
      status: this.proposalStatus(),
      architectureOnly,
      ...(this.proposal.revisionDiff ? { revisionDiff: this.proposal.revisionDiff } : {}),
      ...(this.proposal.staleReason ? { staleReason: this.proposal.staleReason } : {}),
      ...(this.proposal.driftedPaths?.length ? { driftedPaths: this.proposal.driftedPaths } : {}),
      // Exact authorization, from the same scope function implementation
      // enforces (task files + ops + touches + node intents + test
      // companions) — the review whitelist must match what approval grants.
      authorizedPaths,
      // Pre-implementation estimate at review time (item 33); graph-only
      // proposals implement nothing, so they carry no estimate.
      costEstimate: architectureOnly
        ? null
        : this.proposalCostEstimate(this.proposal, authorizedPaths),
      // One ordinal source for every surface: the proposal's base snapshot.
      ordinal:
        Math.max(
          0,
          ...Object.values(this.proposal.baseSnapshot.versions).map(
            (version) => version.ordinal ?? 0,
          ),
        ) + 1,
    };
  }

  private scanStatusSummary(scan: ScanResult, lspFacts: LspFacts | null = null): string {
    // Cap the inline list but never swallow the rest silently.
    const warnings =
      scan.warnings.slice(0, 3).join(" ") +
      (scan.warnings.length > 3
        ? this.t("scan.moreWarnings", { count: scan.warnings.length - 3 })
        : "");
    const base = warnings
      ? this.t("scan.summaryWarnings", {
          files: scan.stats.files,
          nodes: scan.stats.nodes,
          warnings,
        })
      : this.t("scan.summary", {
          files: scan.stats.files,
          symbols: scan.stats.symbols,
          nodes: scan.stats.nodes,
        });
    if (!lspFacts || lspFacts.servers.length === 0) return base;
    const lsp = lspFacts.servers
      .map((server) =>
        server.error
          ? this.t("scan.lspServerError", { id: server.id, error: server.error })
          : this.t("scan.lspServer", {
              id: server.id,
              symbols: server.symbols,
              diagnostics: server.diagnostics,
            }),
      )
      .join("; ");
    return this.t("scan.lsp", { base, servers: lsp });
  }

  /**
   * Prompt once per missing language server (install or skip — LSP is
   * optional, structural analysis continues either way). Called when
   * entering a project (refreshFacts) and when an implementation's
   * scope introduces a language whose server is missing, so a new
   * Rust project hears about rust-analyzer mid-task instead of
   * silently degrading.
   */
  private announceMissingLsp(files: readonly string[], proposalId?: string): void {
    if (files.length === 0) return;
    // Best-effort prompt: never let LSP detection break implementation.
    let missing;
    try {
      missing = detectLanguageServers(files, this.marketplace.specs()).filter(
        (server) => server.status === "missing" && !this.announcedMissingLsp.has(server.id),
      );
    } catch {
      return;
    }
    if (missing.length === 0) return;
    for (const server of missing) this.announcedMissingLsp.add(server.id);
    const details = missing
      .map((server) => `- ${server.language}: ${server.installHint}`)
      .join("\n");
    this.addMessage("assistant", "text", this.t("session.lspMissingPrompt", { details }), {
      ...(proposalId ? { proposalId } : {}),
      action: "open-lsp-settings",
    });
  }

  private async refreshFacts(signal?: AbortSignal): Promise<ScanResult> {
    this.setScanWait("scan-files", this.t("wait.scanFiles"), { fresh: !this.scanStatus.progress });
    this.emitState();
    const listingOutcome = await listSourceFilesInWorker(this.root, this.config, { signal });
    const listing = listingOutcome.result;
    this.setScanWait("scan-files", this.t("wait.scanFiles"), {
      current: listing.files.length,
      total: listing.files.length,
    });
    const specs = this.marketplace.specs();
    this.lsp = detectLanguageServers(listing.files, specs);
    this.announceMissingLsp(listing.files);
    let lspFacts: LspFacts | null = null;
    if (!signal?.aborted && this.lsp.some((status) => status.status === "available")) {
      this.setScanWait("scan-lsp", this.t("wait.scanLsp"));
      this.emitState();
      try {
        lspFacts = await collectLspFacts(this.root, listing.files, this.lsp, {
          signal,
          maxFilesPerServer: 60,
          timeoutMs: 9000,
          specs,
        });
      } catch (error) {
        lspFacts = {
          symbols: [],
          diagnostics: [],
          servers: [],
          collectedAt: new Date().toISOString(),
        };
        this.scanStatus = {
          ...this.scanStatus,
          message: this.t("scan.lspUnavailable", {
            message: error instanceof Error ? error.message : String(error),
          }),
        };
      }
    }
    this.lastLspFacts = lspFacts;
    const lspByPath = new Map<
      string,
      Array<{
        name: string;
        kind: "method" | "field" | "property" | "section";
        line?: number;
        character?: number;
      }>
    >();
    for (const symbol of lspFacts?.symbols ?? []) {
      const list = lspByPath.get(symbol.path);
      const fact = {
        name: symbol.name,
        kind: symbol.kind,
        line: symbol.line,
        character: symbol.character,
      };
      if (list) list.push(fact);
      else lspByPath.set(symbol.path, [fact]);
    }
    this.setScanWait("scan-files", this.t("wait.scanFiles"), {
      current: listing.files.length,
      total: listing.files.length,
    });
    this.emitState();
    const previousManifest = readScanManifest(cachePath(this.root));
    this.previousManifest = previousManifest;
    const scanOutcome = await scanProjectInWorker(this.root, this.config, {
      signal,
      lspFacts: lspByPath,
      manifest: previousManifest,
    });
    const scan = scanOutcome.result;
    // Worker failure falls back to a main-thread scan; say so in the scan
    // warnings instead of silently blocking the UI thread (C batch 9).
    const fallbackReason = scanOutcome.fallbackReason ?? listingOutcome.fallbackReason;
    if (fallbackReason) {
      scan.warnings.push(this.t("scan.workerFallback", { message: fallbackReason }));
    }
    this.scanResult = scan;
    this.recordCrossProjectIndex();
    // Architecture drift: compare the approved graph against the fresh
    // structural scan. Major/stale drift surfaces as a scan warning with an
    // incremental rescan scope; minor drift is recorded silently so the
    // graph can be refreshed without nagging on every hand edit.
    this.lastArchitectureDrift = assessArchitectureDrift({
      nodes: this.snapshot.nodes,
      previousManifest,
      currentManifest: scan.manifest,
    });
    if (
      this.lastArchitectureDrift.warning &&
      (this.lastArchitectureDrift.severity === "major" ||
        this.lastArchitectureDrift.severity === "stale")
    ) {
      scan.warnings.push(this.lastArchitectureDrift.warning);
    }
    void this.rag.update(this.root, scan, this.snapshot).catch((error: unknown) => {
      // The RAG index is a cache; a BGE model load failure must never block
      // the scan. Log and continue with the feature-hash vectors.
      try {
        console.error("Jin: RAG index update failed:", error);
      } catch {
        // ignore
      }
    });
    try {
      writeScanManifest(cachePath(this.root), scan.manifest);
    } catch (error) {
      scan.warnings.push(
        this.t("scan.manifestWrite", {
          message: error instanceof Error ? error.message : String(error),
        }),
      );
    }
    if (lspFacts) {
      try {
        this.lspStore.replaceAll(lspFacts);
      } catch (error) {
        scan.warnings.push(
          this.t("scan.lspCacheWrite", {
            message: error instanceof Error ? error.message : String(error),
          }),
        );
      }
    }
    this.scanStatus = {
      phase: "ready",
      files: scan.stats.files,
      symbols: scan.stats.symbols,
      nodes: scan.stats.nodes,
      edges: scan.stats.edges,
      message: this.scanStatusSummary(scan, lspFacts),
      updatedAt: scan.scannedAt,
      semanticRetryPending: this.scanStatus.semanticRetryPending,
      firstScanComplete: this.scanStatus.firstScanComplete,
      emptyProject: scan.stats.files === 0,
      architectureIncomplete: this.scanStatus.architectureIncomplete,
      // Drift banner (item 5): minor drift is visible too now, with the
      // incremental scope; fresh clears it.
      drift: this.driftBanner(),
    };
    this.emitState();
    return scan;
  }

  private applyTouchColors(diff: ArchDiff, touches: readonly Touch[], target: ArchSnapshot): void {
    const color = (startId: string): void => {
      let node: ArchNode | undefined = target.nodes[startId];
      const seen = new Set<string>();
      while (node && !seen.has(node.id)) {
        seen.add(node.id);
        if (!diff.colors[node.id]) diff.colors[node.id] = "modified";
        node = node.parentId ? target.nodes[node.parentId] : undefined;
      }
    };
    for (const touch of touches) color(touch.facetId ?? touch.nodeId);
    diff.summary.affected = Object.keys(diff.colors).length;
  }

  private makeProposal(
    intent: Intent,
    ops: ArchOp[],
    touches: Touch[],
    reusePlan: ReusePlan | null,
  ): InternalProposal {
    const base = cloneSnapshot(this.snapshot);
    const preview = previewOps(base, ops, intent.versionId);
    if (preview.conflicts.length > 0) {
      throw new Error(
        this.t("error.proposalConflicts", { conflicts: preview.conflicts.join("; ") }),
      );
    }
    const target = preview.snapshot;
    const intentConflicts = applyIntent(target, intent);
    if (intentConflicts.length > 0) {
      throw new Error(
        this.t("error.intentTargetsMissing", {
          conflicts: intentConflicts.map((item) => item.message).join("; "),
        }),
      );
    }
    for (const touch of touches) {
      const conflict = applyTouch(target, touch);
      if (conflict) throw new Error(conflict.message);
    }
    const baseHash = hashSnapshot(base);
    const targetHash = hashSnapshot(target);
    const diffHash = diffHashForChanges(intent, ops, touches);
    const diff = diffSnapshots(base, target);
    this.applyTouchColors(diff, touches, target);
    const risks = riskHints(base, target, diff);
    // Code baseline for drift detection at approval/restore time. Graph-only
    // (architecture-mode) proposals never implement, so they skip the hashing.
    const codeBaseline =
      intent.mode === "architecture"
        ? undefined
        : captureCodeBaseline(
            this.root,
            implementationScopePaths(intent, ops, touches, target, base),
          );
    return {
      id: intent.versionId,
      intent,
      ops,
      touches,
      baseSnapshot: base,
      targetSnapshot: target,
      baseHash,
      targetHash,
      diffHash,
      diff,
      risks,
      reusePlan,
      createdAt: nowIso(),
      status: "in_review",
      ...(codeBaseline ? { codeBaseline } : {}),
    };
  }

  private makeIntent(
    plan: PlanDraft,
    versionId: string,
    nodeIntents: Intent["nodeIntents"],
  ): Intent {
    const taskIds = new Map(plan.tasks.map((task) => [task.title, ulid()]));
    const tasks: IntentTask[] = plan.tasks.length
      ? plan.tasks.map((task) => ({
          id: taskIds.get(task.title) ?? ulid(),
          title: task.title,
          status: "pending",
          dependsOn: (task.dependsOn ?? []).map(
            (dependency) => taskIds.get(dependency) ?? dependency,
          ),
          acceptance: task.acceptance,
          ...(task.assertions?.length ? { assertions: task.assertions } : {}),
          ...(task.browserAssertions?.length ? { browserAssertions: task.browserAssertions } : {}),
          files: task.files,
        }))
      : [
          {
            id: ulid(),
            title: plan.title,
            status: "pending",
            dependsOn: [],
            acceptance: [this.t("session.taskAcceptance")],
          },
        ];
    return {
      id: ulid(),
      versionId,
      title: plan.title,
      goal: plan.goal,
      tasks,
      nodeIntents,
      author: this.currentActor(),
      createdAt: nowIso(),
      mode: "code",
    };
  }

  private touchesForIntent(
    nodeIntents: Intent["nodeIntents"],
    ops: readonly ArchOp[],
    intent: Intent,
  ): Touch[] {
    const structural = new Set<string>();
    for (const op of ops) {
      if (op.op === "node.add") structural.add(op.node.id);
      else if (op.op === "node.update" || op.op === "node.remove") structural.add(op.id);
    }
    const touches: Touch[] = [];
    const seen = new Set<string>();
    for (const nodeIntent of nodeIntents) {
      const targetId = nodeIntent.facetId ?? nodeIntent.nodeId;
      if (structural.has(targetId) || seen.has(targetId)) continue;
      const target = this.snapshot.nodes[targetId];
      if (!target) continue;
      const nodeId = nodeIntent.facetId
        ? (this.snapshot.nodes[nodeIntent.facetId]?.parentId ?? nodeIntent.nodeId)
        : nodeIntent.nodeId;
      if (!this.snapshot.nodes[nodeId]) continue;
      seen.add(targetId);
      touches.push({
        id: ulid(),
        versionId: intent.versionId,
        intentId: intent.id,
        nodeId,
        facetId: nodeIntent.facetId ?? null,
        reason: nodeIntent.statement,
        codeRefs: target.file ? [target.file] : target.path ? [target.path] : [],
        tests: [],
        actor: this.currentActor(),
        createdAt: nowIso(),
      });
    }
    return touches;
  }

  private languageCheck(): ImplementationCheck | null {
    const facts = this.lastLspFacts;
    if (!facts || facts.servers.length === 0) return null;
    const name = this.t("session.languageDiagnostics");
    const failed = facts.servers.filter((server) => server.error);
    if (failed.length === facts.servers.length) {
      return {
        name,
        status: "skip",
        detail: failed.map((server) => `${server.id}: ${server.error ?? "unavailable"}`).join("; "),
      };
    }
    const errors = facts.diagnostics.filter((diagnostic) => diagnostic.severity === "error");
    if (errors.length > 0) {
      return {
        name,
        status: "fail",
        detail: this.t("session.diagnosticsErrors", {
          count: errors.length,
          details: errors
            .slice(0, 4)
            .map((diagnostic) => `${diagnostic.path}:${diagnostic.line} ${diagnostic.message}`)
            .join("; "),
        }),
      };
    }
    const totals = facts.servers
      .filter((server) => !server.error)
      .map((server) => `${server.id}: ${server.symbols} symbols`)
      .join("; ");
    return {
      name,
      status: "pass",
      detail: totals || this.t("session.noDiagnosticErrors"),
    };
  }

  private async ensureScan(signal?: AbortSignal): Promise<ScanResult> {
    if (this.scanResult) return this.scanResult;
    return this.refreshFacts(signal);
  }

  /**
   * A drift amendment is only meaningful for a version whose latest
   * implementation actually failed the drift check. Test/lint failures and op
   * conformance failures are fixed in code, not by editing architecture.
   */
  private requireAmendmentTarget(versionId: string): {
    version: VersionState;
    implementation: ImplementationRecord;
    intent: Intent;
  } {
    const version = this.snapshot.versions[versionId];
    if (!version) throw new Error(this.t("error.unknownVersion", { id: versionId }));
    if (version.status !== "implemented") {
      throw new Error(this.t("error.amendOnlyImplemented"));
    }
    const implementation = latestImplementation(this.snapshot, version);
    if (!implementation || !hasFailedDrift(implementation)) {
      throw new Error(this.t("error.noDriftToAmend"));
    }
    const intent = this.snapshot.intents[version.intentId];
    if (!intent) throw new Error(this.t("error.versionNoIntent"));
    return { version, implementation, intent };
  }

  /**
   * Compact older conversation turns. Local trim (deterministic, model-free)
   * is preferred; an LLM handoff summary is used only when trim alone cannot
   * fit the local budget, or when the user explicitly chose LLM mode. Failure
   * never blocks the turn: the planner falls back to the recent-window history.
   */
  private async compactConversation(
    provider: ProviderConfig,
    policy: CompactionPolicy,
    mode: "auto" | "trim" | "llm" = "auto",
    signal?: AbortSignal,
  ): Promise<void> {
    const compactable: CompactableMessage[] = this.messages
      .filter((message) => message.kind === "text" || message.kind === "proposal")
      .map((message) => ({ id: message.id, role: message.role, content: message.content }));
    const { older, recent } = splitForCompaction(compactable, policy.keepTurns);
    if (older.length === 0) return;
    const previousSummary = this.conversationSummary;
    const before = estimateMessagesTokens(compactable) + estimateTokens(previousSummary);
    const afterTokens = estimateMessagesTokens(recent);
    // Local trim is deterministic and needs no model; escalate to an LLM
    // handoff summary only when trimming alone cannot fit the local budget.
    const localBudget = compactionThreshold(policy);
    const strategy = chooseCompaction(older, mode, localBudget, previousSummary);
    if (strategy === "none") return;
    if (signal?.aborted) throw abortError();
    let summary = "";
    if (strategy === "trim") {
      // Merge, never overwrite: the previous summary holds the earliest
      // decisions and must survive a second compaction.
      summary = mergeSummaries(previousSummary, trimConversation(older));
    } else {
      try {
        // The previous summary is summarizer input, so the LLM folds the
        // earliest decisions into the new summary instead of replacing them.
        // The operation signal makes the (up to 90s) summary cancellable.
        summary = clipSummary(
          await summarizeConversation(
            this.routedProvider(provider, "summary", {
              promptTokens: before,
              completionTokens: 2000,
            }).provider,
            older,
            { signal, previousSummary },
          ),
        );
      } catch (error) {
        // A user Stop during compaction deletes nothing and writes nothing:
        // the caller settles the turn as cancelled with history intact.
        if (signal?.aborted) throw abortError();
        // An LLM that refuses to compact must not deadlock the turn: fall
        // back to local trim so the conversation always gets smaller.
        summary = mergeSummaries(previousSummary, trimConversation(older));
        logLlm({
          event: "error",
          phase: "compact",
          provider: provider.kind,
          model: provider.model,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    // Last abort check before any mutation: cancelling compaction must not
    // delete messages or write a half-applied summary.
    if (signal?.aborted) throw abortError();
    this.conversationSummary = summary;
    this.compactionCount += 1;
    // Delete by message id, never by content: a recent "继续" must not be
    // removed just because an older compacted turn said the same thing.
    const olderIds = new Set(older.map((message) => message.id).filter(Boolean));
    this.messages = this.messages.filter((message) => !olderIds.has(message.id));
    // Summary + remaining messages persist together (persistChat), so a
    // restart keeps both instead of losing the summary with the history.
    this.persistChat();
    this.addMessage(
      "system",
      "text",
      this.t("session.compacted", {
        before,
        after: afterTokens + estimateTokens(summary),
        turns: older.length,
      }),
    );
    logLlm({
      event: "compact",
      phase: "compact",
      provider: provider.kind,
      model: provider.model,
      promptTokens: before,
      completionTokens: afterTokens,
      responsePreview: clipPreview(`${strategy}: ${summary}`, 300),
    });
  }

  async sendMessage(
    text: string,
    images: readonly string[] = [],
    mode: ChatMode = "change",
  ): Promise<AppState> {
    // The mode is per-turn, captured at send time: switching the composer
    // chip while a turn runs (or while turns queue) never rewrites a turn
    // that was already sent.
    return mode === "readonly"
      ? this.sendReadonlyMessage(text, images)
      : this.sendMessageInternal(text, images, {});
  }

  /** LSP symbol lookup shared by implementation workers and read-only Q&A. */
  private lspSymbolsFor(
    path: string,
    query: string,
    limit: number,
  ): Array<{ name: string; kind: string; line?: number; detail: string }> {
    const all = this.lastLspFacts?.symbols ?? [];
    const byPath = all.filter((symbol) => symbol.path === path);
    const filtered = query
      ? byPath.filter((symbol) => symbol.name.toLowerCase().includes(query.toLowerCase()))
      : byPath;
    return filtered.slice(0, limit).map((symbol) => ({
      name: symbol.name,
      kind: symbol.kind,
      ...(symbol.line !== undefined ? { line: symbol.line } : {}),
      detail: symbol.detail,
    }));
  }

  /** LSP diagnostics lookup shared by implementation workers and read-only Q&A. */
  private lspDiagnosticsFor(
    path?: string,
    severity?: "error" | "warning" | "info",
    limit?: number,
  ): Array<{
    path: string;
    line: number;
    character: number;
    severity: string;
    message: string;
    source: string;
  }> {
    const all = this.lastLspFacts?.diagnostics ?? [];
    let filtered = path ? all.filter((entry) => entry.path === path) : all;
    if (severity) filtered = filtered.filter((entry) => entry.severity === severity);
    return filtered.slice(0, limit ?? 30);
  }

  /**
   * One read-only Q&A turn: pure consultation over the existing Eko tool
   * loop, restricted to read tools. It never plans, never creates a
   * proposal or WAL version, never compacts/deletes history, and never
   * triggers a scan refresh (which writes manifest/LSP/RAG caches) — the
   * only writes are the chat history itself, attached-image files, and the
   * usage ledger. A pending proposal does not block it (asking about the
   * proposal under review is a primary use) and is left untouched.
   *
   * WAL repair mode refuses it: the architecture facts it answers from are
   * folded from the WAL, which is exactly what repair mode cannot trust
   * (snapshot empty or fatally conflicted), so an answer could present a
   * partial architecture as fact. The error tells the user how to repair.
   */
  private async sendReadonlyMessage(text: string, images: readonly string[]): Promise<AppState> {
    const trimmed = text.trim();
    const request = trimmed || (images.length ? this.t("chat.imageOnlyTurn") : "");
    if (!request) return this.getState();
    if (this.walRepair) {
      throw new Error(this.t("error.readonlyWalRepair"));
    }
    if (!this.scanStatus.firstScanComplete) {
      throw new Error(this.t("error.firstScanRequired"));
    }
    const operation = this.acquireOperation("readonly");
    try {
      const provider = this.deps.settings.providerConfig();
      if (!isProviderConfigured(provider)) {
        throw new Error(this.t("error.providerRequired"));
      }
      const signal = operation.signal;
      const prepared = prepareChatImages(images, {
        root: this.root,
        cacheDir: cachePath(this.root),
      });
      if (!trimmed && images.length > 0 && prepared.refs.length === 0) {
        throw new Error(this.t("session.imageRejected", { details: prepared.rejected.join("; ") }));
      }
      const userMessage = this.addMessage("user", "text", trimmed, {
        mode: "readonly",
        ...(prepared.refs.length ? { images: prepared.refs } : {}),
      });
      if (prepared.rejected.length > 0) {
        this.addMessage(
          "system",
          "text",
          this.t("session.imageRejected", { details: prepared.rejected.join("; ") }),
        );
      }
      // Deliberately not lastUserImages: a question's attachments must not
      // leak into a later implementation run.
      this.agentStatus = { phase: "answering", message: this.t("session.readonlyAnswering") };
      this.setAgentWait("readonly", this.t("wait.readonly"), { fresh: true });
      this.emitAgentState();
      // History by token budget, summary first — but no compaction: a
      // read-only turn must not delete or rewrite earlier history. The
      // budget selection caps the prompt; a later change turn compacts.
      const policy: CompactionPolicy = {
        contextWindow: provider.contextWindow,
        ratio: provider.compactionRatio,
        keepTurns: 8,
      };
      const selected = selectHistoryWithinBudget(
        this.messages
          .filter(
            (message) =>
              message.id !== userMessage.id &&
              (message.kind === "text" || message.kind === "proposal"),
          )
          .map((message) => ({ role: message.role, content: message.content })),
        compactionThreshold(policy),
        { summary: summaryPrompt(this.conversationSummary) },
      );
      const pending = this.hasPendingProposal() ? this.proposal : null;
      const proposalContext = pending
        ? [
            "PENDING PROPOSAL UNDER REVIEW (not approved; the user may be asking about it — do not treat it as decided, and do not modify it):",
            `Title: ${pending.intent.title}`,
            `Goal: ${pending.intent.goal}`,
            ...pending.intent.tasks.map(
              (task) =>
                `- Task: ${task.title}${task.files?.length ? ` (files: ${task.files.join(", ")})` : ""}`,
            ),
            `Architecture ops in the proposal: ${pending.ops.length}`,
          ].join("\n")
        : "";
      const historyBlock = selected.history.length
        ? [
            "CONVERSATION SO FAR (oldest first):",
            ...selected.history.map((message) => `[${message.role}] ${message.content}`),
          ].join("\n\n")
        : "";
      const task = [
        historyBlock,
        // Architecture facts injected up front (same summary the coder
        // gets), so simple questions need no tool call at all.
        architectureSummary(this.snapshot, pending?.intent ?? null),
        proposalContext,
        mentionContext(request, this.root).block,
        `QUESTION:\n${request}`,
      ]
        .filter(Boolean)
        .join("\n\n");
      const language = this.deps.settings.get().language;
      const rules = this.agentRules();
      const system = [
        "You are Jin, an architecture-oriented coding agent. This conversation is currently in read-only Q&A mode: for this turn you only answer questions about the project — no file writes, no shell, no proposal, no WAL entry. That is a mode the user selected for this conversation, not what Jin is: never describe yourself as a read-only Q&A agent or imply Jin cannot modify code. Your tools this turn are read-only (architecture facts, LSP symbols/diagnostics, code search, file reads, grep/glob).",
        "Rules:",
        "- Greetings and small talk get a short, natural reply. Do not recite the mode restrictions or your capabilities unless the user asks what you can do or asks for a change.",
        "- Answer the question directly, grounded in the architecture facts and code you inspect. Cite concrete file paths (and symbols/lines where useful).",
        TOOL_HIERARCHY_RULES,
        "- If the injected architecture summary already answers the question, answer directly with no tool call. If you need any lookup, your first tool call MUST be architecture with a query (or lsp_symbols for a known file) — lower-tier lookups are rejected by the tool layer until then.",
        "- If the facts do not answer it, say what you could not verify instead of guessing.",
        "- If the user asks you to make a change, explain briefly that the current read-only mode does not make changes and they can switch the composer to Change request mode; still answer any informational part.",
        `- Reply in ${language === "zh" ? "Chinese" : "the user's language"}. Use Markdown where it helps.`,
        ...(rules ? [`\nRULES FROM AGENTS.md (respect while answering):\n${rules}`] : []),
      ].join("\n");
      const settings = this.deps.settings.get();
      let streamed = "";
      let reasoning = "";
      this.startStream(this.t("chat.streamReadonly"));
      const readonlyProvider = this.routedProvider(provider as ProviderConfig, "readonly");
      try {
        const result = await runEkoCoder({
          root: this.root,
          readOnly: true,
          allowedPaths: [],
          provider: readonlyProvider.provider,
          system,
          task,
          temperature: settings.agent.temperature,
          maxTokens: settings.agent.maxTokens,
          signal,
          snapshot: this.snapshot,
          intent: pending?.intent ?? null,
          ops: pending?.ops ?? [],
          reusePlan: null,
          searchCode: (query, limit) => this.rag.search(query, limit ?? 8),
          lspSymbols: (path, query, limit) => this.lspSymbolsFor(path, query, limit),
          lspDiagnostics: (path, severity, limit) => this.lspDiagnosticsFor(path, severity, limit),
          // No mcpTools, no web search: Q&A stays inside the project.
          images: prepared.dataUrls,
          maxSteps: settings.agent.maxSteps ?? 32,
          onStep: (step, total) => {
            if (signal.aborted) return;
            this.setAgentWait("readonly", this.t("wait.readonlyStep", { current: step, total }), {
              current: step,
              total,
            });
            this.emitProgressState(`readonly-step:${step}/${total}`);
          },
          onRetryWait: (wait) => {
            if (signal.aborted) return;
            this.agentStatus = {
              phase: "answering",
              message: this.retryWaitMessage(wait.waitMs),
            };
            this.setAgentWait("retry-wait", this.retryWaitMessage(wait.waitMs));
            this.emitState();
          },
          onUsage: (usage) => this.recordUsage("readonly", readonlyProvider.provider.model, usage),
          onThinking: (thinking) => {
            if (signal.aborted) return;
            reasoning = thinking;
            this.updateStream(streamed, {
              reasoning,
              label: this.t("chat.streamReadonly"),
              ...(streamed ? {} : { phase: "thinking" as const }),
            });
          },
          onText: (answer) => {
            if (signal.aborted) return;
            streamed = answer;
            this.updateStream(streamed, {
              reasoning,
              label: this.t("chat.streamReadonly"),
              phase: "responding",
            });
          },
          onActivity: (entry) => {
            if (signal.aborted) return;
            this.pushActivity(entry);
          },
          onProgress: (message) => {
            if (signal.aborted) return;
            this.agentStatus = { phase: "answering", message };
            this.updateStream(streamed, { reasoning, label: message, phase: "thinking" });
            this.emitProgressState(`readonly-progress:${message}`);
          },
        });
        const extras = this.captureStreamExtras();
        this.finishStream();
        if (signal.aborted) {
          // Resolved just as the user stopped: keep the partial answer,
          // labelled stopped, like a cancelled planning turn.
          const draft = streamed.trim() || result.summary.trim();
          if (draft) {
            this.addMessage(
              "assistant",
              "text",
              stoppedMessage(draft, this.t("session.turnStopped")),
              { ...extras, mode: "readonly" },
            );
          }
          this.agentStatus = this.emptyAgentStatus();
          this.emitState();
          return this.getState();
        }
        // Eko returns the literal "Unfinished" when the step budget runs
        // out; never surface that as the answer.
        const answer =
          result.summary.trim() === "Unfinished"
            ? (streamed.trim() !== "Unfinished" ? streamed.trim() : "") ||
              this.t("session.readonlyUnfinished")
            : result.summary;
        this.addMessage("assistant", "text", answer, {
          ...extras,
          mode: "readonly",
        });
        this.agentStatus = this.emptyAgentStatus();
        this.emitState();
        return this.getState();
      } catch (error) {
        const extras = this.captureStreamExtras();
        this.finishStream();
        if (signal.aborted) {
          const draft = streamed.trim();
          if (draft) {
            this.addMessage(
              "assistant",
              "text",
              stoppedMessage(draft, this.t("session.turnStopped")),
              { ...extras, mode: "readonly" },
            );
          }
          this.agentStatus = this.emptyAgentStatus();
          this.emitState();
          return this.getState();
        }
        const message = this.errorMessage(error);
        this.agentStatus = { phase: "error", message };
        this.addMessage(
          "assistant",
          "error",
          streamed.trim()
            ? `${streamed.trim()}\n\n${this.t("session.readonlyFailed", { message })}`
            : this.t("session.readonlyFailed", { message }),
          {
            details: error instanceof ProviderError ? error.details : undefined,
            ...extras,
            mode: "readonly",
          },
        );
        this.emitState();
        return this.getState();
      }
    } finally {
      operation.release();
    }
  }

  /**
   * One planning turn. `replanOf` covers both increment paths — the
   * stale-proposal re-plan and the review "request changes" revision
   * (mid-change 13): the pending proposal stays in place (and persisted)
   * until a fresh proposal actually replaces it, and the original plan
   * structure rides into the planner prompt via extraHistory instead of
   * being regenerated blind. Failure, Stop, or a chat-only degradation
   * therefore keeps the original proposal reviewable.
   */
  private async sendMessageInternal(
    text: string,
    images: readonly string[],
    options: {
      displayText?: string;
      extraHistory?: string;
      replanOf?: InternalProposal;
      replanNote?: string;
      replanKind?: "stale" | "changes";
    },
  ): Promise<AppState> {
    const trimmed = text.trim();
    // Pure-image turns are real turns: the planner gets an explicit
    // image-only request instead of the old silent `if (!request) return`
    // that swallowed the attachments with no error.
    const request = trimmed || (images.length ? this.t("chat.imageOnlyTurn") : "");
    if (!request) return this.getState();
    this.assertWalWritable();
    if (!this.scanStatus.firstScanComplete) {
      throw new Error(this.t("error.firstScanRequired"));
    }
    // A pending proposal (in review OR stale) blocks a fresh turn: sending
    // must not silently overwrite a proposal awaiting a decision. The
    // re-plan/revision path is the one exception, for its own proposal.
    if (this.hasPendingProposal() && this.proposal !== options.replanOf) {
      throw new Error(this.t("error.approveOrRejectFirst"));
    }
    // Mutual exclusion: a scan/implementation/etc. already owning the
    // session refuses this turn instead of having its controller/proposal
    // overwritten. Acquired before any await (compaction included) so two
    // concurrent entries cannot both pass the check.
    const operation = this.acquireOperation("planning");
    try {
      const provider = this.deps.settings.providerConfig();
      if (!isProviderConfigured(provider)) {
        throw new Error(this.t("error.providerRequired"));
      }
      const signal = operation.signal;
      // Images land in files; the message keeps only refs. Rejections
      // (count/size/type) are reported, never silently dropped.
      const prepared = prepareChatImages(images, {
        root: this.root,
        cacheDir: cachePath(this.root),
      });
      if (!trimmed && images.length > 0 && prepared.refs.length === 0) {
        throw new Error(this.t("session.imageRejected", { details: prepared.rejected.join("; ") }));
      }
      // The user's message goes on screen FIRST. Compaction (an LLM summary
      // can take up to 90s) runs after, inside the planning operation, so
      // the interface never looks unresponsive and Stop cancels it.
      const userMessage = this.addMessage("user", "text", options.displayText ?? trimmed, {
        mode: "change",
        ...(prepared.refs.length ? { images: prepared.refs } : {}),
      });
      if (prepared.rejected.length > 0) {
        this.addMessage(
          "system",
          "text",
          this.t("session.imageRejected", { details: prepared.rejected.join("; ") }),
        );
      }
      this.lastUserImages = prepared.dataUrls;
      this.agentStatus = { phase: "planning", message: this.t("session.planning") };
      this.setAgentWait("planning", this.t("wait.planning"), { fresh: true });
      this.emitAgentState();
      // Codex-style context management: estimate the conversation size and
      // compact older turns into a handoff summary before they overflow the
      // model's window. The summary persists with the chat cache.
      const policy: CompactionPolicy = {
        contextWindow: provider.contextWindow,
        ratio: provider.compactionRatio,
        keepTurns: 8,
      };
      const compactable: CompactableMessage[] = this.messages
        .filter((message) => message.kind === "text" || message.kind === "proposal")
        .map((message) => ({ id: message.id, role: message.role, content: message.content }));
      const conversationTokens =
        estimateMessagesTokens(compactable) + estimateTokens(this.conversationSummary);
      if (shouldCompact(compactable, policy) || conversationTokens > compactionThreshold(policy)) {
        this.agentStatus = { phase: "planning", message: this.t("session.compacting") };
        this.setAgentWait("compacting", this.t("wait.compacting"));
        this.emitState();
        try {
          await this.compactConversation(
            provider as ProviderConfig,
            policy,
            provider.compactionMode ?? "auto",
            signal,
          );
        } catch (error) {
          if (signal.aborted) {
            // Stop during compaction: nothing was deleted, no proposal is
            // fabricated, and the user's message stays on screen.
            this.addMessage("assistant", "text", this.t("session.compactionCancelled"), {
              mode: "change",
            });
            this.agentStatus = this.emptyAgentStatus();
            this.emitState();
            return this.getState();
          }
          throw error;
        }
        this.agentStatus = { phase: "planning", message: this.t("session.planning") };
        this.setAgentWait("planning", this.t("wait.planning"));
        this.emitState();
      }
      // History by token budget (not last-12-then-filter, no silent 6000-char
      // cuts): summary first, truncation announced in-band when it happens.
      // The current request is excluded; the planner receives it separately.
      const selected = selectHistoryWithinBudget(
        this.messages
          .filter(
            (message) =>
              message.id !== userMessage.id &&
              (message.kind === "text" || message.kind === "proposal"),
          )
          .map((message) => ({ role: message.role, content: message.content })),
        compactionThreshold(policy),
        { summary: summaryPrompt(this.conversationSummary) },
      );
      // A rejection reason (with the rejected plan structure) rides into
      // the next ordinary planning turn, so re-describing the request
      // cannot regenerate the rejected plan verbatim. Revision/re-plan
      // turns already carry their own plan context and skip it.
      const extraContext = [
        options.extraHistory ?? "",
        options.replanOf ? "" : this.pendingPlanFeedback,
        // @file mentions carry the file's content, not just its path text.
        mentionContext(request, this.root).block,
      ]
        .filter(Boolean)
        .join("\n\n");
      const history = [
        ...selected.history,
        ...(extraContext ? [{ role: "user" as const, content: extraContext }] : []),
      ];
      let failureDraft = "";
      try {
        await this.ensureScan(signal);
        const reusePlan = await this.rag.plan(request, this.deps.settings.get().language);
        let plan: PlanDraft;
        this.startStream(this.t("chat.streamPlanning"));
        let raw = "";
        let reasoning = "";
        try {
          const planProvider = this.routedProvider(provider as ProviderConfig, "plan");
          plan = await planWithProvider(planProvider.provider, request, {
            snapshot: this.snapshot,
            skills: this.skills.promptFor(request),
            rules: this.agentRules(),
            reuseSummary:
              reusePlan.summary +
              "\n" +
              reusePlan.candidates
                .slice(0, 5)
                .map((candidate) => `- ${candidate.path}: ${candidate.reason}`)
                .join("\n"),
            history,
            images: prepared.dataUrls,
            signal,
            language: this.deps.settings.get().language,
            onRepair: () => {
              if (signal.aborted) return;
              this.setAgentWait("planning-repair", this.t("wait.planningRepair"));
              this.emitState();
              this.emitStream();
            },
            onRetryWait: (wait) => {
              if (signal.aborted) return;
              this.agentStatus = {
                phase: "planning",
                message: this.retryWaitMessage(wait.waitMs),
              };
              this.setAgentWait("retry-wait", this.retryWaitMessage(wait.waitMs));
              this.emitState();
            },
            onUsage: (usage) => this.recordUsage("plan", planProvider.provider.model, usage),
            onReasoning: (delta) => {
              if (signal.aborted) return;
              reasoning += delta;
              this.updateStream(raw, {
                reasoning,
                ...(raw ? {} : { phase: "thinking" as const }),
              });
            },
            onDelta: (delta) => {
              if (signal.aborted) return;
              raw += delta;
              const preview = streamingPreview(raw, ["message", "goal"]);
              if (preview) {
                this.updateStream(preview, {
                  reasoning,
                  label: this.t("chat.streamPlanning"),
                  phase: "responding",
                });
              }
            },
          });
        } catch (error) {
          if (signal.aborted) {
            // Cancelling a turn must not fabricate a fallback proposal. Keep the
            // user message with the partial draft they were reading; the plan
            // simply did not complete.
            const draft =
              streamingPreview(raw, ["message", "goal"]) || this.stream?.content?.trim();
            const extras = this.captureStreamExtras();
            this.finishStream();
            if (draft) {
              this.addMessage(
                "assistant",
                "text",
                stoppedMessage(draft, this.t("session.turnStopped")),
                { ...extras, mode: "change" },
              );
            }
            this.agentStatus = this.emptyAgentStatus();
            this.emitState();
            return this.getState();
          }
          // Failure keeps the streamed draft too, not only Stop (issue 21).
          failureDraft =
            streamingPreview(raw, ["message", "goal"]) || this.stream?.content?.trim() || "";
          throw error;
        }
        if (signal.aborted) {
          // The provider resolved just as the user stopped: treat it like a
          // cancellation so no proposal is created behind their back.
          const draft = streamingPreview(raw, ["message", "goal"]) || this.stream?.content?.trim();
          const extras = this.captureStreamExtras();
          this.finishStream();
          if (draft) {
            this.addMessage(
              "assistant",
              "text",
              stoppedMessage(draft, this.t("session.turnStopped")),
              { ...extras, mode: "change" },
            );
          }
          this.agentStatus = this.emptyAgentStatus();
          this.emitState();
          return this.getState();
        }
        if (plan.kind === "chat") {
          const extras = this.captureStreamExtras();
          this.finishStream();
          // A re-plan that degrades to chat keeps the stale proposal: the
          // user still has the review entry and can retry or reject.
          this.addMessage(
            "assistant",
            "text",
            options.replanOf
              ? this.t(
                  options.replanKind === "changes"
                    ? "session.revisionFailed"
                    : "session.replanFailed",
                  { message: plan.assistantMessage },
                )
              : plan.assistantMessage,
            { ...extras, mode: "change" },
          );
          this.agentStatus = this.emptyAgentStatus();
          this.emitState();
          return this.getState();
        }
        const versionId = ulid();
        const normalized = normalizePlan(
          plan,
          this.snapshot,
          versionId,
          this.deps.settings.get().language,
        );
        // A plan turn that carries no ops and no node intents is just a
        // clarifying question: surface it as a plain chat reply so the user can
        // keep conversing instead of being gated on an empty review.
        if (
          normalized.ops.length === 0 &&
          normalized.nodeIntents.length === 0 &&
          plan.assistantMessage.trim()
        ) {
          const extras = this.captureStreamExtras();
          this.finishStream();
          // Say plainly that no reviewable plan was produced (and why), so the
          // instruction does not silently degrade into a chat reply.
          const downgradeNotes = normalized.warnings.filter(
            (warning) => !plan.assistantMessage.includes(warning),
          );
          this.addMessage(
            "assistant",
            "text",
            `${options.replanOf ? `${this.t(options.replanKind === "changes" ? "session.revisionFailed" : "session.replanFailed", { message: "" })}\n\n` : ""}${plan.assistantMessage}\n\n${this.t("session.noPlanDowngrade")}${
              downgradeNotes.length ? `\n${downgradeNotes.join("\n")}` : ""
            }`,
            { ...extras, mode: "change" },
          );
          this.agentStatus = this.emptyAgentStatus();
          this.emitState();
          return this.getState();
        }
        const intent = this.makeIntent(plan, versionId, normalized.nodeIntents);
        const touches = this.touchesForIntent(normalized.nodeIntents, normalized.ops, intent);
        // Revising an architecture-only proposal (scan sync/import, merge
        // intent, semantic refinement): a revised plan whose tasks carry
        // no files stays architecture-only — approving it applies the WAL
        // bundle and runs no code, and the empty-scope/acceptance blockers
        // stay exempt, exactly like the original. A revision that does
        // authorize files becomes an ordinary implementation proposal and
        // the blockers apply in full.
        const previousArchitectureOnly = Boolean(
          options.replanOf &&
          (options.replanOf.architectureOnly || options.replanOf.intent.mode === "architecture"),
        );
        const stayArchitectureOnly =
          previousArchitectureOnly &&
          intent.tasks.every((task) => !(task.files ?? []).some((file) => file.trim()));
        if (stayArchitectureOnly) {
          intent.mode = "architecture";
          // A revised merge intent still resolves the same conflicted
          // versions; the planner schema cannot express that, so carry it.
          if (options.replanOf?.intent.resolves?.length) {
            intent.resolves = [...options.replanOf.intent.resolves];
          }
        }
        if (options.replanOf && this.proposal === options.replanOf) {
          // The fresh plan exists; only now retire the previous proposal
          // in the WAL (rejected/superseded) BEFORE basing the new one on
          // the refreshed snapshot, so its baseHash is current. Until this
          // point failure/Stop/chat-degradation kept it reviewable, and
          // history never accumulates a rejected version for a revision
          // that did not land.
          const previous = options.replanOf;
          const supersededNote =
            options.replanKind === "changes"
              ? `${this.t("session.revisionSupersededNote")} ${options.replanNote?.trim() ?? ""}`.trim()
              : options.replanNote?.trim()
                ? `${this.t("session.replanSupersededNote")} ${options.replanNote.trim()}`
                : this.t("session.replanSupersededNote");
          this.appendBundle(previous, "rejected", supersededNote);
          previous.status = "rejected";
          if (options.replanKind === "changes") {
            // Make the replacement legible in chat, not just in the WAL.
            this.addMessage(
              "assistant",
              "text",
              this.t("session.revisionSupersededChat", { title: previous.intent.title }),
              { proposalId: previous.id, mode: "change" },
            );
          }
        }
        const proposal = this.makeProposal(intent, normalized.ops, touches, reusePlan);
        if (stayArchitectureOnly) proposal.architectureOnly = true;
        proposal.warnings = stayArchitectureOnly
          ? normalized.warnings.filter(
              (warning) =>
                !planApprovalBlockers(
                  { scopeEmpty: true, acceptanceEmpty: true },
                  this.deps.settings.get().language,
                ).includes(warning),
            )
          : normalized.warnings;
        if (options.replanOf) {
          const previous = options.replanOf;
          proposal.revisionDiff = diffProposalRevision(
            {
              intent: previous.intent,
              ops: previous.ops,
              authorizedPaths: implementationScopePaths(
                previous.intent,
                previous.ops,
                previous.touches,
                previous.targetSnapshot,
                previous.baseSnapshot,
              ),
            },
            {
              intent: proposal.intent,
              ops: proposal.ops,
              authorizedPaths: implementationScopePaths(
                proposal.intent,
                proposal.ops,
                proposal.touches,
                proposal.targetSnapshot,
                proposal.baseSnapshot,
              ),
            },
            options.replanNote ?? "",
          );
        }
        proposal.originalRequest = options.replanOf?.originalRequest ?? request;
        this.setProposal(proposal);
        // A fresh proposal consumed (or superseded) any rejection feedback
        // awaiting injection; the proposal message below persists the clear.
        this.pendingPlanFeedback = "";
        const extras = this.captureStreamExtras();
        this.finishStream();
        const notes = [...(proposal.warnings ?? normalized.warnings)];
        const reuseText =
          reusePlan.candidates.length > 0
            ? this.t("session.reuseFound", {
                paths: reusePlan.candidates
                  .slice(0, 3)
                  .map((candidate) => candidate.path)
                  .join(", "),
              })
            : this.t("session.reuseNoMatch");
        this.addMessage(
          "assistant",
          "proposal",
          `${plan.assistantMessage}\n\n${reuseText}${notes.length ? `\n\n${this.t("session.notes", { notes: notes.join(" ") })}` : ""}`,
          { proposalId: proposal.id, ...extras, mode: "change" },
        );
        this.agentStatus = this.emptyAgentStatus();
        this.emitState();
        return this.getState();
      } catch (error) {
        if (signal.aborted) {
          // Cancelled before the plan call finished (e.g. during the pre-scan):
          // stop quietly instead of reporting a provider failure.
          this.agentStatus = this.emptyAgentStatus();
          this.emitState();
          return this.getState();
        }
        const message = this.errorMessage(error);
        const draft = failureDraft || this.stream?.content?.trim() || "";
        this.agentStatus = {
          phase: "error",
          message,
        };
        this.addMessage(
          "assistant",
          "error",
          draft
            ? `${draft}\n\n${this.t("session.proposalFailed", { message })}`
            : this.t("session.proposalFailed", {
                message,
              }),
          {
            details: error instanceof ProviderError ? error.details : undefined,
            // Stream is still alive here (finished in finally): keep the
            // turn's reasoning/tool events on the failure message.
            ...this.captureStreamExtras(),
            mode: "change",
          },
        );
        this.emitState();
        return this.getState();
      } finally {
        this.finishStream();
      }
    } finally {
      operation.release();
    }
  }

  /**
   * One-click exit from stale: re-plan with the original plan structure in
   * the planner prompt, against the current architecture/code. The stale
   * proposal is retired (WAL rejected/superseded) only once a fresh
   * proposal exists; failure or Stop keeps it for review. Architecture-only
   * stale proposals re-plan by rescanning, which is their source of truth.
   */
  async replanStaleProposal(id: string, note = ""): Promise<AppState> {
    this.assertOperationIdle("planning");
    const proposal = this.proposal;
    if (!proposal || proposal.id !== id) throw new Error(this.t("error.noMatchingProposal"));
    // Refresh staleness first: a proposal that drifted since the last emit
    // (code hand-edited, architecture moved) is re-plannable in one click.
    this.proposalStatus();
    if (proposal.status !== "stale") throw new Error(this.t("error.proposalNotStale"));
    if (proposal.architectureOnly || proposal.intent.mode === "architecture") {
      this.appendBundle(proposal, "rejected", this.t("session.replanSupersededNote"));
      proposal.status = "rejected";
      this.setProposal(null);
      return this.scan();
    }
    const drifted =
      proposal.staleReason === "code"
        ? this.proposalCodeDrift(true)
        : (proposal.driftedPaths ?? []);
    const context = buildReplanContext({
      intent: proposal.intent,
      ops: proposal.ops,
      touches: proposal.touches,
      warnings: proposal.warnings,
      staleReason: proposal.staleReason,
      driftedPaths: drifted,
      note,
      originalRequest: proposal.originalRequest,
    });
    return this.sendMessageInternal(proposal.originalRequest ?? proposal.intent.goal, [], {
      displayText: this.t("session.replanDisplay", { title: proposal.intent.title }),
      extraHistory: context,
      replanOf: proposal,
      replanNote: note,
      replanKind: "stale",
    });
  }

  /**
   * Review "request changes" channel (mid-change 13): the user feeds back
   * on a proposal that is mostly right ("don't touch this file", "make the
   * test an integration test") and the planner revises incrementally from
   * the original plan structure + feedback, instead of reject → re-describe
   * → regenerate from zero. The original proposal stays pending (and
   * persisted) until a revised proposal actually exists; only then is it
   * retired in the WAL as rejected/superseded. Failure, Stop, or a
   * chat-only degradation keeps the original reviewable — same semantics
   * as the stale re-plan. A stale proposal may also be revised this way
   * (the stale reason rides along). Architecture-only proposals (scan
   * sync/import, merge intent, semantic refinement) revise the same way:
   * their ops ride into the planner prompt as architecture facts to
   * preserve, and a revision whose tasks carry no files stays
   * architecture-only (see sendMessageInternal).
   */
  async requestProposalChanges(id: string, feedback = ""): Promise<AppState> {
    // Mutual exclusion first: while an implementation (or any operation)
    // runs, requesting changes is refused without touching its state.
    this.assertOperationIdle("planning");
    const proposal = this.proposal;
    if (!proposal || proposal.id !== id) throw new Error(this.t("error.noMatchingProposal"));
    // Refresh staleness so a drifted proposal revises against the moved
    // base (with the stale reason in context) instead of the old one.
    this.proposalStatus();
    if (proposal.status !== "in_review" && proposal.status !== "stale") {
      throw new Error(this.t("error.proposalNotRevisable"));
    }
    const requested = feedback.trim();
    if (!requested) throw new Error(this.t("error.revisionFeedbackRequired"));
    // Count the request itself: the user asked for a revision, whether or
    // not the planner then succeeds in producing one.
    this.recordTaskMetric({ kind: "request-changes", versionId: proposal.id });
    // Preference learning (item 37): pending only, user confirms in UI.
    this.learnPreferenceFromCorrection(requested);
    const drifted =
      proposal.staleReason === "code"
        ? this.proposalCodeDrift(true)
        : (proposal.driftedPaths ?? []);
    const context = buildRevisionContext({
      intent: proposal.intent,
      ops: proposal.ops,
      touches: proposal.touches,
      warnings: proposal.warnings,
      staleReason: proposal.status === "stale" ? proposal.staleReason : undefined,
      driftedPaths: drifted,
      feedback: requested,
      originalRequest: proposal.originalRequest,
      architectureOnly: Boolean(
        proposal.architectureOnly || proposal.intent.mode === "architecture",
      ),
    });
    const state = await this.sendMessageInternal(
      proposal.originalRequest ?? proposal.intent.goal,
      [],
      {
        displayText: this.t("session.revisionDisplay", {
          title: proposal.intent.title,
          feedback: requested,
        }),
        extraHistory: context,
        replanOf: proposal,
        replanNote: requested,
        replanKind: "changes",
      },
    );
    // The user's correction landed as a revised proposal: also distill it
    // into a pending constraint proposal so the same correction does not
    // have to be repeated next time. Only when a revision actually
    // replaced the original — a failed/chat-degraded revision is not a
    // correction the plan accepted.
    if (state.proposal && state.proposal.id !== proposal.id) {
      this.autoProposeConstraint(requested, "review-feedback");
      return this.getState();
    }
    return state;
  }

  /**
   * Settle a user-stopped scan/retry: not an error row, but when the
   * first scan is still incomplete (or a semantic retry is pending) the
   * chat must keep a live retry entry — otherwise Stop dead-ends behind
   * the first-scan gate with no button anywhere.
   */
  private announceScanCancelled(): void {
    const checkpoint = this.readCheckpoint();
    const checkpointPending =
      checkpoint.pending.l1Files.length > 0 || checkpoint.pending.facetEntities.length > 0;
    const retryPending =
      checkpointPending ||
      this.pendingSemanticUnrefined !== null ||
      this.scanStatus.semanticRetryPending;
    this.scanStatus = {
      ...this.scanStatus,
      phase: "ready",
      message: this.t("session.cancellationRequested"),
      semanticRetryPending: retryPending,
      ...(retryPending && this.scanStatus.firstScanComplete
        ? { architectureIncomplete: true }
        : {}),
    };
    if (!this.scanStatus.firstScanComplete || retryPending) {
      this.addMessage("assistant", "scan", this.t("session.cancellationRequested"), {
        action: "retry-scan",
      });
    }
    this.emitState();
  }

  async scan(
    options: { amendmentOf?: string; within?: OperationHandle; incremental?: boolean } = {},
  ): Promise<AppState> {
    this.assertWalWritable();
    // A stale proposal blocks rescanning too: scan must not silently
    // overwrite it. Re-plan or reject it first.
    this.assertNoPendingProposal("error.rescanBlocked");
    const amendment = options.amendmentOf ? this.requireAmendmentTarget(options.amendmentOf) : null;
    // Refuse while another operation runs: a scan must not steal the stop
    // button, null the running implementation's controller on exit, or
    // overwrite this.proposal under the workers. `within` is only for
    // internal follow-ups (undo's rescan) sharing the owner's operation.
    const operation = this.acquireOperation("scan", options.within);
    const scanTokensAtStart = this.usageTokensTotal();
    let scanOutcome: "complete" | "partial" | "failed" | "cancelled" = "complete";
    let scanPending = 0;
    this.scanStatus = {
      ...this.scanStatus,
      phase: "scanning",
      message: this.t("scan.scanning"),
    };
    this.pendingSemanticUnrefined = null;
    this.emitState();
    try {
      let scan = await this.refreshFacts(operation.signal);
      // No source/document files at all: zero model calls, no token burn,
      // and no first-scan dead end. Say the exits explicitly — write the
      // first requirement in chat (architecture grows from the plan), or
      // add files and scan again. An established project that lost all
      // files keeps its first-scan state; only the guidance is shown.
      if (scan.files.length === 0) {
        this.persistEmptyProjectMarker();
        this.scanResult = scan;
        this.scanStatus = {
          ...this.scanStatus,
          phase: "ready",
          files: 0,
          symbols: scan.stats.symbols,
          nodes: scan.stats.nodes,
          edges: scan.stats.edges,
          message: this.t("session.emptyProjectReady"),
          updatedAt: scan.scannedAt,
          firstScanComplete: true,
          semanticRetryPending: false,
          emptyProject: true,
        };
        this.addMessage("assistant", "scan", this.t("session.emptyScanGuide"));
        this.emitState();
        return this.getState();
      }
      let semanticSummary = "";
      let semanticWarnings: string[] = [];
      const settings = this.deps.settings.get();
      const provider = this.deps.settings.providerConfig();
      const initialImport = !Object.values(this.snapshot.nodes).some((node) => node.level === "L1");
      const semanticOn = settings.agent.semanticScan || initialImport;
      if (semanticOn && isProviderConfigured(provider)) {
        this.scanStatus = {
          ...this.scanStatus,
          phase: "scanning",
          message: this.t("scan.designing"),
        };
        this.emitState();
        // The architecture design is a single agent pass: the model is given
        // the whole structural/LSP picture plus read tools, assembles the
        // design, and submits it. No per-node back-and-forth.
        const design = await this.runArchitectureDesign(
          scan,
          provider as ProviderConfig,
          settings,
          operation.signal,
          // Incremental rescan (item 5): drift scope from the structural
          // refresh that just ran. No drift / empty scope = ordinary
          // resume scan; the L0 hard gate applies either way.
          options.incremental && this.lastArchitectureDrift
            ? this.lastArchitectureDrift.incrementalScope.files
            : undefined,
        );
        scan = design.scan;
        semanticWarnings = design.warnings;
        // The LLM design commits incrementally (L0, then each L1 module) via
        // onCommit, so even a not-yet-complete design has persisted its
        // finished layers to a checkpoint. "Unrefined" now means the design has
        // not finished (some L1/facets remain), which leaves a retry pending —
        // the next scan resumes from the last checkpoint rather than from L0.
        // A finished design commits its single version below; clear the
        // checkpoint so the next scan does not re-resume stale nodes.
        const hasUnrefined = !design.complete;
        if (hasUnrefined) {
          scanOutcome = "partial";
          scanPending =
            (design.pending?.l1Files.length ?? 0) + (design.pending?.facetEntities.length ?? 0);
        }
        this.pendingSemanticUnrefined = hasUnrefined
          ? {
              files: scan.files,
              modules: scan.nodes.filter(
                (node) => node.level === "L0" && node.kind !== "system" && node.kind !== "external",
              ),
            }
          : null;
        if (design.summary) {
          semanticSummary = design.summary;
          void this.rag.update(this.root, scan, this.snapshot).catch(() => {});
        }
        this.scanResult = scan;
        this.scanStatus = {
          ...this.scanStatus,
          phase: "ready",
          files: scan.stats.files,
          symbols: scan.stats.symbols,
          nodes: scan.stats.nodes,
          edges: scan.stats.edges,
          message: this.scanStatusSummary(scan),
          updatedAt: scan.scannedAt,
          semanticRetryPending: hasUnrefined,
        };
        this.emitState();
        if (!initialImport && hasUnrefined) {
          // Tell the user the design is partial, why (warnings are kept,
          // not discarded), and give the retry entry right here.
          this.addMessage(
            "assistant",
            "scan",
            this.t("session.semanticPartial", {
              files: scan.files.length,
              modules: this.pendingSemanticUnrefined!.modules.length,
            }),
            {
              action: "retry-scan",
              ...(semanticWarnings.length
                ? {
                    details: this.t("session.semanticWarnings", {
                      warnings: semanticWarnings.join("\n"),
                    }),
                  }
                : {}),
            },
          );
        }
      } else if (semanticOn && !initialImport) {
        // The user wanted semantic refinement but it was not applied (no
        // provider configured, or the toggle is off for a non-initial scan),
        // so L0 descriptions would stay mechanical. Surface that explicitly.
        this.addMessage(
          "assistant",
          "scan",
          this.t("session.semanticSkipped", {
            reason: isProviderConfigured(provider)
              ? this.t("session.semanticSkippedReason.toggle")
              : this.t("session.semanticSkippedReason.provider"),
          }),
        );
      }
      if (initialImport) {
        // First scan: the architecture must be fully described by the model
        // before the user can chat or propose. There is no reject step — a
        // complete first scan is established directly.
        const stats = {
          files: scan.stats.files,
          symbols: scan.stats.symbols,
          nodes: scan.stats.nodes,
          edges: scan.stats.edges,
          message: this.scanStatusSummary(scan),
          updatedAt: scan.scannedAt,
        };
        this.scanResult = scan;
        if (!isProviderConfigured(provider)) {
          scanOutcome = "partial";
          this.scanStatus = {
            ...this.scanStatus,
            ...stats,
            phase: "ready",
            firstScanComplete: false,
            semanticRetryPending: false,
          };
          this.emitState();
          this.addMessage("assistant", "scan", this.t("session.firstScanNeedsProvider"));
          return this.getState();
        }
        if (this.pendingSemanticUnrefined) {
          this.scanStatus = {
            ...this.scanStatus,
            ...stats,
            phase: "ready",
            firstScanComplete: false,
            semanticRetryPending: true,
          };
          this.emitState();
          this.addMessage(
            "assistant",
            "scan",
            this.t("session.firstScanFailed", {
              files: this.pendingSemanticUnrefined.files.length,
              modules: this.pendingSemanticUnrefined.modules.length,
              reason: this.semanticFailureReason(semanticWarnings),
            }),
            {
              action: "retry-scan",
              ...(semanticWarnings.length
                ? {
                    details: this.t("session.semanticWarnings", {
                      warnings: semanticWarnings.join("\n"),
                    }),
                  }
                : {}),
            },
          );
          return this.getState();
        }
        // Complete: commit the initial architecture directly (no review/reject).
        const importResult = diffScanToOps(this.snapshot, scan);
        const intent: Intent = {
          id: ulid(),
          versionId: ulid(),
          title: this.t("session.syncTitle.import"),
          goal: this.t("session.syncGoal.import", { files: scan.stats.files }),
          tasks: [
            {
              id: ulid(),
              title: this.t("session.syncTask.import"),
              status: "pending",
              dependsOn: [],
              acceptance: [
                this.t("session.syncAcceptance.import.1"),
                this.t("session.syncAcceptance.import.2"),
                this.t("session.syncAcceptance.import.3"),
              ],
            },
          ],
          nodeIntents: scanNodeIntents(scan.nodes),
          author: this.currentActor(),
          createdAt: nowIso(),
          mode: "architecture",
        };
        const proposal = this.makeProposal(intent, importResult.ops, [], null);
        proposal.architectureOnly = true;
        this.appendBundle(proposal, "approved", "");
        proposal.status = "approved";
        this.setProposal(null);
        this.pendingSemanticUnrefined = null;
        void this.rag.update(this.root, scan, this.snapshot).catch(() => {});
        this.scanStatus = {
          ...this.scanStatus,
          ...stats,
          phase: "ready",
          firstScanComplete: true,
          semanticRetryPending: false,
        };
        this.emitState();
        this.addMessage(
          "assistant",
          "scan",
          this.t("session.firstScanComplete", {
            files: scan.stats.files,
            nodes: scan.stats.nodes,
            summary: semanticSummary ? ` ${semanticSummary}` : "",
          }),
        );
        return this.getState();
      }
      const importResult = diffScanToOps(this.snapshot, scan);
      if (importResult.ops.length === 0) {
        // In sync: the drift banner exits instead of re-offering a
        // rescan that would find nothing (H13).
        this.lastArchitectureDrift = null;
        this.scanStatus = { ...this.scanStatus, drift: null };
        const summary = `${this.scanStatusSummary(scan)}${
          semanticSummary ? ` ${semanticSummary}` : ""
        }`;
        this.addMessage(
          "assistant",
          "scan",
          amendment
            ? this.t("session.noDrift", {
                ordinal: `v${amendment.version.ordinal ?? "?"}`,
                summary,
              })
            : this.t("session.inSync", { summary }),
        );
        this.scanStatus = { ...this.scanStatus, phase: "ready" };
        this.emitState();
        return this.getState();
      }
      const empty = initialImport;
      const versionId = ulid();
      const ordinal = amendment ? `v${amendment.version.ordinal ?? "?"}` : "";
      const title = amendment
        ? this.t("session.syncTitle.amendment", { ordinal })
        : empty
          ? this.t("session.syncTitle.import")
          : this.t("session.syncTitle.sync");
      const goal = amendment
        ? this.t("session.syncGoal.amendment", {
            title: amendment.intent.title,
            added: importResult.addedNodes,
            updated: importResult.updatedNodes,
            removed: importResult.removedNodes,
          })
        : empty
          ? this.t("session.syncGoal.import", { files: scan.stats.files })
          : this.t("session.syncGoal.sync", {
              files: scan.stats.files,
              added: importResult.addedNodes,
              updated: importResult.updatedNodes,
              removed: importResult.removedNodes,
            });
      const intent: Intent = {
        id: ulid(),
        versionId,
        title,
        goal,
        tasks: [
          {
            id: ulid(),
            title: amendment
              ? this.t("session.syncTask.amendment")
              : empty
                ? this.t("session.syncTask.import")
                : this.t("session.syncTask.sync"),
            status: "pending",
            dependsOn: [],
            acceptance: amendment
              ? [
                  this.t("session.syncAcceptance.amendment.1"),
                  this.t("session.syncAcceptance.amendment.2"),
                  this.t("session.syncAcceptance.amendment.3"),
                ]
              : [
                  this.t("session.syncAcceptance.import.1"),
                  this.t("session.syncAcceptance.import.2"),
                  this.t("session.syncAcceptance.import.3"),
                ],
          },
        ],
        nodeIntents: scanNodeIntents(scan.nodes),
        author: this.currentActor(),
        createdAt: nowIso(),
        mode: amendment ? "code" : "architecture",
      };
      const proposal = this.makeProposal(intent, importResult.ops, [], null);
      if (!amendment) proposal.architectureOnly = true;
      this.setProposal(proposal);
      const summary = `${this.scanStatusSummary(scan)}${
        semanticSummary ? ` ${semanticSummary}` : ""
      }`;
      this.addMessage(
        "assistant",
        amendment ? "proposal" : "scan",
        amendment
          ? this.t("session.amendmentReady", {
              ordinal,
              added: importResult.addedNodes,
              updated: importResult.updatedNodes,
              removed: importResult.removedNodes,
              summary,
            })
          : this.t("session.importReady", {
              kind: empty ? this.t("session.importKindInitial") : this.t("session.importKindSync"),
              added: importResult.addedNodes,
              updated: importResult.updatedNodes,
              removed: importResult.removedNodes,
              summary,
            }),
        { proposalId: proposal.id },
      );
      this.emitState();
      return this.getState();
    } catch (error) {
      scanOutcome = operation.signal.aborted ? "cancelled" : "failed";
      if (operation.signal.aborted) {
        // User pressed Stop: not a scan failure, and no error row. The
        // running operation (this scan) is the one that was cancelled —
        // nothing else was touched. A live retry entry remains when the
        // first scan / semantic retry is still pending.
        this.announceScanCancelled();
        return this.getState();
      }
      this.scanStatus = {
        ...this.scanStatus,
        phase: "failed",
        message: error instanceof Error ? error.message : String(error),
      };
      this.addMessage(
        "assistant",
        "error",
        this.t("session.scanFailed", {
          message: error instanceof Error ? error.message : String(error),
        }),
        !this.scanStatus.firstScanComplete || this.scanStatus.semanticRetryPending
          ? { action: "retry-scan" as const }
          : {},
      );
      this.emitState();
      return this.getState();
    } finally {
      this.recordTaskMetric({
        kind: "scan",
        outcome: operation.signal.aborted ? "cancelled" : scanOutcome,
        pending: scanPending,
        tokens: Math.max(0, this.usageTokensTotal() - scanTokensAtStart),
      });
      operation.release();
    }
  }

  async amendArchitecture(versionId: string): Promise<AppState> {
    return this.scan({ amendmentOf: versionId });
  }

  /**
   * A short, user-facing reason for a failed semantic pass, extracted from the
   * batch warnings (e.g. a provider 503/429). Falls back to a generic message
   * when no provider error is present.
   */
  private semanticFailureReason(warnings: readonly string[]): string {
    const provider = warnings.find((warning) =>
      /Provider \d{3}|circuit is open|rate limit/i.test(warning),
    );
    const raw = provider ?? warnings[warnings.length - 1] ?? "";
    // Trim the "Semantic batch … failed after N attempt(s); … : " prefix.
    const tail = raw.includes(": ") ? raw.slice(raw.lastIndexOf(": ") + 2) : raw;
    const clipped = tail
      .replace(/\s*\(request id:[^)]*\)\s*/i, "")
      .trim()
      .slice(0, 200);
    return clipped || this.t("session.semanticFailedGeneric");
  }

  /**
   * Run the agent-driven architecture design. The whole structural/LSP picture
   * is handed to the model with read-only tools; it assembles the L0/L1/facet
   * design and submits it in one structured call. `only` restricts the design
   * to the units still undescribed (a retry). Returns the grafted scan plus
   * which units remain undescribed.
   */
  private async runArchitectureDesign(
    base: ScanResult,
    provider: ProviderConfig,
    settings: AppSettings,
    signal: AbortSignal,
    incrementalScopeFiles?: readonly string[],
  ): Promise<{
    scan: ScanResult;
    summary: string;
    applied: boolean;
    complete: boolean;
    warnings: string[];
    failedRounds: string[];
    truncated: boolean;
    pending?: { l1Files: string[]; facetEntities: string[] };
    budgetExhausted?: boolean;
    tokensUsed?: number;
    tokenBudget?: number;
  }> {
    const onProgress = (progress: {
      stage: "l0" | "l1" | "facets" | "done";
      current: number;
      total: number;
      detail?: string;
      tokensUsed?: number;
      tokenBudget?: number;
    }): void => {
      const label =
        progress.stage === "l0"
          ? this.t("wait.designL0")
          : progress.stage === "l1"
            ? this.t("wait.designL1", { current: progress.current, total: progress.total })
            : progress.stage === "facets"
              ? this.t("wait.designFacets", {
                  current: progress.current,
                  total: progress.total,
                })
              : this.t("wait.designDone", { count: progress.current });
      const tokenNote =
        settings.agent.scanProgressTokens !== false &&
        progress.tokensUsed !== undefined &&
        progress.tokenBudget
          ? ` · ${Math.round(progress.tokensUsed / 1000)}k/${Math.round(progress.tokenBudget / 1000)}k tokens`
          : "";
      this.setScanWait(
        progress.stage === "l0"
          ? "scan-design-l0"
          : progress.stage === "l1"
            ? "scan-design-l1"
            : progress.stage === "facets"
              ? "scan-design-facets"
              : "working",
        `${label}${tokenNote}`,
        {
          current: progress.current,
          total: progress.total,
          ...(progress.detail ? { detail: progress.detail } : {}),
        },
      );
      this.emitProgressState(
        `design:${progress.stage}:${progress.current}/${progress.total}:${progress.detail ?? ""}`,
      );
    };
    const runner = this.deps.designArchitecture ?? runArchitectureDesignAgent;
    // Resume: hand the agent whatever is already done so it skips L0/L1 that
    // were authored in earlier (possibly interrupted) scans instead of
    // restarting from L0 every time. Source: semantic nodes already in the
    // committed WAL snapshot, PLUS a checkpoint from a scan that crashed before
    // its single version commit (L0/partial L1 designed but not yet committed).
    const checkpoint = this.readCheckpoint();
    const seenIds = new Set<string>();
    const existingNodes: ArchNodeDraft[] = [];
    for (const node of [...Object.values(this.snapshot.nodes), ...checkpoint.nodes]) {
      if (node.metadata?.semantic !== true) continue;
      if (seenIds.has(node.id)) continue;
      seenIds.add(node.id);
      existingNodes.push(node);
    }
    const estimate = estimateArchitectureDesign(base, {
      contextWindow: provider.contextWindow,
      model: provider.model,
      lspFacts: this.lastLspFacts ?? undefined,
      root: this.root,
      l0InputStrategy: settings.agent.l0InputStrategy ?? "full",
    });
    if (settings.agent.scanEstimateNotice !== false && estimate.estimatedTokens > 100_000) {
      this.addMessage(
        "assistant",
        "scan",
        this.t("session.scanEstimate", {
          files: estimate.files,
          rounds: estimate.l1Rounds + estimate.facetRounds + 1,
          tokens: Math.round(estimate.estimatedTokens / 1000),
          l0Level: estimate.l0Level,
          l0Tokens: Math.round(estimate.l0EstimatedTokens / 1000),
          context: Math.round(estimate.l0ContextWindow / 1000),
          slices: estimate.l0Slices,
        }),
      );
    }
    const l0Provider = this.routedProvider(provider, "scan-l0", {
      promptTokens: estimate.l0EstimatedTokens,
      completionTokens: Math.min(settings.agent.maxTokens, 16000),
      remainingTokens: settings.agent.scanTokenBudget ?? 200_000,
    });
    const l1Provider = this.routedProvider(provider, "scan-l1", {
      remainingTokens: settings.agent.scanTokenBudget ?? 200_000,
    });
    const facetProvider = this.routedProvider(provider, "scan-facet", {
      remainingTokens: settings.agent.scanTokenBudget ?? 200_000,
    });
    if (l0Provider.overTokenBudget || l0Provider.decision.overBudget) {
      this.addMessage(
        "assistant",
        "scan",
        `Model routing: ${l0Provider.summary}. The scan token budget still hard-stops the pass; ` +
          "the L0 floor was not lowered to fit.",
      );
    }
    const result = await runner({
      root: this.root,
      provider: l0Provider.provider,
      providers: {
        l0: l0Provider.provider,
        l1: l1Provider.provider,
        facet: facetProvider.provider,
      },
      fallbackModels: {
        l0: l0Provider.fallbackProviders.map((entry) => entry.model),
        l1: l1Provider.fallbackProviders.map((entry) => entry.model),
        facet: facetProvider.fallbackProviders.map((entry) => entry.model),
      },
      ...(incrementalScopeFiles?.length ? { incrementalScopeFiles } : {}),
      scan: base,
      lspFacts: this.lastLspFacts ?? undefined,
      rules: this.agentRules(),
      temperature: settings.agent.temperature,
      maxTokens: Math.min(settings.agent.maxTokens, 16000),
      tokenBudget: settings.agent.scanTokenBudget ?? 200_000,
      l0InputStrategy: settings.agent.l0InputStrategy ?? "full",
      l0MaxAttempts: settings.agent.l0MaxAttempts ?? 3,
      signal,
      onUsage: (usage, model) => this.recordUsage("semantic", model ?? provider.model, usage),
      onRetryWait: (wait) => {
        if (signal.aborted) return;
        this.setScanWait("retry-wait", this.retryWaitMessage(wait.waitMs));
        this.emitState();
      },
      onProgress,
      existingNodes,
      attempted: checkpoint.attempted,
      onCommit: (progress) => this.commitArchitectureIncrement(progress),
    });
    // Persist the exact resume state: pending work + answered batches. On
    // completion the designed nodes live in the WAL, so the checkpoint keeps
    // only the attempted record (answered batches must not be re-offered on
    // the next rescan); incomplete keeps the designed nodes too, so a
    // restart resumes instead of restarting.
    this.writeCheckpoint(result.complete ? [] : result.designed, {
      pending: result.pending ?? { l1Files: [], facetEntities: [] },
      attempted: result.attempted ?? checkpoint.attempted,
    });
    // The LLM-authored design is authoritative. `applied` = at least L0 done;
    // `complete` = the whole design finished (all L1 modules + facets).
    return {
      scan: result.scan,
      summary: result.summary,
      applied: result.applied,
      complete: result.complete,
      warnings: result.warnings ?? [],
      failedRounds: result.failedRounds ?? [],
      truncated: result.truncated ?? false,
      pending: result.pending,
      budgetExhausted: result.budgetExhausted,
      tokensUsed: result.tokensUsed,
      tokenBudget: result.tokenBudget,
    };
  }

  /**
   * Persist an incremental architecture-design checkpoint (L0 done, or one more
   * L1 module done). Written to a cache-local progress file, NOT a WAL version,
   * so the version history stays at one version per scan. A scan interrupted by
   * rate limits or a crash resumes from the last checkpoint on the next run.
   */
  private async commitArchitectureIncrement(progress: {
    scan: ScanResult;
    designed: ArchNodeDraft[];
    complete: boolean;
    pending?: { l1Files: string[]; facetEntities: string[] };
    attempted?: {
      l1Files: Record<string, string>;
      facetEntities: Record<string, string>;
    };
  }): Promise<void> {
    // Final WAL version is committed by the caller; the checkpoint keeps
    // only the attempted record then. Mid-design it keeps designed nodes +
    // pending + attempted so any interruption resumes from this batch.
    this.writeCheckpoint(progress.complete ? [] : progress.designed, {
      pending: progress.pending ?? { l1Files: [], facetEntities: [] },
      attempted: progress.attempted ?? { l1Files: {}, facetEntities: {} },
    });
  }

  /**
   * Re-run only the units the last semantic pass left un-described (L0 modules
   * / L1 files / facets the model did not refine). A no-op when there is
   * nothing pending, so the button can be shown and disabled cheaply.
   */
  /**
   * Explicit user choice: proceed with the incomplete architecture. The
   * partial design is committed so chat unlocks, but it stays marked
   * incomplete (architectureIncomplete + semanticRetryPending) — never
   * presented as a finished scan — and retry resumes the pending queue.
   */
  async acceptPartialScan(): Promise<AppState> {
    this.assertWalWritable();
    this.assertOperationIdle("scan");
    this.assertNoPendingProposal("error.rescanBlocked");
    if (this.scanStatus.firstScanComplete) {
      // Never a silent no-op: the button may be a historical row.
      throw new Error(this.t("error.partialScanNotPending"));
    }
    let scan = this.scanResult;
    if (!scan || !this.pendingSemanticUnrefined) {
      // Restart / switch-back: the in-memory pending set is gone, but the
      // design checkpoint still knows what is undescribed. Revive from
      // it (structural refresh only, zero model calls) instead of
      // no-oping behind a dead button.
      const checkpoint = this.readCheckpoint();
      if (
        checkpoint.pending.l1Files.length === 0 &&
        checkpoint.pending.facetEntities.length === 0
      ) {
        throw new Error(this.t("error.partialScanNotPending"));
      }
      const operation = this.acquireOperation("scan");
      try {
        scan = await this.refreshFacts(operation.signal);
      } finally {
        operation.release();
      }
      this.pendingSemanticUnrefined = {
        files: scan.files,
        modules: scan.nodes.filter(
          (node) => node.level === "L0" && node.kind !== "system" && node.kind !== "external",
        ),
      };
      this.scanStatus = {
        ...this.scanStatus,
        semanticRetryPending: true,
        architectureIncomplete: true,
        firstScanComplete: false,
      };
    }
    if (scan.files.length === 0) {
      // Nothing to commit as a partial architecture: this is the empty
      // project unlock, persisted like the other empty paths.
      this.persistEmptyProjectMarker();
      this.pendingSemanticUnrefined = null;
      this.scanStatus = {
        ...this.scanStatus,
        phase: "ready",
        message: this.t("session.emptyProjectReady"),
        firstScanComplete: true,
        semanticRetryPending: false,
        architectureIncomplete: false,
        emptyProject: true,
      };
      this.addMessage("assistant", "scan", this.t("session.emptyScanGuide"));
      this.emitState();
      return this.getState();
    }
    const pending = this.pendingSemanticUnrefined;
    const importResult = diffScanToOps(this.snapshot, scan);
    const intent: Intent = {
      id: ulid(),
      versionId: ulid(),
      title: this.t("session.syncTitle.import"),
      goal: this.t("session.syncGoal.import", { files: scan.stats.files }),
      tasks: [
        {
          id: ulid(),
          title: this.t("session.syncTask.import"),
          status: "pending",
          dependsOn: [],
          acceptance: [
            this.t("session.syncAcceptance.import.1"),
            this.t("session.syncAcceptance.import.2"),
            this.t("session.syncAcceptance.import.3"),
          ],
        },
      ],
      nodeIntents: scanNodeIntents(scan.nodes),
      author: this.currentActor(),
      createdAt: nowIso(),
      mode: "architecture",
    };
    const proposal = this.makeProposal(intent, importResult.ops, [], null);
    proposal.architectureOnly = true;
    this.appendBundle(proposal, "approved", "");
    proposal.status = "approved";
    this.setProposal(null);
    this.scanStatus = {
      ...this.scanStatus,
      phase: "ready",
      firstScanComplete: true,
      architectureIncomplete: true,
      semanticRetryPending: true,
    };
    this.emitState();
    this.addMessage(
      "assistant",
      "scan",
      this.t("session.partialScanAccepted", {
        files: pending?.files.length ?? scan.files.length,
        modules: pending?.modules.length ?? 0,
      }),
      { action: "retry-scan" },
    );
    return this.getState();
  }

  async retrySemantic(): Promise<AppState> {
    this.assertWalWritable();
    // After a restart the in-memory pending set is gone, but an incomplete
    // first scan still needs its retry entry: delegate to a full scan,
    // which resumes from the checkpoint instead of no-oping.
    if (!this.pendingSemanticUnrefined && !this.operations.busy) {
      const checkpoint = this.readCheckpoint();
      if (checkpoint.pending.l1Files.length > 0 || checkpoint.pending.facetEntities.length > 0) {
        // Pending survived in the checkpoint (restart / switch-back /
        // accepted partial): revive the entry and resume only that work.
        this.pendingSemanticUnrefined = {
          files: this.scanResult?.files ?? [],
          modules: (this.scanResult?.nodes ?? []).filter(
            (node) => node.level === "L0" && node.kind !== "system" && node.kind !== "external",
          ),
        };
      } else if (!this.scanStatus.firstScanComplete) {
        return this.scan();
      }
    }
    const operation = this.acquireOperation("retry-semantic");
    const scanTokensAtStart = this.usageTokensTotal();
    let scanOutcome: "complete" | "partial" | "failed" | "cancelled" = "complete";
    let scanPending = 0;
    let scanRan = false;
    try {
      const pending = this.pendingSemanticUnrefined;
      if (!pending) {
        return this.getState();
      }
      this.assertNoPendingProposal("error.rescanBlocked");
      const settings = this.deps.settings.get();
      const provider = this.deps.settings.providerConfig();
      if (!isProviderConfigured(provider)) {
        throw new Error(this.t("error.providerRequired"));
      }
      this.scanStatus = {
        ...this.scanStatus,
        phase: "scanning",
        message: this.t("scan.designing"),
      };
      this.emitState();
      try {
        // Re-scan structural facts so the retry sees the current source, then
        // let the model re-author the architecture.
        const isFirstScan = !this.scanStatus.firstScanComplete;
        const base = await this.refreshFacts(operation.signal);
        const design = await this.runArchitectureDesign(
          base,
          provider as ProviderConfig,
          settings,
          operation.signal,
        );
        scanRan = true;
        const scan = design.scan;
        const hasUnrefined = !design.complete;
        if (hasUnrefined) {
          scanOutcome = "partial";
          scanPending =
            (design.pending?.l1Files.length ?? 0) + (design.pending?.facetEntities.length ?? 0);
        }
        this.pendingSemanticUnrefined = hasUnrefined
          ? {
              files: scan.files,
              modules: scan.nodes.filter(
                (node) => node.level === "L0" && node.kind !== "system" && node.kind !== "external",
              ),
            }
          : null;
        this.scanResult = scan;
        void this.rag.update(this.root, scan, this.snapshot).catch(() => {});

        // If this retry finished a first scan, establish the architecture
        // directly (no reject) instead of leaving an in-review proposal.
        if (isFirstScan && !hasUnrefined) {
          const importResult = diffScanToOps(this.snapshot, scan);
          const intent: Intent = {
            id: ulid(),
            versionId: ulid(),
            title: this.t("session.syncTitle.import"),
            goal: this.t("session.syncGoal.import", { files: scan.stats.files }),
            tasks: [
              {
                id: ulid(),
                title: this.t("session.syncTask.import"),
                status: "pending",
                dependsOn: [],
                acceptance: [
                  this.t("session.syncAcceptance.import.1"),
                  this.t("session.syncAcceptance.import.2"),
                  this.t("session.syncAcceptance.import.3"),
                ],
              },
            ],
            nodeIntents: scanNodeIntents(scan.nodes),
            author: this.currentActor(),
            createdAt: nowIso(),
            mode: "architecture",
          };
          const proposal = this.makeProposal(intent, importResult.ops, [], null);
          proposal.architectureOnly = true;
          this.appendBundle(proposal, "approved", "");
          proposal.status = "approved";
          this.setProposal(null);
          this.scanStatus = {
            ...this.scanStatus,
            phase: "ready",
            files: scan.stats.files,
            symbols: scan.stats.symbols,
            nodes: scan.stats.nodes,
            edges: scan.stats.edges,
            message: this.scanStatusSummary(scan),
            updatedAt: scan.scannedAt,
            semanticRetryPending: false,
            architectureIncomplete: false,
            firstScanComplete: true,
          };
          this.emitState();
          this.addMessage(
            "assistant",
            "scan",
            this.t("session.firstScanComplete", {
              files: scan.stats.files,
              nodes: scan.stats.nodes,
            }),
          );
          return this.getState();
        }

        this.scanStatus = {
          ...this.scanStatus,
          phase: "ready",
          files: scan.stats.files,
          symbols: scan.stats.symbols,
          nodes: scan.stats.nodes,
          edges: scan.stats.edges,
          message: this.scanStatusSummary(scan),
          updatedAt: scan.scannedAt,
          semanticRetryPending: hasUnrefined,
        };
        this.emitState();

        // A first scan that is still incomplete must NOT offer an approval:
        // it stays blocked with a "retry" affordance until the model fully
        // describes the architecture.
        if (isFirstScan) {
          this.addMessage(
            "assistant",
            "scan",
            this.t("session.firstScanFailed", {
              files: this.pendingSemanticUnrefined!.files.length,
              modules: this.pendingSemanticUnrefined!.modules.length,
              reason: this.semanticFailureReason(design.warnings),
            }),
            {
              action: "retry-scan",
              ...(design.warnings.length
                ? {
                    details: this.t("session.semanticWarnings", {
                      warnings: design.warnings.join("\n"),
                    }),
                  }
                : {}),
            },
          );
          return this.getState();
        }

        if (hasUnrefined) {
          this.addMessage(
            "assistant",
            "scan",
            this.t("session.semanticPartial", {
              files: this.pendingSemanticUnrefined!.files.length,
              modules: this.pendingSemanticUnrefined!.modules.length,
            }),
            {
              action: "retry-scan",
              ...(design.warnings.length
                ? {
                    details: this.t("session.semanticWarnings", {
                      warnings: design.warnings.join("\n"),
                    }),
                  }
                : {}),
            },
          );
        } else {
          this.addMessage("assistant", "scan", this.t("session.semanticComplete"));
        }
        const importResult = diffScanToOps(this.snapshot, scan);
        if (importResult.ops.length > 0) {
          const intent: Intent = {
            id: ulid(),
            versionId: ulid(),
            title: this.t("session.semanticRetryTitle"),
            goal: this.t("session.semanticRetryGoal", {
              files: importResult.addedNodes + importResult.updatedNodes,
            }),
            tasks: [
              {
                id: ulid(),
                title: this.t("session.semanticRetryTask"),
                status: "pending",
                dependsOn: [],
                acceptance: [],
              },
            ],
            nodeIntents: scanNodeIntents(scan.nodes),
            author: this.currentActor(),
            createdAt: nowIso(),
            mode: "architecture",
          };
          const proposal = this.makeProposal(intent, importResult.ops, [], null);
          proposal.architectureOnly = true;
          this.setProposal(proposal);
          this.addMessage(
            "assistant",
            "proposal",
            this.t("session.semanticRetryReady", {
              added: importResult.addedNodes,
              updated: importResult.updatedNodes,
              removed: importResult.removedNodes,
            }),
            { proposalId: proposal.id },
          );
        } else {
          this.addMessage(
            "assistant",
            "scan",
            this.t("session.semanticRetryNoops", {
              files: scan.stats.files,
              nodes: scan.stats.nodes,
            }),
          );
        }
        this.emitState();
        return this.getState();
      } catch (error) {
        scanRan = true;
        scanOutcome = operation.signal.aborted ? "cancelled" : "failed";
        if (operation.signal.aborted) {
          // User pressed Stop: not a scan failure, and no error row. The
          // running operation (this scan) is the one that was cancelled —
          // nothing else was touched. A live retry entry remains when the
          // first scan / semantic retry is still pending.
          this.announceScanCancelled();
          return this.getState();
        }
        this.scanStatus = {
          ...this.scanStatus,
          phase: "failed",
          message: error instanceof Error ? error.message : String(error),
        };
        this.addMessage(
          "assistant",
          "error",
          this.t("session.scanFailed", {
            message: error instanceof Error ? error.message : String(error),
          }),
          !this.scanStatus.firstScanComplete || this.scanStatus.semanticRetryPending
            ? { action: "retry-scan" as const }
            : {},
        );
        this.emitState();
        return this.getState();
      } finally {
        operation.release();
      }
    } finally {
      // Only count retries that actually ran a design pass; a no-pending
      // no-op is not a scan. (Delegation to scan() records there instead.)
      if (scanRan || scanOutcome === "failed" || scanOutcome === "cancelled") {
        this.recordTaskMetric({
          kind: "scan",
          outcome: scanOutcome,
          pending: scanPending,
          tokens: Math.max(0, this.usageTokensTotal() - scanTokensAtStart),
        });
      }
      operation.release();
    }
  }

  /**
   * Conflicts whose version has a later approved merge intent are still part of
   * the ledger's history, but they are no longer open work.
   */
  private openConflicts(): WalConflict[] {
    if (this.conflicts.length === 0) return [];
    const resolved = new Set<string>();
    for (const version of Object.values(this.snapshot.versions)) {
      if (
        !["approved", "pending_implementation", "implemented", "verified"].includes(version.status)
      ) {
        continue;
      }
      const intent = this.snapshot.intents[version.intentId];
      for (const id of intent?.resolves ?? []) resolved.add(id);
    }
    if (resolved.size === 0) return this.conflicts;
    return this.conflicts.filter(
      (conflict) => !conflict.versionId || !resolved.has(conflict.versionId),
    );
  }

  /**
   * Draft a merge intent for versions the fold had to skip after a Git merge.
   * The proposal is a three-way merge of each branch's own base and target, so
   * one branch's target never silently reverts the other branch's changes.
   */
  async mergeIntent(): Promise<AppState> {
    this.assertWalWritable();
    this.assertOperationIdle("merge");
    this.assertNoPendingProposal("error.mergeWhileReviewing");
    const conflicts = this.openConflicts();
    if (conflicts.length === 0) {
      throw new Error(this.t("error.noMergeConflicts"));
    }
    if (conflicts.some((conflict) => FATAL_WAL_CONFLICTS.has(conflict.code))) {
      throw new Error(this.t("error.fatalMergeConflicts"));
    }
    const conflicted = Object.values(this.snapshot.versions)
      .filter((version) => version.status === "conflicted")
      .sort((left, right) => (left.ordinal ?? 0) - (right.ordinal ?? 0));
    if (conflicted.length === 0) {
      throw new Error(this.t("error.noConflictedVersion"));
    }
    const sources = conflicted.map((version) => {
      const replay = replayWalVersion(this.records, version.id);
      return {
        versionId: version.id,
        base: replay.baseSnapshot,
        target: replay.targetSnapshot,
      };
    });
    const plan = planMerge(this.snapshot, sources);
    const versionId = ulid();
    const labels = conflicted.map((version) => `v${version.ordinal ?? "?"}`).join(", ");
    const intent: Intent = {
      id: ulid(),
      versionId,
      title: this.t("session.mergeTitle", { labels }),
      goal: this.t("session.mergeGoal", { count: conflicted.length }),
      tasks: [
        {
          id: ulid(),
          title: this.t("session.mergeTask"),
          status: "pending",
          dependsOn: [],
          acceptance: [
            this.t("session.mergeAcceptance.1"),
            this.t("session.mergeAcceptance.2"),
            this.t("session.mergeAcceptance.3"),
          ],
        },
      ],
      nodeIntents: [],
      author: this.currentActor(),
      createdAt: nowIso(),
      mode: "architecture",
      resolves: conflicted.map((version) => version.id),
    };
    const proposal = this.makeProposal(intent, plan.ops, [], null);
    proposal.architectureOnly = true;
    plan.notes.forEach((note, index) => {
      proposal.risks.push({
        id: `risk:merge:${index}`,
        level: "medium",
        title: this.t("session.mergeRiskTitle"),
        detail: note,
      });
    });
    this.setProposal(proposal);
    this.addMessage(
      "assistant",
      "proposal",
      this.t("session.mergeMessage", {
        count: plan.ops.length,
        labels,
        ops: plan.ops.length,
        collisions: this.t("session.mergeCollisions", { count: plan.notes.length }),
      }),
      { proposalId: proposal.id },
    );
    this.emitState();
    return this.getState();
  }

  private recordBase(versionId: string, parents: readonly string[]): RecordBase {
    return {
      id: ulid(),
      versionId,
      actor: this.currentActor(),
      hlc: formatHlc(this.clock.now()),
      parents: [...parents],
    };
  }

  private signature(versionId: string, diffHash: string, createdAt: string): string {
    return hashValue({
      versionId,
      diffHash,
      actor: this.currentActor().id,
      createdAt,
    });
  }

  private appendBundle(
    proposal: InternalProposal,
    decision: "approved" | "rejected",
    note: string,
  ): void {
    const versionId = proposal.id;
    const heads = walHeads(this.records);
    const intentRecord = makeIntentRecord(this.recordBase(versionId, heads), proposal.intent);
    let parents = [intentRecord.id];
    const opRecords = proposal.ops.map((op) => {
      const record = makeOpRecord(this.recordBase(versionId, parents), op);
      parents = [record.id];
      return record;
    });
    const touchRecords = proposal.touches.map((touch) => {
      const record = makeTouchRecord(this.recordBase(versionId, parents), touch);
      parents = [record.id];
      return record;
    });
    const createdAt = nowIso();
    const decisionPayload: Decision = {
      id: ulid(),
      versionId,
      decision,
      by: this.currentActor(),
      note,
      baseHash: proposal.baseHash,
      targetHash: proposal.targetHash,
      diffHash: proposal.diffHash,
      signature: this.signature(versionId, proposal.diffHash, createdAt),
      createdAt,
    };
    const decisionRecord = makeDecisionRecord(this.recordBase(versionId, parents), decisionPayload);
    const records: WalRecord[] = [intentRecord, ...opRecords, ...touchRecords, decisionRecord];
    // One fsync for the whole bundle instead of one per op. A 2,000-node import
    // otherwise blocks the main process for tens of seconds.
    this.assertWalWritable();
    appendRecords(walPath(this.root), records);
    for (const record of records) this.localWrites.add(record.id);
    proposal.opRecordIds = opRecords.map((record) => record.id);
    this.refreshFromWal();
  }

  async approveProposal(id: string, note = ""): Promise<AppState> {
    this.assertWalWritable();
    // Approving starts an implementation; it must never abort or overwrite
    // an operation that is already running (the old code aborted whatever
    // the single controller slot pointed at).
    this.assertOperationIdle("approve");
    const proposal = this.proposal;
    if (!proposal || proposal.id !== id) throw new Error(this.t("error.noMatchingProposal"));
    if (proposal.status !== "in_review") throw new Error(this.t("error.proposalNotInReview"));
    // Refuse plans that can only fail deterministically (no authorized
    // source paths, or no acceptance criteria) before anything is written
    // to the WAL, instead of approving into an English dead-loop error.
    // Architecture-only proposals never implement code and are exempt.
    if (!proposal.architectureOnly && proposal.intent.mode !== "architecture") {
      const blockers = planApprovalBlockers(
        {
          scopeEmpty:
            implementationScopePaths(
              proposal.intent,
              proposal.ops,
              proposal.touches,
              proposal.targetSnapshot,
              proposal.baseSnapshot,
            ).size === 0,
          acceptanceEmpty: !hasAcceptance(proposal.intent),
        },
        this.deps.settings.get().language,
      );
      // UI tasks must carry an executable assertion: prose acceptance for
      // a frontend change cannot be machine-checked and the acceptance
      // review cannot see the rendered result. Block approval (before any
      // WAL write) naming the tasks, instead of approving into a
      // verification that can only wave the UI through.
      for (const title of uiTasksMissingAssertions(proposal.intent.tasks)) {
        blockers.push(this.t("error.uiTaskNoAssertion", { title }));
      }
      if (blockers.length > 0) throw new Error(blockers.join("\n"));
    }
    if (hashSnapshot(this.snapshot) !== proposal.baseHash) {
      this.markProposalStale("architecture");
      this.emitState();
      throw new Error(this.t("error.architectureChanged"));
    }
    // Code-baseline guard: in-scope files hand-edited during review stale
    // the proposal instead of silently implementing against the new code.
    // Forced fresh hash — approval is the moment it must be exact.
    const drifted = this.proposalCodeDrift(true);
    if (drifted.length > 0) {
      this.markProposalStale("code", drifted);
      this.emitState();
      throw new Error(this.t("error.codeChanged", { paths: drifted.join(", ") }));
    }
    const preview = previewOps(this.snapshot, proposal.ops, proposal.id);
    if (preview.conflicts.length > 0) {
      this.markProposalStale("conflicts");
      this.emitState();
      throw new Error(this.t("error.staleProposal", { conflicts: preview.conflicts.join("; ") }));
    }
    const target = preview.snapshot;
    const intentConflicts = applyIntent(target, proposal.intent);
    if (intentConflicts.length > 0) {
      throw new Error(intentConflicts[0]?.message ?? this.t("error.intentTargetMissing"));
    }
    for (const touch of proposal.touches) {
      const conflict = applyTouch(target, touch);
      if (conflict) throw new Error(conflict.message);
    }
    if (hashSnapshot(target) !== proposal.targetHash) {
      this.markProposalStale("architecture");
      this.emitState();
      throw new Error(this.t("error.targetChanged"));
    }
    if (diffHashForChanges(proposal.intent, proposal.ops, proposal.touches) !== proposal.diffHash) {
      throw new Error(this.t("error.diffHashMismatch"));
    }
    try {
      this.appendBundle(proposal, "approved", note);
    } catch (error) {
      this.addMessage(
        "assistant",
        "error",
        this.t("session.approvalIncomplete", {
          message: error instanceof Error ? error.message : String(error),
        }),
      );
      this.emitState();
      throw error;
    }
    proposal.status = "approved";
    this.persistProposal();
    const version = this.snapshot.versions[proposal.id];
    const ordinal = version?.ordinal ?? "?";
    if (proposal.architectureOnly) {
      this.addMessage("assistant", "text", this.t("session.approvedArchitecture", { ordinal }), {
        proposalId: proposal.id,
      });
    } else {
      this.addMessage(
        "assistant",
        "text",
        this.t("session.approvedVersion", {
          ordinal,
          next: this.deps.settings.isAgentConfigured()
            ? this.t("session.startingImplementation")
            : this.t("session.implementationPaused"),
        }),
        { proposalId: proposal.id },
      );
    }
    this.emitState();
    if (!proposal.architectureOnly && this.deps.settings.isAgentConfigured()) {
      void this.implementVersion(proposal);
    }
    return this.getState();
  }

  async rejectProposal(id: string, note = ""): Promise<AppState> {
    this.assertWalWritable();
    this.assertOperationIdle("reject");
    const proposal = this.proposal;
    if (!proposal || proposal.id !== id) throw new Error(this.t("error.noMatchingProposal"));
    if (proposal.status !== "in_review" && proposal.status !== "stale") {
      throw new Error(this.t("error.proposalNotRejectable"));
    }
    this.appendBundle(proposal, "rejected", note);
    proposal.status = "rejected";
    this.persistProposal();
    // A rejection reason must reach the next planning turn as structured
    // context (rejected plan + reason), not only as a chat line the
    // planner can ignore and regenerate the same plan. Persisted with the
    // chat via the message below; cleared when a fresh proposal lands.
    // Architecture-only rejections carry no planner plan, so they skip it.
    if (note.trim() && !proposal.architectureOnly && proposal.intent.mode !== "architecture") {
      this.pendingPlanFeedback = buildRejectedContext({
        intent: proposal.intent,
        ops: proposal.ops,
        touches: proposal.touches,
        warnings: proposal.warnings,
        feedback: note.trim(),
        originalRequest: proposal.originalRequest,
      });
    }
    this.addMessage(
      "assistant",
      "text",
      note ? this.t("session.rejectedWithNote", { note }) : this.t("session.rejected"),
      { proposalId: proposal.id },
    );
    this.emitState();
    return this.getState();
  }

  /**
   * AGENTS.md rules for prompts: project-level file from the repo root plus
   * the global user-level file (via deps), read fresh every turn. Empty when
   * neither file exists so callers can skip the prompt section entirely.
   */
  /**
   * Enabled standing constraints: project rules plus user-level rules
   * (item 37, enforced in every project). Project wins on id collision.
   */
  private enabledConstraintRules(): ConstraintRule[] {
    const loaded = loadConstraints(this.root);
    if (loaded.error && !this.storeWarningNotices.has(loaded.error)) {
      // M13: corrupt constraints must be announced, not silently
      // treated as "no rules" in prompts/planning.
      this.storeWarningNotices.add(loaded.error);
      this.addMessage("system", "error", loaded.error);
    }
    const project = loaded.file.rules.filter((rule) => rule.enabled);
    const ids = new Set(project.map((rule) => rule.id));
    const user = (this.deps.userProfile?.enabledUserConstraints() ?? []).filter(
      (rule) => !ids.has(rule.id),
    );
    return [...project, ...user];
  }

  /** Publish architecture metadata to the cross-project index (no code by default). */
  private recordCrossProjectIndex(): void {
    const profile = this.deps.userProfile;
    if (!profile) return;
    try {
      profile.recordProject({
        root: this.root,
        name: this.config.project.name,
        constraintNames: loadConstraints(this.root).file.rules.map((rule) => rule.name),
        nodes: Object.values(this.snapshot.nodes)
          .filter((node) => node.level !== "facet")
          .map((node) => ({
            name: node.name,
            level: node.level,
            kind: node.kind,
            responsibility: node.responsibility,
            ...(node.file ? { file: node.file } : {}),
            ...(node.symbol ? { symbol: node.symbol } : {}),
          })),
      });
    } catch {
      // Cross-project index is best-effort metadata; never break a scan.
    }
  }

  private agentRules(): string {
    const sections: string[] = [];
    try {
      const project = readProjectAgentsMd(this.root);
      if (project.trim()) {
        sections.push(`PROJECT RULES (AGENTS.md in the project root):\n${project.trim()}`);
      }
    } catch {
      // A missing or unreadable project file must not break the turn.
    }
    const global = this.deps.globalRules?.() ?? "";
    if (global.trim()) {
      sections.push(`GLOBAL RULES (user-level AGENTS.md):\n${global.trim()}`);
    }
    // Enabled standing constraints are deterministic checks on every
    // implementation; planning (and implementing) against them up front
    // beats discovering them in the repair loop.
    try {
      const enabled = this.enabledConstraintRules();
      if (enabled.length > 0) {
        sections.push(
          `STANDING CONSTRAINTS (deterministic checks, enforced by code):\n${enabled
            .map((rule) => `- ${rule.name}: ${describeConstraintRule(rule)}`)
            .join("\n")}`,
        );
      }
      const preferences = preferencePromptBlock(this.deps.userProfile?.preferences() ?? []);
      if (preferences) sections.push(preferences);
    } catch {
      // A broken constraints file is surfaced in state; prompt building
      // must not fail because of it.
    }
    return sections.join("\n\n");
  }

  /**
   * Symbol-aware source context. For each requested path, pull the related LSP
   * symbols (from `lastLspFacts`) and inject only ~40 lines around each symbol
   * instead of a blunt head-truncation of the whole file. Falls back to a
   * head-truncated whole file when the language server reported no symbols for
   * it. This is how the approved architecture narrows the LLM's context to the
   * relevant code without the model re-reading the file via tools.
   */
  private symbolWindow(
    path: string,
    root: string,
    symbols: ReadonlyArray<{ line?: number; character?: number }>,
  ): string {
    let content = "";
    try {
      const target = this.safeWritePath(path, root);
      content = readFileSync(target.absolute, "utf8");
    } catch {
      return ""; // missing file (new component) — caller handles it
    }
    return symbolWindowContent(content, symbols);
  }

  /** LSP diagnostics for the given files, rendered compactly for the prompt. */
  private diagnosticsFor(paths: readonly string[]): string {
    return diagnosticsBlock(this.lastLspFacts?.diagnostics ?? [], paths);
  }

  /** Facet/L1 intents relevant to one worker's file scope (pure helper). */
  private relevantNodeIntents(
    scope: ReadonlySet<string> | null,
  ): import("../../shared/arch/types").NodeIntent[] {
    return intentsForScope(
      this.proposal?.intent.nodeIntents ?? [],
      scope,
      this.proposal?.targetSnapshot ?? this.snapshot,
      this.proposal?.baseSnapshot,
    );
  }

  /** Render facet/L1 intents as a prominent, model-visible block. */
  private facetIntentBlock(
    intents: readonly import("../../shared/arch/types").NodeIntent[],
  ): string {
    return formatFacetIntents(
      intents,
      this.proposal?.targetSnapshot ?? this.snapshot,
      this.proposal?.baseSnapshot,
    );
  }

  private fileContext(paths: readonly string[], maxChars = 80_000, root = this.root): string {
    return assembleFileContext(
      paths,
      maxChars,
      symbolsByPath(this.lastLspFacts?.symbols ?? []),
      (path, symbols) => this.symbolWindow(path, root, symbols),
    );
  }

  private safeWritePath(
    relativePath: string,
    root = this.root,
  ): { relative: string; absolute: string } {
    const clean = normalizeProjectPath(relativePath);
    const rootResolved = resolve(root);
    const absolute = resolve(rootResolved, clean);
    if (absolute !== rootResolved && !absolute.startsWith(`${rootResolved}${sep}`)) {
      throw new Error(this.t("error.pathEscapesRoot", { path: relativePath }));
    }
    // Compare realpaths on BOTH sides: rootResolved is lexical (/var/… on
    // macOS) while canonicalExistingPath(target) is canonical (/private/var/…), so
    // the old check branded every existing file under a symlinked root an
    // escape. Judge the deepest existing ancestor so a symlinked parent
    // directory cannot smuggle a not-yet-created leaf outside either.
    const rootReal = existsSync(rootResolved) ? canonicalExistingPath(rootResolved) : rootResolved;
    let ancestor = absolute;
    while (!existsSync(ancestor) && dirname(ancestor) !== ancestor) {
      ancestor = dirname(ancestor);
    }
    if (existsSync(ancestor)) {
      const real = canonicalExistingPath(ancestor);
      if (real !== rootReal && !real.startsWith(`${rootReal}${sep}`)) {
        throw new Error(this.t("error.pathEscapesSymlink", { path: relativePath }));
      }
    }
    return { relative: clean, absolute };
  }

  private writeFileAtomic(absolute: string, content: string): void {
    mkdirSync(dirname(absolute), { recursive: true });
    const temp = `${absolute}.${process.pid}.${ulid()}.tmp`;
    try {
      writeFileSync(temp, content, "utf8");
      renameSync(temp, absolute);
    } catch (error) {
      try {
        unlinkSync(temp);
      } catch {
        // best effort
      }
      throw error;
    }
  }

  private async implementVersion(
    proposal: InternalProposal,
    options: { retained?: RetainedImplementation | null; reacceptOnly?: boolean } = {},
  ): Promise<void> {
    const retained = options.retained ?? null;
    const reacceptOnly = options.reacceptOnly === true && retained !== null;
    // Acquire synchronously, before the first await: callers (approve /
    // retry / reaccept) checked idleness in the same tick, so this succeeds
    // on the normal path. If another operation somehow owns the session,
    // refuse visibly instead of aborting it (the old single-slot code
    // aborted whatever was running).
    const operation = this.operations.tryAcquire(reacceptOnly ? "reaccept" : "implement");
    if (!operation) {
      const current = this.operations.current;
      this.addMessage(
        "assistant",
        "error",
        this.t("error.operationBusy", {
          current: current ? this.operationLabel(current.kind) : this.operationLabel("implement"),
          requested: this.operationLabel(reacceptOnly ? "reaccept" : "implement"),
        }),
        { proposalId: proposal.id },
      );
      this.emitState();
      return;
    }
    const signal = operation.signal;
    let implementationWorkspace: string | null = null;
    const provider = this.deps.settings.providerConfig();
    if (!isProviderConfigured(provider)) {
      operation.release();
      this.agentStatus = { phase: "error", message: this.t("session.noProvider") };
      this.emitState();
      return;
    }
    // Toolchain preflight: a missing compiler pauses the task here —
    // before any model spend — with an install prompt and a Continue
    // button, instead of burning the step budget on "cargo: not found"
    // retries and failing with nothing written. The approved proposal
    // and any retained staging stay put; Continue re-enters this same
    // implementation once the toolchain is installed.
    if (!reacceptOnly) {
      const scopeFiles = [
        ...implementationScopePaths(
          proposal.intent,
          proposal.ops,
          proposal.touches,
          proposal.targetSnapshot,
          proposal.baseSnapshot,
        ),
      ];
      const missing = missingToolchains(this.root, scopeFiles);
      if (missing.length > 0) {
        operation.release();
        const details = formatMissingToolchains(missing);
        this.agentStatus = {
          phase: "idle",
          message: this.t("session.toolchainPaused", { details }),
          versionId: proposal.id,
        };
        this.addMessage("assistant", "text", this.t("session.toolchainPaused", { details }), {
          proposalId: proposal.id,
          action: "continue-implementation",
        });
        this.emitState();
        return;
      }
    }
    if (!reacceptOnly) {
      this.announceMissingLsp(
        [
          ...implementationScopePaths(
            proposal.intent,
            proposal.ops,
            proposal.touches,
            proposal.targetSnapshot,
            proposal.baseSnapshot,
          ),
        ],
        proposal.id,
      );
    }
    this.agentStatus = {
      phase: "implementing",
      message: this.t("session.implementing", { title: proposal.intent.title }),
      versionId: proposal.id,
    };
    this.setAgentWait("implementing", this.t("wait.implementingStep", { current: 0, total: 32 }), {
      current: 0,
      total: 32,
      fresh: true,
    });
    this.emitAgentState();
    // Retention tracking: whatever stage fails, the catch block keeps the
    // staged edits and evidence instead of discarding the whole attempt.
    let failureStage: ImplementationFailureStage = "worker";
    let committed = false;
    let walRecorded = false;
    let latestChanged: StagedFileEdit[] = [];
    // Live view of the staging area once it exists, so the catch block can
    // retain partial staging even when staging itself throws mid-batch.
    let stagedSnapshot: () => StagedFileEdit[] = () => latestChanged;
    let latestProjectChecks: ImplementationCheck[] = retained?.projectChecks ?? [];
    let latestAcceptanceDetail: string | undefined = retained?.acceptanceDetail;
    const metricTokensAtStart = this.usageTokensTotal();
    // Hard token budget for the whole run (workers + repair + acceptance):
    // crossing it aborts the operation instead of letting a runaway loop
    // spend unbounded tokens under the step cap. A budget stop is NOT a
    // user cancellation: it is recorded as a failure and the staged edits
    // are retained for retry (the budget message promises exactly that).
    const implementSettings = this.deps.settings.get();
    const tokenBudgetLimit = implementSettings.agent.implementationTokenBudget ?? 2_000_000;
    const budgetUsdLimit = implementSettings.agent.implementationBudgetUsd ?? 0;
    const implementBudget = new TokenBudget(tokenBudgetLimit);
    const burn = new BurnTracker(tokenBudgetLimit, budgetUsdLimit);
    // Phase routing (item 3): implement strong, repair/acceptance cheap.
    const implementProvider = this.routedProvider(provider as ProviderConfig, "implement", {
      remainingTokens: tokenBudgetLimit,
      ...(budgetUsdLimit > 0 ? { remainingBudgetUsd: budgetUsdLimit } : {}),
    });
    // Repair/acceptance routing also sees the remaining budget (H14:
    // they used to route blind and start over-budget).
    const repairProvider = this.routedProvider(provider as ProviderConfig, "repair", {
      remainingTokens: tokenBudgetLimit,
      ...(budgetUsdLimit > 0 ? { remainingBudgetUsd: budgetUsdLimit } : {}),
    });
    const acceptanceProvider = this.routedProvider(provider as ProviderConfig, "acceptance", {
      remainingTokens: tokenBudgetLimit,
      ...(budgetUsdLimit > 0 ? { remainingBudgetUsd: budgetUsdLimit } : {}),
    });
    let budgetExceeded: { usedTokens: number; limitTokens: number } | null = null;
    let usdBudgetExceeded: { usedUsd: number; limitUsd: number } | null = null;
    let unpricedBurnWarned = false;
    const onImplementUsage = (
      source: UsageSource,
      usage: ProviderTokenUsage,
      model: string = implementProvider.provider.model,
    ): void => {
      this.recordUsage(source, model, usage);
      const snapshot = implementBudget.record(usage);
      const burnSnapshot = burn.record(usage, this.ratesForModel(model));
      if (
        budgetUsdLimit > 0 &&
        burnSnapshot.pricePartial &&
        !unpricedBurnWarned &&
        !signal.aborted
      ) {
        // H15: part of the burn has unknown prices, so the USD budget
        // is a floor, not a hard stop — say so while it matters.
        unpricedBurnWarned = true;
        this.addMessage(
          "assistant",
          "text",
          `USD budget note: ${burnSnapshot.unpricedCalls} call(s) so far ran on a model ` +
            "with unknown prices and are not counted toward the USD budget; the USD " +
            "hard stop can only enforce the priced part. The token budget still applies.",
          { proposalId: proposal.id },
        );
        this.emitState();
      }
      // Live burn warning at 80% (item 33): while reacting is still
      // possible, not only at the hard stop.
      if (burnSnapshot.justCrossed.includes("warn") && !signal.aborted) {
        this.addMessage(
          "assistant",
          "text",
          `Budget warning: ${burnSnapshot.summary}. The run continues; ` +
            "Stop retains the staged edits so far.",
          { proposalId: proposal.id },
        );
        this.emitState();
      }
      if (snapshot.justExceeded && !signal.aborted) {
        budgetExceeded = {
          usedTokens: snapshot.usedTokens,
          limitTokens: snapshot.limitTokens,
        };
        this.addMessage(
          "assistant",
          "error",
          this.t("error.implementationTokenBudget", {
            used: snapshot.usedTokens.toLocaleString(),
            limit: snapshot.limitTokens.toLocaleString(),
          }),
          { proposalId: proposal.id },
        );
        operation.controller.abort();
        return;
      }
      if (
        budgetUsdLimit > 0 &&
        burnSnapshot.usedCostUsd !== null &&
        burnSnapshot.usedCostUsd >= budgetUsdLimit &&
        !usdBudgetExceeded &&
        !signal.aborted
      ) {
        usdBudgetExceeded = { usedUsd: burnSnapshot.usedCostUsd, limitUsd: budgetUsdLimit };
        this.addMessage(
          "assistant",
          "error",
          `Implementation USD budget exceeded: $${burnSnapshot.usedCostUsd.toFixed(2)} burned, ` +
            `limit $${budgetUsdLimit.toFixed(2)}. The run was stopped before spending more; ` +
            "staged edits are retained for retry. The model floor was not lowered to fit.",
          { proposalId: proposal.id },
        );
        operation.controller.abort();
      }
    };
    // Pre-implementation estimate (item 33), announced before any model
    // spend when it is large or already over budget; the full estimate
    // is also on the review card (proposalView.costEstimate).
    if (!reacceptOnly) {
      const authorized = [
        ...implementationScopePaths(
          proposal.intent,
          proposal.ops,
          proposal.touches,
          proposal.targetSnapshot,
          proposal.baseSnapshot,
        ),
      ];
      const estimate = this.proposalCostEstimate(proposal, authorized);
      // H14/H15 pre-flight: when even the optimistic end of the range
      // exceeds a configured budget, refuse before any model spend
      // instead of starting a run that must hard-stop mid-flight.
      // (Point estimate over budget still runs: the range is wide and
      // the in-run hard stops + retention bound the loss.)
      const usdLowEstimate =
        estimate.estimatedCostUsd !== null && estimate.estimatedTokens > 0
          ? (estimate.estimatedCostUsd * estimate.lowTokens) / estimate.estimatedTokens
          : null;
      if (
        estimate.lowTokens > tokenBudgetLimit ||
        (budgetUsdLimit > 0 && usdLowEstimate !== null && usdLowEstimate > budgetUsdLimit)
      ) {
        operation.release();
        this.agentStatus = {
          phase: "error",
          message: `Cost estimate ${estimate.summary} exceeds the configured budget even at its optimistic end; implementation not started. Raise the budget in Settings or split the proposal.`,
          versionId: proposal.id,
        };
        this.addMessage("assistant", "error", this.agentStatus.message, {
          proposalId: proposal.id,
        });
        this.emitState();
        return;
      }
      if (budgetUsdLimit > 0 && !estimate.priceKnown) {
        this.addMessage(
          "assistant",
          "text",
          "USD budget note: some phase models have unknown prices, so the USD budget " +
            "cannot hard-stop the unpriced part of this run; the token budget still applies. " +
            `Basis: ${estimate.basis.join("; ")}.`,
          { proposalId: proposal.id },
        );
      }
      if (
        estimate.estimatedTokens > 250_000 ||
        estimate.overTokenBudget ||
        estimate.overUsdBudget
      ) {
        this.addMessage(
          "assistant",
          "text",
          `Cost estimate before implementation: ${estimate.summary}. ` +
            `Basis: ${estimate.basis.join("; ")}. ` +
            `Routing: ${implementProvider.summary}; repair ${repairProvider.provider.model}, ` +
            `acceptance ${acceptanceProvider.provider.model}.`,
          { proposalId: proposal.id },
        );
      } else if (
        modelRoutingConfigured(
          provider as ProviderConfig,
          normalizeModelTiers(implementSettings.agent.modelTiers),
        )
      ) {
        logLlm({
          event: "checkpoint",
          phase: "implement",
          model: implementProvider.provider.model,
          responsePreview: `${implementProvider.summary}; repair=${repairProvider.provider.model}; acceptance=${acceptanceProvider.provider.model}; estimate=${estimate.summary}`,
        });
      }
    }
    // Incremental staged snapshot (item 12, H11/M18): edits from EVERY
    // worker (and repair) merge into one retained record as they land,
    // so Stop/crash/budget abort retains partial work. The old code
    // only snapshotted a single worker and repair merged over an empty
    // base, so a crash mid-repair lost the main implementation.
    type IncrementalEdit = { path: string; content?: string; delete?: boolean };
    const incrementalByPath = new Map<string, IncrementalEdit>();
    // Seed the merge base with the previous attempt's retained edits,
    // including scope-out edits no worker owns this round.
    for (const edit of retained?.edits ?? []) {
      incrementalByPath.set(
        edit.path,
        edit.content === null
          ? { path: edit.path, delete: true }
          : { path: edit.path, content: edit.content },
      );
    }
    let incrementalStaged: IncrementalEdit[] = [...incrementalByPath.values()];
    // Baselines captured at run start (M18): reading originalContent at
    // snapshot time absorbed hand edits made during the run into the
    // baseline, defeating drift detection and silently overwriting them.
    const incrementalBaselines = new Map<string, { exists: boolean; content: string }>();
    for (const edit of retained?.edits ?? []) {
      incrementalBaselines.set(edit.path, {
        exists: edit.originalExists,
        content: edit.originalContent,
      });
    }
    for (const path of implementationScopePaths(
      proposal.intent,
      proposal.ops,
      proposal.touches,
      proposal.targetSnapshot,
      proposal.baseSnapshot,
    )) {
      if (incrementalBaselines.has(path)) continue;
      const absolute = join(this.root, path);
      const exists = existsSync(absolute);
      incrementalBaselines.set(path, {
        exists,
        content: exists ? readFileSync(absolute, "utf8") : "",
      });
    }
    const baselineFor = (path: string): { exists: boolean; content: string } => {
      let baseline = incrementalBaselines.get(path);
      if (!baseline) {
        const absolute = join(this.root, path);
        const exists = existsSync(absolute);
        baseline = { exists, content: exists ? readFileSync(absolute, "utf8") : "" };
        incrementalBaselines.set(path, baseline);
      }
      return baseline;
    };
    const persistIncrementalStaged = (edits: IncrementalEdit[]): void => {
      // Merge, never replace: a parallel worker's snapshot only knows
      // its own scope, repair only its fix — absence is not deletion.
      for (const edit of edits) incrementalByPath.set(edit.path, edit);
      incrementalStaged = [...incrementalByPath.values()];
      if (incrementalStaged.length === 0) return;
      const retainedEdits = incrementalStaged.map((edit) => {
        const baseline = baselineFor(edit.path);
        return {
          path: edit.path,
          content: edit.delete ? null : (edit.content ?? ""),
          originalExists: baseline.exists,
          originalContent: baseline.content,
        };
      });
      const prior = this.retainedImplementations.get(proposal.id);
      this.retainedImplementations.set(proposal.id, {
        versionId: proposal.id,
        // Preserve the previous failure's stage/evidence until this run
        // produces its own verdict (H11 seed-degradation).
        stage: prior && prior.stage !== "worker" ? prior.stage : "worker",
        reason:
          retained && prior?.reason
            ? prior.reason
            : "Incremental staged snapshot (run in progress or interrupted).",
        projectChecks: latestProjectChecks.length
          ? latestProjectChecks
          : (prior?.projectChecks ?? []),
        edits: retainedEdits,
        summary: attemptSummary || prior?.summary || "",
        notes: attemptNotes.length ? attemptNotes : (prior?.notes ?? []),
        warnings: attemptWarnings.length ? attemptWarnings : (prior?.warnings ?? []),
        reacceptOnly: false,
        retainedAt: nowIso(),
      });
      // M18: a failed write must be announced (deduped), not ignored
      // while the UI promises Stop retains staging.
      this.announcePersistFailure("retained", this.persistRetained().ok);
    };
    const onStagedSnapshotError = (message: string): void => {
      this.announcePersistFailure("retained", false);
      logLlm({ event: "error", phase: "implement", error: `staged snapshot failed: ${message}` });
    };
    let latestAcceptanceCheck: ImplementationCheck | null = null;
    let latestConstraintRules: ConstraintRule[] = [];
    const attemptStartedAt = Date.now();
    // Structured acceptance report for the outcome chat message. Tokens are
    // the usage-ledger delta over the attempt (same口径 as task metrics);
    // duration is wall time of this attempt. Rules load on demand for the
    // paths that never ran checks this round (reaccept / early failure) so
    // intercepts still carry source/approval metadata when available.
    const acceptanceReportFor = (input: {
      outcome: "pass" | "fail";
      failureStage?: string;
      projectChecks: readonly ImplementationCheck[] | null;
      acceptanceCheck?: ImplementationCheck | null;
      acceptanceState: "ran" | "assertions-only" | "not-run" | "call-failed";
      acceptanceCallError?: string;
      otherChecks?: readonly ImplementationCheck[];
      edits: readonly StagedFileEdit[];
      committed: boolean;
    }): AcceptanceReport => {
      let rules = latestConstraintRules;
      if (rules.length === 0) {
        try {
          rules = this.enabledConstraintRules();
        } catch {
          rules = [];
        }
      }
      return buildAcceptanceReport({
        ...input,
        assertionCount:
          intentAssertions(proposal.intent).length +
          intentBrowserAssertions(proposal.intent).length,
        constraintRules: rules,
        tokens: Math.max(0, this.usageTokensTotal() - metricTokensAtStart),
        durationMs: Date.now() - attemptStartedAt,
      });
    };
    const acceptanceStateFor = (
      check: ImplementationCheck | null,
    ): "ran" | "assertions-only" | "not-run" =>
      !check
        ? "not-run"
        : acceptanceCriteria(proposal.intent).length === 0 &&
            intentAssertions(proposal.intent).length +
              intentBrowserAssertions(proposal.intent).length >
              0
          ? "assertions-only"
          : "ran";
    let attemptSummary = retained?.summary ?? "";
    let attemptNotes: string[] = retained?.notes ?? [];
    let attemptWarnings: string[] = [];
    // Delivery-metric tracking for this attempt (recorded exactly once, on
    // success or failure, in the success path / catch block below).
    let metricRepairRounds = 0;
    let metricAcceptance: "pass" | "fail" | "none" = "none";
    let metricRecorded = false;
    const recordImplementationMetric = (
      outcome: "pass" | "fail" | "cancelled",
      checks: readonly ImplementationCheck[],
    ): void => {
      if (metricRecorded) return;
      metricRecorded = true;
      this.recordTaskMetric({
        kind: "implementation",
        versionId: proposal.id,
        outcome,
        repairRounds: metricRepairRounds,
        checksPassed: checks.filter((check) => check.status === "pass").length,
        checksFailed: checks.filter((check) => check.status === "fail").length,
        acceptance: metricAcceptance,
        tokens: Math.max(0, this.usageTokensTotal() - metricTokensAtStart),
        model: implementProvider.provider.model,
        ...(burn.snapshot().usedCostUsd !== null
          ? { costUsd: burn.snapshot().usedCostUsd as number }
          : {}),
      });
    };
    try {
      // Best-effort Git checkpoint before any edit reaches the project. The
      // chat exposes it so the user can undo the whole turn afterwards.
      const checkpoint = await createCheckpoint(this.root, `jin: ${proposal.intent.title}`);
      if (checkpoint) {
        this.checkpoints.set(proposal.id, { hash: checkpoint, createdAt: nowIso() });
        this.lastCheckpointVersionId = proposal.id;
        // Land it on disk before any edit reaches the project, so a crash
        // or restart mid-implementation still leaves an undo path.
        if (!this.persistCheckpoints()) {
          this.addMessage("system", "text", this.t("session.checkpointPersistFailed"));
        }
        logLlm({
          event: "checkpoint",
          phase: "checkpoint",
          responsePreview: checkpoint.slice(0, 12),
        });
      }
      await this.ensureScan(signal);
      const workspace = await createImplementationWorkspace(this.root, signal);
      const workspaceCreatedAtMs = Date.now();
      implementationWorkspace = workspace;
      const reusePlan =
        proposal.reusePlan ??
        (await this.rag.plan(
          `${proposal.intent.title}\n${proposal.intent.goal}`,
          this.deps.settings.get().language,
        ));
      proposal.reusePlan = reusePlan;
      const wantedPaths = new Set<string>();
      for (const op of proposal.ops) {
        if (op.op === "node.add" && op.node.file) wantedPaths.add(op.node.file);
        if (op.op === "node.update") {
          const node = this.snapshot.nodes[op.id];
          if (node?.file) wantedPaths.add(node.file);
        }
        if (op.op === "node.remove") {
          const node = this.snapshot.nodes[op.id];
          if (node?.file) wantedPaths.add(node.file);
        }
      }
      for (const nodeIntent of proposal.intent.nodeIntents) {
        const target = this.snapshot.nodes[nodeIntent.facetId ?? nodeIntent.nodeId];
        if (target?.file) wantedPaths.add(target.file);
      }
      for (const candidate of reusePlan.candidates.slice(0, 6)) wantedPaths.add(candidate.path);
      // Architecture → file fallback: nodes the plan left without an explicit
      // `file` but that name a symbol or responsibility. Reverse-lookup the
      // symbol in the LSP index so the context is still narrowed to the right
      // files; only when nothing resolves do we fall back to grep/glob.
      const symbolToPath = new Map<string, string>();
      for (const symbol of this.lastLspFacts?.symbols ?? []) {
        if (!symbolToPath.has(symbol.name)) symbolToPath.set(symbol.name, symbol.path);
      }
      const unresolved: string[] = [];
      for (const op of proposal.ops) {
        if (op.op === "edge.add" || op.op === "edge.remove") continue;
        const node = op.op === "node.add" ? op.node : this.snapshot.nodes[op.id];
        if (node && !node.file) {
          const hint = node.symbol || node.name;
          const path = hint ? symbolToPath.get(hint) : undefined;
          if (path) wantedPaths.add(path);
          else if (hint) unresolved.push(hint);
        }
      }
      const skills = this.skills.promptFor(`${proposal.intent.title}\n${proposal.intent.goal}`);
      const ekoSystem = `You are Jin's implementation agent running inside Eko. The architecture has already been approved by a human; code must conform to it.
Rules:
${TOOL_HIERARCHY_RULES}
- Your first lookup call MUST be architecture with a query for the module/file/symbol you are about to touch (todo_write does not count as a lookup and does not unlock lower tiers). Write the todo_write list after that first fact call; keep it updated (exactly one item in_progress).
- Use apply_patch for existing files; every edit is a unified diff and is staged virtually.
- Keep unified-diff hunk line counts exact. Never use placeholder hunk headers; if apply_patch rejects a patch, regenerate it from the current file contents.
- Use write_file only for new files or when a patch cannot represent the change.
- Use delete_file for approved removals. All edits are staged virtually; they are applied atomically after the run.
- Use run_shell ONLY for bounded project checks/builds/tests — never for code inspection or lookup (cat/head/tail/grep/rg/find are rejected by the tool layer; ls/echo to verify generated output are fine). Commands must stay inside the project, time out quickly, and are audited in .jin/cache/shell-audit.jsonl.
- Use fetch_url to read public documentation when unsure about an API; use web_search only if a search endpoint is configured. Never guess API signatures you can verify.
- MCP tools (mcp__server__tool) are for external capabilities architecture/LSP cannot provide; they never substitute for tier 1-2 code facts and must not be used to explore the codebase.
- Never modify .jin/, .git/, node_modules/, dist/, dist-electron/, or release/. The tools reject those paths.
- Keep the change within approved files or their conventional test companions. Do not add helper files unless they are explicitly present in the approved architecture scope.
- Before finishing, run run_checks and fix any failing typecheck/lint/test/build check. A frontend change needs deterministic runtime evidence (passing build, startup smoke, command assertion, or passing browser assertion — the frontend verification stage loads the built UI in a hidden browser at desktop+mobile viewports and fails on console/page/network errors, blank DOM, and responsive/a11y subset errors) or it cannot be verified.
- Before finishing, go through every line of the "Facet-level intent (must satisfy)" block and confirm in your summary that each one is satisfied (or explain why it could not be).
- Work until the implementation is complete, then finish with a short plain-text summary of what changed.
- If an approved file cannot be implemented, explain why in the summary instead of inventing unrelated files.`;
      const agentRules = this.agentRules();
      const systemPrompt = agentRules
        ? `${ekoSystem}\n\nRULES FROM AGENTS.md (must be respected while implementing):\n${agentRules}`
        : ekoSystem;
      const settings = this.deps.settings.get();
      const allowedPaths = implementationScopePaths(
        proposal.intent,
        proposal.ops,
        proposal.touches,
        proposal.targetSnapshot,
        proposal.baseSnapshot,
      );
      if (allowedPaths.size === 0) {
        throw new Error(this.t("error.planNoScopeImplement"));
      }
      if (!hasAcceptance(proposal.intent)) {
        throw new Error(this.t("error.planNoAcceptanceImplement"));
      }
      // 0 = auto: Jin splits only when tasks are genuinely independent (up to
      // 3 workers); 1 forces a single worker; N caps the parallel sub-agents.
      const workerCap = settings.agent.maxWorkers;
      const independent =
        workerCap <= 1
          ? []
          : (independentImplementationTasks(proposal.intent.tasks, workerCap || 3) ?? []);
      const assignedTasks: Array<IntentTask | null> =
        independent.length > 1 ? [...independent] : [null];
      // Constraints agreed in chat often never reach the intent; carry the
      // compacted summary + recent user requests into every worker prompt
      // (clipped/marked inside the block so it cannot crowd out context).
      const conversationBlock = implementationContextBlock(
        this.conversationSummary,
        this.messages
          .filter((message) => message.role === "user" && message.kind === "text")
          .map((message) => message.content),
      );
      const workerInput = (
        task: IntentTask | null,
      ): { text: string; scope: ReadonlySet<string>; relevantIntents: number } => {
        const workerIntent = task ? { ...proposal.intent, tasks: [task] } : proposal.intent;
        const scope = task ? implementationTaskPaths(task.files ?? []) : allowedPaths;
        const readPaths = task
          ? unique([
              ...task.files!,
              ...reusePlan.candidates.slice(0, 6).map((candidate) => candidate.path),
            ])
          : unique([...wantedPaths]);
        const workerContext = this.fileContext(readPaths, 80_000, workspace);
        const diagnostics = this.diagnosticsFor(readPaths);
        const notesForWorker: string[] = [];
        if (unresolved.length > 0) {
          notesForWorker.push(
            `Architecture nodes without a resolved file: query architecture by name/symbol and lsp_symbols first; only if both fail, scoped grep/glob with a why. Nodes: ${unresolved.join(", ")}`,
          );
        }
        // Only this worker's facet/L1 intents, rendered prominently so the model
        // must satisfy them rather than digging them out of the intent JSON.
        const intents = this.relevantNodeIntents(task ? scope : null);
        const facetBlock = this.facetIntentBlock(intents);
        return {
          text: [
            `Intent:\n${JSON.stringify(workerIntent, null, 2)}`,
            `Approved structural ops:\n${JSON.stringify(proposal.ops, null, 2)}`,
            `Touch records:\n${JSON.stringify(proposal.touches, null, 2)}`,
            `ReusePlan:\n${JSON.stringify(reusePlan, null, 2)}`,
            task
              ? `Assigned task:\n${JSON.stringify(task, null, 2)}\nOnly implement this task in these approved paths: ${task.files?.join(", ")}`
              : "Implement the approved Intent and all its tasks.",
            facetBlock
              ? `Facet-level intent (must satisfy):\n${facetBlock}\nConfirm each of these is satisfied before you finish.`
              : "",
            conversationBlock,
            skills ? `Skills:\n${skills}` : "",
            workerContext
              ? `Existing source context (symbol-narrowed):\n${workerContext}`
              : "No existing source files were selected.",
            ...notesForWorker,
            diagnostics
              ? `Pre-existing diagnostics in the target files (fix what is in scope):\n${diagnostics}`
              : "",
            retained ? formatFailureEvidence(retained) : "",
          ]
            .filter(Boolean)
            .join("\n\n"),
          scope,
          relevantIntents: intents.length,
        };
      };
      const warnings: string[] = [];
      let rawEditBatches: Array<{ edits: unknown[]; scope: ReadonlySet<string> }> = [];
      let summary = "";
      let notes: string[] = [];
      // Per-worker stream sections: parallel workers never overwrite each
      // other's draft in one shared buffer (issue 21).
      let workerSections: WorkerStreamSection[] = [];
      const workerSteps = new Map<string, { step: number; total: number }>();
      const publishWorkerStream = (label: string, phase?: ChatStream["phase"]): void => {
        const content = renderWorkerSections(workerSections, "content");
        this.updateStream(content, {
          reasoning: renderWorkerSections(workerSections, "reasoning"),
          label,
          workerSections,
          ...(phase ? { phase } : content ? {} : { phase: "thinking" as const }),
        });
      };
      this.agentStatus = {
        ...this.agentStatus,
        message: this.t("session.ekoImplementing"),
      };
      this.emitAgentState();
      this.startStream(this.t("chat.streamImplementing"), proposal.id);
      const settled = reacceptOnly
        ? []
        : await Promise.allSettled(
            assignedTasks.map(async (task, index) => {
              const worker = workerInput(task);
              const workerLabel = task
                ? `[${index + 1}/${assignedTasks.length}] ${task.title}`
                : "Eko";
              const workerWorkspace =
                assignedTasks.length === 1
                  ? workspace
                  : await createImplementationWorkspace(workspace, signal);
              // H14 in-flight reservation: parallel workers reserve an
              // estimated first call against the shared budget before
              // starting; released when real usage first lands.
              let releaseReservation: (() => void) | null = null;
              try {
                releaseReservation = implementBudget.reserve(
                  Math.ceil(worker.text.length / 4) +
                    Math.min(settings.agent.maxTokens ?? 8000, 8000),
                );
              } catch (error) {
                if (error instanceof TokenBudgetExceededError) {
                  budgetExceeded = {
                    usedTokens: error.usedTokens,
                    limitTokens: error.limitTokens,
                  };
                }
                throw error;
              }
              try {
                const eko = await runEkoCoder({
                  root: workerWorkspace,
                  lspRename: (renameInput) => this.lspRename(renameInput),
                  allowedPaths: [...worker.scope],
                  // Seed the previous attempt's retained edits (this worker's
                  // share) so the retry fixes them in place.
                  initialEdits: (retained?.edits ?? [])
                    .filter((edit) => worker.scope.has(edit.path))
                    .map((edit) =>
                      edit.content === null
                        ? { path: edit.path, delete: true as const }
                        : { path: edit.path, content: edit.content },
                    ),
                  provider: implementProvider.provider,
                  // Every worker snapshots incrementally (H11): snapshots
                  // merge by path, so parallel scopes cannot overwrite
                  // each other or the retained base.
                  onStagedSnapshot: persistIncrementalStaged,
                  onStagedSnapshotError,
                  system: systemPrompt,
                  task: `${worker.text}\n\nImplement only the assigned task using the staging tools. Finish with a short summary.`,
                  temperature: settings.agent.temperature,
                  maxTokens: settings.agent.maxTokens,
                  signal,
                  snapshot: this.snapshot,
                  intent: task ? { ...proposal.intent, tasks: [task] } : proposal.intent,
                  ops: proposal.ops,
                  reusePlan,
                  searchCode: (query, limit) => this.rag.search(query, limit ?? 8),
                  lspSymbols: (path, query, limit) => this.lspSymbolsFor(path, query, limit),
                  lspDiagnostics: (path, severity, limit) =>
                    this.lspDiagnosticsFor(path, severity, limit),
                  mcpTools: this.mcp.agentTools(signal),
                  images: this.lastUserImages,
                  rtk: settings.agent.rtkCompression,
                  sandbox: settings.agent.sandbox === true,
                  maxSteps: settings.agent.maxSteps ?? 32,
                  commandTimeoutSeconds: settings.agent.commandTimeoutSeconds ?? 120,
                  webSearch: { endpoint: provider.searchEndpoint, apiKey: provider.searchApiKey },
                  worker: workerLabel,
                  onTodos: (todoSummary) => {
                    if (signal.aborted) return;
                    this.agentStatus = {
                      ...this.agentStatus,
                      message: `${workerLabel}: ${todoSummary}`,
                    };
                    publishWorkerStream(`${workerLabel}: ${todoSummary}`);
                    this.pushActivity({ tool: "todo", detail: todoSummary });
                  },
                  onStep: (step, total) => {
                    if (signal.aborted) return;
                    workerSteps.set(workerLabel, { step, total });
                    const label = this.t("wait.implementingStep", {
                      current: step,
                      total,
                    });
                    this.setAgentWait("implementing", label, {
                      current: step,
                      total,
                      detail: workerLabel,
                    });
                    publishWorkerStream(`${workerLabel} · ${label}`);
                    this.emitProgressState(`step:${workerLabel}:${step}/${total}`);
                  },
                  onRetryWait: (wait) => {
                    if (signal.aborted) return;
                    this.agentStatus = {
                      ...this.agentStatus,
                      message: this.retryWaitMessage(wait.waitMs),
                    };
                    this.emitState();
                  },
                  onUsage: (usage) => {
                    releaseReservation?.();
                    releaseReservation = null;
                    onImplementUsage("eko", usage, implementProvider.provider.model);
                  },
                  onThinking: (text) => {
                    if (signal.aborted) return;
                    workerSections = upsertWorkerSection(workerSections, workerLabel, workerLabel, {
                      reasoning: text,
                    });
                    publishWorkerStream(`${workerLabel} · ${this.t("chat.streamImplementing")}`);
                  },
                  onText: (text, done) => {
                    if (signal.aborted) return;
                    workerSections = upsertWorkerSection(workerSections, workerLabel, workerLabel, {
                      content: text,
                    });
                    publishWorkerStream(
                      `${workerLabel} · ${this.t("chat.streamImplementing")}`,
                      done ? "thinking" : "responding",
                    );
                  },
                  onActivity: (entry) => {
                    if (signal.aborted) return;
                    this.pushActivity(entry);
                  },
                  onProgress: (message) => {
                    if (signal.aborted) return;
                    this.agentStatus = {
                      ...this.agentStatus,
                      message: `${workerLabel}: ${message}`,
                    };
                    this.updateStream(this.stream?.content ?? "", {
                      label: `${workerLabel}: ${message}`,
                      phase: "thinking",
                    });
                    this.emitProgressState(`progress:${workerLabel}:${message}`);
                  },
                });
                if (eko.edits.length === 0) {
                  const detail = [eko.summary.trim(), ...eko.warnings]
                    .filter(Boolean)
                    .join("\n")
                    .slice(0, 1_200);
                  throw new Error(
                    `${this.t("session.taskNoStagedChanges", { index: index + 1 })}${detail ? `\n${detail}` : ""}`,
                  );
                }
                return { worker, eko };
              } finally {
                releaseReservation?.();
                if (workerWorkspace !== workspace) {
                  await disposeImplementationWorkspace(workerWorkspace).catch(() => undefined);
                }
              }
            }),
          );
      const failedWorker = settled.find((result) => result.status === "rejected");
      // A failed worker no longer discards the others' staged edits: the
      // fulfilled batches are staged first, then the failure is thrown with
      // the partial staging retained for the retry.
      const workerFailure = failedWorker?.status === "rejected" ? failedWorker.reason : null;
      const workerResults = settled.flatMap((result) =>
        result.status === "fulfilled" ? [result.value] : [],
      );
      rawEditBatches = workerResults.map(({ worker, eko }) => ({
        edits: eko.edits,
        scope: worker.scope,
      }));
      summary = reacceptOnly
        ? (retained?.summary ?? "")
        : workerResults
            .map(({ eko }) => eko.summary)
            .filter(Boolean)
            .join("\n");
      notes = reacceptOnly
        ? (retained?.notes ?? [])
        : workerResults.flatMap(({ eko }) => eko.notes);
      warnings.push(...workerResults.flatMap(({ eko }) => eko.warnings));
      attemptSummary = summary;
      attemptNotes = notes;
      attemptWarnings = warnings;
      // The stream stays alive through the repair pass so its tool calls are
      // captured too; it is finished just before the result message is added.
      const changedFiles: string[] = [];
      const deletedFiles: string[] = [];
      const appliedEdits: Array<{ path: string; content: string }> = [];
      const originalFiles = new Map<string, { exists: boolean; content: string }>();
      const stagedFiles = new Map<string, StagedFileEdit>();
      const currentFile = (target: { absolute: string }) => {
        const staged = stagedFiles.get(target.absolute);
        if (staged) return { exists: staged.content !== null, content: staged.content ?? "" };
        let original = originalFiles.get(target.absolute);
        if (!original) {
          const exists = existsSync(target.absolute);
          original = {
            exists,
            content: exists ? readFileSync(target.absolute, "utf8") : "",
          };
          originalFiles.set(target.absolute, original);
        }
        return { exists: original.exists, content: original.content };
      };
      const stageFile = (
        target: { relative: string; absolute: string },
        content: string | null,
      ): void => {
        if (!originalFiles.has(target.absolute)) currentFile(target);
        const original = originalFiles.get(target.absolute);
        if (!original) throw new Error(`Missing original state for ${target.relative}`);
        stagedFiles.set(target.absolute, {
          path: target.relative,
          absolute: target.absolute,
          content,
          originalExists: original.exists,
          originalContent: original.content,
        });
      };
      // Stage raw edit batches into stagedFiles, collecting per-edit errors
      // instead of throwing on the first one: successfully staged files are
      // retained even when a sibling edit is a bad patch or out of scope.
      // Reused for the initial worker batches and for repair merges.
      const stageBatches = (
        batches: Array<{ edits: unknown[]; scope: ReadonlySet<string> }>,
      ): string[] => {
        const errors: string[] = [];
        for (const batch of batches)
          for (const raw of batch.edits) {
            // No abort throw here: staging returned edits is local work
            // with no model spend, and keeping them is exactly how a
            // Stop / budget stop retains recoverable staging instead of
            // discarding work the workers already produced.
            if (typeof raw !== "object" || raw === null) {
              errors.push("The model returned an edit that is not an object.");
              continue;
            }
            const edit = raw as Record<string, unknown>;
            const path = typeof edit.path === "string" ? edit.path : "";
            if (typeof edit.patch === "string" && edit.patch.trim()) {
              let patchedFiles;
              try {
                patchedFiles = parseUnifiedPatch(edit.patch, path || undefined);
              } catch (error) {
                errors.push(
                  this.t("session.patchFailed", {
                    path: path || this.t("common.patch"),
                    message: error instanceof Error ? error.message : String(error),
                  }),
                );
                continue;
              }
              for (const file of patchedFiles) {
                let target;
                try {
                  if (!batch.scope.has(file.path)) {
                    throw new Error(
                      `Path is outside this agent's approved task scope: ${file.path}`,
                    );
                  }
                  target = this.safeWritePath(file.path, workspace);
                } catch (error) {
                  errors.push(
                    this.t("session.patchFailed", {
                      path: file.path,
                      message: error instanceof Error ? error.message : String(error),
                    }),
                  );
                  continue;
                }
                const current = currentFile(target);
                if (file.isNew && current.exists) {
                  errors.push(this.t("session.skippedExisting", { path: file.path }));
                  continue;
                }
                if (!file.isNew && !file.isDelete && !current.exists) {
                  errors.push(this.t("session.skippedMissing", { path: file.path }));
                  continue;
                }
                try {
                  const patched = applyUnifiedPatchFile(current.content, file);
                  if (patched === null) {
                    if (current.exists) stageFile(target, null);
                    continue;
                  }
                  if (Buffer.byteLength(patched, "utf8") > MAX_EDIT_BYTES) {
                    errors.push(this.t("session.skippedTooLarge", { path: file.path }));
                    continue;
                  }
                  stageFile(target, patched);
                } catch (error) {
                  errors.push(
                    this.t("session.patchFailed", {
                      path: file.path,
                      message: error instanceof Error ? error.message : String(error),
                    }),
                  );
                }
              }
              continue;
            }
            if (!path) {
              errors.push("The model returned an edit without a project-relative path.");
              continue;
            }
            const safePath = normalizeProjectPath(path);
            if (!batch.scope.has(safePath)) {
              errors.push(`Path is outside this agent's approved task scope: ${safePath}`);
              continue;
            }
            const target = this.safeWritePath(safePath, workspace);
            if (edit.delete === true || edit.content === null) {
              if (currentFile(target).exists) stageFile(target, null);
              continue;
            }
            if (typeof edit.content !== "string") {
              errors.push(this.t("session.skippedNotString", { path }));
              continue;
            }
            if (Buffer.byteLength(edit.content, "utf8") > MAX_EDIT_BYTES) {
              errors.push(this.t("session.skippedTooLarge", { path }));
              continue;
            }
            stageFile(target, edit.content);
          }
        return errors;
      };
      const currentChanged = (): StagedFileEdit[] =>
        [...stagedFiles.values()].filter((edit) =>
          edit.content === null
            ? edit.originalExists
            : !edit.originalExists || edit.content !== edit.originalContent,
        );
      stagedSnapshot = currentChanged;
      let editErrors: string[] = [];
      if (reacceptOnly && retained) {
        // Rebuild the staging area from the retained edits, preserving their
        // original baselines so integration still detects source drift.
        for (const edit of retained.edits) {
          const target = this.safeWritePath(edit.path, workspace);
          originalFiles.set(target.absolute, {
            exists: edit.originalExists,
            content: edit.originalContent,
          });
          stagedFiles.set(target.absolute, {
            path: target.relative,
            absolute: target.absolute,
            content: edit.content,
            originalExists: edit.originalExists,
            originalContent: edit.originalContent,
          });
        }
      } else {
        failureStage = "staging";
        editErrors = stageBatches(rawEditBatches);
        // Preserve retained edits no worker scope covered (e.g. a repair
        // test-companion file outside every task's paths in a multi-worker
        // split): the retry must not silently drop them. Edits a worker did
        // stage — including deliberate reverts — are already present.
        if (retained) {
          const stagedPaths = new Set([...stagedFiles.values()].map((edit) => edit.path));
          for (const edit of retained.edits) {
            if (stagedPaths.has(edit.path)) continue;
            const target = this.safeWritePath(edit.path, workspace);
            originalFiles.set(target.absolute, {
              exists: edit.originalExists,
              content: edit.originalContent,
            });
            stagedFiles.set(target.absolute, {
              path: target.relative,
              absolute: target.absolute,
              content: edit.content,
              originalExists: edit.originalExists,
              originalContent: edit.originalContent,
            });
          }
        }
      }
      latestChanged = currentChanged();
      if (workerFailure) {
        failureStage = "worker";
        const reason =
          workerFailure instanceof Error ? workerFailure.message : String(workerFailure);
        throw new Error(editErrors.length > 0 ? `${reason}\n${editErrors.join("\n")}` : reason);
      }
      if (editErrors.length > 0) {
        failureStage = "staging";
        throw new Error(this.t("session.editBatchFailed", { details: editErrors.join("\n") }));
      }
      const changed = currentChanged();
      latestChanged = changed;
      if (changed.length === 0) {
        failureStage = "no-changes";
        throw new Error(this.t("session.noCodeChanges"));
      }
      this.agentStatus = {
        phase: "verifying",
        message: this.t("session.verifying"),
        versionId: proposal.id,
      };
      this.setAgentWait("verifying", this.t("wait.verifying"));
      this.emitAgentState();
      // Verification pipeline, in order: materialize the staged edits into
      // the isolated workspace, run project checks against the NEW code,
      // merge bounded repair edits back into staging and re-check, run the
      // acceptance review, and only then commit to the real project. Any
      // failure throws with the staged edits + evidence for retention; bad
      // code never lands first. An acceptance-only re-run skips straight to
      // acceptance with the retained edits (checks already passed then).
      failureStage = "project-checks";
      // Each repair round is a fresh agent that only sees the latest
      // failing checks; carry what earlier rounds already tried (and
      // failed to clear) so round 2 does not repeat round 1's fix.
      const repairHistory: string[] = [];
      const pipeline = await runVerificationPipeline(
        changed,
        {
          materialize: () => {
            materializeStagedEdits(
              workspace,
              [...stagedFiles.values()],
              (path) => this.safeWritePath(path, workspace).absolute,
            );
          },
          runChecks: async () => {
            // Cancellation kills the check scripts and rejects, so a
            // stopped verifying run never proceeds to acceptance/commit
            // and never writes a WAL implementation record.
            const sandboxOn = settings.agent.sandbox === true;
            const checks = await runProjectChecks(
              workspace,
              signal,
              (current, total, name) => {
                if (signal.aborted) return;
                this.setAgentWait(
                  "project-checks",
                  this.t("wait.projectChecks", { current, total, name }),
                  { current, total, detail: name },
                );
                this.emitState();
                this.emitStream();
              },
              {
                sandbox: sandboxOn,
                // Monorepo: verify the packages the staged edits actually
                // touch (nearest package.json + workspace dependents),
                // including each affected package's build gate.
                changedFiles: currentChanged().map((edit) => edit.path),
                // Test-impact selection graph (item 4): scan manifest
                // imports + known files; shadow by default, opt-in
                // "selected" via jin.verify.testImpact in package.json.
                scanManifest: this.scanResult?.manifest,
                knownFiles: this.scanResult?.files.map((file) => file.path),
                // Project checks (typecheck/lint/test/build) historically
                // ran with a 180s cap; the command-timeout setting
                // (default 120s) must not silently tighten that. It can
                // only raise it.
                timeoutMs: Math.max(settings.agent.commandTimeoutSeconds ?? 120, 180) * 1000,
                ...(currentChanged().every((edit) => /\.(md|mdx|txt|rst|adoc)$/i.test(edit.path))
                  ? { allowNoChecks: "docs-only change" }
                  : {}),
              },
            );
            // Deterministic stage: plan assertions + enabled standing
            // constraints, evaluated by code against the materialized
            // workspace. They join the project checks so a failure enters
            // the repair loop, is retained as evidence, and can never be
            // released by the model acceptance review (which only judges
            // the semantic criteria). Rules load from the real project
            // root — the isolated workspace deliberately has no .jin/.
            const assertions = intentAssertions(proposal.intent);
            const loaded = loadConstraints(this.root);
            const enabledRules = this.enabledConstraintRules();
            latestConstraintRules = enabledRules;
            if (loaded.error) {
              checks.push({
                name: "constraint: store",
                status: "fail",
                detail: loaded.error,
              });
            }
            if (assertions.length > 0 || enabledRules.length > 0) {
              const needsScan =
                assertions.some((assertion) => assertion.kind === "grep") ||
                enabledRules.some((rule) => rule.kind !== "command");
              const scan = needsScan ? scanWorkspaceFiles(workspace) : undefined;
              checks.push(
                ...(await evaluateAssertions(workspace, assertions, {
                  signal,
                  scan,
                  sandbox: sandboxOn,
                  timeoutMs: (settings.agent.commandTimeoutSeconds ?? 120) * 1000,
                })),
                ...(await evaluateConstraints(workspace, enabledRules, {
                  signal,
                  scan,
                  sandbox: sandboxOn,
                  timeoutMs: (settings.agent.commandTimeoutSeconds ?? 120) * 1000,
                  onIntercept: (rule) => this.recordConstraintIntercept(rule.id),
                })),
              );
            }
            // LSP diagnostics feedback: re-collect diagnostics for the
            // changed files inside the isolated workspace and gate on NEW
            // errors versus the scan baseline. A failure joins the checks,
            // so its detail feeds the repair round like a failing test.
            // Files the baseline never covered are reported, not gated.
            if (this.lsp.some((status) => status.status === "available")) {
              const changedPaths = currentChanged().map((edit) => edit.path);
              try {
                const collected = await collectDiagnosticsForFiles(
                  workspace,
                  changedPaths,
                  this.lsp,
                  { signal, specs: this.marketplace.specs() },
                );
                const gate = diagnosticGate({
                  before: this.lastLspFacts?.diagnostics ?? [],
                  after: collected.diagnostics,
                  changedFiles: changedPaths,
                  baselineCoveredFiles: new Set(this.lastLspFacts?.diagnosticFiles ?? []),
                });
                checks.push({
                  name: "lsp diagnostics",
                  status: gate.status,
                  detail: gate.detail,
                });
              } catch (error) {
                if (signal.aborted) throw error;
                checks.push({
                  name: "lsp diagnostics",
                  status: "skip",
                  detail: `Diagnostics collection failed: ${
                    error instanceof Error ? error.message : String(error)
                  }`,
                });
              }
            }
            // Changed-line coverage gate (item 11). Opt-in via
            // jin.verify.coverage: runProjectChecks already made the
            // test run produce the artifact (coverage flags / coverage
            // script). Without opt-in, an artifact that happens to
            // exist is still graded; no artifact = no check (never a
            // fabricated pass). With opt-in, a missing artifact is an
            // explicit skip (auto) or failure (required).
            const coverageConfig = loadJinVerifyConfig(this.root).coverage;
            const coverageArtifact = loadCoverageArtifact(workspace, {
              notBeforeMs: workspaceCreatedAtMs,
            });
            if (coverageArtifact) {
              const changedLines: Record<string, number[]> = {};
              for (const edit of currentChanged()) {
                if (edit.content === null) continue;
                changedLines[edit.path] = changedLineNumbers(edit.originalContent, edit.content);
              }
              checks.push(
                coverageGateCheck(
                  evaluateCoverageGate({
                    coverage: coverageArtifact.coverage,
                    changedLines,
                    artifactPath: coverageArtifact.path,
                    ...(coverageConfig.threshold !== undefined
                      ? { threshold: coverageConfig.threshold }
                      : {}),
                  }),
                ),
              );
            } else if (coverageConfig.enabled) {
              checks.push({
                name: "changed-line coverage",
                status: coverageConfig.mode === "required" ? "fail" : "skip",
                detail:
                  "jin.verify.coverage is enabled and the test run was asked to produce a " +
                  "coverage artifact, but none appeared in the workspace " +
                  "(coverage/lcov.info or coverage-final.json). " +
                  (coverageConfig.mode === "required"
                    ? "Required mode: this fails the gate instead of passing silently. " +
                      "Install the runner's coverage provider or set jin.verify.coverage.script."
                    : "Auto mode: gate skipped explicitly, not passed. " +
                      "Install the runner's coverage provider or set jin.verify.coverage.script."),
              });
            }
            // Startup smoke check (opt-in, default off): briefly launch the
            // start/dev script in the isolated workspace. It joins the
            // deterministic stage, so a boot crash enters the repair loop
            // like a failing test. No script = explicit skip.
            if (settings.agent.smokeTest === "auto") {
              checks.push(await runSmokeCheck(workspace, { signal, sandbox: sandboxOn }));
            }
            // Frontend verification: when the change touches frontend files
            // (or the plan carries browser assertions), load the built/served
            // frontend in a hidden browser at desktop+mobile viewports and
            // judge console/page/network/DOM + responsive/a11y subset +
            // bundle budgets deterministically. Config is read from the real
            // root; build output and configured commands run in the isolated
            // workspace; evidence artifacts persist under .jin/cache so they
            // survive workspace disposal. A failure here is a hard failure
            // entering the repair loop like any other deterministic check.
            const changedPathsNow = currentChanged().map((edit) => edit.path);
            const browserAssertions = intentBrowserAssertions(proposal.intent);
            if (frontendPaths(changedPathsNow).length > 0 || browserAssertions.length > 0) {
              checks.push(
                ...(await withOneShotPixelUpdate(
                  settings.agent.pixelUpdateBaselines === true,
                  () => {
                    try {
                      this.deps.settings.save({ agentPixelUpdateBaselines: false });
                    } catch {
                      // Toggle stays visibly armed in Settings.
                    }
                  },
                  () =>
                    runFrontendVerify({
                      projectChecks: checks,
                      projectRoot: this.root,
                      workspaceRoot: workspace,
                      changedPaths: changedPathsNow,
                      browserAssertions,
                      artifactDir: join(
                        cachePath(this.root),
                        "frontend-verify",
                        `${proposal.id}-${Date.now()}`,
                      ),
                      signal,
                      sandbox: sandboxOn,
                      // Pixel baselines from Settings (project config
                      // pixelDiff.mode still wins inside runFrontendVerify);
                      // update is the one-shot armed from Settings.
                      pixelBaseline: {
                        mode: settings.agent.pixelDiffMode ?? "warn",
                        update: settings.agent.pixelUpdateBaselines === true,
                      },
                      // Vision judging: "off" never sends screenshots, "on"
                      // forces it for unknown vision models, "auto" follows
                      // the preset's vision flag.
                      ...((settings.agent.visionVerify ?? "auto") === "on" ||
                      ((settings.agent.visionVerify ?? "auto") === "auto" &&
                        presetFor(provider.model)?.vision)
                        ? {
                            visionJudge: createProviderVisionJudge({
                              provider: provider as ProviderConfig,
                              // H15: vision calls count toward ledger + budgets.
                              onUsage: (usage, model) =>
                                onImplementUsage("implement", usage, model ?? provider.model),
                            }),
                            visionCriteria: acceptanceCriteria(proposal.intent),
                          }
                        : {}),
                    }),
                )),
              );
            }
            // Frontend evidence gate: a UI change with no passing build /
            // smoke / command assertion must not silently reach verified.
            // It fails here (repair loop, then retention with the remedy
            // named) unless the approved plan carries an explicit waiver,
            // which surfaces as a visible skip quoting it.
            const evidence = frontendEvidenceCheck(
              currentChanged().map((edit) => edit.path),
              checks,
              frontendEvidenceWaiver(acceptanceCriteria(proposal.intent)),
            );
            if (evidence) checks.push(evidence);
            latestProjectChecks = checks;
            return checks;
          },
          repair: async (failing, round) => {
            metricRepairRounds = round;
            this.setAgentWait(
              "repair",
              this.t("wait.repair", { current: round, total: settings.agent.repairRounds ?? 2 }),
              {
                current: round,
                total: settings.agent.repairRounds ?? 2,
              },
            );
            this.emitState();
            this.pushActivity({
              tool: "repair",
              detail: `Project checks failed (${failing.map((check) => check.name).join(", ")}); asking the agent to fix them (round ${round}).`,
            });
            const repairFeedback = repairFeedbackFromChecks(failing);
            // H14: pre-flight + reserve before repair spend.
            let releaseRepairReservation: (() => void) | null = implementBudget.reserve(
              Math.ceil(repairFeedback.length / 4) + 8_000,
            );
            let repair;
            try {
              repair = await runEkoCoder({
                root: workspace,
                lspRename: (renameInput) => this.lspRename(renameInput),
                allowedPaths: [...allowedPaths],
                provider: repairProvider.provider,
                // Repair edits merge into the retained base (H11): the
                // main implementation's staged edits survive a crash here.
                onStagedSnapshot: persistIncrementalStaged,
                onStagedSnapshotError,
                system: systemPrompt,
                task: `Your previous implementation of the approved architecture failed project checks. The staged implementation is materialized in this workspace, so the files you read already contain the new code. Fix the code so every check passes. Keep the change within these approved paths: ${[...allowedPaths].join(", ")}\n\nCheck failures:\n${repairFeedback}${repairHistory.length > 0 ? `\n\nEarlier repair rounds in this attempt (already tried, checks still failed):\n${repairHistory.join("\n")}` : ""}`,
                temperature: settings.agent.temperature,
                maxTokens: settings.agent.maxTokens,
                signal,
                snapshot: this.snapshot,
                intent: proposal.intent,
                ops: proposal.ops,
                reusePlan,
                searchCode: (query, limit) => this.rag.search(query, limit ?? 8),
                lspSymbols: (path, query, limit) => this.lspSymbolsFor(path, query, limit),
                lspDiagnostics: (path, severity, limit) =>
                  this.lspDiagnosticsFor(path, severity, limit),
                mcpTools: this.mcp.agentTools(signal),
                images: this.lastUserImages,
                rtk: settings.agent.rtkCompression,
                sandbox: settings.agent.sandbox === true,
                maxSteps: settings.agent.maxSteps ?? 32,
                commandTimeoutSeconds: settings.agent.commandTimeoutSeconds ?? 120,
                worker: `repair ${round}`,
                onActivity: (entry) => {
                  if (signal.aborted) return;
                  this.pushActivity(entry);
                },
                onThinking: (text) => {
                  if (signal.aborted) return;
                  workerSections = upsertWorkerSection(
                    workerSections,
                    `repair-${round}`,
                    `repair ${round}`,
                    { reasoning: text },
                  );
                  publishWorkerStream(
                    this.t("wait.repair", {
                      current: round,
                      total: settings.agent.repairRounds ?? 2,
                    }),
                  );
                },
                onStep: (step, total) => {
                  if (signal.aborted) return;
                  this.setAgentWait(
                    "repair",
                    this.t("wait.repair", {
                      current: round,
                      total: settings.agent.repairRounds ?? 2,
                    }),
                    {
                      current: step,
                      total,
                      detail: `repair ${round}`,
                    },
                  );
                  this.emitState();
                },
                onText: (text) => {
                  if (signal.aborted) return;
                  workerSections = upsertWorkerSection(
                    workerSections,
                    `repair-${round}`,
                    `repair ${round}`,
                    { content: text },
                  );
                  publishWorkerStream(
                    this.t("wait.repair", {
                      current: round,
                      total: settings.agent.repairRounds ?? 2,
                    }),
                  );
                },
                onRetryWait: (wait) => {
                  if (signal.aborted) return;
                  this.agentStatus = {
                    phase: "verifying",
                    message: this.retryWaitMessage(wait.waitMs),
                    versionId: proposal.id,
                  };
                  this.setAgentWait("retry-wait", this.retryWaitMessage(wait.waitMs));
                  this.emitState();
                },
                onUsage: (usage) => {
                  releaseRepairReservation?.();
                  releaseRepairReservation = null;
                  onImplementUsage("eko", usage, repairProvider.provider.model);
                },
              });
            } finally {
              releaseRepairReservation?.();
            }
            repairHistory.push(
              formatRepairHistoryEntry({
                round,
                failingNames: failing.map((check) => check.name),
                summary: repair.summary,
                editCount: repair.edits.length,
              }),
            );
            return { edits: repair.edits, summary: repair.summary, warnings: repair.warnings };
          },
          mergeRepair: (edits) => {
            const errors = stageBatches([{ edits, scope: allowedPaths }]);
            const stagedNow = currentChanged();
            latestChanged = stagedNow;
            return {
              staged: stagedNow,
              errors:
                errors.length > 0
                  ? [this.t("session.editBatchFailed", { details: errors.join("\n") })]
                  : [],
            };
          },
          acceptance: async (edits) => {
            this.setAgentWait(
              "acceptance",
              this.t("wait.acceptance", { count: acceptanceCriteria(proposal.intent).length }),
              { current: 0, total: acceptanceCriteria(proposal.intent).length },
            );
            this.emitState();
            this.emitStream();
            // H14 pre-flight: never start acceptance spend over budget.
            implementBudget.assertCanSpend(8_000);
            const check = await reviewProposalAcceptance({
              provider: acceptanceProvider.provider,
              intent: proposal.intent,
              ops: proposal.ops,
              snapshot: proposal.targetSnapshot,
              edits,
              signal,
              // Deterministic stage results (browser/frontend evidence,
              // assertions, constraints…) ride into the review: failures
              // hard-block before any model call, passes/skips are evidence
              // the reviewer may cite (screenshots are references it cannot
              // see — the prompt says so).
              runtimeChecks: latestProjectChecks,
              language: this.deps.settings.get().language,
              onRetryWait: (wait) => {
                if (signal.aborted) return;
                this.agentStatus = {
                  phase: "verifying",
                  message: this.retryWaitMessage(wait.waitMs),
                  versionId: proposal.id,
                };
                this.setAgentWait("retry-wait", this.retryWaitMessage(wait.waitMs));
                this.emitState();
              },
              onUsage: (usage) =>
                onImplementUsage("implement", usage, acceptanceProvider.provider.model),
            });
            latestAcceptanceDetail = check.detail;
            latestAcceptanceCheck = check;
            metricAcceptance = check.status === "pass" ? "pass" : "fail";
            return check;
          },
          commit: async (edits) => {
            const integrationEdits = edits.map((edit) => {
              const target = this.safeWritePath(edit.path, this.root);
              return { ...edit, absolute: target.absolute };
            });
            await withProjectWriteLock(this.root, signal, () => {
              assertIntegrationBaselines(integrationEdits, (edit) => {
                const liveExists = existsSync(edit.absolute);
                const liveContent = liveExists ? readFileSync(edit.absolute, "utf8") : "";
                return { exists: liveExists, content: liveContent };
              });
              commitFileTransaction(integrationEdits, {
                writeAtomic: (absolute, content) => this.writeFileAtomic(absolute, content),
                checkCancelled: () => {
                  if (signal.aborted) throw new Error(this.t("error.implementationCancelled"));
                },
              });
            });
            committed = true;
            // Landed: the retained staging has served its purpose; clear
            // it from memory and disk so it cannot be retried over the
            // code that just committed.
            this.dropRetained(proposal.id);
          },
          isAborted: () => signal.aborted,
        },
        {
          skipProjectChecks: reacceptOnly,
          priorProjectChecks: retained?.projectChecks ?? [],
          maxRepairRounds: settings.agent.repairRounds ?? 2,
        },
      );
      const changedFinal = pipeline.staged;
      metricRepairRounds = pipeline.repairRounds;
      latestChanged = changedFinal;
      // The pipeline committed the files. A Stop that arrived during/after
      // commit is not a clean cancel: bail to the catch block, which
      // reports "already landed, no WAL record yet" instead of "cancelled".
      if (signal.aborted) throw abortError(this.t("error.implementationCancelled"));
      latestProjectChecks = pipeline.projectChecks;
      const acceptanceCheck = pipeline.acceptanceCheck;
      const projectChecks = pipeline.projectChecks;
      warnings.push(...pipeline.warnings);
      if (pipeline.repairSummaries.length > 0) {
        summary = [
          summary,
          ...pipeline.repairSummaries.map(
            (repairSummary, index) =>
              `Repair pass ${index + 1} (edits merged into staging and re-checked): ${repairSummary}`,
          ),
        ]
          .filter(Boolean)
          .join("\n");
      }
      attemptSummary = summary;
      attemptWarnings = warnings;
      for (const edit of changedFinal) {
        changedFiles.push(edit.path);
        if (edit.content === null) deletedFiles.push(edit.path);
        else appliedEdits.push({ path: edit.path, content: edit.content });
      }
      this.agentStatus = {
        phase: "verifying",
        message: this.t("session.verifying"),
        versionId: proposal.id,
      };
      this.setAgentWait("verifying", this.t("wait.verifying"));
      this.emitAgentState();
      const scan = await this.refreshFacts(signal);
      if (signal.aborted) throw abortError(this.t("error.implementationCancelled"));
      const reuseCheck = evaluateReuse({
        plan: reusePlan,
        scan,
        changedPaths: changedFiles,
        deletedPaths: deletedFiles,
        edits: appliedEdits,
      });
      const languageCheck = this.languageCheck();
      const checks = [
        acceptanceCheck,
        reuseCheck,
        ...(languageCheck ? [languageCheck] : []),
        ...projectChecks,
      ];
      const version = this.snapshot.versions[proposal.id];
      const opRecordIds = proposal.opRecordIds ?? version?.ops ?? [];
      const verification = verifyArchitecture({
        root: this.root,
        snapshot: this.snapshot,
        scan,
        ops: proposal.ops,
        opRecordIds,
      });
      const git = gitState(this.root);
      const implementation: ImplementationRecord = {
        id: ulid(),
        versionId: proposal.id,
        gitCommit: git.commit,
        files: unique([...changedFiles, ...git.files]).slice(0, 300),
        checks: [verification.check, ...checks],
        conformance: verification.results,
        actor: this.currentActor(),
        createdAt: nowIso(),
      };
      const record = makeImplementationRecord(
        this.recordBase(proposal.id, walHeads(this.records)),
        implementation,
      );
      this.assertWalWritable();
      appendRecord(walPath(this.root), record);
      walRecorded = true;
      // The attempt has landed and is recorded in the WAL: count it by its
      // check outcome even if a Stop arrives during the final report.
      recordImplementationMetric(
        implementation.checks.some((check) => check.status === "fail") ||
          verification.results.some((result) => result.status === "fail")
          ? "fail"
          : "pass",
        projectChecks,
      );
      this.localWrites.add(record.id);
      this.refreshFromWal();
      if (signal.aborted) throw abortError(this.t("error.implementationCancelled"));
      const failed =
        implementation.checks.some((check) => check.status === "fail") ||
        verification.results.some((result) => result.status === "fail");
      // Skipped checks (no project scripts, LSP unavailable, reuse guard
      // with nothing to compare) do not block verification; real failures
      // still do. The fold derives the persisted status separately — see
      // implementationVerified.
      const verified =
        this.snapshot.versions[proposal.id]?.status === "verified" ||
        implementationVerified(implementation.checks, implementation.conformance);
      const skipped = skippedChecks(implementation.checks);
      if (failed) {
        // Post-commit failure (conformance / reuse / language): the code
        // landed and the chat offers a retry, but no retained evidence was
        // kept, so that retry re-ran blind. Keep evidence-only retention
        // (no staged edits — the landed code is already on disk) with the
        // failing checks and conformance evidence for the retry prompt.
        const conformanceChecks: ImplementationCheck[] = verification.results
          .filter((result) => result.status === "fail")
          .map((result) => ({
            name: `conformance (${result.kind})`,
            status: "fail" as const,
            detail: result.evidence.join("\n"),
          }));
        const postCommitChecks = [
          ...implementation.checks.filter((check) => check.status === "fail"),
          ...conformanceChecks,
        ];
        this.retainedImplementations.set(proposal.id, {
          versionId: proposal.id,
          stage: "conformance",
          reason:
            `Post-commit checks failed after the implementation landed: ` +
            postCommitChecks.map((check) => check.name).join(", "),
          projectChecks: postCommitChecks,
          edits: [],
          summary,
          notes,
          warnings,
          reacceptOnly: false,
          retainedAt: nowIso(),
        });
        this.announcePersistFailure("retained", this.persistRetained().ok);
      }
      // Finish the stream now (after the repair pass, so its tool calls are
      // included) and capture the full activity log for the persistent message.
      const activityLog = (this.stream?.activity ?? [])
        .map((entry) => `[${entry.isError ? "✗" : "✓"}] ${entry.tool} · ${entry.detail}`)
        .join("\n");
      const extras = this.captureStreamExtras();
      this.finishStream();
      const details = [
        this.t("session.summary", { summary: summary || this.t("common.none") }),
        ...notes,
        ...warnings,
        ...implementation.checks.map((check) =>
          this.t("session.checkLine", {
            name: check.name,
            status: check.status,
            detail: check.detail,
          }),
        ),
        ...verification.results
          .filter((result) => result.status === "fail")
          .map((result) =>
            this.t("session.conformanceLine", { evidence: result.evidence.join("; ") }),
          ),
        ...(activityLog ? ["\n---\n" + activityLog] : []),
      ].join("\n");
      this.addMessage(
        "assistant",
        "implementation",
        `${
          verified
            ? this.t("session.implementationVerified", { title: proposal.intent.title })
            : failed
              ? this.t("session.implementationChecksFailed", { title: proposal.intent.title })
              : this.t("session.implementationIncomplete", { title: proposal.intent.title })
        }${
          skipped.length > 0
            ? `
${this.t("session.skippedChecks", { checks: skipped.map((check) => `${check.name} (${check.detail})`).join("; ") })}`
            : ""
        }`,
        {
          proposalId: proposal.id,
          details,
          acceptanceReport: acceptanceReportFor({
            outcome: verified ? "pass" : "fail",
            projectChecks,
            acceptanceCheck,
            acceptanceState: acceptanceStateFor(acceptanceCheck),
            otherChecks: [
              verification.check,
              reuseCheck,
              ...(languageCheck ? [languageCheck] : []),
            ],
            edits: changedFinal,
            committed: true,
          }),
          ...extras,
          // Failed checks / incomplete: offer a retry affordance in the chat.
          ...(failed ? { action: "retry-implementation" as const } : {}),
        },
      );
      this.agentStatus = this.emptyAgentStatus();
      this.emitState();
    } catch (error) {
      // Only our own signal counts as cancellation. Matching /cancel/i
      // against the failure text misclassified real failures whose
      // message merely mentions cancelling (provider errors, check
      // output) as a clean Stop and discarded their retained staging.
      // A budget stop aborts the same signal but is a failure.
      // Assigned from the usage callback closure; TS cannot see that flow.
      const budget = budgetExceeded as { usedTokens: number; limitTokens: number } | null;
      const usdBudget = usdBudgetExceeded as { usedUsd: number; limitUsd: number } | null;
      const budgetStop = budget !== null || usdBudget !== null;
      const cancelled = signal.aborted && !budgetStop;
      const pipelineError = error instanceof ImplementationPipelineError ? error : null;
      const stage: ImplementationFailureStage = pipelineError?.stage ?? failureStage;
      if (pipelineError) {
        metricRepairRounds = pipelineError.repairRounds;
        if (pipelineError.acceptanceCheck) {
          metricAcceptance = pipelineError.acceptanceCheck.status === "pass" ? "pass" : "fail";
        }
      }
      recordImplementationMetric(
        cancelled ? "cancelled" : "fail",
        pipelineError?.projectChecks ?? latestProjectChecks,
      );
      const toolsUnsupported =
        !cancelled &&
        !budgetStop &&
        ((error instanceof ProviderError && error.code === "tools-unsupported") ||
          consumeToolsUnsupportedHint());
      const rawMessage = error instanceof Error ? error.message : String(error);
      const failureReason = budget
        ? this.t("error.implementationTokenBudget", {
            used: budget.usedTokens.toLocaleString(),
            limit: budget.limitTokens.toLocaleString(),
          })
        : usdBudget
          ? `Implementation USD budget exceeded: $${usdBudget.usedUsd.toFixed(2)} burned, limit $${usdBudget.limitUsd.toFixed(2)}. Staged edits retained.`
          : cancelled
            ? this.t("session.implementationCancelled")
            : rawMessage;
      const message = toolsUnsupported
        ? this.t("error.toolsUnsupported", { model: provider.model })
        : this.errorMessage(error);
      // Retain the staged edits and failure evidence (acceptance opinion,
      // check output, error reason) instead of discarding the whole attempt:
      // the retry seeds the staging back and injects this evidence, and an
      // acceptance-call failure can be re-accepted alone. A committed
      // attempt is never retained — its code already landed.
      let retainedNow: RetainedImplementation | null = null;
      let retainedPersistOk = true;
      let stagedNow: StagedFileEdit[] = [];
      try {
        stagedNow = pipelineError ? pipelineError.staged : stagedSnapshot();
      } catch {
        stagedNow = latestChanged;
      }
      if (stagedNow.length === 0 && incrementalStaged.length > 0 && !committed) {
        // Single-worker abort (item 12): the run threw before returning
        // its edits, but the incremental snapshot persisted them.
        stagedNow = incrementalStaged.map((edit) => {
          const absolute = join(this.root, edit.path);
          const originalExists = existsSync(absolute);
          return {
            path: edit.path,
            absolute,
            content: edit.delete ? null : (edit.content ?? ""),
            originalExists,
            originalContent: originalExists ? readFileSync(absolute, "utf8") : "",
          };
        });
      }
      if (cancelled && !committed && stagedNow.length === 0 && retained) {
        // Stopped before any new staging existed: the previous attempt's
        // retained edits are still the recovery point — keep them and
        // offer the retry instead of overwriting with empty evidence.
        retainedNow = this.retainedImplementations.get(proposal.id) ?? retained;
      } else if (!committed && (!cancelled || stagedNow.length > 0)) {
        // Failures, budget stops, and user Stops with staging all retain:
        // Stop must not discard work the workers already produced.
        retainedNow = {
          versionId: proposal.id,
          stage,
          reason: failureReason,
          ...(stage === "acceptance"
            ? { acceptanceDetail: pipelineError?.acceptanceCheck?.detail ?? failureReason }
            : latestAcceptanceDetail && stage !== "acceptance-call"
              ? { acceptanceDetail: latestAcceptanceDetail }
              : {}),
          projectChecks: pipelineError?.projectChecks ?? latestProjectChecks,
          edits: toRetainedEdits(stagedNow),
          summary: attemptSummary,
          notes: attemptNotes,
          // Tool errors from this attempt (a shell command that could not
          // spawn, a rejected patch…) ride into the retained warnings so
          // the retry is told what already failed instead of repeating it;
          // the failure reason alone often names none of them.
          warnings: [
            ...attemptWarnings,
            ...(pipelineError?.warnings ?? []),
            ...(this.stream?.activity ?? [])
              .filter((entry) => entry.isError)
              .slice(-20)
              .map((entry) => `tool error: ${entry.tool} · ${entry.detail}`),
          ],
          reacceptOnly: stage === "acceptance-call" && stagedNow.length > 0,
          retainedAt: nowIso(),
        };
        this.retainedImplementations.set(proposal.id, retainedNow);
        // Persist so a restart / project switch restores the staging and
        // the retry/re-accept entry points. Size caps may degrade this
        // entry to evidence-only; read back the stored copy so the
        // message below (and the action button) match what was kept.
        retainedPersistOk = this.persistRetained().ok;
        retainedNow = this.retainedImplementations.get(proposal.id) ?? retainedNow;
        if (stage === "acceptance" && !cancelled) {
          // A retained acceptance failure is correction-shaped evidence:
          // distill a pending constraint proposal from it (best effort,
          // non-blocking) so the same miss can become a deterministic
          // check instead of a repeated model judgement.
          this.autoProposeConstraint(
            `Acceptance failed for "${proposal.intent.title}": ${retainedNow.acceptanceDetail ?? rawMessage}`,
            "acceptance-failure",
          );
        }
      }
      const committedCount = latestChanged.length;
      const committedLine =
        committed && !walRecorded && !cancelled
          ? this.t("session.implementationCommittedFailed", { count: committedCount })
          : "";
      const displayMessage = budgetStop
        ? failureReason
        : stage === "acceptance" && !toolsUnsupported
          ? this.t("session.acceptanceFailed", { detail: rawMessage })
          : stage === "project-checks" && pipelineError
            ? this.t("session.projectChecksFailed", {
                names: pipelineError.projectChecks
                  .filter((check) => check.status === "fail")
                  .map((check) => check.name)
                  .join(", "),
                rounds: pipelineError.repairRounds,
              })
            : this.t("session.implementationFailed", { message });
      this.agentStatus = cancelled
        ? this.emptyAgentStatus()
        : {
            phase: "error",
            message: displayMessage,
          };
      // Keeping the partial implementation summary means "stopping" never
      // loses the work-in-progress text the user was following.
      const stoppedContent = this.stream?.content?.trim();
      // Preserve the tool activity log on failure too, so the user can see
      // exactly what the agent was doing when it stopped.
      const failedActivityLog = (this.stream?.activity ?? [])
        .map((entry) => `[${entry.isError ? "✗" : "✓"}] ${entry.tool} · ${entry.detail}`)
        .join("\n");
      const extras = this.captureStreamExtras();
      this.finishStream();
      const retainedLine = retainedNow
        ? [
            retainedNow.editsDropped
              ? this.t("session.retainedEditsTooLarge", {
                  mb: (retainedNow.editsDropped.bytes / (1024 * 1024)).toFixed(1),
                })
              : retainedNow.edits.length > 0
                ? this.t("session.retainedStaged", { count: retainedNow.edits.length })
                : this.t("session.retainedEvidenceOnly"),
            ...(retainedPersistOk ? [] : [this.t("session.retainedPersistFailed")]),
          ].join("\n")
        : "";
      this.addMessage(
        "assistant",
        cancelled ? "text" : "error",
        cancelled && committed
          ? // Landed already: say so plainly, including the WAL state,
            // instead of reporting a clean cancellation.
            stoppedMessage(
              stoppedContent,
              this.t(committedCancellationKey(walRecorded), { count: committedCount }),
            )
          : cancelled
            ? stoppedMessage(
                stoppedContent,
                `${this.t("session.implementationCancelled")}${retainedLine ? `\n${retainedLine}` : ""}`,
              )
            : // Failure keeps the streamed draft too, not only Stop.
              `${stoppedContent ? `${stoppedContent}\n\n` : ""}${committedLine ? `${committedLine}\n` : ""}${displayMessage}${retainedLine ? `\n${retainedLine}` : ""}`,
        {
          proposalId: proposal.id,
          details:
            [
              toolsUnsupported
                ? [rawMessage, error instanceof ProviderError ? (error.details ?? "") : ""]
                    .filter(Boolean)
                    .join("\n\n")
                : error instanceof ProviderError
                  ? error.details
                  : rawMessage,
              ...(retainedNow
                ? retainedNow.projectChecks
                    .filter((check) => check.status === "fail")
                    .map(
                      (check) => `${check.name} [${check.status}]: ${check.detail.slice(0, 4_000)}`,
                    )
                : []),
              ...(retainedNow?.warnings ?? []),
              ...(failedActivityLog ? ["\n---\n" + failedActivityLog] : []),
            ].join("\n") || undefined,
          acceptanceReport: acceptanceReportFor({
            outcome: "fail",
            ...(committed ? {} : { failureStage: stage }),
            projectChecks:
              pipelineError?.projectChecks ??
              (latestProjectChecks.length > 0 ? latestProjectChecks : null),
            acceptanceCheck: pipelineError?.acceptanceCheck ?? latestAcceptanceCheck,
            acceptanceState:
              stage === "acceptance-call"
                ? "call-failed"
                : acceptanceStateFor(pipelineError?.acceptanceCheck ?? latestAcceptanceCheck),
            ...(stage === "acceptance-call" ? { acceptanceCallError: rawMessage } : {}),
            edits: stagedNow,
            committed,
          }),
          ...extras,
          // Acceptance call itself failed with staging retained: offer the
          // acceptance-only re-run. Other failures — and Stops/budget
          // stops with retained staging — offer an evidence-fed retry.
          ...(cancelled && !retainedNow
            ? {}
            : retainedNow?.reacceptOnly
              ? { action: "reaccept-implementation" as const }
              : { action: "retry-implementation" as const }),
        },
      );
      this.emitState();
    } finally {
      operation.release();
      if (implementationWorkspace) {
        try {
          await disposeImplementationWorkspace(implementationWorkspace);
        } catch {
          // Workspace cleanup must not hide the implementation result.
        }
      }
    }
  }

  /**
   * Undo the last implementation turn by restoring the pre-implementation Git
   * checkpoint into the working tree. HEAD is not moved; the architecture
   * ledger is not touched. Only offered while no agent is running. When no
   * checkpoint exists (non-Git project, or the turn was planning-only), this
   * is a silent no-op: the UI may still have recalled the message itself.
   */
  async undoLastImplementation(versionId?: string): Promise<AppState> {
    this.assertWalWritable();
    const operation = this.acquireOperation("undo");
    try {
      const targetVersion = versionId ?? this.lastCheckpointVersionId;
      const checkpoint = targetVersion ? this.checkpoints.get(targetVersion) : undefined;
      if (!checkpoint) {
        if (versionId) {
          // Explicit version but no checkpoint (non-Git project, expired,
          // or pruned): history was withdrawn but the
          // code was NOT rolled back — say so instead of silently no-oping.
          this.addMessage("system", "text", this.t("chat.checkpointMissingNoRollback"));
        }
        this.emitState();
        return this.getState();
      }
      let result: Awaited<ReturnType<typeof restoreCheckpoint>>;
      try {
        result = await restoreCheckpoint(this.root, checkpoint.hash);
      } catch (error) {
        // A missing checkpoint must never surface as a scary error toast: the
        // recall itself already happened, so just report the best-effort
        // state — with the real reason, and keep the checkpoint entry so
        // a retry after fixing the cause can still restore.
        this.addMessage(
          "system",
          "text",
          `${this.t("chat.nothingToRestore")} (${error instanceof Error ? error.message : String(error)})`,
        );
        this.emitState();
        return this.getState();
      }
      this.checkpoints.delete(targetVersion as string);
      if (this.lastCheckpointVersionId === targetVersion) this.lastCheckpointVersionId = null;
      this.announcePersistFailure("checkpoint", this.persistCheckpoints());
      this.recordTaskMetric({
        kind: "undo",
        ...(targetVersion ? { versionId: targetVersion } : {}),
      });
      this.addMessage(
        "system",
        "text",
        [
          this.t("session.checkpointRestored", {
            files: result.restored,
            hash: checkpoint.hash.slice(0, 12),
          }),
          ...result.warnings,
        ].join("\n"),
      );
      // Refresh the architecture view against the restored tree. A scan can be
      // blocked while a proposal is under review; that must not fail the
      // recall, but the stale view must be said out loud.
      try {
        await this.scan({ within: operation });
      } catch (error) {
        this.addMessage(
          "system",
          "text",
          this.t("session.undoRescanSkipped", {
            message: error instanceof Error ? error.message : String(error),
          }),
        );
      }
      this.emitState();
      return this.getState();
    } finally {
      operation.release();
    }
  }

  /**
   * Cancel an approved-but-unimplemented version, or roll back an
   * implemented one. A cancelled implementation run used to leave the
   * version in pending_implementation forever with no exit but retry.
   * Cancelling appends a `cancelled` decision: fold stops applying the
   * version's ops, retained staging is dropped, disk code is untouched.
   * Rolling back an implemented version first restores its checkpoint;
   * without one it refuses instead of withdrawing architecture over
   * code that is still there.
   */
  async cancelVersion(versionId: string): Promise<AppState> {
    this.assertWalWritable();
    const operation = this.acquireOperation("undo");
    try {
      const version = this.snapshot.versions[versionId];
      if (!version) throw new Error(this.t("error.unknownVersionShort"));
      const implemented = version.status === "implemented" || version.status === "verified";
      const pending = version.status === "pending_implementation" || version.status === "approved";
      if (!pending && !implemented) {
        throw new Error(this.t("error.versionNotCancellable"));
      }
      let restoredFiles = 0;
      let restoreWarnings: string[] = [];
      if (implemented) {
        const checkpoint = this.checkpoints.get(versionId);
        if (!checkpoint) throw new Error(this.t("error.rollbackNoCheckpoint"));
        const result = await restoreCheckpoint(this.root, checkpoint.hash);
        restoredFiles = result.restored;
        restoreWarnings = result.warnings;
      }
      // Order matters: the WAL decision lands BEFORE the checkpoint /
      // retained staging are discarded. If the WAL append fails, the
      // version state is unchanged and nothing was thrown away, so the
      // user can fix the ledger and retry (restoring again is safe).
      const createdAt = nowIso();
      const diffHash = version.diffHash ?? hashSnapshot(this.snapshot);
      const payload: Decision = {
        id: ulid(),
        versionId,
        decision: implemented ? "rolled_back" : "cancelled",
        by: this.currentActor(),
        note: implemented ? "Rolled back by user" : "Cancelled by user",
        baseHash: version.baseHash ?? hashSnapshot(this.snapshot),
        targetHash: version.targetHash ?? hashSnapshot(this.snapshot),
        diffHash,
        signature: this.signature(versionId, diffHash, createdAt),
        createdAt,
      };
      const record = makeDecisionRecord(
        this.recordBase(versionId, walHeads(this.records)),
        payload,
      );
      try {
        appendRecord(walPath(this.root), record);
      } catch (error) {
        throw new Error(
          this.t("error.cancelWalFailed", {
            message: error instanceof Error ? error.message : String(error),
          }),
        );
      }
      this.localWrites.add(record.id);
      // Decision is durable now: retire the checkpoint and retained
      // staging. Persist failures are announced; WAL alignment on the
      // next open is the backstop against resurrection.
      if (this.checkpoints.delete(versionId)) {
        if (this.lastCheckpointVersionId === versionId) this.lastCheckpointVersionId = null;
        this.announcePersistFailure("checkpoint", this.persistCheckpoints());
      }
      this.dropRetained(versionId);
      if (this.proposal?.id === versionId) this.setProposal(null);
      if (!this.refreshFromWal()) {
        // The decision landed but the ledger now reads as damaged:
        // repair mode was announced; do not claim a clean cancel.
        this.emitState();
        return this.getState();
      }
      this.recordTaskMetric({ kind: "undo", versionId });
      this.addMessage(
        "system",
        "text",
        [
          implemented
            ? this.t("session.versionRolledBack", {
                ordinal: version.ordinal ?? "?",
                files: restoredFiles,
              })
            : this.t("session.versionCancelled", { ordinal: version.ordinal ?? "?" }),
          ...restoreWarnings,
        ].join("\n"),
      );
      this.emitState();
      return this.getState();
    } finally {
      operation.release();
    }
  }

  /**
   * Retry an approved version's implementation. When the previous attempt
   * left retained staging + failure evidence, the retry seeds the edits back
   * and injects the failure reason / acceptance opinion / check output
   * instead of re-running blind.
   */
  async retryImplementation(versionId?: string): Promise<AppState> {
    // Check before resolveImplementationProposal mutates this.proposal.
    this.assertOperationIdle("implement");
    const proposal = this.resolveImplementationProposal(versionId);
    void this.implementVersion(proposal, {
      retained: this.retainedImplementations.get(proposal.id) ?? null,
    });
    return this.getState();
  }

  /**
   * Re-run only the acceptance review against staged edits retained after
   * the acceptance call itself failed (429/timeout). The implementation is
   * not re-run; if acceptance passes now, the retained edits commit.
   */
  async reacceptImplementation(versionId?: string): Promise<AppState> {
    this.assertOperationIdle("reaccept");
    const proposal = this.resolveImplementationProposal(versionId);
    const retained = this.retainedImplementations.get(proposal.id);
    if (!retained?.reacceptOnly || retained.edits.length === 0) {
      throw new Error(this.t("error.noRetainedAcceptance"));
    }
    void this.implementVersion(proposal, { retained, reacceptOnly: true });
    return this.getState();
  }

  private resolveImplementationProposal(versionId?: string): InternalProposal {
    this.assertOperationIdle("implement");
    const targetId = versionId ?? this.proposal?.id;
    if (!targetId) throw new Error(this.t("error.noVersionSelected"));
    if (this.proposal?.id === targetId && this.proposal.status === "approved") {
      return this.proposal;
    }
    // Retrying another version must not silently overwrite a pending
    // (in-review or stale) proposal awaiting a decision.
    if (this.hasPendingProposal() && this.proposal?.id !== targetId) {
      throw new Error(this.t("error.approveOrRejectFirst"));
    }
    const version = this.snapshot.versions[targetId];
    if (!version) throw new Error(this.t("error.unknownVersionShort"));
    if (
      !["approved", "pending_implementation", "implemented", "verified"].includes(version.status)
    ) {
      throw new Error(this.t("error.approvedOnly"));
    }
    const intent = this.snapshot.intents[version.intentId];
    if (!intent) throw new Error(this.t("error.versionNoIntentShort"));
    if (intent.mode === "architecture") {
      throw new Error(this.t("error.architectureOnlyImplementation"));
    }
    const opRecords = this.records
      .filter((record) => record.versionId === targetId && record.t === "op")
      .sort((a, b) => (a.hlc < b.hlc ? -1 : a.hlc > b.hlc ? 1 : a.id < b.id ? -1 : 1));
    const touchRecords = this.records.filter(
      (record) => record.versionId === targetId && record.t === "touch",
    );
    const proposal: InternalProposal = {
      id: targetId,
      intent,
      ops: opRecords.map((record) => record.payload as ArchOp),
      touches: touchRecords.map((record) => record.payload as Touch),
      baseSnapshot: cloneSnapshot(this.snapshot),
      targetSnapshot: cloneSnapshot(this.snapshot),
      baseHash: version.baseHash ?? hashSnapshot(this.snapshot),
      targetHash: version.targetHash ?? hashSnapshot(this.snapshot),
      diffHash: version.diffHash ?? diffHashForChanges(intent, [], []),
      diff: diffSnapshots(this.snapshot, this.snapshot),
      risks: [],
      reusePlan: null,
      createdAt: nowIso(),
      status: "approved",
      opRecordIds: version.ops,
    };
    this.setProposal(proposal);
    return proposal;
  }

  /**
   * Abort the in-flight turn. The caller is responsible for persisting the
   * partial stream content and resetting the agent status when the aborted
   * operation settles, so the text the user was reading is never silently
   * dropped (issue: stopping must keep the message).
   */
  cancelAgent(): void {
    const result = this.operations.cancelCurrent();
    if (result !== "requested") return;
    // Reflect "cancelling" in state immediately: repeat Stop presses see
    // the cancelling state (and are no-ops) instead of only a toast, and
    // the slot stays occupied until the operation actually settles.
    this.agentStatus = {
      ...this.agentStatus,
      cancelling: true,
      message: this.t("session.cancelling"),
    };
    this.emitState();
  }

  /**
   * Recall a chat message: remove it and every later message from the visible
   * history and rewind the planner conversation to the turn before it. The WAL
   * and Git are untouched; the UI clears its cache copy in a post-back event.
   */
  deleteMessage(id: string): AppState {
    // Recalling mid-operation used to cut history under a running
    // implementation/planning turn; refuse until it settles or is stopped.
    this.assertOperationIdle("recall");
    if (this.proposal?.status === "in_review" || this.proposal?.status === "stale") {
      throw new Error(this.t("error.approveOrRejectFirst"));
    }
    const index = this.messages.findIndex((message) => message.id === id);
    if (index < 0) {
      throw new Error(this.t("error.messageNotFound", { id }));
    }
    // Exclusive end index: the recalled message and every later message go,
    // which also removes a user turn's recorded assistant answer.
    const retained = this.messages.slice(0, index);
    const removed = this.messages.slice(index);
    // A failed turn leaves the agent stuck in its "error" phase. When that
    // error row is cut, clear the phase too, otherwise the panel keeps
    // showing the failure card after the recall.
    if (this.agentStatus.phase === "error" && removed.some((m) => m.kind === "error")) {
      this.agentStatus = this.emptyAgentStatus();
    }
    // A compacted summary must never outlive the turns it summarizes.
    if (removed.length > 0) {
      this.conversationSummary = "";
      this.compactionCount = 0;
      this.pendingPlanFeedback = "";
    }
    this.messages = retained;
    this.persistChat();
    if (removed.length > 0) {
      // Mirror the cut in the renderer before the fresh state arrives.
      this.emitEvent({ type: "chat-delete", messageId: id });
    }
    this.emitState();
    return this.getState();
  }

  async refresh(): Promise<AppState> {
    if (this.refreshFromWal(true)) this.emitState();
    this.branch = this.readGitBranch();
    return this.getState();
  }

  /**
   * Standing constraints: corrections distilled into deterministic rules.
   * A draft is only a proposal in `.jin/constraints.json` until the user
   * approves it; enabled rules run in the deterministic check stage of
   * every implementation. Every change is audited as a WAL `constraint`
   * record (fold-skipped, not a version).
   */
  private appendConstraintAudit(
    action: ConstraintAudit["action"],
    rule: ConstraintRule,
    detail: string,
    proposalId?: string,
  ): void {
    try {
      const record = makeConstraintRecord(this.recordBase(ulid(), walHeads(this.records)), {
        id: ulid(),
        action,
        ruleId: rule.id,
        ...(proposalId ? { proposalId } : {}),
        name: rule.name,
        detail,
        createdAt: nowIso(),
      });
      this.assertWalWritable();
      appendRecord(walPath(this.root), record);
      this.localWrites.add(record.id);
      this.refreshFromWal();
    } catch (error) {
      // The store mutation already landed; a failed audit must be visible,
      // not silently swallowed, but it must not pretend the rule change
      // did not happen either.
      this.addMessage(
        "assistant",
        "error",
        `Constraint ${action} was saved to .jin/constraints.json but could not be recorded in the WAL: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /** Store a drafted rule as a pending proposal (deduped). Returns it, or null when already known. */
  private storeConstraintProposal(
    rule: ConstraintRule,
    correctionText: string,
    source: string,
    fileDraft?: ConstraintFileDraft,
  ): ConstraintProposal | null {
    const invalid = validateRuleForProject(this.root, rule);
    if (invalid) throw new Error(invalid);
    let stored: ConstraintProposal | null = null;
    mutateConstraints(this.root, (file) => {
      if (constraintAlreadyKnown(file, rule)) return;
      stored = {
        id: ulid(),
        rule: { ...rule, enabled: false },
        correctionText: correctionText.trim().slice(0, 2_000),
        source,
        createdAt: nowIso(),
        ...(fileDraft ? { fileDraft } : {}),
      };
      file.proposals.push(stored);
    });
    if (stored) {
      this.appendConstraintAudit(
        "proposed",
        rule,
        `${describeConstraintRule(rule)}${fileDraft ? ` (file draft: ${fileDraft.path}, written only on approval)` : ""} (from: ${correctionText.trim().slice(0, 300)})`,
        (stored as ConstraintProposal).id,
      );
      this.addMessage(
        "assistant",
        "text",
        fileDraft
          ? this.t("session.invariantProposed", {
              name: rule.name,
              detail: describeConstraintRule(rule),
              path: fileDraft.path,
            })
          : this.t("session.constraintProposed", {
              name: rule.name,
              detail: describeConstraintRule(rule),
            }),
      );
    }
    return stored;
  }

  /**
   * Manual entry: distill a correction into a pending proposal using the
   * configured provider model, falling back to the heuristic. Drafting
   * failure is an explicit error — never an invented rule, and never an
   * already-enabled one.
   */
  async proposeConstraint(correctionText: string, source = "manual"): Promise<AppState> {
    this.assertWalWritable();
    const text = correctionText.trim();
    if (!text) throw new Error(this.t("error.constraintTextRequired"));
    const provider = this.deps.settings.providerConfig();
    let rule: ConstraintRule;
    try {
      const draft = await draftConstraintRule({
        root: this.root,
        correctionText: text,
        source,
        provider: isProviderConfigured(provider) ? (provider as ProviderConfig) : null,
        onUsage: (usage) => this.recordUsage("implement", provider.model, usage),
      });
      rule = draft.rule;
    } catch (error) {
      throw new Error(
        this.t("error.constraintDraftFailed", {
          message: error instanceof Error ? error.message : String(error),
        }),
      );
    }
    this.learnPreferenceFromCorrection(text);
    const stored = this.storeConstraintProposal(rule, text, source);
    if (!stored) {
      this.addMessage(
        "assistant",
        "text",
        this.t("session.constraintAlreadyKnown", { name: rule.name }),
      );
    }
    this.emitState();
    return this.getState();
  }

  /**
   * Draft a property-test template for an invariant description as a
   * pending constraint proposal (command rule + file draft). Deterministic
   * template generation — no model call — and nothing is written to the
   * project until the user approves the proposal in the Constraints panel;
   * approval writes the template and enables the rule that runs it.
   */
  async proposeInvariantTest(invariantText: string, target?: InvariantTarget): Promise<AppState> {
    const text = invariantText.trim();
    if (!text) throw new Error(this.t("error.invariantTextRequired"));
    const draft = draftInvariantTest(this.root, text, target ? { target } : {});
    const stored = this.storeConstraintProposal(draft.rule, text, "invariant", draft.fileDraft);
    if (!stored) {
      this.addMessage(
        "assistant",
        "text",
        this.t("session.constraintAlreadyKnown", { name: draft.rule.name }),
      );
    }
    this.emitState();
    return this.getState();
  }

  /**
   * Automatic distillation after a correction-like event (review feedback
   * that produced a revised proposal, a retained acceptance failure).
   * Heuristic first, synchronously, so the proposal is visible in the same
   * state push; otherwise a best-effort model draft in the background.
   * Failure is silent — no proposal, no claim of one — and never blocks or
   * fails the main flow.
   */
  private autoProposeConstraint(correctionText: string, source: string): void {
    try {
      const heuristic = heuristicConstraintDraft(correctionText, source);
      if (heuristic) {
        if (this.storeConstraintProposal(heuristic, correctionText, source)) {
          this.emitState();
        }
        return;
      }
      const provider = this.deps.settings.providerConfig();
      if (!isProviderConfigured(provider)) return;
      void draftConstraintRule({
        root: this.root,
        correctionText,
        source,
        provider: provider as ProviderConfig,
        onUsage: (usage) => this.recordUsage("implement", provider.model, usage),
      })
        .then((draft) => {
          if (this.closed) return;
          if (this.storeConstraintProposal(draft.rule, correctionText, source)) {
            this.emitState();
          }
        })
        .catch(() => {
          // Silent by design: the main flow already reported its outcome.
        });
    } catch {
      // A corrupt constraints file etc. must not break revision/retention;
      // the load error is already visible in the Constraints panel.
    }
  }

  async approveConstraintProposal(id: string): Promise<AppState> {
    this.assertWalWritable();
    // A proposal may carry a file draft (invariant property template). It
    // lands only now, on approval — and never overwrites a differing
    // existing file: that refusal keeps the proposal pending so the user
    // can resolve the collision instead of losing the draft.
    const pending = loadConstraints(this.root).file.proposals.find(
      (proposal) => proposal.id === id,
    );
    if (pending?.fileDraft) {
      const target = this.safeWritePath(pending.fileDraft.path, this.root);
      if (existsSync(target.absolute)) {
        const existing = readFileSync(target.absolute, "utf8");
        if (existing !== pending.fileDraft.content) {
          throw new Error(this.t("error.invariantFileExists", { path: pending.fileDraft.path }));
        }
      } else {
        this.writeFileAtomic(target.absolute, pending.fileDraft.content);
      }
    }
    let approved: ConstraintRule | null = null;
    mutateConstraints(this.root, (file) => {
      const index = file.proposals.findIndex((proposal) => proposal.id === id);
      if (index < 0) throw new Error(this.t("error.constraintProposalUnknown"));
      const [proposal] = file.proposals.splice(index, 1);
      approved = {
        ...(proposal as ConstraintProposal).rule,
        enabled: true,
        approvedBy: this.deps.settings.get().identity.name,
        approvedAt: nowIso(),
        disabledAt: undefined,
        disabledReason: undefined,
      };
      const invalid = validateRuleForProject(this.root, approved);
      if (invalid) throw new Error(invalid);
      file.rules.push(approved);
    });
    const rule = approved as unknown as ConstraintRule;
    this.appendConstraintAudit("approved", rule, describeConstraintRule(rule), id);
    this.addMessage(
      "assistant",
      "text",
      this.t("session.constraintApproved", {
        name: rule.name,
        detail: describeConstraintRule(rule),
      }),
    );
    this.emitState();
    return this.getState();
  }

  async rejectConstraintProposal(id: string): Promise<AppState> {
    this.assertWalWritable();
    let rejected: ConstraintRule | null = null;
    mutateConstraints(this.root, (file) => {
      const index = file.proposals.findIndex((proposal) => proposal.id === id);
      if (index < 0) throw new Error(this.t("error.constraintProposalUnknown"));
      const [proposal] = file.proposals.splice(index, 1);
      rejected = (proposal as ConstraintProposal).rule;
    });
    const rule = rejected as unknown as ConstraintRule;
    this.appendConstraintAudit("rejected", rule, describeConstraintRule(rule), id);
    this.emitState();
    return this.getState();
  }

  async toggleConstraint(id: string, enabled: boolean, reason?: string): Promise<AppState> {
    this.assertWalWritable();
    let toggled: ConstraintRule | null = null;
    mutateConstraints(this.root, (file) => {
      const rule = file.rules.find((candidate) => candidate.id === id);
      if (!rule) throw new Error(this.t("error.constraintUnknown"));
      rule.enabled = enabled;
      if (enabled) {
        rule.disabledAt = undefined;
        rule.disabledReason = undefined;
      } else {
        rule.disabledAt = nowIso();
        rule.disabledReason = reason?.trim().slice(0, 300) || undefined;
      }
      toggled = rule;
    });
    const rule = toggled as unknown as ConstraintRule;
    this.appendConstraintAudit(
      "toggled",
      rule,
      `${enabled ? "enabled" : "disabled"}: ${describeConstraintRule(rule)}`,
    );
    this.emitState();
    return this.getState();
  }

  async deleteConstraint(id: string): Promise<AppState> {
    this.assertWalWritable();
    let deleted: ConstraintRule | null = null;
    mutateConstraints(this.root, (file) => {
      const index = file.rules.findIndex((candidate) => candidate.id === id);
      if (index < 0) throw new Error(this.t("error.constraintUnknown"));
      const [rule] = file.rules.splice(index, 1);
      deleted = rule as ConstraintRule;
    });
    const rule = deleted as unknown as ConstraintRule;
    this.appendConstraintAudit("deleted", rule, describeConstraintRule(rule));
    this.emitState();
    return this.getState();
  }

  /** Build a full rule from a settings-library draft (id/timestamps assigned here). */
  private ruleFromDraft(draft: ConstraintRuleDraft, enabled: boolean): ConstraintRule {
    const base = {
      id: ulid(),
      name: draft.name.trim().slice(0, 200),
      enabled,
      source: "manual",
      createdAt: nowIso(),
    };
    const rule: ConstraintRule =
      draft.kind === "forbidden-import"
        ? { ...base, kind: draft.kind, from: draft.from.trim(), to: draft.to.trim() }
        : draft.kind === "forbidden-pattern"
          ? {
              ...base,
              kind: draft.kind,
              pattern: draft.pattern,
              ...(draft.paths?.length
                ? { paths: draft.paths.map((path) => path.trim()).filter(Boolean) }
                : {}),
            }
          : {
              ...base,
              kind: draft.kind,
              command: draft.command.trim(),
              ...(draft.expectExitCode !== undefined
                ? { expectExitCode: draft.expectExitCode }
                : {}),
            };
    const invalid = validateRuleForProject(this.root, rule);
    if (invalid) throw new Error(invalid);
    return rule;
  }

  /** Manually add a standing rule from the settings library; enabled now, audited. */
  async addConstraintRule(draft: ConstraintRuleDraft): Promise<AppState> {
    this.assertWalWritable();
    const rule = {
      ...this.ruleFromDraft(draft, true),
      approvedBy: this.deps.settings.get().identity.name,
      approvedAt: nowIso(),
    };
    mutateConstraints(this.root, (file) => {
      if (constraintAlreadyKnown(file, rule)) {
        throw new Error(this.t("session.constraintAlreadyKnown", { name: rule.name }));
      }
      file.rules.push(rule);
    });
    this.appendConstraintAudit("approved", rule, `manual: ${describeConstraintRule(rule)}`);
    this.emitState();
    return this.getState();
  }

  /** Edit a pending proposal's rule before approval (改后再批); stays pending. */
  async updateConstraintProposal(id: string, draft: ConstraintRuleDraft): Promise<AppState> {
    this.assertWalWritable();
    let edited: ConstraintRule | null = null;
    mutateConstraints(this.root, (file) => {
      const proposal = file.proposals.find((candidate) => candidate.id === id);
      if (!proposal) throw new Error(this.t("error.constraintProposalUnknown"));
      const replacement = {
        ...this.ruleFromDraft(draft, false),
        id: proposal.rule.id,
        source: proposal.rule.source,
        createdAt: proposal.rule.createdAt,
      };
      proposal.rule = replacement;
      edited = replacement;
    });
    const rule = edited as unknown as ConstraintRule;
    this.appendConstraintAudit("proposed", rule, `edited: ${describeConstraintRule(rule)}`, id);
    this.emitState();
    return this.getState();
  }

  /** Dry-run a draft rule against current code; never enables or executes it. */
  previewConstraint(draft: ConstraintRuleDraft): ConstraintPreview {
    return previewConstraintRule(this.root, this.ruleFromDraft(draft, false));
  }

  /** Count one acceptance-round failure of a standing rule (intercept stats). */
  private recordConstraintIntercept(ruleId: string): void {
    try {
      mutateConstraints(this.root, (file) => {
        const rule = file.rules.find((candidate) => candidate.id === ruleId);
        if (!rule) return;
        rule.interceptCount = (rule.interceptCount ?? 0) + 1;
        rule.lastInterceptAt = nowIso();
      });
    } catch {
      // Stats are best-effort; acceptance must not fail on counting.
    }
  }

  /**
   * Clear every rebuildable project cache item: the index database
   * (index.db + sidecars + quarantined corrupt copies), scan
   * checkpoint/manifest, and the metrics/usage ledgers. The index is
   * reopened and rebuilt from the WAL so the session keeps working. WAL,
   * constraints, chat history, proposals and audit logs are NOT touched —
   * those are records, not cache.
   */
  clearProjectCache(): { removed: string[] } {
    const dir = cachePath(this.root);
    const removed: string[] = [];
    for (const name of ["arch-progress.json", "scan-manifest.json"]) {
      const path = join(dir, name);
      if (existsSync(path)) {
        rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        removed.push(name);
      }
    }
    if (typeof this.index.clearAndReopen === "function") {
      // The RAG worker holds its own handle on index.db; stop it before
      // the file is deleted/reopened, then start a fresh client.
      this.rag.dispose();
      removed.push(...this.index.clearAndReopen());
      // RagStore/LspStore captured the old db handle; rebind to the fresh one.
      this.rag = this.makeRagClient();
      this.lspStore = new LspStore(this.index.db);
      if (!this.walRepair) this.index.rebuild(this.records);
    }
    // The ledgers hold their entries in memory and re-persist the whole
    // list on the next record(); deleting only their files would resurrect
    // the metrics. clear() resets memory and file together.
    if (this.taskMetrics?.clear()) removed.push("task-metrics.json");
    if (this.usage.clear()) removed.push("usage.json");
    this.emitState();
    return { removed };
  }

  /** Recent shell tool-call audit rows, newest first. */
  toolAudit(limit = 50): ToolAuditEntry[] {
    const path = join(cachePath(this.root), "shell-audit.jsonl");
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch {
      return [];
    }
    const entries: ToolAuditEntry[] = [];
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line) as Partial<ToolAuditEntry>;
        if (typeof parsed.command === "string") {
          entries.push({
            at: typeof parsed.at === "string" ? parsed.at : "",
            command: parsed.command,
            cwd: typeof parsed.cwd === "string" ? parsed.cwd : ".",
            ...(typeof parsed.rejected === "string" ? { rejected: parsed.rejected } : {}),
            ...(typeof parsed.rtkCommand === "string" ? { rtkCommand: parsed.rtkCommand } : {}),
          });
        }
      } catch {
        // Skip malformed audit lines.
      }
    }
    return entries.slice(-Math.max(1, Math.min(200, limit))).reverse();
  }

  /**
   * Item 7: turn a confirmed PR/issue import draft into a normal
   * in-review proposal. Nothing is approved automatically; the user
   * reviews scope/acceptance exactly like a planner proposal.
   */
  createImportedProposal(draft: IntentDraft): AppState {
    this.assertWalWritable();
    this.assertOperationIdle("planning");
    if (this.proposal?.status === "in_review") {
      throw new Error(this.t("error.proposalInReview"));
    }
    const files = [
      ...new Set(
        (draft.tasks[0]?.files ?? [])
          .map((file) => safeRepoPath(file))
          .filter((file): file is string => file !== null),
      ),
    ];
    const plan: PlanDraft = {
      kind: "plan",
      nodeIntents: [],
      ops: [],
      reuseQuery: "",
      assistantMessage: draft.source,
      title: draft.title.slice(0, 300),
      goal: draft.goal,
      tasks: [
        {
          title: draft.tasks[0]?.title ?? draft.title,
          acceptance: draft.acceptance.length
            ? draft.acceptance
            : [this.t("session.taskAcceptance")],
          files,
        },
      ],
    };
    const intent = this.makeIntent(plan, ulid(), []);
    const proposal = this.makeProposal(intent, [], [], null);
    this.setProposal(proposal);
    this.addMessage("assistant", "text", draft.source, { proposalId: proposal.id });
    this.emitState();
    return this.getState();
  }

  /**
   * Item 29: canvas edits (reparent / add edge / remove edge) become an
   * architecture-only proposal. The WAL is untouched until the user
   * approves in the normal review flow.
   */
  proposeArchitectureEdit(rawEdits: unknown): AppState {
    this.assertWalWritable();
    this.assertOperationIdle("planning");
    if (this.proposal?.status === "in_review") {
      throw new Error(this.t("error.proposalInReview"));
    }
    const edits: ArchEditSet = parseArchEditSet(rawEdits);
    const problems = validateArchEdits(this.snapshot, edits);
    if (problems.length > 0) throw new Error(problems.join("\n"));
    const ops: ArchOp[] = [];
    const versionId = ulid();
    for (const move of edits.reparent) {
      const node = this.snapshot.nodes[move.nodeId]!;
      ops.push({
        op: "node.update",
        id: node.id,
        beforeHash: hashNodeForWrite(node),
        patch: { parentId: move.newParentId },
      });
      // Keep contains edges in sync with parentId (canvas + fold agree).
      const oldContains = Object.values(this.snapshot.edges).find(
        (edge) => edge.kind === "contains" && edge.to === node.id,
      );
      if (oldContains) {
        ops.push({
          op: "edge.remove",
          id: oldContains.id,
          beforeHash: hashEdgeForWrite(oldContains),
        });
      }
      if (move.newParentId) {
        ops.push({
          op: "edge.add",
          edge: {
            id: stableIds.edge(move.newParentId, "contains", node.id),
            from: move.newParentId,
            to: node.id,
            kind: "contains",
            metadata: {},
          },
        });
      }
    }
    for (const add of edits.addEdges) {
      ops.push({
        op: "edge.add",
        edge: {
          id: stableIds.edge(add.from, add.kind, add.to),
          from: add.from,
          to: add.to,
          kind: add.kind,
          metadata: {},
        },
      });
    }
    for (const edgeId of edits.removeEdgeIds) {
      const edge = this.snapshot.edges[edgeId]!;
      ops.push({ op: "edge.remove", id: edge.id, beforeHash: hashEdgeForWrite(edge) });
    }
    const lines = describeArchEdits(this.snapshot, edits);
    const intent: Intent = {
      id: ulid(),
      versionId,
      title: this.t("session.archEditTitle"),
      goal: lines.join("\n"),
      tasks: [
        {
          id: ulid(),
          title: this.t("session.archEditTitle"),
          status: "pending",
          dependsOn: [],
          acceptance: lines,
          files: [],
        },
      ],
      nodeIntents: [],
      author: this.currentActor(),
      createdAt: nowIso(),
      mode: "architecture",
    };
    const proposal = this.makeProposal(intent, ops, [], null);
    proposal.architectureOnly = true;
    this.setProposal(proposal);
    this.emitState();
    return this.getState();
  }

  /** Item 30: broken links / glossary / outline diff over project documents. */
  async documentHealth(): Promise<DocumentHealthReport> {
    const scan = this.scanResult;
    const knownFiles = new Set<string>([
      ...(scan?.files.map((file) => file.path) ?? []),
      ...Object.keys(scan?.manifest ?? {}),
    ]);
    const facts: DocumentFacts[] = [];
    const warnings: string[] = [];
    const docPaths = [...knownFiles].filter((path) =>
      [".md", ".markdown", ".txt", ".docx", ".pdf", ".epub"].includes(extname(path).toLowerCase()),
    );
    // L2: truncation / unscanned / unreadable must be explicit — a
    // clean-looking "0 docs, 0 broken" report over unchecked files is
    // a false green.
    if (!scan) {
      warnings.push(
        "Project has not been scanned yet; document health covers no files. Run a scan first.",
      );
    }
    if (docPaths.length > 200) {
      warnings.push(
        `Document health checked the first 200 of ${docPaths.length} documents; ` +
          `${docPaths.length - 200} were not checked.`,
      );
    }
    for (const path of docPaths.slice(0, 200)) {
      const manifestEntry = scan?.manifest?.[path];
      if (binaryDocumentKind(path)) {
        try {
          const extracted = extractBinaryDocument(path, readFileSync(join(this.root, path)));
          warnings.push(...extracted.warnings.map((warning) => `${path}: ${warning}`));
          facts.push({
            path,
            title: extracted.title || manifestEntry?.title || path,
            text: extracted.text,
            sections: extracted.sections,
            links: extracted.links,
          });
        } catch (error) {
          warnings.push(`${path}: ${error instanceof Error ? error.message : String(error)}`);
        }
        continue;
      }
      let text = "";
      try {
        text = readFileSync(join(this.root, path), "utf8");
      } catch (error) {
        warnings.push(
          `${path}: could not be read (${error instanceof Error ? error.message : String(error)}); not checked.`,
        );
        continue;
      }
      const sections: DocumentFacts["sections"] = [];
      const links: string[] = [];
      text.split("\n").forEach((line, index) => {
        const heading = /^(#{1,6})\s+(.+)$/.exec(line);
        if (heading) {
          sections.push({
            level: heading[1]!.length,
            title: heading[2]!.trim(),
            line: index + 1,
          });
        }
      });
      for (const match of text.matchAll(/\[[^\]]*\]\(([^)\s]+)\)/g)) links.push(match[1]!);
      facts.push({
        path,
        title: sections[0]?.title ?? manifestEntry?.title ?? path,
        text,
        sections,
        links,
      });
    }
    let glossary: ReturnType<typeof parseGlossary> = {};
    const glossaryPath = join(this.root, ".jin", "glossary.json");
    if (existsSync(glossaryPath)) {
      try {
        glossary = parseGlossary(JSON.parse(readFileSync(glossaryPath, "utf8")) as unknown);
      } catch (error) {
        warnings.push(
          `.jin/glossary.json could not be parsed (${error instanceof Error ? error.message : String(error)}); glossary checks skipped.`,
        );
        glossary = {};
      }
    }
    const previousOutlines = new Map<string, DocumentFacts["sections"]>();
    for (const [path, entry] of Object.entries(this.previousManifest ?? {})) {
      const sections = (entry.members ?? [])
        .filter((member) => member.kind === "section")
        .map((member) => ({ level: 2, title: member.name, line: member.line ?? 0 }));
      if (sections.length) previousOutlines.set(path, sections);
    }
    return buildDocumentHealth({
      documents: facts,
      knownFiles,
      glossary,
      previousOutlines,
      warnings,
    });
  }

  /** Item 38: explainable architecture health + version trend. */
  async archHealth(): Promise<{
    health: ArchHealth;
    trend: ArchHealthTrendPoint[];
    warning: string | null;
  }> {
    const { churn, warning } = await collectGitChurn(this.root);
    // L3: churn is part of the cache key — a new commit changes
    // hotspots without any WAL movement.
    const churnKey = churn
      .map((entry) => `${entry.path}:${entry.commits}:${entry.additions}:${entry.deletions}`)
      .join("|");
    const cacheKey =
      `${this.snapshot.lastRecordId ?? "none"}:${Object.keys(this.snapshot.nodes).length}:` +
      `${churn.length}:${churnKey.length}:${churnKey.slice(0, 512)}`;
    if (this.archHealthCache?.key === cacheKey) return this.archHealthCache.value;
    const health = computeArchHealth(this.snapshot, churn);
    const versions = Object.values(this.snapshot.versions)
      .sort((a, b) => (a.ordinal ?? 0) - (b.ordinal ?? 0))
      .slice(-20);
    const snapshots: Array<{
      versionId: string;
      ordinal: number | null;
      title: string;
      at: string;
      snapshot: ArchSnapshot;
    }> = [];
    for (const version of versions) {
      try {
        snapshots.push({
          versionId: version.id,
          ordinal: version.ordinal,
          title: this.snapshot.intents[version.intentId]?.title ?? "",
          at: version.createdAt,
          snapshot: replayWalVersion(this.records, version.id).targetSnapshot,
        });
      } catch {
        // A version that cannot replay is skipped, not fatal to the report.
      }
    }
    const value = { health, trend: archHealthTrend(snapshots, churn), warning };
    this.archHealthCache = { key: cacheKey, value };
    return value;
  }

  /** Item 37 accessors for main/IPC (store itself lives in userData). */
  userProfileStore(): UserProfileStore | null {
    return this.deps.userProfile ?? null;
  }

  crossProjectSearch(query: string): CrossProjectHit[] {
    return this.deps.userProfile?.searchCrossProject(query, { excludeRoot: this.root }) ?? [];
  }

  learnPreferenceFromCorrection(text: string): LearnedPreference | null {
    try {
      return this.deps.userProfile?.learnFromCorrection(text) ?? null;
    } catch {
      return null;
    }
  }

  /**
   * Item 6: run the language server rename against the isolated
   * workspace root and return full new contents for atomic staging.
   * The server sees on-disk content; staged-but-unwritten edits are
   * honoured through loadContent/expectedOldText, and a position that
   * no longer holds the symbol fails loudly instead of renaming the
   * wrong identifier.
   */
  async lspRename(input: {
    root: string;
    path: string;
    line: number;
    character: number;
    newName: string;
    contextFiles: string[];
    loadContent: (path: string) => string | null;
  }): Promise<{
    oldName: string | null;
    editCount: number;
    contents: Array<{ path: string; content: string }>;
  }> {
    const extension = extname(input.path).toLowerCase();
    const status = this.lsp.find(
      (candidate) =>
        candidate.status === "available" && (candidate.extensions ?? []).includes(extension),
    );
    if (!status) {
      throw new Error(
        `No available language server covers ${input.path}; semantic rename unavailable.`,
      );
    }
    const spec = languageServerSpecFor(status, this.marketplace.specs());
    if (!spec) {
      throw new Error(`No language server is mapped for ${input.path}; rename unavailable.`);
    }
    const command =
      status.source === "marketplace" ? spec.commands[0] : status.server || spec.commands[0];
    if (!command) throw new Error(`Language server for ${input.path} has no command.`);
    const client = await LspClient.start(input.root, spec, command, 10_000);
    try {
      const prepared = await client.prepareRename(input.path, input.line, input.character);
      const plan = await client.rename(input.path, input.line, input.character, input.newName, {
        contextFiles: input.contextFiles,
        loadContent: input.loadContent,
        ...(prepared?.name ? { expectedOldText: prepared.name } : {}),
      });
      return {
        oldName: prepared?.name ?? null,
        editCount: plan.editCount,
        contents: plan.files.map((path) => ({ path, content: plan.contents.get(path)! })),
      };
    } finally {
      await client.close();
    }
  }

  /** Reconstruct a historical version from WAL ancestry without mutating the live fold. */
  replayVersion(versionId: string): VersionReplay {
    if (!this.snapshot.versions[versionId]) {
      throw new Error(this.t("error.unknownVersion", { id: versionId }));
    }
    return replayWalVersion(this.records, versionId);
  }

  getFileTree(): FileNode {
    return buildFileTree(this.root, { ignore: this.config.scan.ignore });
  }

  readFile(path: string): FileContent {
    return readProjectFile(this.root, path);
  }

  resolveExternalFile(path: string): string {
    return resolveProjectFile(this.root, path);
  }

  getTools(): ToolsInfo {
    return this.tools;
  }

  private lspRegistryWarnings(): string[] {
    const warning = this.marketplace.warning?.();
    return warning ? [warning] : [];
  }

  /** Re-detect system and Marketplace language servers after install changes. */
  refreshLsp(): LspStatus[] {
    const files = this.scanResult?.files.map((file) => file.path) ?? [];
    this.lsp = detectLanguageServers(files, this.marketplace.specs());
    this.tools = {
      ...this.tools,
      lspWarnings: this.lspRegistryWarnings(),
    };
    this.emitState();
    return this.lsp;
  }

  /**
   * Agent retrieval tool: query the same persisted RAG index used to build the
   * ReusePlan. It is intentionally read-only and never changes the WAL.
   */
  searchCode(query: string, limit = 12): Promise<ReuseCandidate[]> {
    if (!query.trim()) return Promise.resolve([]);
    return this.rag.search(query, limit);
  }

  /** Invoke an MCP tool through the audited manager. */
  callMcpTool(
    server: string,
    tool: string,
    args: Record<string, unknown> = {},
  ): Promise<import("../../shared/ipc").McpCallResult> {
    return this.mcp.call(server, tool, args);
  }

  async refreshTools(): Promise<ToolsInfo> {
    const [skills, refreshed] = await Promise.all([
      Promise.resolve(this.skills.list()),
      this.mcp.refresh(),
    ]);
    const mcpServers = refreshed.map((server) => ({
      ...server,
      oauthAuthorized: this.deps.settings.hasSecret(
        mcpOAuthSecretName(server.name, oauthOrigin(server.target)),
      ),
    }));
    this.tools = {
      builtin: this.tools.builtin,
      skills,
      mcpServers,
      mcpWarnings: this.mcp.warnings(),
      lspWarnings: this.lspRegistryWarnings(),
      updatedAt: nowIso(),
    };
    this.emitState();
    return this.tools;
  }

  async installMergeDriver(): Promise<{ ok: boolean; message: string }> {
    return installMergeDriver(this.root, this.deps.settings.get().language);
  }

  mergeInstructions(): string {
    return mergeInstructions(this.root, this.deps.settings.get().language);
  }

  /**
   * Context bar口径, identical to the backend compaction trigger: estimated
   * conversation tokens (summary + history) against
   * compactionThresholdTokens(contextWindow, ratio) from shared/context-budget.
   * Previously the bar showed the last arbitrary provider call (jumping and
   * resetting to zero) against a threshold twice the real trigger.
   */
  private contextUsage(): ContextUsage {
    const provider = this.deps.settings.get().provider;
    const contextWindow = provider.contextWindow ?? 128_000;
    const threshold = compactionThresholdTokens(contextWindow, provider.compactionRatio ?? 0.8);
    const historyMessages = this.messages
      .filter((message) => message.kind === "text" || message.kind === "proposal")
      .map((message) => ({ role: message.role, content: message.content }));
    const conversationTokens =
      estimateMessagesTokens(historyMessages) + estimateTokens(this.conversationSummary);
    const selected = selectHistoryWithinBudget(historyMessages, threshold, {
      summary: summaryPrompt(this.conversationSummary),
    });
    return {
      ...this.lastContext,
      model: this.lastContext.model || provider.model,
      conversationTokens,
      contextWindow,
      compactionThresholdTokens: threshold,
      compactionCount: this.compactionCount,
      compacted: this.compactionCount > 0 || this.conversationSummary.trim().length > 0,
      truncated: selected.truncated,
    };
  }

  /**
   * Full state for invoke results / getState(). Advances the domain-patch
   * base: the returned stateVersion is the base the next patch diffs
   * against, so a renderer that applied this result can apply that patch,
   * and one that did not (project-switch guard) resyncs on base mismatch.
   */
  getState(): AppState {
    const state = this.buildState();
    this.emittedStateVersion += 1;
    this.lastEmittedFingerprints = fingerprintAppState(state);
    state.stateVersion = this.emittedStateVersion;
    return state;
  }

  private buildState(): AppState {
    const project: ProjectInfo = {
      root: this.root,
      name: this.config.project.name,
      languages: this.config.project.languages,
      scanRoots: this.config.scan.roots,
      gitBranch: this.branch,
      initialized: true,
    };
    const wal: WalInfo = {
      records: this.records.length,
      conflicts: this.openConflicts(),
      warnings: this.warnings,
      lastRecordId: this.snapshot.lastRecordId,
      ...(this.walRepair ? { repairMode: true } : {}),
    };
    return {
      project,
      snapshot: this.snapshot,
      proposal: this.proposalView(),
      messages: this.messages,
      settings: this.deps.settings.get(),
      recentProjects: this.deps.recentProjects(),
      lsp: this.lsp,
      tools: this.tools,
      wal,
      metrics: computeProjectMetrics(
        this.snapshot,
        this.usage.totals(),
        this.taskMetrics ? this.taskMetrics.summary() : EMPTY_DELIVERY_METRICS,
        {
          events: this.taskMetrics ? this.taskMetrics.list() : [],
          usageEntries: this.usage.list(),
          implementationTokenBudget:
            this.deps.settings.get().agent.implementationTokenBudget ?? 2_000_000,
          scanTokenBudget: this.deps.settings.get().agent.scanTokenBudget ?? 200_000,
          budgetUsd: this.deps.settings.get().agent.implementationBudgetUsd ?? 0,
        },
      ),
      context: this.contextUsage(),
      agent: {
        ...this.agentStatus,
        cancelling: Boolean(this.operations.current?.cancelling),
        progress:
          this.agentStatus.phase === "idle" || this.agentStatus.phase === "error"
            ? null
            : (this.agentStatus.progress ?? null),
      },
      scan: {
        ...this.scanStatus,
        drift: this.driftBanner(),
        progress: this.scanStatus.phase === "scanning" ? (this.scanStatus.progress ?? null) : null,
      },
      fold: { conflicts: this.openConflicts(), warnings: this.warnings },
      chatTruncatedCount: this.chatTruncatedCount,
      constraints: constraintState(this.root),
      rag: this.rag.vectorizerStatus(),
    };
  }

  setConfigTheme(theme: AppState["settings"]["theme"], glass: AppState["settings"]["glass"]): void {
    this.config.ui.theme = theme;
    this.config.ui.glass = glass;
  }

  close(): void {
    // Idempotent: project switch, quit, and test teardown may all close
    // the same session; a second close must not throw or re-run teardown.
    if (this.closed) return;
    // Seal first: from here on emitEvent drops everything, so this
    // session's teardown can never paint over the next project.
    this.closed = true;
    // Each step is best-effort and isolated: one failing dispose (a stub
    // rag client in tests, a watcher already gone) must not skip the
    // index close that releases the SQLite file handle.
    try {
      this.rag.dispose();
    } catch {
      // best effort
    }
    try {
      this.statePush.dispose();
    } catch {
      // best effort
    }
    this.operations.cancelCurrent();
    if (this.streamTimer) clearTimeout(this.streamTimer);
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    if (this.sourceTimer) clearTimeout(this.sourceTimer);
    try {
      this.watcher?.close();
    } catch {
      // best effort
    }
    this.watcher = null;
    for (const watcher of this.sourceWatchers) {
      try {
        watcher.close();
      } catch {
        // best effort
      }
    }
    this.sourceWatchers = [];
    try {
      this.index.close();
    } catch {
      // best effort
    }
  }
}
