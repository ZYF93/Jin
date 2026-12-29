import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { scanLineForSecrets } from "../agent/secret-scan";
import {
  runScanReplay,
  type ReplayAnswer,
  type ReplayFile,
  type ScanReplayExpectation,
  type ScanReplayScenario,
} from "./scan-replay";
/**
 * Real-scan evidence packs (D26): record a REAL scan's model answers into
 * a redacted fixture, then replay it forever at zero token cost through
 * the existing scan-replay harness. This is how a scan that burned real
 * tokens on a user's machine becomes a regression test: capture once,
 * replay in CI, never re-bill.
 *
 * Redaction is mandatory and fail-closed: home/project absolute paths,
 * API-key-shaped strings (secret-scan patterns) and bearer tokens are
 * replaced before anything is written; a pack that still contains a
 * secret-shaped line after redaction is refused, not written.
 */
export interface EvidencePack {
  format: "jin-scan-evidence/1";
  id: string;
  title: string;
  recordedAt: string;
  /** Model/provider labels only — never keys or base URLs with credentials. */
  model: string;
  files: ReplayFile[];
  answers: ReplayAnswer[];
  expect: ScanReplayExpectation;
  redactions: number;
}
const TOKEN_PATTERNS: RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,
  /\bBearer\s+[A-Za-z0-9._-]{12,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bghp_[A-Za-z0-9]{20,}\b/g,
  /([?&](?:api[_-]?key|token|secret)=)[^&\s"']+/gi,
];
export function redactText(
  text: string,
  roots: string[] = [],
): { text: string; redactions: number } {
  let redactions = 0;
  let out = text;
  for (const root of [homedir(), ...roots].filter(Boolean).sort((a, b) => b.length - a.length)) {
    if (out.includes(root)) {
      redactions += out.split(root).length - 1;
      out = out.split(root).join("<root>");
    }
  }
  for (const pattern of TOKEN_PATTERNS) {
    out = out.replace(pattern, (_match, prefix?: string) => {
      redactions++;
      return prefix ? `${prefix}<redacted>` : "<redacted>";
    });
  }
  return { text: out, redactions };
}
function redactValue(value: unknown, roots: string[], counter: { n: number }): unknown {
  if (typeof value === "string") {
    const r = redactText(value, roots);
    counter.n += r.redactions;
    return r.text;
  }
  if (Array.isArray(value)) return value.map((item) => redactValue(item, roots, counter));
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, redactValue(v, roots, counter)]),
    );
  }
  return value;
}
export function buildEvidencePack(input: {
  id: string;
  title: string;
  model: string;
  files: ReplayFile[];
  answers: ReplayAnswer[];
  expect: ScanReplayExpectation;
  projectRoot?: string;
  recordedAt?: string;
}): EvidencePack {
  const counter = { n: 0 };
  const roots = input.projectRoot ? [input.projectRoot] : [];
  const pack: EvidencePack = {
    format: "jin-scan-evidence/1",
    id: input.id,
    title: input.title,
    recordedAt: input.recordedAt ?? new Date().toISOString(),
    model: input.model,
    files: redactValue(input.files, roots, counter) as ReplayFile[],
    answers: redactValue(input.answers, roots, counter) as ReplayAnswer[],
    expect: input.expect,
    redactions: 0,
  };
  pack.redactions = counter.n;
  assertPackClean(pack);
  return pack;
}
/** Refuse a pack that still carries secret-shaped content after redaction. */
export function assertPackClean(pack: EvidencePack): void {
  const text = JSON.stringify(pack);
  for (const line of text.split("\n")) {
    const findings = scanLineForSecrets(line, 1);
    if (findings.length > 0)
      throw new Error(`evidence pack refused: secret-shaped content remains (${findings[0].kind})`);
  }
  if (/\bsk-[A-Za-z0-9_-]{16,}\b/.test(text))
    throw new Error("evidence pack refused: api-key-shaped string remains");
}
export function writeEvidencePack(path: string, pack: EvidencePack): void {
  assertPackClean(pack);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(pack, null, 2) + "\n", "utf8");
}
export function readEvidencePack(path: string): EvidencePack {
  const parsed = JSON.parse(readFileSync(path, "utf8")) as EvidencePack;
  if (parsed.format !== "jin-scan-evidence/1")
    throw new Error(`not a jin-scan-evidence/1 pack: ${path}`);
  assertPackClean(parsed);
  return parsed;
}
export function packToScenario(pack: EvidencePack): ScanReplayScenario {
  return {
    id: pack.id,
    title: pack.title,
    files: pack.files,
    answers: pack.answers,
    expect: pack.expect,
  };
}
/** Replay a pack at zero token cost; returns expectation violations. */
export async function replayEvidencePack(
  pack: EvidencePack,
): Promise<{ violations: string[]; replayedTokens: number; modelCalls: number }> {
  const outcome = await runScanReplay(packToScenario(pack));
  return {
    violations: outcome.violations,
    replayedTokens: outcome.replayedTokens,
    modelCalls: outcome.calls.length,
  };
}
export function evidencePackPath(fixturesDir: string, id: string): string {
  return join(fixturesDir, `${id.replace(/[^a-z0-9_-]+/gi, "-")}.evidence.json`);
}
export function listEvidencePacks(fixturesDir: string, names: string[]): EvidencePack[] {
  return names
    .filter((name) => name.endsWith(".evidence.json") && existsSync(join(fixturesDir, name)))
    .map((name) => readEvidencePack(join(fixturesDir, name)));
}
