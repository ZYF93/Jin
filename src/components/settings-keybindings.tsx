import { useEffect, useRef, useState } from "react";
import { Download, RotateCcw, Upload, X } from "lucide-react";
import type { AppSettings, SettingsPatch } from "../../shared/ipc";
import {
  KEYBINDING_COMMANDS,
  acceleratorFromKeyEvent,
  formatAccelerator,
  keybindingsExportPayload,
  parseKeybindingsExport,
  reservedAcceleratorReason,
  resolveKeybindings,
  type KeybindingCommand,
  type KeybindingOverrides,
} from "../../shared/keybindings";
import { Group, L, Row, type Lang } from "./settings-primitives";

/**
 * Shortcut rebinding (batch 15): click a binding, press the new keys.
 * Overrides persist through the normal SettingsPatch channel; the menu
 * accelerators, command palette labels and renderer handler all resolve
 * from the same registry, so a rebind moves every surface at once.
 * Conflicting or bare-key captures are refused with a message instead of
 * silently stealing another command's shortcut.
 */

const LABELS: Record<KeybindingCommand, [string, string]> = {
  commandPalette: ["命令面板", "Command palette"],
  openProject: ["打开项目", "Open project"],
  newProject: ["新建项目", "New project"],
  newWindow: ["新建窗口", "New window"],
  closeProject: ["关闭项目", "Close project"],
  scan: ["扫描架构", "Scan architecture"],
  approve: ["批准并实现", "Approve & implement"],
  reject: ["拒绝提案", "Reject proposal"],
  toggleIntents: ["切换意图面板", "Toggle intent panel"],
  settings: ["设置", "Settings"],
  sendMessage: ["发送消息（回车仍可发送）", "Send message (Enter still sends)"],
  stopAgent: ["停止 agent", "Stop agent"],
  toggleMode: ["切换改动/只读模式", "Toggle change/read-only mode"],
};

function platform(): "darwin" | "other" {
  return typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform)
    ? "darwin"
    : "other";
}

