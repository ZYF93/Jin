import {
  ArrowRight,
  Folder,
  FolderOpen,
  FolderPlus,
  Network,
  Settings,
  X,
  ShieldCheck,
  TreeDeciduous,
} from "lucide-react";
import type { MessageKey } from "../../shared/i18n";
import { isProviderConfigured } from "../../shared/provider";
import { useT } from "../lib/i18n";
import { useJin } from "../state/useJin";
import { BrandMark, Spinner } from "./ui";
import { formatRelative } from "../lib/utils";

const STEPS: Array<{
  icon: typeof Network;
  title: MessageKey;
  detail: MessageKey;
}> = [
  {
    icon: FolderOpen,
    title: "welcome.step1.title",
    detail: "welcome.step1.detail",
  },
  {
    icon: TreeDeciduous,
    title: "welcome.step2.title",
    detail: "welcome.step2.detail",
  },
  {
    icon: ShieldCheck,
    title: "welcome.step3.title",
    detail: "welcome.step3.detail",
  },
];

export function WelcomeScreen() {
  const t = useT();
  const app = useJin((state) => state.app);
  const busy = useJin((state) => state.busy);
  const openProject = useJin((state) => state.openProject);
  const createProject = useJin((state) => state.createProject);
  const openSettings = useJin((state) => state.openSettings);
  const removeRecentProject = useJin((state) => state.removeRecentProject);

  const recents = app?.recentProjects ?? [];
  const provider = app?.settings.provider;
  const configured = isProviderConfigured(provider);
  // heroLine2 is "not the {accent}." — translate it with a sentinel for the
  // accent word, then split out the text before/after it so the accent word
  // itself (welcome.heroAccent) can be rendered in the accent color.
  const heroLine = t("welcome.heroLine2", { accent: "\u0001" });
  const [heroBefore, heroAfter = ""] = heroLine.split("\u0001");
  const heroAccent = t("welcome.heroAccent");

  return (
    <div className="flex h-full flex-col overflow-auto bg-[var(--app-bg)]">
      <header className="flex h-[44px] shrink-0 items-center gap-2.5 border-b border-[var(--border)] bg-[var(--panel)] px-5">
        <BrandMark size={24} />
        <div className="flex items-baseline gap-2">
          <span className="text-[13px] font-semibold tracking-tight">Jin</span>
          <span className="hidden text-[12px] text-[var(--muted)] sm:inline">
            {t("welcome.tagline")}
          </span>
        </div>
        <div className="ml-auto flex items-center gap-2">
          <span className="chip">
            <span className="status-dot live" /> {t("welcome.localFirst")}
          </span>
          <button
            className="btn btn-ghost h-8 px-2.5"
            onClick={() => openSettings(configured ? "general" : "provider")}
          >
            <Settings size={13} />
            {t("welcome.settings")}
          </button>
        </div>
      </header>

      <main className="mx-auto grid w-full max-w-[1200px] flex-1 items-center gap-12 px-8 py-10 lg:grid-cols-[minmax(0,1.22fr)_minmax(0,1fr)]">
        <section className="flex min-w-0 flex-col items-start">
          <div className="chip chip-accent mb-6">
            <TreeDeciduous size={13} />
            {t("welcome.badge")}
          </div>
          <h1 className="max-w-[620px] text-[clamp(34px,4.5vw,46px)] leading-[1.1] font-semibold tracking-[-0.025em]">
            {t("welcome.heroLine1")}
            <br />
            {heroBefore}
            <span className="text-[var(--accent)]">{heroAccent}</span>
            {heroAfter}
          </h1>
          <p className="mb-9 mt-4 max-w-[540px] text-[15px] leading-[1.6] text-[var(--muted)]">
            {t("welcome.heroDetail")}
          </p>

          <div className="mb-8 grid w-full max-w-[680px] grid-cols-1 gap-3.5 sm:grid-cols-3">
            {STEPS.map((step, index) => (
              <div
                key={step.title}
                className="flex flex-col gap-2 rounded-lg border border-[var(--border)] bg-[var(--panel)] p-4"
              >
                <div className="flex items-center justify-between">
                  <span className="font-mono-ui text-[11px] font-medium text-[var(--accent)]">
                    0{index + 1}
                  </span>
                  <step.icon size={18} className="text-[var(--muted)]" />
                </div>
                <div className="text-[13px] font-medium text-[var(--text)]">{t(step.title)}</div>
                <div className="text-[12px] leading-relaxed text-[var(--faint)]">
                  {t(step.detail)}
                </div>
              </div>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 font-mono-ui text-[12px] text-[var(--faint)]">
            <span>{t("welcome.cap1")}</span>
            <span className="text-[var(--faint)]">·</span>
            <span>{t("welcome.cap2")}</span>
            <span className="text-[var(--faint)]">·</span>
            <span>{t("welcome.cap3")}</span>
          </div>
        </section>

        <section className="w-full">
          <div className="flex flex-col gap-5 rounded-xl border border-[var(--border)] bg-[var(--panel)] p-6">
            <div className="flex items-center justify-between">
              <h2 className="text-[15px] font-semibold tracking-tight text-[var(--text)]">
                {t("welcome.openWorkspace")}
              </h2>
              <span className="chip">.jin/</span>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <button
                className="btn btn-primary h-10"
                disabled={Boolean(busy)}
                onClick={() => void openProject()}
              >
                {busy ? <Spinner size={14} /> : <FolderOpen size={14} />}
                {t("welcome.openProject")}
              </button>
              <button
                className="btn h-10"
                disabled={Boolean(busy)}
                onClick={() => void createProject()}
              >
                <FolderPlus size={14} />
                {t("welcome.newProject")}
              </button>
            </div>

            <button
              className="flex w-full items-center justify-between rounded-lg border border-[var(--border)] bg-[var(--panel-strong)] px-3.5 py-2.5 text-left transition-colors hover:border-[var(--border-strong)] hover:bg-[var(--control)]"
              onClick={() => useJin.getState().setDemoGraph(true)}
            >
              <div className="flex items-center gap-2.5">
                <Network size={14} className="text-[var(--accent)]" />
                <span className="text-[13px] font-medium text-[var(--text)]">
                  {t("welcome.viewDemo")}
                </span>
              </div>
              <ArrowRight size={14} className="shrink-0 text-[var(--faint)]" />
            </button>

            {!configured ? (
              <button
                className="flex w-full items-center gap-2.5 rounded-lg border border-[var(--warning)]/25 bg-[var(--warning)]/[0.06] px-3.5 py-2.5 text-left transition-colors hover:bg-[var(--warning)]/[0.1]"
                onClick={() => openSettings("provider")}
              >
                <span className="shrink-0 text-[12px] leading-relaxed text-[var(--muted)]">
                  <strong className="font-semibold text-[var(--warning)]">
                    {t("welcome.noProviderTitle")}
                  </strong>{" "}
                  {t("welcome.noProviderDetail")}
                </span>
                <ArrowRight size={13} className="ml-auto shrink-0 text-[var(--faint)]" />
              </button>
            ) : (
              <div className="flex items-center justify-between rounded-lg border border-[var(--border)] bg-[var(--panel-strong)] px-3 py-2 text-[12px] text-[var(--muted)]">
                <div className="flex items-center gap-2">
                  <span className="status-dot success" />
                  <span>{t("welcome.providerReady")}</span>
                </div>
                <span className="font-mono-ui text-[11px] text-[var(--faint)]">
                  {provider?.model ?? t("welcome.provider")}
                </span>
              </div>
            )}

            <div className="flex flex-col gap-2.5 pt-1">
              <div className="flex items-center justify-between">
                <span className="text-[12px] font-medium text-[var(--muted)]">
                  {t("welcome.recent")}
                </span>
                <span className="chip h-[19px] px-1.5 text-[10px]">{recents.length}</span>
              </div>
              {recents.length === 0 ? (
                <div className="rounded-lg border border-dashed border-[var(--border)] px-4 py-7 text-center">
                  <Folder size={20} className="mx-auto text-[var(--faint)]" />
                  <div className="mt-2 text-[12.5px] font-medium text-[var(--muted)]">
                    {t("welcome.noRecent")}
                  </div>
                  <div className="mt-1 text-[11.5px] text-[var(--faint)]">
                    {t("welcome.noRecentDetail")}
                  </div>
                </div>
              ) : (
                <div className="flex flex-col divide-y divide-[var(--border)] overflow-hidden rounded-lg border border-[var(--border)] bg-[var(--panel-strong)]">
                  {recents.slice(0, 6).map((project, index) => (
                    <div key={project.path} className="group relative">
                      <button
                        className={`hover-row flex w-full items-center justify-between px-3.5 py-2.5 text-left ${
                          index < Math.min(recents.length, 6) - 1 ? "" : ""
                        }`}
                        disabled={Boolean(busy)}
                        onClick={() => void openProject(project.path)}
                        title={project.path}
                      >
                        <div className="flex min-w-0 items-center gap-3">
                          <Folder
                            size={14}
                            className={`shrink-0 ${
                              index === 0 ? "text-[var(--accent)]" : "text-[var(--muted)]"
                            }`}
                          />
                          <div className="min-w-0">
                            <div className="truncate text-[13px] font-medium text-[var(--text)]">
                              {project.name}
                            </div>
                            <div className="font-mono-ui truncate text-[11px] text-[var(--faint)]">
                              {project.path}
                            </div>
                          </div>
                        </div>
                        <span className="shrink-0 pr-6 font-mono-ui text-[11px] text-[var(--faint)]">
                          {formatRelative(project.lastOpenedAt)}
                        </span>
                      </button>
                      <button
                        className="absolute top-1/2 right-2 -translate-y-1/2 rounded p-1 text-[var(--faint)] opacity-0 transition-opacity group-hover:opacity-100 hover:text-[var(--danger)] focus:opacity-100"
                        title={t("welcome.removeRecent")}
                        aria-label={`${t("welcome.removeRecent")}: ${project.name}`}
                        disabled={Boolean(busy)}
                        onClick={() => void removeRecentProject(project.path)}
                      >
                        <X size={13} />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </section>
      </main>

      <footer className="flex h-[40px] shrink-0 items-center justify-between border-t border-[var(--border)] bg-[var(--panel)] px-5 text-[11px] text-[var(--faint)]">
        <span className="font-mono-ui">{t("welcome.footer")}</span>
        <span>{t("welcome.footerTelemetry")}</span>
      </footer>
    </div>
  );
}
