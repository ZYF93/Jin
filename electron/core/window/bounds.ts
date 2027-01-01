import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
/**
 * Multi-window bounds persistence (D15). Each window slot keeps its
 * bounds + maximized flag in userData/window-bounds.json. Restored and
 * default bounds are clamped onto a currently-connected display work
 * area so a window saved on a removed monitor — or a high slot number
 * cascading ever further down-right — never restores off-screen.
 *
 * Slot numbers are bounded: main allocates the smallest free slot via
 * allocateWindowSlot (reuse after close), and the store itself wraps
 * any slot into [0, MAX_WINDOW_SLOTS) so a monotonically increasing
 * counter in main can neither grow the file without bound nor cascade
 * defaults off-screen. Beyond MAX_WINDOW_SLOTS simultaneous windows,
 * extra windows share a persisted slot (last writer wins) — bounds are
 * a convenience, not identity.
 */
export interface WindowBounds {
  x: number;
  y: number;
  width: number;
  height: number;
  maximized?: boolean;
}
export interface DisplayArea {
  x: number;
  y: number;
  width: number;
  height: number;
}
export const DEFAULT_BOUNDS: WindowBounds = { x: 80, y: 60, width: 1480, height: 920 };
export const MAX_WINDOW_SLOTS = 16;
const MIN_W = 920;
const MIN_H = 640;

/** Smallest non-negative slot not in `used` (slot reuse after close). */
export function allocateWindowSlot(used: Iterable<number>): number {
  const taken = new Set<number>();
  for (const slot of used) {
    if (Number.isInteger(slot) && slot >= 0) taken.add(slot % MAX_WINDOW_SLOTS);
  }
  for (let slot = 0; slot < MAX_WINDOW_SLOTS; slot += 1) {
    if (!taken.has(slot)) return slot;
  }
  // Every slot is live: wrap onto slot 0 rather than growing unbounded.
  return 0;
}

function normalizeSlot(slot: number): number {
  if (!Number.isInteger(slot) || slot < 0) return 0;
  return slot % MAX_WINDOW_SLOTS;
}

export function sanitizeBounds(raw: unknown): WindowBounds | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const nums = ["x", "y", "width", "height"].map((k) => r[k]);
  if (!nums.every((n) => typeof n === "number" && Number.isFinite(n))) return null;
  const [x, y, width, height] = nums as number[];
  if (width < 320 || height < 240 || width > 16384 || height > 16384) return null;
  return {
    x: Math.round(x),
    y: Math.round(y),
    width: Math.round(width),
    height: Math.round(height),
    maximized: r.maximized === true,
  };
}
export function clampBoundsToDisplays(bounds: WindowBounds, displays: DisplayArea[]): WindowBounds {
  if (displays.length === 0) return bounds;
  const visible = displays.some((d) => {
    const overlapX = Math.min(bounds.x + bounds.width, d.x + d.width) - Math.max(bounds.x, d.x);
    const overlapY = Math.min(bounds.y + bounds.height, d.y + d.height) - Math.max(bounds.y, d.y);
    return overlapX >= 120 && overlapY >= 80;
  });
  if (visible) return bounds;
  const d = displays[0] as DisplayArea;
  return {
    ...bounds,
    x: d.x + Math.max(0, Math.floor((d.width - bounds.width) / 2)),
    y: d.y + Math.max(0, Math.floor((d.height - bounds.height) / 2)),
  };
}

/**
 * Default bounds for a slot: cascade down-right, but wrap the cascade
 * inside the primary work area (and shrink to fit a small display) so
 * slot N never starts off-screen. Without display info the cascade
 * wraps every 8 slots.
 */
export function defaultBoundsForSlot(slot: number, displays: DisplayArea[] = []): WindowBounds {
  const index = normalizeSlot(slot);
  const display = displays[0];
  if (!display) {
    const step = index % 8;
    return {
      ...DEFAULT_BOUNDS,
      x: DEFAULT_BOUNDS.x + step * 36,
      y: DEFAULT_BOUNDS.y + step * 28,
    };
  }
  const width = Math.min(DEFAULT_BOUNDS.width, Math.max(MIN_W, display.width));
  const height = Math.min(DEFAULT_BOUNDS.height, Math.max(MIN_H, display.height));
  const roomX = Math.max(0, display.width - width);
  const roomY = Math.max(0, display.height - height);
  return {
    x: display.x + (roomX === 0 ? 0 : (DEFAULT_BOUNDS.x + index * 36) % (roomX + 1)),
    y: display.y + (roomY === 0 ? 0 : (DEFAULT_BOUNDS.y + index * 28) % (roomY + 1)),
    width,
    height,
    maximized: false,
  };
}

