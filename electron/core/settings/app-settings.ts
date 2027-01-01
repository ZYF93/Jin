import { hostname, userInfo } from "node:os";
import { safeStorage } from "electron";
import { isLanguage } from "../../../shared/i18n";
import { isProviderConfigured } from "../../../shared/provider";
import { RELEASES_FEED_URL } from "../../../shared/links";
import type {
  AppSettings,
  Language,
  ProviderProfile,
  ProviderSettings,
  ReasoningEffort,
  SettingsPatch,
  ThemeMode,
  GlassStrength,
  L0InputStrategy,
} from "../../../shared/ipc";
import { deleteSetting, getSetting, setSetting, type AppDatabase } from "../db/app-db";
import { normalizeKeybindingOverrides } from "../../../shared/keybindings";
import { ulid } from "../ids/ulid";
import { sandboxStatus, type SandboxStatus } from "../agent/sandbox";
import { normalizeModelTiers } from "../agent/phase-routing";

const SETTINGS_KEY = "app.settings.v1";
const API_KEY = "app.provider.apiKey.v1";
const SEARCH_API_KEY = "app.provider.searchApiKey.v1";

interface StoredProvider {
  kind: ProviderSettings["kind"];
  baseUrl: string;
  model: string;
  reasoningEffort: ReasoningEffort;
  contextWindow: number;
  compactionRatio: number;
  inputPricePerMillion: number;
  outputPricePerMillion: number;
  /** Absent = unconfigured (cached tokens bill at input rate, no savings). */
  cacheReadPricePerMillion?: number;
  cacheWritePricePerMillion?: number;
  searchEndpoint: string;
  customHeaders: Record<string, string>;
  compactionMode: "auto" | "trim" | "llm";
}

interface StoredSettings {
  language: Language;
  theme: ThemeMode;
  glass: GlassStrength;
  provider: StoredProvider;
  providerProfiles: ProviderProfile[];
  agent: AppSettings["agent"] & {
    /** Set once the sandbox default-on migration has run (see normalize). */
    sandboxDefaultMigrated?: boolean;
  };
  identity: AppSettings["identity"];
  ui: AppSettings["ui"];
  updates: AppSettings["updates"];
}

const THEMES: ReadonlySet<ThemeMode> = new Set(["dark", "light", "system"]);
const GLASS: ReadonlySet<GlassStrength> = new Set(["off", "subtle", "medium", "strong"]);
const PROVIDER_KINDS: ReadonlySet<ProviderSettings["kind"]> = new Set([
  "none",
  "openai-compatible",
  "openai-responses",
  "anthropic",
  "gemini",
  "ollama",
]);
const REASONING_EFFORTS: ReadonlySet<ReasoningEffort> = new Set(["auto", "low", "medium", "high"]);
const L0_STRATEGIES: ReadonlySet<L0InputStrategy> = new Set(["full", "balanced", "frugal"]);
const DEFAULT_CONTEXT_WINDOW = 128_000;
const DEFAULT_COMPACTION_RATIO = 0.8;

