import { AlertTriangle } from "lucide-react";
import { L, type Lang } from "./settings-primitives";

/**
 * Secret-storage encryption status (audit H3). The backend stores
 * provider keys / GitHub and MCP OAuth tokens via Electron safeStorage;
 * when no OS keyring is available it silently falls back to base64 in
 * SQLite — plaintext-equivalent. The UI must say so instead of claiming
 * "encrypted with the system keychain".
 *
 * Contract for the backend (not yet emitted — see report): expose this
 * on AppSettings next to the existing `storageWarning`, e.g.
 * `settings.secretStorage = { encrypted: safeStorage.isEncryptionAvailable(), backend }`.
 * Until then the field is absent, this component renders nothing, and
 * the API-key row uses neutral wording that does not claim encryption.
 */
export interface SecretStorageStatusInfo {
  /** True only when secrets are really encrypted at rest (OS keyring). */
  encrypted: boolean;
  /** safeStorage backend name when known (e.g. "gnome_libsecret"). */
  backend?: string | null;
  /** Backend-supplied detail; shown verbatim after the headline. */
  warning?: string | null;
}

/** Warning copy, or null when encrypted / status unknown. Pure for tests. */
export function secretStorageWarningText(
  status: SecretStorageStatusInfo | null | undefined,
  lang: Lang,
): string | null {
  if (!status || status.encrypted) return null;
  const headline = L(
    lang,
    "系统钥匙串不可用：已保存的密钥（API 密钥、GitHub / MCP 令牌）以可逆编码（等同明文）存放在本机数据库中。安装并解锁系统钥匙串（如 gnome-keyring / KWallet）后重新保存密钥即可加密存放。",
    "No OS keyring available: stored secrets (API keys, GitHub / MCP tokens) sit in the local database reversibly encoded — plaintext-equivalent. Install/unlock a system keyring (e.g. gnome-keyring / KWallet), then re-save your keys to store them encrypted.",
  );
  const detail = status.warning?.trim();
  return detail ? `${headline} ${detail}` : headline;
}

/**
 * API-key row description. Only claims encryption when the backend has
 * confirmed it; unknown status gets neutral wording, degraded status
 * says plaintext-equivalent inline (the banner above has the remedy).
 */
export function apiKeyStorageDescription(
  hasApiKey: boolean,
  status: SecretStorageStatusInfo | null | undefined,
  lang: Lang,
): string {
  if (status && !status.encrypted) {
    return hasApiKey
      ? L(
          lang,
          "已保存在本机，但系统钥匙串不可用，当前等同明文存放（见上方警告）。界面永不回显。填新值替换，清空并确认删除。",
          "Stored locally, but no OS keyring is available, so it is currently plaintext-equivalent (see the warning above). Never echoed. Type to replace; clear to delete.",
        )
      : L(
          lang,
          "尚未保存密钥。注意：系统钥匙串不可用，填入后将等同明文存放（见上方警告）。",
          "No key stored yet. Note: no OS keyring is available, so a saved key would be plaintext-equivalent (see the warning above).",
        );
  }
  if (status?.encrypted) {
    return hasApiKey
      ? L(
          lang,
          "已加密保存在本机（系统钥匙串），界面永不回显。填新值替换，清空并确认删除。",
          "Stored encrypted locally (OS keyring), never echoed. Type to replace; clear to delete.",
        )
      : L(
          lang,
          "尚未保存密钥。填入后失焦即加密保存（系统钥匙串），界面不回显。",
          "No key stored yet. It is encrypted on blur (OS keyring) and never echoed.",
        );
  }
  return hasApiKey
    ? L(
        lang,
        "已保存在本机，界面永不回显。填新值替换，清空并确认删除。",
        "Stored locally, never echoed. Type to replace; clear to delete.",
      )
    : L(
        lang,
        "尚未保存密钥。填入后失焦即保存在本机，界面不回显。",
        "No key stored yet. It is stored locally on blur and never echoed.",
      );
}

/**
 * Read the not-yet-emitted backend field without pretending it exists:
 * returns undefined until AppSettings actually carries secretStorage.
 */
export function secretStorageFromSettings(settings: unknown): SecretStorageStatusInfo | undefined {
  if (typeof settings !== "object" || settings === null) return undefined;
  const status = (settings as { secretStorage?: unknown }).secretStorage;
  if (typeof status !== "object" || status === null) return undefined;
  const record = status as Record<string, unknown>;
  if (typeof record.encrypted !== "boolean") return undefined;
  return {
    encrypted: record.encrypted,
    backend: typeof record.backend === "string" ? record.backend : null,
    warning: typeof record.warning === "string" ? record.warning : null,
  };
}

export function SecretStorageWarning({
  status,
  lang,
}: {
  status: SecretStorageStatusInfo | null | undefined;
  lang: Lang;
}) {
  const text = secretStorageWarningText(status, lang);
  if (!text) return null;
  return (
    <div
      role="alert"
      className="mb-5 flex items-start gap-2 rounded-xl border border-[var(--danger)]/40 bg-[var(--danger)]/10 px-4 py-3 text-[12.5px] leading-relaxed text-[var(--danger)]"
    >
      <AlertTriangle size={15} className="mt-0.5 shrink-0" />
      <span className="min-w-0 break-words">{text}</span>
    </div>
  );
}
