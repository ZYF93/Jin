/**
 * Rebindable keyboard shortcuts (batch 15).
 *
 * One registry is the source of truth for every user-facing shortcut: the
 * Electron menu accelerators, the command palette labels and the renderer
 * keydown handler all read the resolved bindings from here, so rebinding a
 * command in Settings moves all three together. Bindings are stored as
 * Electron accelerator strings ("CmdOrCtrl+Shift+S"); an override of `null`
 * unbinds the command. Overrides that are malformed, use an unknown command
 * id, or collide with another command's binding are dropped during
 * normalization (the default wins) instead of silently shadowing a command.
 */

export const KEYBINDING_COMMANDS = [
  "commandPalette",
  "openProject",
  "newProject",
  "newWindow",
  "closeProject",
  "scan",
  "approve",
  "reject",
  "toggleIntents",
  "settings",
] as const;

export type KeybindingCommand = (typeof KEYBINDING_COMMANDS)[number];

/** Stored overrides: accelerator string, or null for explicitly unbound. */
export type KeybindingOverrides = Partial<Record<KeybindingCommand, string | null>>;

/** Resolved bindings: every command mapped to an accelerator or null. */
export type Keybindings = Record<KeybindingCommand, string | null>;

export const DEFAULT_KEYBINDINGS: Keybindings = {
  commandPalette: "CmdOrCtrl+K",
  openProject: "CmdOrCtrl+O",
  newProject: "CmdOrCtrl+Shift+N",
  newWindow: "CmdOrCtrl+Alt+N",
  closeProject: null,
  scan: "CmdOrCtrl+Shift+S",
  approve: "CmdOrCtrl+Shift+Enter",
  reject: null,
  toggleIntents: "CmdOrCtrl+Alt+I",
  settings: "CmdOrCtrl+,",
};

const NAMED_KEYS = new Set([
  "enter",
  "return",
  "escape",
  "esc",
  "space",
  "tab",
  "backspace",
  "delete",
  "insert",
  "home",
  "end",
  "pageup",
  "pagedown",
  "up",
  "down",
  "left",
  "right",
  "plus",
  "minus",
  ",",
  ".",
  "/",
  "\\",
  "[",
  "]",
  ";",
  "'",
  "`",
  "-",
  "=",
]);

function canonicalModifier(part: string): string | null {
  switch (part.toLowerCase()) {
    case "cmdorctrl":
    case "commandorcontrol":
      return "CmdOrCtrl";
    case "cmd":
    case "command":
    case "super":
    case "meta":
      return "Command";
    case "ctrl":
    case "control":
      return "Control";
    case "alt":
    case "option":
      return "Alt";
    case "shift":
      return "Shift";
    default:
      return null;
  }
}

function canonicalKey(part: string): string | null {
  if (/^[a-z0-9]$/i.test(part)) return part.toUpperCase();
  if (/^f([1-9]|1[0-9]|2[0-4])$/i.test(part)) return part.toUpperCase();
  const lower = part.toLowerCase();
  if (!NAMED_KEYS.has(lower)) return null;
  if (lower.length === 1) return lower;
  return lower[0].toUpperCase() + lower.slice(1);
}

/**
 * Normalize an accelerator to canonical form, or null when it is not a
 * usable shortcut. A bare key (no modifier) is rejected except for function
 * keys: a plain letter binding would fire while typing in the composer.
 */
export function normalizeAccelerator(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const parts = raw
    .split("+")
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length === 0) return null;
  const key = canonicalKey(parts[parts.length - 1]);
  if (!key) return null;
  const modifiers: string[] = [];
  for (const part of parts.slice(0, -1)) {
    const modifier = canonicalModifier(part);
    if (!modifier) return null;
    if (!modifiers.includes(modifier)) modifiers.push(modifier);
  }
  const order = ["CmdOrCtrl", "Command", "Control", "Alt", "Shift"];
  modifiers.sort((a, b) => order.indexOf(a) - order.indexOf(b));
  if (modifiers.length === 0 && !/^F\d+$/.test(key)) return null;
  // CmdOrCtrl already means Command on macOS / Control elsewhere; combining
  // it with either is ambiguous, so reject instead of guessing.
  if (
    modifiers.includes("CmdOrCtrl") &&
    (modifiers.includes("Command") || modifiers.includes("Control"))
  ) {
    return null;
  }
  return [...modifiers, key].join("+");
}

export function isKeybindingCommand(value: unknown): value is KeybindingCommand {
  return typeof value === "string" && (KEYBINDING_COMMANDS as readonly string[]).includes(value);
}

/**
 * Validate stored overrides. Unknown ids and malformed accelerators drop;
 * when two overrides claim the same accelerator the first (registry order)
 * wins and the later one drops back to its default.
 */
export function normalizeKeybindingOverrides(raw: unknown): KeybindingOverrides {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
  const record = raw as Record<string, unknown>;
  const overrides: KeybindingOverrides = {};
  const claimed = new Map<string, KeybindingCommand>();
  for (const command of KEYBINDING_COMMANDS) {
    if (!(command in record)) continue;
    const value = record[command];
    if (value === null) {
      overrides[command] = null;
      continue;
    }
    const accelerator = normalizeAccelerator(value);
    if (!accelerator) continue;
    if (claimed.has(accelerator)) continue;
    claimed.set(accelerator, command);
    overrides[command] = accelerator;
  }
  return overrides;
}

