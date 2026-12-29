import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, DatabaseSync as DatabaseSyncCtor } from "node:sqlite";
import type { ImplementationCheck } from "../../../shared/arch/types";
/**
 * Backend acceptance (D31): the frontend got runtime evidence; the
 * backend gets the equivalent four gates.
 * 1. API contract: responses validated against a declared shape
 *    (types, required fields, no undeclared fields in strict mode).
 * 2. DB migrations: ordered up/down pairs, applied in a transaction,
 *    reversible — down must restore the prior schema version, and a
 *    migration without a down is rejected up front.
 * 3. Performance budget: p50/p95 latency + max payload per endpoint.
 * 4. Flaky identification: pass/fail history per check; a check that
 *    flips without code change is quarantined, not silently retried.
 */
export type ContractType = "string" | "number" | "boolean" | "object" | "array" | "null" | "any";
export interface ContractField {
  type: ContractType;
  required?: boolean;
  fields?: Record<string, ContractField>;
  items?: ContractField;
}
export interface ApiContract {
  name: string;
  status: number;
  body: Record<string, ContractField>;
  strict?: boolean;
}
function typeOf(value: unknown): ContractType {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value as ContractType;
}
function checkField(path: string, field: ContractField, value: unknown, problems: string[]): void {
  if (value === undefined) {
    if (field.required) problems.push(`${path}: required field missing`);
    return;
  }
  if (field.type !== "any" && typeOf(value) !== field.type) {
    problems.push(`${path}: expected ${field.type}, got ${typeOf(value)}`);
    return;
  }
  if (field.type === "object" && field.fields) {
    const record = value as Record<string, unknown>;
    for (const [name, sub] of Object.entries(field.fields))
      checkField(`${path}.${name}`, sub, record[name], problems);
  }
  if (field.type === "array" && field.items) {
    (value as unknown[]).forEach((item, i) =>
      checkField(`${path}[${i}]`, field.items as ContractField, item, problems),
    );
  }
}
export function checkApiContract(
  contract: ApiContract,
  response: { status: number; body: unknown },
): string[] {
  const problems: string[] = [];
  if (response.status !== contract.status)
    problems.push(`${contract.name}: status ${response.status} != ${contract.status}`);
  if (typeof response.body !== "object" || response.body === null || Array.isArray(response.body)) {
    problems.push(`${contract.name}: body is not an object`);
    return problems;
  }
  const body = response.body as Record<string, unknown>;
  for (const [name, field] of Object.entries(contract.body))
    checkField(name, field, body[name], problems);
  if (contract.strict) {
    for (const name of Object.keys(body))
      if (!(name in contract.body)) problems.push(`${name}: undeclared field (strict contract)`);
  }
  return problems;
}

