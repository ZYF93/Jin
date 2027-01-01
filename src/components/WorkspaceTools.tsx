import { useCallback, useEffect, useState } from "react";
import { ChevronDown, ChevronRight, Wrench } from "lucide-react";
import type {
  ArchHealth,
  ArchHealthTrendPoint,
  CrossProjectHit,
  DocumentHealthReport,
  ImportPreviewInfo,
  UserProfileInfo,
  WorktreeInfo,
} from "../../shared/ipc";
import { useT } from "../lib/i18n";
import { workspaceToolsDisabled } from "../lib/scan-gate";
import { useJin } from "../state/useJin";

/**
 * C-group workspace tools (items 7/8/30/34/37/38): PR/issue import with
 * preview-confirm, worktree tasks, document + architecture health, MCP
 * resources/prompts/OAuth, and the cross-project user profile. Collapsed
 * by default; every control calls the real IPC bridge.
 */
export function WorkspaceTools() {
  const t = useT();
  const app = useJin((state) => state.app);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const [importRef, setImportRef] = useState("");
  const [preview, setPreview] = useState<ImportPreviewInfo | null>(null);
  const [previewTitle, setPreviewTitle] = useState("");
  const [previewFiles, setPreviewFiles] = useState("");
  const [tokenDraft, setTokenDraft] = useState("");
  const [hasToken, setHasToken] = useState(false);

  const [worktrees, setWorktrees] = useState<WorktreeInfo[]>([]);
  const [worktreeTitle, setWorktreeTitle] = useState("");

  const [docHealth, setDocHealth] = useState<DocumentHealthReport | null>(null);
  const [archHealth, setArchHealth] = useState<{
    health: ArchHealth;
    trend: ArchHealthTrendPoint[];
    warning: string | null;
  } | null>(null);

  const [mcpDetail, setMcpDetail] = useState<string>("");
  const [oauthServer, setOauthServer] = useState<string | null>(null);
  const [callbackUrl, setCallbackUrl] = useState("");

  const [profile, setProfile] = useState<UserProfileInfo | null>(null);
  const [crossQuery, setCrossQuery] = useState("");
  const [crossHits, setCrossHits] = useState<CrossProjectHit[]>([]);

  const run = useCallback(async (label: string, fn: () => Promise<void>) => {
    setBusy(label);
    setError(null);
    try {
      await fn();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(null);
    }
  }, []);

  const refreshProfile = useCallback(async () => {
    setProfile(await window.jin.userProfile());
  }, []);

  useEffect(() => {
    if (!open) return;
    void run("load", async () => {
      setHasToken((await window.jin.githubTokenStatus()).hasToken);
      setWorktrees(await window.jin.worktreeList().catch(() => []));
      await refreshProfile();
    });
  }, [open, refreshProfile, run]);

  if (!app?.project) return null;
  const mcpServers = app.tools.mcpServers;
  // While a scan owns the session, writes here are refused by the
  // backend and health/profile reads describe the pre-scan snapshot,
  // so the whole panel is disabled instead of failing per control.
  const scanning = workspaceToolsDisabled(app.scan.phase);

  return (
    <section className="shrink-0 border-b border-[var(--border)]">
      <button
        className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-[11.5px] font-semibold text-[var(--muted)]"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
      >
        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        <Wrench size={12} />
        {t("tools.workspace")}
        {busy ? <span className="text-[var(--faint)]">…</span> : null}
      </button>
      {open ? (
        <>
          {scanning ? (
            <p className="px-3 pb-2 text-[11px] text-[var(--muted)]" role="status">
              {t("tools.scanningDisabled")}
            </p>
          ) : null}
          <fieldset
            disabled={scanning}
            aria-disabled={scanning}
            className="m-0 grid max-h-[46vh] min-w-0 grid-cols-1 gap-3 overflow-y-auto border-0 px-3 pb-3 lg:grid-cols-2 xl:grid-cols-3"
          >
            {error ? (
              <p className="text-[11.5px] text-[var(--danger)] lg:col-span-2 xl:col-span-3">
                {error}
              </p>
            ) : null}

            <div className="glass rounded-xl p-3">
              <h3 className="text-[12px] font-bold">{t("tools.import")}</h3>
              <p className="mt-0.5 text-[11px] text-[var(--muted)]">{t("tools.importHint")}</p>
              <div className="mt-2 flex gap-1.5">
                <input
                  className="field min-w-0 flex-1 text-[11.5px]"
                  value={importRef}
                  onChange={(event) => setImportRef(event.target.value)}
                  placeholder="owner/repo#123"
                  aria-label={t("tools.import")}
                />
                <button
                  className="btn h-8 px-2.5 text-[11px]"
                  disabled={!importRef.trim() || Boolean(busy)}
                  onClick={() =>
                    void run("import", async () => {
                      const next = await window.jin.importPreview(importRef.trim());
                      setPreview(next);
                      setPreviewTitle(next.title);
                      setPreviewFiles(next.files.join("\n"));
                    })
                  }
                >
                  {t("tools.importPreview")}
                </button>
              </div>
              <div className="mt-2 flex items-center gap-1.5">
                <input
                  className="field min-w-0 flex-1 text-[11.5px]"
                  type="password"
                  value={tokenDraft}
                  onChange={(event) => setTokenDraft(event.target.value)}
                  placeholder={t("tools.githubToken")}
                  aria-label={t("tools.githubToken")}
                  autoComplete="off"
                />
                <button
                  className="btn h-8 px-2 text-[11px]"
                  disabled={!tokenDraft.trim()}
                  onClick={() =>
                    void run("token", async () => {
                      setHasToken((await window.jin.setGithubToken(tokenDraft.trim())).hasToken);
                      setTokenDraft("");
                    })
                  }
                >
                  {t("tools.save")}
                </button>
                <button
                  className="btn h-8 px-2 text-[11px]"
                  disabled={!hasToken}
                  onClick={() =>
                    void run("token", async () => {
                      setHasToken((await window.jin.setGithubToken(null)).hasToken);
                    })
                  }
                >
                  {t("tools.clear")}
                </button>
              </div>
              <p className="mt-1 text-[10.5px] text-[var(--faint)]">
                {hasToken ? t("tools.tokenSaved") : t("tools.tokenNone")}
              </p>
              {preview ? (
                <div className="mt-2 border-t border-[var(--border)] pt-2">
                  <div className="text-[11px] text-[var(--muted)]">
                    {preview.owner}/{preview.repo}#{preview.number} · {preview.state} · @
                    {preview.author}
                  </div>
                  {/* Full preview, read-only: confirm is hash-bound to exactly
                    what is shown here (goal body included), so nothing can
                    be blind-signed or rewritten after preview (audit H4). */}
                  <div className="mt-1.5 text-[11.5px] font-semibold">{previewTitle}</div>
                  <pre className="mt-1.5 max-h-56 overflow-auto rounded-lg bg-[var(--panel)] p-2 font-mono-ui text-[10.5px] whitespace-pre-wrap">
                    {preview.goal}
                  </pre>
                  <label className="mt-1.5 block text-[10.5px] text-[var(--faint)]">
                    {t("tools.importFiles")}
                    <textarea
                      className="field mt-0.5 w-full font-mono-ui text-[11px]"
                      rows={3}
                      value={previewFiles}
                      readOnly
                    />
                  </label>
                  <ul className="mt-1 list-disc pl-4 text-[11px] text-[var(--muted)]">
                    {preview.acceptance.map((item, index) => (
                      <li key={index}>{item}</li>
                    ))}
                  </ul>
                  <button
                    className="btn btn-primary mt-2 h-8 px-2.5 text-[11px]"
                    disabled={Boolean(busy)}
                    onClick={() =>
                      void run("confirm", async () => {
                        const next = await window.jin.importConfirm(preview.previewId, {
                          title: previewTitle,
                          goal: preview.goal,
                          acceptance: preview.acceptance,
                          files: previewFiles
                            .split("\n")
                            .map((line) => line.trim())
                            .filter(Boolean),
                        });
                        useJin.setState({ app: next });
                        setPreview(null);
                      })
                    }
                  >
                    {t("tools.importConfirm")}
                  </button>
                </div>
              ) : null}
            </div>

            <div className="glass rounded-xl p-3">
              <h3 className="text-[12px] font-bold">{t("tools.worktrees")}</h3>
              <div className="mt-2 flex gap-1.5">
                <input
                  className="field min-w-0 flex-1 text-[11.5px]"
                  value={worktreeTitle}
                  onChange={(event) => setWorktreeTitle(event.target.value)}
                  placeholder={t("tools.worktreeTitle")}
                  aria-label={t("tools.worktreeTitle")}
                />
                <button
                  className="btn h-8 px-2.5 text-[11px]"
                  disabled={!worktreeTitle.trim() || Boolean(busy)}
                  onClick={() =>
                    void run("worktree", async () => {
                      await window.jin.worktreeCreateTask(worktreeTitle.trim());
                      setWorktreeTitle("");
                      setWorktrees(await window.jin.worktreeList());
                    })
                  }
                >
                  {t("tools.worktreeCreate")}
                </button>
              </div>
              <ul className="mt-2 space-y-1 text-[11px]">
                {worktrees.map((entry) => (
                  <li key={entry.path} className="flex items-center gap-2">
                    <span className="min-w-0 flex-1 truncate" title={entry.path}>
                      {entry.taskTitle ?? entry.branch ?? entry.path}
                      <span className="text-[var(--faint)]"> · {entry.branch ?? "detached"}</span>
                    </span>
                    {!entry.isMain ? (
                      <button
                        className="btn h-6 px-1.5 text-[10.5px]"
                        onClick={() =>
                          void run("worktree-remove", async () => {
                            try {
                              setWorktrees(await window.jin.worktreeRemove(entry.path));
                            } catch (caught) {
                              // Dirty worktree: explicit force is the way out,
                              // never a silent force-delete.
                              if (
                                window.confirm(
                                  `${caught instanceof Error ? caught.message : String(caught)}\n\nForce remove and discard its changes?`,
                                )
                              ) {
                                setWorktrees(await window.jin.worktreeRemove(entry.path, true));
                              } else throw caught;
                            }
                          })
                        }
                      >
                        {t("tools.remove")}
                      </button>
                    ) : null}
                  </li>
                ))}
              </ul>
            </div>

            <div className="glass rounded-xl p-3">
              <h3 className="text-[12px] font-bold">{t("tools.documents")}</h3>
              <button
                className="btn mt-2 h-8 px-2.5 text-[11px]"
                disabled={Boolean(busy)}
                onClick={() =>
                  void run("docs", async () => setDocHealth(await window.jin.documentHealth()))
                }
              >
                {t("tools.run")}
              </button>
              {docHealth ? (
                <div className="mt-2 space-y-1 text-[11px] text-[var(--muted)]">
                  <p>
                    {docHealth.documents.length} docs · {docHealth.brokenLinks.length} broken links
                    · {docHealth.termIssues.length} term issues · {docHealth.outlineDiffs.length}{" "}
                    outline diffs
                  </p>
                  {docHealth.brokenLinks.slice(0, 8).map((link, index) => (
                    <p key={index} className="truncate" title={`${link.from} -> ${link.target}`}>
                      {link.from} → {link.target} ({link.reason})
                    </p>
                  ))}
                  {docHealth.termIssues.slice(0, 5).map((issue, index) => (
                    <p key={index}>{issue.reason}</p>
                  ))}
                  {docHealth.outlineDiffs.slice(0, 5).map((diff) => (
                    <p key={diff.path}>
                      {diff.path}: +{diff.added.length} −{diff.removed.length} moved{" "}
                      {diff.moved.length}
                    </p>
                  ))}
                  {docHealth.warnings.slice(0, 5).map((warning, index) => (
                    <p key={index} className="text-[var(--warning)]">
                      {warning}
                    </p>
                  ))}
                </div>
              ) : null}
              <h3 className="mt-3 text-[12px] font-bold">{t("tools.health")}</h3>
              <button
                className="btn mt-2 h-8 px-2.5 text-[11px]"
                disabled={Boolean(busy)}
                onClick={() =>
                  void run("health", async () => setArchHealth(await window.jin.archHealth()))
                }
              >
                {t("tools.run")}
              </button>
              {archHealth ? (
                <div className="mt-2 space-y-1 text-[11px] text-[var(--muted)]">
                  <p className="font-semibold text-[var(--text)]">
                    {t("tools.score", {
                      score: archHealth.health.score,
                      grade: archHealth.health.grade,
                    })}
                  </p>
                  <p>{archHealth.health.explanation}</p>
                  {archHealth.health.deductions.map((deduction, index) => (
                    <p key={index}>
                      −{deduction.points} {deduction.reason}
                    </p>
                  ))}
                  {archHealth.health.cycles.slice(0, 4).map((cycle, index) => (
                    <p key={index}>cycle: {cycle.names.join(" → ")}</p>
                  ))}
                  {archHealth.health.hotspots.slice(0, 4).map((hotspot) => (
                    <p key={hotspot.path}>
                      hotspot {hotspot.path} ({hotspot.commits} commits, coupling {hotspot.coupling}
                      )
                    </p>
                  ))}
                  {archHealth.trend.length > 1 ? (
                    <p className="font-mono-ui">
                      {archHealth.trend
                        .map((point) => `v${point.ordinal ?? "?"}:${point.score}`)
                        .join(" → ")}
                    </p>
                  ) : null}
                  {archHealth.warning ? (
                    <p className="text-[var(--warning)]">{archHealth.warning}</p>
                  ) : null}
                </div>
              ) : null}
            </div>

            <div className="glass rounded-xl p-3">
              <h3 className="text-[12px] font-bold">{t("tools.mcp")}</h3>
              <ul className="mt-2 space-y-2 text-[11px]">
                {mcpServers.map((server) => (
                  <li key={server.name}>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-semibold">{server.name}</span>
                      <span className="chip px-1 text-[10px]">
                        {server.health?.state ?? server.status}
                      </span>
                      {server.oauthAuthorized ? (
                        <span className="chip chip-success px-1 text-[10px]">OAuth</span>
                      ) : null}
                      <span className="text-[var(--faint)]">
                        {server.resources?.length ?? 0} resources · {server.prompts?.length ?? 0}{" "}
                        prompts
                      </span>
                    </div>
                    <div className="mt-1 flex flex-wrap gap-1">
                      <button
                        className="btn h-6 px-1.5 text-[10.5px]"
                        onClick={() =>
                          void run("mcp", async () => {
                            const resources = await window.jin.mcpResources(server.name);
                            setMcpDetail(JSON.stringify(resources, null, 2).slice(0, 4000));
                          })
                        }
                      >
                        resources
                      </button>
                      <button
                        className="btn h-6 px-1.5 text-[10.5px]"
                        onClick={() =>
                          void run("mcp", async () => {
                            const prompts = await window.jin.mcpPrompts(server.name);
                            setMcpDetail(JSON.stringify(prompts, null, 2).slice(0, 4000));
                          })
                        }
                      >
                        prompts
                      </button>
                      {server.transport !== "stdio" ? (
                        <button
                          className="btn h-6 px-1.5 text-[10.5px]"
                          onClick={() =>
                            void run("oauth", async () => {
                              const started = await window.jin.mcpOauthStart(server.name);
                              setOauthServer(server.name);
                              setMcpDetail(
                                `${started.authorizationUrl}\nredirect: ${started.redirectUri}`,
                              );
                              window.open(started.authorizationUrl, "_blank");
                            })
                          }
                        >
                          {t("tools.mcpAuthorize")}
                        </button>
                      ) : null}
                    </div>
                    {oauthServer === server.name ? (
                      <div className="mt-1.5 flex gap-1.5">
                        <input
                          className="field min-w-0 flex-1 text-[11px]"
                          value={callbackUrl}
                          onChange={(event) => setCallbackUrl(event.target.value)}
                          placeholder={t("tools.mcpCallback")}
                          aria-label={t("tools.mcpCallback")}
                        />
                        <button
                          className="btn btn-primary h-8 px-2 text-[11px]"
                          disabled={!callbackUrl.trim()}
                          onClick={() =>
                            void run("oauth-complete", async () => {
                              const tools = await window.jin.mcpOauthComplete(
                                server.name,
                                callbackUrl.trim(),
                              );
                              useJin.setState((state) =>
                                state.app ? { app: { ...state.app, tools } } : state,
                              );
                              setOauthServer(null);
                              setCallbackUrl("");
                            })
                          }
                        >
                          {t("tools.mcpComplete")}
                        </button>
                      </div>
                    ) : null}
                  </li>
                ))}
              </ul>
              {mcpDetail ? (
                <pre className="mt-2 max-h-40 overflow-auto rounded-lg bg-[var(--panel)] p-2 font-mono-ui text-[10px] whitespace-pre-wrap">
                  {mcpDetail}
                </pre>
              ) : null}
            </div>

            <div className="glass rounded-xl p-3">
              <h3 className="text-[12px] font-bold">{t("tools.profile")}</h3>
              {profile?.corruptError ? (
                <p className="mt-1 text-[11px] text-[var(--danger)]">{profile.corruptError}</p>
              ) : null}
              <h4 className="mt-2 text-[11px] font-semibold">{t("tools.preferences")}</h4>
              <ul className="mt-1 space-y-1 text-[11px]">
                {(profile?.preferences ?? []).map((preference) => (
                  <li key={preference.id} className="flex items-center gap-1.5">
                    <span className="min-w-0 flex-1" title={preference.evidence}>
                      {preference.text}{" "}
                      <span className="text-[var(--faint)]">
                        ({preference.status}, ×{preference.observations})
                      </span>
                    </span>
                    {preference.status === "pending" ? (
                      <>
                        <button
                          className="btn h-6 px-1.5 text-[10.5px]"
                          onClick={() =>
                            void run("pref", async () =>
                              setProfile(await window.jin.preferenceConfirm(preference.id)),
                            )
                          }
                        >
                          {t("tools.confirm")}
                        </button>
                        <button
                          className="btn h-6 px-1.5 text-[10.5px]"
                          onClick={() =>
                            void run("pref", async () =>
                              setProfile(await window.jin.preferenceReject(preference.id)),
                            )
                          }
                        >
                          {t("tools.reject")}
                        </button>
                      </>
                    ) : null}
                  </li>
                ))}
              </ul>
              <h4 className="mt-2 text-[11px] font-semibold">{t("tools.userConstraints")}</h4>
              <ul className="mt-1 space-y-1 text-[11px]">
                {(profile?.constraints ?? []).map((rule) => (
                  <li key={rule.id} className="flex items-center gap-1.5">
                    <span className="min-w-0 flex-1 truncate">
                      {rule.name} <span className="text-[var(--faint)]">({rule.kind})</span>
                    </span>
                    <button
                      className="btn h-6 px-1.5 text-[10.5px]"
                      onClick={() =>
                        void run("constraint", async () =>
                          setProfile(await window.jin.userConstraintToggle(rule.id, !rule.enabled)),
                        )
                      }
                    >
                      {rule.enabled ? "on" : "off"}
                    </button>
                    <button
                      className="btn h-6 px-1.5 text-[10.5px]"
                      onClick={() =>
                        void run("constraint", async () =>
                          setProfile(await window.jin.userConstraintDelete(rule.id)),
                        )
                      }
                    >
                      {t("tools.remove")}
                    </button>
                  </li>
                ))}
              </ul>
              <div className="mt-2 flex gap-1.5">
                <input
                  className="field min-w-0 flex-1 text-[11.5px]"
                  value={crossQuery}
                  onChange={(event) => setCrossQuery(event.target.value)}
                  placeholder={t("tools.crossSearch")}
                  aria-label={t("tools.crossSearch")}
                />
                <button
                  className="btn h-8 px-2.5 text-[11px]"
                  disabled={!crossQuery.trim()}
                  onClick={() =>
                    void run("cross", async () =>
                      setCrossHits(await window.jin.crossProjectSearch(crossQuery.trim())),
                    )
                  }
                >
                  {t("tools.importPreview")}
                </button>
              </div>
              <ul className="mt-1 space-y-1 text-[11px] text-[var(--muted)]">
                {crossHits.map((hit, index) => (
                  <li key={index} className="truncate" title={hit.responsibility}>
                    {hit.projectName} · {hit.nodeName}
                    {hit.file ? ` · ${hit.file}` : ""}
                  </li>
                ))}
              </ul>
              {/* Cross-project metadata is opt-in (M23): nothing is recorded
                until the user enables sharing for this project. */}
              {app.project &&
              !(profile?.projects ?? []).some((p) => p.root === app.project?.root) ? (
                <div className="mt-2 flex items-center gap-1.5 text-[11px]">
                  <span className="min-w-0 flex-1 truncate">
                    {app.project.name} ({t("tools.shareCode")}: off)
                  </span>
                  <label className="flex items-center gap-1 text-[10.5px] text-[var(--muted)]">
                    <input
                      type="checkbox"
                      checked={false}
                      onChange={(event) =>
                        void run("share", async () =>
                          setProfile(
                            await window.jin.crossProjectShareCode(
                              app.project!.root,
                              event.target.checked,
                            ),
                          ),
                        )
                      }
                    />
                    {t("tools.shareCode")}
                  </label>
                </div>
              ) : null}
              <ul className="mt-2 space-y-1 text-[11px]">
                {(profile?.projects ?? []).map((project) => (
                  <li key={project.root} className="flex items-center gap-1.5">
                    <span className="min-w-0 flex-1 truncate" title={project.root}>
                      {project.name} ({project.nodeCount})
                    </span>
                    <label className="flex items-center gap-1 text-[10.5px] text-[var(--muted)]">
                      <input
                        type="checkbox"
                        checked={project.shareCode}
                        onChange={(event) =>
                          void run("share", async () =>
                            setProfile(
                              await window.jin.crossProjectShareCode(
                                project.root,
                                event.target.checked,
                              ),
                            ),
                          )
                        }
                      />
                      {t("tools.shareCode")}
                    </label>
                  </li>
                ))}
              </ul>
            </div>
          </fieldset>
        </>
      ) : null}
    </section>
  );
}
