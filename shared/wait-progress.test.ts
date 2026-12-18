import { describe, expect, it } from "vite-plus/test";
import {
  advanceWaitProgress,
  formatElapsed,
  makeWaitProgress,
  renderWorkerSections,
  upsertWorkerSection,
  waitProgressPercent,
} from "./wait-progress";

describe("wait progress model", () => {
  it("clamps sub-progress and derives percent", () => {
    const progress = makeWaitProgress({
      stage: "scan-design-l1",
      label: "batch",
      current: 9,
      total: 4,
      startedAt: 1000,
      cancellable: true,
    });
    expect(progress.current).toBe(4);
    expect(waitProgressPercent(progress)).toBe(100);
    expect(
      waitProgressPercent(
        makeWaitProgress({ stage: "planning", label: "x", startedAt: 0, cancellable: true }),
      ),
    ).toBeNull();
  });

  it("advancing a sub-step keeps the operation clock", () => {
    const first = makeWaitProgress({
      stage: "implementing",
      label: "step 1/32",
      current: 1,
      total: 32,
      startedAt: 5000,
      cancellable: true,
    });
    const next = advanceWaitProgress(
      first,
      { stage: "acceptance", label: "acceptance", cancellable: true },
      99000,
    );
    expect(next.startedAt).toBe(5000);
    expect(next.stage).toBe("acceptance");
  });

  it("formats elapsed time", () => {
    expect(formatElapsed(0)).toBe("0:00");
    expect(formatElapsed(65_000)).toBe("1:05");
    expect(formatElapsed(3_723_000)).toBe("1:02:03");
    expect(formatElapsed(-5)).toBe("0:00");
  });

  it("worker sections never overwrite each other and render labelled", () => {
    let sections = upsertWorkerSection([], "w1", "[1/2] A", { content: "alpha" });
    sections = upsertWorkerSection(sections, "w2", "[2/2] B", { content: "beta" });
    sections = upsertWorkerSection(sections, "w1", "[1/2] A", { content: "alpha v2" });
    expect(sections).toHaveLength(2);
    const rendered = renderWorkerSections(sections);
    expect(rendered).toContain("\nalpha v2");
    expect(rendered).toContain("\nbeta");
    // Single worker renders bare.
    expect(renderWorkerSections([sections[0] as never])).toBe("alpha v2");
  });
});
