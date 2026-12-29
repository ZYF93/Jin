import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import {
  buildEvidencePack,
  readEvidencePack,
  redactText,
  replayEvidencePack,
  writeEvidencePack,
} from "./evidence-pack";
import { SCAN_REPLAY_SCENARIOS } from "./scan-replay";
describe("D26 scan evidence packs", () => {
  it("redacts keys, bearer tokens and absolute roots", () => {
    const { text, redactions } = redactText(
      "key sk-1234567890abcdefghij at /home/u/proj/x.ts Bearer abcdefghijklmnop",
      ["/home/u/proj"],
    );
    expect(text).not.toContain("sk-1234");
    expect(text).not.toContain("/home/u/proj");
    expect(redactions).toBeGreaterThanOrEqual(3);
  });
  it("records, writes, reads back and replays at zero live token cost", async () => {
    const scenario = SCAN_REPLAY_SCENARIOS[0];
    const pack = buildEvidencePack({
      id: "recorded-code",
      title: scenario.title,
      model: "test-model",
      files: scenario.files,
      answers: scenario.answers,
      expect: scenario.expect,
    });
    const dir = mkdtempSync(join(tmpdir(), "jin-evidence-"));
    try {
      const path = join(dir, "recorded-code.evidence.json");
      writeEvidencePack(path, pack);
      expect(readFileSync(path, "utf8")).toContain("jin-scan-evidence/1");
      const loaded = readEvidencePack(path);
      const replay = await replayEvidencePack(loaded);
      expect(replay.violations).toEqual([]);
      expect(replay.modelCalls).toBeGreaterThan(0);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});
