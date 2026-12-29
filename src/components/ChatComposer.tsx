import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AtSign,
  Check,
  ChevronDown,
  CornerDownLeft,
  Cpu,
  FileCode2,
  Image as ImageIcon,
  Pencil,
  Send,
  Sparkles,
  Square,
  X,
} from "lucide-react";
import type { ChatMode, FileNode, ProviderModel, ReasoningEffort } from "../../shared/ipc";
import { compactionThresholdTokens } from "../../shared/context-budget";
import { matchesAccelerator, resolveKeybindings } from "../../shared/keybindings";
import { MAX_CHAT_IMAGE_BYTES, MAX_CHAT_IMAGES, selectAttachments } from "../../shared/chat";
import { useT } from "../lib/i18n";
import {
  attachmentsAfterDispatch,
  draftAfterFailedDispatch,
  draftForProject,
  draftWithRestoredTexts,
  errorMessage,
  formatCount,
  isImeComposing,
  shouldSubmitOnEnter,
} from "../lib/utils";
import { useJin } from "../state/useJin";
import { ModelField } from "./ModelField";
import { Spinner } from "./ui";

interface FlatFile {
  name: string;
  path: string;
  directory: string;
}

interface Mention {
  start: number;
  end: number;
  query: string;
}

interface ConfigDraft {
  model: string;
  effort: ReasoningEffort;
  contextWindow: number;
  compactionRatio: number;
}

const EFFORTS: ReasoningEffort[] = ["auto", "low", "medium", "high"];
const CONTEXT_PRESETS = [32_000, 128_000, 200_000, 1_000_000];

function flattenFiles(node: FileNode | null): FlatFile[] {
  if (!node) return [];
  const files: FlatFile[] = [];
  const visit = (entry: FileNode): void => {
    if (entry.type === "file") {
      const index = entry.path.lastIndexOf("/");
      files.push({
        name: entry.name,
        path: entry.path,
        directory: index >= 0 ? entry.path.slice(0, index) : "",
      });
      return;
    }
    for (const child of entry.children ?? []) visit(child);
  };
  for (const child of node.children ?? []) visit(child);
  return files;
}

function effortLabel(t: ReturnType<typeof useT>, effort: ReasoningEffort): string {
  return t(
    effort === "auto"
      ? "chat.effort.auto"
      : effort === "low"
        ? "chat.effort.low"
        : effort === "medium"
          ? "chat.effort.medium"
          : "chat.effort.high",
  );
}