export function KeybindingsGroup({
  settings,
  lang,
  save,
}: {
  settings: AppSettings;
  lang: Lang;
  save: (patch: SettingsPatch) => void;
}) {
  const overrides: KeybindingOverrides = settings.ui.keybindings ?? {};
  const resolved = resolveKeybindings(overrides);
  const [recording, setRecording] = useState<KeybindingCommand | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const importRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!recording) return;
    const onBlur = (): void => setRecording(null);
    window.addEventListener("blur", onBlur);
    const onKeyDown = (event: KeyboardEvent): void => {
      // Modifier-only presses are the user building the chord, not an
      // error; IME composition and key repeat are not captures either.
      if (["Meta", "Control", "Alt", "Shift"].includes(event.key)) return;
      if (event.isComposing || event.repeat) return;
      event.preventDefault();
      event.stopPropagation();
      // Bare Esc cancels; Cmd/Ctrl+Esc is a bindable chord like any other.
      if (
        event.key === "Escape" &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        !event.shiftKey
      ) {
        setRecording(null);
        setError(null);
        return;
      }
      const accelerator = acceleratorFromKeyEvent(event, platform());
      if (!accelerator) {
        setError(
          L(
            lang,
            "需要带修饰键的组合（或功能键），单独按键会与输入冲突。",
            "Use a modifier combination (or a function key); bare keys conflict with typing.",
          ),
        );
        return;
      }
      const reserved = reservedAcceleratorReason(accelerator);
      if (reserved) {
        setError(
          L(
            lang,
            `${formatAccelerator(accelerator, platform())} 是系统保留键（${reserved}），绑了也不会生效，换一个。`,
            `${formatAccelerator(accelerator, platform())} is system-reserved (${reserved}) and would never fire; pick another.`,
          ),
        );
        return;
      }
      const holder = KEYBINDING_COMMANDS.find(
        (command) => command !== recording && resolved[command] === accelerator,
      );
      if (holder) {
        setError(
          L(
            lang,
            `${formatAccelerator(accelerator, platform())} 已被「${LABELS[holder][0]}」占用，先改掉它。`,
            `${formatAccelerator(accelerator, platform())} is already used by "${LABELS[holder][1]}"; rebind that first.`,
          ),
        );
        return;
      }
      setError(null);
      setRecording(null);
      if (accelerator !== resolved[recording]) {
        save({ keybindings: { ...overrides, [recording]: accelerator } });
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("blur", onBlur);
    };
  }, [recording, overrides, resolved, lang, save]);

  return (
    <Group title={L(lang, "快捷键", "Shortcuts")}>
      {KEYBINDING_COMMANDS.map((command) => {
        const accelerator = resolved[command];
        const isRecording = recording === command;
        return (
          <Row
            key={command}
            lang={lang}
            title={L(lang, LABELS[command][0], LABELS[command][1])}
            desc={
              isRecording
                ? L(lang, "按下新的组合键，Esc 取消。", "Press the new keys; Esc cancels.")
                : L(lang, "点击右侧按键重新绑定。", "Click the binding to rebind.")
            }
          >
            <button
              type="button"
              aria-label={`${L(lang, LABELS[command][0], LABELS[command][1])} ${L(lang, "快捷键", "shortcut")}`}
              aria-pressed={isRecording}
              className={`font-mono-ui min-w-[92px] rounded-lg border px-2.5 py-1.5 text-[12.5px] ${
                isRecording
                  ? "border-[var(--accent)] text-[var(--accent)]"
                  : "border-[var(--border)] text-[var(--muted)]"
              }`}
              onClick={() => {
                setError(null);
                setRecording(isRecording ? null : command);
              }}
            >
              {isRecording
                ? L(lang, "按键…", "Press keys…")
                : accelerator
                  ? formatAccelerator(accelerator, platform())
                  : L(lang, "未绑定", "Unbound")}
            </button>
            {accelerator ? (
              <button
                type="button"
                aria-label={L(lang, "解除绑定", "Unbind")}
                className="rounded-lg border border-[var(--border)] p-1.5 text-[var(--muted)]"
                onClick={() => save({ keybindings: { ...overrides, [command]: null } })}
              >
                <X size={13} />
              </button>
            ) : null}
            {command in overrides ? (
              <button
                type="button"
                aria-label={L(lang, "恢复默认", "Restore default")}
                className="rounded-lg border border-[var(--border)] p-1.5 text-[var(--muted)]"
                onClick={() => {
                  const next = { ...overrides };
                  delete next[command];
                  save({ keybindings: next });
                }}
              >
                <RotateCcw size={13} />
              </button>
            ) : null}
          </Row>
        );
      })}
      {error ? (
        <div role="alert" className="px-4 py-2.5 text-[12px] text-[var(--danger)]">
          {error}
        </div>
      ) : null}
      <div className="flex flex-wrap items-center gap-1.5 px-4 py-2.5">
        <button
          type="button"
          className="btn h-8 text-[11.5px]"
          onClick={() => {
            const blob = new Blob([JSON.stringify(keybindingsExportPayload(overrides), null, 2)], {
              type: "application/json",
            });
            const url = URL.createObjectURL(blob);
            const anchor = document.createElement("a");
            anchor.href = url;
            anchor.download = "jin-keybindings.json";
            anchor.click();
            URL.revokeObjectURL(url);
            setNotice(L(lang, "快捷键已导出。", "Keybindings exported."));
          }}
        >
          <Download size={11} />
          {L(lang, "导出快捷键", "Export keybindings")}
        </button>
        <input
          ref={importRef}
          type="file"
          accept="application/json,.json"
          aria-label={L(lang, "导入快捷键文件", "Import keybindings file")}
          className="hidden"
          onChange={(event) => {
            const file = event.target.files?.[0];
            event.target.value = "";
            if (!file) return;
            void file
              .text()
              .then((text) => {
                const parsed = parseKeybindingsExport(JSON.parse(text) as unknown);
                if (!parsed) {
                  setError(
                    L(
                      lang,
                      "这不是 Jin 快捷键导出文件，未做任何改动。",
                      "Not a Jin keybindings export; nothing changed.",
                    ),
                  );
                  return;
                }
                setError(null);
                save({ keybindings: parsed });
                setNotice(
                  L(
                    lang,
                    "快捷键已导入（未知/冲突/系统保留键已丢弃）。",
                    "Keybindings imported (unknown/conflicting/system-reserved chords dropped).",
                  ),
                );
              })
              .catch(() =>
                setError(L(lang, "导入文件无法解析。", "Import file could not be parsed.")),
              );
          }}
        />
        <button
          type="button"
          className="btn h-8 text-[11.5px]"
          onClick={() => importRef.current?.click()}
        >
          <Upload size={11} />
          {L(lang, "导入快捷键", "Import keybindings")}
        </button>
        {notice ? <span className="text-[11.5px] text-[var(--muted)]">{notice}</span> : null}
      </div>
    </Group>
  );
}
