import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { runProjectChecks } from "./verify";

function projectWithSlowTest(): string {
  const root = mkdtempSync(join(tmpdir(), "jin-verify-"));
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({
      name: "fixture",
      private: true,
      scripts: { test: 'node -e "setTimeout(() => {}, 5000)"' },
    }),
    "utf8",
  );
  return root;
}

describe("runProjectChecks cancellation", () => {
  it("kills the running check script on abort and rejects", async () => {
    const root = projectWithSlowTest();
    try {
      const controller = new AbortController();
      const started = Date.now();
      const pending = runProjectChecks(root, controller.signal);
      setTimeout(() => controller.abort(), 150);
      await expect(pending).rejects.toThrow(/cancel/i);
      // Far below the script's 5s runtime and the 180s check timeout.
      expect(Date.now() - started).toBeLessThan(4_000);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects immediately when already aborted, running nothing", async () => {
    const root = projectWithSlowTest();
    try {
      const controller = new AbortController();
      controller.abort();
      const started = Date.now();
      await expect(runProjectChecks(root, controller.signal)).rejects.toThrow(/cancel/i);
      expect(Date.now() - started).toBeLessThan(1_000);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
