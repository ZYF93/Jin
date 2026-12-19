import { describe, expect, it } from "vite-plus/test";
import {
  acceptanceCriteria,
  acceptanceEvidenceFiles,
  implementationVerified,
  skippedChecks,
  validateAcceptanceResults,
} from "./acceptance";
import type { ConformanceResult, ImplementationCheck, Intent } from "../../../shared/ledger/types";

describe("validateAcceptanceResults", () => {
  it("passes only when every approved criterion has evidence", () => {
    expect(
      validateAcceptanceResults(["adds reset", "preserves count"], {
        results: [
          { index: 0, status: "pass", evidence: "reset() sets count to zero" },
          { index: 1, status: "pass", evidence: "increment behavior is unchanged" },
        ],
      }),
    ).toMatchObject({ status: "pass" });
  });

  it("fails closed when results are missing, malformed, or fail a criterion", () => {
    expect(validateAcceptanceResults(["adds reset"], { results: [] }).status).toBe("fail");
    expect(
      validateAcceptanceResults(["adds reset"], {
        results: [{ index: 0, status: "pass", evidence: "" }],
      }).status,
    ).toBe("fail");
    expect(
      validateAcceptanceResults(["adds reset"], {
        results: [{ index: 0, status: "fail", evidence: "reset was not implemented" }],
      }).status,
    ).toBe("fail");
  });
});

describe("implementationVerified with skipped checks", () => {
  const pass: ImplementationCheck = { name: "acceptance", status: "pass", detail: "ok" };
  const skip: ImplementationCheck = {
    name: "project checks",
    status: "skip",
    detail: "No typecheck/test/lint scripts found in package.json.",
  };
  const fail: ImplementationCheck = { name: "test", status: "fail", detail: "boom" };
  const conformance: ConformanceResult[] = [{ opId: "op1", status: "pass", evidence: ["ok"] }];

  it("verifies when the only non-pass checks are skips, and names what was skipped", () => {
    const checks = [pass, skip];
    expect(implementationVerified(checks, conformance)).toBe(true);
    expect(skippedChecks(checks).map((check) => check.name)).toEqual(["project checks"]);
  });

  it("does not verify on a real failure, all-skip checks, or failed conformance", () => {
    expect(implementationVerified([pass, skip, fail], conformance)).toBe(false);
    expect(implementationVerified([skip], conformance)).toBe(false);
    expect(implementationVerified([pass, skip], [])).toBe(false);
    expect(
      implementationVerified([pass, skip], [{ opId: "op1", status: "fail", evidence: [] }]),
    ).toBe(false);
  });
});

describe("acceptanceCriteria", () => {
  function intent(partial: Partial<Intent>): Intent {
    return {
      id: "i1",
      versionId: "v1",
      title: "T",
      goal: "G",
      tasks: [],
      nodeIntents: [],
      author: { id: "a", kind: "agent", name: "agent" },
      createdAt: "",
      ...partial,
    };
  }

  it("is empty when tasks and node intents state no criteria", () => {
    expect(
      acceptanceCriteria(
        intent({
          tasks: [
            { id: "t1", title: "Edit", status: "pending", dependsOn: [], acceptance: ["  "] },
          ],
        }),
      ),
    ).toEqual([]);
  });

  it("collects task and node-intent criteria", () => {
    const criteria = acceptanceCriteria(
      intent({
        tasks: [
          { id: "t1", title: "Edit", status: "pending", dependsOn: [], acceptance: ["works"] },
        ],
        nodeIntents: [
          { nodeId: "n1", statement: "s", invariants: ["keeps count"], acceptance: [] },
        ],
      }),
    );
    expect(criteria).toHaveLength(2);
  });
});

describe("acceptanceEvidenceFiles truncation", () => {
  it("labels files cut at 12000 characters instead of truncating silently", () => {
    const long = "x".repeat(15_000);
    const [file] = acceptanceEvidenceFiles([
      {
        path: "src/big.ts",
        absolute: "/tmp/src/big.ts",
        content: long,
        originalExists: true,
        originalContent: "short",
      },
      {
        path: "src/new.ts",
        absolute: "/tmp/src/new.ts",
        content: "fresh",
        originalExists: false,
        originalContent: "",
      },
    ]);
    expect(file?.afterTruncated).toBe(true);
    expect(file?.after).toContain("[truncated: showing first 12000 of 15000 characters]");
    expect(file?.beforeTruncated).toBe(false);
    expect(file?.before).toBe("short");
  });

  it("marks new and deleted files without truncation flags", () => {
    const files = acceptanceEvidenceFiles([
      {
        path: "src/new.ts",
        absolute: "/tmp/src/new.ts",
        content: "fresh",
        originalExists: false,
        originalContent: "",
      },
      {
        path: "src/gone.ts",
        absolute: "/tmp/src/gone.ts",
        content: null,
        originalExists: true,
        originalContent: "old",
      },
    ]);
    expect(files[0]).toMatchObject({ before: "(new file)", afterTruncated: false });
    expect(files[1]).toMatchObject({ after: "(deleted)", beforeTruncated: false });
  });
});

describe("deterministic assertions vs model acceptance", () => {
  const assertionIntent: Intent = {
    id: "i1",
    versionId: "v1",
    title: "T",
    goal: "G",
    tasks: [
      {
        id: "t1",
        title: "Edit",
        status: "pending",
        dependsOn: [],
        acceptance: [],
        assertions: [{ kind: "file-exists", path: "src/a.ts" }],
      },
    ],
    nodeIntents: [],
    author: { id: "a", kind: "agent", name: "agent" },
    createdAt: "",
  };

  it("assertions count as acceptance for the guard but stay out of model criteria", async () => {
    const { hasAcceptance, reviewProposalAcceptance } = await import("./acceptance");
    expect(hasAcceptance(assertionIntent)).toBe(true);
    expect(acceptanceCriteria(assertionIntent)).toEqual([]);
    // Assertions-only: no model call is needed (provider would throw if used).
    const check = await reviewProposalAcceptance({
      provider: undefined as never,
      intent: assertionIntent,
      ops: [],
      snapshot: { nodes: {} } as never,
      edits: [],
      signal: new AbortController().signal,
    });
    expect(check.status).toBe("pass");
    expect(check.detail).toContain("deterministic assertion");
  });

  it("no criteria and no assertions still fails closed", async () => {
    const { hasAcceptance, reviewProposalAcceptance } = await import("./acceptance");
    const empty: Intent = {
      ...assertionIntent,
      tasks: [{ id: "t1", title: "Edit", status: "pending", dependsOn: [], acceptance: [] }],
    };
    expect(hasAcceptance(empty)).toBe(false);
    const check = await reviewProposalAcceptance({
      provider: undefined as never,
      intent: empty,
      ops: [],
      snapshot: { nodes: {} } as never,
      edits: [],
      signal: new AbortController().signal,
    });
    expect(check.status).toBe("fail");
  });
});