function clamp(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

function currentUserName(): string {
  try {
    return userInfo().username || "Jin user";
  } catch {
    return "Jin user";
  }
}

function defaults(): StoredSettings {
  return {
    language: "en",
    theme: "dark",
    glass: "subtle",
    provider: {
      kind: "none",
      baseUrl: "",
      model: "",
      reasoningEffort: "auto",
      contextWindow: DEFAULT_CONTEXT_WINDOW,
      compactionRatio: DEFAULT_COMPACTION_RATIO,
      inputPricePerMillion: 0,
      outputPricePerMillion: 0,
      cacheReadPricePerMillion: undefined,
      cacheWritePricePerMillion: undefined,
      searchEndpoint: "",
      customHeaders: {},
      compactionMode: "auto",
    },
    providerProfiles: [],
    agent: {
      semanticScan: true,
      temperature: 0.2,
      maxTokens: 8000,
      maxWorkers: 0,
      rtkCompression: false,
      smokeTest: "off",
      pixelDiffMode: "warn",
      pixelUpdateBaselines: false,
      visionVerify: "auto",
      // Default ON (evaluated in docs/sandbox.md): agent shell/checks run
      // with env whitelist + isolation unless the user opts out. A stored
      // explicit false is preserved; only unset/new installs get the default.
      sandbox: true,
      sandboxDefaultMigrated: true,
      maxSteps: 32,
      repairRounds: 2,
      commandTimeoutSeconds: 120,
      scanTokenBudget: 200_000,
      l0InputStrategy: "full",
      l0MaxAttempts: 3,
      scanEstimateNotice: true,
      scanProgressTokens: true,
      modelTiers: { cheap: "", standard: "", strong: "" },
      implementationTokenBudget: 2_000_000,
      implementationBudgetUsd: 0,
    },
    identity: {
      actorId: `user:${currentUserName()}:${ulid()}`,
      name: currentUserName(),
      email: "",
    },
    ui: {
      reduceMotion: false,
      fontScale: 1,
      keybindings: {},
      taskNotifications: true,
    },
    updates: {
      autoCheck: true,
      feedUrl: RELEASES_FEED_URL,
    },
  };
}

/**
 * Update feed must be HTTPS (loopback HTTP allowed for local dev feeds),
 * with no embedded credentials: the feed decides what code the updater
 * downloads, so a stored/imported http:// or credential-bearing URL is
 * refused and the default feed is used instead.
 */
export function normalizeFeedUrlSetting(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const url = new URL(value.trim());
    const loopback =
      url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "::1";
    if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) return null;
    if (url.username || url.password) return null;
    return url.toString().replace(/\/+$/, "");
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeProfiles(raw: unknown, fallback: ProviderProfile[]): ProviderProfile[] {
  if (!Array.isArray(raw)) return fallback;
  const seen = new Set<string>();
  const profiles: ProviderProfile[] = [];
  for (const entry of raw) {
    if (typeof entry !== "object" || entry === null) continue;
    const record = entry as Record<string, unknown>;
    if (typeof record.name !== "string" || !record.name.trim()) continue;
    if (typeof record.baseUrl !== "string" || !record.baseUrl.trim()) continue;
    if (!PROVIDER_KINDS.has(record.kind as ProviderSettings["kind"])) continue;
    if (typeof record.model !== "string") continue;
    const id = typeof record.id === "string" && record.id ? record.id : ulid();
    if (seen.has(id)) continue;
    seen.add(id);
    profiles.push({
      id,
      name: record.name.trim().slice(0, 80),
      kind: record.kind as ProviderSettings["kind"],
      baseUrl: record.baseUrl.trim(),
      model: record.model.trim(),
      reasoningEffort: REASONING_EFFORTS.has(record.reasoningEffort as ReasoningEffort)
        ? (record.reasoningEffort as ReasoningEffort)
        : "auto",
      ...(typeof record.contextWindow === "number" ? { contextWindow: record.contextWindow } : {}),
      hasApiKey: record.hasApiKey === true,
    });
    if (profiles.length >= 32) break;
  }
  return profiles;
}

function normalize(raw: unknown): StoredSettings {
  const fallback = defaults();
  if (!isRecord(raw)) return fallback;
  const provider = isRecord(raw.provider) ? raw.provider : {};
  const agent = isRecord(raw.agent) ? raw.agent : {};
  const identity = isRecord(raw.identity) ? raw.identity : {};
  const ui = isRecord(raw.ui) ? raw.ui : {};
  const updates = isRecord(raw.updates) ? raw.updates : {};
  const theme = raw.theme;
  const glass = raw.glass;
  const kind = provider.kind;

  return {
    language: isLanguage(raw.language) ? raw.language : fallback.language,
    theme: THEMES.has(theme as ThemeMode) ? (theme as ThemeMode) : fallback.theme,
    glass: GLASS.has(glass as GlassStrength) ? (glass as GlassStrength) : fallback.glass,
    provider: {
      kind: PROVIDER_KINDS.has(kind as ProviderSettings["kind"])
        ? (kind as ProviderSettings["kind"])
        : fallback.provider.kind,
      baseUrl:
        typeof provider.baseUrl === "string" ? provider.baseUrl.trim() : fallback.provider.baseUrl,
      model: typeof provider.model === "string" ? provider.model.trim() : fallback.provider.model,
      reasoningEffort: REASONING_EFFORTS.has(provider.reasoningEffort as ReasoningEffort)
        ? (provider.reasoningEffort as ReasoningEffort)
        : fallback.provider.reasoningEffort,
      contextWindow: Math.round(
        clamp(
          typeof provider.contextWindow === "number"
            ? provider.contextWindow
            : fallback.provider.contextWindow,
          1_000,
          4_000_000,
          fallback.provider.contextWindow,
        ),
      ),
      compactionRatio: clamp(
        typeof provider.compactionRatio === "number"
          ? provider.compactionRatio
          : fallback.provider.compactionRatio,
        0.1,
        1,
        fallback.provider.compactionRatio,
      ),
      compactionMode:
        (["auto", "trim", "llm"].includes(provider.compactionMode as string)
          ? (provider.compactionMode as ProviderSettings["compactionMode"])
          : fallback.provider.compactionMode) ?? "auto",
      inputPricePerMillion: clamp(
        typeof provider.inputPricePerMillion === "number"
          ? provider.inputPricePerMillion
          : fallback.provider.inputPricePerMillion,
        0,
        10_000,
        fallback.provider.inputPricePerMillion,
      ),
      outputPricePerMillion: clamp(
        typeof provider.outputPricePerMillion === "number"
          ? provider.outputPricePerMillion
          : fallback.provider.outputPricePerMillion,
        0,
        10_000,
        fallback.provider.outputPricePerMillion,
      ),
      // Cache prices stay ABSENT when unconfigured: 0 would claim free
      // cache reads and invent savings in the usage ledger.
      cacheReadPricePerMillion:
        typeof provider.cacheReadPricePerMillion === "number" &&
        Number.isFinite(provider.cacheReadPricePerMillion)
          ? clamp(provider.cacheReadPricePerMillion, 0, 10_000, 0)
          : undefined,
      cacheWritePricePerMillion:
        typeof provider.cacheWritePricePerMillion === "number" &&
        Number.isFinite(provider.cacheWritePricePerMillion)
          ? clamp(provider.cacheWritePricePerMillion, 0, 10_000, 0)
          : undefined,
      searchEndpoint:
        typeof provider.searchEndpoint === "string"
          ? provider.searchEndpoint.trim()
          : fallback.provider.searchEndpoint,
      customHeaders: isRecord(provider.customHeaders)
        ? Object.fromEntries(
            Object.entries(provider.customHeaders)
              .filter(([key, value]) => typeof key === "string" && typeof value === "string")
              .map(([key, value]) => [key, value as string]),
          )
        : fallback.provider.customHeaders,
    },
    providerProfiles: normalizeProfiles(raw.providerProfiles, fallback.providerProfiles),
    agent: {
      semanticScan:
        typeof agent.semanticScan === "boolean" ? agent.semanticScan : fallback.agent.semanticScan,
      temperature: clamp(
        typeof agent.temperature === "number" ? agent.temperature : fallback.agent.temperature,
        0,
        2,
        fallback.agent.temperature,
      ),
      maxTokens: Math.round(
        clamp(
          typeof agent.maxTokens === "number" ? agent.maxTokens : fallback.agent.maxTokens,
          512,
          32000,
          fallback.agent.maxTokens,
        ),
      ),
      maxWorkers: Math.round(
        clamp(
          typeof agent.maxWorkers === "number" ? agent.maxWorkers : fallback.agent.maxWorkers,
          0,
          4,
          fallback.agent.maxWorkers,
        ),
      ),
      rtkCompression:
        typeof agent.rtkCompression === "boolean"
          ? agent.rtkCompression
          : fallback.agent.rtkCompression,
      smokeTest:
        agent.smokeTest === "auto" || agent.smokeTest === "off"
          ? agent.smokeTest
          : fallback.agent.smokeTest,
      pixelDiffMode:
        agent.pixelDiffMode === "off" ||
        agent.pixelDiffMode === "warn" ||
        agent.pixelDiffMode === "hard"
          ? agent.pixelDiffMode
          : fallback.agent.pixelDiffMode,
      pixelUpdateBaselines:
        typeof agent.pixelUpdateBaselines === "boolean"
          ? agent.pixelUpdateBaselines
          : fallback.agent.pixelUpdateBaselines,
      visionVerify:
        agent.visionVerify === "auto" || agent.visionVerify === "on" || agent.visionVerify === "off"
          ? agent.visionVerify
          : fallback.agent.visionVerify,
      // Default-on migration: settings written before sandbox defaulted
      // ON carry an explicit-looking `sandbox: false` that was really
      // just the old default, so existing installs never got the new
      // default. Without the migration marker, force ON once; a later
      // explicit opt-out (marker present) is preserved.
      sandbox:
        agent.sandboxDefaultMigrated === true && typeof agent.sandbox === "boolean"
          ? agent.sandbox
          : true,
      sandboxDefaultMigrated: true,
      maxSteps: Math.round(
        clamp(
          typeof agent.maxSteps === "number" ? agent.maxSteps : fallback.agent.maxSteps,
          4,
          128,
          fallback.agent.maxSteps,
        ),
      ),
      repairRounds: Math.round(
        clamp(
          typeof agent.repairRounds === "number" ? agent.repairRounds : fallback.agent.repairRounds,
          0,
          5,
          fallback.agent.repairRounds,
        ),
      ),
      commandTimeoutSeconds: Math.round(
        clamp(
          typeof agent.commandTimeoutSeconds === "number"
            ? agent.commandTimeoutSeconds
            : fallback.agent.commandTimeoutSeconds,
          5,
          600,
          fallback.agent.commandTimeoutSeconds,
        ),
      ),
      scanTokenBudget: Math.round(
        clamp(
          typeof agent.scanTokenBudget === "number"
            ? agent.scanTokenBudget
            : fallback.agent.scanTokenBudget,
          10_000,
          2_000_000,
          fallback.agent.scanTokenBudget,
        ),
      ),
      l0InputStrategy: L0_STRATEGIES.has(agent.l0InputStrategy as L0InputStrategy)
        ? (agent.l0InputStrategy as L0InputStrategy)
        : fallback.agent.l0InputStrategy,
      l0MaxAttempts: Math.round(
        clamp(
          typeof agent.l0MaxAttempts === "number"
            ? agent.l0MaxAttempts
            : fallback.agent.l0MaxAttempts,
          1,
          6,
          fallback.agent.l0MaxAttempts,
        ),
      ),
      scanEstimateNotice:
        typeof agent.scanEstimateNotice === "boolean"
          ? agent.scanEstimateNotice
          : fallback.agent.scanEstimateNotice,
      scanProgressTokens:
        typeof agent.scanProgressTokens === "boolean"
          ? agent.scanProgressTokens
          : fallback.agent.scanProgressTokens,
      modelTiers: normalizeModelTiers(agent.modelTiers),
      implementationTokenBudget: Math.round(
        clamp(
          typeof agent.implementationTokenBudget === "number"
            ? agent.implementationTokenBudget
            : (fallback.agent.implementationTokenBudget ?? 2_000_000),
          10_000,
          20_000_000,
          fallback.agent.implementationTokenBudget ?? 2_000_000,
        ),
      ),
      implementationBudgetUsd: clamp(
        typeof agent.implementationBudgetUsd === "number"
          ? agent.implementationBudgetUsd
          : (fallback.agent.implementationBudgetUsd ?? 0),
        0,
        100_000,
        fallback.agent.implementationBudgetUsd ?? 0,
      ),
    },
    identity: {
      actorId:
        typeof identity.actorId === "string" && identity.actorId
          ? identity.actorId
          : fallback.identity.actorId,
      name:
        typeof identity.name === "string" && identity.name.trim()
          ? identity.name.trim()
          : fallback.identity.name,
      email: typeof identity.email === "string" ? identity.email.trim() : "",
    },
    ui: {
      reduceMotion:
        typeof ui.reduceMotion === "boolean" ? ui.reduceMotion : fallback.ui.reduceMotion,
      fontScale: clamp(
        typeof ui.fontScale === "number" ? ui.fontScale : fallback.ui.fontScale,
        0.85,
        1.3,
        fallback.ui.fontScale,
      ),
      keybindings: normalizeKeybindingOverrides(ui.keybindings),
      taskNotifications:
        typeof ui.taskNotifications === "boolean"
          ? ui.taskNotifications
          : fallback.ui.taskNotifications,
    },
    updates: {
      autoCheck:
        typeof updates.autoCheck === "boolean" ? updates.autoCheck : fallback.updates.autoCheck,
      feedUrl: normalizeFeedUrlSetting(updates.feedUrl) ?? fallback.updates.feedUrl,
    },
  };
}

export interface SecretStorageStatus {
  /** OS-backed encryption (keychain/DPAPI/libsecret) is available. */
  encryptionAvailable: boolean;
  /** Secrets are (or would be) stored as base64 — plaintext-equivalent. */
  degraded: boolean;
  /** Stored secrets currently in the degraded b64 form. */
  degradedSecretCount: number;
  /** UI-visible warning when degraded secrets exist, else null. */
  warning: string | null;
  /** safeStorage backend on Linux (basic_text/gnome_libsecret/kwallet*), else null. */
  backend: string | null;
}

export function secretStorageBackend(): string | null {
  try {
    return safeStorage?.getSelectedStorageBackend?.() ?? null;
  } catch {
    return null;
  }
}

export function secretEncryptionAvailable(): boolean {
  try {
    return safeStorage?.isEncryptionAvailable?.() === true;
  } catch {
    return false;
  }
}

function encodeSecret(value: string): string {
  if (safeStorage?.isEncryptionAvailable?.()) {
    return `enc:${safeStorage.encryptString(value).toString("base64")}`;
  }
  return `b64:${Buffer.from(value, "utf8").toString("base64")}`;
}

function decodeSecret(value: string): string | null {
  try {
    if (value.startsWith("enc:")) {
      return safeStorage?.decryptString(Buffer.from(value.slice(4), "base64")) ?? null;
    }
    if (value.startsWith("b64:")) {
      return Buffer.from(value.slice(4), "base64").toString("utf8");
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Global settings live in Electron userData. The API key is never exposed to
 * the renderer: `get()` reports only whether one exists, and the agent reads it
 * through `getProviderApiKey()` in the main process.
 */
export class SettingsStore {
  /**
   * Corrupt stored value (unparseable JSON / non-object): the raw text, the
   * backup key it was preserved under, and the warning shown in Settings.
   * While set, saves are refused — overwriting would destroy the only copy
   * of the user's settings and silently drift the actorId. The explicit
   * reset-to-defaults action is the user-handled recovery path.
   */
  private corrupt: { text: string; warning: string } | null = null;
  /** Stable in-memory defaults while corrupt, so actorId never drifts. */
  private corruptFallback: StoredSettings | null = null;

  constructor(private readonly app: AppDatabase) {}

  private readRaw(): StoredSettings {
    const text = getSetting(this.app, SETTINGS_KEY);
    if (text === null) {
      this.corrupt = null;
      this.corruptFallback = null;
      const settings = normalize(null);
      this.writeRaw(settings);
      return settings;
    }
    let parsed: unknown = null;
    let corruptReason: string | null = null;
    try {
      parsed = JSON.parse(text);
      if (!isRecord(parsed)) corruptReason = "the stored value is not a JSON object";
    } catch (error) {
      corruptReason = `invalid JSON (${error instanceof Error ? error.message : String(error)})`;
    }
    if (corruptReason) {
      if (!this.corrupt || this.corrupt.text !== text) {
        const stamp = new Date().toISOString().replace(/[:.]/g, "-");
        const backupKey = `${SETTINGS_KEY}.corrupt-${stamp}`;
        try {
          setSetting(this.app, backupKey, text);
        } catch {
          // Backup failed: still refuse overwrites; the original row is the
          // only copy and the warning says so.
        }
        this.corrupt = {
          text,
          warning:
            `Stored settings (${SETTINGS_KEY}) are corrupt: ${corruptReason}. ` +
            `The original value was backed up under "${backupKey}" and will not be ` +
            `overwritten; defaults are shown in memory only. Fix the stored value, ` +
            `or reset settings to defaults to start over (the backup is kept).`,
        };
        this.corruptFallback = normalize(null);
      }
      return structuredClone(this.corruptFallback as StoredSettings);
    }
    this.corrupt = null;
    this.corruptFallback = null;
    return normalize(parsed);
  }

  /** Non-null while the stored settings value is corrupt (see `corrupt`). */
  storageWarning(): string | null {
    this.readRaw();
    return this.corrupt?.warning ?? null;
  }

  /**
   * Backend state for the base64 secret fallback (audit H3): when OS
   * encryption is unavailable (e.g. Linux without a keyring), secrets are
   * stored base64 — plaintext-equivalent. That must be visible, never
   * silent: `warning` is non-null once any degraded secret is on disk and
   * reaches the Settings UI via `get().secretStorage.warning` only.
   * `get().storageWarning` is reserved for corrupt stored settings —
   * folding the degraded-secret warning in there made the UI render the
   * "settings are corrupt, saving is refused" banner for a healthy
   * settings value (and duplicated the secret warning).
   */
  /**
   * Re-encrypt degraded b64 secrets in place once OS encryption is
   * available again (keyring installed/unlocked, or the password-store
   * fix reaching an unrecognised desktop like Cutefish). Only rows
   * written by encodeSecret carry the `b64:` prefix. A row that fails
   * to re-encrypt stays b64 and keeps the warning — never dropped.
   * Returns how many rows were migrated.
   */
  migrateDegradedSecrets(): number {
    if (!secretEncryptionAvailable()) return 0;
    let rows: Array<{ key: string; value: string }> = [];
    try {
      rows = this.app.db
        .prepare("SELECT key, value FROM settings WHERE value LIKE 'b64:%'")
        .all() as Array<{ key: string; value: string }>;
    } catch {
      return 0;
    }
    let migrated = 0;
    for (const row of rows) {
      const plain = decodeSecret(row.value);
      if (plain === null) continue;
      try {
        const encoded = encodeSecret(plain);
        if (!encoded.startsWith("enc:")) continue;
        setSetting(this.app, row.key, encoded);
        migrated += 1;
      } catch {
        // Keyring locked mid-flight etc.: leave the b64 row, warning stays.
      }
    }
    return migrated;
  }

  secretStorageStatus(): SecretStorageStatus {
    const encryptionAvailable = secretEncryptionAvailable();
    if (encryptionAvailable) this.migrateDegradedSecrets();
    let degradedSecretCount = 0;
    try {
      const row = this.app.db
        .prepare("SELECT COUNT(*) AS n FROM settings WHERE value LIKE 'b64:%'")
        .get() as { n?: number } | undefined;
      degradedSecretCount = typeof row?.n === "number" ? row.n : 0;
    } catch {
      degradedSecretCount = 0;
    }
    const degraded = !encryptionAvailable || degradedSecretCount > 0;
    const backend = secretStorageBackend();
    return {
      encryptionAvailable,
      degraded,
      degradedSecretCount,
      backend,
      warning:
        degradedSecretCount > 0
          ? `Secret storage is DEGRADED: ${degradedSecretCount} stored secret(s) ` +
            `(provider/GitHub/MCP tokens) are kept base64-encoded in the local database — ` +
            `readable by anyone with access to your user profile` +
            (backend ? ` (safeStorage backend: ${backend})` : "") +
            `. Install/enable and unlock a system keyring (gnome-keyring/KWallet, or a ` +
            `platform with DPAPI/Keychain); Jin then re-encrypts them automatically.`
          : null,
    };
  }

  private writeRaw(settings: StoredSettings): void {
    setSetting(this.app, SETTINGS_KEY, JSON.stringify(settings));
  }

  /**
   * Apply settings + secret writes in ONE SQLite transaction. Previously
   * the API key row and the settings row were written separately, so a
   * crash/failure between them could leave a new provider endpoint paired
   * with the previous provider's key (sent to the wrong origin on the
   * next call) or a cleared key with stale config.
   */
  private writeAtomic(
    settings: StoredSettings,
    secrets: Array<{ key: string; value: string | null }>,
  ): void {
    // Touch the DB through the reopening accessor first so a closed
    // handle self-heals before we open the transaction on it.
    getSetting(this.app, SETTINGS_KEY);
    const db = this.app.db;
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const secret of secrets) {
        if (secret.value === null) deleteSetting(this.app, secret.key);
        else setSetting(this.app, secret.key, secret.value);
      }
      this.writeRaw(settings);
      db.exec("COMMIT");
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // Transaction already gone; surface the original error.
      }
      throw error;
    }
  }

  get(): AppSettings {
    const raw = this.readRaw();
    // A stored key only counts if it can actually be decrypted; otherwise the
    // provider is effectively unconfigured and requests would silently 401.
    const apiKeyUsable = Boolean(this.getProviderApiKey());
    const searchKeyUsable = Boolean(this.getSearchApiKey());
    return {
      language: raw.language,
      theme: raw.theme,
      glass: raw.glass,
      provider: {
        ...raw.provider,
        hasApiKey: apiKeyUsable,
        hasSearchApiKey: searchKeyUsable,
      },
      providerProfiles: raw.providerProfiles,
      agent: (({ sandboxDefaultMigrated: _marker, ...agent }) => agent)(raw.agent),
      identity: raw.identity,
      ui: raw.ui,
      updates: {
        autoCheck: raw.updates.autoCheck,
        feedUrl: raw.updates.feedUrl,
      },
      storageWarning: this.corrupt?.warning ?? null,
      secretStorage: (() => {
        const s = this.secretStorageStatus();
        return {
          encrypted: s.encryptionAvailable && s.degradedSecretCount === 0,
          backend: s.backend,
          warning: s.warning,
        };
      })(),
    };
  }

  getProviderApiKey(): string | null {
    const stored = getSetting(this.app, API_KEY);
    return stored ? decodeSecret(stored) : null;
  }

  getSearchApiKey(): string | null {
    const stored = getSetting(this.app, SEARCH_API_KEY);
    return stored ? decodeSecret(stored) : null;
  }

  /**
   * Named secrets (GitHub import token, MCP OAuth tokens): same
   * safeStorage encoding as provider keys, main-process only. The
   * renderer only ever learns whether one exists (`hasSecret`), never
   * the value. Names are allowlisted to a safe key shape.
   */
  private secretKey(name: string): string {
    if (!/^[a-z0-9][a-z0-9._-]{0,80}$/i.test(name)) {
      throw new Error(`Invalid secret name: ${name}`);
    }
    return `app.secret.${name}.v1`;
  }

  getSecret(name: string): string | null {
    const stored = getSetting(this.app, this.secretKey(name));
    return stored ? decodeSecret(stored) : null;
  }

  hasSecret(name: string): boolean {
    return Boolean(this.getSecret(name));
  }

  setSecret(name: string, value: string | null): void {
    const key = this.secretKey(name);
    if (value === null || value.trim() === "") deleteSetting(this.app, key);
    else setSetting(this.app, key, encodeSecret(value.trim()));
  }

  /**
   * Backend fail-open state for the sandbox toggle: the isolation levels
   * a command in `root` would actually achieve. The toggle alone does
   * not say whether network/filesystem/read isolation exists on this
   * machine (Windows without helper, failed probes).
   */
  sandboxStatus(root: string): SandboxStatus & { enabled: boolean } {
    return { enabled: this.get().agent.sandbox === true, ...sandboxStatus(root) };
  }

  isAgentConfigured(): boolean {
    return isProviderConfigured(this.get().provider);
  }

  save(patch: SettingsPatch): AppSettings {
    // Corrupt stored settings: refuse every save except the explicit
    // reset-to-defaults recovery, so a routine toggle cannot overwrite the
    // only copy of the original value (already backed up on read).
    this.readRaw();
    if (this.corrupt && patch.resetDefaults !== true) {
      throw new Error(this.corrupt.warning);
    }
    if (patch.resetDefaults === true) {
      // Restore defaults, keeping only identity/actor id. Stored secrets
      // are cleared too: an orphaned key left behind by a reset would be
      // sent to whatever provider is configured next.
      const identity = this.readRaw().identity;
      const fresh = defaults();
      fresh.identity = identity;
      this.writeAtomic(fresh, [
        { key: API_KEY, value: null },
        { key: SEARCH_API_KEY, value: null },
      ]);
      return this.get();
    }
    const raw = this.readRaw();
    const previousProvider = { ...raw.provider };
    const secretWrites: Array<{ key: string; value: string | null }> = [];

    if (isLanguage(patch.language)) raw.language = patch.language;
    if (patch.theme && THEMES.has(patch.theme)) raw.theme = patch.theme;
    if (patch.glass && GLASS.has(patch.glass)) raw.glass = patch.glass;
    if (patch.providerKind && PROVIDER_KINDS.has(patch.providerKind)) {
      raw.provider.kind = patch.providerKind;
    }
    if (typeof patch.providerBaseUrl === "string") {
      raw.provider.baseUrl = patch.providerBaseUrl.trim().replace(/\/+$/, "");
    }
    if (typeof patch.providerModel === "string") {
      raw.provider.model = patch.providerModel.trim();
    }
    if (patch.providerReasoningEffort && REASONING_EFFORTS.has(patch.providerReasoningEffort)) {
      raw.provider.reasoningEffort = patch.providerReasoningEffort;
    }
    if (typeof patch.providerContextWindow === "number") {
      raw.provider.contextWindow = Math.round(
        clamp(patch.providerContextWindow, 1_000, 4_000_000, raw.provider.contextWindow),
      );
    }
    if (typeof patch.providerCompactionRatio === "number") {
      raw.provider.compactionRatio = clamp(
        patch.providerCompactionRatio,
        0.1,
        1,
        raw.provider.compactionRatio,
      );
    }
    if (
      patch.providerCompactionMode &&
      ["auto", "trim", "llm"].includes(patch.providerCompactionMode)
    ) {
      raw.provider.compactionMode = patch.providerCompactionMode;
    }
    if (typeof patch.providerInputPrice === "number") {
      raw.provider.inputPricePerMillion = clamp(
        patch.providerInputPrice,
        0,
        10_000,
        raw.provider.inputPricePerMillion,
      );
    }
    if (typeof patch.providerOutputPrice === "number") {
      raw.provider.outputPricePerMillion = clamp(
        patch.providerOutputPrice,
        0,
        10_000,
        raw.provider.outputPricePerMillion,
      );
    }
    if (patch.providerCacheReadPrice !== undefined) {
      raw.provider.cacheReadPricePerMillion =
        patch.providerCacheReadPrice === null
          ? undefined
          : clamp(patch.providerCacheReadPrice, 0, 10_000, 0);
    }
    if (patch.providerCacheWritePrice !== undefined) {
      raw.provider.cacheWritePricePerMillion =
        patch.providerCacheWritePrice === null
          ? undefined
          : clamp(patch.providerCacheWritePrice, 0, 10_000, 0);
    }
    if (typeof patch.providerSearchEndpoint === "string") {
      raw.provider.searchEndpoint = patch.providerSearchEndpoint.trim();
    }
    if (patch.providerCustomHeaders !== undefined) {
      raw.provider.customHeaders =
        patch.providerCustomHeaders === null
          ? {}
          : Object.fromEntries(
              Object.entries(patch.providerCustomHeaders)
                .filter(([key, value]) => typeof key === "string" && typeof value === "string")
                .map(([key, value]) => [key, value as string]),
            );
    }
    // Provider switch: a stored key belongs to the endpoint/kind it was
    // entered for. Changing kind or baseUrl without supplying a new key
    // in the same patch clears the old key (and custom headers, which
    // may carry Authorization for the old origin) instead of sending it
    // to the new provider. Same for the search endpoint/key pair.
    const providerSwitched =
      raw.provider.kind !== previousProvider.kind ||
      raw.provider.baseUrl !== previousProvider.baseUrl;
    if (providerSwitched && patch.apiKey === undefined) {
      secretWrites.push({ key: API_KEY, value: null });
      if (patch.providerCustomHeaders === undefined) raw.provider.customHeaders = {};
    }
    if (
      raw.provider.searchEndpoint !== previousProvider.searchEndpoint &&
      patch.searchApiKey === undefined
    ) {
      secretWrites.push({ key: SEARCH_API_KEY, value: null });
    }
    if (patch.apiKey !== undefined) {
      secretWrites.push({
        key: API_KEY,
        value:
          patch.apiKey === null || patch.apiKey.trim() === ""
            ? null
            : encodeSecret(patch.apiKey.trim()),
      });
    }
    if (patch.searchApiKey !== undefined) {
      secretWrites.push({
        key: SEARCH_API_KEY,
        value:
          patch.searchApiKey === null || patch.searchApiKey.trim() === ""
            ? null
            : encodeSecret(patch.searchApiKey.trim()),
      });
    }
    // Snapshot the profile after the key so a freshly-typed key is reflected in
    // the profile's hasApiKey flag.
    if (patch.saveProviderProfile?.name) {
      const current = raw.provider;
      const pendingKey = secretWrites.find((write) => write.key === API_KEY);
      const hasKey = pendingKey
        ? pendingKey.value !== null
        : Boolean(getSetting(this.app, API_KEY));
      const profile: ProviderProfile = {
        id: patch.saveProviderProfile.id || ulid(),
        name: patch.saveProviderProfile.name.trim().slice(0, 80) || "Provider",
        kind: current.kind,
        baseUrl: current.baseUrl,
        model: current.model,
        reasoningEffort: current.reasoningEffort,
        contextWindow: current.contextWindow,
        hasApiKey: hasKey,
      };
      const rest = raw.providerProfiles.filter((entry) => entry.id !== profile.id);
      // Dedupe by name: re-saving overwrites the entry with that name.
      const deduped = rest.filter((entry) => entry.name !== profile.name);
      raw.providerProfiles = [profile, ...deduped].slice(0, 32);
    }
    if (patch.deleteProviderProfileId) {
      raw.providerProfiles = raw.providerProfiles.filter(
        (entry) => entry.id !== patch.deleteProviderProfileId,
      );
    }
    if (typeof patch.semanticScan === "boolean") {
      raw.agent.semanticScan = patch.semanticScan;
    }
    if (typeof patch.temperature === "number") {
      raw.agent.temperature = clamp(patch.temperature, 0, 2, raw.agent.temperature);
    }
    if (typeof patch.maxTokens === "number") {
      raw.agent.maxTokens = Math.round(clamp(patch.maxTokens, 512, 32000, raw.agent.maxTokens));
    }
    if (typeof patch.agentMaxWorkers === "number") {
      raw.agent.maxWorkers = Math.round(clamp(patch.agentMaxWorkers, 0, 4, raw.agent.maxWorkers));
    }
    if (typeof patch.agentRtkCompression === "boolean") {
      raw.agent.rtkCompression = patch.agentRtkCompression;
    }
    if (patch.agentSmokeTest === "auto" || patch.agentSmokeTest === "off") {
      raw.agent.smokeTest = patch.agentSmokeTest;
    }
    if (typeof patch.agentSandbox === "boolean") {
      raw.agent.sandbox = patch.agentSandbox;
    }
    if (
      patch.agentPixelDiffMode === "off" ||
      patch.agentPixelDiffMode === "warn" ||
      patch.agentPixelDiffMode === "hard"
    ) {
      raw.agent.pixelDiffMode = patch.agentPixelDiffMode;
    }
    if (typeof patch.agentPixelUpdateBaselines === "boolean") {
      raw.agent.pixelUpdateBaselines = patch.agentPixelUpdateBaselines;
    }
    if (
      patch.agentVisionVerify === "auto" ||
      patch.agentVisionVerify === "on" ||
      patch.agentVisionVerify === "off"
    ) {
      raw.agent.visionVerify = patch.agentVisionVerify;
    }
    if (typeof patch.uiTaskNotifications === "boolean") {
      raw.ui.taskNotifications = patch.uiTaskNotifications;
    }
    if (typeof patch.agentMaxSteps === "number") {
      raw.agent.maxSteps = Math.round(clamp(patch.agentMaxSteps, 4, 128, raw.agent.maxSteps));
    }
    if (typeof patch.agentRepairRounds === "number") {
      raw.agent.repairRounds = Math.round(
        clamp(patch.agentRepairRounds, 0, 5, raw.agent.repairRounds),
      );
    }
    if (typeof patch.agentCommandTimeoutSeconds === "number") {
      raw.agent.commandTimeoutSeconds = Math.round(
        clamp(patch.agentCommandTimeoutSeconds, 5, 600, raw.agent.commandTimeoutSeconds),
      );
    }
    if (typeof patch.agentScanTokenBudget === "number") {
      raw.agent.scanTokenBudget = Math.round(
        clamp(patch.agentScanTokenBudget, 10_000, 2_000_000, raw.agent.scanTokenBudget),
      );
    }
    if (patch.agentL0InputStrategy && L0_STRATEGIES.has(patch.agentL0InputStrategy)) {
      raw.agent.l0InputStrategy = patch.agentL0InputStrategy;
    }
    if (typeof patch.agentL0MaxAttempts === "number") {
      raw.agent.l0MaxAttempts = Math.round(
        clamp(patch.agentL0MaxAttempts, 1, 6, raw.agent.l0MaxAttempts),
      );
    }
    if (typeof patch.agentScanEstimateNotice === "boolean") {
      raw.agent.scanEstimateNotice = patch.agentScanEstimateNotice;
    }
    if (typeof patch.agentScanProgressTokens === "boolean") {
      raw.agent.scanProgressTokens = patch.agentScanProgressTokens;
    }
    if (patch.agentModelTiers && typeof patch.agentModelTiers === "object") {
      raw.agent.modelTiers = normalizeModelTiers({
        ...normalizeModelTiers(raw.agent.modelTiers),
        ...patch.agentModelTiers,
      });
    }
    if (typeof patch.agentImplementationTokenBudget === "number") {
      raw.agent.implementationTokenBudget = Math.round(
        clamp(
          patch.agentImplementationTokenBudget,
          10_000,
          20_000_000,
          raw.agent.implementationTokenBudget ?? 2_000_000,
        ),
      );
    }
    if (typeof patch.agentImplementationBudgetUsd === "number") {
      raw.agent.implementationBudgetUsd = clamp(
        patch.agentImplementationBudgetUsd,
        0,
        100_000,
        raw.agent.implementationBudgetUsd ?? 0,
      );
    }
    if (typeof patch.uiFontScale === "number") {
      raw.ui.fontScale = clamp(patch.uiFontScale, 0.85, 1.3, raw.ui.fontScale);
    }
    if (Array.isArray(patch.importProviderProfiles)) {
      // Imported profiles carry no keys; hasApiKey is forced off so the UI
      // never claims a secret exists on this machine when it does not.
      raw.providerProfiles = normalizeProfiles(
        patch.importProviderProfiles.map((profile) => ({ ...profile, hasApiKey: false })),
        [],
      );
    }
    if (typeof patch.userName === "string" && patch.userName.trim()) {
      raw.identity.name = patch.userName.trim();
    }
    if (typeof patch.userEmail === "string") {
      raw.identity.email = patch.userEmail.trim();
    }
    if (patch.keybindings !== undefined) {
      raw.ui.keybindings = normalizeKeybindingOverrides(patch.keybindings);
    }
    if (typeof patch.reduceMotion === "boolean") {
      raw.ui.reduceMotion = patch.reduceMotion;
    }
    if (typeof patch.updateAutoCheck === "boolean") {
      raw.updates.autoCheck = patch.updateAutoCheck;
    }
    if (typeof patch.updateFeedUrl === "string") {
      // Invalid/non-HTTPS feed URLs are refused, keeping the current feed
      // rather than pointing the updater at an attacker-chosen origin.
      const feed = normalizeFeedUrlSetting(patch.updateFeedUrl);
      if (feed) raw.updates.feedUrl = feed;
    }

    this.writeAtomic(raw, secretWrites);
    return this.get();
  }

  /** Used only for provider calls. Never return this value through IPC. */
  providerConfig(): {
    kind: ProviderSettings["kind"];
    baseUrl: string;
    model: string;
    apiKey: string | null;
    reasoningEffort: ReasoningEffort;
    contextWindow: number;
    compactionRatio: number;
    compactionMode: "auto" | "trim" | "llm";
    inputPricePerMillion: number;
    outputPricePerMillion: number;
    cacheReadPricePerMillion?: number;
    cacheWritePricePerMillion?: number;
    searchEndpoint: string;
    searchApiKey: string | null;
    customHeaders: Record<string, string>;
  } {
    const settings = this.get();
    return {
      kind: settings.provider.kind,
      baseUrl: settings.provider.baseUrl,
      model: settings.provider.model,
      apiKey: this.getProviderApiKey(),
      reasoningEffort: settings.provider.reasoningEffort ?? "auto",
      contextWindow: settings.provider.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
      compactionRatio: settings.provider.compactionRatio ?? DEFAULT_COMPACTION_RATIO,
      compactionMode: settings.provider.compactionMode ?? "auto",
      inputPricePerMillion: settings.provider.inputPricePerMillion ?? 0,
      outputPricePerMillion: settings.provider.outputPricePerMillion ?? 0,
      cacheReadPricePerMillion: settings.provider.cacheReadPricePerMillion,
      cacheWritePricePerMillion: settings.provider.cacheWritePricePerMillion,
      searchEndpoint: settings.provider.searchEndpoint ?? "",
      searchApiKey: this.getSearchApiKey(),
      customHeaders: settings.provider.customHeaders ?? {},
    };
  }

  hostLabel(): string {
    return hostname();
  }
}
