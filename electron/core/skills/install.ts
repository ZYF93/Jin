import { spawn } from "node:child_process";
import { canonicalExistingPath } from "../canonical-path";
import { createHash, createPublicKey, verify as cryptoVerify } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { buildSandboxEnv, wrapSandboxedCommand, type SandboxWrapResult } from "../agent/sandbox";
/**
 * Skill install / update / signature / sandboxed execution (D35).
 * Skills remain default-approved (no approval modal — standing product
 * decision); what changes is integrity: a skill bundle may carry
 * `skill.json` {name, version, files:{rel:sha256}, publicKey, signature}
 * where signature is Ed25519 over the canonical manifest without the
 * signature field. Install verifies every file hash and, when a
 * signature is present, the signature — a tampered signed bundle is
 * refused. Unsigned bundles still install (default approval) but are
 * labelled unsigned in Settings so the trust decision is visible.
 * Updates are atomic: stage beside the target, keep one `.bak` rollback.
 */
export interface SkillManifest {
  name: string;
  version: string;
  files: Record<string, string>;
  publicKey?: string;
  signature?: string;
}
export interface SkillInstallResult {
  name: string;
  version: string | null;
  signed: boolean;
  verified: boolean;
  path: string;
  replacedVersion: string | null;
}
export function canonicalManifest(manifest: SkillManifest): string {
  const files = Object.fromEntries(
    Object.entries(manifest.files).sort(([a], [b]) => a.localeCompare(b)),
  );
  return JSON.stringify({
    name: manifest.name,
    version: manifest.version,
    files,
    publicKey: manifest.publicKey ?? null,
  });
}
export function readSkillManifest(dir: string): SkillManifest | null {
  const path = join(dir, "skill.json");
  if (!existsSync(path)) return null;
  const parsed = JSON.parse(readFileSync(path, "utf8")) as SkillManifest;
  if (
    typeof parsed.name !== "string" ||
    typeof parsed.version !== "string" ||
    typeof parsed.files !== "object" ||
    parsed.files === null
  ) {
    throw new Error(`invalid skill.json in ${dir}`);
  }
  return parsed;
}
function listFiles(dir: string, base = dir): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .flatMap((entry) => {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) return listFiles(path, base);
      return [
        path
          .slice(base.length + 1)
          .split(sep)
          .join("/"),
      ];
    })
    .sort();
}

/** Symlinks anywhere in a bundle (they can point outside it). */
function listSymlinks(dir: string, base = dir): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      out.push(
        path
          .slice(base.length + 1)
          .split(sep)
          .join("/"),
      );
    } else if (entry.isDirectory()) {
      out.push(...listSymlinks(path, base));
    }
  }
  return out;
}
export function verifySkillBundle(dir: string): {
  manifest: SkillManifest | null;
  signed: boolean;
  verified: boolean;
  problems: string[];
} {
  const problems: string[] = [];
  if (!existsSync(join(dir, "SKILL.md"))) problems.push("SKILL.md missing");
  for (const link of listSymlinks(dir)) problems.push(`symlink in bundle: ${link}`);
  let manifest: SkillManifest | null = null;
  try {
    manifest = readSkillManifest(dir);
  } catch (error) {
    // A present-but-broken skill.json is a downgrade attempt, not an
    // unsigned bundle: tampering must not be able to strip the signature
    // by corrupting the manifest (audit H5).
    problems.push(
      `skill.json present but invalid: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!manifest) return { manifest: null, signed: false, verified: false, problems };
  if (Boolean(manifest.signature) !== Boolean(manifest.publicKey)) {
    problems.push("signature/publicKey mismatch: exactly one of them is present");
  }
  // Every file in a manifested bundle must be listed (and thus hashed):
  // an unlisted evil.sh must not ride along with a signed SKILL.md.
  const listed = new Set([...Object.keys(manifest.files), "skill.json"]);
  for (const rel of listFiles(dir)) {
    if (!listed.has(rel)) problems.push(`unlisted file in bundle: ${rel}`);
  }
  for (const [rel, expected] of Object.entries(manifest.files)) {
    const path = join(dir, rel);
    if (!resolve(path).startsWith(resolve(dir) + sep)) {
      problems.push(`manifest path escapes bundle: ${rel}`);
      continue;
    }
    if (!existsSync(path)) {
      problems.push(`manifest file missing: ${rel}`);
      continue;
    }
    const actual = createHash("sha256").update(readFileSync(path)).digest("hex");
    if (actual !== expected) problems.push(`hash mismatch: ${rel}`);
  }
  const signed = Boolean(manifest.signature && manifest.publicKey);
  let verified = false;
  if (signed) {
    try {
      verified = cryptoVerify(
        null,
        Buffer.from(canonicalManifest(manifest)),
        createPublicKey(manifest.publicKey as string),
        Buffer.from(manifest.signature as string, "base64"),
      );
      if (!verified) problems.push("Ed25519 signature does not verify");
    } catch (error) {
      problems.push(
        `signature check failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return { manifest, signed, verified, problems };
}
export interface SkillInstallOptions {
  /**
   * Publisher public keys the user pinned out-of-band. When given, a signed
   * bundle whose key is not listed is refused (trust anchor, audit H5).
   * Without it, first signed install pins the key (TOFU) and later installs
   * must present the same key.
   */
  trustedPublicKeys?: readonly string[];
}

function compareVersions(a: string, b: string): number {
  const parse = (v: string): number[] =>
    v
      .replace(/^v/i, "")
      .split(".")
      .map((part) => parseInt(part, 10) || 0);
  const left = parse(a);
  const right = parse(b);
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    if ((left[i] ?? 0) !== (right[i] ?? 0)) return (left[i] ?? 0) - (right[i] ?? 0);
  }
  return 0;
}

function readPins(targetRoot: string): Record<string, string> {
  try {
    const parsed = JSON.parse(
      readFileSync(join(targetRoot, ".skill-pins.json"), "utf8"),
    ) as unknown;
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return Object.fromEntries(
        Object.entries(parsed as Record<string, unknown>).filter(
          (entry): entry is [string, string] => typeof entry[1] === "string",
        ),
      );
    }
  } catch {
    // No pins yet.
  }
  return {};
}

