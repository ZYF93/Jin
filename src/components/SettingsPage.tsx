import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  AlertTriangle,
  Check,
  Cpu,
  Database,
  Download,
  GitBranch,
  KeyRound,
  Lock,
  Palette,
  RefreshCw,
  ScanSearch,
  Search,
  ShieldCheck,
  Terminal,
  Trash2,
  Upload,
  Wrench,
  X,
} from "lucide-react";
import type { AppSettings, ProviderModel, SettingsPatch, ToolAuditEntry } from "../../shared/ipc";
import { useT } from "../lib/i18n";
import { copyText, errorMessage, formatCount, isImeComposing } from "../lib/utils";
import { useJin } from "../state/useJin";
import { ConstraintLibrarySection } from "./ConstraintLibrary";
import { RulesSection, TeamTab, ToolsTab, updateStatusText } from "./SettingsSections";
import { SectionLabel, Spinner, ToggleSwitch } from "./ui";

/**
 * Full-page settings (eight categories) replacing the old four-tab dialog.
 * Every control saves immediately through the existing SettingsPatch channel;
 * there is no save button. Text/number fields commit on blur/Enter, secrets
 * are write-only (never echoed), and the constraint library is the same
 * ConstraintState the dynamic feed reads.
 */

export type { SettingsCategory } from "./settings-page-model";
export {
  CATEGORY_META,
  SETTINGS_ENTRIES,
  categoryForLegacyTab,
  filterSettingsEntries,
  patchFromImportedConfig,
  settingsExportPayload,
} from "./settings-page-model";
import {
  CATEGORY_META,
  SETTINGS_ENTRIES,
  filterSettingsEntries,
  patchFromImportedConfig,
  settingsExportPayload,
  type SettingsCategory,
} from "./settings-page-model";

type Lang = "en" | "zh";
const L = (lang: Lang, zh: string, en: string): string => (lang === "zh" ? zh : en);

const CATEGORY_ICONS: Record<SettingsCategory, typeof Cpu> = {
  model: Cpu,
  safety: ShieldCheck,
  scan: ScanSearch,
  tools: Wrench,
  git: GitBranch,
  look: Palette,
  data: Database,
  constraints: Lock,
};

type Tag = "new" | "warn" | "danger" | undefined;

function TagChip({ tag, lang }: { tag: Tag; lang: Lang }) {
  if (!tag) return null;
  const style =
    tag === "new"
      ? "border-[#4a3a6b] bg-[#221a33] text-[#b79cff]"
      : tag === "warn"
        ? "border-[#6b5216] bg-[#3a2c10] text-[#f5b544]"
        : "border-[#6b352c] bg-[#3a1d19] text-[#ff7a6b]";
  const label =
    tag === "new"
      ? L(lang, "建议新增", "New")
      : tag === "warn"
        ? L(lang, "调大慎重", "Raise with care")
        : L(lang, "危险项", "Dangerous");
  return (
    <span
      className={`rounded-full border px-1.5 py-px text-[10.5px] font-semibold whitespace-nowrap ${style}`}
    >
      {label}
    </span>
  );
}

function Row({
  title,
  desc,
  tag,
  lang,
  children,
}: {
  title: string;
  desc: string;
  tag?: Tag;
  lang: Lang;
  children: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-7 gap-y-2 border-b border-[var(--border)] px-4 py-3 last:border-b-0">
      <div className="min-w-[240px] flex-1">
        <div className="flex items-center gap-2 text-[13.5px] font-semibold">
          {title}
          <TagChip tag={tag} lang={lang} />
        </div>
        <div className="mt-0.5 max-w-[620px] text-[12px] leading-relaxed text-[var(--muted)]">
          {desc}
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-2">{children}</div>
    </div>
  );
}

function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="mt-5 first:mt-0">
      <div className="mb-1.5 text-[11.5px] font-bold tracking-[0.12em] text-[var(--faint)] uppercase">
        {title}
      </div>
      <div className="overflow-hidden rounded-xl border border-[var(--border)] bg-[var(--panel)]">
        {children}
      </div>
    </section>
  );
}

function Note({ tone, children }: { tone: "blue" | "amber" | "red"; children: ReactNode }) {
  const style =
    tone === "blue"
      ? "border-[#2c4a6b] bg-[#101c29] text-[#a9cdf2]"
      : tone === "amber"
        ? "border-[#6b5216] bg-[#241b0c] text-[#e8cf9a]"
        : "border-[#6b352c] bg-[#26120f] text-[#f0b3aa]";
  return (
    <div className={`mt-3 rounded-xl border px-3.5 py-2.5 text-[12.5px] leading-relaxed ${style}`}>
      {children}
    </div>
  );
}