export class WindowBoundsStore {
  private slots: Array<WindowBounds | null> = [];
  constructor(private readonly path: string) {
    this.load();
  }
  private load(): void {
    try {
      if (!existsSync(this.path)) return;
      const parsed: unknown = JSON.parse(readFileSync(this.path, "utf8"));
      // Prune legacy files written by the unbounded slot counter.
      if (Array.isArray(parsed)) {
        this.slots = parsed.slice(0, MAX_WINDOW_SLOTS).map(sanitizeBounds);
      }
    } catch {
      this.slots = [];
    }
  }
  get(slot: number, displays: DisplayArea[] = []): WindowBounds {
    const index = normalizeSlot(slot);
    const saved = this.slots[index];
    if (!saved) return defaultBoundsForSlot(index, displays);
    const clamped = clampBoundsToDisplays(saved, displays);
    return {
      ...clamped,
      width: Math.max(MIN_W, clamped.width),
      height: Math.max(MIN_H, clamped.height),
    };
  }
  set(slot: number, bounds: WindowBounds): void {
    const clean = sanitizeBounds(bounds);
    if (!clean) return;
    const index = normalizeSlot(slot);
    while (this.slots.length <= index) this.slots.push(null);
    const previous = this.slots[index];
    if (
      previous &&
      previous.x === clean.x &&
      previous.y === clean.y &&
      previous.width === clean.width &&
      previous.height === clean.height &&
      Boolean(previous.maximized) === Boolean(clean.maximized)
    ) {
      return;
    }
    this.slots[index] = clean;
    this.slots = this.slots.slice(0, MAX_WINDOW_SLOTS);
    try {
      const dir = dirname(this.path);
      mkdirSync(dir, { recursive: true });
      // Atomic replace: a crash mid-write must not corrupt every slot.
      const tmp = join(dir, `.window-bounds.${process.pid}.tmp`);
      try {
        writeFileSync(tmp, JSON.stringify(this.slots), "utf8");
        renameSync(tmp, this.path);
      } catch (error) {
        rmSync(tmp, { force: true });
        throw error;
      }
    } catch {
      /* bounds are best-effort; never block window ops */
    }
  }
}

/**
 * Chromium/Electron flags whose value is a separate argv entry. Without
 * skipping the value, `jin --user-data-dir /some/dir` would open that
 * directory as the project. `--flag=value` needs no entry here (it is
 * skipped as a flag), and unknown flags are assumed boolean so
 * `jin --some-boolean /project` still finds the project.
 */
const FLAGS_WITH_VALUE = new Set([
  "--user-data-dir",
  "--lang",
  "--inspect",
  "--inspect-brk",
  "--inspect-port",
  "--remote-debugging-port",
  "--remote-debugging-address",
  "--host-resolver-rules",
  "--proxy-server",
  "--proxy-pac-url",
  "--proxy-bypass-list",
  "--disk-cache-dir",
  "--disk-cache-size",
  "--media-cache-size",
  "--gpu-disk-cache-size",
  "--log-file",
  "--vmodule",
  "--js-flags",
  "--enable-features",
  "--disable-features",
  "--enable-blink-features",
  "--disable-blink-features",
  "--force-device-scale-factor",
  "--window-size",
  "--window-position",
  "--app",
  "--ozone-platform",
  "--ozone-platform-hint",
  "--use-gl",
  "--use-angle",
  "--password-store",
  "--gtk-version",
  "--touch-events",
  "--max-old-space-size",
]);

/**
 * Project path from CLI argv (D15): `jin <dir>`, second-instance argv, and
 * macOS open-file all funnel here. Flags (including separated flag
 * values) and the executable/app path are skipped; the first existing
 * directory wins. After a `--` terminator the next entry is positional
 * even if it starts with a dash. `isDirectory` is injected so the
 * parser is unit-testable and main decides the fs policy.
 *
 * `isAppPath` must recognise the app's own location: dev launches run
 * `electron . --no-sandbox` (vite-plugin-electron startup), so argv[1]
 * is "." — an existing directory that is the Jin repo itself, not a
 * project the user asked to open. Without this check every dev startup
 * tried to open the repo and popped the initialize-project dialog.
 * An explicit `-- <dir>` still opens that directory even when it is
 * the app path, because the user spelled it out as positional.
 */
export function projectPathFromArgv(
  argv: readonly string[],
  isDirectory: (p: string) => boolean,
  isAppPath: (p: string) => boolean = () => false,
): string | null {
  const args = argv.slice(1);
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] as string;
    if (!arg) continue;
    if (arg === "--") {
      const positional = args[i + 1];
      return positional && isDirectory(positional) ? positional : null;
    }
    if (arg.startsWith("-")) {
      if (FLAGS_WITH_VALUE.has(arg)) i += 1; // skip the flag's value
      continue;
    }
    if (/\.(?:js|cjs|mjs|asar)$/i.test(arg)) continue;
    if (isAppPath(arg)) continue;
    if (isDirectory(arg)) return arg;
  }
  return null;
}
