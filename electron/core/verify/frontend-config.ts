import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ScreenshotRoute } from "./visual-verify";
import type { BundleBudgets } from "./bundle-budget";

/**
 * Project-level frontend verification config (batch 3, item 10):
 * `.jin/frontend-verify.json` in the target project declares which
 * routes to screenshot/check, which env profile to run under, an
 * optional mock/seed command, how login state is injected, and bundle
 * budgets. Parsing/validation is pure (`parseFrontendVerifyConfig`);
 * `loadFrontendVerifyConfig` is the thin fs wrapper.
 *
 * Secrets never land on disk. The config file lives in the repo and will
 * be committed, so:
 * - auth is declared as a REFERENCE to an environment variable
 *   (`auth.envVar`), never a cookie/token value;
 * - env profile values that look like credentials must be written as
 *   `"${ENV:NAME}"` references, resolved at run time from the process
 *   environment via `resolveEnvProfile`;
 * - validation rejects literal secret-looking values and never echoes
 *   the rejected value back in an error message.
 * This is a guardrail against accidents, not a secret scanner: a
 * determined literal under an innocuous key name will still pass.
 *
 * Sandbox loopback conflict: Jin's sandbox network isolation
 * (electron/core/agent/sandbox.ts) puts the child in its own network
 * namespace (`unshare`) or denies network via sandbox-exec. Either way
 * loopback stops being shared: a dev server started INSIDE the sandbox
 * is unreachable from a browser/probe OUTSIDE it, and a server outside
 * is unreachable from a browser inside. `assessLoopbackAccess` makes
 * that judgement explicit so the integration layer can choose: run server and
 * browser in the same namespace, drop network isolation for the
 * frontend-verify step (filesystem isolation can stay), or probe from
 * inside the sandbox. Silently timing out is the failure mode this
 * exists to prevent.
 */

export const FRONTEND_VERIFY_CONFIG_RELATIVE_PATH = ".jin/frontend-verify.json";

export interface EnvProfile {
  /** Values are literals or "${ENV:NAME}" references. */
  env: Record<string, string>;
}

export type AuthInjectionMode = "none" | "storage-state-env" | "cookie-env" | "header-env";

export interface AuthInjection {
  mode: AuthInjectionMode;
  /**
   * Name of the environment variable holding the secret material
   * (storage-state JSON, Cookie header value, or Authorization header
   * value, per mode). The value itself is never in this file.
   */
  envVar?: string;
}

export interface FrontendVerifyConfig {
  version: 1;
  /** Base URL of the running app; when absent the integration layer
   *  starts `startCommand` and discovers/injects the port. */
  baseUrl?: string;
  startCommand?: string;
  routes: ScreenshotRoute[];
  envProfiles: Record<string, EnvProfile>;
  defaultEnvProfile?: string;
  /** Command run once before capture to seed mock data, e.g. "pnpm seed:mock". */
  mockSeedCommand?: string;
  auth: AuthInjection;
  bundleBudgets?: BundleBudgets;
  /** Directory (relative to project root) scanned for bundle budgets. */
  bundleDir?: string;
  pixelDiff?: {
    mode: "off" | "warn" | "hard";
    threshold?: number;
    /**
     * Baseline directory relative to the project root (committed with the
     * project). Default ".jin/frontend-verify-baselines". Baselines are
     * only written on explicit update (JIN_UPDATE_PIXEL_BASELINES=1).
     */
    baselineDir?: string;
  };
}

export type ParseFrontendConfigResult =
  | { ok: true; config: FrontendVerifyConfig; warnings: string[] }
  | { ok: false; errors: string[] };

const ENV_VAR_NAME = /^[A-Z_][A-Z0-9_]*$/;
const ENV_REFERENCE = /^\$\{ENV:([A-Z_][A-Z0-9_]*)\}$/;
const SECRET_KEY = /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH|COOKIE|SESSION)/i;
/** Placeholders that are obviously not real secrets. */
const PLACEHOLDER = /^(|changeme|example|placeholder|test|dummy|xxx+|\*+|your[-_].*|<.*>)$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const KNOWN_TOP_LEVEL = new Set([
  "$schema",
  "version",
  "baseUrl",
  "startCommand",
  "routes",
  "envProfiles",
  "defaultEnvProfile",
  "mockSeedCommand",
  "auth",
  "bundleBudgets",
  "bundleDir",
  "pixelDiff",
]);

