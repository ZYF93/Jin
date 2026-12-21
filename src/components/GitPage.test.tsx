import { describe, expect, it, vi } from "vite-plus/test";

// The pure helpers live beside the component, whose import chain reaches
// useJin (touches `window` at store creation). These tests never render,
// so a stub store is enough.
vi.mock("../state/useJin", () => ({ useJin: () => null }));
import type { ArchSnapshot, VersionState } from "../../shared/arch/types";
import type { GitCommit, GitStatus, ProposalView } from "../../shared/ipc";
import {
  classifyWorkingChanges,
  collectJinPlannedFiles,
  currentVersion,
  draftCommitMessage,
  matchCommitsToVersions,
  projectRepoPrefix,
} from "./GitPage";

function version(partial: Partial<VersionState> & { id: string }): VersionState {
  return {
    intentId: `intent-${partial.id}`,
    status: "verified",
    ordinal: null,
    ops: [],
    touches: [],
    decisions: [],
    implementations: [],
    baseHash: null,
    targetHash: null,
    diffHash: null,
    createdAt: "2026-12-19T09:00:00.000Z",
    updatedAt: "2026-12-19T09:00:00.000Z",
    ...partial,
  };
}

function snapshotWith(versions: VersionState[]): ArchSnapshot {
  const snapshot: ArchSnapshot = {
    schemaVersion: 1,
    nodes: {},
    edges: {},
    intents: {},
    touches: {},
    versions: {},
    decisions: {},
    implementations: {},
    lastRecordId: null,
    recordCount: 0,
  };
  for (const entry of versions) {
    snapshot.versions[entry.id] = entry;
    snapshot.intents[entry.intentId] = {
      id: entry.intentId,
      versionId: entry.id,
      title: `Title ${entry.id}`,
      goal: "",
      tasks: [
        {
          id: `task-${entry.id}`,
          title: "task",
          status: "done",
          dependsOn: [],
          acceptance: [],
          files: [`src/${entry.id}.ts`],
        },
      ],
      nodeIntents: [],
      author: { id: "user", kind: "user", name: "User" },
      createdAt: entry.createdAt,
    };
    for (const implId of entry.implementations) {
      snapshot.implementations[implId] = {
        id: implId,
        versionId: entry.id,
        gitCommit: "base123",
        files: [`src/${entry.id}.ts`],
        checks: [],
        conformance: [],
        actor: { id: "agent", kind: "agent", name: "Jin" },
        createdAt: "2026-12-19T10:00:00.000Z",
      };
    }
  }
  return snapshot;
}

function commit(partial: Partial<GitCommit> & { subject: string }): GitCommit {
  return {
    hash: "abcdef1234567890",
    shortHash: "abcdef1",
    author: "User",
    email: "user@example.com",
    date: "2026-12-19T12:00:00.000Z",
    refs: [],
    ...partial,
  };
}

function statusWith(partial: Partial<GitStatus>): GitStatus {
  return {
    isRepo: true,
    errorKind: null,
    root: "/repo",
    branch: "main",
    detached: false,
    upstream: "origin/main",
    ahead: 0,
    behind: 0,
    clean: false,
    staged: [],
    unstaged: [],
    untracked: [],
    conflicted: [],
    remotes: ["origin"],
    message: null,
    ...partial,
  };
}

describe("projectRepoPrefix", () => {
  it("is empty when the project is the repo root", () => {
    expect(projectRepoPrefix("/repo", "/repo")).toBe("");
    expect(projectRepoPrefix("/repo/", "/repo")).toBe("");
  });
  it("returns the subdirectory prefix", () => {
    expect(projectRepoPrefix("/repo/apps/web", "/repo")).toBe("apps/web/");
  });
  it("does not match a sibling with a shared name prefix", () => {
    expect(projectRepoPrefix("/repo-other", "/repo")).toBe("");
  });
});

