import { useEffect, useMemo, useState } from "react";
import {
  ArrowDownToLine,
  ArrowUpFromLine,
  Check,
  CircleAlert,
  GitBranch,
  GitCommitHorizontal,
  History,
  Plus,
  RefreshCw,
  RotateCcw,
  Undo2,
} from "lucide-react";
import { latestImplementation } from "../../shared/arch/conformance";
import type { ArchSnapshot, VersionState } from "../../shared/arch/types";
import { isValidBranchName } from "../../shared/git";
import type { GitCommit, GitStatus, ProposalView } from "../../shared/ipc";
import { useLanguage, useT } from "../lib/i18n";
import { formatRelative, isReviewing, ordinalLabel, undoBlockedReason } from "../lib/utils";
import { useJin } from "../state/useJin";
import { BranchSection, GitCommitDetailView, statusTone } from "./GitShared";
import { Modal, ModalHeader, Spinner } from "./ui";

/**
 * Full-page Git view (design screen 11). Honesty constraints baked in:
 *
 * - Jin's retained staging (staged edits held in the main process until
 *   acceptance passes) is NOT exposed to the renderer. The closest real
 *   sources are the pending proposal's authorized whitelist and the task
 *   files of approved / pending-implementation versions. The left card is
 *   labelled with that scope instead of pretending to list staged content.
 * - `git status` cannot attribute a dirty file to Jin or to the user: Jin
 *   changes that already landed but are uncommitted sit in the same working
 *   tree as hand edits. The right card says so; "prepare commit" therefore
 *   defaults to only the already-staged files and requires per-item checks.
 * - ImplementationRecord.gitCommit is the HEAD short hash at landing time
 *   (the base the change landed on), not the commit that contains it.
 *   Commit ↔ WAL matching below never claims otherwise.
 */

export interface JinPlannedFile {
  /** Project-relative path as Jin recorded it. */
  path: string;
  /** Repo-root-relative path, for matching against `git status` output. */
  repoPath: string;
  ordinal: number | null;
  title: string;
  source: "proposal" | "pending-version";
  /** Proposal status, or version status for pending versions. */
  status: string;
  /** File drifted from the proposal baseline (hand-edited in scope). */
  drifted: boolean;
}

export interface WorkingRow {
  path: string;
  /** Porcelain letter to display (staged letter wins). */
  status: string;
  staged: boolean;
  unstaged: boolean;
  untracked: boolean;
  conflicted: boolean;
  /** Also in Jin's planned whitelist: overlap the review gate must surface. */
  overlapsPlan: boolean;
}

/** Prefix turning project-relative paths into repo-root-relative ones. */
export function projectRepoPrefix(projectRoot: string, repoRoot: string): string {
  const project = projectRoot.replace(/\/+$/, "");
  const repo = repoRoot.replace(/\/+$/, "");
  if (!repo || project === repo) return "";
  if (project.startsWith(`${repo}/`)) return `${project.slice(repo.length + 1)}/`;
  return "";
}

const PLANNED_VERSION_STATUSES = new Set(["approved", "pending_implementation"]);

/**
 * Files Jin is authorised / queued to write but has not landed yet.
 * Sources, in priority order: the live proposal whitelist, then task files
 * (falling back to touch code refs) of approved / pending versions.
 */
export function collectJinPlannedFiles(
  proposal: ProposalView | null | undefined,
  snapshot: ArchSnapshot | null | undefined,
  prefix = "",
): JinPlannedFile[] {
  const byRepoPath = new Map<string, JinPlannedFile>();
  const add = (file: Omit<JinPlannedFile, "repoPath">): void => {
    const repoPath = `${prefix}${file.path}`;
    if (!file.path || byRepoPath.has(repoPath)) return;
    byRepoPath.set(repoPath, { ...file, repoPath });
  };

  if (proposal && proposal.status !== "rejected") {
    const drifted = new Set(proposal.driftedPaths ?? []);
    for (const path of proposal.authorizedPaths) {
      add({
        path,
        ordinal: proposal.ordinal,
        title: proposal.intent.title,
        source: "proposal",
        status: proposal.status,
        drifted: drifted.has(path),
      });
    }
  }

  if (snapshot) {
    const versions = Object.values(snapshot.versions)
      .filter(
        (version) => PLANNED_VERSION_STATUSES.has(version.status) && version.id !== proposal?.id,
      )
      .sort((a, b) => (b.ordinal ?? 0) - (a.ordinal ?? 0));
    for (const version of versions) {
      const intent = snapshot.intents[version.intentId];
      const taskFiles = (intent?.tasks ?? []).flatMap((task) => task.files ?? []);
      const touchRefs = Object.values(snapshot.touches)
        .filter((touch) => touch.versionId === version.id)
        .flatMap((touch) => touch.codeRefs);
      for (const path of taskFiles.length > 0 ? taskFiles : touchRefs) {
        add({
          path,
          ordinal: version.ordinal,
          title: intent?.title ?? "",
          source: "pending-version",
          status: version.status,
          drifted: false,
        });
      }
    }
  }

  return [...byRepoPath.values()].sort((a, b) => a.repoPath.localeCompare(b.repoPath));
}

/** Merge the four porcelain groups into one row per path. */
export function classifyWorkingChanges(
  status: GitStatus | null | undefined,
  planned: readonly JinPlannedFile[],
): WorkingRow[] {
  if (!status?.isRepo) return [];
  const plannedPaths = new Set(planned.map((file) => file.repoPath));
  const rows = new Map<string, WorkingRow>();
  const ensure = (path: string, letter: string): WorkingRow => {
    let row = rows.get(path);
    if (!row) {
      row = {
        path,
        status: letter,
        staged: false,
        unstaged: false,
        untracked: false,
        conflicted: false,
        overlapsPlan: plannedPaths.has(path),
      };
      rows.set(path, row);
    }
    return row;
  };
  for (const change of status.staged) {
    const row = ensure(change.path, change.status);
    row.staged = true;
    row.status = change.status;
  }
  for (const change of status.unstaged) {
    const row = ensure(change.path, change.status);
    row.unstaged = true;
    if (!row.staged) row.status = change.status;
  }
  for (const change of status.untracked) {
    const row = ensure(change.path, "?");
    row.untracked = true;
    row.status = "?";
  }
  for (const change of status.conflicted) {
    const row = ensure(change.path, "U");
    row.conflicted = true;
    row.status = "U";
  }
  return [...rows.values()].sort((a, b) => a.path.localeCompare(b.path));
}

export type CommitWalMatchKind = "marker" | "title" | "base" | "docs" | "unlinked";

export interface CommitWalRow {
  commit: GitCommit;
  kind: CommitWalMatchKind;
  /** Matched (marker/title) or base-annotated WAL version, when any. */
  version: VersionState | null;
  versionTitle: string;
}

export interface UnmatchedVersion {
  version: VersionState;
  title: string;
  /** HEAD short hash when the change landed; "working-tree" when unknown. */
  baseCommit: string;
  landedAt: string;
}

const LANDED_STATUSES = new Set(["implemented", "verified"]);

