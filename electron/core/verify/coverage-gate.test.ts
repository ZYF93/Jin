import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import {
  changedLineNumbers,
  evaluateCoverageGate,
  loadCoverageArtifact,
  parseLcov,
} from "./coverage-gate";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe("coverage gate truthfulness", () => {
  it("counts appended lines past a stale artifact as uncovered", () => {
    const coverage = parseLcov("SF:src/a.ts\nDA:1,1\nDA:2,1\nend_of_record\n");
    const result = evaluateCoverageGate({
      coverage,
      changedLines: { "src/a.ts": [1, 2, 3, 4] },
      threshold: 0.8,
    });
    expect(result.status).toBe("fail");
    expect(result.perFile[0]?.uncoveredLines).toEqual([3, 4]);
  });

  it("new file missing from artifact counts executable lines only", () => {
    const lines = changedLineNumbers("", "// header\n\nexport function f() {\n  return 1;\n}\n");
    expect(lines).toEqual([3, 4, 5]);
    const coverage = parseLcov("SF:src/other.ts\nDA:1,1\nend_of_record\n");
    const result = evaluateCoverageGate({
      coverage,
      changedLines: { "src/new.ts": lines },
    });
    expect(result.status).toBe("fail");
    expect(result.totalLines).toBe(3);
  });

  it("matches artifact paths by unique suffix (symlinked root)", () => {
    const coverage = parseLcov("SF:/private/tmp/ws/src/a.ts\nDA:1,3\nend_of_record\n", "/tmp/ws");
    const result = evaluateCoverageGate({
      coverage,
      changedLines: { "src/a.ts": [1] },
    });
    expect(result.status).toBe("pass");
  });

  it("loads the newest artifact and honours notBeforeMs", () => {
    const root = mkdtempSync(join(tmpdir(), "jin-coverage-"));
    roots.push(root);
    mkdirSync(join(root, "coverage"), { recursive: true });
    writeFileSync(join(root, "coverage", "lcov.info"), "SF:src/old.ts\nDA:1,1\nend_of_record\n");
    writeFileSync(
      join(root, "coverage", "coverage-final.json"),
      JSON.stringify({
        [`${root}/src/new.ts`]: {
          statementMap: { 0: { start: { line: 1 } } },
          s: { 0: 1 },
        },
      }),
    );
    const old = new Date(Date.now() - 60_000);
    utimesSync(join(root, "coverage", "lcov.info"), old, old);
    const loaded = loadCoverageArtifact(root);
    expect(loaded?.path).toBe("coverage/coverage-final.json");
    expect([...(loaded?.coverage.keys() ?? [])]).toEqual(["src/new.ts"]);
    // An artifact older than the run being judged is not evidence.
    expect(loadCoverageArtifact(root, { notBeforeMs: Date.now() + 60_000 })).toBeNull();
  });
});
