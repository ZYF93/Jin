/**
 * PR / issue import core service (item 8).
 *
 * Turns a GitHub issue or pull request reference into a Jin intent draft:
 * title, goal, tasks and acceptance criteria extracted from the body
 * (markdown checklists become acceptance items), plus — for PRs — the
 * changed-file list that bounds the implementation scope.
 *
 * Core only: no UI/IPC wiring yet, and no token storage. The fetcher is
 * injectable (tests never hit the network); the default fetcher talks to
 * the public GitHub REST API and accepts an optional caller-supplied token
 * for private repos / rate limits, which is used for the request and never
 * persisted here.
 */

export interface IssueRef {
  owner: string;
  repo: string;
  number: number;
  kind: "issue" | "pull";
}

export class ImportRefError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ImportRefError";
  }
}

const OWNER_REPO = /^[A-Za-z0-9_.-]+$/;

/**
 * Parse the reference forms users actually paste:
 * - `https://github.com/owner/repo/issues/12` / `.../pull/34`
 * - `owner/repo#12`, `owner/repo/issues/12`, `owner/repo/pull/34`
 * A bare `#12` is rejected: without owner/repo it cannot be resolved here.
 */
export function parseIssueRef(input: string): IssueRef {
  const text = input.trim();
  const url = /^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/(issues|pull)\/(\d+)(?:[/?#].*)?$/.exec(
    text,
  );
  if (url) {
    return checkedRef(url[1], url[2], Number(url[4]), url[3] === "pull" ? "pull" : "issue");
  }
  const path = /^([^/\s]+)\/([^/\s#]+)\/(issues|pull)\/(\d+)$/.exec(text);
  if (path) {
    return checkedRef(path[1], path[2], Number(path[4]), path[3] === "pull" ? "pull" : "issue");
  }
  const hash = /^([^/\s]+)\/([^/\s#]+)#(\d+)$/.exec(text);
  if (hash) {
    // `#n` alone does not say issue vs PR; GitHub resolves both through the
    // issues endpoint, and the payload's `pull_request` field disambiguates.
    return checkedRef(hash[1], hash[2], Number(hash[3]), "issue");
  }
  throw new ImportRefError(
    `Cannot parse issue/PR reference: ${input}. Use a github.com URL or owner/repo#number.`,
  );
}

function checkedRef(owner: string, repo: string, number: number, kind: IssueRef["kind"]): IssueRef {
  const cleanRepo = repo.replace(/\.git$/, "");
  if (!OWNER_REPO.test(owner) || !OWNER_REPO.test(cleanRepo)) {
    throw new ImportRefError(`Invalid owner/repo in reference: ${owner}/${repo}`);
  }
  if (!Number.isInteger(number) || number <= 0) {
    throw new ImportRefError(`Invalid issue/PR number: ${number}`);
  }
  return { owner, repo: cleanRepo, number, kind };
}

export interface ImportedWorkItem {
  ref: IssueRef;
  title: string;
  body: string;
  state: string;
  labels: string[];
  author: string;
  url: string;
  /** Unchecked markdown checklist items — the acceptance seed. */
  acceptance: string[];
  /** Checked checklist items — already-done context, kept for the goal. */
  completedChecklist: string[];
  /** PR only: head/base branches and changed files (scope bound). */
  pull?: {
    headBranch: string;
    baseBranch: string;
    changedFiles: string[];
    draft: boolean;
    merged: boolean;
  };
}

/** Extract markdown checklist items, split by checked state. */
export function extractChecklist(body: string): {
  open: string[];
  done: string[];
} {
  const open: string[] = [];
  const done: string[] = [];
  for (const line of body.split("\n")) {
    const match = /^\s*[-*]\s+\[( |x|X)\]\s+(.+?)\s*$/.exec(line);
    if (!match) continue;
    const text = match[2].replace(/\s+/g, " ").trim();
    if (!text) continue;
    (match[1] === " " ? open : done).push(text);
  }
  return { open, done };
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** Normalize a GitHub issue/PR payload (issues endpoint shape). */
export function normalizeIssuePayload(
  ref: IssueRef,
  payload: unknown,
  changedFiles: readonly string[] = [],
): ImportedWorkItem {
  const record = asRecord(payload);
  const title = asString(record.title).trim();
  if (!title) throw new ImportRefError("GitHub payload has no title; cannot import.");
  const body = asString(record.body);
  const checklist = extractChecklist(body);
  const labels = Array.isArray(record.labels)
    ? record.labels
        .map((label) => (typeof label === "string" ? label : asString(asRecord(label).name)))
        .filter(Boolean)
    : [];
  const isPull = ref.kind === "pull" || record.pull_request !== undefined;
  const head = asRecord(record.head);
  const base = asRecord(record.base);
  return {
    ref: { ...ref, kind: isPull ? "pull" : "issue" },
    title,
    body,
    state: asString(record.state) || "open",
    labels,
    author: asString(asRecord(record.user).login),
    url:
      asString(record.html_url) ||
      `https://github.com/${ref.owner}/${ref.repo}/${isPull ? "pull" : "issues"}/${ref.number}`,
    acceptance: checklist.open,
    completedChecklist: checklist.done,
    ...(isPull
      ? {
          pull: {
            headBranch: asString(head.ref),
            baseBranch: asString(base.ref),
            changedFiles: [...changedFiles],
            draft: record.draft === true,
            merged: record.merged === true || record.merged_at != null,
          },
        }
      : {}),
  };
}

export interface IntentDraft {
  title: string;
  goal: string;
  tasks: Array<{ title: string; acceptance: string[]; files?: string[] }>;
  acceptance: string[];
  /** Provenance line for the proposal, e.g. `Imported from owner/repo#12`. */
  source: string;
}

const MAX_BODY_CHARS = 8_000;

/**
 * Convert an imported item into an intent draft the planner can consume.
 * Checklist items become acceptance criteria verbatim — they are the
 * reporter's own definition of done, not something to paraphrase away.
 * A PR's changed files bound the single task's scope.
 */
export function intentDraftFromImport(item: ImportedWorkItem): IntentDraft {
  const source = `Imported from ${item.ref.owner}/${item.ref.repo}#${item.ref.number} (${item.url})`;
  const body = item.body.trim().slice(0, MAX_BODY_CHARS);
  const goalParts = [source, body].filter(Boolean);
  if (item.labels.length > 0) goalParts.push(`Labels: ${item.labels.join(", ")}`);
  if (item.completedChecklist.length > 0) {
    goalParts.push(
      `Already checked off upstream:\n${item.completedChecklist.map((text) => `- ${text}`).join("\n")}`,
    );
  }
  const acceptance =
    item.acceptance.length > 0 ? item.acceptance : [`${item.title} is implemented and verified`];
  return {
    title: item.title,
    goal: goalParts.join("\n\n"),
    tasks: [
      {
        title: item.title,
        acceptance,
        ...(item.pull && item.pull.changedFiles.length > 0
          ? { files: item.pull.changedFiles }
          : {}),
      },
    ],
    acceptance,
    source,
  };
}

export type ImportFetcher = (
  url: string,
  headers: Record<string, string>,
) => Promise<{ status: number; json: unknown }>;

export const defaultImportFetcher: ImportFetcher = async (url, headers) => {
  const response = await fetch(url, { headers });
  let json: unknown = null;
  try {
    json = await response.json();
  } catch {
    json = null;
  }
  return { status: response.status, json };
};

export interface ImportOptions {
  fetcher?: ImportFetcher;
  /** Optional GitHub token for private repos; used once, never stored. */
  token?: string;
  /** API base override (GitHub Enterprise). Defaults to api.github.com. */
  apiBase?: string;
}

/**
 * Fetch and normalize one issue/PR. PRs also fetch the changed-file list
 * (first 100 files; scope bounding, not a full diff). HTTP failures are
 * explicit errors with the status — an import must never silently degrade
 * to an empty intent.
 */
export async function importWorkItem(
  input: string | IssueRef,
  options: ImportOptions = {},
): Promise<ImportedWorkItem> {
  const ref = typeof input === "string" ? parseIssueRef(input) : input;
  const fetcher = options.fetcher ?? defaultImportFetcher;
  const apiBase = (options.apiBase ?? "https://api.github.com").replace(/\/$/, "");
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
  };
  const endpoint =
    ref.kind === "pull"
      ? `${apiBase}/repos/${ref.owner}/${ref.repo}/pulls/${ref.number}`
      : `${apiBase}/repos/${ref.owner}/${ref.repo}/issues/${ref.number}`;
  const response = await fetcher(endpoint, headers);
  if (response.status === 404) {
    throw new ImportRefError(
      `${ref.owner}/${ref.repo}#${ref.number} not found (private repo needs a token).`,
    );
  }
  if (response.status !== 200) {
    throw new ImportRefError(
      `GitHub import failed with HTTP ${response.status} for ${ref.owner}/${ref.repo}#${ref.number}.`,
    );
  }
  const record = asRecord(response.json);
  const isPull = ref.kind === "pull" || record.pull_request !== undefined;
  let changedFiles: string[] = [];
  if (isPull) {
    const files = await fetcher(
      `${apiBase}/repos/${ref.owner}/${ref.repo}/pulls/${ref.number}/files?per_page=100`,
      headers,
    );
    if (files.status === 200 && Array.isArray(files.json)) {
      changedFiles = files.json.map((file) => asString(asRecord(file).filename)).filter(Boolean);
    }
  }
  return normalizeIssuePayload(ref, response.json, changedFiles);
}
