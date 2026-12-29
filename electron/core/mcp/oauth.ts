/**
 * Remote MCP OAuth framework (41-item C group, item 34).
 *
 * Authorization-code + PKCE (S256) for remote MCP servers, per the MCP
 * authorization spec shape: discover the authorization server from
 * `/.well-known/oauth-authorization-server`, send the user to the
 * authorization URL, exchange the callback code, refresh before expiry.
 *
 * Tokens never live in mcp.json: the caller supplies a token store (the
 * app wires Electron safeStorage-backed secrets). This module is pure
 * protocol + injectable fetch, so tests never touch the network.
 */
import { createHash, randomBytes } from "node:crypto";

export interface McpOAuthConfig {
  authorizationUrl?: string;
  tokenUrl?: string;
  clientId?: string;
  scopes?: string[];
  /** Loopback redirect the user pastes back / the app listens on. */
  redirectUri?: string;
}

export interface OAuthTokens {
  accessToken: string;
  refreshToken?: string;
  /** Epoch ms when the access token expires (0 = unknown). */
  expiresAt: number;
  scope?: string;
}

export interface OAuthTokenStore {
  /**
   * Tokens are bound to the resource ORIGIN they were minted for: load/save
   * must key on (serverName, origin) so reusing a server name with a
   * different URL can never retrieve another origin's token (audit H1).
   */
  load(serverName: string, origin: string | null): OAuthTokens | null;
  save(serverName: string, tokens: OAuthTokens, origin: string | null): void;
  clear(serverName: string, origin: string | null): void;
}

/** Origin of a resource URL, or null when unparseable. */
export function oauthOrigin(resourceUrl: string): string | null {
  try {
    return new URL(resourceUrl).origin;
  } catch {
    return null;
  }
}

/**
 * safeStorage secret name for one (server, origin) token. The origin is
 * hashed in so the same server name at a different origin is a different
 * secret; legacy name-only tokens are never read back.
 */
export function mcpOAuthSecretName(serverName: string, origin: string | null): string {
  const name = serverName
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, "-")
    .slice(0, 40);
  const originHash = createHash("sha256")
    .update(origin ?? "")
    .digest("hex")
    .slice(0, 16);
  return `mcp.oauth.${name}.${originHash}`;
}

export class OAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OAuthError";
  }
}

function base64Url(buffer: Buffer): string {
  return buffer.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export interface PkcePair {
  verifier: string;
  challenge: string;
  method: "S256";
}

export function createPkce(random: (size: number) => Buffer = randomBytes): PkcePair {
  const verifier = base64Url(random(32));
  const challenge = base64Url(createHash("sha256").update(verifier).digest());
  return { verifier, challenge, method: "S256" };
}

export function createOAuthState(random: (size: number) => Buffer = randomBytes): string {
  return base64Url(random(16));
}

function assertSecureUrl(url: string, label: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new OAuthError(`Invalid ${label}: ${url}`);
  }
  const localhost = ["localhost", "127.0.0.1", "::1"].includes(parsed.hostname);
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && localhost)) {
    throw new OAuthError(`${label} must be https (http only for localhost): ${url}`);
  }
  if (parsed.username || parsed.password) {
    throw new OAuthError(`${label} must not carry embedded credentials.`);
  }
  return parsed;
}

export const DEFAULT_REDIRECT_URI = "http://127.0.0.1:8917/oauth/callback";

/**
 * Redirect URI must be loopback (audit M20): a config-supplied https
 * redirect would hand the authorization code to that site. Jin's flow is
 * paste-back of a loopback URL, so nothing else is legitimate here.
 */
export function assertLoopbackRedirect(redirectUri: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(redirectUri);
  } catch {
    throw new OAuthError(`Invalid OAuth redirectUri: ${redirectUri}`);
  }
  const loopback = ["localhost", "127.0.0.1", "::1"].includes(parsed.hostname);
  if (!loopback || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) {
    throw new OAuthError(
      `OAuth redirectUri must be a loopback URL (got ${redirectUri}); ` +
        `a remote redirect would send the authorization code to that site.`,
    );
  }
  if (parsed.username || parsed.password) {
    throw new OAuthError("OAuth redirectUri must not carry embedded credentials.");
  }
  return parsed;
}

export function buildAuthorizationUrl(input: {
  config: McpOAuthConfig;
  resourceUrl: string;
  state: string;
  pkce: PkcePair;
}): string {
  if (!input.config.authorizationUrl) {
    throw new OAuthError("OAuth authorization URL is not configured or discovered yet.");
  }
  if (!input.config.clientId) throw new OAuthError("OAuth clientId is not configured.");
  const url = assertSecureUrl(input.config.authorizationUrl, "authorization URL");
  assertSecureUrl(input.resourceUrl, "MCP server URL");
  const redirect = assertLoopbackRedirect(input.config.redirectUri ?? DEFAULT_REDIRECT_URI);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", input.config.clientId);
  url.searchParams.set("redirect_uri", redirect.toString());
  url.searchParams.set("state", input.state);
  url.searchParams.set("code_challenge", input.pkce.challenge);
  url.searchParams.set("code_challenge_method", input.pkce.method);
  // RFC 8707 resource indicator: bind the token to this MCP server.
  url.searchParams.set("resource", input.resourceUrl);
  if (input.config.scopes?.length) url.searchParams.set("scope", input.config.scopes.join(" "));
  return url.toString();
}

