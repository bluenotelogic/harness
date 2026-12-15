/**
 * Fetching the harness bootstrap bundle.
 *
 * THE TWO-STEP THAT IS EASY TO GET WRONG: `/api/harness_bootstrap.php` authenticates with
 * `authenticateTenantToken()`, so it does NOT accept a Blue Note ID access token. The OAuth
 * token has to be traded for a caveauMEM tenant token first:
 *
 *     Blue Note ID access token
 *       -> POST /api/oidc_exchange.php     (PHP resolves identity -> tenant, the same
 *                                           BlueNoteLink::resolve() the browser login uses)
 *       -> cmem_… tenant token (short-lived, ~1h)
 *       -> GET  /api/harness_bootstrap.php
 *
 * Tenancy deliberately stays in PHP: the MCP shim cannot see the database, and one place
 * should decide who gets in. A 403 from the exchange is a PRODUCT answer ("authenticated,
 * but no memory subscription"), not an auth failure, and must be reported as such — telling
 * someone their login failed when their billing lapsed sends them to the wrong place.
 *
 * Behind the proofmem.com OAuth gateway the first step has already happened server-side: its
 * `/oauth/token` performs that same exchange and returns the cmem_… key itself. See
 * tenantTokenForSignIn() — exchanging that key a second time is the bug it exists to prevent.
 *
 * Note the paths: Apache aliases `/api` to `api/v1`, so the live URL is
 * `/api/oidc_exchange.php`, NOT `/api/v1/oidc_exchange.php`.
 */

export interface HarnessBundle {
  version: number;
  generated_at?: string;
  endpoint: {
    mcp_url: string;
    base_url: string;
    /** Null on a key-only server, which serves no OAuth metadata (see auth.mcp_auth). */
    resource_metadata?: string | null;
  };
  tenant: { id: number; slug: string };
  mcp_json: { mcpServers: Record<string, unknown> };
  routing?: {
    providers_yaml?: string;
    profiles_yaml?: string;
    default_profile?: string;
    source?: string;
  };
  auth?: {
    /**
     * How the server's /mcp authenticates: "oauth" (sign-in exists) or "bearer" (a self-hosted
     * appliance that takes keys only; keyonly.ts). Absent from servers older than 2026-12-13,
     * which all offer sign-in or say nothing; absent is treated as sign-in, as before.
     */
    mcp_auth?: string;
    preferred?: string;
    oauth_hosts?: string[];
    token_hosts?: string[];
    note?: string;
  };
  token?: {
    value: string;
    label?: string;
    /** ISO 8601 UTC. Non-secret -- safe to print, unlike `value`. */
    expires_at?: string;
    usage?: string;
    codex_toml?: string;
  };
}

/** The bundle shape this CLI understands. Refuse a newer one rather than half-apply it. */
export const SUPPORTED_BUNDLE_VERSION = 1;

export class SubscriptionRequiredError extends Error {}

/** Authenticated, but the identity lacks something the server needs (422). Re-login won't fix it. */
export class IdentityIncompleteError extends Error {}

/**
 * ProofMEM refused to mint (403 {"code": "mint_not_allowed"}). Since 2026-11-28 a Blue Note ID
 * sign-in key may mint one hook key, right after signing in; every other mint needs the console's
 * Harness connect key. `reason` is the server's own sentence; `unsaved` holds the console labels of
 * keys this run minted before the refusal, which it never writes anywhere.
 */
export class MintNotAllowedError extends Error {
  unsaved: string[] = [];
  constructor(readonly reason: string) {
    super(`mint_not_allowed: ${reason}`);
  }
}

export async function exchangeForTenantToken(
  baseUrl: string,
  accessToken: string
): Promise<string> {
  const res = await fetch(`${baseUrl}/api/oidc_exchange.php`, {
    method: "POST",
    headers: { authorization: `Bearer ${accessToken}`, accept: "application/json" },
  });

  if (res.status === 403) {
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    throw new SubscriptionRequiredError(
      String(body["error"] ?? "This Blue Note Account has no ProofMEM subscription")
    );
  }
  // 422 = the token was ACCEPTED but the identity behind it cannot be used (e.g. no verified
  // email because the client asked for the wrong scope). Reporting that as a failed exchange
  // sends people to re-authenticate, which cannot possibly help — the server's message names
  // the actual cause, so pass it through verbatim.
  if (res.status === 422) {
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    throw new IdentityIncompleteError(
      String(body["error"] ?? "This Blue Note Account is missing a required claim")
    );
  }
  if (res.status === 503) {
    throw new Error("Blue Note ID is temporarily unavailable — nothing is wrong with your login. Try again shortly.");
  }
  if (!res.ok) {
    throw new Error(`token exchange failed: ${res.status} ${await snippet(res)}`);
  }
  const body = (await res.json()) as Record<string, unknown>;
  const token = body["token"];
  if (typeof token !== "string" || token === "") {
    throw new Error("token exchange returned no token");
  }
  return token;
}

