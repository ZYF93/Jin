import { describe, expect, it } from "vite-plus/test";
import { WindowSessionRegistry } from "./window-registry";

function fakeSession(root: string) {
  return {
    root,
    closed: false,
    close() {
      this.closed = true;
    },
  };
}

describe("WindowSessionRegistry", () => {
  it("keeps parallel sessions in different windows independent", () => {
    const registry = new WindowSessionRegistry();
    const a = fakeSession("/a");
    const b = fakeSession("/b");
    registry.attach(1, a);
    registry.attach(2, b);
    expect(registry.sessionForWindow(1)).toBe(a);
    expect(registry.sessionForWindow(2)).toBe(b);
    expect(registry.windowForRoot("/b")).toBe(2);
    registry.detach(1);
    expect(a.closed).toBe(true);
    expect(b.closed).toBe(false);
    expect(registry.sessionForWindow(2)).toBe(b);
  });

  it("refuses a second session over the same project root", () => {
    const registry = new WindowSessionRegistry();
    registry.attach(1, fakeSession("/a"));
    expect(() => registry.attach(2, fakeSession("/a"))).toThrow(/already open in window 1/);
  });

  it("replacing a window's session closes the previous one", () => {
    const registry = new WindowSessionRegistry();
    const a = fakeSession("/a");
    registry.attach(1, a);
    const replaced = registry.attach(1, fakeSession("/c"));
    expect(replaced).toBe(a);
    expect(a.closed).toBe(true);
    expect(registry.windowForRoot("/a")).toBeNull();
    expect(registry.windowForRoot("/c")).toBe(1);
  });

  it("release detaches without closing for init rollback", () => {
    const registry = new WindowSessionRegistry();
    const a = fakeSession("/a");
    registry.attach(1, a);
    expect(registry.release(1)).toBe(a);
    expect(a.closed).toBe(false);
    registry.attach(1, a);
    registry.closeAll();
    expect(a.closed).toBe(true);
    expect(registry.size).toBe(0);
  });
});