/**
 * Parse the callback URL the user pastes back; state must match (CSRF) and,
 * when the expected redirect is known, origin+path must match it exactly —
 * a code pasted from some other site's redirect is not ours (audit M20).
 */
export function parseOAuthCallback(
  callbackUrl: string,
  expectedState: string,
  expectedRedirectUri?: string,
): { code: string } {
  let url: URL;
  try {
    url = new URL(callbackUrl.trim());
  } catch {
    throw new OAuthError("Callback is not a valid URL; paste the full redirect URL.");
  }
  if (expectedRedirectUri) {
    const expected = assertLoopbackRedirect(expectedRedirectUri);
    if (url.origin !== expected.origin || url.pathname !== expected.pathname) {
      throw new OAuthError(
        `OAuth callback origin/path does not match the expected redirect ${expected.origin}${expected.pathname}; restart the authorization flow.`,
      );
    }
  }
  const error = url.searchParams.get("error");
  if (error) {
    const description = url.searchParams.get("error_description") ?? "";
    throw new OAuthError(`Authorization failed: ${error}${description ? ` (${description})` : ""}`);
  }
  const state = url.searchParams.get("state");
  if (!state || state !== expectedState) {
    throw new OAuthError("OAuth state mismatch; restart the authorization flow.");
  }
  const code = url.searchParams.get("code");
  if (!code) throw new OAuthError("Callback URL carries no authorization code.");
  return { code };
}

export type OAuthFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string },
) => Promise<{ status: number; json: unknown }>;

export const defaultOAuthFetch: OAuthFetch = async (url, init) => {
  const response = await fetch(url, init);
  let json: unknown = null;
  try {
    json = await response.json();
  } catch {
    json = null;
  }
  return { status: response.status, json };
};

function tokensFromPayload(payload: unknown, now: number): OAuthTokens {
  const record =
    typeof payload === "object" && payload !== null ? (payload as Record<string, unknown>) : {};
  const accessToken = typeof record.access_token === "string" ? record.access_token : "";
  if (!accessToken) {
    const error = typeof record.error === "string" ? record.error : "no access_token";
    throw new OAuthError(`Token endpoint returned no access token (${error}).`);
  }
  const expiresIn = typeof record.expires_in === "number" ? record.expires_in : 0;
  return {
    accessToken,
    ...(typeof record.refresh_token === "string" && record.refresh_token
      ? { refreshToken: record.refresh_token }
      : {}),
    // No expires_in: assume a short life and refresh/re-auth rather than
    // treating the token as immortal (audit M20).
    expiresAt: now + (expiresIn > 0 ? expiresIn : 3600) * 1000,
    ...(typeof record.scope === "string" ? { scope: record.scope } : {}),
  };
}

async function tokenRequest(
  config: McpOAuthConfig,
  params: Record<string, string>,
  fetcher: OAuthFetch,
  now: number,
): Promise<OAuthTokens> {
  if (!config.tokenUrl)
    throw new OAuthError("OAuth token URL is not configured or discovered yet.");
  assertSecureUrl(config.tokenUrl, "token URL");
  const response = await fetcher(config.tokenUrl, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams(params).toString(),
  });
  if (response.status !== 200) {
    throw new OAuthError(`Token endpoint failed with HTTP ${response.status}.`);
  }
  return tokensFromPayload(response.json, now);
}

export async function exchangeAuthorizationCode(input: {
  config: McpOAuthConfig;
  code: string;
  verifier: string;
  resourceUrl: string;
  fetcher?: OAuthFetch;
  now?: number;
}): Promise<OAuthTokens> {
  if (!input.config.clientId) throw new OAuthError("OAuth clientId is not configured.");
  assertSecureUrl(input.resourceUrl, "MCP server URL");
  const redirect = assertLoopbackRedirect(input.config.redirectUri ?? DEFAULT_REDIRECT_URI);
  return tokenRequest(
    input.config,
    {
      grant_type: "authorization_code",
      code: input.code,
      redirect_uri: redirect.toString(),
      client_id: input.config.clientId,
      code_verifier: input.verifier,
      resource: input.resourceUrl,
    },
    input.fetcher ?? defaultOAuthFetch,
    input.now ?? Date.now(),
  );
}

