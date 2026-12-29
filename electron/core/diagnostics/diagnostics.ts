/**
 * Crash diagnostics bundle (batch 17).
 *
 * One redacted JSON document a user can attach to a bug report: app and
 * runtime versions, platform, settings shape (never secrets), RAG
 * execution status, recent log tails and crash-dump inventory. Redaction
 * is by construction plus a scrub pass: known secret-bearing keys are
 * dropped, bearer/api-key-looking values and home-directory paths are
 * masked in free text, and log tails are clipped. Nothing here uploads
 * anywhere; export is a local save dialog in main.
 */

export interface DiagnosticsInput {
  generatedAt: string;
  appVersion: string;
  packaged: boolean;
  platform: string;
  arch: string;
  versions: Record<string, string | undefined>;
  /** Settings as exposed to the renderer (already secret-free) or raw. */
  settings: unknown;
  rag?: unknown;
  /** Live sandbox isolation levels (fail-open signal), when known. */
  sandbox?: unknown;
  /** Usage/cache metrics summary (tokens, hit rate, savings). */
  usage?: unknown;
  /** Agent phase/message at export time. */
  agent?: unknown;
  /** Open window count (multi-window sessions). */
  windowCount?: number;
  projectRoot?: string | null;
  logTails?: Array<{ name: string; text: string }>;
  crashDumps?: Array<{ name: string; sizeBytes: number; modifiedAt: string }>;
  homeDir?: string;
}

const SECRET_KEY =
  /(api[-_]?key|apikey|secret|token|password|passwd|passphrase|authorization|auth|credential|private|cookie|session|bearer|dsn|connection[-_]?string|access[-_]?key|client[-_]?secret)/i;
// Identity / endpoint values are personal or infrastructure data: keep the
// shape (present/absent) but not the value (audit M24).
const IDENTITY_KEY = /^(actorId|email|name|baseUrl|feedUrl|searchEndpoint|identity)$/i;
// Known credential formats + credential-bearing URL/query/header shapes.
// Diagnostics are meant to be attached to bug reports, so scrub broadly:
// a false redaction costs a little debuggability, a miss costs a key.
const SECRET_VALUE_PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\b(?:sk-(?:ant-|proj-)?|ghp_|gho_|ghu_|ghs_|ghr_|github_pat_|glpat-|npm_|pypi-|hf_|gsk_|xox[baprs]-)[A-Za-z0-9_-]{8,}/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}/g,
  /\b[rs]k_(?:live|test)_[A-Za-z0-9]{16,}/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\bBasic\s+[A-Za-z0-9+/=]{12,}/g,
  // scheme://user:password@host
  /([a-z][a-z0-9+.-]*:\/\/[^\s/@:]+:)[^\s/@]+@/gi,
  // ?api_key=… &token=… etc. in URLs and query strings
  /([?&](?:api[-_]?key|access[-_]?token|token|secret|password|auth|key)=)[^&\s"']+/gi,
  // key=value / key: value credential assignments in free text, including
  // quoted JSON/header forms: {"apiKey":"…"}, apiKey: "…", {"Authorization":"…"}
  /(["']?\b(?:api[-_]?key|secret|token|password|passwd|pwd|passphrase|authorization|cookie|session|credential|access[-_]?key|client[-_]?secret|sig|signature)[A-Za-z0-9_-]*["']?\s*[:=]\s*["']?)[^\s"',;}\]]+/gi,
  // sig=/access_key=/pwd= query-style assignments
  /([?&](?:sig|signature|access[-_]?key|pwd|passwd|password|secret|token|api[-_]?key|auth)=)[^&\s"']+/gi,
  // email addresses and identity-ish values in free text
  /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
];

export function scrubText(text: string, homeDir?: string): string {
  let scrubbed = text;
  for (const pattern of SECRET_VALUE_PATTERNS) {
    scrubbed = scrubbed.replace(pattern, (match, prefix: unknown) =>
      typeof prefix === "string" && match.startsWith(prefix)
        ? `${prefix}[redacted]${prefix.includes("://") ? "@" : ""}`
        : "[redacted]",
    );
  }
  if (homeDir) {
    scrubbed = scrubbed.split(homeDir).join("~");
    // Windows spelling of the same home (backslashes) in log text.
    scrubbed = scrubbed.split(homeDir.replace(/\//g, "\\")).join("~");
  }
  // Other users' home directories too — a log line naming a colleague's
  // path is still personal data in a bug-report attachment.
  scrubbed = scrubbed
    .replace(/\/(?:Users|home)\/[^/\s"']+/g, "~")
    .replace(/[A-Za-z]:\\Users\\[^\\\s"']+/g, "~");
  return scrubbed;
}

export function redactValue(value: unknown, homeDir?: string, depth = 0): unknown {
  if (depth > 8) return "[truncated]";
  if (typeof value === "string") return scrubText(value, homeDir);
  if (Array.isArray(value))
    return value.slice(0, 100).map((entry) => redactValue(entry, homeDir, depth + 1));
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      // hasApiKey-style booleans are diagnostic gold and safe; values are not.
      // customHeaders: every value is redacted whatever the header name —
      // an innocuous-looking X-Custom header routinely carries the token.
      if (/^custom[-_]?headers?$/i.test(key) && typeof entry === "object" && entry !== null) {
        out[key] = Object.fromEntries(
          Object.keys(entry as Record<string, unknown>).map((name) => [name, "[redacted]"]),
        );
      } else if (SECRET_KEY.test(key) && typeof entry !== "boolean") {
        out[key] = "[redacted]";
      } else if (IDENTITY_KEY.test(key) && typeof entry === "string" && entry) {
        // Keep only the origin for URLs (debuggability), drop the rest.
        try {
          out[key] = new URL(entry).origin;
        } catch {
          out[key] = "[redacted]";
        }
      } else {
        out[key] = redactValue(entry, homeDir, depth + 1);
      }
    }
    return out;
  }
  return value;
}

const MAX_LOG_TAIL_CHARS = 8_000;

export function buildDiagnosticsBundle(input: DiagnosticsInput): Record<string, unknown> {
  return {
    kind: "jin-diagnostics",
    schemaVersion: 1,
    generatedAt: input.generatedAt,
    app: { version: input.appVersion, packaged: input.packaged },
    runtime: {
      platform: input.platform,
      arch: input.arch,
      versions: Object.fromEntries(
        Object.entries(input.versions).filter(([, value]) => value !== undefined),
      ),
    },
    projectRoot: input.projectRoot ? scrubText(input.projectRoot, input.homeDir) : null,
    settings: redactValue(input.settings, input.homeDir),
    rag: redactValue(input.rag ?? null, input.homeDir),
    sandbox: redactValue(input.sandbox ?? null, input.homeDir),
    usage: redactValue(input.usage ?? null, input.homeDir),
    agent: redactValue(input.agent ?? null, input.homeDir),
    windowCount: input.windowCount ?? null,
    crashDumps: (input.crashDumps ?? []).map((dump) => ({
      ...dump,
      name: scrubText(dump.name, input.homeDir),
    })),
    logTailWarning:
      "Log tails may contain prompt/response previews (your code and conversation). " +
      "Review this bundle before sharing it.",
    logTails: (input.logTails ?? []).slice(0, 2).map((tail) => ({
      name: scrubText(tail.name, input.homeDir),
      text: scrubText(tail.text.slice(-MAX_LOG_TAIL_CHARS), input.homeDir),
    })),
  };
}

export function diagnosticsFileName(date = new Date()): string {
  return `jin-diagnostics-${date.toISOString().replace(/[:.]/g, "-")}.json`;
}
