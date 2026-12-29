/**
 * Live settings sections shared by SettingsPage (rules / team / tools).
 * Extracted from the retired SettingsDialog: the dialog shell and its
 * general/provider tabs duplicated SettingsPage and had no entry point
 * left, so they were deleted instead of kept as dead code (E批 12).
 */
import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  BookOpen,
  Check,
  Copy,
  Download,
  FileText,
  GitMerge,
  Pencil,
  Plug,
  RefreshCw,
  Search,
  Server,
  ShieldCheck,
  Sparkles,
  Terminal,
  Trash2,
} from "lucide-react";
import type {
  LspStatus,
  MarketplaceExtension,
  MarketplaceSearchResult,
  McpConfigScope,
  McpImportSourceInfo,
  McpServerConfig,
  UpdateState,
} from "../../shared/ipc";
import type { MessageKey, TranslationParams } from "../../shared/i18n";
import { useT } from "../lib/i18n";
import { copyText, errorMessage, formatCount, isImeComposing } from "../lib/utils";
import { useJin } from "../state/useJin";
import { SectionLabel, Spinner } from "./ui";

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
          <button
            type="button"
            className="btn h-7 text-[11px]"
            onClick={() => {
              void (async () => {
                try {
                  const result = await window.jin.installSkill();
                  if (!result) return;
                  notify(
                    "success",
                    t("settings.skills.installed", {
                      name: result.name,
                      version: result.version ?? "",
                      trust: t(
                        result.signed ? "settings.skills.signed" : "settings.skills.unsigned",
                      ),
                    }),
                  );
                  await refreshTools();
                } catch (error) {
                  notify("error", errorMessage(error));
                }
              })();
            }}
          >
            <Download size={11} /> {t("settings.skills.install")}
          </button>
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
                  {skill.version ? (
                    <span className="chip h-[18px] px-1.5 text-[11px]">v{skill.version}</span>
                  ) : null}
                  <span className="chip h-[18px] px-1.5 text-[11px]">
                    {t(skill.signed ? "settings.skills.signed" : "settings.skills.unsigned")}
                  </span>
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