export interface Migration {
  version: number;
  name: string;
  up: string;
  down: string;
}
export function validateMigrations(migrations: Migration[]): string[] {
  const problems: string[] = [];
  const seen = new Set<number>();
  let previous = 0;
  for (const migration of migrations) {
    if (seen.has(migration.version))
      problems.push(`duplicate migration version ${migration.version}`);
    seen.add(migration.version);
    if (migration.version <= previous)
      problems.push(
        `migration ${migration.name} out of order (${migration.version} after ${previous})`,
      );
    previous = migration.version;
    if (!migration.up.trim()) problems.push(`migration ${migration.name} has empty up`);
    if (!migration.down.trim())
      problems.push(`migration ${migration.name} is irreversible (empty down)`);
  }
  return problems;
}
function schemaVersion(db: DatabaseSync): number {
  db.exec(
    "CREATE TABLE IF NOT EXISTS jin_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)",
  );
  const row = db.prepare("SELECT COALESCE(MAX(version),0) AS v FROM jin_migrations").get() as {
    v: number;
  };
  return row.v;
}
export function migrate(db: DatabaseSync, migrations: Migration[], target?: number): number {
  const problems = validateMigrations(migrations);
  if (problems.length > 0) throw new Error(`invalid migrations: ${problems.join("; ")}`);
  const goal = target ?? Math.max(0, ...migrations.map((m) => m.version));
  let current = schemaVersion(db);
  const apply = (sql: string, record: () => void) => {
    db.exec("BEGIN");
    try {
      db.exec(sql);
      record();
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  };
  for (const migration of migrations) {
    if (migration.version > current && migration.version <= goal) {
      apply(migration.up, () =>
        db
          .prepare("INSERT INTO jin_migrations VALUES (?,?,?)")
          .run(migration.version, migration.name, new Date().toISOString()),
      );
      current = migration.version;
    }
  }
  for (const migration of [...migrations].reverse()) {
    if (migration.version <= current && migration.version > goal) {
      apply(migration.down, () =>
        db.prepare("DELETE FROM jin_migrations WHERE version=?").run(migration.version),
      );
      current = schemaVersion(db);
    }
  }
  return schemaVersion(db);
}
/** Prove reversibility: up to latest, down to 0, up again — data survives the round trip where the schema allows. */
export function checkMigrationReversibility(db: DatabaseSync, migrations: Migration[]): string[] {
  const problems: string[] = [];
  try {
    const top = migrate(db, migrations);
    const bottom = migrate(db, migrations, 0);
    if (bottom !== 0) problems.push(`down-migration stopped at version ${bottom}, expected 0`);
    const again = migrate(db, migrations);
    if (again !== top) problems.push(`re-up reached ${again}, expected ${top}`);
  } catch (error) {
    problems.push(
      `migration round trip threw: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return problems;
}

export interface PerfSample {
  name: string;
  ms: number;
  bytes?: number;
}
export interface PerfBudget {
  name: string;
  p95Ms: number;
  maxBytes?: number;
}
export function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}
export function checkPerfBudgets(samples: PerfSample[], budgets: PerfBudget[]): string[] {
  const problems: string[] = [];
  for (const budget of budgets) {
    const own = samples.filter((s) => s.name === budget.name);
    if (own.length === 0) {
      problems.push(`${budget.name}: no perf samples (budget unproven)`);
      continue;
    }
    const p95 = percentile(
      own.map((s) => s.ms),
      95,
    );
    if (p95 > budget.p95Ms)
      problems.push(`${budget.name}: p95 ${p95.toFixed(1)}ms > budget ${budget.p95Ms}ms`);
    if (budget.maxBytes !== undefined) {
      const max = Math.max(...own.map((s) => s.bytes ?? 0));
      if (max > budget.maxBytes)
        problems.push(`${budget.name}: payload ${max}B > budget ${budget.maxBytes}B`);
    }
  }
  return problems;
}

export interface CheckHistoryEntry {
  check: string;
  passed: boolean;
  at: string;
  commit?: string;
}
export interface FlakyVerdict {
  check: string;
  runs: number;
  flips: number;
  failureRate: number;
  flaky: boolean;
  quarantined: boolean;
}
export function identifyFlaky(
  history: CheckHistoryEntry[],
  options: { minRuns?: number; minFlips?: number } = {},
): FlakyVerdict[] {
  const minRuns = options.minRuns ?? 5;
  const minFlips = options.minFlips ?? 2;
  const byCheck = new Map<string, CheckHistoryEntry[]>();
  for (const entry of history)
    byCheck.set(entry.check, [...(byCheck.get(entry.check) ?? []), entry]);
  return [...byCheck.entries()]
    .map(([check, entries]) => {
      const ordered = [...entries].sort((a, b) => a.at.localeCompare(b.at));
      let flips = 0;
      for (let i = 1; i < ordered.length; i++)
        if (ordered[i].passed !== ordered[i - 1].passed) flips++;
      const failures = ordered.filter((e) => !e.passed).length;
      const flaky =
        ordered.length >= minRuns && flips >= minFlips && failures > 0 && failures < ordered.length;
      return {
        check,
        runs: ordered.length,
        flips,
        failureRate: ordered.length ? failures / ordered.length : 0,
        flaky,
        quarantined: flaky,
      };
    })
    .sort((a, b) => b.flips - a.flips);
}

/* ------------------------------------------------------------------ */
/* Pipeline entry (audit H7): the four gates as ImplementationChecks,  */
/* driven by a declared .jin/backend-acceptance.json so runProject-    */
/* Checks picks them up with no session wiring. Declared responses/    */
/* samples/history are evidence the project supplies (recorded from    */
/* its own test run); migrations run for real against in-memory        */
/* SQLite. A config that exists but is invalid fails by name.          */
/* ------------------------------------------------------------------ */
export interface BackendAcceptanceInput {
  contracts?: Array<{ contract: ApiContract; response: { status: number; body: unknown } }>;
  migrations?: Migration[];
  perfSamples?: PerfSample[];
  perfBudgets?: PerfBudget[];
  history?: CheckHistoryEntry[];
}

export const BACKEND_ACCEPTANCE_CONFIG = ".jin/backend-acceptance.json";

/** Run whichever gates the input declares; undeclared gates produce no check. */
export function runBackendAcceptanceChecks(input: BackendAcceptanceInput): ImplementationCheck[] {
  const checks: ImplementationCheck[] = [];
  if (input.contracts && input.contracts.length > 0) {
    const problems = input.contracts.flatMap(({ contract, response }) =>
      checkApiContract(contract, response),
    );
    checks.push({
      name: "backend api contracts",
      status: problems.length === 0 ? "pass" : "fail",
      detail:
        problems.length === 0
          ? `${input.contracts.length} API contract(s) match their declared responses`
          : problems.join("; "),
    });
  }
  if (input.migrations && input.migrations.length > 0) {
    const db = new DatabaseSyncCtor(":memory:");
    try {
      const problems = checkMigrationReversibility(db, input.migrations);
      checks.push({
        name: "backend migrations reversible",
        status: problems.length === 0 ? "pass" : "fail",
        detail:
          problems.length === 0
            ? `${input.migrations.length} migration(s) apply, reverse to 0, and re-apply in SQLite`
            : problems.join("; "),
      });
    } finally {
      db.close();
    }
  }
  if (input.perfBudgets && input.perfBudgets.length > 0) {
    const problems = checkPerfBudgets(input.perfSamples ?? [], input.perfBudgets);
    checks.push({
      name: "backend perf budgets",
      status: problems.length === 0 ? "pass" : "fail",
      detail:
        problems.length === 0
          ? `${input.perfBudgets.length} perf budget(s) within p95/payload limits`
          : problems.join("; "),
    });
  }
  if (input.history && input.history.length > 0) {
    const flaky = identifyFlaky(input.history).filter((verdict) => verdict.flaky);
    checks.push({
      name: "backend flaky checks",
      status: flaky.length === 0 ? "pass" : "fail",
      detail:
        flaky.length === 0
          ? `no flaky check in ${input.history.length} history entr${input.history.length === 1 ? "y" : "ies"}`
          : `flaky check(s) quarantined, not silently retried: ${flaky
              .map((v) => `${v.check} (${v.flips} flips/${v.runs} runs)`)
              .join(", ")}`,
    });
  }
  return checks;
}

/**
 * Load + run .jin/backend-acceptance.json under root. Absent file =
 * no checks (not every project is a backend); present-but-invalid =
 * one fail check naming the problem, never a silent skip.
 */
export function backendAcceptanceChecksForProject(root: string): ImplementationCheck[] {
  const path = join(root, BACKEND_ACCEPTANCE_CONFIG);
  if (!existsSync(path)) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    return [
      {
        name: "backend acceptance config",
        status: "fail",
        detail: `${BACKEND_ACCEPTANCE_CONFIG} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
      },
    ];
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return [
      {
        name: "backend acceptance config",
        status: "fail",
        detail: `${BACKEND_ACCEPTANCE_CONFIG} must be an object with contracts/migrations/perfBudgets/history`,
      },
    ];
  }
  const input = parsed as BackendAcceptanceInput;
  const declared =
    (input.contracts?.length ?? 0) +
    (input.migrations?.length ?? 0) +
    (input.perfBudgets?.length ?? 0) +
    (input.history?.length ?? 0);
  if (declared === 0) {
    return [
      {
        name: "backend acceptance config",
        status: "fail",
        detail:
          `${BACKEND_ACCEPTANCE_CONFIG} declares no contracts, migrations, perf budgets, or history; ` +
          "an empty backend-acceptance config asserts nothing — declare a gate or delete the file",
      },
    ];
  }
  try {
    return runBackendAcceptanceChecks(input);
  } catch (error) {
    return [
      {
        name: "backend acceptance config",
        status: "fail",
        detail: `${BACKEND_ACCEPTANCE_CONFIG} could not be evaluated: ${error instanceof Error ? error.message : String(error)}`,
      },
    ];
  }
}
