/**
 * Concurrency governance for one project session (mid-change 14) plus the
 * shared cancellation primitives (mid-change 17).
 *
 * A session used to hold a single `abortController` slot that every entry
 * point overwrote: starting a scan during an implementation stole the stop
 * button's target, the scan finishing nulled the slot and made the running
 * implementation uncancellable, and the scan's fresh proposal replaced
 * `this.proposal` under the workers. The registry below replaces that slot:
 * exactly one operation owns the session at a time, each operation carries
 * its own AbortController, and a conflicting entry point is refused instead
 * of overwriting the running operation's state.
 */

export type OperationKind =
  | "planning"
  | "readonly"
  | "scan"
  | "retry-semantic"
  | "merge"
  | "implement"
  | "reaccept"
  | "undo"
  | "recall"
  | "approve"
  | "reject";

export interface OperationHandle {
  readonly kind: OperationKind;
  readonly controller: AbortController;
  readonly signal: AbortSignal;
  /** True once cancellation has been requested for this operation. */
  readonly cancelling: boolean;
  /** Release the registry slot. Idempotent; a stale handle never frees a newer operation. */
  release: () => void;
}

interface ActiveOperation {
  kind: OperationKind;
  controller: AbortController;
  cancelling: boolean;
}

/**
 * One-operation-at-a-time registry. `tryAcquire` returns null when another
 * operation already owns the session — the caller turns that into an
 * actionable refusal naming the running operation. Nested acquisition is
 * only possible by explicitly passing the owning handle (`within`), for
 * internal follow-ups such as undo's rescan; the nested handle shares the
 * owner's controller and its release is a no-op.
 */
export class OperationRegistry {
  private active: ActiveOperation | null = null;

  get current(): { kind: OperationKind; cancelling: boolean } | null {
    return this.active ? { kind: this.active.kind, cancelling: this.active.cancelling } : null;
  }

  get busy(): boolean {
    return this.active !== null;
  }

  tryAcquire(kind: OperationKind, within?: OperationHandle): OperationHandle | null {
    if (this.active) {
      if (within && within.controller === this.active.controller) {
        return this.handleFor(this.active, false);
      }
      return null;
    }
    const operation: ActiveOperation = {
      kind,
      controller: new AbortController(),
      cancelling: false,
    };
    this.active = operation;
    return this.handleFor(operation, true);
  }

  private handleFor(operation: ActiveOperation, owner: boolean): OperationHandle {
    let released = false;
    return {
      kind: operation.kind,
      controller: operation.controller,
      signal: operation.controller.signal,
      get cancelling() {
        return operation.cancelling;
      },
      release: () => {
        if (released || !owner) return;
        released = true;
        // Only the owning handle frees the slot, and only while it is still
        // the registered operation: a late release must never clear a newer
        // operation that acquired the slot after this one finished.
        if (this.active === operation) this.active = null;
      },
    };
  }

  /**
   * Request cancellation of the running operation. Returns "requested" for
   * the first stop press, "already-cancelling" for repeats (so the UI can
   * show a cancelling state instead of stacking toasts), and "idle" when
   * nothing is running. The slot stays occupied until the operation itself
   * settles and releases it — cancelling never makes the session look free
   * while teardown is still in flight.
   */
  cancelCurrent(): "requested" | "already-cancelling" | "idle" {
    if (!this.active) return "idle";
    if (this.active.cancelling) return "already-cancelling";
    this.active.cancelling = true;
    this.active.controller.abort();
    return "requested";
  }
}

/** True for DOMException/Error abort shapes produced by AbortSignal plumbing. */
export function isAbortError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    ((error as { name?: unknown }).name === "AbortError" ||
      (error as { code?: unknown }).code === "ABORT_ERR")
  );
}

/**
 * Sleep that wakes immediately when `signal` aborts, rejecting with an
 * AbortError. Backoff waits (arch-agent rounds, provider retries) must not
 * keep a cancelled operation alive for the full delay.
 */
export function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const timer = setTimeout(
      () => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      },
      Math.max(0, ms),
    );
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(abortError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function abortError(message = "Operation cancelled"): Error {
  const error = new Error(message);
  error.name = "AbortError";
  return error;
}

/** Throw the standard abort error when the operation has been cancelled. */
export function throwIfAborted(signal: AbortSignal | undefined, message?: string): void {
  if (signal?.aborted) throw abortError(message);
}
