/**
 * Secret scanning for agent-produced diffs / staged edits.
 *
 * Scope and honesty: this is a high-confidence pattern gate, not a
 * general secret detector. It catches the formats that must never land
 * in a project tree from an agent edit — private keys, cloud/provider
 * token formats, and credential-looking assignments with a literal
 * high-entropy value — on ADDED lines only, so editing a file that
 * already contains a secret does not re-flag the pre-existing line
 * (removing it is still welcome; keeping it is the user's existing
 * state, not this diff's doing). Findings are redacted: the matched
 * value never appears in errors, logs or model feedback beyond a
 * 4-character prefix. Placeholders (`example`, `xxx`, `${VAR}`,
 * `process.env.…`, `<your-key>`) and an explicit `jin-allow-secret`
 * comment on the same line (for test fixtures with fake credentials)
 * are exempt only when the placeholder is the whole value. There is NO
 * self-signed exemption: an agent-written `jin-allow-secret` comment used
 * to exempt any line, including a real private key, so the marker is now
 * honoured only in test/fixture paths and only for generic
 * credential-assignment findings — never for a recognised token format or
 * a private key. Fake fixtures should use obviously fake values that do
 * not match a real format.
 */

export interface SecretFinding {
  /** Project-relative path, when known. */
  path?: string;
  /** 1-based line number within the scanned content/diff hunk. */
  line: number;
  /** Pattern kind, e.g. "private-key", "github-token". */
  kind: string;
  /** Redacted preview: first 4 chars + length, never the value. */
  preview: string;
}

interface SecretPattern {
  kind: string;
  pattern: RegExp;
}

const PATTERNS: SecretPattern[] = [
  {
    kind: "private-key",
    pattern: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----/,
  },
  { kind: "aws-access-key", pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { kind: "github-token", pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}\b/ },
  { kind: "github-token", pattern: /\bgithub_pat_[A-Za-z0-9_]{40,}\b/ },
  { kind: "openai-key", pattern: /\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}\b/ },
  { kind: "anthropic-key", pattern: /\bsk-ant-[A-Za-z0-9_-]{32,}\b/ },
  { kind: "slack-token", pattern: /\bxox[baprs]-[A-Za-z0-9-]{20,}\b/ },
  { kind: "google-api-key", pattern: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { kind: "stripe-key", pattern: /\b[rs]k_(?:live|test)_[A-Za-z0-9]{24,}\b/ },
  { kind: "jwt", pattern: /\beyJ[A-Za-z0-9_-]{20,}\.eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\b/ },
  { kind: "gitlab-token", pattern: /\bglpat-[A-Za-z0-9_-]{20,}\b/ },
  { kind: "npm-token", pattern: /\bnpm_[A-Za-z0-9]{36,}\b/ },
  { kind: "pypi-token", pattern: /\bpypi-[A-Za-z0-9_-]{30,}\b/ },
  { kind: "huggingface-token", pattern: /\bhf_[A-Za-z0-9]{30,}\b/ },
  { kind: "groq-key", pattern: /\bgsk_[A-Za-z0-9]{40,}\b/ },
  {
    kind: "bearer-token",
    pattern: /\bBearer\s+([A-Za-z0-9._~+/=-]{20,})/i,
  },
  {
    kind: "basic-auth",
    pattern: /\bAuthorization\s*[:=]\s*["']?Basic\s+([A-Za-z0-9+/=]{16,})/i,
  },
  {
    // scheme://user:password@host — database/cache/AMQP/HTTPS credentials.
    kind: "url-credentials",
    pattern: /\b[a-z][a-z0-9+.-]*:\/\/[^\s/@:]+:([^\s/@]{4,})@/i,
  },
  {
    kind: "credential-assignment",
    pattern:
      /(?:api[_-]?key|apikey|secret|token|password|passwd|passphrase|credential|private[_-]?key|client[_-]?secret|access[_-]?key|auth[_-]?key|dsn|connection[_-]?string)\s*[:=]\s*["'`]([^"'`\s]{12,})["'`]/i,
  },
  {
    // Unquoted assignments (.env / YAML / shell): KEY=value with a
    // high-entropy-looking literal. Env references and placeholders are
    // filtered by isPlaceholder.
    kind: "credential-assignment",
    pattern:
      /(?:^|[\s{,;])(?:[A-Z0-9_]*(?:API[_-]?KEY|SECRET|TOKEN|PASSWORD|PASSWD|PASSPHRASE|CREDENTIAL|PRIVATE[_-]?KEY|ACCESS[_-]?KEY)[A-Z0-9_]*)\s*[:=]\s*([^\s"'`,;]{16,})/,
  },
];

// Anchored: a placeholder WORD inside a longer high-entropy value
// ("live-example-9f8e…") must not exempt it — the value has to BE the
// placeholder (optionally with a short filler suffix), or be an env
// reference expression rather than a literal.
const PLACEHOLDER =
  /^(?:(?:example|placeholder|your|dummy|fake|sample|changeme|redacted)(?:[-_].*)?|xxx+|test[-_]?key(?:[-_].*)?|none|null|undefined|true|false)$/i;
