import type { ArchNodeDraft } from "../../../shared/arch/types";
import type { LspFacts } from "../lsp/client";
import type {
  CompletionOptions,
  LlmMessage,
  ProviderConfig,
  ProviderTokenUsage,
} from "../agent/provider";
import {
  cappedRetryAfterMs,
  completeChat,
  completeChatJson,
  completeJson,
  parseJsonObject,
} from "../agent/provider";
import { sleepWithSignal } from "../agent/operation";
import { readFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import type { ScanResult } from "./scanner";
import { stableIds } from "../ids/stable";
import {
  buildArchitectureScan,
  buildCompactLayoutContext,
  coversPrefix,
  entityFiles,
  facetDedupKey,
  fileSetKey,
  indexLspSymbols,
  asArray,
  cleanText,
  extractL0Records,
  isTruncationError,
  modulePaths,
  ownerModuleForFile,
  parseDesignNodes,
  parseL0Nodes,
  repairParents,
  type L0ParseDiagnostics,
} from "./arch-parse";
import {
  estimateLspFeedTokens,
  formatFileFacts,
  l0StrategyMinLevel,
  MAX_MEMBERS_PER_FILE,
  planL0Input,
  readProjectIntent,
  L0_LEVEL_LABELS,
  type L0InputLevel,
} from "./l0-input";

export {
  buildL0InputText,
  buildLspFactSlices,
  estimateLspFeedTokens,
  estimateTextTokens,
  isTestFilePath,
  planL0Input,
  readProjectIntent,
  sliceL0Text,
  L0_LEVEL_LABELS,
  type L0InputLevel,
  type L0InputPlan,
} from "./l0-input";
export { isTruncationError, ownerModuleForFile, type L0ParseDiagnostics } from "./arch-parse";

/**
 * The architecture scan is an LLM-authored design, produced in three focused
 * rounds instead of one giant authoring call:
 *   1. L0 modules/domains  — from the directory layout + LSP symbol counts.
 *   2. L1 files            — each file's kind/responsibility, under the L0s.
 *   3. facets (members)    — key exported members of each file.
 * Each round is a single structured call (small output → high success rate,
 * low token cost, no tool-loop re-sending history). The structural scan is
 * used only for facts (which files/imports/members exist) to ground the design
 * and rebuild edges. The authored nodes ARE the architecture: several files
 * may form one node, but a file belongs to exactly one L0 module (longest
 * directory-prefix match) and one L1 entity — overlapping claims are
 * de-duplicated deterministically instead of double-authoring the file.
 */

/**
 * Per-round parse guard only (one structured call cannot legitimately emit
 * more nodes than its output-token budget allows). This is NOT a global
 * architecture-size cap: total L0/L1/facet counts scale with the project and
 * are bounded by the token budget + pending queue, never by discarding
 * already-generated nodes.
 */
/** Max files bundled into a single L1 authoring call (keeps prompts bounded). */
const L1_BATCH_FILES = 40;
/** Hard entity cap per facets call (input guard; output budget splits first). */
const FACET_BATCH_ENTITIES = 24;
/**
 * Facet batches are split by estimated OUTPUT budget, not entity count:
 * 12 entities × 12 members cannot fit a 4k max_tokens answer and truncated
 * every time. One facet JSON object (parent/name/kind/file + a sentence of
 * responsibility) runs ~80 output tokens; an entity adds fixed overhead.
 */
export function estimateFacetOutputTokens(memberCount: number): number {
  return 50 + Math.max(0, memberCount) * 80;
}
/** Output-token budget one facet batch may plan against (85% of maxTokens). */
export function facetOutputBudget(maxTokens?: number): number {
  const cap = Math.min(16_000, Math.max(800, maxTokens ?? 4_000));
  return Math.floor(cap * 0.85);
}
/**
 * Greedy facet batching by estimated output tokens. A single entity whose
 * estimate alone exceeds the budget still goes alone (entities are atomic;
 * truncation splitting cannot split one entity either — it lands pending).
 */
export function planFacetBatches<T extends { memberCount: number }>(
  specs: readonly T[],
  outputBudget: number,
): T[][] {
  const batches: T[][] = [];
  let current: T[] = [];
  let currentTokens = 0;
  for (const spec of specs) {
    const cost = estimateFacetOutputTokens(spec.memberCount);
    if (
      current.length > 0 &&
      (currentTokens + cost > outputBudget || current.length >= FACET_BATCH_ENTITIES)
    ) {
      batches.push(current);
      current = [];
      currentTokens = 0;
    }
    current.push(spec);
    currentTokens += cost;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}
/**
 * There is deliberately no fixed round cap: round count scales with project
 * size (files / batch size). Cost is bounded by the token budget instead —
 * when it runs out, remaining batches go to the pending queue for resume
 * rather than being silently truncated.
 */
/** Default total token budget for one design pass (prompt + completion). */
export const DEFAULT_SCAN_TOKEN_BUDGET = 200_000;
/** Read-only snippet supplementation: sparse-fact files per batch / bytes each. */
const MAX_SNIPPET_FILES_PER_BATCH = 8;
const MAX_SNIPPET_BYTES = 2_000;
/** A round is retried this many times before its layer is left partial. */
const ROUND_ATTEMPTS = 3;

export interface ArchitectureDesignInput {
  root: string;
  provider: ProviderConfig;
  /**
   * Per-phase routed providers (batch B item 3): L0 strong, L1
   * standard, facets cheap. Absent phase = `provider`. Same endpoint,
   * only the model name differs.
   */
  providers?: {
    l0?: ProviderConfig;
    l1?: ProviderConfig;
    facet?: ProviderConfig;
  };
  /** Escalating fallback models per phase (M17), consumed by provider. */
  fallbackModels?: {
    l0?: readonly string[];
    l1?: readonly string[];
    facet?: readonly string[];
  };
  /**
   * Incremental rescan scope (batch B item 5): drift scope files.
   * L1/facet rounds only revisit units touching these files; pending
   * work outside the scope stays pending (never silently complete).
   * The L0 hard gate is NOT narrowed: with no usable existing L0 the
   * full L0 round still runs and blocks downstream on failure.
   */
  incrementalScopeFiles?: readonly string[];
  scan: ScanResult;
  lspFacts?: LspFacts;
  /** AGENTS.md rules (project + global) the design must respect. */
  rules?: string;
  temperature?: number;
  maxTokens?: number;
  /**
   * Nodes already committed in earlier scans (marked `semantic`). The agent
   * reuses them instead of re-authoring: L0 paths and L1 entities present here
   * are skipped, so a rescan resumes rather than starting over from L0.
   */
  existingNodes?: ArchNodeDraft[];
  /**
   * Batches a model round already answered in an earlier pass, keyed by file
   * path / entity name with a content signature. Matching entries are never
   * re-offered to the model, even when the earlier answer claimed no entity
   * for that file — a successful batch is done, not pending forever.
   */
  attempted?: ArchDesignAttempted;
  signal: AbortSignal;
  /**
   * Total token budget (prompt + completion) for this pass. When exhausted
   * the pass stops, keeps everything designed so far, and reports the
   * remaining work as pending — it never masquerades as complete.
   */
  tokenBudget?: number;
  /** L0 input detail strategy (settings agent.l0InputStrategy; default full). */
  l0InputStrategy?: "full" | "balanced" | "frugal";
  /** L0 attempts (diagnosis retries) before blocking (default 3). */
  l0MaxAttempts?: number;
  /**
   * Read-only snippet reader for files whose structural/LSP facts are too
   * sparse to describe. Must stay inside the project root; defaults to a
   * bounded fs read. Scan/design stages never get write or CLI tools.
   */
  readSnippet?: (relativePath: string) => string | null;
  /** Usage per call; `model` is the routed model that actually ran. */
  onUsage?: (usage: ProviderTokenUsage, model?: string) => void;
  onProgress?: (progress: ArchDesignProgress) => void;
  /** Provider Retry-After wait (capped) so the UI can announce it. */
  onRetryWait?: CompletionOptions["onRetryWait"];
  /**
   * Incremental commit hook. Fired after the L0 layer is designed and again
   * after each L1 module round completes, delivering the design built *so far*
   * plus whether it is complete. The session commits each partial design to the
   * WAL, so a scan interrupted by rate limits / a crash resumes from the last
   * committed layer instead of starting over. `complete` is true on the final
   * call (or when no further progress is possible).
   */
  onCommit?: (progress: {
    scan: ScanResult;
    designed: ArchNodeDraft[];
    summary: string;
    complete: boolean;
    pending: ArchDesignPending;
    attempted: ArchDesignAttempted;
  }) => void | Promise<void>;
  /**
   * Override the multi-turn chat primitive (tests): receives the full
   * message history (system + fed LSP slices + acks) and returns raw text.
   * Defaults to the provider's completeChat/completeChatJson.
   */
  completeChat?: (
    messages: LlmMessage[],
    options?: {
      temperature?: number;
      maxTokens?: number;
      json?: boolean;
      signal?: AbortSignal;
      onUsage?: (u: ProviderTokenUsage) => void;
      onJsonRepair?: () => void;
    },
  ) => Promise<string>;
  /** Override the completion primitive (tests). Defaults to completeJson. */
  complete?: (
    system: string,
    user: string,
    options?: {
      temperature?: number;
      maxTokens?: number;
      signal?: AbortSignal;
      onUsage?: (u: ProviderTokenUsage) => void;
      onJsonRepair?: () => void;
    },
  ) => Promise<Record<string, unknown>>;
}

/** Structured design progress: stage + batch x/y for the waiting UI. */
export interface ArchDesignProgress {
  stage: "l0" | "l1" | "facets" | "done";
  current: number;
  total: number;
  detail?: string;
  tokensUsed?: number;
  tokenBudget?: number;
}

/** Work left for a later resume pass (budget exhausted or rounds failed). */
export interface ArchDesignPending {
  /** Files whose L1 description is still missing. */
  l1Files: string[];
  /** L1 entity names whose facets are still missing. */
  facetEntities: string[];
}

/** Answered batches, keyed by file/entity with a content signature. */
export interface ArchDesignAttempted {
  l1Files: Record<string, string>;
  facetEntities: Record<string, string>;
}

export interface ArchDesignEstimate {
  files: number;
  /** LSP fact slices L0 will be fed over (1 = single message). */
  l0Slices: number;
  /** L0 input degradation level chosen (0 = full facts). */
  l0Level: L0InputLevel;
  l0LevelLabel: string;
  /** Estimated L0 input tokens at the chosen level. */
  l0EstimatedTokens: number;
  /** Context window the threshold was derived from. */
  l0ContextWindow: number;
  /** True when the context window is a conservative assumption, not known. */
  l0ContextWindowAssumed: boolean;
  l1Rounds: number;
  facetRounds: number;
  estimatedTokens: number;
}

/**
 * Rough pre-scan cost estimate so the user hears the scale before tokens
 * burn: L0 LSP feeding (multi-message when facts overflow one slice,
 * history re-send included), L1 in file batches, facets in entity batches (entities
 * approximated as files/2). Per-round prompt+output is estimated from batch
 * size; the hard stop is the token budget, this is only the heads-up.
 */
export function estimateArchitectureDesign(
  scan: ScanResult,
  options: {
    contextWindow?: number;
    model?: string;
    lspFacts?: LspFacts;
    root?: string;
    l0InputStrategy?: "full" | "balanced" | "frugal";
  } = {},
): ArchDesignEstimate {
  const files = scan.files.length;
  const l1Rounds = Math.max(1, Math.ceil(files / L1_BATCH_FILES));
  // Facet rounds follow the output-budget batching: assume ~6 members per
  // entity (entities approximated as files/2) against the default budget.
  const facetEntitiesPerBatch = Math.max(
    1,
    Math.min(FACET_BATCH_ENTITIES, Math.floor(facetOutputBudget() / estimateFacetOutputTokens(6))),
  );
  const facetRounds = Math.ceil(files / 2 / facetEntitiesPerBatch);
  const plan = planL0Input(scan, options.lspFacts, {
    contextWindow: options.contextWindow,
    model: options.model,
    intent: options.root ? readProjectIntent(options.root) : undefined,
    systemChars: 2_000,
    minLevel: l0StrategyMinLevel(options.l0InputStrategy),
  });
  const estimatedTokens =
    estimateLspFeedTokens(plan.slices, 2_000) +
    l1Rounds * (L1_BATCH_FILES * 160 + 4_000) +
    facetRounds * (facetEntitiesPerBatch * 220 + 3_000);
  return {
    files,
    l0Slices: plan.slices.length,
    l0Level: plan.level,
    l0LevelLabel: plan.levelLabel,
    l0EstimatedTokens: plan.estimatedTokens,
    l0ContextWindow: plan.contextWindow,
    l0ContextWindowAssumed: plan.contextWindowAssumed,
    l1Rounds,
    facetRounds,
    estimatedTokens,
  };
}

export interface ArchitectureDesignResult {
  /** The structural scan with the LLM-authored design as its nodes. */
  scan: ScanResult;
  /** The LLM-authored L0/L1/facet nodes that were applied. */
  designed: ArchNodeDraft[];
  warnings: string[];
  /** True when at least the L0 layer was designed (partial L1/facets allowed). */
  applied: boolean;
  /**
   * True only when every round that ran succeeded and nothing was cut by a
   * round/file cap. A failed batch or a truncated round list makes the
   * design partial (retryable), never "complete" (issue 10).
   */
  complete: boolean;
  /** Labels of rounds that failed after retries (empty when complete). */
  failedRounds: string[];
  /** True when work remains pending (budget exhausted or rounds failed). */
  truncated: boolean;
  /** Remaining work for resume; empty only when truly complete. */
  pending: ArchDesignPending;
  /** Answered batches (input merged with this pass) for checkpointing. */
  attempted: ArchDesignAttempted;
  /** True when the token budget stopped the pass. */
  budgetExhausted: boolean;
  /** LSP fact slices fed to the model for L0 (1 = single message). */
  l0LspSlices?: number;
  /** L0 input degradation level used (0 = full facts). */
  l0InputLevel?: L0InputLevel;
  l0InputLevelLabel?: string;
  /** Estimated L0 input tokens at the level used. */
  l0InputEstimatedTokens?: number;
  /** Context window the L0 threshold was derived from. */
  l0ContextWindow?: number;
  /** True when the context window was a conservative assumption. */
  l0ContextWindowAssumed?: boolean;
  /** Per-attempt L0 diagnosis log (category + detail), for the warning UI. */
  l0AttemptLog?: string[];
  /** Audit list of L1-driven L0 revisions applied (no user approval). */
  l0Revisions?: string[];
  /** Total model calls this pass (JSON repairs included). */
  modelCalls?: number;
  tokensUsed: number;
  tokenBudget: number;
  summary: string;
}

export async function runArchitectureDesignAgent(
  input: ArchitectureDesignInput,
): Promise<ArchitectureDesignResult> {
  // Empty scan early stop: with no scannable code or document files there is
  // nothing to ground L0 on — say so with zero model calls instead of
  // burning attempts on invented paths.
  if (input.scan.files.length === 0) {
    const found = Object.entries(input.scan.discoveredExtensions ?? {})
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8)
      .map(([ext, count]) => `${ext}×${count}`)
      .join(", ");
    return {
      scan: input.scan,
      designed: [],
      warnings: [
        `没有可扫描文件：项目里没有代码或文档（.md/.txt）文件${found ? `，发现的文件类型：${found}` : ""}。未调用模型，请确认项目目录或 scan.roots 配置。/ No scannable code or document files${found ? ` (found: ${found})` : ""}; zero model calls made.`,
      ],
      applied: false,
      complete: false,
      failedRounds: [],
      truncated: false,
      pending: { l1Files: [], facetEntities: [] },
      attempted: {
        l1Files: { ...input.attempted?.l1Files },
        facetEntities: { ...input.attempted?.facetEntities },
      },
      budgetExhausted: false,
      modelCalls: 0,
      tokensUsed: 0,
      tokenBudget: input.tokenBudget ?? DEFAULT_SCAN_TOKEN_BUDGET,
      summary: "No scannable files; architecture design skipped with zero model calls.",
    };
  }
  const warnings: string[] = [];
  const failedRounds: string[] = [];
  const pending: ArchDesignPending = { l1Files: [], facetEntities: [] };
  const attempted: ArchDesignAttempted = {
    l1Files: { ...input.attempted?.l1Files },
    facetEntities: { ...input.attempted?.facetEntities },
  };
  // Content signature from the scan manifest: an attempted record only
  // suppresses re-authoring while the file is unchanged.
  const fileSignature = (path: string): string => {
    const entry = input.scan.manifest?.[path];
    return entry ? `${entry.mtimeMs}:${entry.size}` : "";
  };
  const l1Attempted = (path: string): boolean =>
    attempted.l1Files[path] !== undefined && attempted.l1Files[path] === fileSignature(path);
  const facetSignature = (files: string[]): string =>
    files.map((file) => `${file}@${fileSignature(file)}`).join("|");
  const tokenBudget = input.tokenBudget ?? DEFAULT_SCAN_TOKEN_BUDGET;
  const l0MaxAttempts = Math.max(1, Math.round(input.l0MaxAttempts ?? 3));
  const l0MinLevel = l0StrategyMinLevel(input.l0InputStrategy);
  let tokensUsed = 0;
  let reservedScanTokens = 0;
  let modelCalls = 0;
  let budgetExhausted = false;
  const trackUsage = (usage: ProviderTokenUsage, model?: string): void => {
    tokensUsed += usage.promptTokens + usage.completionTokens;
    input.onUsage?.(usage, model);
  };
  const providerFor = (phase: "l0" | "l1" | "facet"): ProviderConfig =>
    input.providers?.[phase] ?? input.provider;
  const scopeFiles =
    input.incrementalScopeFiles && input.incrementalScopeFiles.length > 0
      ? new Set(input.incrementalScopeFiles)
      : null;
  if (scopeFiles) {
    // H13: scope files are drifted BY DEFINITION (changed/orphaned/
    // missing/uncovered). Their attempted records must not suppress
    // re-authoring — that made incremental rescan a no-op reporting
    // complete for the most common drift (a covered file changed).
    for (const file of scopeFiles) delete attempted.l1Files[file];
    for (const [entity, signature] of Object.entries(attempted.facetEntities)) {
      if ([...scopeFiles].some((file) => signature.includes(`${file}@`))) {
        delete attempted.facetEntities[entity];
      }
    }
    warnings.push(
      `Incremental rescan: L1/facet rounds limited to the drift scope ` +
        `(${scopeFiles.size} file(s)); scope files are re-authored even when ` +
        "already covered, orphaned nodes are pruned, and out-of-scope " +
        "pending work stays pending. The L0 hard gate is unchanged.",
    );
  }
  const emitProgress = (progress: ArchDesignProgress): void =>
    input.onProgress?.({ ...progress, tokensUsed, tokenBudget });
  // Read-only snippet supplementation (scan/design never writes or execs):
  // bounded head-of-file reads, project-root contained, for sparse facts.
  const readSnippet =
    input.readSnippet ??
    ((relativePath: string): string | null => {
      try {
        const root = resolve(input.root);
        const target = resolve(join(root, relativePath));
        if (target !== root && !target.startsWith(root + sep)) return null;
        return readFileSync(target, "utf8").slice(0, MAX_SNIPPET_BYTES);
      } catch {
        return null;
      }
    });
  const fileSet = new Set(input.scan.files.map((file) => file.path));
  const dirSet = new Set<string>();
  if (input.scan.files.some((file) => !file.path.includes("/"))) dirSet.add(".");
  for (const file of input.scan.files) {
    let dir = file.path.includes("/") ? file.path.slice(0, file.path.lastIndexOf("/")) : "";
    while (dir) {
      dirSet.add(dir);
      const next = dir.includes("/") ? dir.slice(0, dir.lastIndexOf("/")) : "";
      if (!next) break;
      dir = next;
    }
  }
  const structuralByPath = new Map(
    input.scan.files.map((file) => [file.path, { kind: file.kind }]),
  );
  const completeWith =
    (provider: ProviderConfig, phase?: "l0" | "l1" | "facet") =>
    (
      system: string,
      user: string,
      options?: {
        temperature?: number;
        maxTokens?: number;
        signal?: AbortSignal;
        onUsage?: (u: ProviderTokenUsage, model?: string) => void;
        onJsonRepair?: () => void;
      },
    ) =>
      input.complete
        ? input.complete(system, user, options)
        : completeJson(provider, system, user, {
            temperature: options?.temperature ?? input.temperature ?? 0.2,
            maxTokens: options?.maxTokens ?? input.maxTokens ?? 4000,
            signal: options?.signal ?? input.signal,
            json: true,
            phase: "scan",
            // Usage carries the model that actually served (fallback-aware).
            onUsage:
              options?.onUsage ?? ((usage, model) => trackUsage(usage, model ?? provider.model)),
            onJsonRepair: options?.onJsonRepair,
            onRetryWait: input.onRetryWait,
            fallbackModels: phase ? input.fallbackModels?.[phase] : undefined,
          });

  const systemBase = input.rules?.trim() ? `${input.rules.trim()}\n\n` : "";
  // If the user's AGENTS.md rules fix an answer language, responsibilities in
  // the JSON must follow it — otherwise a free/weak model defaults to English
  // for structured fields even when the rules say "always answer in Chinese".
  const rulesText = (input.rules ?? "").toLowerCase();
  const wantsChinese =
    /中文|chinese|cn\b|简体中文/.test(rulesText) &&
    !/english only|用英文|english only/.test(rulesText);
  const languageDirective = wantsChinese
    ? " Write every node's \"responsibility\" (and any free-text field) in 简体中文, per the user's rules — even though the field names stay in English.\n\n"
    : "";
  const systemPrompt = (body: string): string => `${systemBase}${languageDirective}${body}`;

  const runRound = async (
    label: string,
    system: string,
    user: string,
    options: {
      recordFailure?: boolean;
      maxAttempts?: number;
      maxTokens?: number;
      onCall?: () => void;
      onError?: (message: string, callsUsed: number) => void;
      /**
       * Fired when the round's answer was truncated by the output limit.
       * runRound stops immediately (no same-size retry, no failure record);
       * the caller splits the batch and continues, or records the leaf.
       */
      onTruncated?: (message: string) => void;
      /** Routed provider for this round (phase tier). */
      provider?: ProviderConfig;
      phase?: "l0" | "l1" | "facet";
    } = {},
  ): Promise<Record<string, unknown> | null> => {
    let lastError = "";
    // Attempts are a budget of model calls: a JSON-repair call inside
    // completeJson consumes one too, so 3 attempts can never become 6 calls.
    const attemptCap = options.maxAttempts ?? ROUND_ATTEMPTS;
    let callsUsed = 0;
    while (callsUsed < attemptCap) {
      if (input.signal.aborted) return null;
      if (tokensUsed >= tokenBudget) {
        budgetExhausted = true;
        return null;
      }
      // In-flight reservation (H14): parallel facet rounds each checked
      // only settled usage, so 3 calls could overshoot together.
      // Reserve a prompt-size estimate + modest completion allowance;
      // a lone call may still proceed past the estimate (progress
      // guarantee), but concurrent calls queue behind the budget.
      const estimate = Math.ceil((system.length + user.length) / 4) + 1_000;
      if (reservedScanTokens > 0 && tokensUsed + reservedScanTokens + estimate > tokenBudget) {
        budgetExhausted = true;
        return null;
      }
      reservedScanTokens += estimate;
      try {
        return await attemptRound();
      } finally {
        reservedScanTokens = Math.max(0, reservedScanTokens - estimate);
      }
    }
    return null;

    async function attemptRound(): Promise<Record<string, unknown> | null> {
      // Retries re-check the budget: usage from the failed attempt may
      // already have crossed it (H14).
      if (callsUsed > 0 && tokensUsed >= tokenBudget) {
        budgetExhausted = true;
        return null;
      }
      callsUsed += 1;
      modelCalls += 1;
      options.onCall?.();
      const attemptUser =
        callsUsed > 1 && lastError
          ? `${user}\n\nPrevious attempt failed: ${lastError.slice(0, 500)}\nDo not repeat that failure. Return exactly one strict JSON object matching the schema, using only paths/names present in the input.`
          : user;
      try {
        const roundProvider = options.provider ?? input.provider;
        return await completeWith(roundProvider, options.phase)(system, attemptUser, {
          maxTokens: options.maxTokens,
          signal: input.signal,
          onUsage: (usage, model) => trackUsage(usage, model ?? roundProvider.model),
          onJsonRepair: () => {
            callsUsed += 1;
            modelCalls += 1;
            options.onCall?.();
          },
        });
      } catch (error) {
        if (input.signal.aborted) return null;
        lastError = error instanceof Error ? error.message : String(error);
        options.onError?.(lastError, callsUsed);
        if (isTruncationError(error)) {
          options.onTruncated?.(lastError);
          return null;
        }
        if (callsUsed >= attemptCap) {
          if (options.recordFailure !== false) {
            failedRounds.push(label);
            warnings.push(`${label} round failed after ${callsUsed} model call(s): ${lastError}`);
          }
          return null;
        }
        const providerError = error as { retryAfterSeconds?: number };
        const waitMs =
          typeof providerError.retryAfterSeconds === "number"
            ? cappedRetryAfterMs(providerError.retryAfterSeconds)
            : (2 + callsUsed * 2) * 1000;
        if (typeof providerError.retryAfterSeconds === "number" && waitMs > 0) {
          input.onRetryWait?.({
            waitMs,
            status: 429,
            retryAfterSeconds: providerError.retryAfterSeconds,
            capped: waitMs < providerError.retryAfterSeconds * 1000,
          });
        }
        try {
          await sleepWithSignal(waitMs, input.signal);
        } catch {
          return null;
        }
        // Retry within the same reservation (attempts are sequential).
        return attemptRound();
      }
    }
  };

  /**
   * Run many independent per-module / per-entity rounds concurrently (bounded)
   * instead of serially. A free model takes ~10–60s per call, so 30+ serial
   * rounds would take many minutes; a bounded concurrency keeps wall-clock time
   * down while still capping total in-flight requests.
   */
  const CONcurrency = 3;
  const runParallel = async (
    jobs: Array<() => Promise<Record<string, unknown> | null>>,
  ): Promise<Array<Record<string, unknown> | null>> => {
    const results: Array<Record<string, unknown> | null> = [];
    for (let i = 0; i < jobs.length; i += 1) results.push(null);
    let cursor = 0;
    const worker = async (): Promise<void> => {
      while (cursor < jobs.length && !input.signal.aborted) {
        const index = cursor;
        cursor += 1;
        results[index] = await jobs[index]();
      }
    };
    const workers: Array<Promise<void>> = [];
    for (let i = 0; i < Math.min(CONcurrency, jobs.length); i += 1) workers.push(worker());
    await Promise.all(workers);
    return results;
  };

  // Resume state first: committed L0/L1/facets from earlier scans are reused,
  // and a fully-covering committed L0 layer is never re-authored (it used to
  // burn a full L0 round on every retry).
  const existing = (input.existingNodes ?? []).filter((node) => node.metadata?.semantic === true);
  const existingL0 = existing.filter((node) => node.level === "L0");
  const existingL1 = existing.filter((node) => node.level === "L1");
  const existingFacet = existing.filter((node) => node.level === "facet");
  const committedL0PathsEarly = new Set<string>();
  for (const node of existingL0)
    for (const path of modulePaths(node)) committedL0PathsEarly.add(path);
  const l0CoversAllFiles =
    existingL0.length > 0 &&
    input.scan.files.every((file) =>
      [...committedL0PathsEarly].some((prefix) => coversPrefix(prefix, file.path)),
    );

  // Round 1 — L0 logical modules/layers/domains (each may span one or more directories).
  // Resume: a committed L0 layer is never re-authored wholesale. When it
  // covers every file the round is skipped entirely; when only some
  // directories are uncovered (new code, or a partial earlier answer) the
  // round sees ONLY the uncovered layout plus the existing module names.
  const l0UncoveredFiles = input.scan.files.filter(
    (file) => ![...committedL0PathsEarly].some((prefix) => coversPrefix(prefix, file.path)),
  );
  const l0Resume = existingL0.length > 0 && l0UncoveredFiles.length > 0;
  emitProgress({ stage: "l0", current: 0, total: 1 });
  // L0 is the entry of the whole chain: its failure deadlocks everything, so
  // it gets the strongest tolerance. The full LSP fact set is fed to the
  // model first — sliced over multiple messages when one message cannot
  // hold it — and only then is it asked to summarize L0. An unusable answer
  // is retried with the drop diagnostics and a compact layout. There is NO
  // deterministic directory fallback: a directory listing dressed as L0 is
  // meaningless, so without a model L0 the scan honestly blocks here.
  let l0Nodes: ArchNodeDraft[] = [];
  let l0LspSlices = 0;
  let l0InputLevel: L0InputLevel | undefined;
  let l0InputEstimatedTokens: number | undefined;
  let l0ContextWindow: number | undefined;
  let l0ContextWindowAssumed: boolean | undefined;
  const l0RevisionAudit: string[] = [];
  // Hard gate: without a usable model L0, L1/facet rounds must not run at
  // all — downstream calls without L0 are pure waste (the 18-call incident).
  let l0GateBlocked = false;
  let l0Attempts = 0;
  let l0ModelCalls = 0;
  const l0AttemptLog: string[] = [];
  const l0Diag: { current: L0ParseDiagnostics | null } = { current: null };
  let l0LastError = "";
  if (!l0CoversAllFiles && !input.signal.aborted) {
    const onlyPaths = l0Resume ? new Set(l0UncoveredFiles.map((file) => file.path)) : undefined;
    const compactLayout = buildCompactLayoutContext(input.scan, onlyPaths, input.lspFacts);
    const l0System = (extra: string): string =>
      systemPrompt(
        `You design the L0 module layer of a project's architecture — its knowledge structure, whatever the project is made of. Using the directory layout and per-file facts (code: exports/imports/LSP symbols; documents: headings/links/sections), group the project into logical L0 modules, layers, or domains that fit its actual composition: code modules for software, volumes/parts/setting collections for a novel, clause systems for a standard, sections for a proposal. Mixed projects get one structure, not separate ones. A logical L0 module or layer does NOT need to be a single directory — it may span multiple related directories (list all of them in "paths"). Output strict JSON: {"modules":[{"name":"billing","kind":"module|layer|domain","paths":["src/billing","electron/billing"],"responsibility":"one concrete sentence on what this module or layer does for the system","domain":"optional"}]}. Every path in "paths" must be a real directory from the layout, copied exactly (no trailing slash). "modules" must be a non-empty array and every module needs a non-empty "responsibility". Do not restate the name.${
          l0Resume
            ? ` Existing modules already cover the rest of the project: ${existingL0.map((node) => node.name).join(", ")}. The layout below contains ONLY directories no existing module covers — author modules for those only, do not repeat existing modules.`
            : ""
        }${extra}`,
      );
    // L0 output is small but a user-set tiny maxTokens truncates it into
    // invalid JSON; floor it (session already caps at 16000).
    const l0MaxTokens = Math.min(16_000, Math.max(input.maxTokens ?? 4_000, 8_000));
    const targetFiles = l0Resume ? l0UncoveredFiles : input.scan.files;
    const classifyL0Failure = (): string => {
      const diag = l0Diag.current;
      if (budgetExhausted) return "budget-exhausted（预算耗尽）";
      if (!diag) {
        if (/json|parse|truncat|unexpected end/i.test(l0LastError))
          return "invalid-json/truncated（输出非 JSON 或被截断）";
        if (/429|rate limit|circuit/i.test(l0LastError)) return "rate-limited（限流）";
        return `provider-error（模型调用失败：${l0LastError.slice(0, 120)}）`;
      }
      if (diag.rawCount === 0) return `empty-modules（返回空，shape=${diag.shape}）`;
      if (diag.droppedNoRealPath >= diag.rawCount)
        return `paths-filtered（${diag.rawCount} 个模块路径都不在项目目录内）`;
      return `unusable（raw=${diag.rawCount}, 路径过滤=${diag.droppedNoRealPath}, 重复=${diag.droppedDuplicate}）`;
    };
    const tryL0 = async (layout: string, extra: string, maxAttempts: number): Promise<boolean> => {
      l0Attempts += 1;
      const attemptNo = l0Attempts;
      const callsBefore = l0ModelCalls;
      const raw = await runRound("L0", l0System(extra), JSON.stringify({ layout }, null, 2), {
        provider: providerFor("l0"),
        recordFailure: false,
        maxAttempts,
        maxTokens: l0MaxTokens,
        onCall: () => {
          l0ModelCalls += 1;
        },
        onError: (message) => {
          l0LastError = message;
        },
      });
      const calls = l0ModelCalls - callsBefore;
      if (!raw) {
        l0AttemptLog.push(
          `L0 第 ${attemptNo} 次尝试（${calls} 次模型调用）：${classifyL0Failure()}`,
        );
        return false;
      }
      return judgeL0(raw, attemptNo, calls);
    };
    const judgeL0 = (raw: Record<string, unknown>, attemptNo: number, calls: number): boolean => {
      const extracted = extractL0Records(raw);
      const parsed = parseL0Nodes(extracted.records, dirSet);
      l0Diag.current = { ...parsed.diagnostics, shape: extracted.shape };
      // Coverage gate: modules that cover only a sliver of the target files
      // are not a usable L0 either — diagnose and re-ask for the rest.
      const covered = targetFiles.filter((file) =>
        parsed.nodes.some((node) =>
          modulePaths(node).some((prefix) => coversPrefix(prefix, file.path)),
        ),
      ).length;
      const coverage = targetFiles.length === 0 ? 1 : covered / targetFiles.length;
      if (parsed.nodes.length > 0 && coverage < 0.5 && attemptNo < l0MaxAttempts) {
        l0AttemptLog.push(
          `L0 第 ${attemptNo} 次尝试（${calls} 次模型调用）：coverage-insufficient（覆盖不足 ${covered}/${targetFiles.length} 个文件）`,
        );
        l0Nodes = parsed.nodes;
        return false;
      }
      l0Nodes = parsed.nodes;
      l0AttemptLog.push(
        parsed.nodes.length > 0
          ? `L0 第 ${attemptNo} 次尝试（${calls} 次模型调用）：成功，${parsed.nodes.length} 个模块，覆盖 ${covered}/${targetFiles.length} 个文件`
          : `L0 第 ${attemptNo} 次尝试（${calls} 次模型调用）：${classifyL0Failure()}`,
      );
      return l0Nodes.length > 0;
    };
    /**
     * Feed the complete LSP fact set to the model, sliced over multiple
     * messages when needed, then ask for L0 in the final message. Middle
     * slices only ask for a one-line ack/index so output tokens stay tiny.
     * Cost honesty: chat APIs are stateless, every turn re-sends the whole
     * history, so the estimate (history prefixes) is checked against the
     * budget BEFORE feeding starts — over budget means zero calls spent and
     * a resumable stop (raise the budget / retry; the next pass re-feeds
     * from slice 1 because no server-side session exists to resume).
     */
    const tryL0Feed = async (minLevel: L0InputLevel = l0MinLevel): Promise<boolean> => {
      // Full facts first, single message first; degrade level by level only
      // past 60% of the context window, slice only past the coarsest level.
      const plan = planL0Input(input.scan, input.lspFacts, {
        onlyPaths,
        contextWindow: providerFor("l0").contextWindow,
        model: providerFor("l0").model,
        intent: readProjectIntent(input.root),
        systemChars: 2_000,
        minLevel,
      });
      const slices = plan.slices;
      l0LspSlices = slices.length;
      l0InputLevel = plan.level;
      l0InputEstimatedTokens = plan.estimatedTokens;
      l0ContextWindow = plan.contextWindow;
      l0ContextWindowAssumed = plan.contextWindowAssumed;
      const planNote = `L0 输入等级 ${plan.level}（${plan.levelLabel}），预估约 ${plan.estimatedTokens} tokens，上下文上限 ${plan.contextWindow}${plan.contextWindowAssumed ? "（保守假设，未知模型）" : ""}，输入阈值 ${plan.thresholdTokens}（60%），${slices.length > 1 ? `分 ${slices.length} 片喂入` : "单条消息"}`;
      emitProgress({ stage: "l0", current: 0, total: slices.length, detail: planNote });
      l0Attempts += 1;
      const attemptNo = l0Attempts;
      const callsBefore = l0ModelCalls;
      const system = l0System(
        slices.length > 1
          ? ` The project's LSP facts (per-file exports, imports, members, LSP symbols, grouped by directory) will be fed to you in ${slices.length} messages. For each of the first ${slices.length - 1} messages reply with only "ACK k/${slices.length}" plus a one-line index of the directories in that slice — do not summarize yet. In the final message, using ALL slices fed so far, output the L0 JSON.`
          : ` The user message contains the project's LSP facts at detail level ${plan.level} (${plan.levelLabel}), grouped by directory, plus project intent when available. Summarize L0 from them.`,
      );
      const estimate = estimateLspFeedTokens(slices, system.length);
      if (tokensUsed + estimate > tokenBudget) {
        budgetExhausted = true;
        l0LastError = `LSP 喂入预估 ${estimate} tokens（${slices.length} 片，含多轮重发历史），超过本轮预算剩余 ${Math.max(0, tokenBudget - tokensUsed)}`;
        l0AttemptLog.push(
          `L0 第 ${attemptNo} 次尝试（0 次模型调用）：budget-exhausted（${l0LastError}；未开始喂入，调大预算或重试续跑，下次从第 1 片重喂——聊天 API 无状态，无服务端会话可续）`,
        );
        return false;
      }
      const messages: LlmMessage[] = [{ role: "system", content: system }];
      const callTurn = async (
        user: string,
        isFinal: boolean,
      ): Promise<Record<string, unknown> | string> => {
        messages.push({ role: "user", content: user });
        modelCalls += 1;
        l0ModelCalls += 1;
        const options = {
          temperature: input.temperature ?? 0.2,
          maxTokens: isFinal ? l0MaxTokens : 200,
          signal: input.signal,
          onUsage: (usage: ProviderTokenUsage) => trackUsage(usage, providerFor("l0").model),
          onJsonRepair: () => {
            modelCalls += 1;
            l0ModelCalls += 1;
          },
        };
        if (input.completeChat) {
          const text = await input.completeChat(messages, { ...options, json: isFinal });
          return isFinal ? parseJsonObject(text) : text;
        }
        if (input.complete) {
          // Test stub compatibility: same history, flattened to (system,last user).
          const record = await input.complete(system, user, options);
          return isFinal ? record : JSON.stringify(record);
        }
        if (isFinal) {
          return completeChatJson(providerFor("l0"), messages, {
            ...options,
            phase: "scan",
            onRetryWait: input.onRetryWait,
          });
        }
        return completeChat(providerFor("l0"), messages, {
          ...options,
          phase: "scan",
          onRetryWait: input.onRetryWait,
        });
      };
      try {
        for (let i = 0; i < slices.length - 1; i += 1) {
          if (input.signal.aborted) return false;
          if (tokensUsed >= tokenBudget) {
            budgetExhausted = true;
            l0AttemptLog.push(
              `L0 第 ${attemptNo} 次尝试（${l0ModelCalls - callsBefore} 次模型调用）：budget-exhausted（已喂 ${i}/${slices.length} 片后预算耗尽；下次重试从第 1 片重喂）`,
            );
            return false;
          }
          emitProgress({
            stage: "l0",
            current: i,
            total: slices.length,
            detail: `LSP ${i + 1}/${slices.length}`,
          });
          const ack = await callTurn(
            `LSP facts slice ${i + 1}/${slices.length}. Reply only "ACK ${i + 1}/${slices.length}" plus a one-line index of the directories below. Do not summarize yet.\n\n${slices[i]}`,
            false,
          );
          messages.push({
            role: "assistant",
            content: (typeof ack === "string" ? ack : JSON.stringify(ack)).slice(0, 500),
          });
        }
        emitProgress({ stage: "l0", current: slices.length, total: slices.length, detail: "L0" });
        const raw = await callTurn(
          `${slices.length > 1 ? `LSP facts slice ${slices.length}/${slices.length} (final).\n\n${slices[slices.length - 1]}\n\n` : `${slices[0]}\n\n`}Now, using ${slices.length > 1 ? "ALL LSP slices fed above" : "the LSP facts above"}, output the L0 module layer as strict JSON {"modules":[...]}. Every "paths" entry must be a real directory from the facts, copied exactly (no trailing slash); cover every directory; every module needs a non-empty "responsibility".`,
          true,
        );
        const calls = l0ModelCalls - callsBefore;
        l0AttemptLog.push(
          `L0 LSP 喂入：${planNote}；${calls} 次模型调用、喂入预估约 ${estimate} tokens（含多轮重发历史）`,
        );
        if (plan.level > 0) {
          warnings.push(
            `L0 输入已降级：${planNote}。全量事实超出输入阈值才逐级筛细节，完整事实仍按模块喂给 L1。/ L0 input degraded to level ${plan.level}; full facts still feed L1 per module.`,
          );
        }
        return judgeL0(raw as Record<string, unknown>, attemptNo, calls);
      } catch (error) {
        if (input.signal.aborted) return false;
        l0LastError = error instanceof Error ? error.message : String(error);
        l0AttemptLog.push(
          `L0 第 ${attemptNo} 次尝试（${l0ModelCalls - callsBefore} 次模型调用，喂入 ${slices.length} 片）：${classifyL0Failure()}`,
        );
        return false;
      }
    };
    let l0Ok = await tryL0Feed();
    // Truncation/oversize diagnosis: retry once one degradation level down
    // before falling back to the compact-layout retries.
    if (
      !l0Ok &&
      !input.signal.aborted &&
      !budgetExhausted &&
      l0Attempts < l0MaxAttempts &&
      (l0InputLevel ?? 0) < 4 &&
      /invalid-json|truncat|context|too long|too large|length|413/i.test(
        `${classifyL0Failure()} ${l0LastError}`,
      )
    ) {
      l0Ok = await tryL0Feed(((l0InputLevel ?? 0) + 1) as L0InputLevel);
    }
    if (!l0Ok && !input.signal.aborted && !budgetExhausted && l0Attempts < l0MaxAttempts) {
      const diag = l0Diag.current
        ? `Previous answer shape="${l0Diag.current.shape}", raw modules=${l0Diag.current.rawCount}, dropped for paths not in the layout=${l0Diag.current.droppedNoRealPath}, duplicates=${l0Diag.current.droppedDuplicate}.`
        : `Previous attempt failed: ${l0LastError.slice(0, 300)}`;
      l0Ok = await tryL0(
        compactLayout,
        ` ${diag} Diagnosis: ${classifyL0Failure()}. Retry with the compact directory list below (directory + file count + LSP symbols): copy directory paths exactly as listed, cover every directory, return {"modules":[...]} with a responsibility for each.`,
        1,
      );
      while (!l0Ok && !input.signal.aborted && !budgetExhausted && l0Attempts < l0MaxAttempts) {
        l0Ok = await tryL0(
          compactLayout,
          ` ${diag} Final retry: keep it minimal — one module per top-level directory listed below is acceptable. Strict JSON only: {"modules":[{"name":"...","kind":"module","paths":["<exact directory>"],"responsibility":"..."}]}.`,
          1,
        );
      }
      if (l0Ok) {
        warnings.push(
          `L0 首次返回不可用，缩小布局带诊断重试后成功（共尝试 ${l0Attempts} 次）。/ L0 first answer was unusable; compact-layout retry succeeded after ${l0Attempts} attempt(s).`,
        );
      }
    }
    if (!l0Ok && !input.signal.aborted) {
      // No directory fallback: without a model L0 there is no architecture
      // to speak of. Block honestly, queue everything as pending, and let
      // the user retry the description or switch model.
      l0Nodes = [];
      l0GateBlocked = true;
      if (!failedRounds.includes("L0")) failedRounds.push("L0");
      const diag = l0Diag.current
        ? `原始条目 ${l0Diag.current.rawCount} 个（shape=${l0Diag.current.shape}），因路径不在项目目录被过滤 ${l0Diag.current.droppedNoRealPath} 个，重复 ${l0Diag.current.droppedDuplicate} 个`
        : l0LastError
          ? `模型调用失败：${l0LastError.slice(0, 200)}`
          : "模型无返回";
      warnings.push(
        `L0 模型轮次未产出可用模块（尝试 ${l0Attempts} 次；${diag}）。已阻塞后续扫描：没有模型 L0 就不跑 L1/facet，也不生成目录兜底冒充架构；全部文件已进 pending。请点「重试描述」集中重扫 L0，或换一个模型再试。` +
          ` / L0 round produced no usable modules after ${l0Attempts} attempt(s); scan blocked at L0: no L1/facet calls were made and no directory fallback was generated — retry the description to re-author L0, or switch model. Architecture is incomplete.` +
          `\n${l0AttemptLog.join("\n")}\nL0 共 ${l0ModelCalls} 次模型调用（LSP 喂入 ${l0LspSlices} 片）；本轮总调用见完成提示。`,
      );
    } else if (l0Ok && (l0Diag.current?.missingResponsibility ?? 0) > 0) {
      if (!failedRounds.includes("L0")) failedRounds.push("L0");
      warnings.push(
        `L0 有 ${l0Diag.current!.missingResponsibility} 个模块缺少职责说明，已用占位文本保留，架构标记为未完成，可重试补全。/ ${l0Diag.current!.missingResponsibility} L0 module(s) had no responsibility; placeholders kept, architecture incomplete, retry to fill in.`,
      );
    }
  }
  emitProgress({ stage: "l0", current: 1, total: 1 });
  let l1Nodes: ArchNodeDraft[] = [];
  const l1Names = new Set<string>();
  const committedL0Names = new Set<string>();
  const committedL0Paths = new Set<string>();
  for (const node of existingL0) {
    committedL0Names.add(node.name.toLowerCase());
    for (const p of modulePaths(node)) committedL0Paths.add(p);
  }
  // Drop newly-authored L0 that duplicate a committed one (keep the committed).
  l0Nodes = l0Nodes.filter(
    (node) =>
      !committedL0Names.has(node.name.toLowerCase()) &&
      !modulePaths(node).some((p) => committedL0Paths.has(p)),
  );
  l0Nodes = [...existingL0, ...l0Nodes];
  // H13 incremental semantics: existing L1 touching scope files is
  // STALE (re-authored below, replaced on success, kept on failure so
  // a failed batch never deletes the graph). L1 whose files are ALL
  // gone and in scope is ORPHANED: pruned deterministically, no model
  // call can describe a deleted file. Partially-missing entities lose
  // only the missing files.
  const staleL1Names = new Set<string>();
  const orphanedL1Names = new Set<string>();
  l1Nodes = existingL1.filter((node) => {
    if (!scopeFiles) return true;
    const files = entityFiles(node);
    const inScopeFiles = files.filter((file) => scopeFiles.has(file));
    if (inScopeFiles.length === 0) return true;
    const present = files.filter((file) => fileSet.has(file));
    if (present.length === 0) {
      orphanedL1Names.add(node.name);
      return false;
    }
    if (present.length < files.length) {
      node.metadata = { ...node.metadata, files: present };
      if (node.file && !fileSet.has(node.file)) {
        node.file = present[0];
        node.path = present[0];
      }
    }
    staleL1Names.add(node.name);
    return true;
  });
  if (orphanedL1Names.size > 0) {
    warnings.push(
      `Incremental rescan pruned ${orphanedL1Names.size} orphaned entit(ies) whose files are gone: ` +
        `${[...orphanedL1Names].slice(0, 10).join(", ")}.`,
    );
    for (const name of orphanedL1Names) delete attempted.facetEntities[name];
  }
  let facetNodes: ArchNodeDraft[] = existingFacet.filter((node) => {
    if (!scopeFiles) return true;
    const parent = typeof node.metadata?.parent === "string" ? node.metadata.parent : "";
    if (orphanedL1Names.has(parent)) return false;
    // Facet on a deleted scope file: prune; facet of a stale entity is
    // kept until its re-author batch succeeds (then replaced whole).
    if (node.file && scopeFiles.has(node.file) && !fileSet.has(node.file)) return false;
    return true;
  });
  for (const node of l1Nodes) l1Names.add(node.name);
  // Files already covered by a committed L1 entity. A module with some
  // committed L1 but uncovered files is half-finished: it stays pending for
  // just the uncovered files instead of being skipped forever.
  const committedL1Files = new Set<string>();
  for (const node of existingL1) {
    const files = Array.isArray(node.metadata?.files) ? node.metadata.files : [];
    for (const file of files) if (typeof file === "string") committedL1Files.add(file);
    if (node.file) committedL1Files.add(node.file);
  }

  // Incremental commit: after each meaningful progress step (L0 done, each L1
  // module done, facets done) hand the design-built-so-far to the session so it
  // can persist it. An interrupted scan then resumes from the last commit.
  const commitProgress = async (designed: ArchNodeDraft[], complete: boolean): Promise<void> => {
    if (!input.onCommit || designed.length === 0) return;
    const l0Count = designed.filter((node) => node.level === "L0").length;
    const l1Count = designed.filter((node) => node.level === "L1").length;
    const facetCount = designed.filter((node) => node.level === "facet").length;
    const systemId =
      input.scan.nodes.find((node) => node.kind === "system")?.id ?? stableIds.system("project");
    const repaired = repairParents(designed, systemId);
    const partialScan = buildArchitectureScan(input.scan, repaired);
    await input.onCommit({
      scan: partialScan,
      designed: repaired,
      summary: `Architecture designed: ${repaired.length} nodes (${l0Count} L0, ${l1Count} L1, ${facetCount} facets).`,
      complete,
      pending: {
        l1Files: [...new Set(pending.l1Files)],
        facetEntities: [...new Set(pending.facetEntities)],
      },
      attempted: {
        l1Files: { ...attempted.l1Files },
        facetEntities: { ...attempted.facetEntities },
      },
    });
  };
  // Commit as soon as L0 is done, even before L1/facets — including any
  // resumed L1/facet nodes, so this checkpoint never wipes earlier progress.
  await commitProgress([...l0Nodes, ...l1Nodes, ...facetNodes], false);

  // Round 2 — L1 entities, batched BY FILES (≤40 per call) across L0
  // modules using real LSP + file facts. A module larger than one batch is
  // split into several batches — never truncated. Round count scales with
  // project size; the token budget is the only stop, and whatever it leaves
  // behind lands in the pending queue for resume.
  emitProgress({ stage: "l1", current: 0, total: 0 });
  const symbolsByPath = indexLspSymbols(input.lspFacts);
  // A file belongs to exactly one module: the longest-prefix owner.
  // Overlapping modules (src + src/billing) no longer both batch the
  // nested files and double-author them.
  const filesForModule = (module: ArchNodeDraft): string[] =>
    input.scan.files
      .filter((file) => ownerModuleForFile(l0Nodes, file.path) === module)
      .map((file) => file.path);
  // Cross-batch entity file-set de-dup, seeded with committed L1 entities:
  // first claim wins, later entities keep only their unclaimed files.
  const claimedL1Files = new Set<string>();
  const seenL1FileSets = new Set<string>();
  for (const node of l1Nodes) {
    const files = entityFiles(node);
    // Stale entities do not claim their scope files: the re-authored
    // entity must be able to claim them (H13). Non-scope files stay
    // claimed so a batch cannot steal another entity's files.
    const claimed = staleL1Names.has(node.name)
      ? files.filter((file) => !scopeFiles?.has(file))
      : files;
    for (const file of claimed) claimedL1Files.add(file);
    if (!staleL1Names.has(node.name) && files.length > 0) seenL1FileSets.add(fileSetKey(files));
  }
  /** Retire stale entities whose scope files a fresh entity claimed. */
  const retireStaleClaimedBy = (claimedFiles: readonly string[]): void => {
    if (staleL1Names.size === 0) return;
    const claimedSet = new Set(claimedFiles);
    l1Nodes = l1Nodes.filter((node) => {
      if (!staleL1Names.has(node.name)) return true;
      const files = entityFiles(node);
      const remaining = files.filter((file) => !claimedSet.has(file));
      if (remaining.length === files.length) return true;
      if (remaining.length === 0) {
        staleL1Names.delete(node.name);
        l1Names.delete(node.name);
        return false;
      }
      node.metadata = { ...node.metadata, files: remaining };
      if (node.file && claimedSet.has(node.file)) {
        node.file = remaining[0];
        node.path = remaining[0];
      }
      return true;
    });
  };
  const ingestL1 = (
    raw: Record<string, unknown> | null,
    fallbackModule: ArchNodeDraft | null,
  ): number => {
    const parsed = parseDesignNodes(
      asArray(raw?.entities),
      "L1",
      fileSet,
      dirSet,
      structuralByPath,
    );
    let added = 0;
    for (const node of parsed) {
      const staleSameName = staleL1Names.has(node.name)
        ? l1Nodes.find((entry) => entry.name === node.name)
        : undefined;
      if (l1Names.has(node.name) && !staleSameName) continue;
      const ownFiles = staleSameName ? new Set(entityFiles(staleSameName)) : new Set<string>();
      const unclaimed = entityFiles(node).filter(
        (file) => !claimedL1Files.has(file) || ownFiles.has(file),
      );
      if (unclaimed.length === 0) continue;
      if (!staleSameName && seenL1FileSets.has(fileSetKey(unclaimed))) continue;
      seenL1FileSets.add(fileSetKey(unclaimed));
      for (const file of unclaimed) claimedL1Files.add(file);
      node.metadata.files = unclaimed;
      node.path = unclaimed[0];
      node.file = unclaimed[0];
      if (!node.metadata.module && fallbackModule) node.metadata.module = fallbackModule.name;
      if (staleSameName) {
        // Replace the stale entity in place (keep its id so WAL diffs
        // read as an update, not remove+add).
        const index = l1Nodes.indexOf(staleSameName);
        l1Nodes[index] = { ...node, id: staleSameName.id, parentId: staleSameName.parentId };
        staleL1Names.delete(node.name);
      } else {
        l1Nodes.push(node);
        l1Names.add(node.name);
        retireStaleClaimedBy(unclaimed);
      }
      added += 1;
    }
    return added;
  };
  const uncoveredFilesForModule = (module: ArchNodeDraft): string[] =>
    filesForModule(module).filter(
      (path) =>
        // Scope files re-author even when covered/attempted (H13).
        scopeFiles?.has(path) || (!committedL1Files.has(path) && !l1Attempted(path)),
    );
  // Incremental scope: batches only cover scope files; uncovered work
  // outside the scope is queued pending so the pass never claims
  // completeness it did not earn.
  const inScope = (path: string): boolean => !scopeFiles || scopeFiles.has(path);

  interface L1Batch {
    modules: ArchNodeDraft[];
    files: string[];
    label: string;
  }
  const l1Batches: L1Batch[] = [];
  if (l0GateBlocked) {
    // Hard gate: zero downstream model calls without a usable model L0.
    for (const file of input.scan.files) {
      if (
        scopeFiles?.has(file.path) ||
        (!committedL1Files.has(file.path) && !l1Attempted(file.path))
      )
        pending.l1Files.push(file.path);
    }
    warnings.push(
      `L0 硬门已阻塞：本轮共 ${modelCalls} 次模型调用（全部花在 L0），L1/facet 调用 0 次。待 L0 成功后从 pending 续跑 ${pending.l1Files.length} 个文件。/ L0 gate blocked: ${modelCalls} model call(s) this pass, all on L0; zero L1/facet calls.`,
    );
  }
  for (const module of l0GateBlocked ? [] : l0Nodes) {
    const allUncovered = uncoveredFilesForModule(module);
    if (scopeFiles) {
      pending.l1Files.push(...allUncovered.filter((path) => !inScope(path)));
    }
    const uncovered = allUncovered.filter(inScope);
    for (let i = 0; i < uncovered.length; i += L1_BATCH_FILES) {
      l1Batches.push({
        modules: [module],
        files: uncovered.slice(i, i + L1_BATCH_FILES),
        label: module.name,
      });
    }
  }
  // Ungrouped files: real files with no longest-prefix L0 owner.
  const ungroupedAll = (l0GateBlocked ? [] : input.scan.files)
    .filter(
      (file) =>
        (scopeFiles?.has(file.path) ||
          (!committedL1Files.has(file.path) && !l1Attempted(file.path))) &&
        ownerModuleForFile(l0Nodes, file.path) === null,
    )
    .map((file) => file.path);
  if (scopeFiles) pending.l1Files.push(...ungroupedAll.filter((path) => !inScope(path)));
  const ungroupedFiles = ungroupedAll.filter(inScope);
  for (let i = 0; i < ungroupedFiles.length; i += L1_BATCH_FILES) {
    l1Batches.push({
      modules: [],
      files: ungroupedFiles.slice(i, i + L1_BATCH_FILES),
      label: "ungrouped",
    });
  }
  // Merge consecutive small batches (distinct modules) up to the file cap so
  // small projects still finish L1 in one call.
  const mergedBatches: L1Batch[] = [];
  for (const batch of l1Batches) {
    const last = mergedBatches[mergedBatches.length - 1];
    if (
      last &&
      last.files.length + batch.files.length <= L1_BATCH_FILES &&
      batch.modules.every((m) => !last.modules.includes(m))
    ) {
      last.modules.push(...batch.modules);
      last.files.push(...batch.files);
      last.label = [...new Set([...last.label.split(","), batch.label])].join(",");
    } else {
      mergedBatches.push({ ...batch, modules: [...batch.modules], files: [...batch.files] });
    }
  }

  const l1Prompt = systemPrompt(
    `You design the L1 entity layer for the provided L0 modules. Using the files and their facts (code: exports/imports/LSP symbols; documents: headings/links/sections) and any read-only file snippets, identify the semantic L1 units under each L0 module: classes, services, components, hooks, repositories, routes, stores, types, tables for code; documents, chapters, character/setting sheets, clause groups for writing projects. Each entity is one logical unit (which may map to one or multiple files), NOT a raw 1:1 file mirror. For each, choose its kind (component/hook/entity/service/repository/route/store/type/module/function/table/schema/config/document), write one concrete sentence on what it does, list its real file(s), and set "module" to the owning L0 module's "name". Output strict JSON: {"entities":[{"name":"…","kind":"service","responsibility":"…","module":"…","files":["…"]}]}. Use only file paths present in the input. If the full file facts contradict an L0 module (it should split or merge, its responsibility is wrong, a directory belongs elsewhere, or a module is missing), you may revise L0 directly — no user approval is needed during scan. Add "l0Revisions":[{"replaces":["<existing L0 module name>"],"modules":[{"name":"…","kind":"module|layer|domain","paths":["<real directory>"],"responsibility":"…"}],"reason":"what L0 got wrong","evidence":"which files/facts show it"}]. A split replaces one module with several, a merge replaces several with one, an addition uses "replaces":[]. Only revise when the evidence in THIS batch is concrete; omit l0Revisions otherwise. Revisions change architecture description only, never code.`,
  );
  interface L0RevisionProposal {
    replaces: string[];
    modules: Array<Record<string, unknown>>;
    reason: string;
    evidence: string;
    batch: string;
  }
  const l0RevisionProposals: L0RevisionProposal[] = [];
  const runL1Batch = async (batch: L1Batch): Promise<void> => {
    const fileSetBatch = new Set(batch.files);
    const batchFiles = input.scan.files.filter((file) => fileSetBatch.has(file.path));
    // Read-only supplementation: files with no exports/members/LSP facts get
    // a bounded head snippet so the model is not guessing from a filename.
    const snippets: Record<string, string> = {};
    for (const file of batchFiles) {
      if (Object.keys(snippets).length >= MAX_SNIPPET_FILES_PER_BATCH) break;
      const sparse =
        file.exports.length === 0 &&
        file.members.length === 0 &&
        (symbolsByPath.get(file.path) ?? []).length === 0;
      if (!sparse) continue;
      const snippet = readSnippet(file.path);
      if (snippet) snippets[file.path] = snippet;
    }
    let truncatedMessage = "";
    const raw = await runRound(
      `L1/${batch.label}`,
      l1Prompt,
      JSON.stringify(
        {
          // L1/facet rounds are fresh calls — the model does not "remember"
          // the L0 LSP feeding. What carries over is explicit: the authored
          // L0 modules plus a per-module LSP symbol digest, and each batch's
          // own per-file LSP facts below.
          modules: batch.modules.map((module) => ({
            name: module.name,
            kind: module.kind,
            paths: modulePaths(module),
            responsibility: module.responsibility,
            lspSymbols: [
              ...new Set(filesForModule(module).flatMap((path) => symbolsByPath.get(path) ?? [])),
            ].slice(0, 24),
          })),
          files: formatFileFacts(batchFiles, symbolsByPath),
          ...(Object.keys(snippets).length ? { snippets } : {}),
        },
        null,
        2,
      ),
      {
        provider: providerFor("l1"),
        phase: "l1",
        recordFailure: batch.files.length <= 10,
        onTruncated: (message) => {
          truncatedMessage = message;
        },
      },
    );
    if (raw) {
      ingestL1(raw, batch.modules.length === 1 ? batch.modules[0] : null);
      for (const rev of asArray(raw.l0Revisions)) {
        l0RevisionProposals.push({
          replaces: Array.isArray(rev.replaces)
            ? rev.replaces.filter((x): x is string => typeof x === "string")
            : [],
          modules: asArray(rev.modules),
          reason: cleanText(rev.reason, 280),
          evidence: cleanText(rev.evidence, 280),
          batch: batch.label,
        });
      }
      // The batch was answered: every file in it is done, even ones the
      // model claimed no entity for. Recorded so no later pass re-offers them.
      for (const path of batch.files) attempted.l1Files[path] = fileSignature(path);
      return;
    }
    if (input.signal.aborted || budgetExhausted) {
      pending.l1Files.push(...batch.files);
      return;
    }
    if (truncatedMessage) {
      // Output truncation: split and continue smaller right away, down to
      // a single file. A single-file truncation cannot split further —
      // record it and queue the file pending instead of retrying forever.
      if (batch.files.length > 1) {
        warnings.push(
          `L1/${batch.label} 输出被截断（finishReason），${batch.files.length} 个文件拆批续跑。/ L1 batch truncated; splitting ${batch.files.length} file(s) and continuing.`,
        );
        const mid = Math.ceil(batch.files.length / 2);
        await runL1Batch({ ...batch, files: batch.files.slice(0, mid) });
        await runL1Batch({ ...batch, files: batch.files.slice(mid) });
        return;
      }
      failedRounds.push(`L1/${batch.label}`);
      warnings.push(`L1/${batch.label} 单文件输出仍被截断，已进 pending：${truncatedMessage}`);
      pending.l1Files.push(...batch.files);
      return;
    }
    // Failure: split the batch and retry smaller (with failure context in
    // each sub-round) instead of re-sending the identical prompt.
    if (batch.files.length > 10) {
      const mid = Math.ceil(batch.files.length / 2);
      await runL1Batch({ ...batch, files: batch.files.slice(0, mid) });
      await runL1Batch({ ...batch, files: batch.files.slice(mid) });
      return;
    }
    pending.l1Files.push(...batch.files);
  };
  emitProgress({ stage: "l1", current: 0, total: mergedBatches.length });
  for (const [batchIndex, batch] of mergedBatches.entries()) {
    if (input.signal.aborted || budgetExhausted) {
      pending.l1Files.push(...batch.files);
      continue;
    }
    emitProgress({
      stage: "l1",
      current: batchIndex,
      total: mergedBatches.length,
      detail: batch.label,
    });
    await runL1Batch(batch);
    emitProgress({
      stage: "l1",
      current: batchIndex + 1,
      total: mergedBatches.length,
      detail: batch.label,
    });
    await commitProgress([...l0Nodes, ...l1Nodes, ...facetNodes], false);
  }

  // L1 → L0 revision channel: proposals from every batch are merged and
  // applied ONCE here (never mid-batch, so batches cannot flip-flop L0
  // under each other). No user approval: scan is description-only. Each
  // existing module may be revised at most once per pass; conflicting or
  // invalid proposals are skipped with a warning and the original L0 kept.
  // A revision must not reduce file coverage. Applied revisions are
  // audited in warnings, the result, and the new nodes' metadata (which
  // lands in the WAL snapshot with the design).
  if (!l0GateBlocked && l0RevisionProposals.length > 0) {
    const coveredCount = (mods: ArchNodeDraft[]): number =>
      input.scan.files.filter((file) =>
        mods.some((m) => modulePaths(m).some((prefix) => coversPrefix(prefix, file.path))),
      ).length;
    const revisedNames = new Set<string>();
    const seenProposals = new Set<string>();
    for (const proposal of l0RevisionProposals) {
      const key = JSON.stringify([proposal.replaces, proposal.modules]);
      if (seenProposals.has(key)) continue;
      seenProposals.add(key);
      const replacesLower = proposal.replaces.map((n) => n.toLowerCase());
      const skip = (why: string): void => {
        warnings.push(
          `L1 回修 L0 提议未应用（批次 ${proposal.batch}，replaces=${proposal.replaces.join(",") || "∅"}）：${why}，保留原 L0。/ L1→L0 revision skipped: ${why}; original L0 kept.`,
        );
      };
      if (replacesLower.some((n) => revisedNames.has(n))) {
        skip("与本轮已应用的回修冲突（每模块每轮只回修一次）");
        continue;
      }
      const targets = l0Nodes.filter((m) => replacesLower.includes(m.name.toLowerCase()));
      if (targets.length !== proposal.replaces.length) {
        skip("replaces 含不存在的 L0 模块");
        continue;
      }
      if (proposal.modules.length > 8) {
        skip("单次回修模块数超过 8");
        continue;
      }
      const parsed = parseL0Nodes(proposal.modules, dirSet);
      if (
        parsed.nodes.length !== proposal.modules.length ||
        parsed.diagnostics.missingResponsibility > 0
      ) {
        skip("新模块路径无效或缺职责说明");
        continue;
      }
      const remaining = l0Nodes.filter((m) => !targets.includes(m));
      const remainingNames = new Set(remaining.map((m) => m.name.toLowerCase()));
      if (parsed.nodes.some((m) => remainingNames.has(m.name.toLowerCase()))) {
        skip("新模块名与保留模块重名");
        continue;
      }
      const candidate = [...remaining, ...parsed.nodes];
      if (candidate.length === 0 || coveredCount(candidate) < coveredCount(l0Nodes)) {
        skip("回修后文件覆盖率下降");
        continue;
      }
      for (const node of parsed.nodes) {
        node.metadata = {
          ...node.metadata,
          l0Revision: {
            replaces: proposal.replaces,
            reason: proposal.reason,
            evidence: proposal.evidence,
            batch: proposal.batch,
          },
        };
      }
      // Remap L1 entities that pointed at a replaced module.
      for (const entity of l1Nodes) {
        const mod = entity.metadata?.module;
        if (typeof mod !== "string" || !replacesLower.includes(mod.toLowerCase())) continue;
        const files = Array.isArray(entity.metadata.files)
          ? (entity.metadata.files as string[])
          : [];
        const owner =
          parsed.nodes.find((m) =>
            files.some((f) => modulePaths(m).some((prefix) => coversPrefix(prefix, f))),
          ) ?? parsed.nodes[0];
        if (owner) entity.metadata.module = owner.name;
      }
      l0Nodes = candidate;
      for (const n of replacesLower) revisedNames.add(n);
      const audit = `L1 回修 L0（批次 ${proposal.batch}）：${proposal.replaces.join("+") || "∅"} → ${parsed.nodes.map((m) => m.name).join("+") || "∅"}；原因：${proposal.reason || "未说明"}；证据：${proposal.evidence || "未说明"}`;
      l0RevisionAudit.push(audit);
      warnings.push(`${audit}（模型自动应用，无需审批）`);
    }
    if (l0RevisionAudit.length > 0)
      await commitProgress([...l0Nodes, ...l1Nodes, ...facetNodes], false);
  }

  // Round 3 — facets, batched across L1 entities using LSP symbols & AST
  // members. No entity/node cap discards generated facets: batches the
  // budget cannot reach stay pending by entity name for resume.
  emitProgress({ stage: "facets", current: 0, total: 0 });
  interface FacetEntitySpec {
    name: string;
    kind: string;
    files: string[];
    members: string;
    /** Unique (file, member) count — drives output-budget batching. */
    memberCount: number;
  }
  const facetSpecs: FacetEntitySpec[] = [];
  const entitiesWithFacets = new Set(
    existingFacet
      .map((node) =>
        typeof node.metadata?.parent === "string" ? node.metadata.parent.toLowerCase() : "",
      )
      .filter(Boolean),
  );
  const facetScopeEntityNames = new Set<string>();
  for (const entity of l0GateBlocked ? [] : l1Nodes) {
    const entityFiles = [
      ...new Set([
        ...(Array.isArray(entity.metadata.files) ? (entity.metadata.files as string[]) : []),
        ...(entity.file ? [entity.file] : []),
      ]),
    ];
    const entityInScope =
      Boolean(scopeFiles?.size) && entityFiles.some((file) => scopeFiles!.has(file));
    if (entityInScope) facetScopeEntityNames.add(entity.name.toLowerCase());
    // H13: an entity touching scope files re-authors its facets even
    // though facets already exist (the old skip ran before any
    // signature comparison, so changed symbols never refreshed).
    if (entitiesWithFacets.has(entity.name.toLowerCase()) && !entityInScope) continue;
    const attemptedSig = attempted.facetEntities[entity.name];
    if (
      !entityInScope &&
      attemptedSig !== undefined &&
      attemptedSig === facetSignature(entityFiles)
    )
      continue;
    if (scopeFiles && !entityInScope) {
      pending.facetEntities.push(entity.name);
      continue;
    }
    const metaFiles = Array.isArray(entity.metadata.files)
      ? (entity.metadata.files as string[])
      : [];
    const files = [...new Set([...metaFiles, ...(entity.file ? [entity.file] : [])])];
    if (files.length === 0) continue;
    const present = new Set(files);
    const memberKeys = new Set<string>();
    const members = input.scan.files
      .filter((file) => present.has(file.path))
      .map((file) => {
        const astMembers = file.members.slice(0, MAX_MEMBERS_PER_FILE);
        const ast = astMembers.map((m) => `${m.name}:${m.kind}`);
        const lsp = symbolsByPath.get(file.path) ?? [];
        for (const m of astMembers) memberKeys.add(`${file.path}|${m.name.toLowerCase()}`);
        for (const sym of lsp)
          memberKeys.add(`${file.path}|${sym.replace(/\s*\(.*\)$/, "").toLowerCase()}`);
        if (ast.length === 0 && lsp.length === 0) return "";
        return `${file.path} -> members: ${ast.join(", ") || "none"}${lsp.length ? ` | lsp: ${lsp.join(", ")}` : ""}`;
      })
      .filter(Boolean)
      .join("\n");
    if (!members) continue;
    facetSpecs.push({
      name: entity.name,
      kind: entity.kind,
      files,
      members,
      memberCount: memberKeys.size,
    });
  }
  // Split by estimated output budget (maxTokens), not a fixed entity
  // count: member-heavy entities get smaller batches, member-light ones
  // pack denser, and no batch plans an answer that cannot fit.
  const facetBatches = planFacetBatches(facetSpecs, facetOutputBudget(input.maxTokens));
  let facetBatchesDone = 0;
  let facetBatchesTotal = facetBatches.length;
  emitProgress({ stage: "facets", current: 0, total: facetBatchesTotal });
  // (file, member) identity across all batches, seeded with existing facets.
  const knownFacetKeys = new Set(
    facetNodes
      .filter((node) => {
        const parent =
          typeof node.metadata?.parent === "string" ? node.metadata.parent.toLowerCase() : "";
        return !facetScopeEntityNames.has(parent) && !(node.file && scopeFiles?.has(node.file));
      })
      .map((node) =>
        facetDedupKey(
          node.file || node.path,
          node.name,
          typeof node.metadata?.parent === "string" ? node.metadata.parent : "",
        ),
      ),
  );
  const runFacetBatch = async (batch: FacetEntitySpec[]): Promise<void> => {
    if (input.signal.aborted || budgetExhausted) {
      pending.facetEntities.push(...batch.map((item) => item.name));
      return;
    }
    const label = `facets/${batch.map((item) => item.name).join(",")}`;
    const facetPrompt = systemPrompt(
      `You design facets: the key members (methods/fields/properties for code, sections for documents) for each L1 entity listed. For each member present in the entity's LSP/AST members or document sections, write one concrete sentence on what it does and set "parent" to the exact L1 entity "name". Output strict JSON: {"facets":[{"parent":"…","name":"…","kind":"method|field|property|section","file":"…","responsibility":"…"}]}. Only use members present in the input.`,
    );
    let truncatedMessage = "";
    let lastError = "";
    const raw = await runRound(
      label,
      facetPrompt,
      JSON.stringify(
        { entities: batch.map(({ memberCount: _memberCount, ...spec }) => spec) },
        null,
        2,
      ),
      {
        provider: providerFor("facet"),
        phase: "facet",
        recordFailure: false,
        onTruncated: (message) => {
          truncatedMessage = message;
        },
        onError: (message) => {
          lastError = message;
        },
      },
    );
    if (!raw) {
      if (input.signal.aborted || budgetExhausted) {
        pending.facetEntities.push(...batch.map((item) => item.name));
        return;
      }
      if (truncatedMessage && batch.length > 1) {
        // Output truncation: split the entity batch and continue smaller.
        warnings.push(
          `${label} 输出被截断（finishReason），${batch.length} 个实体拆批续跑。/ Facet batch truncated; splitting ${batch.length} entit(ies) and continuing.`,
        );
        facetBatchesTotal += 1;
        const mid = Math.ceil(batch.length / 2);
        await runFacetBatch(batch.slice(0, mid));
        await runFacetBatch(batch.slice(mid));
        return;
      }
      failedRounds.push(label);
      warnings.push(
        truncatedMessage
          ? `${label} 单实体输出仍被截断，已进 pending：${truncatedMessage}`
          : `${label} round failed: ${lastError}`,
      );
      pending.facetEntities.push(...batch.map((item) => item.name));
      return;
    }
    // Successful re-author replaces the entity's old facets whole
    // (H13): vanished symbols' facets must not linger beside new ones.
    const batchNames = new Set(batch.map((item) => item.name.toLowerCase()));
    facetNodes = facetNodes.filter((node) => {
      const parent =
        typeof node.metadata?.parent === "string" ? node.metadata.parent.toLowerCase() : "";
      return !batchNames.has(parent);
    });
    for (const node of parseDesignNodes(
      asArray(raw.facets),
      "facet",
      fileSet,
      dirSet,
      structuralByPath,
      l1Names,
    )) {
      const key = facetDedupKey(
        node.file || node.path,
        node.name,
        typeof node.metadata?.parent === "string" ? node.metadata.parent : "",
      );
      if (knownFacetKeys.has(key)) continue;
      knownFacetKeys.add(key);
      facetNodes.push(node);
    }
    for (const item of batch) attempted.facetEntities[item.name] = facetSignature(item.files);
    facetBatchesDone += 1;
    // Checkpoint after each facet batch: a crash/close mid-facets must
    // not lose the facet progress already paid for.
    await commitProgress([...l0Nodes, ...l1Nodes, ...facetNodes], false);
    emitProgress({
      stage: "facets",
      current: facetBatchesDone,
      total: facetBatchesTotal,
      detail: batch.map((item) => item.name).join(", "),
    });
  };
  const facetJobs = facetBatches.map((batch) => async (): Promise<null> => {
    await runFacetBatch(batch);
    return null;
  });
  await runParallel(facetJobs);

  // Complete means: not cancelled, an L0 layer exists, every round that ran
  // succeeded, and no cap cut remaining work. Anything else is partial and
  // keeps a retry entry instead of masquerading as finished.
  // H13 completeness gate: every existing scope file must have been
  // answered by an L1 batch this pass (attempted record). Anything
  // else is pending — never report complete over unprocessed drift.
  if (scopeFiles && !l0GateBlocked) {
    for (const file of scopeFiles) {
      if (!fileSet.has(file)) continue; // deleted: orphan prune handled it
      if (attempted.l1Files[file] === undefined && !pending.l1Files.includes(file)) {
        pending.l1Files.push(file);
      }
    }
    if (pending.l1Files.some((file) => scopeFiles.has(file))) {
      warnings.push(
        "Incremental rescan incomplete: some drift-scope files were not re-authored " +
          "this pass and remain pending; the architecture is not yet in sync.",
      );
    }
  }
  pending.l1Files = [...new Set(pending.l1Files)];
  pending.facetEntities = [...new Set(pending.facetEntities)];
  if (budgetExhausted) {
    warnings.push(
      `Scan token budget exhausted (${tokensUsed}/${tokenBudget} tokens used). ` +
        `Remaining: ${pending.l1Files.length} file(s) without L1 description, ` +
        `${pending.facetEntities.length} entit(ies) without facets. ` +
        `Progress is checkpointed; retry resumes from here with a fresh budget.`,
    );
  }
  const designComplete =
    !input.signal.aborted &&
    l0Nodes.length > 0 &&
    failedRounds.length === 0 &&
    pending.l1Files.length === 0 &&
    pending.facetEntities.length === 0 &&
    !budgetExhausted;
  const truncated =
    !designComplete && (pending.l1Files.length > 0 || pending.facetEntities.length > 0);

  const designed = [...l0Nodes, ...l1Nodes, ...facetNodes];
  if (designed.length === 0) {
    await commitProgress([], false);
    return {
      scan: input.scan,
      designed: [],
      warnings: [...warnings, "Architecture design produced no usable nodes in any round."],
      applied: false,
      complete: false,
      failedRounds,
      truncated,
      pending,
      attempted,
      budgetExhausted,
      l0LspSlices,
      l0InputLevel,
      l0InputLevelLabel: l0InputLevel !== undefined ? L0_LEVEL_LABELS[l0InputLevel] : undefined,
      l0InputEstimatedTokens,
      l0ContextWindow,
      l0ContextWindowAssumed,
      l0AttemptLog,
      l0Revisions: l0RevisionAudit,
      modelCalls,
      tokensUsed,
      tokenBudget,
      summary: "Architecture design produced no usable design.",
    };
  }

  const systemNode = input.scan.nodes.find((node) => node.kind === "system");
  const systemId = systemNode?.id ?? stableIds.system("project");
  const repaired = repairParents(designed, systemId);
  const scan = buildArchitectureScan(input.scan, repaired);
  emitProgress({ stage: "done", current: repaired.length, total: repaired.length });
  // Final commit; `complete` follows the round-failure/truncation verdict.
  await commitProgress(repaired, designComplete);
  return {
    scan,
    designed: repaired,
    warnings,
    applied: true,
    complete: designComplete,
    failedRounds,
    truncated,
    pending,
    attempted,
    budgetExhausted,
    l0LspSlices,
    l0InputLevel,
    l0InputLevelLabel: l0InputLevel !== undefined ? L0_LEVEL_LABELS[l0InputLevel] : undefined,
    l0InputEstimatedTokens,
    l0ContextWindow,
    l0ContextWindowAssumed,
    l0AttemptLog,
    l0Revisions: l0RevisionAudit,
    modelCalls,
    tokensUsed,
    tokenBudget,
    summary: `Architecture designed: ${repaired.length} nodes (${l0Nodes.length} L0, ${l1Nodes.length} L1, ${facetNodes.length} facets).`,
  };
}
