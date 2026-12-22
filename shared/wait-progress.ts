/**
 * Unified waiting model (mid-change 18): every long operation reports
 * stage + sub-progress (current/total when known) + start time + whether
 * Stop can cancel it, instead of each surface inventing its own spinner
 * text. The renderer derives elapsed time locally from `startedAt`, so
 * the main process never has to tick once a second just to move a clock.
 */

export type WaitStage =
  | "scan-files"
  | "scan-lsp"
  | "scan-design-l0"
  | "scan-design-l1"
  | "scan-design-facets"
  | "compacting"
  | "planning"
  | "planning-repair"
  | "readonly"
  | "implementing"
  | "project-checks"
  | "repair"
  | "acceptance"
  | "verifying"
  | "retry-wait"
  | "working";

export interface WaitProgress {
  stage: WaitStage;
  /** Localized stage/sub-step label, ready to render. */
  label: string;
  /** Optional detail line (worker name, script name, batch members…). */
  detail?: string;
  /** Sub-progress numerator (batch x, step x, script x) when known. */
  current?: number;
  /** Sub-progress denominator (batch y, step budget, script count). */
  total?: number;
  /** Epoch ms when the owning operation started; elapsed derives from it. */
  startedAt: number;
  /** True while the Stop button can cancel this operation. */
  cancellable: boolean;
}

/** Build a progress record, clamping sub-progress into a sane range. */
export function makeWaitProgress(
  input: Omit<WaitProgress, "current" | "total"> & { current?: number; total?: number },
): WaitProgress {
  const total =
    input.total !== undefined && Number.isFinite(input.total) && input.total > 0
      ? Math.floor(input.total)
      : undefined;
  const current =
    input.current !== undefined && Number.isFinite(input.current)
      ? Math.max(0, Math.min(total ?? Number.MAX_SAFE_INTEGER, Math.floor(input.current)))
      : undefined;
  return {
    stage: input.stage,
    label: input.label,
    ...(input.detail ? { detail: input.detail } : {}),
    ...(current !== undefined ? { current } : {}),
    ...(total !== undefined ? { total } : {}),
    startedAt: input.startedAt,
    cancellable: input.cancellable,
  };
}

/**
 * Advance an operation's progress without resetting its clock: the elapsed
 * timer belongs to the operation, not to the sub-step, so stage changes
 * keep the original `startedAt`.
 */
export function advanceWaitProgress(
  previous: WaitProgress | null | undefined,
  next: Omit<WaitProgress, "startedAt"> & { startedAt?: number },
  now = Date.now(),
): WaitProgress {
  return makeWaitProgress({
    ...next,
    startedAt: previous?.startedAt ?? next.startedAt ?? now,
  });
}

/** 0–100 completion when sub-progress is known, else null (indeterminate). */
export function waitProgressPercent(progress: WaitProgress | null | undefined): number | null {
  if (!progress || progress.total === undefined || progress.current === undefined) return null;
  if (progress.total <= 0) return null;
  return Math.max(0, Math.min(100, Math.round((progress.current / progress.total) * 100)));
}

/** `m:ss` under an hour, `h:mm:ss` above it. Negative/NaN read as 0:00. */
export function formatElapsed(elapsedMs: number): string {
  const totalSeconds = Number.isFinite(elapsedMs) ? Math.max(0, Math.floor(elapsedMs / 1000)) : 0;
  const seconds = totalSeconds % 60;
  const minutes = Math.floor(totalSeconds / 60) % 60;
  const hours = Math.floor(totalSeconds / 3600);
  const ss = String(seconds).padStart(2, "0");
  if (hours > 0) return `${hours}:${String(minutes).padStart(2, "0")}:${ss}`;
  return `${minutes}:${ss}`;
}

export function elapsedLabel(progress: WaitProgress, now = Date.now()): string {
  return formatElapsed(now - progress.startedAt);
}

/**
 * One worker's slice of the streamed implementation text. Parallel workers
 * each own a section so their drafts never overwrite each other in a single
 * shared buffer (the old ekoContent/ekoThinking pair flickered between
 * workers); the combined view labels each section with its worker.
 */
export interface WorkerStreamSection {
  id: string;
  label: string;
  content: string;
  reasoning: string;
}

export function upsertWorkerSection(
  sections: readonly WorkerStreamSection[],
  id: string,
  label: string,
  patch: { content?: string; reasoning?: string },
): WorkerStreamSection[] {
  const index = sections.findIndex((section) => section.id === id);
  if (index < 0) {
    return [
      ...sections,
      { id, label, content: patch.content ?? "", reasoning: patch.reasoning ?? "" },
    ];
  }
  const next = [...sections];
  const current = next[index] as WorkerStreamSection;
  next[index] = {
    ...current,
    label,
    content: patch.content ?? current.content,
    reasoning: patch.reasoning ?? current.reasoning,
  };
  return next;
}

/**
 * Combined draft text for display and for failure/stop retention. A single
 * worker renders bare (no header noise); multiple workers are labelled so
 * the reader can tell whose draft is whose.
 */
export function renderWorkerSections(
  sections: readonly WorkerStreamSection[],
  field: "content" | "reasoning" = "content",
): string {
  const filled = sections.filter((section) => section[field].trim());
  if (filled.length === 0) return "";
  if (sections.length <= 1) return filled[0]?.[field] ?? "";
  return filled.map((section) => `\n${section[field]}`).join("\n\n");
}
