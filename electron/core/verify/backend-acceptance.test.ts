import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vite-plus/test";
import {
  checkApiContract,
  checkMigrationReversibility,
  checkPerfBudgets,
  identifyFlaky,
  migrate,
  validateMigrations,
} from "./backend-acceptance";
describe("D31 backend acceptance", () => {
  it("contract catches type, missing and undeclared fields", () => {
    const contract = {
      name: "GET /items",
      status: 200,
      strict: true,
      body: {
        items: {
          type: "array" as const,
          required: true,
          items: {
            type: "object" as const,
            fields: { id: { type: "number" as const, required: true } },
          },
        },
        total: { type: "number" as const, required: true },
      },
    };
    expect(
      checkApiContract(contract, { status: 200, body: { items: [{ id: 1 }], total: 1 } }),
    ).toEqual([]);
    const problems = checkApiContract(contract, {
      status: 500,
      body: { items: [{ id: "x" }], extra: 1 },
    });
    expect(problems.join(" ")).toMatch(/status/);
    expect(problems.join(" ")).toMatch(/total: required/);
    expect(problems.join(" ")).toMatch(/undeclared/);
  });
  it("migrations apply, reverse and re-apply; irreversible rejected", () => {
    const db = new DatabaseSync(":memory:");
    const migrations = [
      {
        version: 1,
        name: "users",
        up: "CREATE TABLE users (id INTEGER PRIMARY KEY)",
        down: "DROP TABLE users",
      },
      {
        version: 2,
        name: "users-email",
        up: "ALTER TABLE users ADD COLUMN email TEXT",
        down: "ALTER TABLE users DROP COLUMN email",
      },
    ];
    expect(checkMigrationReversibility(db, migrations)).toEqual([]);
    expect(migrate(db, migrations, 1)).toBe(1);
    expect(
      validateMigrations([{ version: 1, name: "x", up: "SELECT 1", down: "" }]).join(" "),
    ).toMatch(/irreversible/);
    db.close();
  });
  it("perf budget uses p95 and requires samples", () => {
    const samples = Array.from({ length: 20 }, (_, i) => ({
      name: "GET /items",
      ms: i >= 18 ? 900 : 50,
      bytes: 100,
    }));
    expect(checkPerfBudgets(samples, [{ name: "GET /items", p95Ms: 200 }]).join(" ")).toMatch(
      /p95/,
    );
    expect(checkPerfBudgets([], [{ name: "GET /x", p95Ms: 1 }]).join(" ")).toMatch(/unproven/);
    expect(checkPerfBudgets(samples, [{ name: "GET /items", p95Ms: 1000, maxBytes: 200 }])).toEqual(
      [],
    );
  });
  it("flaky checks flip-flop; consistently failing checks are not flaky", () => {
    const history = [
      ...[true, false, true, false, true, false].map((passed, i) => ({
        check: "e2e-login",
        passed,
        at: `2026-01-0${i + 1}`,
      })),
      ...[false, false, false, false, false].map((passed, i) => ({
        check: "unit-broken",
        passed,
        at: `2026-01-0${i + 1}`,
      })),
    ];
    const verdicts = identifyFlaky(history);
    expect(verdicts.find((v) => v.check === "e2e-login")).toMatchObject({
      flaky: true,
      quarantined: true,
    });
    expect(verdicts.find((v) => v.check === "unit-broken")?.flaky).toBe(false);
  });
});

describe("backend acceptance pipeline entry (H7)", () => {
  it("declared gates become checks; flaky history fails", async () => {
    const { runBackendAcceptanceChecks, backendAcceptanceChecksForProject } =
      await import("./backend-acceptance");
    const checks = runBackendAcceptanceChecks({
      contracts: [
        {
          contract: {
            name: "GET /x",
            status: 200,
            body: { ok: { type: "boolean", required: true } },
          },
          response: { status: 200, body: { ok: true } },
        },
      ],
      migrations: [
        { version: 1, name: "t", up: "CREATE TABLE t (id INTEGER)", down: "DROP TABLE t" },
      ],
      perfSamples: [{ name: "GET /x", ms: 10 }],
      perfBudgets: [{ name: "GET /x", p95Ms: 100 }],
      history: [true, false, true, false, true, false].map((passed, i) => ({
        check: "e2e",
        passed,
        at: `2026-01-0${i + 1}`,
      })),
    });
    expect(checks.map((c) => [c.name, c.status])).toEqual([
      ["backend api contracts", "pass"],
      ["backend migrations reversible", "pass"],
      ["backend perf budgets", "pass"],
      ["backend flaky checks", "fail"],
    ]);
    const root = mkdtempSync(join(tmpdir(), "jin-backend-"));
    try {
      expect(backendAcceptanceChecksForProject(root)).toEqual([]);
      mkdirSync(join(root, ".jin"), { recursive: true });
      writeFileSync(join(root, ".jin", "backend-acceptance.json"), "{}");
      expect(backendAcceptanceChecksForProject(root)[0]?.status).toBe("fail");
      writeFileSync(join(root, ".jin", "backend-acceptance.json"), "not json");
      expect(backendAcceptanceChecksForProject(root)[0]?.status).toBe("fail");
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});
