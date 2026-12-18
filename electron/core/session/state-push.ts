/**
 * Coalescing for high-frequency progress state pushes (big-change 19, the
 * safe slice of "IPC state incremental sharding").
 *
 * Every state event carries the full AppState (snapshot + proposal + all
 * chat messages), so pushing one per progress tick — eko worker onProgress,
 * architecture-design onProgress, per-step updates — serializes the whole
 * state over IPC and re-renders the renderer for a label change. Progress
 * is transient: nobody needs every intermediate label, only a recent one
 * and the final state.
 *
 * Semantics, deliberately conservative so no existing behavior changes:
 * - `request(key)` is leading+trailing throttled: the first request after
 *   a quiet interval emits immediately; bursts inside the interval collapse
 *   into one trailing emit carrying the latest state.
 * - A request whose key matches the last emitted key is dropped outright
 *   (same progress label repeated = nothing new to paint; any other state
 *   change still goes through `flushNow`).
 * - `flushNow()` — used by every non-progress emitState — emits immediately
 *   and cancels any pending trailing emit, so terminal/structural states
 *   (proposal ready, phase idle/error, messages added) are never delayed
 *   or reordered behind a stale progress push.
 */
export interface StatePushTimers {
  now: () => number;
  setTimer: (callback: () => void, ms: number) => unknown;
  clearTimer: (timer: unknown) => void;
}

const defaultTimers: StatePushTimers = {
  now: () => Date.now(),
  setTimer: (callback, ms) => {
    const timer = setTimeout(callback, ms);
    timer.unref?.();
    return timer;
  },
  clearTimer: (timer) => clearTimeout(timer as NodeJS.Timeout),
};

export class StatePushCoalescer {
  private lastEmittedAt = Number.NEGATIVE_INFINITY;
  private lastKey: string | null = null;
  private pendingKey: string | null = null;
  private timer: unknown = null;
  private disposed = false;

  constructor(
    private readonly intervalMs: number,
    private readonly emit: () => void,
    private readonly timers: StatePushTimers = defaultTimers,
  ) {}

  /** Ask for a progress push; may emit now, later (trailing), or never (dedupe). */
  request(key: string): void {
    if (this.disposed) return;
    if (key === this.lastKey && this.timer === null) return;
    const now = this.timers.now();
    const elapsed = now - this.lastEmittedAt;
    if (elapsed >= this.intervalMs && this.timer === null) {
      this.lastKey = key;
      this.lastEmittedAt = now;
      this.emit();
      return;
    }
    this.pendingKey = key;
    if (this.timer === null) {
      this.timer = this.timers.setTimer(
        () => {
          this.timer = null;
          if (this.disposed) return;
          const pending = this.pendingKey;
          this.pendingKey = null;
          if (pending === null || pending === this.lastKey) return;
          this.lastKey = pending;
          this.lastEmittedAt = this.timers.now();
          this.emit();
        },
        Math.max(0, this.intervalMs - elapsed),
      );
    }
  }

  /** Emit immediately, superseding any pending progress push. */
  flushNow(): void {
    if (this.timer !== null) {
      this.timers.clearTimer(this.timer);
      this.timer = null;
    }
    this.pendingKey = null;
    // A structural emit carries whatever the progress label currently is;
    // forget the dedupe key so the next distinct progress still paints,
    // but stamp the clock so a burst right after it still coalesces.
    this.lastKey = null;
    this.lastEmittedAt = this.timers.now();
    this.emit();
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer !== null) {
      this.timers.clearTimer(this.timer);
      this.timer = null;
    }
    this.pendingKey = null;
  }
}
