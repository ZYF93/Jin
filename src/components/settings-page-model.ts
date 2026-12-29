import type { AppSettings, L0InputStrategy, SettingsPatch } from "../../shared/ipc";
import { normalizeKeybindingOverrides } from "../../shared/keybindings";
import type { SettingsTab } from "../state/useJin";

/**
 * Pure model for the full-page settings: categories, the search index, and
 * config export/import mapping. Kept free of React/store imports so it is
 * unit-testable in a node environment.
 */

export type SettingsCategory =
  | "model"
  | "safety"
  | "scan"
  | "tools"
  | "git"
  | "look"
  | "data"
  | "constraints";

/** Map a legacy dialog tab to the new category (parent integration helper). */
export function categoryForLegacyTab(tab: SettingsTab): SettingsCategory {
  switch (tab) {
    case "provider":
      return "model";
    case "team":
      return "git";
    case "tools":
      return "tools";
    default:
      // "general" is the plain Settings entry: land on the first category.
      return "model";
  }
}

export interface SettingsSearchEntry {
  id: string;
  category: SettingsCategory;
  titleZh: string;
  titleEn: string;
  descZh: string;
  descEn: string;
  keywords: string;
}

const E = (
  id: string,
  category: SettingsCategory,
  titleZh: string,
  titleEn: string,
  descZh: string,
  descEn: string,
  keywords = "",
): SettingsSearchEntry => ({ id, category, titleZh, titleEn, descZh, descEn, keywords });

