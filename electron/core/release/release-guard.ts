import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { checkSigningConfig, type SigningReport } from "../diagnostics/signing-check";
/**
 * Release guard (D21): one gate before publishing artifacts.
 * - SHA256SUMS generation + verification over installer artifacts.
 * - electron-updater metadata (latest*.yml) must exist per shipped platform.
 * - Signing: default mode reports warnings; --strict fails on them.
 *   Certificates/notarization credentials are a USER decision (Apple
 *   Developer ID, Windows cert) — this guard can only state their absence
 *   loudly, never conjure them. Strict mode is for after they exist.
 */
export interface ReleaseFinding {
  level: "ok" | "warn" | "error";
  message: string;
}
export interface ReleaseGuardReport {
  findings: ReleaseFinding[];
  ok: boolean;
  strict: boolean;
  signing: SigningReport;
}
const ARTIFACT_RE = /\.(?:dmg|zip|exe|AppImage|deb|rpm|msi|blockmap)$/i;
export function listArtifacts(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => ARTIFACT_RE.test(name) && statSync(join(dir, name)).isFile())
    .sort();
}
export function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}
export function checksumsText(dir: string, files = listArtifacts(dir)): string {
  return files.map((name) => `${sha256File(join(dir, name))}  ${name}`).join("\n") + "\n";
}
export function writeChecksums(dir: string): string {
  const path = join(dir, "SHA256SUMS");
  writeFileSync(path, checksumsText(dir), "utf8");
  return path;
}
export function verifyChecksums(dir: string): ReleaseFinding[] {
  const path = join(dir, "SHA256SUMS");
  if (!existsSync(path))
    return [
      {
        level: "error",
        message: "SHA256SUMS missing; run release-guard --write-checksums before publishing.",
      },
    ];
  const findings: ReleaseFinding[] = [];
  const listed = new Set<string>();
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    const match = line.match(/^([0-9a-f]{64})\s+\*?(.+)$/i);
    if (!match) continue;
    const [, expected, name] = match;
    listed.add(name);
    const file = join(dir, basename(name));
    if (!existsSync(file))
      findings.push({ level: "error", message: `SHA256SUMS lists missing file ${name}` });
    else if (sha256File(file) !== expected.toLowerCase())
      findings.push({ level: "error", message: `checksum mismatch: ${name}` });
  }
  for (const artifact of listArtifacts(dir)) {
    if (!listed.has(artifact))
      findings.push({ level: "error", message: `artifact not in SHA256SUMS: ${artifact}` });
  }
  if (findings.length === 0)
    findings.push({ level: "ok", message: `SHA256SUMS verifies (${listed.size} artifacts)` });
  return findings;
}
export function runReleaseGuard(input: {
  dir: string;
  builderConfig: unknown;
  env?: Record<string, string | undefined>;
  strict?: boolean;
  platforms?: Array<"mac" | "win" | "linux">;
}): ReleaseGuardReport {
  const strict = input.strict ?? false;
  const findings: ReleaseFinding[] = [];
  const artifacts = listArtifacts(input.dir);
  if (artifacts.length === 0)
    findings.push({ level: "error", message: `no installer artifacts in ${input.dir}` });
  else
    findings.push({
      level: "ok",
      message: `${artifacts.length} artifacts: ${artifacts.join(", ")}`,
    });
  findings.push(...verifyChecksums(input.dir));
  const ymlFor = { mac: "latest-mac.yml", win: "latest.yml", linux: "latest-linux.yml" } as const;
  for (const platform of input.platforms ?? []) {
    const yml = ymlFor[platform];
    findings.push(
      existsSync(join(input.dir, yml))
        ? { level: "ok", message: `updater metadata ${yml} present` }
        : {
            level: "error",
            message: `updater metadata ${yml} missing for ${platform}; auto-update would silently fail`,
          },
    );
  }
  const signing = checkSigningConfig(input.builderConfig, input.env ?? {});
  for (const finding of signing.findings) {
    findings.push({
      level: finding.level,
      message: `signing/${finding.platform}: ${finding.message}`,
    });
  }
  const hasError = findings.some((f) => f.level === "error");
  const hasWarn = findings.some((f) => f.level === "warn");
  return { findings, ok: !hasError && (!strict || !hasWarn), strict, signing };
}
export function formatReleaseGuard(report: ReleaseGuardReport): string {
  const lines = report.findings.map(
    (f) => `[${f.level === "ok" ? "ok  " : f.level === "warn" ? "WARN" : "ERR "}] ${f.message}`,
  );
  lines.push(
    report.ok
      ? `release guard PASS${report.strict ? " (strict)" : ""}`
      : `release guard FAIL${report.strict ? " (strict: warnings fail)" : ""}`,
  );
  if (!report.strict && report.findings.some((f) => f.level === "warn")) {
    lines.push(
      "note: warnings above (signing certificates / notarization) need user-provisioned credentials; re-run with --strict once they exist.",
    );
  }
  return lines.join("\n");
}
