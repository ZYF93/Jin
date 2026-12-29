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
  // Composer commands (renderer-handled, not menu accelerators). Plain
  // Enter still sends; sendMessage is an additional rebindable chord.
  "sendMessage",
  "stopAgent",
  "toggleMode",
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
  sendMessage: "CmdOrCtrl+Enter",
  stopAgent: "CmdOrCtrl+.",
  toggleMode: "CmdOrCtrl+Shift+M",
};

/**
 * Chords the OS / window manager owns. Binding one would either never
 * fire (the OS eats it) or shadow a system action, so the recorder
 * refuses them and stored/imported overrides carrying one drop.
 * CmdOrCtrl expands per platform; Command-only entries are macOS,
 * Control-only entries are Windows/Linux. This is a guardrail list of
 * the common collisions, not an exhaustive OS registry.
 */
const RESERVED_ACCELERATORS: Record<string, string> = {
  "CmdOrCtrl+Q": "quit application",
  "CmdOrCtrl+W": "close window/tab",
  "CmdOrCtrl+Tab": "switch application/window",
  "CmdOrCtrl+Shift+Tab": "switch application/window",
  "Command+Space": "Spotlight",
  "Command+Alt+Escape": "force quit",
  "Command+Shift+3": "screenshot",
  "Command+Shift+4": "screenshot",
  "Command+Shift+5": "screenshot",
  "Control+Alt+Delete": "system security screen",
  "Alt+Tab": "switch window",
  "Alt+F4": "close window",
  "Command+H": "hide application",
  "Command+M": "minimize window",
};

/** Why an accelerator is system-reserved, or null when it is bindable. */
export function reservedAcceleratorReason(raw: unknown): string | null {
  const accelerator = normalizeAccelerator(raw);
  if (!accelerator) return null;
  return RESERVED_ACCELERATORS[accelerator] ?? null;
}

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

/**
 * Shifted punctuation (US layout) -> the unshifted key that produces it.
 * A keydown for Cmd+Shift+1 reports key "!", and a stored "Shift+!" must
 * mean the same binding as "Shift+1" — otherwise recording a shifted
 * symbol produces an accelerator that can never match its own keypress.
 * `event.code` (when present) is layout-independent and wins over this map.
 */
const SHIFTED_SYMBOLS: Record<string, string> = {
  "!": "1",
  "@": "2",
  "#": "3",
  $: "4",
  "%": "5",
  "^": "6",
  "&": "7",
  "*": "8",
  "(": "9",
  ")": "0",
  _: "Minus",
  "{": "[",
  "}": "]",
  "|": "\\",
  ":": ";",
  '"': "'",
  "<": ",",
  ">": ".",
  "?": "/",
  "~": "`",
};

function canonicalKey(part: string): string | null {
  if (/^[a-z0-9]$/i.test(part)) return part.toUpperCase();
  if (/^f([1-9]|1[0-9]|2[0-4])$/i.test(part)) return part.toUpperCase();
  if (part === "+") return "Plus";
  if (part === "-") return "Minus";
  const shifted = SHIFTED_SYMBOLS[part];
  if (shifted) return shifted;
  const lower = part.toLowerCase();
  if (!NAMED_KEYS.has(lower)) return null;
  if (lower === "esc") return "Escape";
  if (lower === "return") return "Enter";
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
  // The "+" key itself: "CmdOrCtrl++" / "CmdOrCtrl+Shift++" would split
  // into empty parts and lose the key; spell it Plus before splitting.
  const spelled = raw.trim().replace(/\+\+$/, "+Plus");
  const parts = spelled
    .split("+")
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length === 0) return null;
  const rawKey = parts[parts.length - 1];
  const key = canonicalKey(rawKey);
  if (!key) return null;
  const modifiers: string[] = [];
  for (const part of parts.slice(0, -1)) {
    const modifier = canonicalModifier(part);
    if (!modifier) return null;
    if (!modifiers.includes(modifier)) modifiers.push(modifier);
  }
  // A shifted symbol ("!") can only be produced with Shift held; a stored
  // binding that omits it would never match, so make the Shift explicit.
  if (SHIFTED_SYMBOLS[rawKey] && !modifiers.includes("Shift")) modifiers.push("Shift");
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
    // System-reserved chords never bind, even via import/hand-edited JSON.
    if (reservedAcceleratorReason(accelerator)) continue;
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
  // Reserve the defaults of commands the user did not touch FIRST. The old
  // registry-order sweep let an early command's override steal a later
  // command's default (palette -> CmdOrCtrl+O silently unbound Open
  // Project); now that override is the one that drops, whichever side of
  // the registry it sits on. An explicit unbind/move frees the default.
  const claimed = new Map<string, KeybindingCommand>();
  for (const command of KEYBINDING_COMMANDS) {
    if (command in overrides) continue;
    const fallback = DEFAULT_KEYBINDINGS[command];
    if (fallback && !claimed.has(fallback)) claimed.set(fallback, command);
  }
  for (const command of KEYBINDING_COMMANDS) {
    if (!(command in overrides)) continue;
    const wanted = overrides[command] ?? null;
    if (wanted === null) {
      resolved[command] = null;
      continue;
    }
    if (!claimed.has(wanted)) {
      resolved[command] = wanted;
      claimed.set(wanted, command);
      continue;
    }
    // Collides with a reserved default or an earlier override: revert to
    // this command's own default when that is still free, else unbind.
    const fallback = DEFAULT_KEYBINDINGS[command];
    if (fallback && fallback !== wanted && !claimed.has(fallback)) {
      resolved[command] = fallback;
      claimed.set(fallback, command);
    } else {
      resolved[command] = null;
    }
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
  /**
   * Physical key (`KeyboardEvent.code`, e.g. "KeyK", "Digit1", "Comma").
   * Layout-independent: on macOS Option+K reports key "˚" and Shift+1
   * reports "!", but the code still names the key the user pressed.
   */
  code?: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
}

