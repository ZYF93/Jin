import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, it, vi } from "vite-plus/test";

vi.mock("../../state/useJin", () => ({ useJin: () => null }));
import { buildAcceptanceReport } from "../../../shared/acceptance-report";
import { AcceptanceReportCard } from "./AcceptanceReportCard";

function report(outcome: "pass" | "fail") {
  return buildAcceptanceReport({
    outcome,
    ...(outcome === "fail" ? { failureStage: "project-checks" } : {}),
    projectChecks:
      outcome === "pass"
        ? [{ name: "test", status: "pass", detail: "ok" }]
        : [
            {
              name: "constraint: no lodash",
              status: "fail",
              detail: "src/a.ts:1 imports lodash",
            },
          ],
    acceptanceCheck:
      outcome === "pass"
        ? { name: "proposal acceptance", status: "pass", detail: "criteria passed" }
        : null,
    acceptanceState: outcome === "pass" ? "ran" : "not-run",
    assertionCount: 0,
    constraintRules: [
      {
        id: "r1",
        name: "no lodash",
        kind: "forbidden-pattern",
        pattern: "lodash",
        enabled: true,
        source: "manual",
        createdAt: "2026-12-01T00:00:00.000Z",
        approvedBy: "user",
      },
    ],
    edits: [{ path: "src/a.ts", content: "a\nb\n", originalExists: true, originalContent: "a\n" }],
    committed: outcome === "pass",
    tokens: outcome === "pass" ? 100 : null,
    durationMs: 1500,
  });
}

describe("AcceptanceReportCard", () => {
  it("renders the four gates and ledger, collapsed on success", () => {
    const html = renderToStaticMarkup(<AcceptanceReportCard report={report("pass")} />);
    assert.doesNotMatch(html, /<details[^>]*open/);
    assert.match(html, /\+1 −0/);
    assert.match(html, /src\/a\.ts/);
  });

  it("opens by default on failure with intercept evidence and no-data tokens", () => {
    const html = renderToStaticMarkup(<AcceptanceReportCard report={report("fail")} />);
    assert.match(html, /<details[^>]*open/);
    assert.match(html, /no lodash/);
    assert.match(html, /src\/a\.ts:1 imports lodash/);
  });
});
