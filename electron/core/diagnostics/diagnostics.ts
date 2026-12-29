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
  projectRoot?: string | null;
  logTails?: Array<{ name: string; text: string }>;
  crashDumps?: Array<{ name: string; sizeBytes: number; modifiedAt: string }>;
  homeDir?: string;
}

const SECRET_KEY = /(api[-_]?key|secret|token|password|authorization|credential|private)/i;
const SECRET_VALUE =
  /\b(sk-[A-Za-z0-9_-]{8,}|Bearer\s+[A-Za-z0-9._-]{8,}|ghp_[A-Za-z0-9]{8,}|xox[baprs]-[A-Za-z0-9-]{8,})/g;

export function scrubText(text: string, homeDir?: string): string {
  let scrubbed = text.replace(SECRET_VALUE, "[redacted]");
  if (homeDir) scrubbed = scrubbed.split(homeDir).join("~");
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
      if (SECRET_KEY.test(key) && typeof entry !== "boolean") {
        out[key] = "[redacted]";
      } else {
        out[key] = redactValue(entry, homeDir, depth + 1);
      }
    }
    return out;
  }
  return value;
}

const MAX_LOG_TAIL_CHARS = 20_000;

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
    crashDumps: input.crashDumps ?? [],
    logTails: (input.logTails ?? []).map((tail) => ({
      name: tail.name,
      text: scrubText(tail.text.slice(-MAX_LOG_TAIL_CHARS), input.homeDir),
    })),
  };
}

export function diagnosticsFileName(date = new Date()): string {
  return `jin-diagnostics-${date.toISOString().replace(/[:.]/g, "-")}.json`;
}