const ENV_REFERENCE =
  /^(?:\$\{[^}]+\}|\$[A-Z_][A-Z0-9_]*|process\.env\.|import\.meta\.env\.|os\.environ|getenv\(|<[^>]+>)/i;

function isPlaceholder(value: string): boolean {
  if (PLACEHOLDER.test(value) || ENV_REFERENCE.test(value)) return true;
  // Repeated-character filler is not a credential.
  if (/^(.)\1+$/.test(value)) return true;
  return false;
}

const TEST_PATH =
  /(?:^|\/)(?:tests?|__tests__|fixtures?|testdata|spec)(?:\/|$)|\.(?:test|spec)\.[a-z]+$/i;

/** Sensitive filenames: content staged there is a finding by path alone. */
export function isSensitiveSecretPath(path: string): boolean {
  const base = path.replace(/\\/g, "/").split("/").pop() ?? "";
  const lower = base.toLowerCase();
  if (/^\.env\.(?:example|sample|template|dist)$/.test(lower)) return false;
  return (
    lower === ".env" ||
    lower.startsWith(".env.") ||
    [
      ".npmrc",
      ".netrc",
      ".git-credentials",
      ".pypirc",
      "credentials.json",
      "id_rsa",
      "id_ed25519",
    ].includes(lower) ||
    /\.(?:pem|key|p12|pfx|keystore)$/.test(lower)
  );
}

function preview(value: string): string {
  return `${value.slice(0, 4)}…(${value.length} chars)`;
}

/** Scan one line; returns findings (usually 0 or 1). */
export function scanLineForSecrets(
  line: string,
  lineNumber: number,
  path?: string,
): SecretFinding[] {
  const findings: SecretFinding[] = [];
  for (const { kind, pattern } of PATTERNS) {
    const match = pattern.exec(line);
    if (!match) continue;
    const value = match[1] ?? match[0];
    if (kind === "credential-assignment" && isPlaceholder(value)) continue;
    // A recognised format is a finding even if it contains a placeholder
    // word; only the generic assignment pattern gets placeholder relief.
    // jin-allow-secret is not self-signed relief for real formats: it only
    // exempts generic assignments in test/fixture paths.
    if (
      kind === "credential-assignment" &&
      line.includes("jin-allow-secret") &&
      path !== undefined &&
      TEST_PATH.test(path)
    ) {
      continue;
    }
    findings.push({ ...(path ? { path } : {}), line: lineNumber, kind, preview: preview(value) });
    break; // One finding per line is enough to block and explain.
  }
  return findings;
}

/**
 * Scan the added lines of a unified diff. Removed/context lines are
 * ignored; `+++` headers set the current path. Line numbers are the
 * new-file line numbers when hunk headers provide them.
 */
export function scanDiffForSecrets(diffText: string): SecretFinding[] {
  const findings: SecretFinding[] = [];
  let path: string | undefined;
  let newLine = 0;
  for (const raw of diffText.split("\n")) {
    if (raw.startsWith("+++ ")) {
      let target = raw.slice(4).trim().split("\t")[0] ?? "";
      // Git quotes unusual paths ("b/sp ace.ts" with C-style escapes).
      if (target.startsWith('"') && target.endsWith('"')) {
        try {
          target = JSON.parse(target) as string;
        } catch {
          target = target.slice(1, -1);
        }
      }
      path = target === "/dev/null" ? undefined : target.replace(/^b\//, "");
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (hunk) {
      newLine = Number(hunk[1]);
      continue;
    }
    if (raw.startsWith("+") && !raw.startsWith("+++")) {
      findings.push(...scanLineForSecrets(raw.slice(1), newLine, path));
      newLine += 1;
    } else if (!raw.startsWith("-") && !raw.startsWith("\\")) {
      newLine += 1;
    }
  }
  return findings;
}

/**
 * Scan staged content against its original: only lines that are new
 * (multiset difference) count as added, mirroring diff semantics for
 * whole-file writes. A brand-new file scans every line.
 */
export function scanStagedContentForSecrets(
  path: string,
  content: string,
  originalContent: string | null,
): SecretFinding[] {
  const originalCounts = new Map<string, number>();
  if (originalContent !== null) {
    for (const line of originalContent.split("\n")) {
      originalCounts.set(line, (originalCounts.get(line) ?? 0) + 1);
    }
  }
  const findings: SecretFinding[] = [];
  if (isSensitiveSecretPath(path) && content.trim() && content !== originalContent) {
    findings.push({ path, line: 1, kind: "sensitive-path", preview: "credential file" });
  }
  const lines = content.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] as string;
    const remaining = originalCounts.get(line) ?? 0;
    if (remaining > 0) {
      originalCounts.set(line, remaining - 1);
      continue;
    }
    findings.push(...scanLineForSecrets(line, i + 1, path));
  }
  return findings;
}

/** Human/model-readable, redacted summary of findings. */
export function formatSecretFindings(findings: readonly SecretFinding[]): string {
  return findings
    .map(
      (finding) =>
        `${finding.path ? `${finding.path}:` : ""}${finding.line} ${finding.kind} (${finding.preview})`,
    )
    .join(", ");
}