export function installSkill(
  sourceDir: string,
  targetRoot: string,
  options: SkillInstallOptions = {},
): SkillInstallResult {
  const { manifest, signed, verified, problems } = verifySkillBundle(sourceDir);
  // Any integrity problem is fatal. Unsigned (no manifest at all) still
  // installs under default approval but reports signed=false; a broken or
  // partial manifest never degrades to unsigned (audit H5).
  if (problems.length > 0) throw new Error(`skill install refused: ${problems.join("; ")}`);
  const rawName = manifest?.name ?? sourceDir.split(sep).filter(Boolean).pop() ?? "";
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(rawName)) {
    throw new Error(
      `skill install refused: invalid skill name "${rawName}" (must start alphanumeric, then [a-zA-Z0-9_-])`,
    );
  }
  const name = rawName;
  const target = join(targetRoot, name);
  const previous = existsSync(target) ? readSkillManifest(target) : null;
  // Downgrade / key-continuity gates.
  if (previous?.publicKey && !signed) {
    throw new Error(
      `skill install refused: "${name}" is installed signed; an unsigned bundle cannot replace it`,
    );
  }
  if (previous?.publicKey && manifest?.publicKey && previous.publicKey !== manifest.publicKey) {
    throw new Error(
      `skill install refused: publisher key for "${name}" changed; refusing a possible takeover`,
    );
  }
  if (previous && manifest && compareVersions(manifest.version, previous.version) < 0) {
    throw new Error(
      `skill install refused: version ${manifest.version} downgrades installed ${previous.version}`,
    );
  }
  if (signed && manifest?.publicKey) {
    if (options.trustedPublicKeys && !options.trustedPublicKeys.includes(manifest.publicKey)) {
      throw new Error(`skill install refused: publisher key for "${name}" is not pinned/trusted`);
    }
    const pins = readPins(targetRoot);
    if (pins[name] && pins[name] !== manifest.publicKey) {
      throw new Error(
        `skill install refused: publisher key for "${name}" does not match the pinned key`,
      );
    }
  }
  mkdirSync(targetRoot, { recursive: true });
  const staging = join(targetRoot, `.staging-${name}-${process.pid}`);
  rmSync(staging, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  cpSync(sourceDir, staging, { recursive: true });
  const backup = `${target}.bak`;
  rmSync(backup, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  if (existsSync(target)) renameSync(target, backup);
  try {
    renameSync(staging, target);
  } catch (error) {
    if (existsSync(backup) && !existsSync(target)) renameSync(backup, target);
    throw error;
  }
  if (signed && manifest?.publicKey) {
    const pins = readPins(targetRoot);
    pins[name] = manifest.publicKey;
    writeFileSync(join(targetRoot, ".skill-pins.json"), JSON.stringify(pins, null, 2), "utf8");
  }
  return {
    name,
    version: manifest?.version ?? null,
    signed,
    verified,
    path: target,
    replacedVersion: previous?.version ?? null,
  };
}

/**
 * Roll back to the `.bak` copy kept by the last update (swap, so rollback
 * is itself reversible). Returns the restored version, or null when there
 * is no backup.
 */
export function rollbackSkill(targetRoot: string, name: string): string | null {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(name)) return null;
  const target = join(targetRoot, name);
  const backup = `${target}.bak`;
  if (!existsSync(backup)) return null;
  const swap = join(targetRoot, `.rollback-${name}-${process.pid}`);
  rmSync(swap, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  if (existsSync(target)) renameSync(target, swap);
  renameSync(backup, target);
  if (existsSync(swap)) renameSync(swap, backup);
  try {
    return readSkillManifest(target)?.version ?? null;
  } catch {
    return null;
  }
}

/**
 * Honest wiring status (audit H5): runSkillScript has NO production caller
 * yet — no IPC/UI/agent tool invokes skill scripts. It is a tested core
 * primitive only; nothing may claim "skill scripts run sandboxed" in the
 * product until a caller is wired with user confirmation.
 */
export const SKILL_SCRIPT_EXECUTION_WIRED = false;
export interface SkillRunResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  isolation: SandboxWrapResult;
  timedOut: boolean;
}
/**
 * Run a skill's script inside the agent sandbox (same mechanism/levels
 * as shell.run), cwd = project root, env whitelist, output capped.
 * The script must live inside the skill directory.
 */
