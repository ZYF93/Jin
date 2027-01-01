/**
 * Linux secret-store selection for Electron safeStorage.
 *
 * Chromium's os_crypt picks the password store from the desktop it
 * recognises (XDG_CURRENT_DESKTOP / session). Desktops outside its table
 * — Cutefish (its own Wayland compositor), Hyprland, sway, niri and
 * other tiling/unknown sessions — fall back to `basic_text`, so
 * safeStorage.isEncryptionAvailable() is false even when a real Secret
 * Service (gnome-keyring, KWallet's secret-service face, KeePassXC) is
 * running and unlocked. Cutefish even ships gnome-keyring +
 * libpam-gnome-keyring as runtime dependencies; the keyring was there,
 * Chromium just never asked it.
 *
 * Fix: before app ready, append `--password-store=gnome-libsecret` for
 * unrecognised desktops so os_crypt talks to the freedesktop Secret
 * Service. If no provider answers, encryption stays unavailable and
 * Jin keeps its visible b64 degraded mode — forcing the backend never
 * silently downgrades anything that was encrypted before (Jin only
 * writes `enc:` when encryption was available, `b64:` otherwise).
 *
 * Precedence: an explicit `--password-store` argv flag or the
 * JIN_PASSWORD_STORE env var always wins (packaged launches cannot
 * easily add argv). Recognised desktops are left alone — Electron
 * already maps them. A KDE session hiding behind an unknown desktop
 * name keeps KWallet.
 */

export type PasswordStoreFlag = "basic" | "gnome-libsecret" | "kwallet" | "kwallet5" | "kwallet6";

const VALID_FLAGS: ReadonlySet<string> = new Set([
  "basic",
  "gnome-libsecret",
  "kwallet",
  "kwallet5",
  "kwallet6",
]);

/** Desktops Electron/Chromium already maps to a real backend. */
const RECOGNISED_DESKTOPS: ReadonlySet<string> = new Set([
  // gnome-libsecret per Electron docs
  "gnome",
  "x-cinnamon",
  "cinnamon",
  "deepin",
  "pantheon",
  "xfce",
  "ukui",
  "unity",
  // kwallet family per Electron docs (kde4/kde5/kde6 sessions)
  "kde",
  "plasma",
]);

function desktopTokens(env: Record<string, string | undefined>): string[] {
  const raw = `${env.XDG_CURRENT_DESKTOP ?? ""}:${env.XDG_SESSION_DESKTOP ?? ""}`;
  return raw
    .split(":")
    .map((token) => token.trim().toLowerCase())
    .filter(Boolean);
}

function kwalletFlagFor(env: Record<string, string | undefined>): PasswordStoreFlag {
  const version = env.KDE_SESSION_VERSION?.trim();
  if (version === "6") return "kwallet6";
  if (version === "5") return "kwallet5";
  if (version === "4") return "kwallet";
  return "kwallet6";
}

/**
 * The `--password-store` value to append before app ready, or null to
 * leave Chromium's own selection untouched.
 */
export function linuxPasswordStoreFlag(
  platform: NodeJS.Platform,
  env: Record<string, string | undefined>,
  argv: readonly string[],
): PasswordStoreFlag | null {
  if (platform !== "linux") return null;
  if (argv.some((arg) => arg === "--password-store" || arg.startsWith("--password-store="))) {
    return null;
  }
  const override = env.JIN_PASSWORD_STORE?.trim().toLowerCase();
  if (override) return VALID_FLAGS.has(override) ? (override as PasswordStoreFlag) : null;

  const tokens = desktopTokens(env);
  if (tokens.some((token) => RECOGNISED_DESKTOPS.has(token))) return null;
  // KDE session under an unrecognised desktop name (e.g. Plasma + tiling WM):
  // its secrets live in KWallet, do not reroute them to libsecret.
  if (env.KDE_FULL_SESSION || env.KDE_SESSION_VERSION) return kwalletFlagFor(env);
  // Unknown desktop (Cutefish, Hyprland, sway, niri, empty, ...): ask the
  // freedesktop Secret Service instead of accepting basic_text.
  return "gnome-libsecret";
}
