import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  BookOpen,
  Check,
  Copy,
  Cpu,
  Download,
  FileText,
  GitMerge,
  KeyRound,
  Layers3,
  Palette,
  Pencil,
  Plug,
  RefreshCw,
  Search,
  Server,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Terminal,
  Trash2,
  Users,
  Wrench,
} from "lucide-react";
import type {
  AppSettings,
  GlassStrength,
  Language,
  LspStatus,
  MarketplaceExtension,
  MarketplaceSearchResult,
  McpConfigScope,
  McpImportSourceInfo,
  McpServerConfig,
  ProviderModel,
  ReasoningEffort,
  SettingsPatch,
  ThemeMode,
  UpdateState,
} from "../../shared/ipc";
import type { MessageKey, TranslationParams } from "../../shared/i18n";
import type { SettingsTab } from "../state/useJin";
import { useT } from "../lib/i18n";
import { copyText, errorMessage, formatCount, isImeComposing } from "../lib/utils";
import { useJin } from "../state/useJin";
import { ModelField } from "./ModelField";
import { presetFor } from "../../shared/model-presets";
import { Modal, ModalHeader, SectionLabel, Spinner, ToggleSwitch } from "./ui";

const TABS: Array<{ id: SettingsTab; label: MessageKey; icon: typeof Cpu }> = [
  { id: "general", label: "settings.tab.general", icon: SlidersHorizontal },
  { id: "provider", label: "settings.tab.provider", icon: Cpu },
  { id: "team", label: "settings.tab.team", icon: Users },
  { id: "tools", label: "settings.tab.tools", icon: Wrench },
];

type Draft = {
  language: Language;
  theme: ThemeMode;
  glass: GlassStrength;
  reduceMotion: boolean;
  providerKind: AppSettings["provider"]["kind"];
  baseUrl: string;
  model: string;
  reasoningEffort: ReasoningEffort;
  contextWindow: number;
  compactionRatio: number;
  inputPrice: number;
  outputPrice: number;
  searchEndpoint: string;
  customHeaders: string;
  semanticScan: boolean;
  rtkCompression: boolean;
  smokeTest: boolean;
  sandbox: boolean;
  temperature: number;
  maxTokens: number;
  userName: string;
  userEmail: string;
  updateAutoCheck: boolean;
  updateFeedUrl: string;
};

function draftFrom(settings: AppSettings): Draft {
  return {
    language: settings.language,
    theme: settings.theme,
    glass: settings.glass,
    reduceMotion: settings.ui.reduceMotion,
    providerKind: settings.provider.kind,
    baseUrl: settings.provider.baseUrl,
    model: settings.provider.model,
    reasoningEffort: settings.provider.reasoningEffort ?? "auto",
    contextWindow: settings.provider.contextWindow ?? 128_000,
    compactionRatio: settings.provider.compactionRatio ?? 0.8,
    inputPrice: settings.provider.inputPricePerMillion ?? 0,
    outputPrice: settings.provider.outputPricePerMillion ?? 0,
    searchEndpoint: settings.provider.searchEndpoint ?? "",
    customHeaders: Object.entries(settings.provider.customHeaders ?? {})
      .map(([key, value]) => `${key}: ${value}`)
      .join("\n"),
    semanticScan: settings.agent.semanticScan,
    rtkCompression: settings.agent.rtkCompression,
    smokeTest: settings.agent.smokeTest === "auto",
    sandbox: settings.agent.sandbox === true,
    temperature: settings.agent.temperature,
    maxTokens: settings.agent.maxTokens,
    userName: settings.identity.name,
    userEmail: settings.identity.email,
    updateAutoCheck: settings.updates.autoCheck,
    updateFeedUrl: settings.updates.feedUrl,
  };
}

/** Parse a `key: value` per-line textarea into a headers record. */
function parseCustomHeaders(text: string): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const match = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(line.trim());
    if (match?.[1]) headers[match[1]] = match[2].trim();
  }
  return headers;
}

export function updateStatusText(
  update: UpdateState,
  t: (key: MessageKey, params?: TranslationParams) => string,
): string {
  switch (update.status) {
    case "checking":
      return t("settings.updateChecking");
    case "available":
      return update.manual
        ? t("settings.updateManualDetail")
        : t("settings.updateAvailable", {
            version: update.availableVersion ?? "?",
          });
    case "not-available":
      return t("settings.updateNotAvailable");
    case "downloading":
      return t("settings.updateDownloading", {
        percent: Math.round(update.percent ?? 0),
      });
    case "downloaded":
      return t("settings.updateDownloaded", {
        version: update.availableVersion ?? "?",
      });
    case "error":
      return t("settings.updateError", {
        message: update.message ?? "unknown",
      });
    case "disabled": {
      const reason = update.reason
        ? t(`settings.updateReason.${update.reason}` as MessageKey)
        : t("common.noData");
      return t("settings.updateDisabled", { reason });
    }
    default:
      return t("settings.updateCurrent", {
        version: update.currentVersion,
      });
  }
}