export const SETTINGS_ENTRIES: SettingsSearchEntry[] = [
  E(
    "protocol",
    "model",
    "协议",
    "Protocol",
    "跟模型服务说话的方式",
    "How Jin talks to the model service",
    "kind openai anthropic gemini ollama responses",
  ),
  E(
    "baseUrl",
    "model",
    "服务地址 Base URL",
    "Base URL",
    "模型服务的入口地址",
    "Model service endpoint",
    "endpoint url",
  ),
  E(
    "apiKey",
    "model",
    "API 密钥",
    "API key",
    "保存在本机，永不回显",
    "Stored locally, never echoed",
    "key secret token",
  ),
  E(
    "model",
    "model",
    "模型",
    "Model",
    "从服务拉取列表或手填",
    "Pick from the service list or type",
    "model catalog",
  ),
  E(
    "profiles",
    "model",
    "配置档案",
    "Provider profiles",
    "一键切换协议+地址+模型",
    "Switch endpoint bundles in one click",
    "profile preset",
  ),
  E(
    "reasoning",
    "model",
    "推理强度",
    "Reasoning effort",
    "让模型想多久",
    "How long the model thinks",
    "reasoning effort",
  ),
  E(
    "temperature",
    "model",
    "温度",
    "Temperature",
    "回答随机性，默认 0.2",
    "Randomness, default 0.2",
    "temperature",
  ),
  E(
    "maxTokens",
    "model",
    "单次输出上限",
    "Max output tokens",
    "一次回答最多生成多少",
    "Output cap per reply",
    "maxTokens",
  ),
  E(
    "contextWindow",
    "model",
    "上下文窗口",
    "Context window",
    "决定 L0 阈值与压缩时机",
    "Drives L0 threshold and compaction",
    "context window",
  ),
  E(
    "compactionRatio",
    "model",
    "压缩触发比例",
    "Compaction ratio",
    "对话占满多少开始压缩",
    "When history compaction starts",
    "compaction",
  ),
  E(
    "compactionMode",
    "model",
    "压缩方式",
    "Compaction mode",
    "本地裁剪或模型摘要",
    "Local trim or LLM summary",
    "compaction mode",
  ),
  E(
    "prices",
    "model",
    "价格",
    "Prices",
    "美元/百万 token，填了才算成本",
    "USD per million tokens",
    "price cost",
  ),
  E(
    "searchEndpoint",
    "model",
    "联网搜索接口",
    "Web search endpoint",
    "web_search 工具的 JSON 端点",
    "JSON endpoint for web_search",
    "search brave tavily",
  ),
  E(
    "customHeaders",
    "model",
    "自定义请求头",
    "Custom headers",
    "每请求额外 header",
    "Extra headers per request",
    "headers gateway",
  ),
  E(
    "logs",
    "model",
    "请求日志",
    "Request logs",
    "LLM 诊断日志 JSONL",
    "LLM diagnostics JSONL",
    "log jsonl",
  ),
  E(
    "sandbox",
    "safety",
    "沙箱（受限执行）",
    "Sandbox",
    "环境白名单、尽力禁网、越界检测；非完整 OS 沙箱",
    "Env whitelist, best-effort network isolation; not a full OS sandbox",
    "sandbox isolation",
  ),
  E(
    "smoke",
    "safety",
    "启动冒烟检查",
    "Startup smoke check",
    "隔离区启动 start/dev 探活，固定 8 秒",
    "Briefly launch start/dev in isolation, fixed 8s probe",
    "smoke",
  ),
  E(
    "pixelDiff",
    "safety",
    "像素基线对比 / 更新基线",
    "Pixel baseline diff / update",
    "截图与已提交基线逐像素对比，警告默认",
    "Screenshot vs committed baseline, warn by default",
    "pixel baseline screenshot diff",
  ),
  E(
    "visionVerify",
    "safety",
    "视觉模型判图",
    "Vision-model judging",
    "自动/强制开/关，截图发给模型判读",
    "Auto/on/off screenshot judging",
    "vision judge screenshot",
  ),
  E(
    "cachePrices",
    "model",
    "缓存价格",
    "Cache prices",
    "缓存读/写价格，命中率与节省统计",
    "Cache read/write prices, hit rate and savings",
    "cache price hit rate savings",
  ),
  E(
    "diagnostics",
    "data",
    "诊断包预览/导出",
    "Diagnostics preview/export",
    "脱敏 JSON，先预览再导出",
    "Redacted JSON, preview before export",
    "diagnostics bundle crash",
  ),
  E(
    "taskNotifications",
    "look",
    "长任务完成通知",
    "Long-task notifications",
    "系统通知与 Dock 角标",
    "System notification and Dock badge",
    "notification badge dock",
  ),
  E(
    "workers",
    "safety",
    "并行 worker 数",
    "Parallel workers",
    "0=自动，最多 3 个真独立才拆",
    "0=auto, up to 3 when truly independent",
    "workers parallel",
  ),
  E(
    "maxSteps",
    "safety",
    "单 worker 步数上限",
    "Worker step limit",
    "默认 32 步",
    "Default 32 steps",
    "steps eko",
  ),
  E(
    "repairRounds",
    "safety",
    "验收 repair 轮数",
    "Repair rounds",
    "默认 2 轮",
    "Default 2 rounds",
    "repair",
  ),
  E(
    "rtk",
    "safety",
    "工具输出压缩 RTK",
    "RTK compression",
    "命令输出进上下文前压缩",
    "Compress command output",
    "rtk",
  ),
  E(
    "commandTimeout",
    "safety",
    "命令超时",
    "Command timeout",
    "默认 120 秒；项目检查至少 180 秒，冒烟固定 8 秒",
    "Default 120s; project checks min 180s, smoke fixed 8s",
    "timeout shell",
  ),
  E(
    "rules",
    "safety",
    "全局规则 AGENTS.md",
    "Global rules",
    "跨项目生效的 Agent 规则",
    "Cross-project agent rules",
    "agents rules",
  ),
  E(
    "semanticScan",
    "scan",
    "语义精修",
    "Semantic refinement",
    "手动扫描时模型精修 L1",
    "Model refines L1 on manual scan",
    "semantic scan",
  ),
  E(
    "l0Strategy",
    "scan",
    "L0 输入策略",
    "L0 input strategy",
    "全量优先/均衡/省 token",
    "Full / balanced / frugal",
    "l0 strategy",
  ),
  E(
    "scanBudget",
    "scan",
    "单轮扫描 token 预算",
    "Scan token budget",
    "默认 200,000，超了停并续跑",
    "Default 200,000; stops and resumes",
    "budget token",
  ),
  E(
    "scanEstimate",
    "scan",
    "扫前成本预估",
    "Pre-scan estimate",
    "预估超 10 万先告知",
    "Heads-up above 100k estimate",
    "estimate",
  ),
  E(
    "l0Attempts",
    "scan",
    "L0 攻坚次数",
    "L0 attempts",
    "默认 3 次换策略重扫",
    "Default 3 strategy retries",
    "l0 attempts retry",
  ),
  E(
    "resume",
    "scan",
    "断点续跑",
    "Resume",
    "恒开不可关",
    "Always on, cannot disable",
    "checkpoint resume pending",
  ),
  E(
    "scanProgressTokens",
    "scan",
    "进度显示 token",
    "Progress tokens",
    "进度带已用/预算",
    "Used/budget in progress",
    "progress tokens",
  ),
  E(
    "mcp",
    "tools",
    "MCP 服务器",
    "MCP servers",
    "用户级/项目级两层",
    "User and project layers",
    "mcp server",
  ),
  E(
    "mcpImport",
    "tools",
    "从其他工具导入",
    "Import MCP config",
    "Codex/OpenCode/Claude/Antigravity",
    "From Codex/OpenCode/Claude/Antigravity",
    "import mcp",
  ),
  E(
    "marketplace",
    "tools",
    "工具市场",
    "Marketplace",
    "搜索安装社区服务器与 LSP",
    "Install community servers and LSP",
    "marketplace extension",
  ),
  E("skills", "tools", "Skills", "Skills", "已安装技能包", "Installed skill packs", "skills"),
  E(
    "lsp",
    "tools",
    "LSP 状态",
    "LSP status",
    "各语言服务器来源与可用性",
    "Language server sources",
    "lsp language",
  ),
  E(
    "toolAudit",
    "tools",
    "工具调用审计",
    "Tool audit",
    "shell 调用审计记录",
    "Shell tool-call audit log",
    "audit shell",
  ),
  E(
    "identityName",
    "git",
    "显示名",
    "Display name",
    "写进 WAL 的作者名",
    "Author name in the WAL",
    "name identity",
  ),
  E(
    "identityEmail",
    "git",
    "邮箱",
    "Email",
    "写进 WAL/提交，可空",
    "In WAL/commits, optional",
    "email",
  ),
  E("actorId", "git", "Actor ID", "Actor ID", "自动生成只读", "Generated, read-only", "actor id"),
  E(
    "mergeDriver",
    "git",
    "账本 merge driver",
    "Ledger merge driver",
    "WAL 冲突自动按因果图解决",
    "Auto-resolve WAL conflicts",
    "merge driver wal",
  ),
  E(
    "ledgerState",
    "git",
    "账本状态",
    "Ledger state",
    "版本/记录/冲突数",
    "Versions/records/conflicts",
    "ledger wal conflicts",
  ),
  E(
    "mergeSnippets",
    "git",
    "gitattributes/config 片段",
    "Config snippets",
    "手动配置复制用",
    "Copy for manual setup",
    "gitattributes config",
  ),
  E(
    "projectInfo",
    "git",
    "当前项目信息",
    "Project info",
    "项目/分支/已扫文件/WAL",
    "Project/branch/files/WAL",
    "project info",
  ),
  E(
    "closeProject",
    "git",
    "关闭项目",
    "Close project",
    "回欢迎页，进度已落盘",
    "Back to welcome; progress saved",
    "close project",
  ),
  E(
    "language",
    "look",
    "界面语言",
    "Language",
    "中/英即时生效，WAL 不翻译",
    "Instant; WAL not translated",
    "language zh en",
  ),
  E(
    "theme",
    "look",
    "主题",
    "Theme",
    "深色/浅色/跟随系统",
    "Dark/light/system",
    "theme dark light",
  ),
  E(
    "glass",
    "look",
    "玻璃质感",
    "Glass",
    "半透明与模糊强度",
    "Translucency strength",
    "glass blur",
  ),
  E(
    "reduceMotion",
    "look",
    "减少动态效果",
    "Reduce motion",
    "关动画与脉冲",
    "Disable animation",
    "motion animation",
  ),
  E(
    "fontScale",
    "look",
    "字号缩放",
    "Font scale",
    "界面整体缩放，默认 100%",
    "Whole-UI scale, default 100%",
    "font size zoom",
  ),
  E(
    "commandPalette",
    "look",
    "命令面板快捷键",
    "Command palette",
    "Ctrl/Cmd+K",
    "Ctrl/Cmd+K",
    "palette shortcut",
  ),
  E(
    "shortcuts",
    "look",
    "快捷键一览",
    "Shortcuts",
    "打开/新需求/扫描/批准/设置",
    "Open/new/scan/approve/settings",
    "shortcuts keys",
  ),
  E(
    "autoCheck",
    "data",
    "自动检查更新",
    "Auto-check updates",
    "启动后检查，不自动装",
    "Check after launch, never auto-install",
    "update",
  ),
  E(
    "feedUrl",
    "data",
    "更新源",
    "Update feed",
    "默认官方发布源",
    "Official feed by default",
    "feed update url",
  ),
  E(
    "updateActions",
    "data",
    "手动检查/下载/安装",
    "Check/download/install",
    "三步分开确认",
    "Three confirmed steps",
    "update download install",
  ),
  E(
    "exportConfig",
    "data",
    "导出配置",
    "Export config",
    "不含 API key 与疑似密钥的请求头",
    "No API keys or secret-looking headers",
    "export backup",
  ),
  E(
    "importConfig",
    "data",
    "导入配置",
    "Import config",
    "导入即清除本机旧密钥，需重填",
    "Clears stored keys; re-enter after import",
    "import restore",
  ),
  E(
    "resetDefaults",
    "data",
    "恢复全部默认",
    "Reset defaults",
    "不动密钥、身份与账本",
    "Keys, identity, ledger untouched",
    "reset defaults",
  ),
  E(
    "clearCache",
    "data",
    "清理缓存",
    "Clear cache",
    "删 checkpoint 与度量/用量缓存，WAL 节点保留续跑",
    "Delete checkpoint & metrics cache; WAL nodes resume",
    "cache clear",
  ),
  E(
    "constraints",
    "constraints",
    "约束库",
    "Constraint library",
    "待批准/已启用/拦截/手动新增",
    "Pending/enabled/intercepts/manual add",
    "constraints rules",
  ),
];