/**
 * Unknown fields are errors, not silently ignored: a typo'd
 * `startcommand`/`bundleBudget`/`route` otherwise verifies against the
 * wrong setup and reports a pass for coverage that never ran.
 */
function rejectUnknownFields(
  record: Record<string, unknown>,
  known: ReadonlySet<string>,
  where: string,
  errors: string[],
): void {
  for (const key of Object.keys(record)) {
    if (!known.has(key)) {
      errors.push(
        `${where}.${key} is not a known field (known: ${[...known].join(", ")}); ` +
          "unknown fields are refused instead of silently ignored — check for typos",
      );
    }
  }
}

function checkCommand(value: unknown, field: string, errors: string[]): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.trim() === "") {
    errors.push(`${field} must be a non-empty string`);
    return undefined;
  }
  if (/[\0\r\n]/.test(value)) {
    errors.push(`${field} must be a single line without NUL bytes`);
    return undefined;
  }
  return value;
}

/**
 * Reject literal credentials in an env map. Values written as
 * "${ENV:NAME}" references are the sanctioned path; short/placeholder
 * values under secret-looking keys warn instead of erroring so local
 * fixtures like API_KEY=test keep working. The value is never included
 * in the message.
 */
function checkEnvMap(
  env: Record<string, unknown>,
  where: string,
  errors: string[],
  warnings: string[],
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== "string") {
      errors.push(`${where}.${key} must be a string`);
      continue;
    }
    if (ENV_REFERENCE.test(value)) {
      out[key] = value;
      continue;
    }
    if (value.includes("${ENV:") && !ENV_REFERENCE.test(value)) {
      errors.push(
        `${where}.${key}: malformed env reference, use exactly "\${ENV:NAME}" as the whole value`,
      );
      continue;
    }
    if (SECRET_KEY.test(key) && !PLACEHOLDER.test(value.trim())) {
      if (value.trim().length >= 12) {
        errors.push(
          `${where}.${key} looks like a literal secret; secrets must not be written to ${FRONTEND_VERIFY_CONFIG_RELATIVE_PATH} — use "\${ENV:${key}}" and provide it via the environment`,
        );
        continue;
      }
      warnings.push(
        `${where}.${key} is a short literal under a secret-looking key; prefer "\${ENV:${key}}"`,
      );
    }
    out[key] = value;
  }
  return out;
}

