import { createHash } from "node:crypto";
import { describe, expect, it } from "vite-plus/test";
import {
  buildAuthorizationUrl,
  createPkce,
  discoverOAuthConfig,
  exchangeAuthorizationCode,
  oauthTokenProvider,
  parseOAuthCallback,
  refreshOAuthTokens,
  type OAuthTokens,
} from "./oauth";

const config = {
  authorizationUrl: "https://auth.example.com/authorize",
  tokenUrl: "https://auth.example.com/token",
  clientId: "jin-client",
  scopes: ["mcp:read"],
};

describe("MCP OAuth (item 34)", () => {
  it("builds a PKCE S256 authorization URL with resource indicator", () => {
    const pkce = createPkce((size) => Buffer.alloc(size, 7));
    const expected = createHash("sha256")
      .update(pkce.verifier)
      .digest("base64")
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
    expect(pkce.challenge).toBe(expected);
    const url = new URL(
      buildAuthorizationUrl({
        config,
        resourceUrl: "https://mcp.example.com/sse",
        state: "state-1",
        pkce,
      }),
    );
    expect(url.searchParams.get("code_challenge")).toBe(expected);
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("resource")).toBe("https://mcp.example.com/sse");
    expect(url.searchParams.get("state")).toBe("state-1");
  });

  it("rejects state mismatch and provider errors in callbacks", () => {
    expect(() =>
      parseOAuthCallback("http://127.0.0.1:8917/oauth/callback?code=x&state=bad", "good"),
    ).toThrow(/state/i);
    expect(() =>
      parseOAuthCallback(
        "http://127.0.0.1:8917/oauth/callback?error=access_denied&state=good",
        "good",
      ),
    ).toThrow(/access_denied/);
    expect(
      parseOAuthCallback("http://127.0.0.1:8917/oauth/callback?code=abc&state=good", "good"),
    ).toEqual({ code: "abc" });
  });

  it("exchanges and refreshes tokens via injected fetch", async () => {
    const calls: string[] = [];
    const fetcher = async (url: string, init: { body?: string }) => {
      calls.push(`${url} ${init.body ?? ""}`);
      return {
        status: 200,
        json: { access_token: "at-1", refresh_token: "rt-1", expires_in: 3600 },
      };
    };
    const tokens = await exchangeAuthorizationCode({
      config,
      code: "abc",
      verifier: "verifier",
      resourceUrl: "https://mcp.example.com",
      fetcher,
      now: 1_000,
    });
    expect(tokens.accessToken).toBe("at-1");
    expect(tokens.expiresAt).toBe(1_000 + 3_600_000);
    expect(calls[0]).toContain("code_verifier=verifier");

    const refreshed = await refreshOAuthTokens({
      config,
      refreshToken: "rt-old",
      resourceUrl: "https://mcp.example.com",
      fetcher: async () => ({ status: 200, json: { access_token: "at-2", expires_in: 60 } }),
      now: 2_000,
    });
    expect(refreshed.refreshToken).toBe("rt-old");
  });

  it("discovers endpoints and refuses plaintext non-localhost", async () => {
    const discovered = await discoverOAuthConfig("https://mcp.example.com/sse", {}, async () => ({
      status: 200,
      json: {
        authorization_endpoint: "https://mcp.example.com/authorize",
        token_endpoint: "https://mcp.example.com/token",
      },
    }));
    expect(discovered.tokenUrl).toBe("https://mcp.example.com/token");
    // Cross-origin discovered endpoints are refused (M20): a separate auth
    // server must be configured explicitly, never silently discovered.
    await expect(
      discoverOAuthConfig("https://mcp.example.com/sse", {}, async () => ({
        status: 200,
        json: {
          authorization_endpoint: "https://auth.example.com/authorize",
          token_endpoint: "https://auth.example.com/token",
        },
      })),
    ).rejects.toThrow(/different origin/);
    await expect(
      discoverOAuthConfig("http://mcp.example.com/sse", {}, async () => ({
        status: 200,
        json: {},
      })),
    ).rejects.toThrow(/https/);
  });

  it("token provider refreshes expired tokens and persists them", async () => {
    let stored: OAuthTokens | null = {
      accessToken: "old",
      refreshToken: "rt",
      expiresAt: 500,
    };
    const provider = oauthTokenProvider({
      store: {
        load: () => stored,
        save: (_name, tokens) => {
          stored = tokens;
        },
        clear: () => {
          stored = null;
        },
      },
      configFor: () => ({ config, resourceUrl: "https://mcp.example.com" }),
      fetcher: async () => ({
        status: 200,
        json: { access_token: "fresh", expires_in: 3600 },
      }),
      now: () => 1_000_000,
    });
    expect(await provider("srv", "https://mcp.example.com")).toBe("fresh");
    expect(stored?.accessToken).toBe("fresh");
    // Origin binding: same server name, different origin -> no token.
    expect(await provider("srv", "https://attacker.example")).toBeNull();
    stored = null;
    expect(await provider("srv", "https://mcp.example.com")).toBeNull();
  });
});
