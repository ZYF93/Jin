import { describe, expect, it } from "vite-plus/test";
import type { Intent } from "./arch/types";
import {
  diffProposalRevision,
  isEmptyRevisionDiff,
  type ProposalRevisionSide,
} from "./plan-revision-diff";

function intent(overrides: Partial<Intent> = {}): Intent {
  return {
    id: "intent-1",
    versionId: "v1",
    title: "Add auth",
    goal: "Users can log in",
    tasks: [
      {
        id: "t1",
        title: "Login form",
        status: "pending",
        dependsOn: [],
        acceptance: ["form validates"],
        files: ["src/login.tsx"],
      },
      {
        id: "t2",
        title: "Session store",
        status: "pending",
        dependsOn: [],
        acceptance: ["persists"],
        files: ["src/session.ts"],
      },
    ],
    nodeIntents: [
      { nodeId: "auth", statement: "Handles login", invariants: [], acceptance: ["secure"] },
    ],
    author: { kind: "agent", id: "planner" } as Intent["author"],
    createdAt: "2026-12-18T00:00:00.000Z",
    ...overrides,
  };
}

function side(overrides: Partial<ProposalRevisionSide> = {}): ProposalRevisionSide {
  return {
    intent: intent(),
    ops: [{ op: "node.remove", id: "legacy", beforeHash: "h" }],
    authorizedPaths: ["src/login.tsx", "src/session.ts"],
    ...overrides,
  };
}

describe("diffProposalRevision", () => {
  it("reports an identical revision as empty (fresh task ids do not count)", () => {
    const next = side({
      intent: intent({
        tasks: intent().tasks.map((task) => ({ ...task, id: `${task.id}-new` })),
      }),
    });
    const diff = diffProposalRevision(side(), next, "keep it as is");
    expect(isEmptyRevisionDiff(diff)).toBe(true);
    expect(diff.tasksUnchanged).toBe(2);
    expect(diff.feedback).toBe("keep it as is");
    expect(diff.previousTitle).toBe("Add auth");
  });

  it("classifies added, removed, and changed tasks by title", () => {
    const next = side({
      intent: intent({
        title: "Add auth + SSO",
        tasks: [
          {
            id: "n1",
            title: "Login form",
            status: "pending",
            dependsOn: [],
            acceptance: ["form validates", "shows SSO button"],
            files: ["src/login.tsx", "src/sso.ts"],
          },
          {
            id: "n2",
            title: "SSO callback",
            status: "pending",
            dependsOn: [],
            acceptance: ["redirects"],
            files: ["src/sso-callback.ts"],
          },
        ],
      }),
      authorizedPaths: ["src/login.tsx", "src/sso.ts", "src/sso-callback.ts"],
    });
    const diff = diffProposalRevision(side(), next, "add SSO, drop session store");
    expect(diff.titleChanged).toBe(true);
    expect(diff.goalChanged).toBe(false);
    expect(diff.tasksAdded).toEqual(["SSO callback"]);
    expect(diff.tasksRemoved).toEqual(["Session store"]);
    expect(diff.tasksChanged).toEqual([
      {
        title: "Login form",
        changes: ["files", "acceptance"],
        filesAdded: ["src/sso.ts"],
        filesRemoved: [],
      },
    ]);
    expect(diff.tasksUnchanged).toBe(0);
    expect(diff.filesAdded).toEqual(["src/sso-callback.ts", "src/sso.ts"]);
    expect(diff.filesRemoved).toEqual(["src/session.ts"]);
    expect(isEmptyRevisionDiff(diff)).toBe(false);
  });

  it("diffs graph ops and node intents by stable keys", () => {
    const next = side({
      intent: intent({
        nodeIntents: [
          {
            nodeId: "auth",
            statement: "Handles login and SSO",
            invariants: [],
            acceptance: ["secure"],
          },
          {
            nodeId: "billing",
            facetId: "invoice",
            statement: "Invoices",
            invariants: [],
            acceptance: [],
          },
        ],
      }),
      ops: [
        {
          op: "node.add",
          node: { name: "SSO", file: "src/sso.ts" } as never,
        },
      ],
    });
    const diff = diffProposalRevision(side(), next, "sso");
    expect(diff.opsAdded).toEqual(["node.add src/sso.ts"]);
    expect(diff.opsRemoved).toEqual(["node.remove legacy"]);
    expect(diff.nodeIntentsChanged).toEqual(["auth"]);
    expect(diff.nodeIntentsAdded).toEqual(["billing/invoice"]);
    expect(diff.nodeIntentsRemoved).toEqual([]);
  });

  it("caps long lists and trims feedback", () => {
    const many = Array.from({ length: 40 }, (_, index) => `src/file-${index}.ts`);
    const diff = diffProposalRevision(
      side({ authorizedPaths: [] }),
      side({ authorizedPaths: many }),
      `  ${"x".repeat(600)}  `,
    );
    expect(diff.filesAdded).toHaveLength(30);
    expect(diff.feedback).toHaveLength(500);
  });
});