/** Pure search filter: title/description/keyword match across categories. */
export function filterSettingsEntries(
  entries: readonly SettingsSearchEntry[],
  query: string,
): SettingsSearchEntry[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  return entries.filter((entry) =>
    [entry.titleZh, entry.titleEn, entry.descZh, entry.descEn, entry.keywords, entry.id]
      .join(" ")
      .toLowerCase()
      .includes(needle),
  );
}

export const CATEGORY_META: Array<{
  id: SettingsCategory;
  titleZh: string;
  titleEn: string;
  leadZh: string;
  leadEn: string;
}> = [
  {
    id: "model",
    titleZh: "模型与 Provider",
    titleEn: "Model & Provider",
    leadZh: "Jin 用哪个模型干活。密钥保存在本机，永不回显；改动即时生效。",
    leadEn:
      "Which model Jin works with. Keys are stored locally and never echoed; changes apply instantly.",
  },
  {
    id: "safety",
    titleZh: "安全与执行",
    titleEn: "Safety & execution",
    leadZh: "Agent 动手时的边界。审阅门与白名单永远开着、不可关；危险项标红。",
    leadEn:
      "Boundaries for agent execution. Review gate and whitelist are always on; dangerous items are red.",
  },
  {
    id: "scan",
    titleZh: "扫描与预算",
    titleEn: "Scan & budget",
    leadZh: "打开项目时 Jin 怎么认识你的代码、花多少钱。预算调大标黄慎重。",
    leadEn: "How Jin learns your codebase and what it may spend. Raising budgets is flagged amber.",
  },
  {
    id: "tools",
    titleZh: "工具与 MCP",
    titleEn: "Tools & MCP",
    leadZh: "Agent 能用哪些外部工具。装工具等于给 Agent 新的手，来源要可信。",
    leadEn:
      "External tools the agent may use. Installing a tool gives the agent new hands — trust the source.",
  },
  {
    id: "git",
    titleZh: "Git 与身份",
    titleEn: "Git & identity",
    leadZh: "你是谁、账本怎么跟团队共享。WAL 随仓库提交，队友拉下来就能接手。",
    leadEn: "Who you are and how the ledger is shared. The WAL travels with the repo.",
  },
  {
    id: "look",
    titleZh: "外观与语言",
    titleEn: "Appearance & language",
    leadZh: "界面长什么样、说什么语言。WAL 已写内容保持原语言不翻译。",
    leadEn: "How the UI looks and speaks. Existing WAL content keeps its language.",
  },
  {
    id: "data",
    titleZh: "数据与账本",
    titleEn: "Data & ledger",
    leadZh: "Jin 在你机器上存了什么、怎么更新。账本是资产，缓存可重建，密钥删了要重填。",
    leadEn:
      "What Jin stores locally and how it updates. The ledger is an asset; cache rebuilds; keys must be re-entered.",
  },
  {
    id: "constraints",
    titleZh: "约束库",
    titleEn: "Constraint library",
    leadZh: "你纠正过 Agent 的话，沉淀成机器执行的规矩。模型只能提议、你批准才启用，违反即硬失败。",
    leadEn:
      "Your corrections as machine-enforced rules. The model proposes, you approve, violations hard-fail.",
  },
];

