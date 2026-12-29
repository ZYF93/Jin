import { describe, expect, it } from "vite-plus/test";
import {
  formatSecretFindings,
  scanDiffForSecrets,
  scanStagedContentForSecrets,
} from "./secret-scan";

// Fake credential-shaped strings for the scanner itself. jin-allow-secret
const FAKE_GH = `ghp_${"A1b2C3d4".repeat(5)}`; // jin-allow-secret

describe("secret scan", () => {
  it("flags added token lines in a diff, ignores removed/context lines", () => {
    const diff = [
      "--- a/src/config.ts",
      "+++ b/src/config.ts",
      "@@ -1,3 +1,3 @@",
      ` const old = "${FAKE_GH}";`,
      `-const removed = "${FAKE_GH}";`,
      `+const added = "${FAKE_GH}";`,
    ].join("\n");
    const findings = scanDiffForSecrets(diff);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.kind).toBe("github-token");
    expect(findings[0]?.path).toBe("src/config.ts");
    // Redacted: the value itself never appears in the summary.
    expect(formatSecretFindings(findings)).not.toContain(FAKE_GH);
  });

  it("flags private keys and credential assignments, allows placeholders/env", () => {
    const content = [
      "-----BEGIN OPENSSH PRIVATE KEY-----",
      'const api_key = "live-0123456789abcdef0123456789";', // jin-allow-secret
      "const fromEnv = process.env.OPENAI_API_KEY;",
      'const placeholder = "your-api-key-here-please";',
      'api_key: "example-key-0123456789abcdef"',
    ].join("\n");
    const findings = scanStagedContentForSecrets("src/a.ts", content, null);
    expect(findings.map((finding) => finding.kind)).toEqual([
      "private-key",
      "credential-assignment",
    ]);
  });

  it("only scans lines added vs the original (pre-existing secret not re-flagged)", () => {
    const original = `const k = "${FAKE_GH}";\nconst a = 1;\n`;
    const edited = `const k = "${FAKE_GH}";\nconst a = 2;\n`;
    expect(scanStagedContentForSecrets("src/a.ts", edited, original)).toEqual([]);
    const worsened = `${edited}const k2 = "${FAKE_GH}";\n`;
    expect(scanStagedContentForSecrets("src/a.ts", worsened, original)).toHaveLength(1);
  });

  it("jin-allow-secret is not a self-signed exemption for real formats", () => {
    const content = `const fixture = "${FAKE_GH}"; // jin-allow-secret\n`;
    // Recognised token format: flagged even in a test path with the marker.
    expect(scanStagedContentForSecrets("src/a.test.ts", content, null)).toHaveLength(1);
    expect(scanStagedContentForSecrets("src/a.ts", content, null)).toHaveLength(1);
    // Generic assignment: marker honoured only in test/fixture paths.
    const generic = 'const api_key = "live-0123456789abcdef0123456789"; // jin-allow-secret\n';
    expect(scanStagedContentForSecrets("src/a.test.ts", generic, null)).toEqual([]);
    expect(scanStagedContentForSecrets("src/a.ts", generic, null)).toHaveLength(1);
  });

  it("flags url credentials, bearer tokens, unquoted env assignments", () => {
    const content = [
      'const db = "postgres://app:s3cr3t-pw@db.internal:5432/app";',
      'const h = "Bearer abcdefgh12345678ijklmnop";',
      "OPENAI_API_KEY=sk-live0123456789abcdef0123456789",
      'const ok = "postgres://app@db.internal/app";',
    ].join("\n");
    const kinds = scanStagedContentForSecrets("src/a.ts", content, null).map((f) => f.kind);
    expect(kinds).toContain("url-credentials");
    expect(kinds).toContain("bearer-token");
    expect(kinds.length).toBeGreaterThanOrEqual(3);
  });

  it("placeholder words inside a real-looking value do not exempt it", () => {
    const content = 'const api_key = "live-example-9f8e7d6c5b4a3210fedc";\n';
    expect(scanStagedContentForSecrets("src/a.ts", content, null)).toHaveLength(1);
  });

  it("flags staging credential files by path", () => {
    expect(scanStagedContentForSecrets(".env", "A=1\n", null)[0]?.kind).toBe("sensitive-path");
    expect(scanStagedContentForSecrets("certs/prod.pem", "x\n", null)).toHaveLength(1);
    expect(scanStagedContentForSecrets(".env.example", "A=\n", null)).toEqual([]);
  });
});