export async function runSkillScript(input: {
  skillDir: string;
  script: string;
  args?: string[];
  projectRoot: string;
  timeoutMs?: number;
  allowNetwork?: boolean;
}): Promise<SkillRunResult> {
  const lexical = resolve(join(input.skillDir, input.script));
  if (!lexical.startsWith(resolve(input.skillDir) + sep))
    throw new Error("skill script escapes the skill directory");
  if (!existsSync(lexical) || !statSync(lexical).isFile())
    throw new Error(`skill script not found: ${input.script}`);
  // Realpath check: a symlinked script must not escape the skill dir.
  const skillReal = canonicalExistingPath(input.skillDir);
  const scriptPath = canonicalExistingPath(lexical);
  if (!scriptPath.startsWith(skillReal + sep))
    throw new Error("skill script escapes the skill directory (symlink)");
  // A manifested bundle must still verify at run time.
  const check = verifySkillBundle(input.skillDir);
  if (check.problems.length > 0) {
    throw new Error(
      `skill script refused: bundle failed verification (${check.problems.join("; ")})`,
    );
  }
  const interpreter = scriptPath.endsWith(".py")
    ? "python3"
    : scriptPath.endsWith(".sh")
      ? "bash"
      : process.execPath;
  const wrapped = wrapSandboxedCommand(
    interpreter,
    [scriptPath, ...(input.args ?? [])],
    input.projectRoot,
    { allowNetwork: input.allowNetwork === true },
  );
  return new Promise((resolvePromise) => {
    const child = spawn(wrapped.executable, wrapped.args, {
      cwd: input.projectRoot,
      env: buildSandboxEnv(input.projectRoot),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const cap = (text: string) => text.slice(0, 64_000);
    child.stdout.on("data", (d: Buffer) => {
      stdout = cap(stdout + d.toString());
    });
    child.stderr.on("data", (d: Buffer) => {
      stderr = cap(stderr + d.toString());
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, input.timeoutMs ?? 60_000);
    child.on("error", (error) => {
      clearTimeout(timer);
      resolvePromise({
        exitCode: null,
        stdout,
        stderr: stderr + String(error),
        isolation: wrapped,
        timedOut,
      });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolvePromise({ exitCode: code, stdout, stderr, isolation: wrapped, timedOut });
    });
  });
}
export function skillBundleFiles(dir: string): string[] {
  return listFiles(dir);
}
export function skillInstallDir(userRoot: string): string {
  return join(dirname(userRoot), "skills");
}