/**
 * Resolve defaults + overrides. An override that collides with another
 * command's *default* (which the user did not move) is dropped, so a stored
 * binding can never silently steal a shortcut from a command that still
 * shows it in the menu.
 */
export function resolveKeybindings(rawOverrides: unknown): Keybindings {
  const overrides = normalizeKeybindingOverrides(rawOverrides);
  const resolved: Keybindings = { ...DEFAULT_KEYBINDINGS };
  for (const command of KEYBINDING_COMMANDS) {
    if (command in overrides) resolved[command] = overrides[command] ?? null;
  }
  const seen = new Map<string, KeybindingCommand>();
  for (const command of KEYBINDING_COMMANDS) {
    const accelerator = resolved[command];
    if (!accelerator) continue;
    const holder = seen.get(accelerator);
    if (holder) {
      // The later command loses; if it was an override it reverts to its
      // default unless that also collides, in which case it unbinds.
      const fallback = DEFAULT_KEYBINDINGS[command];
      resolved[command] =
        fallback && fallback !== accelerator && !seen.has(fallback) ? fallback : null;
      if (resolved[command]) seen.set(resolved[command], command);
      continue;
    }
    seen.set(accelerator, command);
  }
  return resolved;
}

/** Commands whose resolved binding collides (empty for resolved output). */
export function keybindingConflicts(bindings: Keybindings): Array<{
  accelerator: string;
  commands: KeybindingCommand[];
}> {
  const byAccelerator = new Map<string, KeybindingCommand[]>();
  for (const command of KEYBINDING_COMMANDS) {
    const accelerator = bindings[command];
    if (!accelerator) continue;
    const list = byAccelerator.get(accelerator) ?? [];
    list.push(command);
    byAccelerator.set(accelerator, list);
  }
  return [...byAccelerator.entries()]
    .filter(([, commands]) => commands.length > 1)
    .map(([accelerator, commands]) => ({ accelerator, commands }));
}

export interface KeyEventLike {
  key: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
}

/** Does a DOM keyboard event match an accelerator on this platform? */
export function matchesAccelerator(
  event: KeyEventLike,
  accelerator: string | null,
  platform: "darwin" | "other" = "other",
): boolean {
  if (!accelerator) return false;
  const normalized = normalizeAccelerator(accelerator);
  if (!normalized) return false;
  const parts = normalized.split("+");
  const key = parts[parts.length - 1];
  const modifiers = new Set(parts.slice(0, -1));
  const wantsCmdOrCtrl = modifiers.has("CmdOrCtrl");
  const cmdOrCtrlDown = platform === "darwin" ? Boolean(event.metaKey) : Boolean(event.ctrlKey);
  if (wantsCmdOrCtrl !== cmdOrCtrlDown) {
    // On macOS CmdOrCtrl is Command; a stray Control press must not match.
    if (wantsCmdOrCtrl) return false;
    if (cmdOrCtrlDown && !modifiers.has("Command") && !modifiers.has("Control")) return false;
  }
  if (modifiers.has("Command") !== Boolean(event.metaKey) && !wantsCmdOrCtrl) return false;
  if (modifiers.has("Control") !== Boolean(event.ctrlKey) && !wantsCmdOrCtrl) return false;
  if (modifiers.has("Alt") !== Boolean(event.altKey)) return false;
  if (modifiers.has("Shift") !== Boolean(event.shiftKey)) return false;
  const eventKey = event.key.length === 1 ? event.key.toUpperCase() : event.key;
  const wanted = key.length === 1 ? key.toUpperCase() : key;
  return eventKey.toLowerCase() === wanted.toLowerCase();
}

/** Human label, e.g. "⌘⇧S" on macOS, "Ctrl+Shift+S" elsewhere. */
export function formatAccelerator(
  accelerator: string | null,
  platform: "darwin" | "other" = "other",
): string {
  if (!accelerator) return "";
  const parts = accelerator.split("+");
  const key = parts[parts.length - 1];
  const labels = parts.slice(0, -1).map((modifier) => {
    if (platform === "darwin") {
      if (modifier === "CmdOrCtrl" || modifier === "Command") return "⌘";
      if (modifier === "Control") return "⌃";
      if (modifier === "Alt") return "⌥";
      if (modifier === "Shift") return "⇧";
    }
    if (modifier === "CmdOrCtrl" || modifier === "Control") return "Ctrl";
    if (modifier === "Command") return "Cmd";
    return modifier;
  });
  const keyLabel = key === "Enter" ? "⏎" : key;
  return platform === "darwin" ? `${labels.join("")}${keyLabel}` : [...labels, keyLabel].join("+");
}

/**
 * Build an accelerator from a captured keydown (Settings "press keys"
 * recorder). Returns null for modifier-only presses and bare keys.
 */
export function acceleratorFromKeyEvent(
  event: KeyEventLike,
  platform: "darwin" | "other" = "other",
): string | null {
  if (["Meta", "Control", "Alt", "Shift"].includes(event.key)) return null;
  const modifiers: string[] = [];
  const primary = platform === "darwin" ? event.metaKey : event.ctrlKey;
  if (primary) modifiers.push("CmdOrCtrl");
  else if (event.metaKey) modifiers.push("Command");
  else if (event.ctrlKey) modifiers.push("Control");
  if (event.altKey) modifiers.push("Alt");
  if (event.shiftKey) modifiers.push("Shift");
  const key = event.key === " " ? "Space" : event.key;
  return normalizeAccelerator([...modifiers, key].join("+"));
}