const CODE_KEYS: Record<string, string> = {
  Comma: ",",
  Period: ".",
  Slash: "/",
  Backslash: "\\",
  BracketLeft: "[",
  BracketRight: "]",
  Semicolon: ";",
  Quote: "'",
  Backquote: "`",
  Minus: "Minus",
  Equal: "=",
  Space: "Space",
  Enter: "Enter",
  NumpadEnter: "Enter",
  Escape: "Escape",
  Tab: "Tab",
  Backspace: "Backspace",
  Delete: "Delete",
  Insert: "Insert",
  Home: "Home",
  End: "End",
  PageUp: "PageUp",
  PageDown: "PageDown",
  ArrowUp: "Up",
  ArrowDown: "Down",
  ArrowLeft: "Left",
  ArrowRight: "Right",
  NumpadAdd: "Plus",
  NumpadSubtract: "Minus",
};

/** Canonical key name for a DOM event, preferring the physical code. */
function eventKeyName(event: KeyEventLike): string | null {
  const code = event.code ?? "";
  const letter = /^Key([A-Z])$/.exec(code);
  if (letter) return letter[1];
  const digit = /^(?:Digit|Numpad)([0-9])$/.exec(code);
  if (digit) return digit[1];
  if (event.key === "+") return "Plus"; // Shift+= on the main keyboard
  if (CODE_KEYS[code]) return CODE_KEYS[code];
  if (/^F([1-9]|1[0-9]|2[0-4])$/.test(code)) return code;
  if (event.key === " ") return "Space";
  return canonicalKey(event.key);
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
  // Exact modifier state: CmdOrCtrl resolves to Command on macOS and
  // Control elsewhere, and any *extra* modifier (Cmd+Ctrl+K for a
  // CmdOrCtrl+K binding) must not match — that chord may belong to
  // another command or the OS.
  const wantsMeta =
    modifiers.has("Command") || (modifiers.has("CmdOrCtrl") && platform === "darwin");
  const wantsCtrl =
    modifiers.has("Control") || (modifiers.has("CmdOrCtrl") && platform !== "darwin");
  if (wantsMeta !== Boolean(event.metaKey)) return false;
  if (wantsCtrl !== Boolean(event.ctrlKey)) return false;
  if (modifiers.has("Alt") !== Boolean(event.altKey)) return false;
  // Plus is Shift+= on the main keyboard but unshifted on the numpad;
  // either physical press is the same intent.
  const shiftOk =
    key === "Plus"
      ? modifiers.has("Shift") === Boolean(event.shiftKey) || event.code === "NumpadAdd"
      : modifiers.has("Shift") === Boolean(event.shiftKey);
  if (!shiftOk) return false;
  const pressed = eventKeyName(event);
  return pressed !== null && pressed.toLowerCase() === key.toLowerCase();
}

/** Human label, e.g. "⌘⇧S" on macOS, "Ctrl+Shift+S" elsewhere. */
export function formatAccelerator(
  accelerator: string | null,
  platform: "darwin" | "other" = "other",
): string {
  if (!accelerator) return "";
  const normalized = normalizeAccelerator(accelerator) ?? accelerator;
  const parts = normalized.split("+");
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
  const keyLabel =
    key === "Enter"
      ? "⏎"
      : key === "Plus"
        ? "+"
        : key === "Minus"
          ? "-"
          : key === "Escape"
            ? "Esc"
            : key;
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
  const key = eventKeyName(event);
  if (!key) return null;
  const modifiers: string[] = [];
  // Record the chord the user actually pressed. On macOS Cmd is the
  // portable primary (CmdOrCtrl); a chord with BOTH Cmd and Ctrl keeps
  // both, instead of the old else-if silently dropping one.
  if (event.metaKey && event.ctrlKey) {
    // Both primaries held: record both (CmdOrCtrl+Control is rejected as
    // ambiguous, Command+Control is the exact chord on every platform).
    modifiers.push("Command", "Control");
  } else if (platform === "darwin" ? event.metaKey : event.ctrlKey) {
    modifiers.push("CmdOrCtrl");
  } else if (event.metaKey) {
    modifiers.push("Command");
  } else if (event.ctrlKey) {
    modifiers.push("Control");
  }
  if (event.altKey) modifiers.push("Alt");
  if (event.shiftKey) modifiers.push("Shift");
  return normalizeAccelerator([...modifiers, key].join("+"));
}

/** Export payload for the keybindings-only JSON file (Settings). */
export function keybindingsExportPayload(overrides: KeybindingOverrides): {
  app: "jin-keybindings";
  version: 1;
  keybindings: KeybindingOverrides;
} {
  return {
    app: "jin-keybindings",
    version: 1,
    keybindings: normalizeKeybindingOverrides(overrides),
  };
}

/**
 * Parse a keybindings export (or a bare overrides object) into validated
 * overrides. Unknown commands, malformed and system-reserved chords drop
 * via normalization; null when the file is not a keybindings export.
 */
export function parseKeybindingsExport(raw: unknown): KeybindingOverrides | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (record.app === "jin-keybindings") {
    if (typeof record.keybindings !== "object" || record.keybindings === null) return null;
    return normalizeKeybindingOverrides(record.keybindings);
  }
  // Bare { command: accelerator } object: accept when at least one key is
  // a known command, so random JSON is refused instead of wiping bindings.
  if (!Object.keys(record).some((key) => isKeybindingCommand(key))) return null;
  return normalizeKeybindingOverrides(record);
}
