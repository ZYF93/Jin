import { describe, expect, it } from "vite-plus/test";
import { StatePushCoalescer, type StatePushTimers } from "./state-push";

/** Manual clock + timer queue so throttle behavior is deterministic. */
function harness(intervalMs = 100) {
  let now = 0;
  let nextId = 1;
  const timers = new Map<number, { at: number; callback: () => void }>();
  const fake: StatePushTimers = {
    now: () => now,
    setTimer: (callback, ms) => {
      const id = nextId++;
      timers.set(id, { at: now + ms, callback });
      return id;
    },
    clearTimer: (timer) => {
      timers.delete(timer as number);
    },
  };
  let emits = 0;
  const coalescer = new StatePushCoalescer(
    intervalMs,
    () => {
      emits += 1;
    },
    fake,
  );
  const advance = (ms: number) => {
    now += ms;
    const due = Array.from(timers).filter(([, timer]) => timer.at <= now);
    for (const [id, timer] of due) {
      timers.delete(id);
      timer.callback();
    }
  };
  return { coalescer, advance, emits: () => emits };
}

describe("StatePushCoalescer", () => {
  it("emits the first progress request immediately (leading edge)", () => {
    const { coalescer, emits } = harness();
    coalescer.request("step 1");
    expect(emits()).toBe(1);
  });

  it("collapses a burst inside the interval into one trailing emit", () => {
    const { coalescer, advance, emits } = harness();
    coalescer.request("step 1");
    advance(10);
    coalescer.request("step 2");
    advance(10);
    coalescer.request("step 3");
    advance(10);
    coalescer.request("step 4");
    expect(emits()).toBe(1);
    advance(70);
    expect(emits()).toBe(2);
    // Nothing further is queued after the trailing emit.
    advance(1_000);
    expect(emits()).toBe(2);
  });

  it("drops a repeated progress key with nothing new to paint", () => {
    const { coalescer, advance, emits } = harness();
    coalescer.request("working");
    advance(500);
    coalescer.request("working");
    advance(500);
    expect(emits()).toBe(1);
    coalescer.request("working harder");
    expect(emits()).toBe(2);
  });

  it("flushNow emits immediately and supersedes the pending progress push", () => {
    const { coalescer, advance, emits } = harness();
    coalescer.request("step 1");
    advance(10);
    coalescer.request("step 2");
    coalescer.flushNow();
    expect(emits()).toBe(2);
    advance(1_000);
    expect(emits()).toBe(2);
  });

  it("a burst right after flushNow still coalesces, and the same label repaints after it", () => {
    const { coalescer, advance, emits } = harness();
    coalescer.request("step 1");
    coalescer.flushNow();
    expect(emits()).toBe(2);
    advance(10);
    coalescer.request("step 1");
    expect(emits()).toBe(2);
    advance(100);
    expect(emits()).toBe(3);
  });

  it("dispose drops the pending trailing emit", () => {
    const { coalescer, advance, emits } = harness();
    coalescer.request("step 1");
    advance(10);
    coalescer.request("step 2");
    coalescer.dispose();
    advance(1_000);
    expect(emits()).toBe(1);
    coalescer.request("step 3");
    expect(emits()).toBe(1);
  });
});