export function parseFrontendVerifyConfig(raw: unknown): ParseFrontendConfigResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  if (!isRecord(raw)) {
    return {
      ok: false,
      errors: [`${FRONTEND_VERIFY_CONFIG_RELATIVE_PATH} must contain a JSON object`],
    };
  }
  rejectUnknownFields(raw, KNOWN_TOP_LEVEL, "config", errors);
  if (raw.version !== undefined && raw.version !== 1) {
    errors.push(`version must be 1 when present (got ${JSON.stringify(raw.version)})`);
  }

  let baseUrl: string | undefined;
  if (raw.baseUrl !== undefined) {
    if (typeof raw.baseUrl !== "string" || !/^https?:\/\/[^/]+/.test(raw.baseUrl)) {
      errors.push("baseUrl must be an http(s) URL");
    } else {
      baseUrl = raw.baseUrl.replace(/\/+$/, "");
      if (!/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(baseUrl)) {
        warnings.push(
          "baseUrl is not loopback; frontend verification against a remote origin will not reflect local changes and may hit production",
        );
      }
    }
  }

  const routes: ScreenshotRoute[] = [];
  if (!Array.isArray(raw.routes) || raw.routes.length === 0) {
    errors.push("routes must be a non-empty array");
  } else {
    const seen = new Set<string>();
    raw.routes.forEach((entry, index) => {
      const where = `routes[${index}]`;
      let route: ScreenshotRoute | null = null;
      if (typeof entry === "string") {
        route = { path: entry };
      } else if (isRecord(entry)) {
        rejectUnknownFields(
          entry,
          new Set(["path", "name", "expectText", "viewports"]),
          where,
          errors,
        );
        if (typeof entry.path !== "string") {
          errors.push(`${where}.path must be a string`);
        } else if (entry.name !== undefined && typeof entry.name !== "string") {
          errors.push(`${where}.name must be a string`);
        } else if (
          entry.expectText !== undefined &&
          (!Array.isArray(entry.expectText) ||
            entry.expectText.some((t) => typeof t !== "string" || t.trim() === ""))
        ) {
          errors.push(`${where}.expectText must be an array of non-empty strings`);
        } else if (
          entry.viewports !== undefined &&
          (!Array.isArray(entry.viewports) ||
            entry.viewports.length === 0 ||
            entry.viewports.some(
              (t) => typeof t !== "string" || !["desktop", "tablet", "mobile"].includes(t),
            ))
        ) {
          errors.push(
            `${where}.viewports must be a non-empty array of "desktop" | "tablet" | "mobile"`,
          );
        } else {
          route = {
            path: entry.path,
            name: typeof entry.name === "string" ? entry.name : undefined,
            expectText: Array.isArray(entry.expectText)
              ? (entry.expectText as string[])
              : undefined,
            viewports: Array.isArray(entry.viewports) ? (entry.viewports as string[]) : undefined,
          };
        }
      }
      if (!route) {
        if (typeof entry !== "string" && !isRecord(entry)) {
          errors.push(`${where} must be a path string or an object with a string "path"`);
        }
        return;
      }
      if (!route.path.startsWith("/") || route.path.startsWith("//")) {
        errors.push(
          `${where}.path must be a local path starting with "/" (not a URL): ${route.path}`,
        );
        return;
      }
      if (seen.has(route.path)) {
        // A duplicate route with different expectText/viewports was
        // silently dropped; make the author merge them explicitly.
        errors.push(`duplicate route ${route.path}: merge its expectText/viewports into one entry`);
        return;
      }
      seen.add(route.path);
      routes.push(route);
    });
  }

  const envProfiles: Record<string, EnvProfile> = {};
  if (raw.envProfiles !== undefined) {
    if (!isRecord(raw.envProfiles)) {
      errors.push("envProfiles must be an object mapping profile name to { env: {...} }");
    } else {
      for (const [name, profile] of Object.entries(raw.envProfiles)) {
        if (!isRecord(profile) || !isRecord(profile.env)) {
          errors.push(`envProfiles.${name} must be an object with an "env" object`);
          continue;
        }
        rejectUnknownFields(profile, new Set(["env"]), `envProfiles.${name}`, errors);
        envProfiles[name] = {
          env: checkEnvMap(profile.env, `envProfiles.${name}.env`, errors, warnings),
        };
      }
    }
  }
  let defaultEnvProfile: string | undefined;
  if (raw.defaultEnvProfile !== undefined) {
    if (typeof raw.defaultEnvProfile !== "string" || !(raw.defaultEnvProfile in envProfiles)) {
      errors.push("defaultEnvProfile must name one of envProfiles");
    } else {
      defaultEnvProfile = raw.defaultEnvProfile;
    }
  }

  let auth: AuthInjection = { mode: "none" };
  if (raw.auth !== undefined) {
    if (!isRecord(raw.auth)) {
      errors.push(
        'auth must be an object like { "mode": "cookie-env", "envVar": "JIN_VERIFY_COOKIE" }',
      );
    } else {
      rejectUnknownFields(raw.auth, new Set(["mode", "envVar"]), "auth", errors);
      const modes: AuthInjectionMode[] = ["none", "storage-state-env", "cookie-env", "header-env"];
      const mode = raw.auth.mode;
      if (typeof mode !== "string" || !modes.includes(mode as AuthInjectionMode)) {
        errors.push(`auth.mode must be one of ${modes.join(", ")}`);
      } else if (mode === "none") {
        if (raw.auth.envVar !== undefined)
          warnings.push('auth.envVar is ignored when auth.mode is "none"');
        auth = { mode: "none" };
      } else {
        const envVar = raw.auth.envVar;
        if (typeof envVar !== "string" || !ENV_VAR_NAME.test(envVar)) {
          errors.push(
            `auth.envVar must be an environment variable NAME (e.g. "JIN_VERIFY_COOKIE") when auth.mode is "${mode}"; the secret value itself must never be written to this file`,
          );
        } else {
          auth = { mode: mode as AuthInjectionMode, envVar };
        }
      }
    }
  }

  let pixelDiff: FrontendVerifyConfig["pixelDiff"];
  if (raw.pixelDiff !== undefined) {
    if (isRecord(raw.pixelDiff)) {
      rejectUnknownFields(
        raw.pixelDiff,
        new Set(["mode", "threshold", "baselineDir"]),
        "pixelDiff",
        errors,
      );
    }
    if (!isRecord(raw.pixelDiff) || !["off", "warn", "hard"].includes(String(raw.pixelDiff.mode))) {
      errors.push('pixelDiff.mode must be "off", "warn", or "hard"');
    } else {
      const threshold = raw.pixelDiff.threshold;
      if (
        threshold !== undefined &&
        (typeof threshold !== "number" || threshold < 0 || threshold > 1)
      ) {
        errors.push("pixelDiff.threshold must be a number between 0 and 1");
      } else if (raw.pixelDiff.mode === "hard" && threshold === undefined) {
        errors.push(
          "pixelDiff hard mode requires an explicit threshold (see visual-verify flakiness notes)",
        );
      } else {
        const baselineDir = raw.pixelDiff.baselineDir;
        if (
          baselineDir !== undefined &&
          (typeof baselineDir !== "string" ||
            baselineDir.trim() === "" ||
            baselineDir.startsWith("/") ||
            /^[a-zA-Z]:[\\/]/.test(baselineDir) ||
            baselineDir.split(/[\\/]/).includes(".."))
        ) {
          errors.push(
            'pixelDiff.baselineDir must be a project-relative directory without ".." segments',
          );
        } else {
          pixelDiff = {
            mode: raw.pixelDiff.mode as "off" | "warn" | "hard",
            threshold: typeof threshold === "number" ? threshold : undefined,
            ...(typeof baselineDir === "string" ? { baselineDir } : {}),
          };
        }
      }
    }
  }

  let bundleBudgets: BundleBudgets | undefined;
  if (raw.bundleBudgets !== undefined) {
    if (!isRecord(raw.bundleBudgets)) {
      errors.push("bundleBudgets must be an object of byte budgets");
    } else {
      rejectUnknownFields(
        raw.bundleBudgets,
        new Set(["totalBytes", "jsBytes", "cssBytes", "perAssetBytes"]),
        "bundleBudgets",
        errors,
      );
      if (Object.keys(raw.bundleBudgets).length === 0) {
        errors.push("bundleBudgets must set at least one budget; an empty object asserts nothing");
      }
      bundleBudgets = {};
      for (const key of ["totalBytes", "jsBytes", "cssBytes", "perAssetBytes"] as const) {
        const value = raw.bundleBudgets[key];
        if (value === undefined) continue;
        if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
          errors.push(`bundleBudgets.${key} must be a positive number of bytes`);
        } else {
          bundleBudgets[key] = value;
        }
      }
    }
  }

  if (
    raw.bundleDir !== undefined &&
    (typeof raw.bundleDir !== "string" || raw.bundleDir.trim() === "")
  ) {
    errors.push("bundleDir must be a non-empty project-relative string");
  }
  const startCommand = checkCommand(raw.startCommand, "startCommand", errors);
  const mockSeedCommand = checkCommand(raw.mockSeedCommand, "mockSeedCommand", errors);
  if (!baseUrl && !startCommand) {
    warnings.push(
      "neither baseUrl nor startCommand set; the integration layer must discover how to run the app",
    );
  }

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    warnings,
    config: {
      version: 1,
      baseUrl,
      startCommand,
      routes,
      envProfiles,
      defaultEnvProfile,
      mockSeedCommand,
      auth,
      bundleBudgets,
      bundleDir:
        typeof raw.bundleDir === "string" && raw.bundleDir.trim() !== ""
          ? raw.bundleDir
          : undefined,
      pixelDiff,
    },
  };
}