export function RulesSection() {
  const t = useT();
  const app = useJin((state) => state.app);
  const [content, setContent] = useState("");
  const [path, setPath] = useState("");
  const [savedContent, setSavedContent] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void window.jin
      .getGlobalAgentsMd()
      .then((result) => {
        if (cancelled) return;
        setContent(result.content);
        setSavedContent(result.content);
        setPath(result.path);
      })
      .catch(() => {
        if (!cancelled) setSaveError("load failed");
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const dirty = content !== savedContent;
  const save = async (): Promise<void> => {
    setSaving(true);
    setSaveError(null);
    try {
      const result = await window.jin.saveGlobalAgentsMd(content);
      setSavedContent(content);
      setPath(result.path);
    } catch (error) {
      setSaveError(errorMessage(error));
    } finally {
      setSaving(false);
    }
  };

  const projectRoot = app?.project?.root;
  return (
    <section>
      <SectionLabel>{t("settings.rules")}</SectionLabel>
      <p className="mt-1 text-[11px] leading-relaxed text-[var(--faint)]">
        {t("settings.rulesHint")}
      </p>
      <textarea
        className="field mt-3 h-36 resize-y font-mono-ui text-[11.5px]"
        value={content}
        onChange={(event) => setContent(event.target.value)}
        placeholder={
          "# Global rules\n\n- Always answer in the user's language.\n- Prefer small, focused modules."
        }
        spellCheck={false}
      />
      <div className="mt-2 flex items-center gap-2">
        <button
          className="btn btn-primary h-8 text-[11px]"
          disabled={!dirty || saving}
          onClick={() => void save()}
        >
          {saving ? <Spinner size={9} /> : <Check size={10} />}
          {dirty ? t("settings.rulesSave") : t("settings.rulesSaved")}
        </button>
        <code className="min-w-0 flex-1 truncate font-mono-ui text-[11px] text-[var(--faint)]">
          {path || "…"}
        </code>
      </div>
      {content.length > 16000 ? (
        <div className="mt-1 text-[11px] leading-relaxed text-[#f5b544]">
          {t("settings.rulesTruncatedHint", { count: content.length })}
        </div>
      ) : null}
      {content.length > 200000 ? (
        <div className="mt-1 text-[11px] text-[var(--danger)]">{t("settings.rulesTooLong")}</div>
      ) : null}
      {saveError ? <div className="mt-1 text-[11px] text-[var(--danger)]">{saveError}</div> : null}
      <div className="hint mt-2 flex items-start gap-1.5">
        <FileText size={9} className="mt-0.5 shrink-0" />
        <span className="min-w-0 break-all">
          {projectRoot
            ? t("settings.rulesProjectPath", { path: `${projectRoot}/AGENTS.md` })
            : t("settings.rulesProjectHint")}
        </span>
      </div>
    </section>
  );
}

function GeneralTab({
  draft,
  setDraft,
  settings,
}: {
  draft: Draft;
  setDraft: (patch: Partial<Draft>) => void;
  settings: AppSettings;
}) {
  const t = useT();
  const app = useJin((state) => state.app);
  const closeProject = useJin((state) => state.closeProject);
  const setSettingsOpen = useJin((state) => state.setSettingsOpen);
  const busy = useJin((state) => state.busy);
  const update = useJin((state) => state.update);
  const checkForUpdates = useJin((state) => state.checkForUpdates);
  const downloadUpdate = useJin((state) => state.downloadUpdate);
  const installUpdate = useJin((state) => state.installUpdate);
  const checking = update?.status === "checking" || update?.status === "downloading";

  return (
    <div className="space-y-6">
      <section>
        <SectionLabel>{t("settings.appearance")}</SectionLabel>
        <div className="mt-2">
          <div className="label">{t("settings.language")}</div>
          <div className="segmented w-full">
            {(["en", "zh"] as const).map((language) => (
              <button
                key={language}
                className={`flex-1 ${draft.language === language ? "active" : ""}`}
                onClick={() => setDraft({ language })}
              >
                {t(language === "en" ? "settings.language.en" : "settings.language.zh")}
              </button>
            ))}
          </div>
          <div className="hint mt-1">{t("settings.languageDetail")}</div>
        </div>
        <div className="mt-3 grid gap-3 sm:grid-cols-2">
          <div>
            <div className="label">{t("settings.theme")}</div>
            <div className="segmented w-full">
              {(["dark", "light", "system"] as const).map((theme) => (
                <button
                  key={theme}
                  className={`flex-1 capitalize ${draft.theme === theme ? "active" : ""}`}
                  onClick={() => setDraft({ theme })}
                >
                  {t(
                    theme === "dark"
                      ? "settings.theme.dark"
                      : theme === "light"
                        ? "settings.theme.light"
                        : "settings.theme.system",
                  )}
                </button>
              ))}
            </div>
          </div>
          <div>
            <div className="label">{t("settings.glass")}</div>
            <div className="segmented w-full">
              {(["off", "subtle", "medium", "strong"] as const).map((glass) => (
                <button
                  key={glass}
                  className={`flex-1 capitalize ${draft.glass === glass ? "active" : ""}`}
                  onClick={() => setDraft({ glass })}
                >
                  {t(
                    glass === "off"
                      ? "settings.glass.off"
                      : glass === "subtle"
                        ? "settings.glass.subtle"
                        : glass === "medium"
                          ? "settings.glass.medium"
                          : "settings.glass.strong",
                  )}
                </button>
              ))}
            </div>
          </div>
        </div>
        <div className="mt-3 flex items-center justify-between gap-2.5 rounded-lg border border-[var(--border)] px-3 py-2.5">
          <div>
            <div className="text-[11.5px] font-semibold">{t("settings.reduceMotion")}</div>
            <div className="mt-0.5 text-[11px] leading-relaxed text-[var(--faint)]">
              {t("settings.reduceMotionDetail")}
            </div>
          </div>
          <ToggleSwitch
            checked={draft.reduceMotion}
            onToggle={(value) => setDraft({ reduceMotion: value })}
            label={t("settings.reduceMotion")}
          />
        </div>
      </section>

      <section>
        <SectionLabel>{t("settings.identity")}</SectionLabel>
        <p className="mt-1 text-[11px] leading-relaxed text-[var(--faint)]">
          {t("settings.identityDetail")}
        </p>
        <div className="mt-2 grid gap-3 sm:grid-cols-2">
          <div>
            <div className="label">{t("settings.name")}</div>
            <input
              className="field"
              value={draft.userName}
              onChange={(event) => setDraft({ userName: event.target.value })}
              placeholder={t("settings.namePlaceholder")}
            />
          </div>
          <div>
            <div className="label">{t("settings.email")}</div>
            <input
              className="field"
              value={draft.userEmail}
              onChange={(event) => setDraft({ userEmail: event.target.value })}
              placeholder={t("settings.emailPlaceholder")}
            />
          </div>
        </div>
        <div className="mt-2">
          <div className="label">{t("settings.actorId")}</div>
          <div className="font-mono-ui rounded-lg border border-[var(--border)] bg-[var(--panel-soft)] px-2.5 py-2 text-[11px] text-[var(--faint)]">
            {settings.identity.actorId}
          </div>
        </div>
      </section>

      <section>
        <SectionLabel>{t("settings.currentProject")}</SectionLabel>
        {app?.project ? (
          <div className="mt-2 inner-panel p-3">
            <div className="flex items-center gap-2">
              <Layers3 size={13} className="text-[var(--accent)]" />
              <span className="text-[11px] font-bold">{app.project.name}</span>
              {app.project.gitBranch ? (
                <span className="chip ml-auto">{app.project.gitBranch}</span>
              ) : null}
            </div>
            <div className="font-mono-ui mt-1 truncate text-[11px] text-[var(--faint)]">
              {app.project.root}
            </div>
            <div className="mt-2 flex flex-wrap gap-1">
              {app.project.languages.map((language) => (
                <span key={language} className="chip text-[10px]">
                  {language}
                </span>
              ))}
              <span className="chip text-[10px]">
                {t("settings.filesScanned", { count: app.scan.files })}
              </span>
              <span className="chip text-[10px]">
                {t("settings.walRecordCount", { count: app.wal.records })}
              </span>
            </div>
            <button
              className="btn mt-3 h-7 text-[11px]"
              disabled={Boolean(busy)}
              onClick={() => {
                void closeProject();
                setSettingsOpen(false);
              }}
            >
              {t("settings.closeProject")}
            </button>
          </div>
        ) : (
          <div className="mt-2 rounded-lg border border-dashed border-[var(--border)] px-3 py-3 text-[11px] text-[var(--faint)]">
            {t("settings.noProject")}
          </div>
        )}
      </section>

      <section>
        <SectionLabel>{t("settings.data")}</SectionLabel>
        <div className="mt-2 grid gap-2 text-[11px] text-[var(--faint)]">
          <div className="flex items-center gap-2">
            <ShieldCheck size={11} className="text-[var(--success)]" />
            {t("settings.dataKeys")}
          </div>
          <div className="flex items-center gap-2">
            <BookOpen size={11} className="text-[var(--violet)]" />
            {t("settings.dataLedger")}
          </div>
        </div>
      </section>

      <section>
        <SectionLabel>{t("settings.updates")}</SectionLabel>
        <p className="mt-1 text-[11px] leading-relaxed text-[var(--faint)]">
          {t("settings.updatesDetail")}
        </p>
        <div className="mt-2 flex items-center justify-between gap-2.5 rounded-lg border border-[var(--border)] px-3 py-2.5">
          <div>
            <div className="text-[11.5px] font-semibold">{t("settings.updateAutoCheck")}</div>
            <div className="mt-0.5 text-[11px] leading-relaxed text-[var(--faint)]">
              {t("settings.updateAutoCheckDetail")}
            </div>
          </div>
          <ToggleSwitch
            checked={draft.updateAutoCheck}
            onToggle={(value) => setDraft({ updateAutoCheck: value })}
            label={t("settings.updateAutoCheck")}
          />
        </div>
        <div className="mt-3">
          <div className="label">{t("settings.updateFeed")}</div>
          <input
            className="field"
            value={draft.updateFeedUrl}
            onChange={(event) => setDraft({ updateFeedUrl: event.target.value })}
            placeholder={t("settings.updateFeedPlaceholder")}
            spellCheck={false}
          />
          <div className="hint mt-1">{t("settings.updateFeedHint")}</div>
        </div>
        {update ? (
          <div className="mt-3 rounded-lg border border-[var(--border)] bg-[var(--panel-soft)] px-3 py-2.5">
            <div className="flex items-start gap-2">
              <RefreshCw
                size={11}
                className={`mt-0.5 shrink-0 text-[var(--accent)] ${checking ? "animate-spin" : ""}`}
              />
              <div className="min-w-0 flex-1">
                <div className="text-[11px] leading-relaxed text-[var(--muted)]">
                  {updateStatusText(update, t)}
                </div>
                {update.status === "downloading" ? (
                  <div className="mt-1.5 h-1 overflow-hidden rounded-full bg-[var(--border)]">
                    <div
                      className="h-full rounded-full bg-[var(--accent)] transition-[width]"
                      style={{ width: `${Math.max(0, Math.min(100, update.percent ?? 0))}%` }}
                    />
                  </div>
                ) : null}
              </div>
            </div>
            <div className="mt-2 flex flex-wrap gap-1.5">
              <button
                className="btn h-8 text-[11px]"
                disabled={!update.canCheck || checking}
                onClick={() => void checkForUpdates()}
              >
                <RefreshCw size={10} />
                {t("settings.updateCheck")}
              </button>
              {update.canDownload ? (
                <button
                  className="btn btn-primary h-8 text-[11px]"
                  onClick={() => void downloadUpdate()}
                >
                  <Download size={10} />
                  {t("settings.updateDownload")}
                </button>
              ) : null}
              {update.canInstall ? (
                <button
                  className="btn btn-primary h-8 text-[11px]"
                  onClick={() => void installUpdate()}
                >
                  <Download size={10} />
                  {update.manual ? t("settings.updateManual") : t("settings.updateInstall")}
                </button>
              ) : null}
            </div>
          </div>
        ) : null}
      </section>

      <RulesSection />
    </div>
  );
}

function ProviderTab({
  draft,
  setDraft,
  settings,
  apiKey,
  setApiKey,
  clearKey,
  setClearKey,
  searchApiKey,
  setSearchApiKey,
  clearSearchKey,
  setClearSearchKey,
  profileName,
  onProfileNameChange,
}: {
  draft: Draft;
  setDraft: (patch: Partial<Draft>) => void;
  settings: AppSettings;
  apiKey: string;
  setApiKey: (value: string) => void;
  clearKey: boolean;
  setClearKey: (value: boolean) => void;
  searchApiKey: string;
  setSearchApiKey: (value: string) => void;
  clearSearchKey: boolean;
  setClearSearchKey: (value: boolean) => void;
  profileName: string;
  onProfileNameChange: (value: string) => void;
}) {
  const t = useT();
  const saveSettings = useJin((state) => state.saveSettings);
  const rtkStatus = useJin((state) => state.rtkStatus);
  const installRtk = useJin((state) => state.installRtk);
  const [models, setModels] = useState<ProviderModel[]>([]);
  const [modelsLoading, setModelsLoading] = useState(false);
  const [modelsMessage, setModelsMessage] = useState<string | null>(null);
  const [logPath, setLogPath] = useState("");
  const [rtk, setRtk] = useState<import("../../shared/ipc").RtkStatus | null>(null);
  const [rtkBusy, setRtkBusy] = useState(false);

  const refreshRtk = useCallback(
    async (forceInstall: boolean) => {
      setRtkBusy(true);
      try {
        if (forceInstall) await installRtk();
        setRtk(await rtkStatus());
      } finally {
        setRtkBusy(false);
      }
    },
    [installRtk, rtkStatus],
  );

  useEffect(() => {
    let cancelled = false;
    void window.jin
      .getLlmLogPath()
      .then((path) => {
        if (!cancelled) setLogPath(path);
      })
      .catch(() => {
        if (!cancelled) setLogPath("");
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    void rtkStatus()
      .then((status) => {
        if (!cancelled) setRtk(status);
      })
      .catch(() => {
        if (!cancelled) setRtk(null);
      });
    return () => {
      cancelled = true;
    };
  }, [rtkStatus]);

  const loadModels = useCallback(async (): Promise<void> => {
    if (draft.providerKind === "none" || !draft.baseUrl.trim()) {
      setModels([]);
      setModelsMessage(null);
      return;
    }
    setModelsLoading(true);
    setModelsMessage(null);
    try {
      const catalog = await window.jin.listModels({
        kind: draft.providerKind,
        baseUrl: draft.baseUrl.trim(),
        apiKey: clearKey ? null : apiKey.trim() ? apiKey : undefined,
      });
      setModels(catalog.models);
      setModelsMessage(catalog.warning ?? null);
    } catch (error) {
      setModels([]);
      setModelsMessage(errorMessage(error));
    } finally {
      setModelsLoading(false);
    }
  }, [apiKey, clearKey, draft.baseUrl, draft.providerKind]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void loadModels();
    }, 600);
    return () => window.clearTimeout(timer);
  }, [loadModels]);

  const selectedModel = models.find((model) => model.id === draft.model);
  const efforts =
    selectedModel?.reasoningEfforts ?? (["auto", "low", "medium", "high"] as ReasoningEffort[]);

  return (
    <div className="space-y-6">
      {/* Provider Protocol — segmented control */}
      <section>
        <div className="label">{t("settings.protocol")}</div>
        <div className="segmented w-full mt-1.5">
          {(
            [
              ["none", t("settings.kind.short.none")],
              ["openai-compatible", t("settings.kind.short.openai")],
              ["openai-responses", t("settings.kind.short.responses")],
              ["anthropic", t("settings.kind.short.anthropic")],
              ["gemini", t("settings.kind.short.gemini")],
              ["ollama", t("settings.kind.short.ollama")],
            ] as const
          ).map(([kind, label]) => (
            <button
              key={kind}
              className={`flex-1 ${draft.providerKind === kind ? "active" : ""}`}
              onClick={() => setDraft({ providerKind: kind as Draft["providerKind"] })}
            >
              {label}
            </button>
          ))}
        </div>
      </section>

      {/* Endpoint & Authentication — 2-col grid */}
      <section>
        <div className="label">{t("settings.endpoint")}</div>
        <div className="mt-2 grid gap-3 sm:grid-cols-2">
          <div>
            <div className="label-row text-[var(--muted)] text-[11px] font-medium">
              {t("settings.apiBase")}
            </div>
            <input
              className="field font-mono-ui mt-1"
              value={draft.baseUrl}
              onChange={(event) => setDraft({ baseUrl: event.target.value })}
              placeholder={
                draft.providerKind === "anthropic"
                  ? "https://api.anthropic.com"
                  : draft.providerKind === "gemini"
                    ? "https://generativelanguage.googleapis.com"
                    : draft.providerKind === "ollama"
                      ? "http://localhost:11434/v1"
                      : "https://api.openai.com/v1"
              }
              disabled={draft.providerKind === "none"}
              spellCheck={false}
            />
            <div className="hint mt-1">
              {t(
                draft.providerKind === "anthropic"
                  ? "settings.baseUrlHint.anthropic"
                  : draft.providerKind === "openai-responses"
                    ? "settings.baseUrlHint.responses"
                    : draft.providerKind === "gemini"
                      ? "settings.baseUrlHint.gemini"
                      : draft.providerKind === "ollama"
                        ? "settings.baseUrlHint.ollama"
                        : "settings.baseUrlHint",
              )}
            </div>
          </div>
          <div>
            <div className="label-row text-[var(--muted)] text-[11px] font-medium">
              <div className="flex items-center justify-between">
                <span>{t("settings.apiKey")}</span>
                {settings.provider.hasApiKey ? (
                  <span className="chip chip-success h-[19px] px-1.5 text-[10px]">
                    {t("settings.storedSecure")}
                  </span>
                ) : null}
              </div>
            </div>
            <div className="mt-1 flex gap-2">
              <input
                className="field font-mono-ui flex-1 min-w-0"
                type="password"
                value={apiKey}
                onChange={(event) => {
                  setApiKey(event.target.value);
                  if (event.target.value) setClearKey(false);
                }}
                placeholder={
                  settings.provider.hasApiKey
                    ? t("settings.storedKeyPlaceholder")
                    : t("settings.apiKeyPlaceholder")
                }
                autoComplete="off"
                disabled={draft.providerKind === "none"}
              />
              {settings.provider.hasApiKey ? (
                <button
                  className={`btn h-[34px] shrink-0 px-2 text-[11px] ${clearKey ? "btn-danger" : ""}`}
                  onClick={() => {
                    setClearKey(!clearKey);
                    setApiKey("");
                  }}
                  title={t("settings.deleteKeyTitle")}
                >
                  <Trash2 size={12} />
                  {clearKey ? t("settings.willDelete") : t("settings.clear")}
                </button>
              ) : null}
            </div>
            <div className="hint mt-1 flex items-center gap-1.5">
              <KeyRound size={9} />
              {t("settings.keyHint")}
            </div>
          </div>
        </div>
      </section>

      {/* Model Selection & Discovery */}
      <section>
        <div className="label">{t("settings.model")}</div>
        <div className="mt-1.5">
          <ModelField
            models={models}
            value={draft.model}
            loading={modelsLoading}
            disabled={draft.providerKind === "none"}
            onRefresh={() => void loadModels()}
            onChange={(next, found) => {
              const preset = presetFor(next);
              setDraft({
                model: next,
                contextWindow: found?.contextWindow ?? preset?.contextWindow ?? draft.contextWindow,
                inputPrice:
                  draft.inputPrice > 0 ? draft.inputPrice : (preset?.inputPricePerMillion ?? 0),
                outputPrice:
                  draft.outputPrice > 0 ? draft.outputPrice : (preset?.outputPricePerMillion ?? 0),
                ...(found && !found.reasoningEfforts.includes(draft.reasoningEffort)
                  ? { reasoningEffort: "auto" as ReasoningEffort }
                  : {}),
              });
            }}
            hint={
              modelsMessage
                ? modelsMessage
                : models.length > 0
                  ? t("settings.modelsFound", { count: models.length })
                  : t("settings.modelsHint")
            }
          />
        </div>

        {/* 3-column parameter strip */}
        <div className="mt-2.5 grid grid-cols-3 gap-2.5">
          <div className="rounded-lg border border-[var(--border)] bg-[var(--panel-soft)] px-3 py-2.5">
            <div className="text-[10.5px] text-[var(--faint)]">
              {t("settings.paramStrip.context")}
            </div>
            <div className="font-mono-ui mt-0.5 text-[12px] font-semibold text-[var(--text)]">
              {draft.contextWindow.toLocaleString()}
            </div>
            <input
              type="number"
              className="field h-6 font-mono-ui mt-1.5 text-[11px]"
              min={1000}
              max={4_000_000}
              step={1000}
              value={draft.contextWindow}
              onChange={(event) =>
                setDraft({ contextWindow: Number(event.target.value) || 128_000 })
              }
              disabled={draft.providerKind === "none"}
            />
          </div>
          <div className="rounded-lg border border-[var(--border)] bg-[var(--panel-soft)] px-3 py-2.5">
            <div className="text-[10.5px] text-[var(--faint)]">
              {t("settings.paramStrip.compaction")}
            </div>
            <div className="font-mono-ui mt-0.5 text-[12px] font-semibold text-[var(--text)]">
              {Math.round(draft.compactionRatio * 100)}%
            </div>
            <input
              type="range"
              min={10}
              max={100}
              step={5}
              value={Math.round(draft.compactionRatio * 100)}
              onChange={(event) => setDraft({ compactionRatio: Number(event.target.value) / 100 })}
              className="mt-1.5 w-full accent-[var(--accent)]"
              disabled={draft.providerKind === "none"}
            />
          </div>
          <div className="rounded-lg border border-[var(--border)] bg-[var(--panel-soft)] px-3 py-2.5">
            <div className="text-[10.5px] text-[var(--faint)]">
              {t("settings.paramStrip.effort")}
            </div>
            <div className="segmented w-full mt-1.5">
              {efforts.map((effort) => (
                <button
                  key={effort}
                  className={`flex-1 capitalize text-[11px] ${
                    draft.reasoningEffort === effort ? "active" : ""
                  }`}
                  onClick={() => setDraft({ reasoningEffort: effort })}
                  disabled={draft.providerKind === "none"}
                >
                  {t(
                    effort === "auto"
                      ? "chat.effort.auto"
                      : effort === "low"
                        ? "chat.effort.low"
                        : effort === "medium"
                          ? "chat.effort.medium"
                          : "chat.effort.high",
                  )}
                </button>
              ))}
            </div>
          </div>
        </div>
      </section>

      {/* Agent Execution Controls */}
      <section className="border-t border-[var(--border)] pt-4 space-y-2">
        <div className="text-[11.5px] font-semibold text-[var(--muted)]">
          {t("settings.agentControls")}
        </div>
        <div className="flex items-center justify-between gap-2.5 rounded-lg border border-[var(--border)] px-3 py-2.5">
          <div>
            <div className="text-[11.5px] font-semibold text-[var(--text)]">
              {t("settings.semanticScan")}
            </div>
            <div className="mt-0.5 text-[11px] leading-relaxed text-[var(--faint)]">
              {t("settings.semanticScanDetail")}
            </div>
          </div>
          <ToggleSwitch
            checked={draft.semanticScan}
            onToggle={(value) => setDraft({ semanticScan: value })}
            label={t("settings.semanticScan")}
          />
        </div>
        <div className="flex items-center justify-between gap-2.5 rounded-lg border border-[var(--border)] px-3 py-2.5">
          <div>
            <div className="text-[11.5px] font-semibold text-[var(--text)]">
              {t("settings.rtkCompression")}
            </div>
            <div className="mt-0.5 text-[11px] leading-relaxed text-[var(--faint)]">
              {t("settings.rtkCompressionDetail")}
            </div>
          </div>
          <ToggleSwitch
            checked={draft.rtkCompression}
            onToggle={(value) => setDraft({ rtkCompression: value })}
            label={t("settings.rtkCompression")}
          />
        </div>
        <div className="flex items-center justify-between gap-2.5 rounded-lg border border-[var(--border)] px-3 py-2.5">
          <div>
            <div className="text-[11.5px] font-semibold text-[var(--text)]">
              {t("settings.smokeTest")}
            </div>
            <div className="mt-0.5 text-[11px] leading-relaxed text-[var(--faint)]">
              {t("settings.smokeTestDetail")}
            </div>
          </div>
          <ToggleSwitch
            checked={draft.smokeTest}
            onToggle={(value) => setDraft({ smokeTest: value })}
            label={t("settings.smokeTest")}
          />
        </div>
        <div className="flex items-center justify-between gap-2.5 rounded-lg border border-[var(--border)] px-3 py-2.5">
          <div>
            <div className="text-[11.5px] font-semibold text-[var(--text)]">
              {t("settings.sandbox")}
            </div>
            <div className="mt-0.5 text-[11px] leading-relaxed text-[var(--faint)]">
              {t("settings.sandboxDetail")}
            </div>
          </div>
          <ToggleSwitch
            checked={draft.sandbox}
            onToggle={(value) => setDraft({ sandbox: value })}
            label={t("settings.sandbox")}
          />
        </div>
        {draft.rtkCompression ? (
          <div className="rounded-lg border border-[var(--border)] bg-[var(--panel-soft)] px-3 py-2.5">
            <div className="flex items-center gap-2 text-[11px]">
              <span
                className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                  rtk?.installed ? "bg-[var(--success)]" : "bg-amber-400"
                }`}
              />
              <span className="min-w-0 flex-1 text-[var(--muted)]">
                {rtk?.installed
                  ? t("settings.rtkReady", { version: rtk.version ?? "" })
                  : t("settings.rtkMissing")}
              </span>
              {rtk?.installed ? (
                <button
                  className="btn h-6 shrink-0 px-2 text-[11px]"
                  disabled={rtkBusy}
                  onClick={() => void refreshRtk(false)}
                >
                  {t("settings.rtkRecheck")}
                </button>
              ) : (
                <button
                  className="btn btn-primary h-6 shrink-0 px-2 text-[11px]"
                  disabled={rtkBusy}
                  onClick={() => void refreshRtk(true)}
                >
                  {rtkBusy ? t("settings.rtkInstalling") : t("settings.rtkInstall")}
                </button>
              )}
            </div>
          </div>
        ) : null}
      </section>

      {/* Additional provider parameters (temperature, max tokens, compaction mode, prices, search, headers) */}
      <section className="border-t border-[var(--border)] pt-4 space-y-3">
        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <div className="label">{t("settings.compactionMode")}</div>
            <div className="segmented w-full mt-1.5">
              {(["auto", "trim", "llm"] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  className={`segment ${
                    (settings.provider.compactionMode ?? "auto") === mode ? "active" : ""
                  }`}
                  onClick={() => void saveSettings({ providerCompactionMode: mode })}
                >
                  {t(`settings.compactionMode.${mode}` as MessageKey)}
                </button>
              ))}
            </div>
            <div className="hint mt-1">{t("settings.compactionModeHint")}</div>
          </div>
          <div>
            <div className="label label-row">
              <span>{t("settings.temperature")}</span>
              <span className="font-mono-ui text-[var(--text)]">
                {draft.temperature.toFixed(2)}
              </span>
            </div>
            <input
              type="range"
              min={0}
              max={2}
              step={0.05}
              value={draft.temperature}
              onChange={(event) => setDraft({ temperature: Number(event.target.value) })}
              className="w-full accent-[var(--accent)] mt-1.5"
            />
            <div className="hint">{t("settings.temperatureHint")}</div>
          </div>
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <div className="label">{t("settings.maxTokens")}</div>
            <input
              className="field font-mono-ui"
              type="number"
              min={512}
              max={32000}
              step={256}
              value={draft.maxTokens}
              onChange={(event) => setDraft({ maxTokens: Number(event.target.value) || 8000 })}
            />
            <div className="hint mt-1">{t("settings.maxTokensHint")}</div>
          </div>
          <div>
            <div className="label">{t("settings.inputPrice")}</div>
            <input
              className="field font-mono-ui"
              type="number"
              min={0}
              step="0.01"
              value={draft.inputPrice}
              onChange={(event) => {
                const value = Number(event.target.value);
                setDraft({ inputPrice: Number.isFinite(value) ? Math.max(0, value) : 0 });
              }}
              disabled={draft.providerKind === "none"}
            />
            <div className="label mt-2">{t("settings.outputPrice")}</div>
            <input
              className="field font-mono-ui mt-1"
              type="number"
              min={0}
              step="0.01"
              value={draft.outputPrice}
              onChange={(event) => {
                const value = Number(event.target.value);
                setDraft({ outputPrice: Number.isFinite(value) ? Math.max(0, value) : 0 });
              }}
              disabled={draft.providerKind === "none"}
            />
            <div className="hint mt-1">{t("settings.priceHint")}</div>
          </div>
        </div>

        <div>
          <div className="label">{t("settings.searchEndpoint")}</div>
          <input
            className="field font-mono-ui"
            value={draft.searchEndpoint}
            onChange={(event) => setDraft({ searchEndpoint: event.target.value })}
            placeholder="https://api.brave.com/res/v1/web/search"
            disabled={draft.providerKind === "none"}
          />
          <div className="hint mt-1 flex items-center gap-1.5">
            <Search size={9} />
            {t("settings.searchEndpointHint")}
          </div>
          <div className="mt-1.5 flex items-center gap-2">
            <input
              className="field font-mono-ui flex-1 min-w-0"
              type="password"
              value={searchApiKey}
              onChange={(event) => {
                setSearchApiKey(event.target.value);
                if (event.target.value) setClearSearchKey(false);
              }}
              placeholder={
                settings.provider.hasSearchApiKey
                  ? t("settings.storedKeyPlaceholder")
                  : t("settings.searchKeyPlaceholder")
              }
              autoComplete="off"
            />
            {settings.provider.hasSearchApiKey ? (
              <button
                className={`btn h-[34px] shrink-0 px-2 text-[11px] ${clearSearchKey ? "btn-danger" : ""}`}
                onClick={() => {
                  setClearSearchKey(!clearSearchKey);
                  setSearchApiKey("");
                }}
                title={t("settings.deleteKeyTitle")}
              >
                <Trash2 size={12} />
                {clearSearchKey ? t("settings.willDelete") : t("settings.clear")}
              </button>
            ) : null}
          </div>
        </div>

        <div>
          <div className="label">{t("settings.customHeaders")}</div>
          <textarea
            className="field h-16 resize-y font-mono-ui text-[11px]"
            value={draft.customHeaders}
            onChange={(event) => setDraft({ customHeaders: event.target.value })}
            placeholder={"X-Organization: org-id\nX-Project: proj-id"}
            spellCheck={false}
            disabled={draft.providerKind === "none"}
          />
          <div className="hint mt-1">{t("settings.customHeadersHint")}</div>
        </div>

        <div>
          <div className="label">{t("settings.savedProviders")}</div>
          {settings.providerProfiles.length === 0 ? (
            <div className="hint">{t("settings.savedProvidersEmpty")}</div>
          ) : (
            <div className="mt-1.5 space-y-1.5">
              {settings.providerProfiles.map((profile) => (
                <div
                  key={profile.id}
                  className="flex items-center gap-2 rounded-lg border border-[var(--border)] bg-[var(--panel)]/70 px-2.5 py-1.5"
                >
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[11px] font-semibold text-[var(--text)]">
                      {profile.name}
                    </div>
                    <div className="truncate font-mono-ui text-[11px] text-[var(--faint)]">
                      {profile.kind} · {profile.model}
                      {profile.hasApiKey ? " · " + t("settings.stored") : ""}
                    </div>
                  </div>
                  <button
                    className="btn h-8 shrink-0 px-2.5 text-[11px]"
                    onClick={() =>
                      setDraft({
                        providerKind: profile.kind,
                        baseUrl: profile.baseUrl,
                        model: profile.model,
                        reasoningEffort: profile.reasoningEffort,
                        ...(profile.contextWindow ? { contextWindow: profile.contextWindow } : {}),
                      })
                    }
                    title={t("settings.applyProfile")}
                  >
                    <Plug size={10} />
                    {t("settings.apply")}
                  </button>
                  <button
                    className="btn h-6 shrink-0 px-1.5 text-[11px] text-[var(--faint)] hover:text-[var(--danger)]"
                    onClick={() => void saveSettings({ deleteProviderProfileId: profile.id })}
                    title={t("settings.deleteProfile")}
                  >
                    <Trash2 size={10} />
                  </button>
                </div>
              ))}
            </div>
          )}
          <div className="mt-2">
            <input
              className="field h-7 w-full text-[11px]"
              value={profileName}
              onChange={(event) => onProfileNameChange(event.target.value)}
              placeholder={t("settings.profilePlaceholder")}
              disabled={draft.providerKind === "none"}
            />
            <div className="hint mt-1">{t("settings.saveProfileHint")}</div>
          </div>
        </div>
      </section>

      {/* Request & Telemetry Logs — flex row */}
      <section className="border-t border-[var(--border)] pt-4 flex items-center justify-between gap-3">
        <div>
          <div className="text-[11.5px] font-semibold text-[var(--muted)]">
            {t("settings.logsSection")}
          </div>
          <div className="mt-0.5 text-[11px] text-[var(--faint)]">
            {t("settings.logsTelemetry")}
          </div>
          <div className="mt-1.5 flex items-center gap-2">
            <code className="min-w-0 truncate font-mono-ui text-[11px] text-[var(--faint)]">
              {logPath || "…"}
            </code>
          </div>
        </div>
        <button
          className="btn h-8 shrink-0 px-2.5 text-[11px]"
          onClick={() => void window.jin.openLlmLogFolder()}
        >
          <Terminal size={10} />
          {t("settings.logsOpenJsonl")}
        </button>
      </section>

      {/* Tool requirement hint */}
      {draft.providerKind !== "none" ? (
        <div className="flex items-start gap-2 rounded-lg border border-[var(--border)] bg-[var(--panel-soft)] p-2.5 text-[11px] leading-relaxed text-[var(--faint)]">
          <Wrench size={10} className="mt-0.5 shrink-0" />
          <span>{t("settings.toolsRequired")}</span>
        </div>
      ) : null}

      {/* Provider privacy note */}
      {draft.providerKind !== "none" ? (
        <div className="flex items-start gap-2 rounded-lg border border-[var(--border)] bg-[var(--panel-soft)] p-2.5 text-[11px] leading-relaxed text-[var(--faint)]">
          <Sparkles size={11} className="mt-0.5 shrink-0 text-[var(--accent)]" />
          {t("settings.providerPrivacy")}
        </div>
      ) : null}
    </div>
  );
}

export function TeamTab() {
  const t = useT();
  const app = useJin((state) => state.app);
  const installMergeDriver = useJin((state) => state.installMergeDriver);
  const getMergeInstructions = useJin((state) => state.getMergeInstructions);
  const notify = useJin((state) => state.notify);
  const busy = useJin((state) => state.busy);
  const [instructions, setInstructions] = useState("");
  const [loading, setLoading] = useState(false);

  const loadInstructions = async (): Promise<void> => {
    setLoading(true);
    const text = await getMergeInstructions();
    setInstructions(text ?? "");
    setLoading(false);
  };

  return (
    <div className="space-y-6">
      <section>
        <SectionLabel>{t("settings.teamDriver")}</SectionLabel>
        <p className="mt-1 text-[11px] leading-relaxed text-[var(--faint)]">
          {t("settings.teamDriverDetail")}
        </p>
        <div className="mt-3 flex flex-wrap gap-2">
          <button
            className="btn"
            disabled={Boolean(busy)}
            onClick={() => void installMergeDriver()}
          >
            <GitMerge size={13} />
            {t("settings.installDriver")}
          </button>
          <button className="btn" disabled={loading} onClick={() => void loadInstructions()}>
            {loading ? <Spinner size={12} /> : <BookOpen size={12} />}
            {t("settings.showSetup")}
          </button>
          {instructions ? (
            <button
              className="btn btn-ghost"
              onClick={async () => {
                const ok = await copyText(instructions);
                notify(
                  ok ? "success" : "error",
                  ok ? t("settings.instructionsCopied") : t("common.copyFailed"),
                );
              }}
            >
              <Copy size={12} />
              {t("common.copy")}
            </button>
          ) : null}
        </div>
        {instructions ? (
          <pre className="font-mono-ui mt-3 max-h-[260px] overflow-auto whitespace-pre-wrap rounded-lg border border-[var(--border)] bg-[var(--code-bg)] p-3 text-[11px] leading-relaxed text-[var(--muted)]">
            {instructions}
          </pre>
        ) : null}
        <div className="mt-3 grid gap-2 text-[11px] text-[var(--faint)] sm:grid-cols-2">
          <div className="inner-panel flex items-start gap-2 p-2.5">
            <Check size={11} className="mt-0.5 shrink-0 text-[var(--success)]" />
            {t("settings.gitattributes")}
          </div>
          <div className="inner-panel flex items-start gap-2 p-2.5">
            <Terminal size={11} className="mt-0.5 shrink-0 text-[var(--violet)]" />
            {t("settings.gitConfig")}
          </div>
        </div>
      </section>

      <section>
        <SectionLabel>{t("settings.currentLedger")}</SectionLabel>
        <div className="mt-2 grid gap-2 sm:grid-cols-3">
          <div className="inner-panel p-2.5">
            <div className="text-[11px] tracking-wide text-[var(--faint)] uppercase">
              {t("settings.ledger.records")}
            </div>
            <div className="font-mono-ui mt-0.5 text-[16px] font-bold">{app?.wal.records ?? 0}</div>
          </div>
          <div className="inner-panel p-2.5">
            <div className="text-[11px] tracking-wide text-[var(--faint)] uppercase">
              {t("settings.ledger.versions")}
            </div>
            <div className="font-mono-ui mt-0.5 text-[16px] font-bold">
              {app?.snapshot ? Object.keys(app.snapshot.versions).length : 0}
            </div>
          </div>
          <div className="inner-panel p-2.5">
            <div className="text-[11px] tracking-wide text-[var(--faint)] uppercase">
              {t("settings.ledger.conflicts")}
            </div>
            <div
              className={`font-mono-ui mt-0.5 text-[16px] font-bold ${
                (app?.wal.conflicts.length ?? 0) > 0 ? "text-[var(--danger)]" : ""
              }`}
            >
              {app?.wal.conflicts.length ?? 0}
            </div>
          </div>
        </div>
        {(app?.wal.conflicts.length ?? 0) > 0 ? (
          <div className="mt-2 max-h-[170px] space-y-1 overflow-auto">
            {app?.wal.conflicts.map((conflict, index) => (
              <div
                key={`${conflict.code}:${index}:${conflict.recordIds.join(",")}`}
                className="rounded-lg border border-[var(--danger)]/25 bg-[var(--danger)]/[0.06] p-2 text-[11px] leading-relaxed text-[var(--muted)]"
              >
                <strong className="text-[var(--danger)]">{conflict.code}</strong> {conflict.message}
              </div>
            ))}
          </div>
        ) : (
          <div className="mt-2 flex items-center gap-2 text-[11px] text-[var(--success)]">
            <ShieldCheck size={11} /> {t("settings.noConflicts")}
          </div>
        )}
      </section>

      <section>
        <SectionLabel>{t("settings.collaboration")}</SectionLabel>
        <div className="mt-2 rounded-lg border border-[var(--border)] bg-[var(--panel-soft)] p-3 text-[11px] leading-relaxed text-[var(--faint)]">
          {t("settings.collaborationDetail")}
        </div>
      </section>
    </div>
  );
}

interface McpEditorProps {
  /** Empty name means "add a new server". A real name means "edit this". */
  server: { name: string; transport: "stdio" | "http" | "sse" };
  scope: McpConfigScope;
  inline?: boolean;
  onClose: () => void;
}

function McpEditor({ server, scope, inline = false, onClose }: McpEditorProps) {
  const t = useT();
  const mcpUpsert = useJin((state) => state.mcpUpsert);
  const mcpRemove = useJin((state) => state.mcpRemove);
  const mcpReadLayer = useJin((state) => state.mcpReadLayer);

  // Pull the raw record for this server so the form pre-fills with current values.
  const [config, setConfig] = useState<McpServerConfig>({});
  const [loading, setLoading] = useState(server.name !== "");
  const [name, setName] = useState(server.name);

  useEffect(() => {
    if (server.name === "") {
      // "Add" mode — nothing to load, just start with a clean config.
      setConfig({});
      setLoading(false);
      return;
    }
    void (async () => {
      const layer = await mcpReadLayer(scope);
      if (!layer) return;
      const found = layer.find((item) => item.name === server.name);
      if (found) setConfig(found.config);
      setLoading(false);
    })();
  }, [server.name, scope, mcpReadLayer]);

  const isAdding = server.name === "";

  // Snapshot at dispatch: closing after the save must not wipe edits made
  // during the IPC window. If the form changed meanwhile, stay open with
  // those edits (the saved snapshot is already persisted).
  const formRef = useRef({ name, config });
  formRef.current = { name, config };
  const [saving, setSaving] = useState(false);

  const save = async (): Promise<void> => {
    const trimmed = name.trim();
    if (!trimmed || saving) return;
    const snapshot = JSON.stringify({ name, config });
    const next: McpServerConfig = { ...config };
    if (!next.command && !next.url) next.disabled = true;
    setSaving(true);
    try {
      await mcpUpsert(scope, trimmed, next);
      if (JSON.stringify(formRef.current) === snapshot) onClose();
    } finally {
      setSaving(false);
    }
  };

  const remove = async (): Promise<void> => {
    if (saving) return;
    const snapshot = JSON.stringify({ name, config });
    setSaving(true);
    try {
      await mcpRemove(scope, server.name);
      if (JSON.stringify(formRef.current) === snapshot) onClose();
    } finally {
      setSaving(false);
    }
  };

  const patch = (delta: Partial<McpServerConfig>): void =>
    setConfig((current) => ({ ...current, ...delta }));

  return (
    <div
      className={`${inline ? "" : "mt-2 "}rounded-lg border border-[var(--accent)]/45 bg-[var(--panel-soft)] p-3`}
    >
      <div className="flex items-center gap-1.5 text-[11.5px] font-semibold text-[var(--text)]">
        <Pencil size={11} className="text-[var(--accent)]" />
        <span>
          {isAdding ? t("settings.mcp.addTitle") : `${t("settings.mcp.edit")}: ${server.name}`}
        </span>
        <span className="chip ml-auto h-[19px] px-1.5 text-[10px]">
          {t(scope === "user" ? "settings.mcp.layer.user" : "settings.mcp.layer.project")}
        </span>
      </div>
      {loading ? (
        <div className="mt-2.5 flex items-center gap-1.5 text-[11px] text-[var(--faint)]">
          <Spinner size={10} /> …
        </div>
      ) : (
        <div className="mt-2.5 space-y-2.5">
          <label className="block">
            <span className="mb-1 block text-[11px] font-medium text-[var(--muted)]">
              {t("settings.mcp.serverName")}
            </span>
            <input
              className="field font-mono-ui"
              value={name}
              onChange={(event) => setName(event.target.value)}
              disabled={!isAdding}
              placeholder="my-server"
            />
          </label>
          <div className="grid grid-cols-2 gap-2.5">
            <div>
              <span className="mb-1 block text-[11px] font-medium text-[var(--muted)]">
                {t("settings.mcp.transport")}
              </span>
              <div className="grid h-[36px] grid-cols-3 rounded-lg border border-[var(--border)] bg-[var(--panel)] p-0.5">
                {(["stdio", "http", "sse"] as const).map((transport) => {
                  const active =
                    (config.transport ?? (config.url ? "http" : "stdio")) === transport;
                  return (
                    <button
                      key={transport}
                      type="button"
                      className={`h-full rounded-md text-[11px] font-medium transition-colors ${
                        active
                          ? "bg-[var(--control-hover)] text-[var(--text)]"
                          : "text-[var(--muted)] hover:text-[var(--text)]"
                      }`}
                      onClick={() =>
                        patch({
                          transport,
                          ...(transport === "stdio" ? { url: undefined } : {}),
                        })
                      }
                    >
                      {transport}
                    </button>
                  );
                })}
              </div>
            </div>
            <label className="block">
              <span className="mb-1 block text-[11px] font-medium text-[var(--muted)]">
                {(config.transport ?? "stdio") === "stdio"
                  ? t("settings.mcp.command")
                  : t("settings.mcp.url")}
              </span>
              <input
                className="field font-mono-ui"
                value={
                  (config.transport ?? "stdio") === "stdio"
                    ? (config.command ?? "")
                    : (config.url ?? "")
                }
                onChange={(event) =>
                  patch(
                    (config.transport ?? "stdio") === "stdio"
                      ? { command: event.target.value }
                      : { url: event.target.value },
                  )
                }
                placeholder={
                  (config.transport ?? "stdio") === "stdio"
                    ? "npx -y @modelcontextprotocol/server-…"
                    : "https://…"
                }
              />
            </label>
          </div>
          {(config.transport ?? "stdio") === "stdio" ? (
            <>
              <label className="block">
                <span className="mb-1 block text-[11px] font-medium text-[var(--muted)]">
                  {t("settings.mcp.args")}
                </span>
                <input
                  className="field font-mono-ui"
                  value={(config.args ?? []).join(" ")}
                  onChange={(event) =>
                    patch({
                      args: event.target.value
                        .split(/\s+/)
                        .filter(Boolean)
                        .map((part) => part.trim()),
                    })
                  }
                  placeholder="--stdio"
                />
              </label>
              <label className="block">
                <span className="mb-1 block text-[11px] font-medium text-[var(--muted)]">
                  {t("settings.mcp.env")}
                </span>
                <textarea
                  className="field font-mono-ui min-h-[60px]"
                  value={Object.entries(config.env ?? {})
                    .map(([k, v]) => `${k}=${v}`)
                    .join("\n")}
                  onChange={(event) => {
                    const next: Record<string, string> = {};
                    for (const line of event.target.value.split("\n")) {
                      const idx = line.indexOf("=");
                      if (idx < 1) continue;
                      const key = line.slice(0, idx).trim();
                      const value = line.slice(idx + 1).trim();
                      if (key) next[key] = value;
                    }
                    patch({ env: next });
                  }}
                  placeholder="TOKEN=…"
                />
              </label>
            </>
          ) : null}
          <div className="flex items-center gap-1.5 pt-1.5">
            {!isAdding ? (
              <button
                className="btn h-8 px-2.5 text-[11px] text-[var(--danger)]"
                onClick={() => void remove()}
              >
                <Trash2 size={10} /> {t("settings.mcp.remove")}
              </button>
            ) : null}
            <div className="ml-auto flex items-center gap-1.5">
              <button className="btn h-8 px-2.5 text-[11px]" onClick={onClose}>
                {t("settings.mcp.cancel")}
              </button>
              <button
                className="btn btn-primary h-8 px-3 text-[11px]"
                onClick={() => void save()}
                disabled={name.trim() === "" || saving}
              >
                <Check size={10} /> {t("settings.mcp.save")}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

interface McpImportRow {
  name: string;
  config: McpServerConfig;
}

export function ToolsTab() {
  const t = useT();
  const app = useJin((state) => state.app);
  const refreshTools = useJin((state) => state.refreshTools);
  const searchExtensions = useJin((state) => state.searchExtensions);
  const installLspExtension = useJin((state) => state.installLspExtension);
  const uninstallLspExtension = useJin((state) => state.uninstallLspExtension);
  const mcpImportSources = useJin((state) => state.mcpImportSources);
  const mcpImport = useJin((state) => state.mcpImport);
  const mcpReadImport = useJin((state) => state.mcpReadImport);
  const mcpRemove = useJin((state) => state.mcpRemove);
  const notify = useJin((state) => state.notify);
  const [refreshing, setRefreshing] = useState(false);
  const [query, setQuery] = useState("language server");
  const [results, setResults] = useState<MarketplaceSearchResult | null>(null);
  const [searching, setSearching] = useState(false);
  const [installing, setInstalling] = useState<string | null>(null);
  // MCP editor / import state.
  const [editingServer, setEditingServer] = useState<{
    name: string;
    transport: "stdio" | "http" | "sse";
  } | null>(null);
  const [importSources, setImportSources] = useState<McpImportSourceInfo[]>([]);
  const [importPreview, setImportPreview] = useState<Record<string, McpImportRow[]>>({});
  const [importing, setImporting] = useState(false);
  const [importSource, setImportSource] = useState<McpImportSourceInfo["id"] | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [scope, setScope] = useState<McpConfigScope>(app?.project ? "project" : "user");
  const [expandedTools, setExpandedTools] = useState<Record<string, boolean>>({});
  const autoSearch = useRef(false);
  const tools = app?.tools;

  const refresh = async (): Promise<void> => {
    setRefreshing(true);
    await refreshTools();
    setRefreshing(false);
  };

  const runSearch = useCallback(
    async (text: string): Promise<void> => {
      setSearching(true);
      const found = await searchExtensions(text, 12);
      setSearching(false);
      if (found) setResults(found);
    },
    [searchExtensions],
  );

  useEffect(() => {
    if (autoSearch.current) return;
    autoSearch.current = true;
    void runSearch("language server");
  }, [runSearch]);

  const updateInstalled = (
    id: string,
    installed: boolean,
    extension: MarketplaceExtension | null,
  ): void => {
    setResults((current) =>
      current
        ? {
            ...current,
            extensions: current.extensions.map((item) =>
              item.id === id
                ? {
                    ...item,
                    installed,
                    installedVersion: installed ? (extension?.version ?? item.version) : undefined,
                    server: installed ? (extension?.server ?? null) : null,
                  }
                : item,
            ),
          }
        : current,
    );
  };

  const install = async (extension: MarketplaceExtension): Promise<void> => {
    setInstalling(extension.id);
    const result = await installLspExtension(extension.id);
    setInstalling(null);
    if (result?.ok) updateInstalled(extension.id, true, result.extension);
  };

  const remove = async (extension: MarketplaceExtension): Promise<void> => {
    setInstalling(extension.id);
    const result = await uninstallLspExtension(extension.id);
    setInstalling(null);
    if (result?.ok) updateInstalled(extension.id, false, null);
  };

  const copy = async (text: string, label: string): Promise<void> => {
    const ok = await copyText(text);
    notify(ok ? "success" : "error", ok ? t("common.copied", { label }) : t("common.copyFailed"));
  };

  // Load MCP import sources once, and pre-fetch a preview for sources that have a file.
  useEffect(() => {
    void (async () => {
      const sources = await mcpImportSources();
      setImportSources(sources);
      const preview: Record<string, McpImportRow[]> = {};
      for (const source of sources.filter((item) => item.path)) {
        preview[source.id] = (await mcpReadImport(source.id)).map((row) => ({
          name: row.name,
          config: row.config,
        }));
      }
      setImportPreview(preview);
    })();
  }, [mcpImportSources, mcpReadImport]);

  const previewRows = importPreview[importSource ?? ""] ?? [];
  const availableImportSources = importSources.filter((item) => item.path);
  const runImport = async (): Promise<void> => {
    if (!importSource) return;
    setImporting(true);
    await mcpImport(importSource, scope);
    setImporting(false);
    setImportSource(null);
    setImportOpen(false);
  };

  const toggleImport = (): void => {
    if (importOpen && importSource) {
      setImportOpen(false);
      setImportSource(null);
      return;
    }
    if (availableImportSources.length === 1) {
      setImportSource(availableImportSources[0].id);
      setImportOpen(true);
      return;
    }
    setImportOpen(true);
  };

  if (!tools)
    return <div className="text-[11.5px] text-[var(--faint)]">{t("settings.tools.noTools")}</div>;

  const statusLabel = (status: LspStatus["status"]): string =>
    t(
      status === "available"
        ? "settings.lsp.status.available"
        : status === "missing"
          ? "settings.lsp.status.missing"
          : "settings.lsp.status.unknown",
    );

  const serverDetail = (server: LspStatus): string => {
    if (server.source === "marketplace") {
      if (server.status === "missing") {
        return t("settings.lsp.detail.marketplaceMissing");
      }
      return t("settings.lsp.detail.marketplace", {
        extension: server.extensionId ?? server.id,
        version: server.version ? ` v${server.version}` : "",
      });
    }
    if (server.source === "bundled") {
      return t(
        server.status === "available"
          ? "settings.lsp.detail.bundled"
          : "settings.lsp.detail.bundledMissing",
      );
    }
    return server.status === "missing"
      ? t("settings.lsp.detail.pathMissing")
      : t("settings.lsp.detail.pathFound", { command: server.server });
  };

  const missing = (app?.lsp ?? []).filter((server) => server.status === "missing");
  return (
    <div className="space-y-6">
      <section>
        <div className="flex items-center gap-2">
          <SectionLabel>{t("settings.marketplace")}</SectionLabel>
          <span className="chip ml-auto h-[18px] px-1.5 text-[11px]">
            {results ? results.total : 0}
          </span>
        </div>
        <p className="mt-1 text-[11px] leading-relaxed text-[var(--faint)]">
          {t("settings.marketplaceDetail")}
        </p>
        <form
          className="mt-2 flex gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            void runSearch(query);
          }}
        >
          <input
            className="field"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              // Keep IME candidate-confirm Enter from submitting the search.
              if (event.key === "Enter" && isImeComposing(event.nativeEvent)) {
                event.preventDefault();
              }
            }}
            placeholder={t("settings.marketplace.placeholder")}
          />
          <button
            className="btn h-[34px] shrink-0 px-2.5 text-[11px]"
            type="submit"
            disabled={searching}
          >
            {searching ? <Spinner size={10} /> : <Search size={10} />}
            {t("settings.marketplace.search")}
          </button>
        </form>
        <div className="hint mt-1">{t("settings.marketplace.urlHint")}</div>

        {searching && !results ? (
          <div className="mt-2 flex items-center gap-2 rounded-lg border border-[var(--border)] bg-[var(--panel-soft)] px-3 py-3 text-[11px] text-[var(--faint)]">
            <Spinner size={11} /> {t("settings.marketplace.searching")}
          </div>
        ) : !results ? (
          <div className="mt-2 rounded-lg border border-dashed border-[var(--border)] px-3 py-3 text-[11px] text-[var(--faint)]">
            {t("settings.marketplace.start")}
          </div>
        ) : results.extensions.length === 0 ? (
          <div className="mt-2 rounded-lg border border-dashed border-[var(--border)] px-3 py-3 text-[11px] text-[var(--faint)]">
            {t("settings.marketplace.empty")}
          </div>
        ) : (
          <div className="mt-2 max-h-[360px] space-y-1.5 overflow-y-auto pr-1">
            {results.extensions.map((extension) => {
              const installed =
                extension.installed && extension.installedVersion === extension.version;
              const update =
                extension.installed && extension.installedVersion !== extension.version;
              return (
                <div key={extension.id} className="inner-panel p-2.5">
                  <div className="flex items-start gap-2">
                    {extension.iconUrl ? (
                      <img
                        src={extension.iconUrl}
                        alt=""
                        className="mt-0.5 h-6 w-6 shrink-0 rounded-md border border-[var(--border)] object-contain"
                        referrerPolicy="no-referrer"
                      />
                    ) : (
                      <div className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-md border border-[var(--border)] bg-[var(--panel-soft)] text-[var(--violet)]">
                        <Plug size={11} />
                      </div>
                    )}
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate text-[11.5px] font-semibold">
                          {extension.displayName}
                        </span>
                        {extension.verified ? (
                          <ShieldCheck size={9} className="shrink-0 text-[var(--success)]" />
                        ) : null}
                        <span className="font-mono-ui ml-auto shrink-0 text-[11px] text-[var(--faint)]">
                          v{extension.version}
                        </span>
                      </div>
                      <div className="mt-0.5 flex flex-wrap items-center gap-1 text-[11px] text-[var(--faint)]">
                        <span className="font-mono-ui">{extension.id}</span>
                        <span>·</span>
                        <span>
                          {t("settings.marketplace.installs", {
                            count: formatCount(extension.installs),
                          })}
                        </span>
                        {extension.rating > 0 ? (
                          <>
                            <span>·</span>
                            <span>★ {extension.rating.toFixed(1)}</span>
                          </>
                        ) : null}
                      </div>
                      <div className="mt-1 text-[11px] leading-relaxed text-[var(--muted)]">
                        {extension.description}
                      </div>
                      {extension.server ? (
                        <div className="font-mono-ui mt-1 truncate text-[11px] text-[var(--success)]">
                          {t("settings.marketplace.server", {
                            path: extension.server,
                          })}
                        </div>
                      ) : extension.installed ? (
                        <div className="mt-1 text-[11px] text-[var(--warning)]">
                          {t("settings.marketplace.noServerShort")}
                        </div>
                      ) : null}
                    </div>
                    <div className="flex shrink-0 flex-col items-end gap-1">
                      {installed ? (
                        <span className="chip chip-success h-[18px] px-1.5 text-[11px]">
                          {t("settings.marketplace.installedLabel")}
                        </span>
                      ) : (
                        <button
                          className="btn h-8 px-2.5 text-[11px]"
                          disabled={installing === extension.id}
                          onClick={() => void install(extension)}
                        >
                          {installing === extension.id ? (
                            <Spinner size={9} />
                          ) : (
                            <Download size={9} />
                          )}
                          {update
                            ? t("settings.marketplace.update")
                            : t("settings.marketplace.install")}
                        </button>
                      )}
                      {extension.installed ? (
                        <button
                          className="icon-btn h-6 w-6"
                          title={t("settings.marketplace.uninstall")}
                          disabled={installing === extension.id}
                          onClick={() => void remove(extension)}
                        >
                          <Trash2 size={9} />
                        </button>
                      ) : null}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
        <div className="hint mt-1">{t("settings.marketplace.restartHint")}</div>
      </section>

      <section>
        <div className="flex items-center gap-2">
          <SectionLabel>{t("settings.lsp")}</SectionLabel>
          <span className="chip ml-auto h-[18px] px-1.5 text-[11px]">
            {t("settings.lsp.missing", { count: missing.length })}
          </span>
          <button className="btn h-8 px-2.5 text-[11px]" onClick={() => void refresh()}>
            {refreshing ? <Spinner size={10} /> : <RefreshCw size={10} />}
            {t("common.refresh")}
          </button>
        </div>
        <p className="mt-1 text-[11px] leading-relaxed text-[var(--faint)]">
          {t("settings.lspDetail")}
        </p>

        {(app?.lsp ?? []).length === 0 ? (
          <div className="mt-2 rounded-lg border border-dashed border-[var(--border)] px-3 py-3 text-[11px] text-[var(--faint)]">
            {t("settings.lsp.none")}
          </div>
        ) : (
          <div className="mt-2 space-y-1.5">
            {app?.lsp.map((server) => (
              <div
                key={server.id}
                className={`inner-panel p-2.5 ${
                  server.status === "missing" ? "border-[var(--warning)]/30" : ""
                }`}
              >
                <div className="flex items-center gap-2">
                  <span
                    className={`status-dot ${
                      server.status === "available"
                        ? "success"
                        : server.status === "missing"
                          ? "warning"
                          : "muted"
                    }`}
                  />
                  <span className="text-[11.5px] font-semibold">{server.language}</span>
                  <span className="font-mono-ui truncate text-[11px] text-[var(--faint)]">
                    {server.server}
                  </span>
                  {server.source ? (
                    <span className="chip h-[18px] shrink-0 px-1.5 text-[11px]">
                      {t(
                        server.source === "marketplace"
                          ? "settings.lsp.source.marketplace"
                          : server.source === "bundled"
                            ? "settings.lsp.source.bundled"
                            : "settings.lsp.source.path",
                      )}
                    </span>
                  ) : null}
                  <span
                    className={`chip ml-auto h-[18px] px-1.5 text-[11px] ${
                      server.status === "missing" ? "chip-warning" : "chip-success"
                    }`}
                  >
                    {statusLabel(server.status)}
                  </span>
                </div>
                <div className="mt-1 pl-4 text-[11px] leading-relaxed text-[var(--faint)]">
                  {serverDetail(server)}
                </div>
                {server.status === "missing" ? (
                  <div className="mt-1.5 flex items-start gap-1.5 pl-4">
                    <AlertTriangle size={9} className="mt-0.5 shrink-0 text-[var(--warning)]" />
                    <div className="min-w-0 flex-1">
                      <div className="font-mono-ui text-[11px] leading-relaxed text-[var(--muted)]">
                        {server.installHint}
                      </div>
                    </div>
                    {server.source !== "marketplace" ? (
                      <button
                        className="icon-btn h-6 w-6 shrink-0"
                        onClick={() => void copy(server.installHint, t("settings.installCommand"))}
                        title={t("settings.installCommand")}
                      >
                        <Copy size={10} />
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </div>
            ))}
          </div>
        )}
      </section>

      <section>
        <div className="flex items-center gap-2">
          <SectionLabel>{t("settings.skills")}</SectionLabel>
          <span className="chip ml-auto h-[18px] px-1.5 text-[11px]">{tools.skills.length}</span>
        </div>
        <p className="mt-1 text-[11px] leading-relaxed text-[var(--faint)]">
          {t("settings.skillsDetail")}
        </p>
        {tools.skills.length === 0 ? (
          <div className="mt-2 rounded-lg border border-dashed border-[var(--border)] px-3 py-3 text-[11px] text-[var(--faint)]">
            {t("settings.skills.none")}
          </div>
        ) : (
          <div className="mt-2 space-y-1.5">
            {tools.skills.map((skill) => (
              <div key={`${skill.scope}:${skill.path}`} className="inner-panel p-2.5">
                <div className="flex items-center gap-2">
                  <Sparkles size={11} className="shrink-0 text-[var(--violet)]" />
                  <span className="text-[11.5px] font-semibold">{skill.name}</span>
                  <span className="chip ml-auto h-[18px] px-1.5 text-[11px]">{skill.scope}</span>
                </div>
                <div className="mt-1 text-[11px] leading-relaxed text-[var(--faint)]">
                  {skill.description}
                </div>
                <div className="font-mono-ui mt-1 truncate text-[11px] text-[var(--faint)]">
                  {skill.path}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      <section>
        <div className="flex flex-wrap items-center gap-2">
          <SectionLabel>{t("settings.mcp")}</SectionLabel>
          <span className="chip text-[10px]">{tools.mcpServers.length}</span>
          {/* Scope switcher. Only show "Project" when a project is open. */}
          {app?.project ? (
            <div
              className="inline-flex items-center rounded-lg border border-[var(--border)] bg-[var(--panel)] p-0.5 text-[11px]"
              title={t("settings.mcp.layerHint")}
            >
              <button
                type="button"
                className={`h-6 cursor-pointer rounded-md px-2 font-medium transition-colors ${
                  scope === "user"
                    ? "bg-[var(--control-hover)] text-[var(--text)]"
                    : "text-[var(--muted)] hover:text-[var(--text)]"
                }`}
                onClick={() => setScope("user")}
              >
                {t("settings.mcp.layer.user")}
              </button>
              <button
                type="button"
                className={`h-6 cursor-pointer rounded-md px-2 font-medium transition-colors ${
                  scope === "project"
                    ? "bg-[var(--control-hover)] text-[var(--text)]"
                    : "text-[var(--muted)] hover:text-[var(--text)]"
                }`}
                onClick={() => setScope("project")}
              >
                {t("settings.mcp.layer.project")}
              </button>
            </div>
          ) : null}
          <div className="ml-auto flex items-center gap-1.5">
            <button
              className="btn h-8 px-2.5 text-[11px]"
              onClick={() => setEditingServer({ name: "", transport: "stdio" })}
            >
              <Plug size={10} /> {t("settings.mcp.add")}
            </button>
            <button
              className={`btn h-8 px-2.5 text-[11px] ${importOpen ? "btn-primary" : ""}`}
              onClick={() => toggleImport()}
              disabled={availableImportSources.length === 0}
              title={t("settings.mcp.importHint")}
            >
              {importOpen ? <Check size={10} /> : <Download size={10} />}{" "}
              {t("settings.mcp.importTitle")}
            </button>
          </div>
        </div>
        <p className="mt-1 text-[11px] leading-relaxed text-[var(--faint)]">
          {t("settings.mcpDetail")}
        </p>
        {(tools.lspWarnings ?? []).map((warning) => (
          <div
            key={warning}
            className="mt-1.5 rounded-md border border-[var(--danger)]/30 bg-[var(--danger)]/10 px-2 py-1 text-[11px] leading-relaxed text-[var(--danger)]"
          >
            <span className="font-semibold">{t("settings.lspRegistryWarning")}:</span> {warning}
          </div>
        ))}
        {(tools.mcpWarnings ?? []).map((warning) => (
          <div
            key={warning}
            className="mt-1.5 rounded-md border border-[var(--danger)]/30 bg-[var(--danger)]/10 px-2 py-1 text-[11px] leading-relaxed text-[var(--danger)]"
          >
            {warning}
          </div>
        ))}

        {/* Import panel: source picker + preview. */}
        {importOpen ? (
          <div className="mt-2 rounded-lg border border-[var(--border)] bg-[var(--panel-soft)] p-2.5">
            <div className="flex items-center gap-1.5 text-[11px] font-semibold text-[var(--muted)]">
              <Download size={10} />
              {t("settings.mcp.importTitle")}
              {importSource ? (
                <span className="chip ml-auto h-[19px] px-1.5 text-[10px]">
                  {previewRows.length}
                </span>
              ) : null}
            </div>
            {availableImportSources.length > 1 ? (
              <div className="mt-2 flex flex-wrap gap-1.5">
                {availableImportSources.map((source) => (
                  <button
                    key={source.id}
                    type="button"
                    className={`chip h-[20px] cursor-pointer px-2 text-[11px] transition-colors ${
                      importSource === source.id ? "chip-success" : ""
                    }`}
                    onClick={() => setImportSource(source.id)}
                  >
                    {source.label}
                  </button>
                ))}
              </div>
            ) : null}
            {importSource ? (
              <>
                {previewRows.length === 0 ? (
                  <p className="mt-2 text-[11px] text-[var(--faint)]">
                    {t("settings.mcp.importEmpty")}
                  </p>
                ) : (
                  <div className="mt-2 space-y-1">
                    {previewRows.map((row) => (
                      <div
                        key={row.name}
                        className="flex items-center gap-2 rounded-md border border-[var(--border)] bg-[var(--panel-soft)] px-2 py-1.5"
                      >
                        <span className="text-[11px] font-semibold">{row.name}</span>
                        <span className="chip h-[19px] px-1.5 text-[10px]">
                          {row.config.transport ?? (row.config.url ? "http" : "stdio")}
                        </span>
                        <span className="font-mono-ui min-w-0 flex-1 truncate text-[11px] text-[var(--faint)]">
                          {row.config.url ?? row.config.command ?? ""}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
                <div className="mt-2 flex items-center gap-1.5">
                  <button
                    className="btn h-8 px-2.5 text-[11px]"
                    onClick={() => void runImport()}
                    disabled={importing || previewRows.length === 0}
                  >
                    {importing ? <Spinner size={10} /> : <Check size={10} />}
                    {t("settings.mcp.save")} ·{" "}
                    {t(scope === "user" ? "settings.mcp.layer.user" : "settings.mcp.layer.project")}
                  </button>
                  <button
                    className="btn h-8 px-2.5 text-[11px]"
                    onClick={() => {
                      setImportOpen(false);
                      setImportSource(null);
                    }}
                  >
                    {t("settings.mcp.cancel")}
                  </button>
                </div>
              </>
            ) : null}
          </div>
        ) : null}

        {/* Inline add form at the top only when adding a new server. */}
        {editingServer && editingServer.name === "" ? (
          <McpEditor server={editingServer} scope={scope} onClose={() => setEditingServer(null)} />
        ) : null}

        {tools.mcpServers.length === 0 ? (
          <div className="mt-2 rounded-lg border border-dashed border-[var(--border)] px-3 py-3 text-[11px] text-[var(--faint)]">
            {t("settings.mcp.none")}
          </div>
        ) : (
          <div className="mt-2 space-y-1.5">
            {tools.mcpServers.map((server) => {
              if (editingServer && editingServer.name === server.name) {
                return (
                  <McpEditor
                    key={server.name}
                    server={editingServer}
                    scope={scope}
                    inline
                    onClose={() => setEditingServer(null)}
                  />
                );
              }
              const toolsExpanded = Boolean(expandedTools[server.name]);
              const visibleTools = toolsExpanded ? server.tools : server.tools.slice(0, 5);
              const hiddenCount = Math.max(0, server.tools.length - 5);
              return (
                <div key={server.name} className="inner-panel p-2.5">
                  <div className="flex items-center gap-2">
                    <Server size={11} className="shrink-0 text-[var(--accent)]" />
                    <span className="text-[11.5px] font-semibold">{server.name}</span>
                    <span className="chip text-[10px]">{server.transport}</span>
                    <div className="ml-auto flex items-center gap-1">
                      <span
                        className={`chip h-[18px] px-1.5 text-[11px] ${
                          server.status === "ready"
                            ? "chip-success"
                            : server.status === "error"
                              ? "chip-danger"
                              : ""
                        }`}
                      >
                        {server.status}
                      </span>
                      <button
                        className="icon-btn h-6 w-6"
                        title={t("settings.mcp.edit")}
                        onClick={() =>
                          setEditingServer({
                            name: server.name,
                            transport: server.transport,
                          })
                        }
                      >
                        <Pencil size={10} />
                      </button>
                      <button
                        className="icon-btn h-6 w-6 hover:text-[var(--danger)]"
                        title={t("settings.mcp.remove")}
                        onClick={() => void mcpRemove(scope, server.name)}
                      >
                        <Trash2 size={10} />
                      </button>
                    </div>
                  </div>
                  <div className="font-mono-ui mt-1 truncate pl-4 text-[11px] text-[var(--faint)]">
                    {server.target}
                  </div>
                  {server.error ? (
                    <div className="mt-1.5 ml-4 rounded-md border border-[var(--danger)]/30 bg-[var(--danger)]/10 px-2 py-1 text-[11px] leading-relaxed text-[var(--danger)]">
                      {server.error}
                    </div>
                  ) : null}
                  {server.tools.length > 0 ? (
                    <div className="mt-1.5 flex flex-wrap gap-1 pl-4">
                      {visibleTools.map((tool) => (
                        <span key={tool} className="chip h-[18px] text-[11px]">
                          {tool}
                        </span>
                      ))}
                      {hiddenCount > 0 ? (
                        <button
                          type="button"
                          className="chip h-[18px] cursor-pointer text-[11px] text-[var(--accent)] hover:border-[var(--accent)]/40"
                          onClick={() =>
                            setExpandedTools((current) => ({
                              ...current,
                              [server.name]: !toolsExpanded,
                            }))
                          }
                        >
                          {toolsExpanded
                            ? t("settings.mcp.lessTools")
                            : t("settings.mcp.moreTools", { count: hiddenCount })}
                        </button>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
      </section>

      <section>
        <SectionLabel>{t("settings.builtinTools")}</SectionLabel>
        <div className="mt-2 flex flex-wrap gap-1">
          {tools.builtin.map((tool) => (
            <span key={tool} className="chip h-[20px] text-[11px]">
              {tool}
            </span>
          ))}
        </div>
      </section>

      <div className="flex items-start gap-2 rounded-lg border border-[var(--border)] bg-[var(--panel-soft)] p-2.5 text-[11px] leading-relaxed text-[var(--faint)]">
        <Plug size={11} className="mt-0.5 shrink-0 text-[var(--violet)]" />
        {t("settings.toolAudit")}
      </div>
    </div>
  );
}

export function SettingsDialog() {
  const t = useT();
  const open = useJin((state) => state.settingsOpen);
  const tab = useJin((state) => state.settingsTab);
  const setTab = useJin((state) => state.setSettingsTab);
  const setOpen = useJin((state) => state.setSettingsOpen);
  const app = useJin((state) => state.app);
  const saveSettings = useJin((state) => state.saveSettings);
  const busy = useJin((state) => state.busy);
  const settings = app?.settings;

  const [draft, setDraftState] = useState<Draft | null>(null);
  const [apiKey, setApiKey] = useState("");
  const [clearKey, setClearKey] = useState(false);
  const [searchApiKey, setSearchApiKey] = useState("");
  const [clearSearchKey, setClearSearchKey] = useState(false);
  const [validation, setValidation] = useState<string | null>(null);
  // Optional preset name for the provider endpoint; saved together with the
  // main "Save settings" action so the user never looks for a second button.
  const [profileName, setProfileName] = useState("");

  useEffect(() => {
    if (!open || !settings) return;
    setDraftState(draftFrom(settings));
    setApiKey("");
    setClearKey(false);
    setSearchApiKey("");
    setClearSearchKey(false);
    setProfileName("");
    setValidation(null);
    // Reset only when the dialog opens; background state updates must not clobber edits.
  }, [open]);

  // Typing a preset name only updates the draft; saving happens through the
  // main "Save settings" action (see `save`), which includes the profile.
  const handleProfileNameChange = (value: string): void => {
    setProfileName(value);
  };

  const setDraft = (patch: Partial<Draft>): void =>
    setDraftState((current) => (current ? { ...current, ...patch } : current));

  const save = async (): Promise<void> => {
    if (!draft) return;
    if (draft.providerKind !== "none" && !/^https?:\/\//i.test(draft.baseUrl.trim())) {
      setValidation(t("settings.validation.baseUrl"));
      setTab("provider");
      return;
    }
    if (draft.updateFeedUrl.trim() && !/^https?:\/\//i.test(draft.updateFeedUrl.trim())) {
      setValidation(t("settings.validation.updateFeed"));
      setTab("general");
      return;
    }
    const patch: SettingsPatch = {
      language: draft.language,
      theme: draft.theme,
      glass: draft.glass,
      reduceMotion: draft.reduceMotion,
      providerKind: draft.providerKind,
      providerBaseUrl: draft.baseUrl.trim(),
      providerModel: draft.model.trim(),
      providerReasoningEffort: draft.reasoningEffort,
      providerContextWindow: Math.max(
        1_000,
        Math.round(Number.isFinite(draft.contextWindow) ? draft.contextWindow : 128_000),
      ),
      providerCompactionRatio: draft.compactionRatio,
      providerInputPrice: draft.inputPrice,
      providerOutputPrice: draft.outputPrice,
      providerSearchEndpoint: draft.searchEndpoint.trim(),
      providerCustomHeaders: parseCustomHeaders(draft.customHeaders),
      semanticScan: draft.semanticScan,
      agentRtkCompression: draft.rtkCompression,
      agentSmokeTest: draft.smokeTest ? "auto" : "off",
      agentSandbox: draft.sandbox,
      temperature: draft.temperature,
      maxTokens: draft.maxTokens,
      userName: draft.userName,
      userEmail: draft.userEmail,
      updateAutoCheck: draft.updateAutoCheck,
      updateFeedUrl: draft.updateFeedUrl.trim(),
    };
    if (apiKey.trim()) patch.apiKey = apiKey.trim();
    else if (clearKey) patch.apiKey = null;
    if (searchApiKey.trim()) patch.searchApiKey = searchApiKey.trim();
    else if (clearSearchKey) patch.searchApiKey = null;
    // A preset name typed on the provider tab saves the current endpoint with
    // it in the same action — no separate "save profile" button needed.
    if (profileName.trim() && draft.providerKind !== "none") {
      patch.saveProviderProfile = { name: profileName.trim() };
    }
    const ok = await saveSettings(patch);
    if (ok) setOpen(false);
  };

  return (
    <Modal
      open={open}
      onClose={() => setOpen(false)}
      className="settings-modal"
      label={t("settings.title")}
    >
      <ModalHeader
        title={t("settings.title")}
        subtitle={t("settings.subtitle")}
        onClose={() => setOpen(false)}
        icon={<SlidersHorizontal size={16} />}
      />
      <div className="settings-grid min-h-0 flex-1">
        <nav className="modal-sidebar min-h-0 flex flex-col p-2.5">
          <div className="flex-1 space-y-1 overflow-y-auto">
            {TABS.map((item) => (
              <button
                key={item.id}
                className={`settings-nav-item ${tab === item.id ? "active" : ""}`}
                onClick={() => setTab(item.id)}
              >
                <item.icon size={13} />
                {t(item.label)}
              </button>
            ))}
          </div>
          {/* Provider status at sidebar bottom — matches Stitch design */}
          <div className="mt-auto border-t border-[var(--border)] pt-2.5">
            <div className="mb-2 rounded-lg border border-[var(--border)] bg-[var(--panel-soft)] p-2 text-[11px] leading-relaxed text-[var(--faint)]">
              <div className="flex items-center gap-1.5 font-semibold text-[var(--muted)]">
                <Palette size={10} /> {t("settings.glassNoteTitle")}
              </div>
              <div className="mt-1">{t("settings.glassNote")}</div>
            </div>
            <div className="flex items-center gap-1.5 px-1">
              <span
                className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                  settings?.provider.kind !== "none" ? "bg-[var(--success)]" : "bg-[var(--faint)]"
                }`}
              />
              <span className="font-mono-ui min-w-0 flex-1 truncate text-[11px] text-[var(--faint)]">
                {settings?.provider.kind !== "none"
                  ? `${settings?.provider.model || "…"} · ${t("settings.providerConnected")}`
                  : t("settings.providerNotConfigured")}
              </span>
            </div>
          </div>
        </nav>

        <div className="min-h-0 overflow-y-auto px-5 py-4">
          {!draft || !settings ? (
            <div className="flex h-full items-center justify-center text-[11.5px] text-[var(--faint)]">
              <Spinner size={13} /> {t("settings.loading")}
            </div>
          ) : tab === "general" ? (
            <GeneralTab draft={draft} setDraft={setDraft} settings={settings} />
          ) : tab === "provider" ? (
            <>
              {validation ? (
                <div className="mb-3 flex items-start gap-2 rounded-lg border border-[var(--danger)]/30 bg-[var(--danger)]/[0.06] p-2.5 text-[11px] text-[var(--danger)]">
                  <AlertTriangle size={11} className="mt-0.5 shrink-0" />
                  {validation}
                </div>
              ) : null}
              <ProviderTab
                draft={draft}
                setDraft={setDraft}
                settings={settings}
                apiKey={apiKey}
                setApiKey={setApiKey}
                clearKey={clearKey}
                setClearKey={setClearKey}
                searchApiKey={searchApiKey}
                setSearchApiKey={setSearchApiKey}
                clearSearchKey={clearSearchKey}
                setClearSearchKey={setClearSearchKey}
                profileName={profileName}
                onProfileNameChange={(value) => handleProfileNameChange(value)}
              />
            </>
          ) : tab === "team" ? (
            <TeamTab />
          ) : (
            <ToolsTab />
          )}
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-2 border-t border-[var(--border)] bg-[var(--panel-soft)] px-4 py-3">
        <div className="flex items-center gap-1.5 text-[11px] text-[var(--faint)]">
          <ShieldCheck size={10} />
          {t("settings.footerNote")}
        </div>
        <button className="btn ml-auto h-8" onClick={() => setOpen(false)}>
          {t("common.cancel")}
        </button>
        <button
          className="btn btn-primary h-8 px-4"
          onClick={() => void save()}
          disabled={!draft || Boolean(busy)}
        >
          {t("settings.save")}
        </button>
      </div>
    </Modal>
  );
}