export async function refreshOAuthTokens(input: {
  config: McpOAuthConfig;
  refreshToken: string;
  resourceUrl: string;
  fetcher?: OAuthFetch;
  now?: number;
}): Promise<OAuthTokens> {
  if (!input.config.clientId) throw new OAuthError("OAuth clientId is not configured.");
  const tokens = await tokenRequest(
    input.config,
    {
      grant_type: "refresh_token",
      refresh_token: input.refreshToken,
      client_id: input.config.clientId,
      resource: input.resourceUrl,
    },
    input.fetcher ?? defaultOAuthFetch,
    input.now ?? Date.now(),
  );
  // Providers may omit a rotated refresh token; keep the old one.
  return tokens.refreshToken ? tokens : { ...tokens, refreshToken: input.refreshToken };
}

export function tokensExpired(tokens: OAuthTokens, now = Date.now(), skewMs = 30_000): boolean {
  // expiresAt 0 (legacy/unknown) counts as expired, never immortal.
  return tokens.expiresAt <= 0 || tokens.expiresAt - skewMs <= now;
}

/**
 * Discover authorization-server metadata from the MCP server origin
 * (RFC 8414 well-known). Explicit config always wins over discovery.
 */
export async function discoverOAuthConfig(
  resourceUrl: string,
  existing: McpOAuthConfig = {},
  fetcher: OAuthFetch = defaultOAuthFetch,
): Promise<McpOAuthConfig> {
  if (existing.authorizationUrl && existing.tokenUrl) return existing;
  const origin = assertSecureUrl(resourceUrl, "MCP server URL").origin;
  const wellKnown = `${origin}/.well-known/oauth-authorization-server`;
  const response = await fetcher(wellKnown, {
    method: "GET",
    headers: { accept: "application/json" },
  });
  if (response.status !== 200) {
    throw new OAuthError(
      `OAuth discovery failed (HTTP ${response.status} at ${wellKnown}); configure authorizationUrl/tokenUrl manually.`,
    );
  }
  const record =
    typeof response.json === "object" && response.json !== null
      ? (response.json as Record<string, unknown>)
      : {};
  const authorizationUrl =
    existing.authorizationUrl ??
    (typeof record.authorization_endpoint === "string" ? record.authorization_endpoint : undefined);
  const tokenUrl =
    existing.tokenUrl ??
    (typeof record.token_endpoint === "string" ? record.token_endpoint : undefined);
  if (!authorizationUrl || !tokenUrl) {
    throw new OAuthError("OAuth discovery document lacks authorization/token endpoints.");
  }
  assertSecureUrl(authorizationUrl, "authorization URL");
  assertSecureUrl(tokenUrl, "token URL");
  // Discovered (not explicitly configured) endpoints must live on the
  // resource origin: a discovery document pointing authorization at an
  // arbitrary https origin is a credential-phishing vector, and the user
  // is never shown that domain (audit M20). A legitimate separate auth
  // server must be configured explicitly in the server's auth block.
  if (!existing.authorizationUrl && new URL(authorizationUrl).origin !== origin) {
    throw new OAuthError(
      `OAuth discovery returned an authorization endpoint on a different origin ` +
        `(${new URL(authorizationUrl).origin} vs resource ${origin}); ` +
        `configure authorizationUrl explicitly if that auth server is intended.`,
    );
  }
  if (!existing.tokenUrl && new URL(tokenUrl).origin !== origin) {
    throw new OAuthError(
      `OAuth discovery returned a token endpoint on a different origin ` +
        `(${new URL(tokenUrl).origin} vs resource ${origin}); ` +
        `configure tokenUrl explicitly if that auth server is intended.`,
    );
  }
  if (existing.redirectUri) assertLoopbackRedirect(existing.redirectUri);
  return { ...existing, authorizationUrl, tokenUrl };
}

/**
 * Token provider for the MCP manager: returns a valid access token,
 * refreshing (and persisting) when expired. Null when the server has no
 * stored authorization — the caller then surfaces the 401 as "authorize".
 */
export function oauthTokenProvider(input: {
  store: OAuthTokenStore;
  configFor: (serverName: string) => { config: McpOAuthConfig; resourceUrl: string } | null;
  fetcher?: OAuthFetch;
  now?: () => number;
}): (serverName: string, origin: string | null) => Promise<string | null> {
  return async (serverName, origin) => {
    if (!origin) return null;
    const target = input.configFor(serverName);
    // The token is only ever released for the origin it was minted for:
    // if the configured resource moved, the stored token stays put.
    if (!target || oauthOrigin(target.resourceUrl) !== origin) return null;
    const stored = input.store.load(serverName, origin);
    if (!stored) return null;
    const now = input.now?.() ?? Date.now();
    if (!tokensExpired(stored, now)) return stored.accessToken;
    if (!stored.refreshToken) return null;
    const refreshed = await refreshOAuthTokens({
      config: target.config,
      refreshToken: stored.refreshToken,
      resourceUrl: target.resourceUrl,
      fetcher: input.fetcher,
      now,
    });
    input.store.save(serverName, refreshed, origin);
    return refreshed.accessToken;
  };
}
