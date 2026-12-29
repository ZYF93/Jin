/**
 * Scan evidence-pack entry (audit H8: recording channel did not exist).
 *
 *   pnpm scan:evidence -- --record <recording.json> --out <pack.evidence.json>
 *     Build a redacted evidence pack from a recorded real scan.
 *     recording.json: { id, title, model, files, answers, expect,
 *     projectRoot? } — files/answers/expect as in scan-replay.ts
 *     (ReplayFile / ReplayAnswer / ScanReplayExpectation). Redaction
 *     is mandatory and fail-closed (see evidence-pack.ts); a pack that
 *     still contains secret-shaped content is refused, not written.
 *   pnpm scan:evidence -- --replay <pack.evidence.json>
 *     Replay at zero token cost; exit 1 on expectation violations.
 *   pnpm scan:evidence -- --replay-dir <dir>
 *     Replay every *.evidence.json in a directory (CI regression gate).
 */
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import {
  buildEvidencePack,
  listEvidencePacks,
  readEvidencePack,
  replayEvidencePack,
  writeEvidencePack,
  type EvidencePack,
} from "../electron/core/scan/evidence-pack";

const args = process.argv.slice(2);
const value = (flag: string): string | undefined => {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
};

async function replay(pack: EvidencePack): Promise<boolean> {
  const outcome = await replayEvidencePack(pack);
  console.log(
    `${outcome.violations.length === 0 ? "PASS" : "FAIL"} ${pack.id} ` +
      `(model=${pack.model}, recorded=${pack.recordedAt}, redactions=${pack.redactions}, ` +
      `replayedTokens=${outcome.replayedTokens}, modelCalls=${outcome.modelCalls})`,
  );
  for (const violation of outcome.violations) console.error(`  - ${violation}`);
  return outcome.violations.length === 0;
}

if (value("--record")) {
  const recordingPath = value("--record")!;
  const out = value("--out");
  if (!out) {
    console.error("usage: scan-evidence --record <recording.json> --out <pack.evidence.json>");
    process.exit(2);
  }
  const { readFileSync } = await import("node:fs");
  const recording = JSON.parse(readFileSync(recordingPath, "utf8")) as Parameters<
    typeof buildEvidencePack
  >[0];
  const pack = buildEvidencePack(recording);
  writeEvidencePack(out, pack);
  console.log(
    `evidence pack written: ${out} (id=${pack.id}, redactions=${pack.redactions}); ` +
      "replay it with --replay to prove it before committing",
  );
  process.exit(0);
}

if (value("--replay")) {
  process.exit((await replay(readEvidencePack(value("--replay")!))) ? 0 : 1);
}

if (value("--replay-dir")) {
  const dir = value("--replay-dir")!;
  if (!existsSync(dir)) {
    console.error(`evidence dir ${dir} does not exist; nothing replayed (not a pass)`);
    process.exit(2);
  }
  const packs = listEvidencePacks(dir, readdirSync(dir));
  if (packs.length === 0) {
    console.error(`no *.evidence.json packs in ${dir}; nothing replayed (not a pass)`);
    process.exit(2);
  }
  let ok = true;
  for (const pack of packs) ok = (await replay(pack)) && ok;
  console.log(`evidence replay: ${packs.length} pack(s) from ${join(dir)}`);
  process.exit(ok ? 0 : 1);
}

console.error(
  "usage: scan-evidence --record <recording.json> --out <pack> | --replay <pack> | --replay-dir <dir>",
);
process.exit(2);