describe("collectJinPlannedFiles", () => {
  it("lists proposal whitelist first, then pending version task files, deduped", () => {
    const snapshot = snapshotWith([
      version({ id: "v14", ordinal: 14, status: "pending_implementation" }),
      version({ id: "v13", ordinal: 13, status: "verified", implementations: ["impl-13"] }),
    ]);
    const proposal = {
      id: "v15",
      status: "in_review",
      ordinal: 15,
      authorizedPaths: ["src/new.ts", "src/v14.ts"],
      driftedPaths: ["src/new.ts"],
      intent: { title: "Next thing" },
    } as unknown as ProposalView;
    const planned = collectJinPlannedFiles(proposal, snapshot, "");
    expect(planned.map((file) => file.path)).toEqual(["src/new.ts", "src/v14.ts"]);
    expect(planned[0]).toMatchObject({ source: "proposal", ordinal: 15, drifted: true });
    // v14's file was already claimed by the proposal whitelist.
    expect(planned[1]).toMatchObject({ source: "proposal" });
  });

  it("applies the repo prefix and ignores landed versions", () => {
    const snapshot = snapshotWith([
      version({ id: "v14", ordinal: 14, status: "approved" }),
      version({ id: "v13", ordinal: 13, status: "verified", implementations: ["impl-13"] }),
    ]);
    const planned = collectJinPlannedFiles(null, snapshot, "apps/web/");
    expect(planned).toHaveLength(1);
    expect(planned[0]?.repoPath).toBe("apps/web/src/v14.ts");
    expect(planned[0]?.source).toBe("pending-version");
  });

  it("returns nothing without proposal or snapshot", () => {
    expect(collectJinPlannedFiles(null, null)).toEqual([]);
  });
});

describe("classifyWorkingChanges", () => {
  it("merges groups per path and flags plan overlap", () => {
    const status = statusWith({
      staged: [{ path: "src/a.ts", status: "M", staged: true }],
      unstaged: [
        { path: "src/a.ts", status: "M", staged: false },
        { path: "README.md", status: "M", staged: false },
      ],
      untracked: [{ path: "notes/todo.md", status: "?", staged: false }],
      conflicted: [{ path: "src/b.ts", status: "U", staged: false }],
    });
    const planned = collectJinPlannedFiles(
      {
        id: "v15",
        status: "in_review",
        ordinal: 15,
        authorizedPaths: ["src/a.ts"],
        intent: { title: "Next" },
      } as unknown as ProposalView,
      null,
    );
    const rows = classifyWorkingChanges(status, planned);
    expect(rows.map((row) => row.path)).toEqual([
      "notes/todo.md",
      "README.md",
      "src/a.ts",
      "src/b.ts",
    ]);
    expect(rows.find((row) => row.path === "src/a.ts")).toMatchObject({
      staged: true,
      unstaged: true,
      overlapsPlan: true,
    });
    expect(rows.find((row) => row.path === "README.md")?.overlapsPlan).toBe(false);
    expect(rows.find((row) => row.path === "src/b.ts")?.conflicted).toBe(true);
  });

  it("is empty for a non-repo", () => {
    expect(classifyWorkingChanges(statusWith({ isRepo: false }), [])).toEqual([]);
    expect(classifyWorkingChanges(null, [])).toEqual([]);
  });
});