function ComposerConfig({ open, onClose }: { open: boolean; onClose: () => void }) {
  const t = useT();
  const app = useJin((state) => state.app);
  const saveSettings = useJin((state) => state.saveSettings);
  const openSettings = useJin((state) => state.openSettings);
  const settings = app?.settings;
  const [draft, setDraft] = useState<ConfigDraft | null>(null);
  const [saving, setSaving] = useState(false);
  const [models, setModels] = useState<ProviderModel[]>([]);
  const [modelsLoading, setModelsLoading] = useState(false);
  const [modelsMessage, setModelsMessage] = useState<string | null>(null);
  const settingsRef = useRef(settings);
  settingsRef.current = settings;

  const loadModels = useCallback(async (): Promise<void> => {
    const current = settingsRef.current;
    if (!current || current.provider.kind === "none" || !current.provider.baseUrl.trim()) {
      setModels([]);
      setModelsMessage(null);
      return;
    }
    setModelsLoading(true);
    setModelsMessage(null);
    try {
      const catalog = await window.jin.listModels({
        kind: current.provider.kind,
        baseUrl: current.provider.baseUrl,
      });
      setModels(catalog.models);
      setModelsMessage(catalog.warning ?? null);
    } catch (error) {
      setModels([]);
      setModelsMessage(errorMessage(error));
    } finally {
      setModelsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    const current = settingsRef.current;
    if (!current) return;
    setDraft({
      model: current.provider.model,
      effort: current.provider.reasoningEffort ?? "auto",
      contextWindow: current.provider.contextWindow ?? 128_000,
      compactionRatio: current.provider.compactionRatio ?? 0.8,
    });
    // The saved provider config is the source for this compact picker.
  }, [open]);

  // Re-fetch whenever the saved provider endpoint changes, not only when the
  // popover opens, so model/effort options stay current.
  useEffect(() => {
    if (!open) return;
    void loadModels();
  }, [
    open,
    loadModels,
    settings?.provider.kind,
    settings?.provider.baseUrl,
    settings?.provider.hasApiKey,
  ]);

  if (!open || !draft) return null;

  const set = (patch: Partial<ConfigDraft>): void =>
    setDraft((current) => (current ? { ...current, ...patch } : current));
  const selectedModel = models.find((model) => model.id === draft.model);
  const efforts = selectedModel?.reasoningEfforts ?? EFFORTS;
  const effortHint = selectedModel
    ? t(
        selectedModel.reasoningSource === "remote"
          ? "chat.effortRemote"
          : selectedModel.reasoningSource === "inferred"
            ? "chat.effortInferred"
            : "chat.effortDefault",
      )
    : t("chat.effortHint");

  const save = async (): Promise<void> => {
    const model = draft.model.trim();
    if (!model) return;
    setSaving(true);
    const ok = await saveSettings({
      providerModel: model,
      providerReasoningEffort: draft.effort,
      providerContextWindow: Math.max(
        1_000,
        Math.round(Number.isFinite(draft.contextWindow) ? draft.contextWindow : 128_000),
      ),
      providerCompactionRatio: draft.compactionRatio,
    });
    setSaving(false);
    if (ok) onClose();
  };

  const compactAt = compactionThresholdTokens(draft.contextWindow, draft.compactionRatio);

  return (
    <div className="glass-strong absolute right-0 bottom-full left-0 z-30 mb-2 rounded-xl p-3.5">
      <div className="flex items-start gap-2.5">
        <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-[var(--border)] bg-[var(--accent-soft)] text-[var(--accent)]">
          <Cpu size={14} />
        </div>
        <div className="min-w-0 flex-1">
          <div className="text-[12px] font-semibold">{t("chat.composerConfig")}</div>
          <p className="mt-0.5 text-[11px] leading-relaxed text-[var(--faint)]">
            {t("chat.composerConfigDetail")}
          </p>
        </div>
      </div>

      {settings && settings.providerProfiles.length > 0 ? (
        <div className="mt-3">
          <div className="label label-row">
            <span>{t("chat.profiles")}</span>
            <button
              type="button"
              className="text-[10.5px] font-normal text-[var(--accent)] hover:underline"
              onClick={() => {
                onClose();
                openSettings("provider");
              }}
            >
              {t("chat.profilesManage")}
            </button>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {settings.providerProfiles.map((profile) => {
              const current =
                settings.provider.kind === profile.kind &&
                settings.provider.baseUrl === profile.baseUrl &&
                settings.provider.model === profile.model;
              return (
                <button
                  key={profile.id}
                  type="button"
                  className={`chip h-[23px] max-w-full px-2 text-[11px] ${current ? "chip-success" : ""}`}
                  title={`${profile.kind} · ${profile.baseUrl} · ${profile.model}`}
                  onClick={() => {
                    // Same semantics as the settings page: kind/baseUrl/
                    // model/effort/context switch, the stored key does not.
                    void saveSettings({
                      providerKind: profile.kind,
                      providerBaseUrl: profile.baseUrl,
                      providerModel: profile.model,
                      providerReasoningEffort: profile.reasoningEffort,
                      ...(profile.contextWindow
                        ? { providerContextWindow: profile.contextWindow }
                        : {}),
                    }).then((ok) => {
                      if (ok) onClose();
                    });
                  }}
                >
                  <span className="truncate">{profile.name}</span>
                  {current ? <Check size={10} className="shrink-0" /> : null}
                </button>
              );
            })}
          </div>
          <div className="hint mt-1">{t("chat.profilesHint")}</div>
        </div>
      ) : null}
      <div className="mt-3">
        <div className="label label-row">
          <span>{t("chat.model")}</span>
          {modelsLoading ? <Spinner size={10} /> : null}
        </div>
        <ModelField
          models={models}
          value={draft.model}
          loading={modelsLoading}
          onRefresh={() => void loadModels()}
          onSubmit={() => void save()}
          onChange={(next, found) =>
            set({
              model: next,
              ...(found?.contextWindow ? { contextWindow: found.contextWindow } : {}),
              ...(found && !found.reasoningEfforts.includes(draft.effort)
                ? { effort: "auto" as ReasoningEffort }
                : {}),
            })
          }
          hint={
            modelsMessage
              ? modelsMessage
              : models.length > 0
                ? t("chat.modelsFound", { count: models.length })
                : t("chat.modelHint")
          }
        />
      </div>

      <div className="mt-3">
        <div className="label">{t("chat.effort")}</div>
        <div className="segmented w-full">
          {efforts.map((effort) => (
            <button
              key={effort}
              className={`flex-1 ${draft.effort === effort ? "active" : ""}`}
              onClick={() => set({ effort })}
            >
              {effortLabel(t, effort)}
            </button>
          ))}
        </div>
        <div className="hint mt-1">{effortHint}</div>
      </div>

      <div className="mt-3 grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-2">
        <div>
          <div className="label">{t("chat.contextWindow")}</div>
          <input
            className="field font-mono-ui"
            type="number"
            min={1000}
            max={4_000_000}
            step={1000}
            value={draft.contextWindow}
            onChange={(event) => set({ contextWindow: Number(event.target.value) || 128_000 })}
          />
        </div>
        <div>
          <div className="label label-row">
            <span>{t("chat.compactionRatio")}</span>
            <span className="font-mono-ui text-[var(--text)]">
              {Math.round(draft.compactionRatio * 100)}%
            </span>
          </div>
          <input
            type="range"
            min={10}
            max={100}
            step={5}
            value={Math.round(draft.compactionRatio * 100)}
            onChange={(event) => set({ compactionRatio: Number(event.target.value) / 100 })}
            className="w-full accent-[var(--accent)]"
          />
        </div>
      </div>
      <div className="mt-2 flex flex-wrap gap-1.5">
        {CONTEXT_PRESETS.map((size) => (
          <button
            key={size}
            className={`chip h-[21px] px-2 text-[10.5px] ${
              draft.contextWindow === size ? "chip-success" : ""
            }`}
            onClick={() => set({ contextWindow: size })}
          >
            {formatCount(size)}
          </button>
        ))}
        <span className="ml-auto self-center text-[11px] text-[var(--faint)]">
          {t("chat.contextCompact", {
            ratio:
              draft.contextWindow > 0 ? Math.round((compactAt / draft.contextWindow) * 100) : 0,
            tokens: formatCount(compactAt),
          })}
        </span>
      </div>
      <div className="hint mt-1.5">{t("chat.compactionHint")}</div>

      <div className="mt-3 flex items-center gap-2 border-t border-[var(--border)] pt-2.5">
        <button className="btn ml-auto h-7 text-[11px]" onClick={onClose}>
          {t("common.cancel")}
        </button>
        <button
          className="btn btn-primary h-7 text-[11px]"
          disabled={saving || !draft.model.trim()}
          onClick={() => void save()}
        >
          {saving ? <Spinner size={11} /> : <Check size={11} />}
          {t("common.save")}
        </button>
      </div>
    </div>
  );
}

export function ChatComposer({
  disabled,
  reviewing,
  working,
  onSend,
  onStop,
}: {
  disabled: boolean;
  reviewing: boolean;
  working: boolean;
  onSend: (text: string, images?: string[], mode?: ChatMode) => Promise<boolean>;
  onStop: () => void;
}) {
  const t = useT();
  const app = useJin((state) => state.app);
  const busy = useJin((state) => state.busy);
  const fileTree = useJin((state) => state.fileTree);
  const fileTreeLoading = useJin((state) => state.fileTreeLoading);
  const loadFileTree = useJin((state) => state.loadFileTree);
  // Drafts are isolated per project: text typed in project A stays in A and
  // never appears (or gets sent) in project B after a switch.
  const projectRoot = app?.project?.root ?? null;
  const drafts = useJin((state) => state.drafts);
  const setDraft = useJin((state) => state.setDraft);
  // Mode is per project, like drafts: switching projects never carries a
  // read-only (or change) intent into the other project's composer.
  const chatModes = useJin((state) => state.chatModes);
  const setChatMode = useJin((state) => state.setChatMode);
  const mode: ChatMode = chatModes[projectRoot ?? ""] ?? "change";
  const cancelling = useJin((state) => state.cancelling);
  const requestProposalChanges = useJin((state) => state.requestProposalChanges);
  const text = draftForProject(drafts, projectRoot);
  const setText = useCallback(
    (next: string | ((current: string) => string)) => {
      const value = typeof next === "function" ? next(text) : next;
      setDraft(projectRoot, value);
    },
    [projectRoot, setDraft, text],
  );
  const [attachments, setAttachments] = useState<File[]>([]);
  const attachmentsRef = useRef<File[]>([]);
  useEffect(() => {
    attachmentsRef.current = attachments;
  }, [attachments]);
  const [attachmentNotice, setAttachmentNotice] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const composerSeed = useJin((state) => state.composerSeed);
  const setComposerSeed = useJin((state) => state.setComposerSeed);
  useEffect(() => {
    if (!composerSeed) return;
    // The seed is a recalled message whose history was already truncated:
    // append it after any existing draft instead of dropping either.
    const current = draftForProject(useJin.getState().drafts, projectRoot);
    setDraft(projectRoot, draftWithRestoredTexts(current, [composerSeed]));
    setComposerSeed("");
  }, [composerSeed, projectRoot, setComposerSeed, setDraft]);
  // Attachments belong to the project they were picked in.
  const previousRoot = useRef(projectRoot);
  useEffect(() => {
    if (previousRoot.current !== projectRoot) {
      previousRoot.current = projectRoot;
      setAttachments([]);
    }
  }, [projectRoot]);
  const [configOpen, setConfigOpen] = useState(false);
  const [mention, setMention] = useState<Mention | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Auto-grow with content (capped by the textarea max-height).
  useEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    textarea.style.height = "auto";
    textarea.style.height = `${Math.min(textarea.scrollHeight, 150)}px`;
  }, [text]);

  const settings = app?.settings;
  const provider = settings?.provider;
  const model = provider?.model ?? "";
  const effort = provider?.reasoningEffort ?? "auto";
  const contextWindow = provider?.contextWindow ?? 128_000;
  const compactionRatio = provider?.compactionRatio ?? 0.8;
  // Same口径 as the backend trigger (shared/context-budget): conversation
  // tokens, not the last provider call, against the real threshold.
  const used = app?.context.conversationTokens ?? 0;
  const percent = contextWindow > 0 ? Math.min(100, Math.round((used / contextWindow) * 100)) : 0;
  const compactAt =
    app?.context.compactionThresholdTokens ||
    compactionThresholdTokens(contextWindow, compactionRatio);
  const compactPercent =
    contextWindow > 0 ? Math.min(100, Math.round((compactAt / contextWindow) * 100)) : 0;
  const files = useMemo(() => flattenFiles(fileTree), [fileTree]);
  const matches = useMemo(() => {
    if (!mention) return [];
    const query = mention.query.trim().toLowerCase();
    return files
      .filter(
        (file) =>
          !query ||
          file.path.toLowerCase().includes(query) ||
          file.name.toLowerCase().includes(query),
      )
      .slice(0, 8);
  }, [files, mention]);

  useEffect(() => {
    if (mention && !fileTree && !fileTreeLoading) void loadFileTree();
  }, [fileTree, fileTreeLoading, loadFileTree, mention]);

  useEffect(() => {
    setActiveIndex(0);
  }, [mention?.query]);

  useEffect(() => {
    if (!mention) return;
    if (activeIndex >= matches.length) setActiveIndex(0);
  }, [activeIndex, matches.length, mention]);

  const syncMention = (value: string, caret: number | null): void => {
    const position = caret ?? value.length;
    const before = value.slice(0, position);
    const match = /(^|\s)@([^\s@]*)$/.exec(before);
    if (!match) {
      setMention(null);
      return;
    }
    setMention({
      start: position - match[2].length - 1,
      end: position,
      query: match[2],
    });
  };

  const insertMention = (path: string): void => {
    if (!mention) return;
    const next = `${text.slice(0, mention.start)}@${path} ${text.slice(mention.end)}`;
    const caret = mention.start + path.length + 2;
    setText(next);
    setMention(null);
    window.requestAnimationFrame(() => {
      const textarea = textareaRef.current;
      if (!textarea) return;
      textarea.focus();
      textarea.setSelectionRange(caret, caret);
    });
  };

  /** The @ button: insert "@" at the caret and open the file menu. */
  const insertAtSign = (): void => {
    const textarea = textareaRef.current;
    const caret = textarea?.selectionStart ?? text.length;
    const needsSpace = caret > 0 && !/\s/.test(text[caret - 1] ?? "");
    const inserted = needsSpace ? " @" : "@";
    const next = `${text.slice(0, caret)}${inserted}${text.slice(caret)}`;
    setText(next);
    syncMention(next, caret + inserted.length);
    window.requestAnimationFrame(() => {
      const element = textareaRef.current;
      if (!element) return;
      element.focus();
      element.setSelectionRange(caret + inserted.length, caret + inserted.length);
    });
  };

  const submit = async (): Promise<void> => {
    const request = text.trim();
    const sentRoot = projectRoot;
    const sentMode = mode;
    const sentAttachments = attachments;
    // Reviewing blocks change turns only: the textarea stays editable so
    // the next turn can be drafted while the proposal is decided, and a
    // read-only question about the proposal may send right away. The
    // submitting guard covers the image-read window: no double submits.
    if (
      (!request && sentAttachments.length === 0) ||
      disabled ||
      (reviewing && sentMode === "change") ||
      submitting
    )
      return;
    setSubmitting(true);
    // Clear at dispatch, BEFORE reading images: the read window can last
    // hundreds of ms with large images, and clearing afterwards wiped
    // whatever the user typed (or attached) meanwhile. Only the dispatched
    // attachments are removed; failure restores text by appending after
    // fresh input, never overwriting it.
    setDraft(sentRoot, "");
    setAttachments((current) => attachmentsAfterDispatch(current, sentAttachments));
    setAttachmentNotice("");
    setMention(null);
    setConfigOpen(false);
    const restore = (notice: string): void => {
      const state = useJin.getState();
      setDraft(
        sentRoot,
        draftAfterFailedDispatch(draftForProject(state.drafts, sentRoot), request),
      );
      // Attachments restore only into the project they were picked in, and
      // only within the attachment cap alongside anything added meanwhile.
      let attachmentsRestored = sentAttachments.length === 0;
      if ((state.app?.project?.root ?? null) === sentRoot) {
        const current = attachmentsRef.current;
        if (current.length + sentAttachments.length <= MAX_CHAT_IMAGES) {
          attachmentsRestored = true;
          setAttachments([...sentAttachments, ...current]);
        }
      }
      setAttachmentNotice(attachmentsRestored ? notice : t("chat.sendFailedKeptNoAttachments"));
    };
    let images: string[];
    try {
      images = await Promise.all(sentAttachments.map(readAsDataUrl));
    } finally {
      // The guard covers only the image-read window. The send itself runs
      // for the whole turn (or queues), and the composer must stay usable
      // for drafting and queueing the next turn meanwhile.
      setSubmitting(false);
    }
    const failed = sentAttachments.filter((_, index) => !images[index]);
    if (failed.length > 0) {
      restore(
        t("chat.attachmentReadFailed", { names: failed.map((file) => file.name).join(", ") }),
      );
      return;
    }
    // Switched projects during the read window: the backend would receive
    // this as the new project's turn. Do not dispatch; restore to the
    // project it was written in.
    if ((useJin.getState().app?.project?.root ?? null) !== sentRoot) {
      restore(t("chat.sendFailedKept"));
      return;
    }
    const sent = await onSend(request, images.length ? images : undefined, sentMode);
    if (!sent) restore(t("chat.sendFailedKept"));
  };

  // Rebindable composer chords (Settings > Shortcuts): send / stop /
  // toggle mode. Plain Enter still sends (textarea handler below); these
  // are additional chords that also work when focus is outside the
  // textarea. IME composition and the settings recorder (which stops
  // propagation in capture phase) never trigger them.
  const submitRef = useRef(submit);
  submitRef.current = submit;
  const keybindings = app?.settings.ui.keybindings;
  useEffect(() => {
    const bindings = resolveKeybindings(keybindings);
    const platform =
      typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform)
        ? ("darwin" as const)
        : ("other" as const);
    const onKeyDown = (event: KeyboardEvent): void => {
      if (isImeComposing(event) || event.repeat) return;
      if (matchesAccelerator(event, bindings.stopAgent, platform)) {
        if (working && !cancelling) {
          event.preventDefault();
          onStop();
        }
        return;
      }
      if (matchesAccelerator(event, bindings.toggleMode, platform)) {
        event.preventDefault();
        setChatMode(projectRoot, mode === "change" ? "readonly" : "change");
        return;
      }
      if (matchesAccelerator(event, bindings.sendMessage, platform)) {
        event.preventDefault();
        void submitRef.current();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [keybindings, working, cancelling, onStop, mode, projectRoot, setChatMode]);

  const readAsDataUrl = (file: File): Promise<string> =>
    new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : "");
      reader.onerror = () => resolve("");
      reader.readAsDataURL(file);
    });

  const addFiles = (files: ReadonlyArray<File> | FileList | null): void => {
    if (!files) return;
    // Caps are explicit: every rejected file is named with its limit.
    const { accepted, rejected } = selectAttachments(Array.from(files), attachments.length);
    if (accepted.length) setAttachments((current) => [...current, ...accepted]);
    if (rejected.length > 0) {
      const byReason = (reason: string): string =>
        rejected
          .filter((entry) => entry.reason === reason)
          .map((entry) => entry.file.name)
          .join(", ");
      const notices = [
        byReason("count")
          ? t("chat.attachmentRejectedCount", { names: byReason("count"), max: MAX_CHAT_IMAGES })
          : "",
        byReason("size")
          ? t("chat.attachmentRejectedSize", {
              names: byReason("size"),
              maxMb: MAX_CHAT_IMAGE_BYTES / (1024 * 1024),
            })
          : "",
        byReason("type") ? t("chat.attachmentRejectedType", { names: byReason("type") }) : "",
      ].filter(Boolean);
      setAttachmentNotice(notices.join(" "));
    } else if (accepted.length) {
      setAttachmentNotice("");
    }
  };

  const placeholder =
    reviewing && mode === "readonly"
      ? t("chat.placeholder.reviewReadonly")
      : reviewing
        ? t("chat.placeholder.review")
        : working
          ? t("chat.placeholder.working")
          : app?.project
            ? mode === "readonly"
              ? t("chat.placeholder.readonly")
              : t("chat.placeholder.project")
            : t("chat.placeholder.none");

  return (
    <div className="relative">
      <ComposerConfig open={configOpen} onClose={() => setConfigOpen(false)} />
      {mention ? (
        <div className="glass-strong absolute right-0 bottom-full left-0 z-20 mb-1.5 overflow-hidden rounded-xl">
          <div className="flex items-center gap-1.5 border-b border-[var(--border)] px-3 py-2 text-[11px] text-[var(--faint)]">
            <Sparkles size={11} className="text-[var(--accent)]" />
            {t("chat.mentionFiles")}
            <span className="ml-auto">
              {t("chat.mentionHint")} · {t("chat.mentionReadsContent")}
            </span>
          </div>
          {fileTreeLoading && !fileTree ? (
            <div className="flex items-center gap-2 px-3 py-3 text-[11.5px] text-[var(--faint)]">
              <Spinner size={12} /> {t("chat.mentionLoading")}
            </div>
          ) : matches.length === 0 ? (
            <div className="px-3 py-3 text-[11.5px] text-[var(--faint)]">
              {t("chat.mentionEmpty")}
            </div>
          ) : (
            <div className="max-h-[220px] overflow-y-auto py-1">
              {matches.map((file, index) => (
                <button
                  key={file.path}
                  className={`flex w-full items-center gap-2 px-3 py-1.5 text-left ${
                    index === activeIndex
                      ? "bg-[var(--accent-soft)] text-[var(--text)]"
                      : "text-[var(--muted)] hover:bg-[var(--control)]"
                  }`}
                  onMouseDown={(event) => {
                    event.preventDefault();
                    insertMention(file.path);
                  }}
                >
                  <FileCode2 size={13} className="shrink-0 text-[var(--accent)]" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[12px] font-medium">{file.name}</span>
                    {file.directory ? (
                      <span className="font-mono-ui block truncate text-[10.5px] text-[var(--faint)]">
                        {file.directory}
                      </span>
                    ) : null}
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
      ) : null}

      <div
        className={`rounded-xl border bg-[var(--panel-strong)] p-2 transition-colors ${
          disabled
            ? "border-[var(--border)] opacity-65"
            : "border-[var(--border)] focus-within:border-[var(--accent)]"
        }`}
      >
        <div className="flex items-center gap-1.5 px-0.5 pb-1.5">
          <button
            className="flex min-w-0 items-center gap-1.5 rounded-md border border-[var(--border)] bg-[var(--panel)] px-2 py-1 text-[11px] text-[var(--muted)] transition-colors hover:border-[var(--border-strong)] hover:bg-[var(--control)]"
            onClick={() => {
              setMention(null);
              setConfigOpen((open) => !open);
            }}
            title={t("chat.composerConfig")}
          >
            <Cpu size={11} className="shrink-0 text-[var(--accent)]" />
            <span className="font-mono-ui max-w-[120px] truncate">{model || t("chat.model")}</span>
            <span className="chip h-[17px] shrink-0 px-1.5 text-[10px]">
              {effortLabel(t, effort)}
            </span>
            <ChevronDown size={11} className="shrink-0 text-[var(--faint)]" />
          </button>
          <span className="ml-auto font-mono-ui text-[10.5px] text-[var(--faint)]">
            {t("chat.contextUsage", {
              used: formatCount(used),
              limit: formatCount(contextWindow),
              percent,
            })}
          </span>
        </div>
        <textarea
          ref={textareaRef}
          className="max-h-[150px] min-h-[58px] w-full resize-none border-0 bg-transparent px-1 py-1 text-[12.5px] leading-relaxed text-[var(--text)] outline-none placeholder:text-[var(--faint)]"
          placeholder={placeholder}
          value={text}
          disabled={disabled}
          onChange={(event) => {
            const value = event.target.value;
            setText(value);
            syncMention(value, event.target.selectionStart);
          }}
          onPaste={(event) => {
            const files = Array.from(event.clipboardData.files);
            if (files.length) addFiles(files);
          }}
          onKeyDown={(event) => {
            // IME composition owns the keyboard: Enter confirms the
            // candidate word and must not send or insert a mention.
            if (isImeComposing(event.nativeEvent)) return;
            if (mention && matches.length > 0) {
              if (event.key === "ArrowDown") {
                event.preventDefault();
                setActiveIndex((index) => (index + 1) % matches.length);
                return;
              }
              if (event.key === "ArrowUp") {
                event.preventDefault();
                setActiveIndex((index) => (index - 1 + matches.length) % matches.length);
                return;
              }
              if (event.key === "Enter" || event.key === "Tab") {
                event.preventDefault();
                const choice = matches[activeIndex] ?? matches[0];
                if (choice) insertMention(choice.path);
                return;
              }
              if (event.key === "Escape") {
                event.preventDefault();
                setMention(null);
                return;
              }
            }
            if (event.key === "Escape" && configOpen) {
              event.preventDefault();
              setConfigOpen(false);
              return;
            }
            if (
              shouldSubmitOnEnter({
                key: event.key,
                shiftKey: event.shiftKey,
                isComposing: event.nativeEvent.isComposing,
                keyCode: event.nativeEvent.keyCode,
              })
            ) {
              event.preventDefault();
              void submit();
            }
          }}
        />
        {reviewing &&
        mode === "change" &&
        text.trim() &&
        app?.proposal &&
        app.proposal.status === "in_review" ? (
          // The review-time draft doubles as requested-changes feedback:
          // one click revises the pending plan incrementally instead of
          // the draft waiting for a reject-and-redescribe round. Clear at
          // dispatch like a normal send (the revision round is long);
          // an unsuccessful revision appends the feedback after any fresh
          // input typed meanwhile, losing neither.
          <div className="mt-1.5 flex justify-end">
            <button
              className="btn h-7 px-2.5 text-[11px]"
              disabled={disabled || Boolean(busy)}
              onClick={() => {
                const feedback = text;
                const feedbackRoot = projectRoot;
                setDraft(feedbackRoot, "");
                void requestProposalChanges(feedback).then((revised) => {
                  if (revised) return;
                  const currentDraft = draftForProject(useJin.getState().drafts, feedbackRoot);
                  setDraft(feedbackRoot, draftAfterFailedDispatch(currentDraft, feedback));
                });
              }}
              title={t("review.requestChangesHint")}
            >
              {busy === t("busy.revising") ? <Spinner size={11} /> : <Pencil size={11} />}
              {t("chat.requestChangesWithDraft")}
            </button>
          </div>
        ) : null}
        {attachmentNotice ? (
          <div className="mt-1.5 rounded-md border border-[var(--warning)]/25 bg-[var(--warning)]/[0.06] px-2 py-1 text-[11px] leading-relaxed text-[var(--muted)]">
            {attachmentNotice}
          </div>
        ) : null}
        {attachments.length > 0 ? (
          <div className="mt-1.5 flex flex-wrap gap-1.5">
            {attachments.map((file, index) => (
              <span
                key={`${file.name}-${index}`}
                className="flex items-center gap-1.5 rounded-md border border-[var(--border)] bg-[var(--panel)] px-2 py-0.5 text-[11px] text-[var(--muted)]"
              >
                <ImageIcon size={11} className="text-[var(--accent)]" />
                <span className="max-w-[130px] truncate">{file.name}</span>
                <button
                  className="text-[var(--faint)] hover:text-[var(--danger)]"
                  onClick={() => setAttachments((current) => current.filter((_, i) => i !== index))}
                  aria-label={t("chat.removeAttachment")}
                >
                  <X size={11} />
                </button>
              </span>
            ))}
          </div>
        ) : null}
        {/* Row 3: mode, attachments, @ reference, shortcut hint, send/stop.
            The mode applies to the next message sent; switching while a
            turn runs (or while turns queue) never rewrites those turns. */}
        <div className="mt-1 flex items-center gap-1.5 px-0.5 pt-1">
          <div className="segmented shrink-0" role="group" aria-label={t("chat.modeChange")}>
            <button
              type="button"
              className={`px-2 ${mode === "change" ? "active" : ""}`}
              aria-pressed={mode === "change"}
              title={t("chat.modeChangeHint")}
              onClick={() => setChatMode(projectRoot, "change")}
            >
              {t("chat.modeChange")}
            </button>
            <button
              type="button"
              className={`px-2 ${mode === "readonly" ? "active" : ""}`}
              aria-pressed={mode === "readonly"}
              title={t("chat.modeReadonlyHint")}
              onClick={() => setChatMode(projectRoot, "readonly")}
            >
              {t("chat.modeReadonly")}
            </button>
          </div>
          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            multiple
            className="hidden"
            onChange={(event) => {
              addFiles(event.target.files);
              event.target.value = "";
            }}
          />
          <button
            className="btn h-8 w-8 shrink-0 !p-0"
            disabled={disabled}
            onClick={() => fileInputRef.current?.click()}
            title={t("chat.attachImage")}
            aria-label={t("chat.attachImage")}
          >
            <ImageIcon size={15} />
          </button>
          <button
            className="btn h-8 w-8 shrink-0 !p-0"
            disabled={disabled}
            onClick={insertAtSign}
            title={t("chat.mentionButton")}
            aria-label={t("chat.mentionButton")}
          >
            <AtSign size={15} />
          </button>
          <span className="ml-auto hidden min-w-0 items-center gap-1 truncate text-[10.5px] text-[var(--faint)] xl:flex">
            <CornerDownLeft size={10} className="shrink-0" />
            <span className="truncate">{t("chat.enterHint")}</span>
          </span>
          <button
            className={
              working
                ? "btn ml-auto h-8 w-8 shrink-0 !p-0 border-[var(--danger)]/40 bg-[var(--danger)]/10 text-[var(--danger)] transition-colors hover:bg-[var(--danger)]/20 xl:ml-0"
                : "btn btn-primary ml-auto h-8 w-8 shrink-0 !p-0 xl:ml-0"
            }
            disabled={
              working
                ? disabled || cancelling
                : disabled ||
                  (reviewing && mode === "change") ||
                  submitting ||
                  (!text.trim() && attachments.length === 0)
            }
            onClick={() => (working ? onStop() : void submit())}
            title={
              working
                ? cancelling
                  ? t("chat.cancelling")
                  : t("chat.cancelAgent")
                : reviewing && mode === "change"
                  ? t("chat.placeholder.review")
                  : t("chat.send")
            }
            aria-label={
              working ? (cancelling ? t("chat.cancelling") : t("chat.cancelAgent")) : t("chat.send")
            }
          >
            {working ? (
              cancelling ? (
                <Spinner size={14} />
              ) : (
                <Square size={14} />
              )
            ) : busy ? (
              <Spinner size={14} />
            ) : (
              <Send size={14} />
            )}
          </button>
        </div>
        {/* Context meter strip: usage bar, compaction threshold tick and
            compaction/truncation state, full width under the input. */}
        <div className="mt-1.5 px-0.5">
          <div className="relative h-1 overflow-hidden rounded-full bg-[var(--border)]">
            <div
              className={`absolute inset-y-0 left-0 rounded-full ${
                used >= compactAt ? "bg-[var(--warning)]" : "bg-[var(--accent)]"
              }`}
              style={{ width: `${percent}%` }}
            />
            <div
              className="absolute inset-y-0 w-px bg-[var(--faint)]"
              style={{ left: `${compactPercent}%` }}
            />
          </div>
          <div className="mt-1 flex items-center gap-1 text-[10.5px] text-[var(--faint)]">
            <span>{t("chat.context")}</span>
            <span>·</span>
            <span className="truncate">
              {t("chat.contextCompact", {
                ratio: compactPercent,
                tokens: formatCount(compactAt),
              })}
            </span>
            {app?.context.compacted ? (
              <>
                <span>·</span>
                <span className="shrink-0 text-[var(--accent)]">
                  {t("chat.contextCompacted", { count: app.context.compactionCount })}
                </span>
              </>
            ) : null}
            {app?.context.truncated ? (
              <>
                <span>·</span>
                <span className="shrink-0 text-[var(--warning)]">{t("chat.contextTruncated")}</span>
              </>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}