const SECRET_HEADER_NAME =
  /(auth|token|secret|password|passwd|api[-_]?key|cookie|credential|private[-_]?key)/i;
const SECRET_HEADER_VALUE = /^(bearer|basic)\s+\S/i;

/**
 * Drop custom headers that look like they carry a secret (Authorization,
 * X-Api-Key, cookies, bearer values, …). Custom headers are free-form, so
 * a gateway key typed there would otherwise leave the machine verbatim in
 * a settings export that claims to contain no keys. Non-secret headers
 * (request ids, beta flags, org ids) survive.
 */
export function stripSecretHeaders(
  headers: Record<string, string> | undefined,
): Record<string, string> {
  const kept: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers ?? {})) {
    if (typeof value !== "string") continue;
    if (SECRET_HEADER_NAME.test(name) || SECRET_HEADER_VALUE.test(value.trim())) continue;
    kept[name] = value;
  }
  return kept;
}

/** Export payload: every setting except secrets (keys never leave the machine). */
export function settingsExportPayload(settings: AppSettings): Record<string, unknown> {
  return {
    app: "jin-settings",
    version: 1,
    exportedAt: new Date().toISOString(),
    language: settings.language,
    theme: settings.theme,
    glass: settings.glass,
    provider: {
      kind: settings.provider.kind,
      baseUrl: settings.provider.baseUrl,
      model: settings.provider.model,
      reasoningEffort: settings.provider.reasoningEffort ?? "auto",
      contextWindow: settings.provider.contextWindow ?? 128_000,
      compactionRatio: settings.provider.compactionRatio ?? 0.8,
      compactionMode: settings.provider.compactionMode ?? "auto",
      inputPricePerMillion: settings.provider.inputPricePerMillion ?? 0,
      outputPricePerMillion: settings.provider.outputPricePerMillion ?? 0,
      // Absent stays absent: unconfigured cache prices must not import as 0.
      ...(settings.provider.cacheReadPricePerMillion !== undefined
        ? { cacheReadPricePerMillion: settings.provider.cacheReadPricePerMillion }
        : {}),
      ...(settings.provider.cacheWritePricePerMillion !== undefined
        ? { cacheWritePricePerMillion: settings.provider.cacheWritePricePerMillion }
        : {}),
      searchEndpoint: settings.provider.searchEndpoint ?? "",
      customHeaders: stripSecretHeaders(settings.provider.customHeaders),
    },
    providerProfiles: settings.providerProfiles.map((profile) => ({
      ...profile,
      hasApiKey: false,
    })),
    agent: settings.agent,
    identity: { name: settings.identity.name, email: settings.identity.email },
    ui: settings.ui,
    updates: settings.updates,
  };
}

