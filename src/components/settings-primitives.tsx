import { useEffect, useState, type ReactNode } from "react";
import { isImeComposing } from "../lib/utils";

/**
 * Settings page primitives (batch 13 split from SettingsPage.tsx):
 * language helper, row/group layout, segmented control and the
 * commit-on-blur field family. Every control saves immediately through
 * the caller's SettingsPatch channel; there is no save button.
 */

export type Lang = "en" | "zh";
export const L = (lang: Lang, zh: string, en: string): string => (lang === "zh" ? zh : en);

export type Tag = "new" | "warn" | "danger" | undefined;

export function TagChip({ tag, lang }: { tag: Tag; lang: Lang }) {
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

export function Row({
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

export function Group({ title, children }: { title: string; children: ReactNode }) {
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

export function Note({ tone, children }: { tone: "blue" | "amber" | "red"; children: ReactNode }) {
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

export function Segmented<T extends string>({
  value,
  options,
  onChange,
}: {
  value: T;
  options: Array<{ value: T; label: string }>;
  onChange: (value: T) => void;
}) {
  return (
    <div className="segmented flex-wrap" role="radiogroup">
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          role="radio"
          aria-checked={value === option.value}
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
export function CommitText({
  value,
  onCommit,
  label,
  placeholder,
  type = "text",
  mono = false,
  width = "w-[240px]",
}: {
  value: string;
  onCommit: (value: string) => void;
  /** Accessible name; falls back to the placeholder. */
  label?: string;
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
      aria-label={label ?? placeholder}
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

export function CommitNumber({
  value,
  onCommit,
  label,
  min,
  max,
  step = 1,
  suffix,
}: {
  value: number;
  onCommit: (value: number) => void;
  label?: string;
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
        aria-label={label}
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

export function CommitSlider({
  value,
  label,
  min,
  max,
  step,
  format,
  onCommit,
}: {
  value: number;
  label?: string;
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
        aria-label={label}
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