/** A ProofMEM tenant key — what the gateway's `/oauth/token` hands out. Never a Blue Note ID token. */
export const TENANT_TOKEN_PATTERN = /^cmem_[A-Za-z0-9_-]{16,}$/;

/**
 * The tenant token for the access token a sign-in produced.
 *
 * 🔴 Through the proofmem.com gateway the OAuth access token IS already the tenant token: the
 * gateway exchanged the Blue Note ID token server-side before answering `/oauth/token`.
 * Re-exchanging it sent a cmem_ key to Blue Note ID userinfo, which answers 401, so a sign-in
 * through the gateway could never complete (pilot release blocker B1, 2026-10-25). A Blue Note
 * ID token — a self-hosted deployment, or a server without the gateway — still goes through the
 * exchange, unchanged.
 */
export async function tenantTokenForSignIn(baseUrl: string, accessToken: string): Promise<string> {
  if (TENANT_TOKEN_PATTERN.test(accessToken)) return accessToken;
  return exchangeForTenantToken(baseUrl, accessToken);
}

export async function fetchBundle(
  baseUrl: string,
  tenantToken: string,
  opts: { mintToken?: boolean } = {}
): Promise<HarnessBundle> {
  const url = new URL(`${baseUrl}/api/harness_bootstrap.php`);
  if (opts.mintToken) url.searchParams.set("mint_token", "1");

  const res = await fetch(url, {
    headers: { authorization: `Bearer ${tenantToken}`, accept: "application/json" },
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    if (res.status === 403) {
      let body: unknown = null;
      try {
        body = JSON.parse(text);
      } catch {
        /* not JSON: an ordinary failure below */
      }
      const fields = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
      if (fields["code"] === "mint_not_allowed") {
        throw new MintNotAllowedError(typeof fields["error"] === "string" ? fields["error"] : "");
      }
    }
    throw new Error(`bootstrap fetch failed: ${res.status} ${text.slice(0, 300)}`);
  }
  return validateBundle(await res.json());
}

/**
 * Validate before writing anything. Every field below is dereferenced by a writer, and a
 * half-written config is worse than none — better to fail with a clear message than to
 * leave a `.mcp.json` pointing at `undefined`.
 */
export function validateBundle(raw: unknown): HarnessBundle {
  if (typeof raw !== "object" || raw === null) throw new Error("bootstrap response was not an object");
  const b = raw as Record<string, unknown>;

  const version = Number(b["version"] ?? 0);
  if (!Number.isFinite(version) || version < 1) throw new Error("bootstrap response has no version");
  if (version > SUPPORTED_BUNDLE_VERSION) {
    throw new Error(
      `this server speaks bundle version ${version}; this CLI understands ${SUPPORTED_BUNDLE_VERSION}. ` +
        `Upgrade with: npm i -g @bluenotelogic/harness@latest`
    );
  }

  const endpoint = b["endpoint"] as Record<string, unknown> | undefined;
  const mcpUrl = endpoint && endpoint["mcp_url"];
  if (typeof mcpUrl !== "string" || !/^https?:\/\//.test(mcpUrl)) {
    throw new Error("bootstrap response has no usable endpoint.mcp_url");
  }

  const mcpJson = b["mcp_json"] as Record<string, unknown> | undefined;
  const servers = mcpJson && mcpJson["mcpServers"];
  if (typeof servers !== "object" || servers === null || Array.isArray(servers)) {
    throw new Error("bootstrap response has no mcp_json.mcpServers object");
  }
  if (Object.keys(servers).length === 0) {
    throw new Error("bootstrap response returned an empty mcp_json.mcpServers");
  }

  return raw as HarnessBundle;
}

async function snippet(res: Response): Promise<string> {
  try {
    return (await res.text()).slice(0, 300);
  } catch {
    return "";
  }
}