describe("matchCommitsToVersions", () => {
  const snapshot = snapshotWith([
    version({ id: "v13", ordinal: 13, implementations: ["impl-13"] }),
    version({ id: "v12", ordinal: 12, implementations: ["impl-12"] }),
  ]);
  // Distinct landing bases per version.
  (snapshot.implementations["impl-13"] as { gitCommit: string }).gitCommit = "aaaaaaa";
  (snapshot.implementations["impl-12"] as { gitCommit: string }).gitCommit = "bbbbbbb";

  it("matches explicit [Jin vN] markers and claims each version once", () => {
    const { rows, unmatched } = matchCommitsToVersions(
      [
        commit({ subject: "约束提议挂到验收管线 [Jin v13]", hash: "ccccccc000" }),
        commit({ subject: "again [Jin v13]", hash: "ddddddd000" }),
      ],
      snapshot,
    );
    expect(rows[0]).toMatchObject({ kind: "marker" });
    expect(rows[0]?.version?.ordinal).toBe(13);
    expect(rows[1]?.kind).toBe("unlinked");
    expect(unmatched.map((entry) => entry.version.ordinal)).toEqual([12]);
  });

  it("matches intent titles only for commits not older than the version", () => {
    const { rows } = matchCommitsToVersions(
      [
        commit({ subject: "Title v12 and more", hash: "eeeeeee000" }),
        commit({
          subject: "Title v13",
          hash: "fffffff000",
          date: "2026-12-01T00:00:00.000Z",
        }),
      ],
      snapshot,
    );
    expect(rows[0]).toMatchObject({ kind: "title" });
    expect(rows[0]?.version?.ordinal).toBe(12);
    expect(rows[1]?.kind).toBe("unlinked");
  });

  it("annotates the landing base commit without claiming it contains the change", () => {
    const { rows, unmatched } = matchCommitsToVersions(
      [commit({ subject: "previous work", hash: "aaaaaaa123456" })],
      snapshot,
    );
    expect(rows[0]?.kind).toBe("base");
    expect(rows[0]?.version?.ordinal).toBe(13);
    // A base annotation does not count as the version being committed.
    expect(unmatched.map((entry) => entry.version.ordinal)).toEqual([13, 12]);
    expect(unmatched[0]?.baseCommit).toBe("aaaaaaa");
  });

  it("labels docs subjects and leaves the rest unlinked", () => {
    const { rows } = matchCommitsToVersions(
      [
        commit({ subject: "README 优势与局限更新", hash: "1111111000" }),
        commit({ subject: "docs: tweak guide", hash: "2222222000" }),
        commit({ subject: "fix parser edge case", hash: "3333333000" }),
      ],
      snapshot,
    );
    expect(rows.map((row) => row.kind)).toEqual(["docs", "docs", "unlinked"]);
  });

  it("handles a missing snapshot", () => {
    const { rows, unmatched } = matchCommitsToVersions([commit({ subject: "docs: x" })], null);
    expect(rows[0]?.kind).toBe("docs");
    expect(unmatched).toEqual([]);
  });
});

describe("draftCommitMessage", () => {
  const snapshot = snapshotWith([
    version({ id: "v13", ordinal: 13, implementations: ["impl-13"] }),
    version({ id: "v12", ordinal: 12, implementations: ["impl-12"] }),
  ]);

  it("carries [Jin vN] markers for landed versions touched by the selection", () => {
    expect(draftCommitMessage(snapshot, ["src/v13.ts", "README.md"])).toBe("Title v13 [Jin v13]");
    expect(draftCommitMessage(snapshot, ["src/v12.ts", "src/v13.ts"])).toBe(
      "Title v13 [Jin v13] [Jin v12]",
    );
  });

  it("respects the repo prefix and stays empty without a hit", () => {
    expect(draftCommitMessage(snapshot, ["apps/web/src/v13.ts"], "apps/web/")).toBe(
      "Title v13 [Jin v13]",
    );
    expect(draftCommitMessage(snapshot, ["README.md"])).toBe("");
    expect(draftCommitMessage(null, ["src/v13.ts"])).toBe("");
    expect(draftCommitMessage(snapshot, [])).toBe("");
  });
});

describe("currentVersion", () => {
  it("picks the highest approved-or-landed ordinal", () => {
    const snapshot = snapshotWith([
      version({ id: "v13", ordinal: 13, status: "verified" }),
      version({ id: "v14", ordinal: 14, status: "pending_implementation" }),
      version({ id: "v15", ordinal: 15, status: "in_review" }),
    ]);
    expect(currentVersion(snapshot)?.ordinal).toBe(14);
    expect(currentVersion(null)).toBeNull();
  });
});
