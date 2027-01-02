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
    expect(file?.after).toContain(
      "[truncated: showing first 7200 and last 4800 of 15000 characters]",
    );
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
      runtimeChecks: [
        { name: "assertion: file exists: src/a.ts", status: "pass", detail: "src/a.ts exists" },
      ],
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

describe("check evidence artifacts", () => {
  const hash = "a".repeat(64);
  const browserFail: ImplementationCheck = {
    name: "browser: runtime /",
    status: "fail",
    detail: "hard failures:\n  - console error: boom",
    artifacts: [
      { kind: "screenshot", path: "/tmp/evidence/browser-1-screenshot.png", hash, label: "/" },
      { kind: "console-log", path: "/tmp/evidence/browser-1-console.json", hash: "b".repeat(64) },
    ],
  };

  it("formats artifact references into evidence and repair feedback", async () => {
    const { collectCheckArtifacts, formatCheckEvidence, repairFeedbackFromChecks } =
      await import("./acceptance");
    const formatted = formatCheckEvidence(browserFail);
    expect(formatted).toContain("console error: boom");
    expect(formatted).toContain(
      `screenshot (/): /tmp/evidence/browser-1-screenshot.png (sha256 ${hash})`,
    );
    const feedback = repairFeedbackFromChecks([
      { name: "test", status: "pass", detail: "ok" },
      browserFail,
    ]);
    expect(feedback).toContain("browser: runtime /:");
    expect(feedback).toContain("browser-1-console.json");
    expect(feedback).not.toContain("test:");
    expect(repairFeedbackFromChecks([{ name: "test", status: "pass", detail: "ok" }])).toBe("");
    // Deduplicated by path+hash across checks.
    expect(collectCheckArtifacts([browserFail, browserFail])).toHaveLength(2);
  });

  it("old records without artifacts render unchanged; malformed artifacts drop", async () => {
    const { formatCheckEvidence } = await import("./acceptance");
    const { parseCheckArtifacts } = await import("../../../shared/ledger/types");
    expect(formatCheckEvidence({ name: "test", status: "pass", detail: "ok" })).toBe("ok");
    expect(parseCheckArtifacts(undefined)).toEqual([]);
    expect(parseCheckArtifacts("nope")).toEqual([]);
    expect(
      parseCheckArtifacts([
        { kind: "screenshot", path: "/tmp/a.png", hash: "A".repeat(64) },
        { kind: "screenshot", path: "/tmp/b.png", hash: "not-a-hash" },
        { kind: "evil", path: "/tmp/c.png", hash },
        { kind: "screenshot", path: "", hash },
        42,
      ]),
    ).toEqual([{ kind: "screenshot", path: "/tmp/a.png", hash }]);
    const malformed = {
      name: "browser: runtime /",
      status: "fail",
      detail: "boom",
      artifacts: [{ kind: "screenshot", path: "/tmp/b.png", hash: "nope" }],
    } as unknown as ImplementationCheck;
    expect(formatCheckEvidence(malformed)).toBe("boom");
  });

  it("runtime check failure short-circuits model review with evidence attached", async () => {
    const { reviewProposalAcceptance } = await import("./acceptance");
    const intent: Intent = {
      id: "i1",
      versionId: "v1",
      title: "T",
      goal: "G",
      tasks: [{ id: "t1", title: "Edit", status: "pending", dependsOn: [], acceptance: ["works"] }],
      nodeIntents: [],
      author: { id: "a", kind: "agent", name: "agent" },
      createdAt: "",
    };
    // Provider would throw if used: the hard failure must not reach the model.
    const check = await reviewProposalAcceptance({
      provider: undefined as never,
      intent,
      ops: [],
      snapshot: { nodes: {} } as never,
      edits: [],
      signal: new AbortController().signal,
      runtimeChecks: [browserFail],
    });
    expect(check.status).toBe("fail");
    expect(check.detail).toContain("model review cannot release");
    expect(check.detail).toContain("console error: boom");
    expect(check.detail).toContain("browser-1-screenshot.png");
    expect(check.artifacts).toHaveLength(2);
  });

  it("assertions-only pass carries runtime evidence artifacts into the report check", async () => {
    const { reviewProposalAcceptance } = await import("./acceptance");
    const intent: Intent = {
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
    const check = await reviewProposalAcceptance({
      provider: undefined as never,
      intent,
      ops: [],
      snapshot: { nodes: {} } as never,
      edits: [],
      signal: new AbortController().signal,
      runtimeChecks: [
        {
          name: "assertion: file exists: src/a.ts",
          status: "pass",
          detail: "src/a.ts exists",
        },
        {
          name: "browser: runtime /",
          status: "pass",
          detail: "clean",
          artifacts: [{ kind: "screenshot", path: "/tmp/evidence/shot.png", hash }],
        },
      ],
    });
    expect(check.status).toBe("pass");
    expect(check.detail).toContain("browser: runtime / pass");
    expect(check.artifacts).toEqual([{ kind: "screenshot", path: "/tmp/evidence/shot.png", hash }]);
  });
});

describe("browser assertions as acceptance", () => {
  const browserOnlyIntent: Intent = {
    id: "i1",
    versionId: "v1",
    title: "T",
    goal: "G",
    tasks: [
      {
        id: "t1",
        title: "Panel",
        status: "pending",
        dependsOn: [],
        acceptance: [],
        browserAssertions: [{ kind: "browser", route: "/panel" }],
      },
    ],
    nodeIntents: [],
    author: { id: "a", kind: "agent", name: "agent" },
    createdAt: "",
  };

  it("hasAcceptance counts browser assertions; assertions-only review passes without a model", async () => {
    const { hasAcceptance, reviewProposalAcceptance } = await import("./acceptance");
    expect(hasAcceptance(browserOnlyIntent)).toBe(true);
    const check = await reviewProposalAcceptance({
      provider: undefined as never,
      intent: browserOnlyIntent,
      ops: [],
      snapshot: { nodes: {} } as never,
      edits: [],
      signal: new AbortController().signal,
      runtimeChecks: [{ name: "browser: browser /panel @1440x900", status: "pass", detail: "ok" }],
    });
    expect(check.status).toBe("pass");
    expect(check.detail).toContain("1 browser assertion(s)");
  });

  it("assertions-only does not pass when the assertion was skipped or never ran", async () => {
    const { reviewProposalAcceptance } = await import("./acceptance");
    for (const runtimeChecks of [
      [{ name: "browser: browser /panel @1440x900", status: "skip" as const, detail: "NOT run" }],
      [],
      // Config-route passes must not stand in for the plan assertion.
      [{ name: "browser: /other @desktop", status: "pass" as const, detail: "ok" }],
    ]) {
      const check = await reviewProposalAcceptance({
        provider: undefined as never,
        intent: browserOnlyIntent,
        ops: [],
        snapshot: { nodes: {} } as never,
        edits: [],
        signal: new AbortController().signal,
        runtimeChecks,
      });
      expect(check.status).toBe("fail");
      expect(check.detail).toContain("cannot pass");
    }
  });

  it("runtimeEvidence names screenshots as unseen references, not a vision verdict", async () => {
    const { runtimeEvidenceForReview } = await import("./acceptance");
    const hash = "c".repeat(64);
    const [entry] = runtimeEvidenceForReview([
      {
        name: "browser: runtime /",
        status: "pass",
        detail: "clean",
        artifacts: [{ kind: "screenshot", path: "/tmp/shot.png", hash, label: "/" }],
      },
    ]);
    expect(entry?.vision?.screenshots).toEqual(["/tmp/shot.png"]);
    expect(entry?.vision?.note).toContain("cannot see the image");
    expect(entry?.vision?.note).toContain("no vision-model verdict");
    const [plain] = runtimeEvidenceForReview([{ name: "test", status: "pass", detail: "ok" }]);
    expect(plain?.vision).toBeUndefined();
  });
});
