import { describe, expect, it } from "vite-plus/test";
import { OperationRegistry, isAbortError, sleepWithSignal, throwIfAborted } from "./operation";

describe("OperationRegistry (mutual exclusion)", () => {
  it("refuses a conflicting operation without touching the running one", () => {
    const registry = new OperationRegistry();
    const implement = registry.tryAcquire("implement");
    expect(implement).not.toBeNull();

    // A scan during implementation is refused, and the implementation's
    // controller/proposal state is untouched (not aborted, still current).
    expect(registry.tryAcquire("scan")).toBeNull();
    expect(registry.tryAcquire("planning")).toBeNull();
    expect(implement?.signal.aborted).toBe(false);
    expect(registry.current).toEqual({ kind: "implement", cancelling: false });

    implement?.release();
    expect(registry.busy).toBe(false);
    const scan = registry.tryAcquire("scan");
    expect(scan).not.toBeNull();
    scan?.release();
  });

  it("gives each operation its own controller: ending one cannot disarm another", () => {
    const registry = new OperationRegistry();
    const scan = registry.tryAcquire("scan");
    scan?.release();
    const implement = registry.tryAcquire("implement");
    expect(implement?.controller).not.toBe(scan?.controller);

    // The scan finishing (or being cancelled late) must not make the
    // implementation uncancellable or abort it.
    expect(registry.cancelCurrent()).toBe("requested");
    expect(implement?.signal.aborted).toBe(true);
    expect(scan?.signal.aborted).toBe(false);
    implement?.release();
  });

  it("a stale release never frees a newer operation", () => {
    const registry = new OperationRegistry();
    const first = registry.tryAcquire("planning");
    first?.release();
    const second = registry.tryAcquire("implement");
    first?.release();
    expect(registry.current?.kind).toBe("implement");
    expect(registry.tryAcquire("scan")).toBeNull();
    second?.release();
    expect(registry.busy).toBe(false);
  });

  it("nested acquisition only works through the owning handle", () => {
    const registry = new OperationRegistry();
    const undo = registry.tryAcquire("undo");
    const nested = registry.tryAcquire("scan", undo ?? undefined);
    expect(nested).not.toBeNull();
    expect(nested?.controller).toBe(undo?.controller);
    // Nested release is a no-op; the owner still holds the session.
    nested?.release();
    expect(registry.current?.kind).toBe("undo");
    undo?.release();
    expect(registry.busy).toBe(false);
  });

  it("cancel reports requested once, then already-cancelling, and keeps the slot", () => {
    const registry = new OperationRegistry();
    expect(registry.cancelCurrent()).toBe("idle");
    const implement = registry.tryAcquire("implement");
    expect(registry.cancelCurrent()).toBe("requested");
    expect(implement?.cancelling).toBe(true);
    expect(registry.current).toEqual({ kind: "implement", cancelling: true });
    // Repeat Stop presses are distinguishable no-ops, and the slot stays
    // occupied until the operation itself settles and releases it.
    expect(registry.cancelCurrent()).toBe("already-cancelling");
    expect(registry.tryAcquire("scan")).toBeNull();
    implement?.release();
    expect(registry.cancelCurrent()).toBe("idle");
  });
});

describe("sleepWithSignal", () => {
  it("resolves after the delay when not aborted", async () => {
    await expect(sleepWithSignal(5)).resolves.toBeUndefined();
  });

  it("wakes immediately on abort instead of waiting out the backoff", async () => {
    const controller = new AbortController();
    const started = Date.now();
    const sleeping = sleepWithSignal(10_000, controller.signal);
    setTimeout(() => controller.abort(), 10);
    await expect(sleeping).rejects.toSatisfy(isAbortError);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("rejects at once when the signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(sleepWithSignal(10, controller.signal)).rejects.toSatisfy(isAbortError);
    expect(() => throwIfAborted(controller.signal)).toThrow(/cancelled/i);
    expect(() => throwIfAborted(undefined)).not.toThrow();
  });
});
