/**
 * Release signing configuration check (batch 17).
 *
 * electron-builder silently produces unsigned artifacts when identity /
 * notarization / certificate settings are missing, and the failure only
 * surfaces as Gatekeeper/SmartScreen warnings on a user's machine. This
 * pure checker reads the builder config shape plus the relevant env and
 * reports, per platform, what is configured, what is missing, and what
 * that means — `scripts/check-signing.ts` runs it against the real
 * electron-builder.json5 before a release build.
 */

export interface SigningFinding {
  platform: "mac" | "win" | "linux" | "all";
  level: "ok" | "warn" | "error";
  message: string;
}

export interface SigningReport {
  findings: SigningFinding[];
  /** True when no error-level finding blocks a signed release. */
  releasable: boolean;
}

type RecordLike = Record<string, unknown>;

function asRecord(value: unknown): RecordLike {
  return typeof value === "object" && value !== null ? (value as RecordLike) : {};
}

export function checkSigningConfig(
  config: unknown,
  env: Record<string, string | undefined> = {},
): SigningReport {
  const root = asRecord(config);
  const mac = asRecord(root.mac);
  const win = asRecord(root.win);
  const findings: SigningFinding[] = [];
  const add = (
    platform: SigningFinding["platform"],
    level: SigningFinding["level"],
    message: string,
  ) => findings.push({ platform, level, message });

  if (!root.appId)
    add("all", "error", "appId is missing; signing identities cannot bind to the app.");
  else add("all", "ok", `appId ${typeof root.appId === "string" ? root.appId : "(set)"}`);

  // macOS: hardened runtime + entitlements are prerequisites for
  // notarization; identity comes from config or CSC_LINK/CSC_NAME env.
  if (mac.hardenedRuntime === true) add("mac", "ok", "hardenedRuntime enabled");
  else add("mac", "error", "mac.hardenedRuntime is not true; notarization will reject the app.");
  if (typeof mac.entitlements === "string" && mac.entitlements)
    add("mac", "ok", `entitlements: ${mac.entitlements}`);
  else
    add(
      "mac",
      "warn",
      "mac.entitlements not set; Electron defaults may lack JIT/network entitlements.",
    );
  const macIdentity =
    mac.identity ?? env.CSC_NAME ?? (env.CSC_LINK ? "(CSC_LINK certificate)" : null);
  if (macIdentity)
    add(
      "mac",
      "ok",
      `signing identity configured: ${typeof macIdentity === "string" ? macIdentity : "(set)"}`,
    );
  else
    add(
      "mac",
      "warn",
      "No mac signing identity (mac.identity / CSC_NAME / CSC_LINK); build will be ad-hoc/unsigned and Gatekeeper will warn.",
    );
  const notarize =
    mac.notarize === true ||
    Boolean(env.APPLE_ID && (env.APPLE_APP_SPECIFIC_PASSWORD || env.APPLE_API_KEY));
  if (notarize) add("mac", "ok", "notarization configured");
  else
    add(
      "mac",
      "warn",
      "Notarization not configured (mac.notarize or APPLE_ID + APPLE_APP_SPECIFIC_PASSWORD / APPLE_API_KEY); downloaded DMGs will be quarantined.",
    );

  // Windows: certificate via win.certificateFile or CSC_LINK env.
  const winCert = win.certificateFile ?? env.CSC_LINK ?? env.WIN_CSC_LINK;
  if (winCert) add("win", "ok", "Windows code-signing certificate configured");
  else
    add(
      "win",
      "warn",
      "No Windows certificate (win.certificateFile / CSC_LINK); NSIS installer will be unsigned and SmartScreen will warn.",
    );
  if (win.signAndEditExecutable === false)
    add("win", "warn", "win.signAndEditExecutable=false skips executable signing/metadata.");

  // Linux: no OS signing; AppImage/deb integrity relies on release checksums.
  add("linux", "ok", "Linux targets need no OS signing; publish checksums with the release.");

  // Auto-update publish config must exist or packaged updates silently fail.
  if (Array.isArray(root.publish) && root.publish.length > 0)
    add("all", "ok", "publish provider configured for auto-update metadata");
  else add("all", "warn", "No publish provider; electron-updater metadata will not be generated.");

  return { findings, releasable: !findings.some((finding) => finding.level === "error") };
}

export function formatSigningReport(report: SigningReport): string {
  const icon = { ok: "ok  ", warn: "WARN", error: "ERR " } as const;
  return report.findings
    .map((finding) => `[${icon[finding.level]}] ${finding.platform}: ${finding.message}`)
    .join("\n");
}