export type LoadFrontendConfigResult =
  | { status: "missing"; path: string }
  | { status: "invalid"; path: string; errors: string[] }
  | { status: "ok"; path: string; config: FrontendVerifyConfig; warnings: string[] };

/** Read + parse `.jin/frontend-verify.json` under a project root. Missing is not an error. */
export function loadFrontendVerifyConfig(
  projectRoot: string,
  io: { exists?: (path: string) => boolean; read?: (path: string) => string } = {},
): LoadFrontendConfigResult {
  const path = join(projectRoot, FRONTEND_VERIFY_CONFIG_RELATIVE_PATH);
  const exists = io.exists ?? existsSync;
  const read = io.read ?? ((p: string) => readFileSync(p, "utf8"));
  if (!exists(path)) return { status: "missing", path };
  let raw: unknown;
  try {
    raw = JSON.parse(read(path));
  } catch (error) {
    return {
      status: "invalid",
      path,
      errors: [
        `${path} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
      ],
    };
  }
  const parsed = parseFrontendVerifyConfig(raw);
  if (!parsed.ok) return { status: "invalid", path, errors: parsed.errors };
  return { status: "ok", path, config: parsed.config, warnings: parsed.warnings };
}

/**
 * Resolve an env profile against a process-env-like map. "${ENV:NAME}"
 * references are substituted; missing names are reported (by name only)
 * and left unset so the caller can fail before launching anything.
 */
export function resolveEnvProfile(
  profile: EnvProfile,
  source: Record<string, string | undefined>,
): { env: Record<string, string>; missing: string[] } {
  const env: Record<string, string> = {};
  const missing: string[] = [];
  for (const [key, value] of Object.entries(profile.env)) {
    const reference = ENV_REFERENCE.exec(value);
    if (!reference) {
      env[key] = value;
      continue;
    }
    const resolved = source[reference[1]];
    if (resolved === undefined) missing.push(reference[1]);
    else env[key] = resolved;
  }
  return { env, missing };
}

/**
 * Resolve the auth secret material at run time. Returns the value to the
 * caller for injection only; callers must not log it or write it to disk.
 */
export function resolveAuthMaterial(
  auth: AuthInjection,
  source: Record<string, string | undefined>,
): { ok: true; material: string | null } | { ok: false; error: string } {
  if (auth.mode === "none") return { ok: true, material: null };
  const value = auth.envVar ? source[auth.envVar] : undefined;
  if (value === undefined || value === "") {
    return {
      ok: false,
      error: `auth mode "${auth.mode}" requires environment variable ${auth.envVar} to be set (login material is injected from the environment, never stored in ${FRONTEND_VERIFY_CONFIG_RELATIVE_PATH})`,
    };
  }
  return { ok: true, material: value };
}

export type NetworkIsolationLevel = "unshare" | "sandbox-exec" | "none";

export interface LoopbackAssessment {
  /** Can the browser/probe reach the app server over loopback as arranged? */
  reachable: boolean;
  reason: string;
  /** Concrete ways to make it reachable, when it is not. */
  recommendations: string[];
}

/**
 *Decide whether a loopback baseUrl can work given sandbox network
 * isolation and which side of the sandbox boundary the server and the
 * browser/probe sit on. Mirrors the isolation levels in
 * electron/core/agent/sandbox.ts without importing it, so this stays a
 * pure, cycle-free decision the integration layer feeds real values into.
 */
export function assessLoopbackAccess(input: {
  networkIsolation: NetworkIsolationLevel;
  serverSide: "inside-sandbox" | "outside-sandbox";
  browserSide: "inside-sandbox" | "outside-sandbox";
}): LoopbackAssessment {
  const { networkIsolation, serverSide, browserSide } = input;
  if (networkIsolation === "none") {
    return {
      reachable: true,
      reason: "no network isolation; loopback is shared between server and browser",
      recommendations: [],
    };
  }
  if (serverSide === browserSide) {
    if (networkIsolation === "sandbox-exec") {
      return {
        reachable: false,
        reason:
          "sandbox-exec deny-network profile blocks even loopback connections from inside the sandbox, so an in-sandbox browser cannot reach an in-sandbox server over 127.0.0.1",
        recommendations: [
          "run the frontend-verify step without network isolation (keep filesystem isolation)",
          "or serve the built app from outside the sandbox and browse it from outside",
        ],
      };
    }
    return {
      reachable: true,
      reason:
        "server and browser share the sandbox network namespace, so loopback works between them (but nothing outside can reach in)",
      recommendations: [],
    };
  }
  return {
    reachable: false,
    reason:
      networkIsolation === "unshare"
        ? "the sandbox has its own network namespace: its loopback is a different interface from the host loopback, so a server on one side is unreachable from a browser on the other"
        : "sandbox-exec deny-network blocks connections across the sandbox boundary, including loopback",
    recommendations: [
      "run server and browser on the same side of the sandbox boundary",
      "or drop network isolation for the frontend-verify step (keep filesystem isolation) and bind the server to 127.0.0.1 on an ephemeral port",
      "or probe from inside the sandbox (in-sandbox script fetches/screenshots and writes artifacts out) instead of connecting in",
    ],
  };
}