function landedVersions(snapshot: ArchSnapshot): VersionState[] {
  return Object.values(snapshot.versions)
    .filter((version) => LANDED_STATUSES.has(version.status))
    .sort((a, b) => (b.ordinal ?? 0) - (a.ordinal ?? 0));
}

function normalizeTitle(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, " ");
}

const DOCS_SUBJECT = /^(docs?(\(.+\))?!?:|readme\b|文档)/i;

/**
 * Match recent commits to WAL versions without inventing links:
 * 1. explicit `[Jin vN]` marker in the subject (the prepare-commit
 *    draft writes `[Jin vN]`, so future commits link for real);
 * 2. the version's intent title appearing in the subject, commit not older
 *    than the version;
 * 3. otherwise, if this commit was HEAD when a version landed, annotate it
 *    as that version's landing base — not as containing the change;
 * 4. docs-looking subjects are labelled no-architecture-change by title;
 * 5. everything else is honestly "unlinked".
 * Each version matches at most one commit.
 */
export function matchCommitsToVersions(
  commits: readonly GitCommit[],
  snapshot: ArchSnapshot | null | undefined,
): { rows: CommitWalRow[]; unmatched: UnmatchedVersion[] } {
  if (!snapshot) {
    return {
      rows: commits.map((commit) => ({
        commit,
        kind: DOCS_SUBJECT.test(commit.subject) ? "docs" : "unlinked",
        version: null,
        versionTitle: "",
      })),
      unmatched: [],
    };
  }
  const versions = landedVersions(snapshot);
  const byOrdinal = new Map(
    versions.filter((v) => v.ordinal !== null).map((v) => [v.ordinal as number, v]),
  );
  const titleOf = (version: VersionState): string =>
    snapshot.intents[version.intentId]?.title ?? "";
  const claimed = new Set<string>();

  const rows = commits.map((commit): CommitWalRow => {
    // Only the explicit [Jin vN] marker counts: a bare "v13" in a subject
    // is as likely to name a library version as a WAL version.
    const marker = commit.subject.match(/\[jin\s+v(\d+)\]/i);
    if (marker) {
      const version = byOrdinal.get(Number(marker[1]));
      if (version && !claimed.has(version.id)) {
        claimed.add(version.id);
        return { commit, kind: "marker", version, versionTitle: titleOf(version) };
      }
    }
    const subject = normalizeTitle(commit.subject);
    const commitTime = Date.parse(commit.date);
    for (const version of versions) {
      if (claimed.has(version.id)) continue;
      const title = normalizeTitle(titleOf(version));
      if (title.length < 4 || !subject.includes(title)) continue;
      const versionTime = Date.parse(version.createdAt);
      if (!Number.isNaN(commitTime) && !Number.isNaN(versionTime) && commitTime < versionTime) {
        continue;
      }
      claimed.add(version.id);
      return { commit, kind: "title", version, versionTitle: titleOf(version) };
    }
    for (const version of versions) {
      const base = latestImplementation(snapshot, version)?.gitCommit;
      if (base && base !== "working-tree" && commit.hash.startsWith(base)) {
        return { commit, kind: "base", version, versionTitle: titleOf(version) };
      }
    }
    return {
      commit,
      kind: DOCS_SUBJECT.test(commit.subject) ? "docs" : "unlinked",
      version: null,
      versionTitle: "",
    };
  });

  const unmatched = versions
    .filter((version) => !claimed.has(version.id))
    .map((version) => {
      const implementation = latestImplementation(snapshot, version);
      return {
        version,
        title: titleOf(version),
        baseCommit: implementation?.gitCommit ?? "working-tree",
        landedAt: implementation?.createdAt ?? version.updatedAt,
      };
    });
  return { rows, unmatched };
}

/**
 * Draft a commit message for the checked files. When the selection touches
 * files from landed WAL versions, the draft carries their `[Jin vN]`
 * markers so the commit links back to the ledger for real. The user edits
 * freely; nothing is committed until they confirm.
 */
export function draftCommitMessage(
  snapshot: ArchSnapshot | null | undefined,
  selectedPaths: readonly string[],
  prefix = "",
): string {
  if (!snapshot || selectedPaths.length === 0) return "";
  const selected = new Set(selectedPaths);
  const hits = landedVersions(snapshot).filter((version) => {
    const files = latestImplementation(snapshot, version)?.files ?? [];
    return files.some((file) => selected.has(`${prefix}${file}`) || selected.has(file));
  });
  if (hits.length === 0) return "";
  const latest = hits[0] as VersionState;
  const title = snapshot.intents[latest.intentId]?.title?.trim() ?? "";
  const markers = hits
    .filter((version) => version.ordinal !== null)
    .map((version) => `[Jin v${version.ordinal}]`)
    .join(" ");
  return [title, markers].filter(Boolean).join(" ");
}

/** Highest-ordinal version that represents the current architecture. */
export function currentVersion(snapshot: ArchSnapshot | null | undefined): VersionState | null {
  if (!snapshot) return null;
  const candidates = Object.values(snapshot.versions)
    .filter((version) =>
      ["approved", "pending_implementation", "implemented", "verified"].includes(version.status),
    )
    .sort((a, b) => (b.ordinal ?? 0) - (a.ordinal ?? 0));
  return candidates[0] ?? null;
}

function StatCard({ value, label, accent }: { value: string; label: string; accent?: boolean }) {
  return (
    <div className="glass rounded-xl px-4 py-3.5">
      <div
        className={`truncate text-[19px] font-bold tracking-tight ${
          accent ? "text-[var(--accent)]" : "text-[var(--text)]"
        }`}
        title={value}
      >
        {value}
      </div>
      <div className="mt-0.5 truncate text-[11.5px] text-[var(--faint)]" title={label}>
        {label}
      </div>
    </div>
  );
}

function CardTitle({ children, tone }: { children: string; tone?: string }) {
  return (
    <h3
      className="text-[11px] font-bold tracking-[0.08em] uppercase"
      style={{ color: tone ?? "var(--faint)" }}
    >
      {children}
    </h3>
  );
}

