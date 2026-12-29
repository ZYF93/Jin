import { describe, expect, it } from "vite-plus/test";
import { nextBadgeCount, TaskNotifyTracker } from "./task-notify";

describe("long-task completion notifications", () => {
  it("notifies only long tasks ending unfocused, once", () => {
    const tracker = new TaskNotifyTracker(30_000);
    expect(tracker.observe("implementing", "working", false, 0)).toBeNull();
    expect(tracker.observe("verifying", "checking", false, 20_000)).toBeNull();
    const done = tracker.observe("idle", "done", false, 45_000);
    expect(done).toEqual({ phase: "idle", message: "done", durationMs: 45_000 });
    // No second notification for the same task.
    expect(tracker.observe("idle", "done", false, 46_000)).toBeNull();
  });

  it("never notifies short tasks or focused windows; errors count", () => {
    const short = new TaskNotifyTracker(30_000);
    short.observe("planning", "p", false, 0);
    expect(short.observe("idle", "done", false, 5_000)).toBeNull();

    const focused = new TaskNotifyTracker(30_000);
    focused.observe("planning", "p", true, 0);
    expect(focused.observe("idle", "done", true, 60_000)).toBeNull();

    const failed = new TaskNotifyTracker(30_000);
    failed.observe("implementing", "w", false, 0);
    expect(failed.observe("error", "boom", false, 31_000)?.phase).toBe("error");
  });

  it("badge increments on completion and clears on focus", () => {
    expect(nextBadgeCount(0, "completed")).toBe(1);
    expect(nextBadgeCount(99, "completed")).toBe(99);
    expect(nextBadgeCount(3, "focused")).toBe(0);
  });
});