/** Validate an imported config file into a SettingsPatch; null when unusable. */
export function patchFromImportedConfig(raw: unknown): SettingsPatch | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const root = raw as Record<string, unknown>;
  if (root.app !== "jin-settings") return null;
  const provider = (root.provider ?? {}) as Record<string, unknown>;
  const agent = (root.agent ?? {}) as Record<string, unknown>;
  const identity = (root.identity ?? {}) as Record<string, unknown>;
  const ui = (root.ui ?? {}) as Record<string, unknown>;
  const updates = (root.updates ?? {}) as Record<string, unknown>;
  const num = (value: unknown): number | undefined =>
    typeof value === "number" && Number.isFinite(value) ? value : undefined;
  const str = (value: unknown): string | undefined =>
    typeof value === "string" ? value : undefined;
  const bool = (value: unknown): boolean | undefined =>
    typeof value === "boolean" ? value : undefined;
  const patch: SettingsPatch = {
    ...(root.language === "en" || root.language === "zh" ? { language: root.language } : {}),
    ...(str(root.theme) ? { theme: root.theme as SettingsPatch["theme"] } : {}),
    ...(str(root.glass) ? { glass: root.glass as SettingsPatch["glass"] } : {}),
    ...(str(provider.kind) ? { providerKind: provider.kind as SettingsPatch["providerKind"] } : {}),
    ...(str(provider.baseUrl) !== undefined ? { providerBaseUrl: str(provider.baseUrl) } : {}),
    ...(str(provider.model) !== undefined ? { providerModel: str(provider.model) } : {}),
    ...(str(provider.reasoningEffort)
      ? {
          providerReasoningEffort:
            provider.reasoningEffort as SettingsPatch["providerReasoningEffort"],
        }
      : {}),
    ...(num(provider.contextWindow) !== undefined
      ? { providerContextWindow: num(provider.contextWindow) }
      : {}),
    ...(num(provider.compactionRatio) !== undefined
      ? { providerCompactionRatio: num(provider.compactionRatio) }
      : {}),
    ...(str(provider.compactionMode)
      ? {
          providerCompactionMode:
            provider.compactionMode as SettingsPatch["providerCompactionMode"],
        }
      : {}),
    ...(num(provider.inputPricePerMillion) !== undefined
      ? { providerInputPrice: num(provider.inputPricePerMillion) }
      : {}),
    ...(num(provider.outputPricePerMillion) !== undefined
      ? { providerOutputPrice: num(provider.outputPricePerMillion) }
      : {}),
    ...(num(provider.cacheReadPricePerMillion) !== undefined
      ? { providerCacheReadPrice: num(provider.cacheReadPricePerMillion) }
      : {}),
    ...(num(provider.cacheWritePricePerMillion) !== undefined
      ? { providerCacheWritePrice: num(provider.cacheWritePricePerMillion) }
      : {}),
    ...(str(provider.searchEndpoint) !== undefined
      ? { providerSearchEndpoint: str(provider.searchEndpoint) }
      : {}),
    ...(typeof provider.customHeaders === "object" && provider.customHeaders !== null
      ? {
          providerCustomHeaders: stripSecretHeaders(
            provider.customHeaders as Record<string, string>,
          ),
        }
      : {}),
    ...(Array.isArray(root.providerProfiles)
      ? { importProviderProfiles: root.providerProfiles as SettingsPatch["importProviderProfiles"] }
      : {}),
    ...(bool(agent.semanticScan) !== undefined ? { semanticScan: bool(agent.semanticScan) } : {}),
    ...(num(agent.temperature) !== undefined ? { temperature: num(agent.temperature) } : {}),
    ...(num(agent.maxTokens) !== undefined ? { maxTokens: num(agent.maxTokens) } : {}),
    ...(num(agent.maxWorkers) !== undefined ? { agentMaxWorkers: num(agent.maxWorkers) } : {}),
    ...(bool(agent.rtkCompression) !== undefined
      ? { agentRtkCompression: bool(agent.rtkCompression) }
      : {}),
    ...(agent.smokeTest === "auto" || agent.smokeTest === "off"
      ? { agentSmokeTest: agent.smokeTest }
      : {}),
    ...(bool(agent.sandbox) !== undefined ? { agentSandbox: bool(agent.sandbox) } : {}),
    ...(agent.pixelDiffMode === "off" ||
    agent.pixelDiffMode === "warn" ||
    agent.pixelDiffMode === "hard"
      ? { agentPixelDiffMode: agent.pixelDiffMode }
      : {}),
    // pixelUpdateBaselines is a one-shot action, never imported as armed.
    ...(agent.visionVerify === "auto" || agent.visionVerify === "on" || agent.visionVerify === "off"
      ? { agentVisionVerify: agent.visionVerify }
      : {}),
    ...(bool(ui.taskNotifications) !== undefined
      ? { uiTaskNotifications: bool(ui.taskNotifications) }
      : {}),
    ...(num(agent.maxSteps) !== undefined ? { agentMaxSteps: num(agent.maxSteps) } : {}),
    ...(num(agent.repairRounds) !== undefined
      ? { agentRepairRounds: num(agent.repairRounds) }
      : {}),
    ...(num(agent.commandTimeoutSeconds) !== undefined
      ? { agentCommandTimeoutSeconds: num(agent.commandTimeoutSeconds) }
      : {}),
    ...(num(agent.scanTokenBudget) !== undefined
      ? { agentScanTokenBudget: num(agent.scanTokenBudget) }
      : {}),
    ...(typeof agent.modelTiers === "object" && agent.modelTiers !== null
      ? {
          agentModelTiers: {
            ...(str((agent.modelTiers as Record<string, unknown>).cheap) !== undefined
              ? { cheap: str((agent.modelTiers as Record<string, unknown>).cheap) }
              : {}),
            ...(str((agent.modelTiers as Record<string, unknown>).standard) !== undefined
              ? { standard: str((agent.modelTiers as Record<string, unknown>).standard) }
              : {}),
            ...(str((agent.modelTiers as Record<string, unknown>).strong) !== undefined
              ? { strong: str((agent.modelTiers as Record<string, unknown>).strong) }
              : {}),
          },
        }
      : {}),
    ...(num(agent.implementationTokenBudget) !== undefined
      ? { agentImplementationTokenBudget: num(agent.implementationTokenBudget) }
      : {}),
    ...(num(agent.implementationBudgetUsd) !== undefined
      ? { agentImplementationBudgetUsd: num(agent.implementationBudgetUsd) }
      : {}),
    ...(str(agent.l0InputStrategy)
      ? { agentL0InputStrategy: agent.l0InputStrategy as L0InputStrategy }
      : {}),
    ...(num(agent.l0MaxAttempts) !== undefined
      ? { agentL0MaxAttempts: num(agent.l0MaxAttempts) }
      : {}),
    ...(bool(agent.scanEstimateNotice) !== undefined
      ? { agentScanEstimateNotice: bool(agent.scanEstimateNotice) }
      : {}),
    ...(bool(agent.scanProgressTokens) !== undefined
      ? { agentScanProgressTokens: bool(agent.scanProgressTokens) }
      : {}),
    ...(str(identity.name) ? { userName: str(identity.name) } : {}),
    ...(str(identity.email) !== undefined ? { userEmail: str(identity.email) } : {}),
    ...(bool(ui.reduceMotion) !== undefined ? { reduceMotion: bool(ui.reduceMotion) } : {}),
    ...(num(ui.fontScale) !== undefined ? { uiFontScale: num(ui.fontScale) } : {}),
    ...(typeof ui.keybindings === "object" && ui.keybindings !== null
      ? { keybindings: normalizeKeybindingOverrides(ui.keybindings) }
      : {}),
    ...(bool(updates.autoCheck) !== undefined ? { updateAutoCheck: bool(updates.autoCheck) } : {}),
    ...(str(updates.feedUrl) !== undefined ? { updateFeedUrl: str(updates.feedUrl) } : {}),
  };
  if (Object.keys(patch).length === 0) return null;
  // An import may point the provider/search endpoint somewhere new; the
  // keys stored on this machine belong to the old endpoint and must never
  // be sent to the imported one. Clear both — the user re-enters keys for
  // the imported configuration. (Backend: null deletes the stored secret.)
  patch.apiKey = null;
  patch.searchApiKey = null;
  return patch;
}
