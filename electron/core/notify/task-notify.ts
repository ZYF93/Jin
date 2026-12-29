/**
 * Long-task completion notifications (A batch item 18).
 *
 * Pure transition tracker: main feeds it every agent phase it observes
 * per window; it decides when a task that ran long enough finishes and
 * the user is not looking at the window, so main can raise a system
 * Notification and bump the Dock/taskbar badge. Short tasks never
 * notify (the user is presumably still watching), focused windows
 * never notify, and each task notifies at most once.
 */

export type AgentPhaseLike =
  | "idle"
  | "planning"
  | "answering"
  | "implementing"
  | "verifying"
  | "error";

export interface TaskCompletion {
  /** Phase the task ended in ("idle" = finished, "error" = failed). */
  phase: "idle" | "error";
  message: string;
  durationMs: number;
}

export const LONG_TASK_MIN_MS = 30_000;

const WORKING: ReadonlySet<string> = new Set([
  "planning",
  "answering",
  "implementing",
  "verifying",
]);

export class TaskNotifyTracker {
  private startedAt: number | null = null;
  private readonly minMs: number;

  constructor(minMs: number = LONG_TASK_MIN_MS) {
    this.minMs = minMs;
  }

  /**
   * Observe a phase. Returns a completion to notify about when a long
   * working stretch ends in idle/error while `focused` is false.
   */
  observe(
    phase: AgentPhaseLike,
    message: string,
    focused: boolean,
    now: number = Date.now(),
  ): TaskCompletion | null {
    if (WORKING.has(phase)) {
      if (this.startedAt === null) this.startedAt = now;
      return null;
    }
    if (this.startedAt === null) return null;
    const durationMs = now - this.startedAt;
    this.startedAt = null;
    if (focused || durationMs < this.minMs) return null;
    return { phase: phase === "error" ? "error" : "idle", message, durationMs };
  }

  /** Forget any in-flight task (window/project closed). */
  reset(): void {
    this.startedAt = null;
  }
}

/** Badge count after a completion / after the user looks at the app. */
export function nextBadgeCount(current: number, event: "completed" | "focused"): number {
  if (event === "focused") return 0;
  return Math.min(99, Math.max(0, current) + 1);
}