export function GitPage() {
  const t = useT();
  const fallbackLanguage = useLanguage();
  const app = useJin((state) => state.app);
  const status = useJin((state) => state.gitStatus);
  const commits = useJin((state) => state.gitCommits);
  const branches = useJin((state) => state.gitBranches);
  const branchesLoading = useJin((state) => state.gitBranchesLoading);
  const loading = useJin((state) => state.gitLoading);
  const action = useJin((state) => state.gitAction);
  const error = useJin((state) => state.gitError);
  const busy = useJin((state) => state.busy);
  const detailHash = useJin((state) => state.gitDetailHash);
  const loadGit = useJin((state) => state.loadGit);
  const loadGitBranches = useJin((state) => state.loadGitBranches);
  const loadGitHistory = useJin((state) => state.loadGitHistory);
  const selectGitCommit = useJin((state) => state.selectGitCommit);
  const checkoutGit = useJin((state) => state.checkoutGit);
  const stageGit = useJin((state) => state.stageGit);
  const unstageGit = useJin((state) => state.unstageGit);
  const commitGit = useJin((state) => state.commitGit);
  const pushGit = useJin((state) => state.pushGit);
  const pullGit = useJin((state) => state.pullGit);
  const fetchGit = useJin((state) => state.fetchGit);
  const initGit = useJin((state) => state.initGit);
  const undoImplementation = useJin((state) => state.undoImplementation);

  const language = app?.settings.language ?? fallbackLanguage;
  const L = (zh: string, en: string): string => (language === "zh" ? zh : en);

  const [branchesOpen, setBranchesOpen] = useState(false);
  const [newBranch, setNewBranch] = useState("");
  const [pendingBranch, setPendingBranch] = useState<{ name: string; create: boolean } | null>(
    null,
  );
  const [undoConfirm, setUndoConfirm] = useState(false);
  const [pushConfirm, setPushConfirm] = useState(false);
  const [prepareOpen, setPrepareOpen] = useState(false);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [message, setMessage] = useState("");
  const [messageEdited, setMessageEdited] = useState(false);
  const [committing, setCommitting] = useState(false);

  const projectRoot = app?.project?.root ?? null;
  useEffect(() => {
    if (projectRoot) void loadGit();
  }, [projectRoot, loadGit]);

  // Returning to the window (e.g. after committing in a terminal) must not
  // show a stale working tree.
  useEffect(() => {
    const onFocus = (): void => {
      if (!projectRoot) return;
      void loadGit();
      if (branchesOpen) void loadGitBranches();
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [projectRoot, loadGit, loadGitBranches, branchesOpen]);

  const snapshot = app?.snapshot ?? null;
  const proposal = app?.proposal ?? null;
  const prefix = status && projectRoot ? projectRepoPrefix(projectRoot, status.root) : "";
  const planned = useMemo(
    () => collectJinPlannedFiles(proposal, snapshot, prefix),
    [proposal, snapshot, prefix],
  );
  const working = useMemo(() => classifyWorkingChanges(status, planned), [status, planned]);
  const { rows: commitRows, unmatched } = useMemo(
    () => matchCommitsToVersions(commits, snapshot),
    [commits, snapshot],
  );
  const current = currentVersion(snapshot);

  const gitBusy = Boolean(action) || committing;
  const isRepo = Boolean(status?.isRepo);
  const conflicted = working.filter((row) => row.conflicted);
  const undoBlocked = undoBlockedReason({
    busy,
    phase: app?.agent.phase,
    reviewing: isReviewing(proposal),
  });

  const syncValue = !isRepo
    ? "—"
    : !status?.upstream
      ? L("无上游", "No upstream")
      : status.ahead === 0 && status.behind === 0
        ? L("已同步", "In sync")
        : status.ahead > 0 && status.behind > 0
          ? L("已分叉", "Diverged")
          : status.ahead > 0
            ? L(`领先 ${status.ahead}`, `${status.ahead} ahead`)
            : L(`落后 ${status.behind}`, `${status.behind} behind`);

  const switchBranch = async (name: string, create = false): Promise<void> => {
    if (gitBusy) return;
    if (!status?.clean) {
      setPendingBranch({ name, create });
      return;
    }
    if (await checkoutGit(name, create)) {
      setBranchesOpen(false);
      // Clear only the dispatched name; a different name typed meanwhile stays.
      setNewBranch((current) => (current.trim() === name ? "" : current));
    }
  };

  const switchWithDirtyAction = async (dirtyAction: "carry" | "stash"): Promise<void> => {
    const target = pendingBranch;
    if (!target || gitBusy) return;
    if (await checkoutGit(target.name, target.create, dirtyAction)) {
      setPendingBranch(null);
      setBranchesOpen(false);
      setNewBranch((current) => (current.trim() === target.name ? "" : current));
    }
  };

  const openPrepare = (): void => {
    // Default to only what the user already staged: Jin never sweeps
    // unchecked working-tree files into a commit.
    const stagedPaths = working
      .filter((row) => row.staged && !row.conflicted)
      .map((row) => row.path);
    setSelected(new Set(stagedPaths));
    setMessage(draftCommitMessage(snapshot, stagedPaths, prefix));
    setMessageEdited(false);
    setPrepareOpen(true);
  };

  const toggleSelected = (path: string): void => {
    const next = new Set(selected);
    if (next.has(path)) next.delete(path);
    else next.add(path);
    setSelected(next);
    if (!messageEdited) setMessage(draftCommitMessage(snapshot, [...next], prefix));
  };

  // Undo targets the latest landed version explicitly: with an explicit
  // version id the backend reports a missing checkpoint instead of
  // silently doing nothing after a restart.
  const latestLanded = snapshot
    ? (Object.values(snapshot.versions)
        .filter((version) => version.status === "implemented" || version.status === "verified")
        .sort((a, b) => (b.ordinal ?? 0) - (a.ordinal ?? 0))[0] ?? null)
    : null;

  const selectedRows = working.filter((row) => selected.has(row.path) && !row.conflicted);
  const unselectedStaged = working.filter(
    (row) => row.staged && !selected.has(row.path) && !row.conflicted,
  );
  const toStage = selectedRows.filter((row) => !row.staged || row.unstaged);

  const confirmCommit = async (): Promise<void> => {
    const dispatchedMessage = message;
    const clean = message.trim();
    if (!clean || selectedRows.length === 0 || gitBusy) return;
    setCommitting(true);
    try {
      // The index must match the checked list exactly before committing:
      // unstage unchecked files, stage checked ones, then commit. Any
      // failure stops the sequence and surfaces via gitError.
      if (unselectedStaged.length > 0) {
        if (!(await unstageGit(unselectedStaged.map((row) => row.path)))) return;
      }
      if (toStage.length > 0) {
        if (!(await stageGit(toStage.map((row) => row.path)))) return;
      }
      if (await commitGit(clean)) {
        setPrepareOpen(false);
        // The textarea is disabled while committing; the snapshot guard is
        // belt-and-braces so a meanwhile edit can never be wiped.
        setMessage((current) => (current === dispatchedMessage ? "" : current));
        setMessageEdited(false);
        setSelected(new Set());
      }
    } finally {
      setCommitting(false);
    }
  };

  if (!app?.project) {
    return (
      <div className="flex h-full min-h-0 items-center justify-center p-8 text-center text-[13px] text-[var(--faint)]">
        {t("chat.placeholder.none")}
      </div>
    );
  }

  return (
    <div className="h-full min-h-0 overflow-y-auto">
      <Modal
        open={pendingBranch !== null}
        onClose={() => setPendingBranch(null)}
        label={t("git.dirtySwitchTitle")}
        className="max-w-[440px]"
      >
        <ModalHeader
          title={t("git.dirtySwitchTitle")}
          subtitle={t("git.dirtySwitchDescription", { branch: pendingBranch?.name ?? "" })}
          onClose={() => setPendingBranch(null)}
          icon={<CircleAlert size={16} />}
        />
        <div className="max-h-[220px] overflow-y-auto px-5 py-3">
          <div className="mb-2 text-[12px] text-[var(--muted)]">
            {t("git.dirtySwitchFiles", { count: working.length })}
          </div>
          <ul className="space-y-1">
            {working.map((row) => (
              <li
                key={row.path}
                className="truncate font-mono-ui text-[11.5px] text-[var(--text)]"
                title={row.path}
              >
                {row.path}
              </li>
            ))}
          </ul>
        </div>
        <div className="flex flex-wrap justify-end gap-2 border-t border-[var(--border)] px-5 py-3">
          <button className="btn h-8" onClick={() => setPendingBranch(null)} disabled={gitBusy}>
            {t("common.cancel")}
          </button>
          <button
            className="btn h-8"
            onClick={() => void switchWithDirtyAction("stash")}
            disabled={gitBusy}
          >
            {t("git.stashAndSwitch")}
          </button>
          <button
            className="btn btn-primary h-8"
            onClick={() => void switchWithDirtyAction("carry")}
            disabled={gitBusy}
          >
            {t("git.carryAndSwitch")}
          </button>
        </div>
      </Modal>

      <div className="mx-auto max-w-[1180px] px-6 py-5">
        <div className="mb-4 flex items-center gap-3">
          <h2 className="text-[17px] font-bold tracking-tight">Git</h2>
          <span className="min-w-0 truncate font-mono-ui text-[11.5px] text-[var(--faint)]">
            {status?.root ?? projectRoot}
          </span>
          {status?.upstream ? (
            <span className="chip chip-accent ml-auto shrink-0">
              {status.upstream} ↑{status.ahead} ↓{status.behind}
            </span>
          ) : null}
          <button
            className={`btn h-8 shrink-0 ${status?.upstream ? "" : "ml-auto"}`}
            onClick={() => void loadGit()}
            disabled={loading || gitBusy}
          >
            <RefreshCw size={12} className={loading ? "animate-spin" : ""} />
            {L("刷新", "Refresh")}
          </button>
        </div>

        {error ? (
          <div className="mb-4 flex items-start gap-2 rounded-xl border border-[var(--danger)]/25 bg-[var(--danger)]/[0.06] px-3.5 py-2.5 text-[12.5px] text-[var(--muted)]">
            <CircleAlert size={14} className="mt-0.5 shrink-0 text-[var(--danger)]" />
            <span className="min-w-0 flex-1 break-words">{error}</span>
            <button className="btn h-7 shrink-0" onClick={() => void loadGit()} disabled={loading}>
              {t("git.retry")}
            </button>
          </div>
        ) : null}

        {loading && !status ? (
          <div className="flex items-center justify-center gap-2 py-16 text-[13px] text-[var(--faint)]">
            <Spinner size={15} /> {t("git.loading")}
          </div>
        ) : !status ? (
          <div className="py-16 text-center text-[13px] text-[var(--faint)]">
            {error
              ? L("读取 Git 状态失败，可重试。", "Could not read Git status; retry above.")
              : t("git.loading")}
          </div>
        ) : (
          <>
            <div className="grid grid-cols-2 gap-3.5 xl:grid-cols-4">
              <StatCard
                value={
                  status.branch ? `⎇ ${status.branch}` : status.detached ? t("git.detached") : "—"
                }
                label={
                  !isRepo
                    ? status.errorKind === "not-repo"
                      ? t("git.notRepo")
                      : t("git.unavailable")
                    : status.upstream
                      ? L(
                          `当前分支 · 跟踪 ${status.upstream}`,
                          `Current branch · tracking ${status.upstream}`,
                        )
                      : L("当前分支 · 未跟踪远端", "Current branch · no upstream")
                }
              />
              <StatCard
                value={syncValue}
                accent={
                  isRepo && Boolean(status.upstream) && status.ahead === 0 && status.behind === 0
                }
                label={
                  !isRepo
                    ? "—"
                    : status.upstream
                      ? L(
                          `领先 ${status.ahead} · 落后 ${status.behind} · 按本地远端引用计，拉取前先获取`,
                          `${status.ahead} ahead · ${status.behind} behind · from local remote refs; fetch first`,
                        )
                      : status.remotes.length > 0
                        ? L(
                            "有远端但未设上游，推送时可建立",
                            "Remote exists; push can set upstream",
                          )
                        : t("git.noRemote")
                }
              />
              <StatCard
                value={isRepo ? L(`${working.length} 处变更`, `${working.length} changed`) : "—"}
                label={L(
                  `${planned.length} 处 Jin 计划未落盘 · ${working.length} 处工作区未提交`,
                  `${planned.length} Jin-planned, not landed · ${working.length} uncommitted in tree`,
                )}
              />
              <StatCard
                value={current ? ordinalLabel(current.ordinal) : "—"}
                label={
                  current
                    ? L(
                        `当前架构版本 · ${current.status === "implemented" || current.status === "verified" ? "已落盘" : "待实现"}${status.clean ? " · 工作区干净" : " · 有未提交变更"}`,
                        `Current architecture · ${current.status === "implemented" || current.status === "verified" ? "landed" : "pending"}${status.clean ? " · tree clean" : " · uncommitted changes"}`,
                      )
                    : L("尚无架构版本", "No architecture version yet")
                }
              />
            </div>

            {!isRepo ? (
              <div className="glass mt-3.5 rounded-xl px-5 py-6 text-center">
                <CircleAlert size={18} className="mx-auto text-[var(--warning)]" />
                <div className="mt-2 text-[13.5px] font-semibold">
                  {status.errorKind === "not-repo" ? t("git.notRepo") : t("git.unavailable")}
                </div>
                <div className="mx-auto mt-1 max-w-[520px] text-[12px] leading-relaxed text-[var(--faint)]">
                  {status.errorKind === "not-repo" ? t("git.notRepoHint") : null}
                  {status.message ? (
                    <span className="mt-1 block font-mono-ui break-words">{status.message}</span>
                  ) : null}
                </div>
                {status.errorKind === "not-repo" ? (
                  <button
                    className="btn btn-primary mt-3 h-8 px-3"
                    disabled={Boolean(action)}
                    onClick={() => void initGit()}
                  >
                    {t("git.init")}
                  </button>
                ) : null}
              </div>
            ) : null}

            {conflicted.length > 0 ? (
              <div className="mt-3.5 flex items-start gap-2 rounded-xl border border-[var(--danger)]/30 bg-[var(--danger)]/[0.06] px-3.5 py-2.5 text-[12.5px] text-[var(--danger)]">
                <CircleAlert size={14} className="mt-0.5 shrink-0" />
                <span>
                  {L(
                    `${conflicted.length} 个文件处于冲突状态。Jin 不替你解冲突：先在编辑器里解决，再回来暂存。冲突文件不会进入「准备提交」。`,
                    `${conflicted.length} file(s) in conflict. Jin will not resolve them for you: fix them in your editor, then stage. Conflicted files are excluded from prepare-commit.`,
                  )}
                </span>
              </div>
            ) : null}

            <div className="mt-3.5 grid gap-3.5 xl:grid-cols-[1.15fr_1fr]">
              <div className="flex min-w-0 flex-col gap-3.5">
                <section
                  className="glass rounded-xl px-4 py-3.5"
                  style={{ borderColor: "color-mix(in srgb, var(--accent) 35%, var(--border))" }}
                >
                  <CardTitle tone="var(--accent)">
                    {L(
                      "Jin 计划 · 未落盘（验收通过才写入仓库）",
                      "Jin plan · not landed (written only after acceptance)",
                    )}
                  </CardTitle>
                  {planned.length === 0 ? (
                    <p className="mt-2.5 text-[12.5px] leading-relaxed text-[var(--muted)]">
                      {L(
                        "当前没有待审或待实现的 Jin 计划。提需求并批准后，计划覆盖的文件会出现在这里，落盘前仓库文件不会被 Jin 改动。",
                        "No Jin plan is awaiting review or implementation. After you approve a request, the files it covers appear here; Jin does not touch repo files before landing.",
                      )}
                    </p>
                  ) : (
                    <div className="mt-1.5">
                      {planned.map((file) => (
                        <div
                          key={file.repoPath}
                          className="flex items-center gap-2.5 border-b border-dashed border-[var(--border)] py-2 last:border-0"
                        >
                          <span className="chip chip-accent shrink-0">
                            {ordinalLabel(file.ordinal)}
                          </span>
                          <span
                            className="min-w-0 flex-1 truncate font-mono-ui text-[12px] text-[var(--text)]"
                            title={file.repoPath}
                          >
                            {file.path}
                          </span>
                          {file.drifted ? (
                            <span className="chip chip-danger shrink-0">
                              {L("已被手改", "Hand-edited")}
                            </span>
                          ) : null}
                          <span
                            className="max-w-[180px] shrink-0 truncate text-[11.5px] text-[var(--faint)]"
                            title={file.title}
                          >
                            {file.title}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                  <p className="mt-2.5 text-[12px] leading-relaxed text-[var(--muted)]">
                    {L(
                      "口径：这里列的是计划白名单与待实现版本的任务文件——Jin 暂存区的实际内容在主进程内存里，界面拿不到，所以不冒充暂存清单。验收通过、成为新架构版本时才落盘；放弃任务就直接丢弃。",
                      "Scope note: this lists the plan whitelist and pending-version task files. Jin's actual staged edits live in main-process memory and are not exposed to the UI, so this does not pretend to be the staging list. Files land only when acceptance passes; abandoning the task discards them.",
                    )}
                  </p>
                </section>

                <section
                  className="glass rounded-xl px-4 py-3.5"
                  style={{ borderColor: "color-mix(in srgb, var(--warning) 35%, var(--border))" }}
                >
                  <div className="flex items-center gap-2">
                    <CardTitle tone="var(--warning)">
                      {L(
                        "工作区未提交修改（Jin 不碰）",
                        "Uncommitted working-tree changes (Jin won't touch)",
                      )}
                    </CardTitle>
                    {isRepo && working.length > 0 ? (
                      <span className="ml-auto flex shrink-0 gap-1.5">
                        <button
                          className="btn h-7 px-2 text-[11px]"
                          onClick={() => void stageGit()}
                          disabled={gitBusy || conflicted.length > 0}
                          title={
                            conflicted.length > 0
                              ? L(
                                  "有冲突文件时不能全部暂存",
                                  "Resolve conflicts before staging all",
                                )
                              : undefined
                          }
                        >
                          {t("git.stageAll")}
                        </button>
                        <button
                          className="btn h-7 px-2 text-[11px]"
                          onClick={() => void unstageGit()}
                          disabled={gitBusy || !working.some((row) => row.staged)}
                        >
                          {t("git.unstageAll")}
                        </button>
                      </span>
                    ) : null}
                  </div>
                  {!isRepo ? (
                    <p className="mt-2.5 text-[12.5px] text-[var(--muted)]">
                      {status.errorKind === "not-repo" ? t("git.notRepo") : t("git.unavailable")}
                    </p>
                  ) : working.length === 0 ? (
                    <p className="mt-2.5 flex items-center gap-1.5 text-[12.5px] text-[var(--muted)]">
                      <Check size={13} className="text-[var(--success)]" />
                      {t("git.clean")} · {t("git.cleanHint")}
                    </p>
                  ) : (
                    <div className="mt-1.5">
                      {working.map((row) => (
                        <div
                          key={row.path}
                          className="group flex items-center gap-2.5 border-b border-dashed border-[var(--border)] py-2 last:border-0"
                        >
                          <span
                            className={`w-[16px] shrink-0 text-center font-mono-ui text-[11px] font-bold ${statusTone(row.status)}`}
                          >
                            {row.untracked ? "U" : row.status}
                          </span>
                          <span
                            className="min-w-0 flex-1 truncate font-mono-ui text-[12px] text-[var(--text)]"
                            title={row.path}
                          >
                            {row.path}
                          </span>
                          {row.conflicted ? (
                            <span className="chip chip-danger shrink-0">{t("git.conflicted")}</span>
                          ) : row.overlapsPlan ? (
                            <span className="chip chip-warning shrink-0">
                              {L("与 Jin 计划重叠", "Overlaps Jin plan")}
                            </span>
                          ) : null}
                          <span className="shrink-0 text-[11.5px] text-[var(--faint)]">
                            {row.conflicted
                              ? L("先解冲突", "Resolve first")
                              : row.untracked
                                ? t("git.untracked")
                                : row.staged && row.unstaged
                                  ? L("已暂存+又改动", "Staged + modified")
                                  : row.staged
                                    ? t("git.staged")
                                    : t("git.unstaged")}
                          </span>
                          {!row.conflicted ? (
                            <button
                              className="btn h-7 shrink-0 px-2 text-[11px] opacity-0 transition-opacity group-hover:opacity-100 focus:opacity-100"
                              onClick={() =>
                                void (row.staged && !row.unstaged
                                  ? unstageGit([row.path])
                                  : stageGit([row.path]))
                              }
                              disabled={gitBusy}
                            >
                              {row.staged && !row.unstaged ? t("git.unstage") : t("git.stage")}
                            </button>
                          ) : null}
                        </div>
                      ))}
                    </div>
                  )}
                  <p className="mt-2.5 text-[12px] leading-relaxed text-[var(--muted)]">
                    {L(
                      "口径：git 只能看到工作区变了，看不到是谁改的——你手改的、和 Jin 已落盘但还没提交的，都在这一卡里，界面无法区分作者。Jin 的白名单只覆盖批准过的文件：你的修改不会被覆盖、不会被顺手提交；「准备提交」默认只勾已暂存的文件，其余逐项由你勾。工作区 diff 暂无后端接口，这里不放假按钮；提交的 diff 可在右侧点开看。",
                      "Scope note: git sees that the tree changed, not who changed it — your hand edits and Jin's landed-but-uncommitted files share this card and cannot be told apart here. Jin's whitelist covers only approved files: your edits are never overwritten or swept into a commit; prepare-commit defaults to already-staged files only. There is no working-tree diff endpoint yet, so no fake button; commit diffs open on the right.",
                    )}
                  </p>
                </section>
              </div>

              <section className="glass min-w-0 rounded-xl px-4 py-3.5">
                <div className="flex items-center gap-2">
                  <CardTitle>
                    {L("最近提交 ↔ WAL 架构版本对照", "Recent commits ↔ WAL versions")}
                  </CardTitle>
                  {commits.length >= 30 ? (
                    <button
                      className="btn ml-auto h-7 shrink-0 px-2 text-[11px]"
                      onClick={() => void loadGitHistory(100)}
                      disabled={gitBusy}
                    >
                      <History size={11} />
                      {L("加载更多", "Load more")}
                    </button>
                  ) : null}
                </div>
                {!isRepo ? (
                  <p className="mt-2.5 text-[12.5px] text-[var(--muted)]">
                    {status.errorKind === "not-repo" ? t("git.notRepo") : t("git.unavailable")}
                  </p>
                ) : detailHash ? (
                  <div className="mt-2.5">
                    <GitCommitDetailView />
                  </div>
                ) : commitRows.length === 0 ? (
                  <p className="mt-2.5 text-[12.5px] text-[var(--muted)]">{t("git.noHistory")}</p>
                ) : (
                  <div className="mt-1">
                    {commitRows.map(({ commit, kind, version, versionTitle }) => (
                      <button
                        key={commit.hash}
                        className="flex w-full items-center gap-2.5 border-b border-dashed border-[var(--border)] py-2 text-left last:border-0 hover:bg-[var(--control)]"
                        onClick={() => void selectGitCommit(commit.hash)}
                        title={L("查看提交 diff", "View commit diff")}
                      >
                        <span className="shrink-0 font-mono-ui text-[11.5px] text-[var(--accent)]">
                          {commit.shortHash}
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-[12.5px] font-medium text-[var(--text)]">
                            {commit.subject}
                          </span>
                          <span className="mt-0.5 block truncate text-[11px] text-[var(--faint)]">
                            {formatRelative(commit.date)} · {commit.author}
                            {kind === "base" && version
                              ? L(
                                  ` · ${ordinalLabel(version.ordinal)} 落盘时的 HEAD（基线，不是包含该变更的提交）`,
                                  ` · HEAD when ${ordinalLabel(version.ordinal)} landed (base, not the containing commit)`,
                                )
                              : kind === "docs"
                                ? L(
                                    " · 按标题看是纯文档，未核文件清单",
                                    " · looks docs-only by title; files not checked",
                                  )
                                : ""}
                          </span>
                        </span>
                        {kind === "marker" || kind === "title" ? (
                          <span className="chip chip-accent shrink-0" title={versionTitle}>
                            {L(
                              `架构 ${ordinalLabel(version?.ordinal)}`,
                              `Arch ${ordinalLabel(version?.ordinal)}`,
                            )}
                          </span>
                        ) : kind === "base" ? (
                          <span className="chip shrink-0">
                            {L(
                              `${ordinalLabel(version?.ordinal)} 基线`,
                              `${ordinalLabel(version?.ordinal)} base`,
                            )}
                          </span>
                        ) : kind === "docs" ? (
                          <span className="chip shrink-0">{L("无架构变更", "No arch change")}</span>
                        ) : (
                          <span className="chip shrink-0">{L("未关联 WAL", "No WAL link")}</span>
                        )}
                      </button>
                    ))}
                  </div>
                )}
                {unmatched.length > 0 ? (
                  <div className="mt-3 border-t border-[var(--border)] pt-2.5">
                    <div className="text-[11.5px] font-semibold text-[var(--muted)]">
                      {L("WAL 版本尚未对应到提交", "WAL versions with no matching commit yet")}
                    </div>
                    {unmatched.map(({ version, title, baseCommit, landedAt }) => (
                      <div
                        key={version.id}
                        className="flex items-center gap-2.5 py-1.5 text-[12px]"
                      >
                        <span className="chip chip-warning shrink-0">
                          {ordinalLabel(version.ordinal)}
                        </span>
                        <span className="min-w-0 flex-1 truncate text-[var(--muted)]" title={title}>
                          {title || L("（无标题）", "(untitled)")}
                        </span>
                        <span className="shrink-0 text-[11px] text-[var(--faint)]">
                          {L(
                            `${formatRelative(landedAt)} 落盘 · 基线 ${baseCommit}`,
                            `landed ${formatRelative(landedAt)} · base ${baseCommit}`,
                          )}
                        </span>
                      </div>
                    ))}
                    <p className="mt-1 text-[11.5px] leading-relaxed text-[var(--faint)]">
                      {L(
                        "这些版本可能还没提交，或提交不在最近列表里、标题里也没有版本号。「准备提交」的草稿会自动带 [Jin vN] 标记，之后就能对上号。",
                        "These may be uncommitted, outside the recent list, or committed without a version marker. The prepare-commit draft adds a [Jin vN] marker so future commits link up.",
                      )}
                    </p>
                  </div>
                ) : null}
                <p className="mt-2.5 text-[12px] leading-relaxed text-[var(--faint)]">
                  {L(
                    "匹配口径：提交标题里的 [Jin vN] 标记优先，其次意图标题；落盘记录里的哈希只是落盘时的 HEAD，只作基线标注。对不上的如实标「未关联」，不硬凑。",
                    "Matching: [Jin vN] marker in the subject first, then intent title; the hash in a landing record is only HEAD at landing time and is shown as a base. Unmatched commits are labelled as such, never force-fit.",
                  )}
                </p>
              </section>
            </div>

            <div className="mt-3.5 grid gap-3.5 lg:grid-cols-3">
              <section className="glass rounded-xl px-4 py-3.5">
                <CardTitle>{L("撤销上一步", "Undo last step")}</CardTitle>
                <p className="mt-2 text-[12.5px] leading-relaxed text-[var(--muted)]">
                  {L(
                    "把工作区恢复到最近一次 Jin 实现开始前的检查点，不移动 HEAD。检查点保存在 .jin/cache/checkpoints.json，重启后仍可撤销（过期、超量或文件损坏时会被丢弃并提示）；没有可用检查点时不会回滚代码，界面会如实提示。WAL 历史不会被抹掉。",
                    "Restores the working tree to the checkpoint taken before the latest Jin implementation; HEAD does not move. Checkpoints persist in .jin/cache/checkpoints.json and survive restarts (expired, over-limit, or corrupt entries are discarded with a notice); with no usable checkpoint nothing rolls back and the UI says so. WAL history is never erased.",
                  )}
                </p>
                {undoConfirm ? (
                  <div className="mt-3 rounded-lg border border-[var(--danger)]/30 bg-[var(--danger)]/[0.06] px-3 py-2.5">
                    <p className="text-[12px] leading-relaxed text-[var(--muted)]">
                      {L(
                        "确认撤销？检查点之后对工作区的改动（包括你手改的）可能被覆盖，且不可恢复。",
                        "Undo now? Working-tree changes made after the checkpoint, including your own edits, may be overwritten. This cannot be undone.",
                      )}
                    </p>
                    <div className="mt-2 flex gap-1.5">
                      <button
                        className="btn btn-danger h-8"
                        onClick={() => {
                          setUndoConfirm(false);
                          void undoImplementation(latestLanded?.id);
                        }}
                        disabled={undoBlocked !== null || !latestLanded}
                      >
                        <Undo2 size={12} />
                        {L("确认撤销", "Confirm undo")}
                      </button>
                      <button className="btn h-8" onClick={() => setUndoConfirm(false)}>
                        {t("common.cancel")}
                      </button>
                    </div>
                  </div>
                ) : (
                  <button
                    className="btn mt-3 h-8"
                    onClick={() => setUndoConfirm(true)}
                    disabled={undoBlocked !== null || !latestLanded}
                    title={
                      undoBlocked === "reviewing"
                        ? t("chat.undoBlockedReview")
                        : undoBlocked === "working"
                          ? t("chat.undoBlockedWorking")
                          : undefined
                    }
                  >
                    <Undo2 size={12} />
                    {latestLanded
                      ? L(
                          `撤销最近一次落盘（${ordinalLabel(latestLanded.ordinal)}）…`,
                          `Undo latest landing (${ordinalLabel(latestLanded.ordinal)})…`,
                        )
                      : L("撤销最近一次落盘…", "Undo latest landing…")}
                  </button>
                )}
                {!latestLanded ? (
                  <p className="mt-2 text-[11.5px] text-[var(--faint)]">
                    {L("尚无已落盘的 Jin 版本可撤销。", "No landed Jin version to undo yet.")}
                  </p>
                ) : undoBlocked ? (
                  <p className="mt-2 text-[11.5px] text-[var(--faint)]">
                    {undoBlocked === "reviewing"
                      ? t("chat.undoBlockedReview")
                      : t("chat.undoBlockedWorking")}
                  </p>
                ) : null}
              </section>

              <section className="glass rounded-xl px-4 py-3.5">
                <CardTitle>{t("git.switchBranch")}</CardTitle>
                <p className="mt-2 text-[12.5px] leading-relaxed text-[var(--muted)]">
                  {L(
                    "有未提交修改时先让你选携带还是 stash，不会带着脏工作区硬切。切分支后架构地图不会自动按分支重扫，需要时手动扫描对齐。",
                    "With uncommitted changes you choose carry or stash first; Jin never force-switches a dirty tree. The architecture map is not rescanned per branch automatically — rescan manually to realign.",
                  )}
                </p>
                <button
                  className="btn mt-3 h-8"
                  onClick={() => {
                    const next = !branchesOpen;
                    setBranchesOpen(next);
                    if (next) void loadGitBranches();
                  }}
                  disabled={!isRepo || gitBusy}
                  aria-expanded={branchesOpen}
                >
                  <GitBranch size={12} />
                  {L("切换分支…", "Switch branch…")}
                </button>
                {branchesOpen && isRepo ? (
                  <div className="mt-3 border-t border-[var(--border)] pt-2.5">
                    <div className="flex items-center gap-1.5">
                      <span className="text-[11px] font-semibold tracking-wide text-[var(--faint)] uppercase">
                        {t("git.branches")}
                      </span>
                      {branchesLoading ? <Spinner size={10} /> : null}
                      <button
                        className="icon-btn ml-auto h-6 w-6"
                        onClick={() => void loadGitBranches()}
                        disabled={branchesLoading}
                        title={t("git.refresh")}
                        aria-label={t("git.refresh")}
                      >
                        <RefreshCw size={10} />
                      </button>
                    </div>
                    <div className="mt-1.5 max-h-[220px] overflow-y-auto">
                      <BranchSection
                        title={t("git.localBranches")}
                        branches={branches?.local ?? []}
                        current={branches?.current ?? status.branch}
                        upstream={status.upstream}
                        busy={gitBusy}
                        onSwitch={(name) => void switchBranch(name)}
                      />
                      <BranchSection
                        title={t("git.remoteBranches")}
                        branches={branches?.remote ?? []}
                        current={branches?.current ?? status.branch}
                        upstream={status.upstream}
                        busy={gitBusy}
                        onSwitch={(name) => void switchBranch(name)}
                      />
                      {!branchesLoading &&
                      (branches?.local.length ?? 0) === 0 &&
                      (branches?.remote.length ?? 0) === 0 ? (
                        <div className="px-1 py-2 text-[11px] text-[var(--faint)]">
                          {t("git.noBranches")}
                        </div>
                      ) : null}
                    </div>
                    <div className="mt-2 border-t border-[var(--border)] pt-2.5">
                      <label className="label" htmlFor="git-page-new-branch">
                        {t("git.newBranch")}
                      </label>
                      <div className="flex gap-1.5">
                        <input
                          id="git-page-new-branch"
                          className="field h-8 min-w-0 flex-1 font-mono-ui text-[11.5px]"
                          value={newBranch}
                          disabled={gitBusy}
                          onChange={(event) => setNewBranch(event.target.value)}
                          placeholder={t("git.newBranchPlaceholder")}
                        />
                        <button
                          className="btn btn-primary h-8 shrink-0 text-[11px]"
                          onClick={() => void switchBranch(newBranch.trim(), true)}
                          disabled={!isValidBranchName(newBranch) || gitBusy}
                        >
                          <Plus size={11} />
                          {t("git.createBranch")}
                        </button>
                      </div>
                      {newBranch.trim() && !isValidBranchName(newBranch) ? (
                        <div className="mt-1 text-[11px] text-[var(--danger)]">
                          {t("git.branchInvalid")}
                        </div>
                      ) : null}
                    </div>
                  </div>
                ) : null}
              </section>

              <section className="glass rounded-xl px-4 py-3.5">
                <CardTitle>{L("拉取远端", "Pull remote")}</CardTitle>
                <p className="mt-2 text-[12.5px] leading-relaxed text-[var(--muted)]">
                  {L(
                    "只做快进拉取（--ff-only）；需要合并时会停下来让你决定，Jin 不替你解冲突、不替你合并。领先/落后按本地远端引用计，先「获取」再判断。",
                    "Fast-forward only (--ff-only); if a merge would be needed it stops for you to decide — Jin does not resolve conflicts or merge for you. Ahead/behind come from local remote refs; fetch before judging.",
                  )}
                </p>
                <div className="mt-3 flex flex-wrap gap-1.5">
                  <button
                    className="btn h-8"
                    onClick={() => void fetchGit()}
                    disabled={gitBusy || !isRepo || status.remotes.length === 0}
                  >
                    <RefreshCw
                      size={12}
                      className={action === t("git.fetch") ? "animate-spin" : ""}
                    />
                    {t("git.fetch")}
                  </button>
                  <button
                    className="btn h-8"
                    onClick={() => void pullGit()}
                    disabled={gitBusy || !status.upstream}
                  >
                    <ArrowDownToLine size={12} />
                    {status.upstream
                      ? L(`拉取 ${status.upstream}`, `Pull ${status.upstream}`)
                      : t("git.pull")}
                  </button>
                </div>
                {!status.upstream ? (
                  <p className="mt-2 text-[11.5px] text-[var(--faint)]">
                    {status.remotes.length === 0 ? t("git.noRemote") : t("git.noUpstream")}
                  </p>
                ) : null}
              </section>
            </div>

            {prepareOpen ? (
              <section className="glass mt-3.5 rounded-xl px-4 py-3.5">
                <div className="flex items-center gap-2">
                  <CardTitle>
                    {L("准备提交 · 逐项确认", "Prepare commit · confirm each item")}
                  </CardTitle>
                  <span className="chip ml-auto shrink-0">
                    {L(
                      `已选 ${selectedRows.length} / ${working.length}`,
                      `${selectedRows.length} / ${working.length} selected`,
                    )}
                  </span>
                </div>
                {working.length === 0 ? (
                  <p className="mt-2.5 text-[12.5px] text-[var(--muted)]">{t("git.clean")}</p>
                ) : (
                  <div className="mt-2 grid gap-x-6 lg:grid-cols-2">
                    {working.map((row) => (
                      <label
                        key={row.path}
                        className={`flex items-center gap-2.5 border-b border-dashed border-[var(--border)] py-2 ${
                          row.conflicted ? "opacity-50" : "cursor-pointer"
                        }`}
                      >
                        <input
                          type="checkbox"
                          checked={selected.has(row.path) && !row.conflicted}
                          disabled={row.conflicted || gitBusy}
                          onChange={() => toggleSelected(row.path)}
                        />
                        <span
                          className={`w-[16px] shrink-0 text-center font-mono-ui text-[11px] font-bold ${statusTone(row.status)}`}
                        >
                          {row.untracked ? "U" : row.status}
                        </span>
                        <span
                          className="min-w-0 flex-1 truncate font-mono-ui text-[12px] text-[var(--text)]"
                          title={row.path}
                        >
                          {row.path}
                        </span>
                        <span className="shrink-0 text-[11px] text-[var(--faint)]">
                          {row.conflicted
                            ? L("冲突，不可选", "Conflicted")
                            : row.overlapsPlan
                              ? L("与 Jin 计划重叠", "Overlaps plan")
                              : row.staged
                                ? t("git.staged")
                                : row.untracked
                                  ? t("git.untracked")
                                  : t("git.unstaged")}
                        </span>
                      </label>
                    ))}
                  </div>
                )}
                <div className="mt-3">
                  <label className="label" htmlFor="git-page-commit-message">
                    {t("git.commitMessage")}
                    {L(
                      "（草稿，可改；[Jin vN] 标记让提交与 WAL 对上号）",
                      " (draft, editable; [Jin vN] links the commit to the WAL)",
                    )}
                  </label>
                  <textarea
                    id="git-page-commit-message"
                    className="field min-h-[64px] resize-none text-[12.5px]"
                    value={message}
                    disabled={gitBusy}
                    onChange={(event) => {
                      setMessage(event.target.value);
                      setMessageEdited(true);
                    }}
                    placeholder={t("git.commitPlaceholder")}
                  />
                </div>
                {unselectedStaged.length > 0 || toStage.length > 0 ? (
                  <p className="mt-2 text-[12px] leading-relaxed text-[var(--warning)]">
                    {L(
                      `确认后会先调整暂存区与勾选一致：${toStage.length} 个文件加入暂存、${unselectedStaged.length} 个已暂存但未勾选的文件移出暂存（文件内容不动），然后才提交。`,
                      `On confirm, the index is first aligned with your checks: ${toStage.length} file(s) staged, ${unselectedStaged.length} staged-but-unchecked file(s) unstaged (contents untouched), then the commit runs.`,
                    )}
                  </p>
                ) : null}
                <div className="mt-3 flex flex-wrap items-center gap-2">
                  <button
                    className="btn btn-primary h-9 px-4"
                    onClick={() => void confirmCommit()}
                    disabled={gitBusy || selectedRows.length === 0 || !message.trim()}
                  >
                    {committing ? <Spinner size={12} /> : <GitCommitHorizontal size={13} />}
                    {L(
                      `确认提交这 ${selectedRows.length} 个文件`,
                      `Commit these ${selectedRows.length} file(s)`,
                    )}
                  </button>
                  <button
                    className="btn h-9"
                    onClick={() => {
                      setMessage(draftCommitMessage(snapshot, [...selected], prefix));
                      setMessageEdited(false);
                    }}
                    disabled={gitBusy || selectedRows.length === 0}
                  >
                    <RotateCcw size={12} />
                    {L("重新生成草稿", "Regenerate draft")}
                  </button>
                  <button
                    className="btn h-9"
                    onClick={() => setPrepareOpen(false)}
                    disabled={gitBusy}
                  >
                    {t("common.cancel")}
                  </button>
                  <span className="text-[11.5px] text-[var(--faint)]">
                    {L("提交后不会自动推送。", "Nothing is pushed automatically after committing.")}
                  </span>
                </div>
              </section>
            ) : null}

            <div className="glass mt-3.5 flex flex-wrap items-center gap-3 rounded-xl px-4 py-3.5">
              <button
                className="btn btn-primary h-10 px-5 text-[13px]"
                onClick={openPrepare}
                disabled={!isRepo || gitBusy || working.length === 0}
              >
                <GitCommitHorizontal size={14} />
                {L("准备提交…", "Prepare commit…")}
              </button>
              {pushConfirm ? (
                <span className="flex flex-wrap items-center gap-2">
                  <span className="text-[12.5px] text-[var(--muted)]">
                    {status.upstream
                      ? L(
                          `把 ${status.branch ?? ""} 推送到 ${status.upstream}（领先 ${status.ahead}）？`,
                          `Push ${status.branch ?? ""} to ${status.upstream} (${status.ahead} ahead)?`,
                        )
                      : L(
                          `把 ${status.branch ?? ""} 推送到 ${status.remotes.includes("origin") ? "origin" : (status.remotes[0] ?? "")} 并设为上游？`,
                          `Push ${status.branch ?? ""} to ${status.remotes.includes("origin") ? "origin" : (status.remotes[0] ?? "")} and set upstream?`,
                        )}
                  </span>
                  <button
                    className="btn btn-primary h-9"
                    onClick={() => {
                      setPushConfirm(false);
                      void pushGit();
                    }}
                    disabled={gitBusy}
                  >
                    <ArrowUpFromLine size={12} />
                    {L("确认推送", "Confirm push")}
                  </button>
                  <button className="btn h-9" onClick={() => setPushConfirm(false)}>
                    {t("common.cancel")}
                  </button>
                </span>
              ) : (
                <button
                  className="btn h-10 px-4 text-[13px]"
                  onClick={() => setPushConfirm(true)}
                  disabled={
                    gitBusy ||
                    !isRepo ||
                    !status.branch ||
                    status.detached ||
                    status.remotes.length === 0
                  }
                  title={
                    status.detached
                      ? t("git.detached")
                      : status.remotes.length === 0
                        ? t("git.noRemote")
                        : undefined
                  }
                >
                  <ArrowUpFromLine size={13} />
                  {L("推送…", "Push…")}
                </button>
              )}
              <p className="min-w-[260px] flex-1 text-[12.5px] leading-relaxed text-[var(--muted)]">
                <b className="text-[var(--text)]">
                  {L(
                    "Jin 不自动 commit、不自动 push。",
                    "Jin never commits or pushes automatically.",
                  )}
                </b>
                {L(
                  "「准备提交」只生成提交信息草稿并列出将包含的文件，你逐项确认后才执行；推送是另一个单独确认。",
                  " Prepare-commit only drafts the message and lists the files; it runs after your per-item confirmation. Pushing is a separate confirmation.",
                )}
              </p>
              {gitBusy ? (
                <span className="flex shrink-0 items-center gap-1.5 text-[11.5px] text-[var(--faint)]">
                  <Spinner size={11} /> {t("git.working")} {action ?? ""}
                </span>
              ) : null}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
