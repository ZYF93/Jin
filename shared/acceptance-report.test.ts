import assert from "node:assert/strict";
import { describe, it } from "vite-plus/test";
import {
  buildAcceptanceReport,
  sanitizeAcceptanceReport,
  type AcceptanceReportInput,
} from "./acceptance-report";
import type { ConstraintRule } from "./constraints";

const rule: ConstraintRule = {
  id: "rule-1",
  name: "no lodash",
  kind: "forbidden-pattern",
  pattern: "lodash",
  paths: ["src"],
  enabled: true,
  source: "review-feedback",
  createdAt: "2026-12-01T00:00:00.000Z",
  approvedBy: "user",
  approvedAt: "2026-12-01T01:00:00.000Z",
};

function input(partial: Partial<AcceptanceReportInput> = {}): AcceptanceReportInput {
  return {
    outcome: "pass",
    projectChecks: [
      { name: "test", status: "pass", detail: "ok" },
      { name: "assertion: file exists src/a.ts", status: "pass", detail: "exists" },
      { name: "constraint: no lodash", status: "pass", detail: "No match in 3 file(s)" },
    ],
    acceptanceCheck: { name: "proposal acceptance", status: "pass", detail: "2 criteria passed" },
    acceptanceState: "ran",
    assertionCount: 1,
    constraintRules: [rule],
    edits: [
      {
        path: "src/a.ts",
        content: "one\ntwo changed\nthree\n",
        originalExists: true,
        originalContent: "one\ntwo\n",
      },
      { path: "src/b.ts", content: "new\n", originalExists: false, originalContent: "" },
    ],
    committed: true,
    tokens: 1234,
    durationMs: 5678,
    ...partial,
  };
}

describe("buildAcceptanceReport", () => {
  it("builds the four real gates and the landing ledger on success", () => {
    const report = buildAcceptanceReport(input());
    assert.deepEqual(
      report.gates.map((gate) => [gate.id, gate.status, gate.authority]),
      [
        ["project-checks", "pass", "deterministic"],
        ["assertions", "pass", "deterministic"],
        ["constraints", "pass", "deterministic"],
        ["model-acceptance", "pass", "model"],
      ],
    );
    assert.equal(report.intercepts.length, 0);
    assert.deepEqual(report.ledger, {
      committed: true,
      fileCount: 2,
      files: ["src/a.ts", "src/b.ts"],
      addedLines: 3,
      deletedLines: 1,
      tokens: 1234,
      durationMs: 5678,
    });
  });

  it("marks a deterministic assertion failure as a hard failure the model cannot release", () => {
    const report = buildAcceptanceReport(
      input({
        outcome: "fail",
        failureStage: "project-checks",
        projectChecks: [
          { name: "test", status: "pass", detail: "ok" },
          { name: "assertion: grep TODO", status: "fail", detail: "no match" },
        ],
        acceptanceCheck: null,
        acceptanceState: "not-run",
        constraintRules: [],
        committed: false,
      }),
    );
    const assertions = report.gates.find((gate) => gate.id === "assertions");
    assert.equal(assertions?.status, "fail");
    assert.equal(assertions?.hardFailure, true);
    const model = report.gates.find((gate) => gate.id === "model-acceptance");
    assert.equal(model?.status, "not-run");
    assert.equal(report.ledger.committed, false);
  });

  it("structures a constraint intercept with rule source and approval state", () => {
    const report = buildAcceptanceReport(
      input({
        outcome: "fail",
        failureStage: "project-checks",
        projectChecks: [
          {
            name: "constraint: no lodash",
            status: "fail",
            detail: "must not match /lodash/\nsrc/a.ts:1: import _ from 'lodash'",
          },
        ],
        acceptanceCheck: null,
        acceptanceState: "not-run",
        assertionCount: 0,
        committed: false,
      }),
    );
    assert.equal(report.gates.find((gate) => gate.id === "constraints")?.hardFailure, true);
    assert.equal(report.intercepts.length, 1);
    assert.equal(report.intercepts[0]?.ruleId, "rule-1");
    assert.equal(report.intercepts[0]?.ruleName, "no lodash");
    assert.equal(report.intercepts[0]?.source, "review-feedback");
    assert.equal(report.intercepts[0]?.approvedBy, "user");
    assert.match(report.intercepts[0]?.detail ?? "", /src\/a\.ts:1/);
  });

  it("shows model acceptance as skipped for an assertions-only intent", () => {
    const report = buildAcceptanceReport(
      input({
        acceptanceCheck: {
          name: "proposal acceptance",
          status: "pass",
          detail:
            "1 deterministic assertion(s) passed as project checks; no semantic criteria required model review.",
        },
        acceptanceState: "assertions-only",
      }),
    );
    const model = report.gates.find((gate) => gate.id === "model-acceptance");
    assert.equal(model?.status, "skip");
    assert.equal(model?.skipReason, "assertions-only");
    assert.equal(model?.checks.length, 1);
  });

  it("keeps unknown tokens/duration null instead of inventing numbers", () => {
    const report = buildAcceptanceReport(input({ tokens: null, durationMs: null }));
    assert.equal(report.ledger.tokens, null);
    assert.equal(report.ledger.durationMs, null);
  });
});

