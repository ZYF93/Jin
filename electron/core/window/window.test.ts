import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { rendererCsp, rendererWebPreferences, isAppNavigation } from "./security";
import {
  MAX_WINDOW_SLOTS,
  WindowBoundsStore,
  allocateWindowSlot,
  clampBoundsToDisplays,
  defaultBoundsForSlot,
  projectPathFromArgv,
  sanitizeBounds,
} from "./bounds";
describe("D14 renderer security", () => {
  it("prod CSP has no unsafe script sources and locks objects/frames", () => {
    const csp = rendererCsp(false);
    expect(csp).toContain("script-src 'self';");
    expect(csp).not.toContain("unsafe-eval");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("jin-image:");
  });
  it("dev CSP relaxes only for Vite HMR", () => {
    expect(rendererCsp(true)).toContain("ws:");
    expect(rendererCsp(true)).toContain("unsafe-eval");
  });
  it("webPreferences sandbox the renderer", () => {
    const prefs = rendererWebPreferences("/x/preload.cjs");
    expect(prefs.sandbox).toBe(true);
    expect(prefs.contextIsolation).toBe(true);
    expect(prefs.nodeIntegration).toBe(false);
  });
  it("navigation stays in-app", () => {
    expect(isAppNavigation("file:///app/index.html")).toBe(true);
    expect(isAppNavigation("https://evil.example")).toBe(false);
    expect(isAppNavigation("http://localhost:5173/", "http://localhost:5173")).toBe(true);
  });
});
describe("D15 window bounds + argv", () => {
  it("clamps off-screen bounds onto the first display", () => {
    const clamped = clampBoundsToDisplays({ x: 9000, y: 9000, width: 1200, height: 800 }, [
      { x: 0, y: 0, width: 1920, height: 1080 },
    ]);
    // Centered exactly: (1920-1200)/2, (1080-800)/2.
    expect(clamped).toEqual({ x: 360, y: 140, width: 1200, height: 800 });
  });
  it("keeps partially visible bounds and respects a non-origin display", () => {
    const displays = [{ x: 1920, y: 0, width: 1920, height: 1080 }];
    const partial = { x: 3700, y: 100, width: 1200, height: 800 };
    expect(clampBoundsToDisplays(partial, displays)).toEqual(partial);
    const off = clampBoundsToDisplays({ x: 0, y: 0, width: 1200, height: 800 }, displays);
    expect(off.x).toBe(1920 + 360);
    expect(off.y).toBe(140);
  });
  it("default bounds stay on-screen for high slots and small displays", () => {
    const displays = [{ x: 0, y: 0, width: 1600, height: 1000 }];
    for (const slot of [0, 1, 15, 16, 35, 1000]) {
      const bounds = defaultBoundsForSlot(slot, displays);
      expect(bounds.x).toBeGreaterThanOrEqual(0);
      expect(bounds.y).toBeGreaterThanOrEqual(0);
      expect(bounds.x + bounds.width).toBeLessThanOrEqual(1600);
      expect(bounds.y + bounds.height).toBeLessThanOrEqual(1000);
    }
    // No display info: cascade wraps instead of marching off-screen.
    expect(defaultBoundsForSlot(35).x).toBe(defaultBoundsForSlot(35 % 8).x);
    expect(defaultBoundsForSlot(35).x).toBeLessThan(80 + 8 * 36);
  });
  it("allocates the smallest free slot so closed windows' slots are reused", () => {
    expect(allocateWindowSlot([])).toBe(0);
    expect(allocateWindowSlot([0, 1, 2])).toBe(3);
    expect(allocateWindowSlot([0, 2])).toBe(1);
    expect(allocateWindowSlot([1, 2])).toBe(0);
    const all = Array.from({ length: MAX_WINDOW_SLOTS }, (_, i) => i);
    expect(allocateWindowSlot(all)).toBe(0);
  });
  it("persists per-slot bounds and cascades defaults", () => {
    const dir = mkdtempSync(join(tmpdir(), "jin-bounds-"));
    try {
      const path = join(dir, "bounds.json");
      const store = new WindowBoundsStore(path);
      expect(store.get(1).x).toBeGreaterThan(store.get(0).x);
      store.set(0, { x: 10, y: 20, width: 1300, height: 800, maximized: true });
      const reloaded = new WindowBoundsStore(path);
      expect(reloaded.get(0)).toMatchObject({ x: 10, y: 20, width: 1300, maximized: true });
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
  it("wraps high slots, prunes legacy files, and writes atomically", () => {
    const dir = mkdtempSync(join(tmpdir(), "jin-bounds-"));
    try {
      const path = join(dir, "bounds.json");
      // Legacy file from the unbounded counter: 40 slots.
      writeFileSync(
        path,
        JSON.stringify(
          Array.from({ length: 40 }, (_, i) => ({ x: i, y: i, width: 1300, height: 800 })),
        ),
      );
      const store = new WindowBoundsStore(path);
      store.set(35, { x: 111, y: 222, width: 1300, height: 800 });
      const onDisk = JSON.parse(readFileSync(path, "utf8")) as unknown[];
      expect(onDisk.length).toBeLessThanOrEqual(MAX_WINDOW_SLOTS);
      // Slot 35 wrapped onto 35 % MAX and reads back through either number.
      expect(store.get(35)).toMatchObject({ x: 111, y: 222 });
      expect(store.get(35 % MAX_WINDOW_SLOTS)).toMatchObject({ x: 111, y: 222 });
      // Atomic replace leaves no temp file behind.
      expect(readdirSync(dir)).toEqual(["bounds.json"]);
      // A corrupt file falls back to defaults instead of throwing.
      writeFileSync(path, "{not json");
      expect(new WindowBoundsStore(path).get(0).width).toBe(1480);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
  it("rejects corrupt bounds", () => {
    expect(sanitizeBounds({ x: "a" })).toBeNull();
    expect(sanitizeBounds(null)).toBeNull();
    expect(sanitizeBounds({ x: 0, y: 0, width: 100, height: 800 })).toBeNull();
    expect(sanitizeBounds({ x: 0, y: 0, width: Number.NaN, height: 800 })).toBeNull();
    expect(sanitizeBounds({ x: 1.6, y: 2.4, width: 1300, height: 800 })).toEqual({
      x: 2,
      y: 2,
      width: 1300,
      height: 800,
      maximized: false,
    });
  });
  it("extracts project dir from second-instance argv", () => {
    const isDir = (p: string) => p === "/home/u/proj" || p === "/some/dir";
    expect(projectPathFromArgv(["jin", "--flag", "/home/u/proj"], isDir)).toBe("/home/u/proj");
    expect(projectPathFromArgv(["jin", "/app/main.js"], isDir)).toBeNull();
    expect(projectPathFromArgv(["jin"], isDir)).toBeNull();
  });
  it("never mistakes a separated flag value for the project dir", () => {
    const isDir = (p: string) => p === "/home/u/proj" || p === "/some/dir";
    // The audit case: --user-data-dir's value is an existing directory.
    expect(projectPathFromArgv(["jin", "--user-data-dir", "/some/dir"], isDir)).toBeNull();
    expect(
      projectPathFromArgv(["jin", "--user-data-dir", "/some/dir", "/home/u/proj"], isDir),
    ).toBe("/home/u/proj");
    expect(projectPathFromArgv(["jin", "--user-data-dir=/some/dir", "/home/u/proj"], isDir)).toBe(
      "/home/u/proj",
    );
    expect(projectPathFromArgv(["jin", "--lang", "zh-CN", "/home/u/proj"], isDir)).toBe(
      "/home/u/proj",
    );
    // Unknown boolean flags do not swallow the project path.
    expect(projectPathFromArgv(["jin", "--no-sandbox", "/home/u/proj"], isDir)).toBe(
      "/home/u/proj",
    );
    // `--` makes the next entry positional.
    expect(projectPathFromArgv(["jin", "--", "/home/u/proj"], isDir)).toBe("/home/u/proj");
    expect(projectPathFromArgv(["jin", "--", "/nope"], isDir)).toBeNull();
  });
  it("never mistakes the app's own path for the project dir (dev `electron .`)", () => {
    // vite-plugin-electron dev startup spawns `electron . --no-sandbox`;
    // "." is the Jin repo itself. Treating it as `jin <dir>` popped the
    // initialize-project dialog on every dev startup.
    const isDir = (p: string) => p === "." || p === "/home/u/Jin" || p === "/home/u/proj";
    const isAppPath = (p: string) => p === "." || p === "/home/u/Jin";
    expect(projectPathFromArgv(["electron", ".", "--no-sandbox"], isDir, isAppPath)).toBeNull();
    expect(
      projectPathFromArgv(["electron", "/home/u/Jin", "--no-sandbox"], isDir, isAppPath),
    ).toBeNull();
    // A real project after the app path still opens.
    expect(
      projectPathFromArgv(["electron", ".", "--no-sandbox", "/home/u/proj"], isDir, isAppPath),
    ).toBe("/home/u/proj");
    // Explicit positional still opens the app directory on purpose.
    expect(projectPathFromArgv(["electron", ".", "--", "."], isDir, isAppPath)).toBe(".");
    // Packaged Jin opening its own source repo: app path is the asar,
    // so the repo directory is a legitimate project.
    const packagedAppPath = (p: string) => p.endsWith("app.asar");
    expect(projectPathFromArgv(["jin", "/home/u/Jin"], isDir, packagedAppPath)).toBe("/home/u/Jin");
  });
});

describe("CSP meta in index.html (audit H2)", () => {
  it("index.html carries the production CSP for file:// loads", () => {
    const html = readFileSync(join(process.cwd(), "index.html"), "utf8");
    expect(html).toContain('http-equiv="Content-Security-Policy"');
    for (const directive of [
      "default-src 'self'",
      "script-src 'self'",
      "object-src 'none'",
      "base-uri 'none'",
      "jin-image:",
    ]) {
      expect(html).toContain(directive);
      expect(rendererCsp(false)).toContain(directive.replace("jin-image:", "jin-image:"));
    }
    expect(html).not.toContain("unsafe-eval");
  });
});