function Segmented<T extends string>({
  value,
  options,
  onChange,
}: {
  value: T;
  options: Array<{ value: T; label: string }>;
  onChange: (value: T) => void;
}) {
  return (
    <div className="segmented flex-wrap">
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          className={value === option.value ? "active" : ""}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

/** Text field committing on blur/Enter (immediate, no save button). */
function CommitText({
  value,
  onCommit,
  placeholder,
  type = "text",
  mono = false,
  width = "w-[240px]",
}: {
  value: string;
  onCommit: (value: string) => void;
  placeholder?: string;
  type?: string;
  mono?: boolean;
  width?: string;
}) {
  const [draft, setDraft] = useState(value);
  const [focused, setFocused] = useState(false);
  useEffect(() => {
    if (!focused) setDraft(value);
  }, [value, focused]);
  const commit = (): void => {
    if (draft !== value) onCommit(draft);
  };
  return (
    <input
      className={`field ${width} ${mono ? "font-mono-ui" : ""}`}
      type={type}
      value={draft}
      placeholder={placeholder}
      autoComplete="off"
      onChange={(event) => setDraft(event.target.value)}
      onFocus={() => setFocused(true)}
      onBlur={() => {
        setFocused(false);
        commit();
      }}
      onKeyDown={(event) => {
        if (event.key === "Enter" && !isImeComposing(event.nativeEvent)) {
          (event.target as HTMLInputElement).blur();
        }
      }}
    />
  );
}

function CommitNumber({
  value,
  onCommit,
  min,
  max,
  step = 1,
  suffix,
}: {
  value: number;
  onCommit: (value: number) => void;
  min: number;
  max: number;
  step?: number;
  suffix?: string;
}) {
  const [draft, setDraft] = useState(String(value));
  const [focused, setFocused] = useState(false);
  useEffect(() => {
    if (!focused) setDraft(String(value));
  }, [value, focused]);
  const commit = (): void => {
    const parsed = Number(draft);
    if (Number.isFinite(parsed)) {
      const clamped = Math.min(max, Math.max(min, parsed));
      if (clamped !== value) onCommit(clamped);
      setDraft(String(clamped));
    } else {
      setDraft(String(value));
    }
  };
  return (
    <span className="flex items-center gap-1.5">
      <input
        className="field font-mono-ui w-[120px] text-right"
        type="number"
        min={min}
        max={max}
        step={step}
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        onFocus={() => setFocused(true)}
        onBlur={() => {
          setFocused(false);
          commit();
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !isImeComposing(event.nativeEvent)) {
            (event.target as HTMLInputElement).blur();
          }
        }}
      />
      {suffix ? <span className="text-[11.5px] text-[var(--faint)]">{suffix}</span> : null}
    </span>
  );
}

function CommitSlider({
  value,
  min,
  max,
  step,
  format,
  onCommit,
}: {
  value: number;
  min: number;
  max: number;
  step: number;
  format: (value: number) => string;
  onCommit: (value: number) => void;
}) {
  const [draft, setDraft] = useState(value);
  const [active, setActive] = useState(false);
  useEffect(() => {
    if (!active) setDraft(value);
  }, [value, active]);
  const commit = (): void => {
    setActive(false);
    if (draft !== value) onCommit(draft);
  };
  return (
    <span className="flex items-center gap-2.5">
      <input
        type="range"
        className="w-[160px] accent-[var(--accent)]"
        min={min}
        max={max}
        step={step}
        value={draft}
        onChange={(event) => {
          setActive(true);
          setDraft(Number(event.target.value));
        }}
        onPointerUp={commit}
        onKeyUp={commit}
        onBlur={commit}
      />
      <span className="font-mono-ui w-[52px] text-right text-[12.5px]">{format(draft)}</span>
    </span>
  );
}

interface SectionProps {
  settings: AppSettings;
  lang: Lang;
  save: (patch: SettingsPatch) => void;
  /** Awaitable save for flows that must only report success after it lands. */
  saveAsync: (patch: SettingsPatch) => Promise<boolean>;
}

function ModelSection({ settings, lang, save }: SectionProps) {
  const provider = settings.provider;
  const [apiKeyDraft, setApiKeyDraft] = useState("");
  const [searchKeyDraft, setSearchKeyDraft] = useState("");
  const [profileName, setProfileName] = useState("");
  const [models, setModels] = useState<ProviderModel[]>([]);
  const [modelsBusy, setModelsBusy] = useState(false);
  const [modelsMessage, setModelsMessage] = useState<string | null>(null);
  const [logPath, setLogPath] = useState("");
  const [headersDraft, setHeadersDraft] = useState<string | null>(null);

  useEffect(() => {
    void window.jin
      .getLlmLogPath()
      .then(setLogPath)
      .catch(() => setLogPath(""));
  }, []);

  const loadModels = async (): Promise<void> => {
    if (provider.kind === "none" || !provider.baseUrl.trim()) {
      setModelsMessage(L(lang, "先填协议与服务地址", "Set protocol and base URL first"));
      return;
    }
    setModelsBusy(true);
    setModelsMessage(null);
    try {
      const catalog = await window.jin.listModels({
        kind: provider.kind,
        baseUrl: provider.baseUrl,
        ...(apiKeyDraft.trim() ? { apiKey: apiKeyDraft.trim() } : {}),
      });
      setModels(catalog.models);
      setModelsMessage(
        catalog.warning ??
          L(
            lang,
            `拉到 ${catalog.models.length} 个模型`,
            `${catalog.models.length} models fetched`,
          ),
      );
    } catch (error) {
      setModels([]);
      setModelsMessage(errorMessage(error));
    } finally {
      setModelsBusy(false);
    }
  };

  const headersText =
    headersDraft ??
    Object.entries(provider.customHeaders ?? {})
      .map(([key, value]) => `${key}: ${value}`)
      .join("\n");

  return (
    <>
      <Group title={L(lang, "连接", "Connection")}>
        <Row
          lang={lang}
          title={L(lang, "协议", "Protocol")}
          desc={L(
            lang,
            "跟模型服务说话的方式。OpenAI 兼容覆盖大多数中转与本地网关；Anthropic / Gemini 用官方协议；Ollama 是本机模型，不用密钥。默认未配置。",
            "How Jin talks to the service. OpenAI-compatible covers most gateways; Anthropic/Gemini use official protocols; Ollama is local. Default: not configured.",
          )}
        >
          <Segmented
            value={provider.kind}
            onChange={(kind) => save({ providerKind: kind })}
            options={[
              { value: "none", label: L(lang, "未配置", "None") },
              { value: "openai-compatible", label: "OpenAI" },
              { value: "openai-responses", label: "Responses" },
              { value: "anthropic", label: "Anthropic" },
              { value: "gemini", label: "Gemini" },
              { value: "ollama", label: "Ollama" },
            ]}
          />
        </Row>
        <Row
          lang={lang}
          title={L(lang, "服务地址 Base URL", "Base URL")}
          desc={L(
            lang,
            "模型服务的入口地址，末尾斜杠自动去掉。换中转商只改这里和密钥。",
            "Service endpoint; trailing slashes are stripped.",
          )}
        >
          <CommitText
            mono
            value={provider.baseUrl}
            placeholder="https://api.example.com/v1"
            onCommit={(value) => save({ providerBaseUrl: value.trim() })}
          />
        </Row>
        <Row
          lang={lang}
          title={L(lang, "API 密钥", "API key")}
          desc={
            provider.hasApiKey
              ? L(
                  lang,
                  "已加密保存在本机（系统钥匙串），界面永不回显。填新值替换，清空并确认删除。",
                  "Stored encrypted locally, never echoed. Type to replace; clear to delete.",
                )
              : L(
                  lang,
                  "尚未保存密钥。填入后失焦即加密保存，界面不回显。",
                  "No key stored yet. It is encrypted on blur and never echoed.",
                )
          }
        >
          <span className="flex items-center gap-1.5">
            {provider.hasApiKey ? (
              <span className="chip h-[19px] px-1.5 text-[10.5px] text-[var(--success)]">
                <KeyRound size={10} /> {L(lang, "已保存", "Stored")}
              </span>
            ) : null}
            <input
              className="field font-mono-ui w-[200px]"
              type="password"
              value={apiKeyDraft}
              autoComplete="off"
              placeholder={provider.hasApiKey ? "••••••••••••" : "sk-…"}
              onChange={(event) => setApiKeyDraft(event.target.value)}
              onBlur={() => {
                if (apiKeyDraft.trim()) {
                  save({ apiKey: apiKeyDraft.trim() });
                  setApiKeyDraft("");
                }
              }}
            />
            {provider.hasApiKey ? (
              <button
                type="button"
                className="btn h-8 text-[11.5px] text-[var(--danger)]"
                onClick={() => save({ apiKey: null })}
              >
                {L(lang, "删除密钥", "Delete key")}
              </button>
            ) : null}
          </span>
        </Row>
        <Row
          lang={lang}
          title={L(lang, "模型", "Model")}
          desc={L(
            lang,
            "手填模型名，或从服务拉取列表后选择。",
            "Type a model name, or fetch the service catalog and pick.",
          )}
        >
          <span className="flex flex-wrap items-center gap-1.5">
            <CommitText
              mono
              width="w-[200px]"
              value={provider.model}
              placeholder="model-name"
              onCommit={(value) => save({ providerModel: value.trim() })}
            />
            <button
              type="button"
              className="btn h-8 text-[11.5px]"
              disabled={modelsBusy}
              onClick={() => void loadModels()}
            >
              {modelsBusy ? <Spinner size={11} /> : <RefreshCw size={11} />}
              {L(lang, "拉取列表", "Fetch list")}
            </button>
            {models.length > 0 ? (
              <select
                className="field w-[200px]"
                value={provider.model}
                onChange={(event) => {
                  const picked = models.find((model) => model.id === event.target.value);
                  save({
                    providerModel: event.target.value,
                    ...(picked?.contextWindow
                      ? { providerContextWindow: picked.contextWindow }
                      : {}),
                  });
                }}
              >
                <option value="">{L(lang, "选择模型…", "Pick a model…")}</option>
                {models.map((model) => (
                  <option key={model.id} value={model.id}>
                    {model.name || model.id}
                  </option>
                ))}
              </select>
            ) : null}
          </span>
        </Row>
        {modelsMessage ? (
          <div className="px-4 py-2 text-[11.5px] text-[var(--muted)]">{modelsMessage}</div>
        ) : null}
        <Row
          lang={lang}
          title={L(lang, "配置档案", "Provider profiles")}
          desc={L(
            lang,
            "把当前协议+地址+模型存成档案一键切换，最多 32 个。应用档案不切换已存密钥（密钥只有一把，属当前连接）。",
            "Save the current endpoint bundle and switch in one click (max 32). Applying a profile does not switch the stored key.",
          )}
        >
          <span className="flex items-center gap-1.5">
            <input
              className="field w-[160px]"
              value={profileName}
              onChange={(event) => setProfileName(event.target.value)}
              placeholder={L(lang, "档案名", "Profile name")}
              disabled={provider.kind === "none"}
            />
            <button
              type="button"
              className="btn h-8 text-[11.5px]"
              disabled={!profileName.trim() || provider.kind === "none"}
              onClick={() => {
                save({ saveProviderProfile: { name: profileName.trim() } });
                setProfileName("");
              }}
            >
              {L(lang, "保存为档案", "Save profile")}
            </button>
          </span>
        </Row>
        {settings.providerProfiles.map((profile) => (
          <div
            key={profile.id}
            className="flex items-center gap-2 border-b border-[var(--border)] px-4 py-2 last:border-b-0"
          >
            <div className="min-w-0 flex-1">
              <div className="truncate text-[12.5px] font-semibold">{profile.name}</div>
              <div className="font-mono-ui truncate text-[11px] text-[var(--faint)]">
                {profile.kind} · {profile.baseUrl} · {profile.model}
                {profile.hasApiKey ? ` · ${L(lang, "保存时有密钥", "key present at save")}` : ""}
              </div>
            </div>
            <button
              type="button"
              className="btn h-7 px-2.5 text-[11.5px]"
              onClick={() =>
                save({
                  providerKind: profile.kind,
                  providerBaseUrl: profile.baseUrl,
                  providerModel: profile.model,
                  providerReasoningEffort: profile.reasoningEffort,
                  ...(profile.contextWindow
                    ? { providerContextWindow: profile.contextWindow }
                    : {}),
                })
              }
            >
              {L(lang, "应用", "Apply")}
            </button>
            <button
              type="button"
              className="btn h-7 px-2 text-[11.5px] text-[var(--danger)]"
              onClick={() => save({ deleteProviderProfileId: profile.id })}
              aria-label={L(lang, "删除档案", "Delete profile")}
            >
              <Trash2 size={12} />
            </button>
          </div>
        ))}
      </Group>

      <Group title={L(lang, "模型行为", "Model behavior")}>
        <Row
          lang={lang}
          title={L(lang, "推理强度", "Reasoning effort")}
          desc={L(
            lang,
            "越高越准也越慢越贵；自动 = 交给模型决定（默认）。",
            "Higher is slower and pricier; auto (default) lets the model decide.",
          )}
        >
          <Segmented
            value={provider.reasoningEffort ?? "auto"}
            onChange={(value) => save({ providerReasoningEffort: value })}
            options={[
              { value: "auto", label: L(lang, "自动", "Auto") },
              { value: "low", label: L(lang, "低", "Low") },
              { value: "medium", label: L(lang, "中", "Medium") },
              { value: "high", label: L(lang, "高", "High") },
            ]}
          />
        </Row>
        <Row
          lang={lang}
          title={L(lang, "温度 Temperature", "Temperature")}
          desc={L(
            lang,
            "回答随机性，写代码宜低。默认 0.2，范围 0–2。",
            "Randomness; low suits code. Default 0.2, range 0–2.",
          )}
        >
          <CommitSlider
            value={settings.agent.temperature}
            min={0}
            max={2}
            step={0.05}
            format={(v) => v.toFixed(2)}
            onCommit={(v) => save({ temperature: v })}
          />
        </Row>
        <Row
          lang={lang}
          title={L(lang, "单次输出上限 maxTokens", "Max output tokens")}
          desc={L(
            lang,
            "太小会截断长计划。默认 8,000，范围 512–32,000；L0 扫描另有下限保护。",
            "Too small truncates plans. Default 8,000, range 512–32,000.",
          )}
        >
          <CommitNumber
            value={settings.agent.maxTokens}
            min={512}
            max={32000}
            step={512}
            onCommit={(v) => save({ maxTokens: v })}
          />
        </Row>
      </Group>

      <Group title={L(lang, "上下文与成本", "Context & cost")}>
        <Row
          lang={lang}
          title={L(lang, "上下文窗口", "Context window")}
          desc={L(
            lang,
            "模型一次能看多少 token，决定 L0 输入阈值（窗口 60%）与压缩时机。默认 128,000。",
            "Tokens per request; drives the L0 threshold (60%) and compaction. Default 128,000.",
          )}
        >
          <CommitNumber
            value={provider.contextWindow ?? 128000}
            min={1000}
            max={4000000}
            step={1000}
            onCommit={(v) => save({ providerContextWindow: v })}
          />
        </Row>
        <Row
          lang={lang}
          title={L(lang, "压缩触发比例", "Compaction ratio")}
          desc={L(
            lang,
            "对话占满窗口的这个比例时开始压缩。默认 80%。",
            "Compact history at this share of the window. Default 80%.",
          )}
        >
          <CommitSlider
            value={provider.compactionRatio ?? 0.8}
            min={0.1}
            max={1}
            step={0.05}
            format={(v) => `${Math.round(v * 100)}%`}
            onCommit={(v) => save({ providerCompactionRatio: v })}
          />
        </Row>
        <Row
          lang={lang}
          title={L(lang, "压缩方式", "Compaction mode")}
          desc={L(
            lang,
            "自动 = 先本地裁剪、必要时模型摘要（默认）。",
            "Auto (default): local trim first, LLM summary when needed.",
          )}
        >
          <Segmented
            value={provider.compactionMode ?? "auto"}
            onChange={(value) => save({ providerCompactionMode: value })}
            options={[
              { value: "auto", label: L(lang, "自动", "Auto") },
              { value: "trim", label: L(lang, "本地裁剪", "Local trim") },
              { value: "llm", label: L(lang, "模型摘要", "LLM summary") },
            ]}
          />
        </Row>
        <Row
          lang={lang}
          title={L(lang, "价格（美元/百万 token）", "Prices (USD / 1M tokens)")}
          desc={L(
            lang,
            "输入 / 输出。填了才有成本估算，默认 0 / 0 只显示 token 数。",
            "Input / output. Fill to enable cost estimates; default 0 / 0.",
          )}
        >
          <span className="flex items-center gap-1.5">
            <CommitNumber
              value={provider.inputPricePerMillion ?? 0}
              min={0}
              max={10000}
              step={0.1}
              onCommit={(v) => save({ providerInputPrice: v })}
            />
            <span className="text-[var(--faint)]">/</span>
            <CommitNumber
              value={provider.outputPricePerMillion ?? 0}
              min={0}
              max={10000}
              step={0.1}
              onCommit={(v) => save({ providerOutputPrice: v })}
            />
          </span>
        </Row>
      </Group>

      <Group title={L(lang, "高级", "Advanced")}>
        <Row
          lang={lang}
          title={L(lang, "联网搜索接口", "Web search endpoint")}
          desc={L(
            lang,
            "web_search 工具的 JSON 端点（Brave/Tavily/SearXNG），另配搜索密钥（不回显）。",
            "JSON endpoint for web_search, with its own key (never echoed).",
          )}
        >
          <span className="flex flex-wrap items-center gap-1.5">
            <CommitText
              mono
              width="w-[220px]"
              value={provider.searchEndpoint ?? ""}
              placeholder="https://…"
              onCommit={(v) => save({ providerSearchEndpoint: v.trim() })}
            />
            <input
              className="field font-mono-ui w-[160px]"
              type="password"
              value={searchKeyDraft}
              autoComplete="off"
              placeholder={
                provider.hasSearchApiKey ? "••••••••" : L(lang, "搜索密钥", "Search key")
              }
              onChange={(event) => setSearchKeyDraft(event.target.value)}
              onBlur={() => {
                if (searchKeyDraft.trim()) {
                  save({ searchApiKey: searchKeyDraft.trim() });
                  setSearchKeyDraft("");
                }
              }}
            />
            {provider.hasSearchApiKey ? (
              <button
                type="button"
                className="btn h-8 text-[11.5px] text-[var(--danger)]"
                onClick={() => save({ searchApiKey: null })}
              >
                {L(lang, "删除", "Delete")}
              </button>
            ) : null}
          </span>
        </Row>
        <div className="border-b border-[var(--border)] px-4 py-3">
          <div className="text-[13.5px] font-semibold">
            {L(lang, "自定义请求头", "Custom headers")}
          </div>
          <div className="mt-0.5 text-[12px] text-[var(--muted)]">
            {L(
              lang,
              "每行一个 Key: Value，每次请求额外带上，给特殊网关/代理用。慎填密钥类内容（明文存设置）。失焦保存。",
              "One Key: Value per line, sent with every request. Stored in plain settings — avoid secrets. Saves on blur.",
            )}
          </div>
          <textarea
            className="field font-mono-ui mt-2 h-20 w-full resize-y text-[11.5px]"
            value={headersText}
            spellCheck={false}
            placeholder={"X-Gateway: team-a"}
            onChange={(event) => setHeadersDraft(event.target.value)}
            onBlur={() => {
              if (headersDraft === null) return;
              const headers: Record<string, string> = {};
              for (const line of headersDraft.split(/\r?\n/)) {
                const match = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(line.trim());
                if (match?.[1]) headers[match[1]] = match[2].trim();
              }
              save({ providerCustomHeaders: headers });
              setHeadersDraft(null);
            }}
          />
        </div>
        <Row
          lang={lang}
          title={L(lang, "请求日志", "Request logs")}
          desc={logPath || L(lang, "LLM 诊断日志（JSONL）", "LLM diagnostics log (JSONL)")}
        >
          <button
            type="button"
            className="btn h-8 text-[11.5px]"
            onClick={() => void window.jin.openLlmLogFolder()}
          >
            <Terminal size={11} />
            {L(lang, "打开日志目录", "Open log folder")}
          </button>
        </Row>
      </Group>
    </>
  );
}

function SafetySection({ settings, lang, save }: SectionProps) {
  const agent = settings.agent;
  const rtkStatus = useJin((state) => state.rtkStatus);
  const installRtk = useJin((state) => state.installRtk);
  const [rtk, setRtk] = useState<{ installed: boolean; version: string | null } | null>(null);
  const [rtkBusy, setRtkBusy] = useState(false);
  useEffect(() => {
    void rtkStatus()
      .then(setRtk)
      .catch(() => setRtk(null));
  }, [rtkStatus]);

  return (
    <>
      <Group title={L(lang, "执行隔离", "Execution isolation")}>
        <Row
          lang={lang}
          tag="danger"
          title={L(lang, "沙箱（受限执行）", "Sandbox (restricted execution)")}
          desc={L(
            lang,
            "开：命令只带白名单环境变量（密钥类剥离）、HOME/TMP 指进隔离区、Linux（unshare mount/bwrap）/macOS（sandbox-exec）尽力禁网并阻止 workspace 外写入、跑完检测区内越界写入。关：继承完整环境。注意：不是完整 OS 沙箱（读不限制、node_modules 链接可写），Windows 无禁网与写入阻止、只能检测。默认关（剥环境会弄坏需要私有源/令牌的项目）。",
            "On: env whitelist (secrets stripped), HOME/TMP redirected, best-effort network isolation and outside-workspace write prevention on Linux (unshare mount/bwrap) and macOS (sandbox-exec), in-workspace write-scope detection. Not a full OS sandbox (reads unrestricted, symlinked node_modules writable); Windows has neither network isolation nor write prevention, detection only. Default off.",
          )}
        >
          <ToggleSwitch
            checked={agent.sandbox}
            label="sandbox"
            onToggle={(v) => save({ agentSandbox: v })}
          />
        </Row>
        <Row
          lang={lang}
          title={L(lang, "启动冒烟检查", "Startup smoke check")}
          desc={L(
            lang,
            "验收时在隔离区短时启动 start/dev 脚本探活，固定 8 秒（不受命令超时设置影响），并轮询 HTTP GET /（<500 提前通过、只有 5xx 失败、无应答按存活通过）。默认关（可能占端口、写文件、要真实凭证）。",
            "Briefly launch start/dev in isolation during acceptance; fixed 8s probe (not governed by the command timeout), plus HTTP GET / polling (sub-500 passes early, only-5xx fails, no answer passes on liveness). Default off.",
          )}
        >
          <Segmented
            value={agent.smokeTest}
            onChange={(value) => save({ agentSmokeTest: value })}
            options={[
              { value: "off", label: L(lang, "关", "Off") },
              { value: "auto", label: L(lang, "自动", "Auto") },
            ]}
          />
        </Row>
      </Group>
      <Group title={L(lang, "并行与步数", "Parallelism & steps")}>
        <Row
          lang={lang}
          title={L(lang, "并行 worker 数", "Parallel workers")}
          desc={L(
            lang,
            "自动（默认）= 任务真独立才拆、最多 3 个，地盘互不重叠；1 = 永远单干。范围 0–4。",
            "Auto (default): split only when truly independent, max 3. 1 = always solo. Range 0–4.",
          )}
        >
          <Segmented
            value={String(agent.maxWorkers)}
            onChange={(value) => save({ agentMaxWorkers: Number(value) })}
            options={[
              { value: "0", label: L(lang, "自动", "Auto") },
              { value: "1", label: "1" },
              { value: "2", label: "2" },
              { value: "3", label: "3" },
              { value: "4", label: "4" },
            ]}
          />
        </Row>
        <Row
          lang={lang}
          tag="new"
          title={L(lang, "单 worker 步数上限", "Worker step limit")}
          desc={L(
            lang,
            "一个 worker 最多走多少步工具调用，走满停并报告。默认 32，范围 4–128。",
            "Tool steps per worker before it stops and reports. Default 32, range 4–128.",
          )}
        >
          <CommitNumber
            value={agent.maxSteps ?? 32}
            min={4}
            max={128}
            suffix={L(lang, "步", "steps")}
            onCommit={(v) => save({ agentMaxSteps: v })}
          />
        </Row>
        <Row
          lang={lang}
          tag="new"
          title={L(lang, "验收 repair 轮数", "Repair rounds")}
          desc={L(
            lang,
            "项目检查不过时自动修几轮再验。默认 2，范围 0–5；调大更可能修好，也更烧 token。",
            "Auto-repair rounds after failing checks. Default 2, range 0–5.",
          )}
        >
          <CommitNumber
            value={agent.repairRounds ?? 2}
            min={0}
            max={5}
            suffix={L(lang, "轮", "rounds")}
            onCommit={(v) => save({ agentRepairRounds: v })}
          />
        </Row>
      </Group>
      <Group title={L(lang, "省 token 与超时", "Token saving & timeout")}>
        <Row
          lang={lang}
          title={L(lang, "工具输出压缩（RTK）", "RTK output compression")}
          desc={
            (rtk?.installed
              ? L(
                  lang,
                  `RTK 已就绪${rtk.version ? `（${rtk.version}）` : ""}。`,
                  `RTK ready${rtk.version ? ` (${rtk.version})` : ""}. `,
                )
              : L(
                  lang,
                  "RTK 未安装，开启也自动原样运行。",
                  "RTK not installed; commands run unchanged. ",
                )) +
            L(
              lang,
              "命令输出进模型上下文前先压缩，失败自动原样。默认关。",
              "Compress command output before model context. Default off.",
            )
          }
        >
          <span className="flex items-center gap-2">
            {!rtk?.installed ? (
              <button
                type="button"
                className="btn h-8 text-[11.5px]"
                disabled={rtkBusy}
                onClick={() => {
                  setRtkBusy(true);
                  void installRtk()
                    .then(() => rtkStatus())
                    .then(setRtk)
                    .catch(() => undefined)
                    .finally(() => setRtkBusy(false));
                }}
              >
                {rtkBusy ? <Spinner size={11} /> : <Download size={11} />}
                {L(lang, "安装 RTK", "Install RTK")}
              </button>
            ) : null}
            <ToggleSwitch
              checked={agent.rtkCompression}
              label="rtk"
              onToggle={(v) => save({ agentRtkCompression: v })}
            />
          </span>
        </Row>
        <Row
          lang={lang}
          tag="new"
          title={L(lang, "命令超时", "Command timeout")}
          desc={L(
            lang,
            "覆盖 Agent shell 与约束/断言命令：单条最长跑多久，超时杀掉并把输出尾巴给模型。默认 120 秒，范围 5–600。项目检查（typecheck/lint/test/build，含 monorepo 受影响包）取 max(此值, 180 秒)，不会被调得更严；启动冒烟固定探活 8 秒，不受此值影响。",
            "Covers agent shell and constraint/assertion commands; killed on timeout with output tail. Default 120s, range 5–600. Project checks (typecheck/lint/test/build, incl. affected monorepo packages) use max(this, 180s) and are never tightened by it; the startup smoke probe is fixed at 8s.",
          )}
        >
          <CommitNumber
            value={agent.commandTimeoutSeconds ?? 120}
            min={5}
            max={600}
            suffix={L(lang, "秒", "s")}
            onCommit={(v) => save({ agentCommandTimeoutSeconds: v })}
          />
        </Row>
      </Group>
      <Note tone="blue">
        {L(
          lang,
          "审阅门、白名单地盘、计划哈希绑定是 Jin 的地基，不提供关闭开关。想让 Agent 更自由，正确做法是把白名单划大，而不是拆门。",
          "The review gate, write whitelist and plan-hash binding are Jin's foundation and have no off switch. Widen the whitelist instead of removing the gate.",
        )}
      </Note>
      <div className="mt-6">
        <RulesSection />
      </div>
    </>
  );
}

function ScanSection({ settings, lang, save }: SectionProps) {
  const agent = settings.agent;
  return (
    <>
      <Group title={L(lang, "语义扫描", "Semantic scan")}>
        <Row
          lang={lang}
          title={L(lang, "语义精修", "Semantic refinement")}
          desc={L(
            lang,
            "开（默认）：手动扫描时模型精修 L1 种类/职责/标签，架构图更准但花 token。关：只用静态事实。首次建架构始终需要模型。",
            "On (default): model refines L1 on manual scans. Off: static facts only. First architecture always needs the model.",
          )}
        >
          <ToggleSwitch
            checked={agent.semanticScan}
            label="semantic"
            onToggle={(v) => save({ semanticScan: v })}
          />
        </Row>
        <Row
          lang={lang}
          tag="new"
          title={L(lang, "L0 输入策略", "L0 input strategy")}
          desc={L(
            lang,
            "全量优先（默认）：全量 LSP 事实，超上下文 60% 才逐级降级；均衡从「仅名字」起；省 token 从目录聚合起。",
            "Full first (default), degrading past 60% of context; balanced starts at names-only; frugal at directory aggregation.",
          )}
        >
          <Segmented
            value={agent.l0InputStrategy ?? "full"}
            onChange={(value) => save({ agentL0InputStrategy: value })}
            options={[
              { value: "full", label: L(lang, "全量优先", "Full") },
              { value: "balanced", label: L(lang, "均衡", "Balanced") },
              { value: "frugal", label: L(lang, "省 token", "Frugal") },
            ]}
          />
        </Row>
      </Group>
      <Group title={L(lang, "预算熔断", "Budget circuit-breaker")}>
        <Row
          lang={lang}
          tag="warn"
          title={L(lang, "单轮扫描 token 预算", "Scan token budget")}
          desc={L(
            lang,
            "一轮架构设计最多烧多少 token，超了立即停、保留进度、重试续跑不重来。默认 200,000，范围 10,000–2,000,000。调大前想想账单。",
            "Hard cap per design pass; stops, keeps progress, resumes on retry. Default 200,000.",
          )}
        >
          <CommitNumber
            value={agent.scanTokenBudget ?? 200000}
            min={10000}
            max={2000000}
            step={10000}
            suffix="tokens"
            onCommit={(v) => save({ agentScanTokenBudget: v })}
          />
        </Row>
        <Row
          lang={lang}
          tag="new"
          title={L(lang, "扫前成本预估", "Pre-scan estimate")}
          desc={L(
            lang,
            "预估超 10 万 token 时开扫前先告知文件数/轮数/量级，只告知不阻塞。默认开。",
            "Heads-up message when the estimate exceeds 100k tokens. Default on.",
          )}
        >
          <ToggleSwitch
            checked={agent.scanEstimateNotice !== false}
            label="estimate"
            onToggle={(v) => save({ agentScanEstimateNotice: v })}
          />
        </Row>
        <Row
          lang={lang}
          tag="new"
          title={L(lang, "L0 攻坚次数", "L0 attempts")}
          desc={L(
            lang,
            "L0 总结失败时诊断换策略重扫的上限。没有 L0 就阻塞，绝不拿目录地图冒充。默认 3，范围 1–6。",
            "Diagnosis retries before blocking without L0. Default 3, range 1–6.",
          )}
        >
          <CommitNumber
            value={agent.l0MaxAttempts ?? 3}
            min={1}
            max={6}
            suffix={L(lang, "次", "tries")}
            onCommit={(v) => save({ agentL0MaxAttempts: v })}
          />
        </Row>
      </Group>
      <Group title={L(lang, "续跑与进度", "Resume & progress")}>
        <Row
          lang={lang}
          title={L(lang, "断点续跑", "Checkpoint resume")}
          desc={L(
            lang,
            "checkpoint 每批落盘、pending 持久化，关应用回来从未完成处继续，已完成批次零调用。恒开，不提供关闭——关了只会重烧 token。",
            "Checkpoints per batch; resume never redoes finished work. Always on — disabling would only re-burn tokens.",
          )}
        >
          <span
            className="flex items-center gap-1.5 text-[11.5px] text-[var(--faint)]"
            role="note"
            aria-label={L(lang, "断点续跑恒开，不可关闭", "Checkpoint resume is always on")}
          >
            <Lock size={11} />
            {L(lang, "恒开", "Always on")}
          </span>
        </Row>
        <Row
          lang={lang}
          tag="new"
          title={L(lang, "进度里显示 token", "Tokens in progress")}
          desc={L(
            lang,
            "扫描进度带「已用/预算 token」。默认开。",
            "Show used/budget tokens in scan progress. Default on.",
          )}
        >
          <ToggleSwitch
            checked={agent.scanProgressTokens !== false}
            label="progress tokens"
            onToggle={(v) => save({ agentScanProgressTokens: v })}
          />
        </Row>
      </Group>
    </>
  );
}

function ToolsSection({ lang }: { lang: Lang }) {
  const [audit, setAudit] = useState<ToolAuditEntry[] | null>(null);
  const [auditError, setAuditError] = useState<string | null>(null);
  const loadAudit = async (): Promise<void> => {
    setAuditError(null);
    try {
      setAudit(await window.jin.toolAudit(50));
    } catch (error) {
      setAuditError(errorMessage(error));
    }
  };
  return (
    <>
      <ToolsTab />
      <Group title={L(lang, "审计", "Audit")}>
        <Row
          lang={lang}
          tag="new"
          title={L(lang, "工具调用审计", "Tool-call audit")}
          desc={L(
            lang,
            "Agent 的 shell 调用逐条记账（.jin/cache/shell-audit.jsonl），含被拒绝的命令。文件编辑的审计在 WAL 版本记录里；这里只展示 shell 部分，不冒充全量工具审计。",
            "Every agent shell call is logged (.jin/cache/shell-audit.jsonl), including rejections. File edits are audited in WAL versions; this shows the shell part only.",
          )}
        >
          <button type="button" className="btn h-8 text-[11.5px]" onClick={() => void loadAudit()}>
            {L(lang, "查看最近 50 条", "View latest 50")}
          </button>
        </Row>
        {auditError ? (
          <div className="px-4 py-2 text-[11.5px] text-[var(--danger)]">{auditError}</div>
        ) : null}
        {audit !== null ? (
          audit.length === 0 ? (
            <div className="px-4 py-2 text-[11.5px] text-[var(--faint)]">
              {L(lang, "还没有 shell 调用记录。", "No shell calls recorded yet.")}
            </div>
          ) : (
            <div className="max-h-[320px] overflow-auto px-4 py-2">
              {audit.map((entry, index) => (
                <div
                  key={`${entry.at}-${index}`}
                  className="border-b border-[var(--border)] py-1.5 last:border-b-0"
                >
                  <div className="font-mono-ui text-[11.5px] break-words">
                    $ {entry.command}
                    {entry.rejected ? (
                      <span className="text-[var(--danger)]">
                        {" "}
                        · {L(lang, "已拒绝", "rejected")}: {entry.rejected}
                      </span>
                    ) : null}
                  </div>
                  <div className="text-[10.5px] text-[var(--faint)]">
                    {entry.at ? entry.at.replace("T", " ").slice(0, 19) : ""} · cwd {entry.cwd}
                    {entry.rtkCommand ? ` · RTK: ${entry.rtkCommand}` : ""}
                  </div>
                </div>
              ))}
            </div>
          )
        ) : null}
      </Group>
      <Note tone="amber">
        {L(
          lang,
          "MCP 服务器和 Skill 都是第三方代码/提示词。白名单管得住它写哪，管不住它说什么——只装你信得过的来源。市场安装后可能需要重启 Jin。",
          "MCP servers and skills are third-party code/prompts. The whitelist controls where they write, not what they say. Marketplace installs may need a restart.",
        )}
      </Note>
    </>
  );
}

function GitSection({ settings, lang, save, onClose }: SectionProps & { onClose?: () => void }) {
  const app = useJin((state) => state.app);
  const closeProject = useJin((state) => state.closeProject);
  const busy = useJin((state) => state.busy);
  const [confirmClose, setConfirmClose] = useState(false);
  return (
    <>
      <Group title={L(lang, "身份", "Identity")}>
        <Row
          lang={lang}
          title={L(lang, "显示名", "Display name")}
          desc={L(
            lang,
            "写进 WAL 的作者名，默认取系统用户名。",
            "Author name written into the WAL; defaults to the OS username.",
          )}
        >
          <CommitText
            value={settings.identity.name}
            onCommit={(v) => v.trim() && save({ userName: v.trim() })}
          />
        </Row>
        <Row
          lang={lang}
          title={L(lang, "邮箱", "Email")}
          desc={L(lang, "写进 WAL 与提交信息，可留空。", "Written into WAL/commits; may be empty.")}
        >
          <CommitText
            value={settings.identity.email}
            placeholder="you@example.com"
            onCommit={(v) => save({ userEmail: v.trim() })}
          />
        </Row>
        <Row
          lang={lang}
          title="Actor ID"
          desc={L(
            lang,
            "你在账本里的唯一标识，自动生成、只读。换机器会是新 ID，靠名字和邮箱认人。",
            "Your ledger identity; generated and read-only. A new machine gets a new ID.",
          )}
        >
          <span
            className="font-mono-ui max-w-[320px] truncate text-[11.5px] text-[var(--muted)]"
            title={settings.identity.actorId}
          >
            {settings.identity.actorId}
          </span>
        </Row>
      </Group>
      <div className="mt-6">
        <TeamTab />
      </div>
      <Group title={L(lang, "当前项目", "Current project")}>
        <Row
          lang={lang}
          title={L(lang, "项目信息", "Project info")}
          desc={
            app?.project
              ? `${app.project.name} · ${app.project.root} · ${L(lang, "分支", "branch")} ${app.project.gitBranch ?? "—"} · ${L(lang, "扫描根", "scan roots")} ${app.project.scanRoots.join(", ") || "—"} · ${L(lang, "已扫文件", "files")} ${app.scan.files} · WAL ${app.wal.records} ${L(lang, "条", "records")}`
              : L(lang, "尚未打开项目。", "No project open.")
          }
        >
          <span className="text-[11.5px] text-[var(--faint)]">
            {app?.project?.languages.join(" · ") || "—"}
          </span>
        </Row>
        <Row
          lang={lang}
          title={L(lang, "关闭项目", "Close project")}
          desc={L(
            lang,
            "回到欢迎页。未完成的扫描进度已落盘，下次打开续跑。",
            "Back to welcome. Scan progress is checkpointed and resumes next open.",
          )}
        >
          {confirmClose ? (
            <span className="flex gap-1.5">
              <button
                type="button"
                className="btn h-8 text-[11.5px] text-[var(--danger)]"
                disabled={Boolean(busy) || !app?.project}
                onClick={() => {
                  void closeProject();
                  onClose?.();
                }}
              >
                {L(lang, "确认关闭", "Confirm close")}
              </button>
              <button
                type="button"
                className="btn h-8 text-[11.5px]"
                onClick={() => setConfirmClose(false)}
              >
                {L(lang, "取消", "Cancel")}
              </button>
            </span>
          ) : (
            <button
              type="button"
              className="btn h-8 text-[11.5px] text-[var(--danger)]"
              disabled={!app?.project}
              onClick={() => setConfirmClose(true)}
            >
              {L(lang, "关闭项目", "Close project")}
            </button>
          )}
        </Row>
      </Group>
    </>
  );
}

const SHORTCUTS: Array<[string, string, string]> = [
  ["⌘K", "命令面板", "Command palette"],
  ["⌘O", "打开项目", "Open project"],
  ["⌘⇧N", "新建项目", "New project"],
  ["⌘⇧S", "扫描", "Scan"],
  ["⌘⇧⏎", "批准并实现", "Approve & implement"],
  ["⌘,", "设置", "Settings"],
];

function LookSection({ settings, lang, save }: SectionProps) {
  return (
    <>
      <Group title={L(lang, "语言", "Language")}>
        <Row
          lang={lang}
          title={L(lang, "界面语言", "Interface language")}
          desc={L(
            lang,
            "即时生效；WAL 已写内容保持原语言。代码默认 English。",
            "Applies instantly; WAL content keeps its language. Code default: English.",
          )}
        >
          <Segmented
            value={settings.language}
            onChange={(value) => save({ language: value })}
            options={[
              { value: "zh", label: "简体中文" },
              { value: "en", label: "English" },
            ]}
          />
        </Row>
      </Group>
      <Group title={L(lang, "外观", "Appearance")}>
        <Row
          lang={lang}
          title={L(lang, "主题", "Theme")}
          desc={L(lang, "默认深色。", "Default dark.")}
        >
          <Segmented
            value={settings.theme}
            onChange={(value) => save({ theme: value })}
            options={[
              { value: "dark", label: L(lang, "深色", "Dark") },
              { value: "light", label: L(lang, "浅色", "Light") },
              { value: "system", label: L(lang, "跟随系统", "System") },
            ]}
          />
        </Row>
        <Row
          lang={lang}
          title={L(lang, "玻璃质感", "Glass")}
          desc={L(
            lang,
            "面板半透明与模糊强度，默认轻微。关掉更省电、对比更强。",
            "Translucency strength, default subtle.",
          )}
        >
          <Segmented
            value={settings.glass}
            onChange={(value) => save({ glass: value })}
            options={[
              { value: "off", label: L(lang, "关", "Off") },
              { value: "subtle", label: L(lang, "轻微", "Subtle") },
              { value: "medium", label: L(lang, "中", "Medium") },
              { value: "strong", label: L(lang, "强", "Strong") },
            ]}
          />
        </Row>
        <Row
          lang={lang}
          title={L(lang, "减少动态效果", "Reduce motion")}
          desc={L(
            lang,
            "关掉动画与脉冲提示。默认关。",
            "Disable animation and pulsing. Default off.",
          )}
        >
          <ToggleSwitch
            checked={settings.ui.reduceMotion}
            label="reduce motion"
            onToggle={(v) => save({ reduceMotion: v })}
          />
        </Row>
        <Row
          lang={lang}
          tag="new"
          title={L(lang, "字号缩放", "Font scale")}
          desc={L(
            lang,
            "界面整体缩放，默认 100%，范围 85%–130%。",
            "Whole-UI scale, default 100%, range 85%–130%.",
          )}
        >
          <CommitSlider
            value={settings.ui.fontScale ?? 1}
            min={0.85}
            max={1.3}
            step={0.05}
            format={(v) => `${Math.round(v * 100)}%`}
            onCommit={(v) => save({ uiFontScale: v })}
          />
        </Row>
      </Group>
      <Group title={L(lang, "快捷键", "Shortcuts")}>
        <Row
          lang={lang}
          title={L(lang, "命令面板", "Command palette")}
          desc={L(
            lang,
            "搜命令与项目。改键尚未落地，当前固定 ⌘K / Ctrl+K。",
            "Search commands and projects. Rebinding is not implemented yet; fixed to ⌘K / Ctrl+K.",
          )}
        >
          <span className="font-mono-ui text-[12.5px]">⌘K</span>
        </Row>
        <div className="px-4 py-3">
          <div className="text-[13.5px] font-semibold">
            {L(lang, "常用快捷键一览", "Shortcut reference")}
          </div>
          <div className="mt-2 grid gap-1.5 sm:grid-cols-2">
            {SHORTCUTS.map(([keys, zh, en]) => (
              <div
                key={keys}
                className="flex items-center justify-between rounded-lg border border-[var(--border)] px-2.5 py-1.5 text-[12px]"
              >
                <span>{L(lang, zh, en)}</span>
                <span className="font-mono-ui text-[var(--muted)]">{keys}</span>
              </div>
            ))}
          </div>
        </div>
      </Group>
    </>
  );
}

function DataSection({ settings, lang, save, saveAsync }: SectionProps) {
  const t = useT();
  const app = useJin((state) => state.app);
  const update = useJin((state) => state.update);
  const checkForUpdates = useJin((state) => state.checkForUpdates);
  const downloadUpdate = useJin((state) => state.downloadUpdate);
  const installUpdate = useJin((state) => state.installUpdate);
  const refresh = useJin((state) => state.refresh);
  const notify = useJin((state) => state.notify);
  const [confirmReset, setConfirmReset] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [dataMessage, setDataMessage] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const metrics = app?.metrics;
  const delivery = metrics?.delivery;
  const rate = (value: number | null | undefined): string =>
    value === null || value === undefined ? "—" : `${Math.round(value * 100)}%`;

  const exportConfig = (): void => {
    const blob = new Blob([JSON.stringify(settingsExportPayload(settings), null, 2)], {
      type: "application/json",
    });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = "jin-settings.json";
    anchor.click();
    URL.revokeObjectURL(url);
    notify(
      "success",
      L(
        lang,
        "配置已导出（不含密钥与疑似密钥的请求头）",
        "Config exported (no keys or secret-looking headers)",
      ),
    );
  };

  const importConfig = async (file: File): Promise<void> => {
    try {
      const patch = patchFromImportedConfig(JSON.parse(await file.text()) as unknown);
      if (!patch) {
        setDataMessage(L(lang, "这不是 Jin 导出的配置文件。", "Not a Jin settings export."));
        return;
      }
      // Only claim success after the save actually landed; the patch also
      // clears the stored provider/search keys so an old key is never sent
      // to the imported endpoint.
      const saved = await saveAsync(patch);
      setDataMessage(
        saved
          ? L(
              lang,
              "配置已导入，本机旧的 Provider/搜索密钥已清除。密钥不在文件里，请为新配置重新填。",
              "Imported; previously stored provider/search keys were cleared. Keys are not in the file — re-enter them for the imported config.",
            )
          : L(lang, "导入失败，配置未生效。", "Import failed; nothing was applied."),
      );
    } catch (error) {
      setDataMessage(errorMessage(error));
    }
  };

  return (
    <>
      <div className="grid grid-cols-2 gap-2.5 lg:grid-cols-4">
        {[
          [
            L(lang, "WAL 记录", "WAL records"),
            formatCount(app?.wal.records ?? 0),
            L(lang, "架构决策账本，随仓库走", "Decision ledger, travels with repo"),
          ],
          [
            L(lang, "度量账本", "Metrics"),
            delivery?.since ? delivery.since.slice(0, 10) : L(lang, "暂无", "None yet"),
            L(lang, "自埋点起算，不回填历史", "Since instrumentation, no backfill"),
          ],
          [
            L(lang, "缓存", "Cache"),
            ".jin/cache",
            L(lang, "扫描 checkpoint 与 pending", "Scan checkpoint & pending"),
          ],
          [
            L(lang, "密钥", "Keys"),
            settings.provider.hasApiKey ? L(lang, "已保存", "Stored") : L(lang, "未保存", "None"),
            L(lang, "系统钥匙串加密，界面不回显", "Encrypted, never echoed"),
          ],
        ].map(([label, value, detail]) => (
          <div key={label} className="inner-panel p-3">
            <div className="text-[11px] text-[var(--faint)]">{label}</div>
            <div className="font-mono-ui mt-0.5 truncate text-[17px] font-bold">{value}</div>
            <div className="text-[11px] text-[var(--muted)]">{detail}</div>
          </div>
        ))}
      </div>

      {metrics && delivery ? (
        <div className="mt-3">
          <SectionLabel>{L(lang, "交付指标", "Delivery metrics")}</SectionLabel>
          <div className="mt-2 grid grid-cols-2 gap-px overflow-hidden rounded-xl border border-[var(--border)] bg-[var(--border)] lg:grid-cols-4">
            {[
              [
                L(lang, "一次通过率", "First-pass rate"),
                rate(delivery.firstPassRate),
                `${delivery.firstPass}/${delivery.completed} ${L(lang, "任务", "tasks")}`,
              ],
              [
                L(lang, "平均 token/任务", "Avg tokens/task"),
                delivery.averageTokensPerTask === null
                  ? "—"
                  : formatCount(delivery.averageTokensPerTask),
                `${L(lang, "平均 repair", "avg repair")} ${delivery.averageRepairRounds ?? "—"}`,
              ],
              [
                L(lang, "任务数", "Tasks"),
                String(delivery.tasks),
                `${L(lang, "撤销", "undos")} ${delivery.undos} · ${L(lang, "请求修改", "request-changes")} ${delivery.requestChanges}`,
              ],
              [
                L(lang, "扫描", "Scans"),
                String(delivery.scans),
                `${L(lang, "部分完成", "partial")} ${delivery.scansPartial}`,
              ],
              [
                L(lang, "审批中位时长", "Approval median"),
                metrics.approval.medianMs === null
                  ? "—"
                  : `${Math.round(metrics.approval.medianMs / 1000)}s`,
                `${metrics.approval.count} ${L(lang, "次审批", "approvals")}`,
              ],
              [
                L(lang, "漂移率", "Drift rate"),
                rate(metrics.drift.rate),
                `${metrics.drift.drifted}/${metrics.drift.implemented}`,
              ],
              [
                L(lang, "复用通过率", "Reuse pass"),
                rate(metrics.reuse.rate),
                `${metrics.reuse.passed}/${metrics.reuse.applicable}`,
              ],
              [
                L(lang, "验收通过率", "Acceptance pass"),
                rate(delivery.acceptanceRate),
                `${delivery.acceptancePassed}/${delivery.acceptancePassed + delivery.acceptanceFailed} ${L(lang, "有结论的尝试", "verdicts")}`,
              ],
              [
                L(lang, "批准率", "Approval rate"),
                rate(metrics.approval.approvalRate),
                `${metrics.approval.approved}/${metrics.approval.approved + metrics.approval.rejected} ${L(lang, "WAL 决策（含被修订取代）", "WAL decisions (incl. superseded)")}`,
              ],
              [
                L(lang, "回滚率", "Rollback rate"),
                rate(metrics.approval.rollbackRate),
                `${metrics.approval.rolledBack}/${metrics.approval.approved} ${L(lang, "已批准版本", "approved versions")}`,
              ],
              [
                L(lang, "任务通过率", "Task pass rate"),
                rate(delivery.completed > 0 ? delivery.passed / delivery.completed : null),
                `${delivery.passed}/${delivery.completed} ${L(lang, "已完成任务", "completed tasks")}`,
              ],
              [
                L(lang, "累计 token", "Total tokens"),
                formatCount(metrics.usage.totalTokens),
                metrics.usage.pricedCalls > 0
                  ? `$${metrics.usage.costUsd.toFixed(2)}`
                  : L(lang, "未填价格不算成本", "no prices set"),
              ],
            ].map(([label, value, detail]) => (
              <div key={label} className="bg-[var(--panel)] px-3 py-2.5">
                <div className="text-[11px] text-[var(--faint)]">{label}</div>
                <div className="font-mono-ui mt-0.5 text-[15px] font-semibold">{value}</div>
                <div className="text-[10.5px] text-[var(--faint)]">{detail}</div>
              </div>
            ))}
          </div>
        </div>
      ) : null}

      <Group title={L(lang, "更新", "Updates")}>
        <Row
          lang={lang}
          title={L(lang, "自动检查更新", "Auto-check updates")}
          desc={L(
            lang,
            "启动后不久检查，有更新提醒，不自动装。默认开。",
            "Check shortly after launch; never auto-install. Default on.",
          )}
        >
          <ToggleSwitch
            checked={settings.updates.autoCheck}
            label="auto check"
            onToggle={(v) => save({ updateAutoCheck: v })}
          />
        </Row>
        <Row
          lang={lang}
          title={L(lang, "更新源", "Update feed")}
          desc={L(
            lang,
            "更新包下载地址，默认官方发布源。自建分发才需要改。",
            "Feed URL; official source by default.",
          )}
        >
          <CommitText
            mono
            width="w-[280px]"
            value={settings.updates.feedUrl}
            onCommit={(v) => save({ updateFeedUrl: v.trim() })}
          />
        </Row>
        <Row
          lang={lang}
          title={L(lang, "手动检查 / 下载 / 安装", "Check / download / install")}
          desc={
            update
              ? updateStatusText(update, t)
              : L(lang, "三步分开由你确认。", "Three steps, each confirmed by you.")
          }
        >
          <span className="flex gap-1.5">
            <button
              type="button"
              className="btn h-8 text-[11.5px]"
              disabled={update?.canCheck === false}
              onClick={() => void checkForUpdates()}
            >
              {L(lang, "检查更新", "Check")}
            </button>
            <button
              type="button"
              className="btn h-8 text-[11.5px]"
              disabled={!update?.canDownload}
              onClick={() => void downloadUpdate()}
            >
              {L(lang, "下载", "Download")}
            </button>
            <button
              type="button"
              className="btn h-8 text-[11.5px]"
              disabled={!update?.canInstall}
              onClick={() => void installUpdate()}
            >
              {update?.manual
                ? L(lang, "手动更新", "Manual update")
                : L(lang, "重启安装", "Install & restart")}
            </button>
          </span>
        </Row>
      </Group>

      <Group title={L(lang, "数据管理", "Data management")}>
        <Row
          lang={lang}
          tag="new"
          title={L(lang, "检索向量", "Retrieval vectors")}
          desc={
            app?.rag.degraded
              ? L(
                  lang,
                  `已降级为 feature-hash 向量，语义检索质量下降。原因：${
                    app.rag.reason === "lfs-pointer"
                      ? "BGE 模型文件是未拉取的 Git LFS 指针（打包时未 git lfs pull）"
                      : app.rag.reason === "missing"
                        ? "BGE 模型文件缺失"
                        : app.rag.reason === "too-small"
                          ? "BGE 模型文件不完整（体积异常）"
                          : "BGE 模型加载失败（ONNX 运行时错误）"
                  }。修复模型文件后重启 Jin 恢复。`,
                  `Degraded to feature-hash vectors; semantic retrieval quality is reduced. Reason: ${
                    app.rag.reason === "lfs-pointer"
                      ? "the BGE model file is an unpulled Git LFS pointer (packaged without git lfs pull)"
                      : app.rag.reason === "missing"
                        ? "the BGE model file is missing"
                        : app.rag.reason === "too-small"
                          ? "the BGE model file is truncated (implausible size)"
                          : "the BGE model failed to load (ONNX runtime error)"
                  }. Fix the model file and restart Jin to recover.`,
                )
              : L(
                  lang,
                  "BGE-small 语义向量（384 维）正常工作，复用检索走语义匹配。",
                  "BGE-small semantic vectors (384-d) are live; reuse retrieval uses semantic matching.",
                )
          }
        >
          <span
            className={`text-[11.5px] font-semibold ${
              app?.rag.degraded ? "text-[var(--danger)]" : "text-[var(--muted)]"
            }`}
          >
            {app?.rag.degraded
              ? L(lang, "feature-hash（已降级）", "feature-hash (degraded)")
              : "BGE"}
          </span>
        </Row>
        <Row
          lang={lang}
          tag="new"
          title={L(lang, "导出配置", "Export config")}
          desc={L(
            lang,
            "导出全部设置（不含 API key/搜索密钥，疑似密钥的自定义请求头如 Authorization 也会剥离）为 JSON，换机器导入即用。档案一并导出但不带密钥。",
            "All settings as JSON, without any keys; secret-looking custom headers (e.g. Authorization) are stripped. Profiles export keyless.",
          )}
        >
          <button type="button" className="btn h-8 text-[11.5px]" onClick={exportConfig}>
            <Download size={11} />
            {L(lang, "导出", "Export")}
          </button>
        </Row>
        <Row
          lang={lang}
          tag="new"
          title={L(lang, "导入配置", "Import config")}
          desc={L(
            lang,
            "导入 Jin 导出的 JSON，立即生效。导入会清除本机已存的 Provider/搜索密钥（避免旧密钥发往新地址），导入后需重新填。",
            "Import a Jin export; applies instantly and clears stored provider/search keys so an old key never goes to the new endpoint. Re-enter keys afterwards.",
          )}
        >
          <span>
            <input
              ref={fileRef}
              type="file"
              accept="application/json,.json"
              className="hidden"
              onChange={(event) => {
                const file = event.target.files?.[0];
                if (file) void importConfig(file);
                event.target.value = "";
              }}
            />
            <button
              type="button"
              className="btn h-8 text-[11.5px]"
              onClick={() => fileRef.current?.click()}
            >
              <Upload size={11} />
              {L(lang, "导入", "Import")}
            </button>
          </span>
        </Row>
        <Row
          lang={lang}
          tag="new"
          title={L(lang, "恢复全部默认", "Reset all defaults")}
          desc={L(
            lang,
            "所有设置回出厂值并清空配置档案；密钥、身份与账本不动。二次确认。",
            "Factory defaults and clear profiles; keys, identity and ledger untouched.",
          )}
        >
          {confirmReset ? (
            <span className="flex gap-1.5">
              <button
                type="button"
                className="btn h-8 text-[11.5px] text-[var(--danger)]"
                onClick={() => {
                  save({ resetDefaults: true });
                  setConfirmReset(false);
                }}
              >
                <AlertTriangle size={11} />
                {L(lang, "确认恢复", "Confirm reset")}
              </button>
              <button
                type="button"
                className="btn h-8 text-[11.5px]"
                onClick={() => setConfirmReset(false)}
              >
                {L(lang, "取消", "Cancel")}
              </button>
            </span>
          ) : (
            <button
              type="button"
              className="btn h-8 text-[11.5px] text-[var(--danger)]"
              onClick={() => setConfirmReset(true)}
            >
              {L(lang, "恢复默认", "Reset")}
            </button>
          )}
        </Row>
        <Row
          lang={lang}
          tag="new"
          title={L(lang, "清理缓存", "Clear cache")}
          desc={L(
            lang,
            "删全部可重建缓存：索引库 index.db、扫描 checkpoint/清单与度量/用量缓存，度量与用量清零，索引随即从 WAL 重建。WAL 里的语义节点保留，下次扫描在此基础上续跑补齐，不是从零重扫。WAL、约束、聊天记录、保留暂存与撤销 checkpoint 不受影响。",
            "Delete all rebuildable cache: the index database (index.db), scan checkpoint/manifest and metrics/usage cache; metrics and usage reset to zero and the index is rebuilt from the WAL immediately. Semantic nodes in the WAL are kept, so the next scan resumes from them instead of starting over. WAL, constraints, chat, retained staging and undo checkpoints are untouched.",
          )}
        >
          {confirmClear ? (
            <span className="flex gap-1.5">
              <button
                type="button"
                className="btn h-8 text-[11.5px] text-[var(--danger)]"
                disabled={!app?.project}
                onClick={() => {
                  void window.jin
                    .clearProjectCache()
                    .then(async (result) => {
                      setDataMessage(
                        L(
                          lang,
                          `已清理：${result.removed.join(", ") || "（无缓存文件）"}`,
                          `Removed: ${result.removed.join(", ") || "(none)"}`,
                        ),
                      );
                      await refresh();
                    })
                    .catch((error: unknown) => setDataMessage(errorMessage(error)));
                  setConfirmClear(false);
                }}
              >
                {L(lang, "确认清理", "Confirm clear")}
              </button>
              <button
                type="button"
                className="btn h-8 text-[11.5px]"
                onClick={() => setConfirmClear(false)}
              >
                {L(lang, "取消", "Cancel")}
              </button>
            </span>
          ) : (
            <button
              type="button"
              className="btn h-8 text-[11.5px] text-[var(--danger)]"
              disabled={!app?.project}
              onClick={() => setConfirmClear(true)}
            >
              {L(lang, "清理", "Clear")}
            </button>
          )}
        </Row>
        {dataMessage ? (
          <div className="px-4 py-2 text-[11.5px] text-[var(--muted)]">{dataMessage}</div>
        ) : null}
      </Group>
      <Note tone="red">
        {L(
          lang,
          "删 WAL 等于删架构演进史，Jin 不提供这个按钮——要删请去仓库里手动删并提交，你会清楚自己在做什么。",
          "Deleting the WAL deletes architecture history, so Jin offers no such button — do it manually in the repo if you truly mean it.",
        )}
      </Note>
    </>
  );
}

export function SettingsPage({
  initialCategory = "model",
  onClose,
}: {
  initialCategory?: SettingsCategory;
  onClose?: () => void;
}) {
  const t = useT();
  const app = useJin((state) => state.app);
  const saveSettings = useJin((state) => state.saveSettings);
  const setSettingsCategory = useJin((state) => state.setSettingsCategory);
  const [category, setCategoryLocal] = useState<SettingsCategory>(initialCategory);
  const setCategory = (next: SettingsCategory): void => {
    setCategoryLocal(next);
    // Keep the store in sync so the rail's shield/gear/tools active state
    // follows in-page category switches, not just the entry point.
    setSettingsCategory(next);
  };
  const [query, setQuery] = useState("");
  const settings = app?.settings;
  const lang: Lang = settings?.language === "zh" ? "zh" : "en";
  const pendingConstraints = app?.constraints.proposals.length ?? 0;

  useEffect(() => {
    setCategoryLocal(initialCategory);
  }, [initialCategory]);

  const save = (patch: SettingsPatch): void => {
    void saveSettings(patch);
  };
  const saveAsync = (patch: SettingsPatch): Promise<boolean> => saveSettings(patch);

  const results = useMemo(() => filterSettingsEntries(SETTINGS_ENTRIES, query), [query]);
  const meta = CATEGORY_META.find((entry) => entry.id === category) ?? CATEGORY_META[0];
  const countFor = (id: SettingsCategory): number =>
    SETTINGS_ENTRIES.filter((entry) => entry.category === id).length;

  if (!settings || !meta) {
    return (
      <div className="flex h-full items-center justify-center text-[12px] text-[var(--faint)]">
        <Spinner size={14} />
      </div>
    );
  }

  const sectionProps: SectionProps = { settings, lang, save, saveAsync };

  return (
    <div className="flex h-full min-h-0">
      <nav className="flex w-[238px] shrink-0 flex-col border-r border-[var(--border)] bg-[var(--panel-soft)] px-3.5 py-5">
        <div className="flex items-center justify-between px-2">
          <h1 className="text-[19px] font-bold">{L(lang, "设置", "Settings")}</h1>
          {onClose ? (
            <button
              type="button"
              className="btn btn-ghost h-7 px-2"
              onClick={onClose}
              aria-label={L(lang, "关闭设置", "Close settings")}
            >
              <X size={13} />
            </button>
          ) : null}
        </div>
        <p className="mt-1 px-2 text-[12px] leading-relaxed text-[var(--faint)]">
          {L(
            lang,
            "改动即时生效，不用保存。紫标为本次新增落地的设置。",
            "Changes apply instantly. Purple tags are newly landed settings.",
          )}
        </p>
        <div className="relative mt-3.5">
          <Search
            size={13}
            className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-[var(--faint)]"
          />
          <input
            className="field w-full pl-8"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={L(lang, "搜索设置，如「预算」「沙箱」", "Search settings, e.g. budget")}
          />
        </div>
        <div className="mt-3.5 flex-1 space-y-0.5 overflow-y-auto">
          {CATEGORY_META.map((entry) => (
            <button
              key={entry.id}
              type="button"
              className={`flex w-full items-center gap-2 rounded-[10px] px-2.5 py-2 text-left text-[13.5px] font-semibold ${
                category === entry.id && !query
                  ? "bg-[var(--accent-soft)] text-[var(--accent)]"
                  : "text-[var(--muted)] hover:bg-[var(--panel)]"
              }`}
              onClick={() => {
                setCategory(entry.id);
                setQuery("");
              }}
            >
              {(() => {
                const Icon = CATEGORY_ICONS[entry.id];
                return <Icon size={14} className="shrink-0" />;
              })()}
              <span className="min-w-0 flex-1 truncate">
                {L(lang, entry.titleZh, entry.titleEn)}
              </span>
              {entry.id === "constraints" && pendingConstraints > 0 ? (
                <span className="rounded-full bg-[#f5b544] px-1.5 py-px text-[10.5px] font-extrabold text-[#2a1c02]">
                  {pendingConstraints}
                </span>
              ) : null}
              <span className="text-[11px] font-medium text-[var(--faint)]">
                {countFor(entry.id)} {L(lang, "项", "")}
              </span>
            </button>
          ))}
        </div>
        <div className="mt-4 border-t border-[var(--border)] px-2 pt-3 text-[11.5px] leading-relaxed text-[var(--faint)]">
          {settings.provider.kind !== "none"
            ? `${settings.provider.model || "…"} · ${L(lang, "已连接", "connected")}`
            : L(lang, "Provider 未配置", "Provider not configured")}
          <br />
          {L(lang, "导出不含密钥 · 恢复不动账本", "Export excludes keys · reset keeps ledger")}
        </div>
      </nav>

      <main className="min-w-0 flex-1 overflow-y-auto px-8 py-6">
        <div className="mx-auto max-w-[920px]">
          {settings.storageWarning ? (
            <div className="mb-5 flex items-start gap-2 rounded-xl border border-[var(--danger)]/40 bg-[var(--danger)]/10 px-4 py-3 text-[12.5px] leading-relaxed text-[var(--danger)]">
              <AlertTriangle size={15} className="mt-0.5 shrink-0" />
              <span className="min-w-0 break-words">
                {t("settings.storageCorrupt", { detail: settings.storageWarning })}
              </span>
            </div>
          ) : null}
          {query.trim() ? (
            <>
              <h2 className="text-[21px] font-bold">{L(lang, "搜索结果", "Search results")}</h2>
              <p className="mt-1 text-[13px] text-[var(--muted)]">
                {results.length}{" "}
                {L(lang, "项命中，点击跳到所属类。", "matches — click to jump to its category.")}
              </p>
              <div className="mt-4 overflow-hidden rounded-xl border border-[var(--border)] bg-[var(--panel)]">
                {results.length === 0 ? (
                  <div className="px-4 py-6 text-[12.5px] text-[var(--faint)]">
                    {L(lang, "没有匹配的设置项。", "No matching settings.")}
                  </div>
                ) : (
                  results.map((entry) => {
                    const owner = CATEGORY_META.find((item) => item.id === entry.category);
                    return (
                      <button
                        key={entry.id}
                        type="button"
                        className="flex w-full items-center gap-3 border-b border-[var(--border)] px-4 py-3 text-left last:border-b-0 hover:bg-[var(--panel-soft)]"
                        onClick={() => {
                          setCategory(entry.category);
                          setQuery("");
                        }}
                      >
                        <span className="min-w-0 flex-1">
                          <span className="block text-[13.5px] font-semibold">
                            {L(lang, entry.titleZh, entry.titleEn)}
                          </span>
                          <span className="mt-0.5 block text-[12px] text-[var(--muted)]">
                            {L(lang, entry.descZh, entry.descEn)}
                          </span>
                        </span>
                        <span className="chip h-[20px] shrink-0 px-2 text-[10.5px]">
                          {owner ? L(lang, owner.titleZh, owner.titleEn) : entry.category}
                        </span>
                      </button>
                    );
                  })
                )}
              </div>
            </>
          ) : (
            <>
              <h2 className="flex items-center gap-2 text-[21px] font-bold">
                {L(lang, meta.titleZh, meta.titleEn)}
                {category === "constraints" && pendingConstraints > 0 ? (
                  <span className="rounded-full bg-[#f5b544] px-2 py-0.5 text-[11px] font-extrabold text-[#2a1c02]">
                    {pendingConstraints} {L(lang, "待批", "pending")}
                  </span>
                ) : null}
              </h2>
              <p className="mt-1.5 mb-5 max-w-[760px] text-[13px] leading-relaxed text-[var(--muted)]">
                {L(lang, meta.leadZh, meta.leadEn)}
              </p>
              {category === "model" ? <ModelSection {...sectionProps} /> : null}
              {category === "safety" ? <SafetySection {...sectionProps} /> : null}
              {category === "scan" ? <ScanSection {...sectionProps} /> : null}
              {category === "tools" ? <ToolsSection lang={lang} /> : null}
              {category === "git" ? <GitSection {...sectionProps} onClose={onClose} /> : null}
              {category === "look" ? <LookSection {...sectionProps} /> : null}
              {category === "data" ? <DataSection {...sectionProps} /> : null}
              {category === "constraints" ? <ConstraintLibrarySection /> : null}
              {category === "model" ? (
                <Note tone="blue">
                  {L(
                    lang,
                    "密钥只报有无、永不回显；导出配置不含密钥。需要工具调用的模型才能跑实现流程。",
                    "Keys are write-only and excluded from exports. Implementation needs a tool-calling model.",
                  )}
                </Note>
              ) : null}
            </>
          )}
          <div className="mt-6 flex items-center gap-1.5 pb-4 text-[11px] text-[var(--faint)]">
            <Check size={11} className="text-[var(--success)]" />
            {L(
              lang,
              "全部即时生效，无保存按钮；MCP 市场安装与更新安装需你确认/可能重启。",
              "Everything applies instantly; marketplace installs and updates need your confirmation.",
            )}
            <button
              type="button"
              className="ml-2 underline"
              onClick={() => void copyText(settings.identity.actorId)}
            >
              {L(lang, "复制 Actor ID", "Copy Actor ID")}
            </button>
          </div>
        </div>
      </main>
    </div>
  );
}