describe("sanitizeAcceptanceReport", () => {
  it("round-trips a built report", () => {
    const report = buildAcceptanceReport(input());
    assert.deepEqual(sanitizeAcceptanceReport(JSON.parse(JSON.stringify(report))), report);
  });

  it("drops malformed sub-entries but keeps the usable report", () => {
    const report = buildAcceptanceReport(input());
    const damaged = JSON.parse(JSON.stringify(report)) as Record<string, unknown>;
    (damaged.gates as unknown[]).push({ id: "bogus", status: "pass" });
    const firstGate = (damaged.gates as Array<Record<string, unknown>>)[0] as Record<
      string,
      unknown
    >;
    (firstGate.checks as unknown[]).push({ name: 42 });
    damaged.intercepts = [{ ruleName: "x", detail: "y" }, "junk", { detail: "no name" }];
    const sanitized = sanitizeAcceptanceReport(damaged);
    assert.equal(sanitized?.gates.length, 4);
    assert.equal(sanitized?.gates[0]?.checks.length, 1);
    assert.equal(sanitized?.intercepts.length, 1);
  });

  it("returns undefined for fundamentally malformed values (legacy/corrupt field)", () => {
    assert.equal(sanitizeAcceptanceReport(undefined), undefined);
    assert.equal(sanitizeAcceptanceReport("details text"), undefined);
    assert.equal(sanitizeAcceptanceReport({ gates: "nope" }), undefined);
    assert.equal(sanitizeAcceptanceReport({ version: 99, gates: [] }), undefined);
  });
});

describe("acceptance report artifacts", () => {
  const hash = "d".repeat(64);
  const browserCheck = {
    name: "browser: browser /panel @390x844",
    status: "fail" as const,
    detail: "console error: boom",
    artifacts: [
      { kind: "screenshot" as const, path: "/tmp/evidence/shot.png", hash, label: "/panel" },
      { kind: "console-log" as const, path: "/tmp/evidence/console.json", hash: "e".repeat(64) },
    ],
  };

  it("passes artifacts through and classifies browser checks into the assertions gate", () => {
    const report = buildAcceptanceReport(
      input({ outcome: "fail", projectChecks: [browserCheck], assertionCount: 1 }),
    );
    const gate = report.gates.find((candidate) => candidate.id === "assertions");
    assert.equal(gate?.status, "fail");
    assert.equal(gate?.hardFailure, true);
    assert.deepEqual(gate?.checks[0]?.artifacts, browserCheck.artifacts);
    // Round-trips through the sanitizer unchanged.
    assert.deepEqual(sanitizeAcceptanceReport(JSON.parse(JSON.stringify(report))), report);
  });

  it("old records without artifacts sanitize unchanged; malformed artifacts drop per-entry", () => {
    const report = buildAcceptanceReport(input());
    const legacy = JSON.parse(JSON.stringify(report)) as {
      gates: Array<{ checks: Array<Record<string, unknown>> }>;
    };
    for (const gate of legacy.gates) {
      for (const check of gate.checks) delete check.artifacts;
    }
    assert.deepEqual(sanitizeAcceptanceReport(legacy), report);

    const damaged = JSON.parse(JSON.stringify(report)) as {
      gates: Array<{ checks: Array<Record<string, unknown>> }>;
    };
    const first = damaged.gates[0]?.checks[0];
    assert.ok(first);
    first.artifacts = [
      { kind: "screenshot", path: "/tmp/ok.png", hash },
      { kind: "screenshot", path: "/tmp/bad.png", hash: "not-a-hash" },
      { kind: "evil", path: "/tmp/evil.png", hash },
      42,
    ];
    const sanitized = sanitizeAcceptanceReport(damaged);
    assert.deepEqual(sanitized?.gates[0]?.checks[0]?.artifacts, [
      { kind: "screenshot", path: "/tmp/ok.png", hash },
    ]);
  });
});
