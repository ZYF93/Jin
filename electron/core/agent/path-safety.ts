const BLOCKED_ROOTS = new Set(["dist", "dist-electron", "release"]);
/** Blocked at ANY depth: a nested package's .git/hooks or node_modules is
 * just as executable as the root one, and a nested .jin can shadow config. */
const BLOCKED_SEGMENTS = new Set([".git", ".jin", "node_modules"]);
/** Credential files the agent must never read/write through staging. */
const SENSITIVE_BASENAMES = new Set([
  ".env",
  ".npmrc",
  ".netrc",
  ".git-credentials",
  ".pypirc",
  "credentials.json",
  "service-account.json",
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
  "id_dsa",
]);
const SENSITIVE_EXTENSIONS = [".pem", ".key", ".p12", ".pfx", ".keystore"];
const ENV_TEMPLATE = /^\.env\.(?:example|sample|template|dist)$/i;
const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

export function isSensitiveProjectPath(relativePath: string): boolean {
  const base = relativePath.replace(/\\/g, "/").split("/").pop() ?? "";
  const lower = base.toLowerCase().replace(/[. ]+$/, "");
  if (ENV_TEMPLATE.test(lower)) return false;
  if (lower.startsWith(".env.")) return true;
  if (SENSITIVE_BASENAMES.has(lower)) return true;
  return SENSITIVE_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

/**
 * Normalize a project-relative path and reject anything that could escape the
 * workspace or touch Jin/Git/toolchain internals. Every staging layer and the
 * final writer use this rule, so a generated edit can never become a write the
 * approval-bound coder would refuse.
 *
 * Equivalent spellings collapse to one canonical path (`./a/b`, `a/./b` and
 * `a//b` all become `a/b`), so scope checks compare canonical paths and do not
 * false-reject a file the model addressed with redundant segments. Any `..`
 * segment is rejected outright, even one that would stay inside the project:
 * the model can always retry with the canonical path, and rejecting keeps the
 * rule independent of symlink resolution.
 *
 * Case-insensitive spellings are blocked too (`.GIT/hooks`, `.Env` resolve to
 * the same file on macOS/Windows), as are Windows trailing dot/space and
 * alternate-data-stream spellings (`.env.`, `file.txt:stream`) and reserved
 * device names.
 */
export function normalizeProjectPath(relativePath: string): string {
  const slashed = relativePath.replace(/\\/g, "/");
  if (!slashed || slashed.includes("\0") || slashed.startsWith("/") || /^[A-Za-z]:/.test(slashed)) {
    throw new Error(`Unsafe file path: ${relativePath}`);
  }
  const parts = slashed.split("/").filter((part) => part !== "" && part !== ".");
  if (parts.length === 0) {
    throw new Error(`Unsafe file path: ${relativePath}`);
  }
  for (const part of parts) {
    // Windows strips trailing dots/spaces and treats `name:stream` as an
    // alternate data stream of `name`; judge the name Windows would open.
    const effective = (part.split(":")[0] ?? "").replace(/[. ]+$/, "");
    if (
      part === ".." ||
      effective === ".." ||
      part.includes(":") ||
      WINDOWS_RESERVED.test(part) ||
      BLOCKED_SEGMENTS.has(effective.toLowerCase())
    ) {
      throw new Error(`Refusing to write Jin/Git/toolchain path: ${relativePath}`);
    }
  }
  if (BLOCKED_ROOTS.has((parts[0] ?? "").toLowerCase())) {
    throw new Error(`Refusing to write Jin/Git/toolchain path: ${relativePath}`);
  }
  if (isSensitiveProjectPath(parts.join("/"))) {
    throw new Error(
      `Refusing to access credential file: ${relativePath} ` +
        `(use an .env.example template or an environment variable instead)`,
    );
  }
  return parts.join("/");
}

/** True when a path is safe to use as a project-relative write target. */
export function isProjectPath(relativePath: string): boolean {
  try {
    normalizeProjectPath(relativePath);
    return true;
  } catch {
    return false;
  }
}

export { BLOCKED_ROOTS, BLOCKED_SEGMENTS };
