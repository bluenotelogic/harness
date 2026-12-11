/**
 * OAuth 2.1 client for ProofMEM — authorization-code + PKCE over a loopback
 * redirect, with a device-code fallback for headless machines.
 *
 * WHY LOOPBACK AND NOT A FIXED PORT: this is a public native client, so RFC 8252 §7.3
 * applies — bind an ephemeral port and register a regex redirect. The `proofmem-mcp`
 * client on Blue Note ID already has `http://(127\.0\.0\.1|localhost):[0-9]{1,5}/.*`
 * registered for exactly this. A fixed port would collide with whatever else is running.
 *
 * WHY WE STILL CALL /register: Authentik has no RFC 7591 dynamic client registration, so
 * mem-mcp serves a shim that hands back the pre-registered public client_id. Calling it is
 * the spec-correct discovery path and costs one request; `--client-id` skips it.
 *
 * NO CLIENT SECRET ANYWHERE. A public client cannot keep one, which is the whole point:
 * PKCE is what binds the authorization code to this process.
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import type { AddressInfo } from "node:net";

/** Endpoints as advertised by the resource + authorization-server metadata documents. */
export interface AsMetadata {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  device_authorization_endpoint?: string;
  registration_endpoint?: string;
  revocation_endpoint?: string;
  code_challenge_methods_supported?: string[];
}

export interface PkcePair {
  verifier: string;
  challenge: string;
}

/**
 * PKCE S256. The verifier is 32 random bytes base64url-encoded (43 chars — comfortably
 * inside RFC 7636's 43..128 range); the challenge is its SHA-256, also base64url.
 */
export function createPkce(): PkcePair {
  const verifier = base64url(randomBytes(32));
  const challenge = base64url(createHash("sha256").update(verifier).digest());
  return { verifier, challenge };
}

export function base64url(buf: Buffer): string {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * Constant-time compare for the `state` parameter. Not strictly required — state is an
 * integrity check, not a secret — but a length-independent comparison keeps the callback
 * handler free of an early-exit oracle, and it costs nothing.
 */
export function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

/**
 * Every discovered endpoint must be https and live on the same host as the issuer, and
 * must not smuggle credentials in the userinfo part. Same rule the PHP side applies in
 * lib/Auth/BlueNoteOidc.php — a metadata document is attacker-influencable input, so a
 * redirected authorization_endpoint is a credential-phishing primitive if left unchecked.
 *
 * Loopback (http://127.0.0.1) is exempt because that is our OWN redirect target, never a
 * discovered endpoint.
 */
export function assertSafeEndpoint(url: string, issuer: string, what: string): void {
  let u: URL;
  let iss: URL;
  try {
    u = new URL(url);
    iss = new URL(issuer);
  } catch {
    throw new Error(`${what} is not a valid URL: ${url}`);
  }
  if (u.protocol !== "https:") throw new Error(`${what} must be https, got: ${url}`);
  if (u.username || u.password) throw new Error(`${what} must not embed credentials: ${url}`);
  if (u.host !== iss.host) {
    throw new Error(`${what} host (${u.host}) does not match issuer host (${iss.host})`);
  }
}

async function getJson(url: string, what: string): Promise<Record<string, unknown>> {
  const res = await fetch(url, { headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`${what}: ${res.status} ${res.statusText} from ${url}`);
  return (await res.json()) as Record<string, unknown>;
}

/**
 * RFC 9728 protected-resource metadata -> RFC 8414 authorization-server metadata.
 *
 * The resource document is what a spec-compliant MCP client finds from the endpoint's
 * `401 + WWW-Authenticate: Bearer resource_metadata="..."`. We follow the same chain
 * rather than hardcoding paths, so a self-hosted deployment works with only `--url`.
 */
export async function discover(baseUrl: string): Promise<AsMetadata> {
  const prm = await getJson(
    `${baseUrl}/.well-known/oauth-protected-resource`,
    "protected-resource metadata"
  );
  const servers = prm["authorization_servers"];
  const asBase =
    Array.isArray(servers) && typeof servers[0] === "string" ? (servers[0] as string) : baseUrl;

  const doc = await getJson(
    `${asBase.replace(/\/$/, "")}/.well-known/oauth-authorization-server`,
    "authorization-server metadata"
  );

  const issuer = String(doc["issuer"] ?? asBase);
  const meta: AsMetadata = {
    issuer,
    authorization_endpoint: String(doc["authorization_endpoint"] ?? ""),
    token_endpoint: String(doc["token_endpoint"] ?? ""),
    device_authorization_endpoint: optString(doc["device_authorization_endpoint"]),
    registration_endpoint: optString(doc["registration_endpoint"]),
    revocation_endpoint: optString(doc["revocation_endpoint"]),
    code_challenge_methods_supported: Array.isArray(doc["code_challenge_methods_supported"])
      ? (doc["code_challenge_methods_supported"] as string[])
      : undefined,
  };

  if (!meta.authorization_endpoint || !meta.token_endpoint) {
    throw new Error("authorization-server metadata is missing authorization_endpoint/token_endpoint");
  }
  assertSafeEndpoint(meta.authorization_endpoint, issuer, "authorization_endpoint");
  assertSafeEndpoint(meta.token_endpoint, issuer, "token_endpoint");
  if (meta.device_authorization_endpoint) {
    assertSafeEndpoint(meta.device_authorization_endpoint, issuer, "device_authorization_endpoint");
  }
  if (meta.registration_endpoint) {
    assertSafeEndpoint(meta.registration_endpoint, issuer, "registration_endpoint");
  }
  // The refresh token is POSTed here, so it gets the same pinning as the token endpoint.
  if (meta.revocation_endpoint) {
    assertSafeEndpoint(meta.revocation_endpoint, issuer, "revocation_endpoint");
  }

  // Refuse to downgrade. If the server does not advertise S256 we would be left with
  // `plain`, which offers no protection against an intercepted authorization code.
  const methods = meta.code_challenge_methods_supported;
  if (methods && !methods.includes("S256")) {
    throw new Error("authorization server does not advertise PKCE S256 — refusing to continue");
  }
  return meta;
}

function optString(v: unknown): string | undefined {
  return typeof v === "string" && v !== "" ? v : undefined;
}

/** The DCR shim. Any failure falls back to the caller's default client_id. */
export async function registerClient(
  meta: AsMetadata,
  fallbackClientId: string
): Promise<string> {
  if (!meta.registration_endpoint) return fallbackClientId;
  try {
    const res = await fetch(meta.registration_endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "ProofMEM harness CLI",
        redirect_uris: ["http://127.0.0.1/callback"],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    });
    if (!res.ok) return fallbackClientId;
    const body = (await res.json()) as Record<string, unknown>;
    return optString(body["client_id"]) ?? fallbackClientId;
  } catch {
    return fallbackClientId;
  }
}

export interface TokenResponse {
  access_token: string;
  token_type?: string;
  expires_in?: number;
  refresh_token?: string;
}

/**
 * The token endpoint answered `{"error":"access_denied"}`. Through the proofmem.com gateway that
 * is a PRODUCT refusal behind a Blue Note ID sign-in that worked: the gateway maps three upstream
 * answers onto it (403 no ProofMEM subscription, 409, and 422 identity incomplete -- no verified
 * email, or the client did not request `blue_note_identity`). Printed raw it read as
 * `token exchange failed: 400 {"error":"access_denied"}`, which sends people to sign in again; the
 * caller names the causes instead. On the device flow it can also mean the request was declined
 * (RFC 8628 §3.5), hence `flow`. Carries nothing from the response body.
 */
export class AccessDeniedError extends Error {
  constructor(readonly flow: "browser" | "device") {
    super("the server refused to issue a token (access_denied)");
    this.name = "AccessDeniedError";
  }
}

/** The OAuth `error` code in a token-endpoint error body, or "" when there is none. */
function oauthErrorCode(body: string): string {
  try {
    const error = (JSON.parse(body) as Record<string, unknown> | null)?.["error"];
    return typeof error === "string" ? error : "";
  } catch {
    return "";
  }
}

async function postForm(url: string, form: Record<string, string>): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams(form).toString(),
  });
}

/**
 * Browser flow. Resolves with an access token, or rejects on timeout / user denial.
 *
 * The listener binds 127.0.0.1 EXPLICITLY (not 0.0.0.0) so nothing off-box can reach the
 * callback, and it shuts down the moment it has an answer — a lingering listener holding a
 * valid `state` is a needless window.
 */
export async function authorizeViaBrowser(opts: {
  meta: AsMetadata;
  clientId: string;
  scope: string;
  resource: string;
  timeoutMs?: number;
  openBrowser?: boolean;
  log?: (msg: string) => void;
}): Promise<TokenResponse> {
  const { meta, clientId, scope, resource } = opts;
  const log = opts.log ?? (() => {});
  const timeoutMs = opts.timeoutMs ?? 5 * 60_000;
  const pkce = createPkce();
  const state = base64url(randomBytes(24));

  const { code, redirectUri, server } = await new Promise<{
    code: string;
    redirectUri: string;
    server: ReturnType<typeof createServer>;
  }>((resolve, reject) => {
    const srv = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname !== "/callback") {
        res.writeHead(404).end("not found");
        return;
      }
      const err = url.searchParams.get("error");
      const gotState = url.searchParams.get("state") ?? "";
      const gotCode = url.searchParams.get("code") ?? "";

      if (err) {
        respond(res, `Authorization failed: ${err}`);
        reject(new Error(`authorization denied: ${err}`));
        return;
      }
      if (!safeEqual(gotState, state)) {
        // A mismatched state means this callback did not come from the request we made.
        respond(res, "State mismatch — request rejected. You can close this tab.");
        reject(new Error("state mismatch — possible CSRF, aborting"));
        return;
      }
      if (!gotCode) {
        respond(res, "No authorization code returned.");
        reject(new Error("no authorization code in callback"));
        return;
      }
      respond(res, "Signed in. You can close this tab and return to the terminal.");
      const addr = srv.address() as AddressInfo;
      resolve({ code: gotCode, redirectUri: loopbackUri(addr.port), server: srv });
    });

    srv.on("error", reject);
    // Port 0 = let the OS pick a free ephemeral port.
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address() as AddressInfo;
      const authUrl = new URL(meta.authorization_endpoint);
      authUrl.searchParams.set("response_type", "code");
      authUrl.searchParams.set("client_id", clientId);
      authUrl.searchParams.set("redirect_uri", loopbackUri(addr.port));
      authUrl.searchParams.set("scope", scope);
      authUrl.searchParams.set("state", state);
      authUrl.searchParams.set("code_challenge", pkce.challenge);
      authUrl.searchParams.set("code_challenge_method", "S256");
      // RFC 8707: name the resource this token is for, so it cannot be replayed elsewhere.
      authUrl.searchParams.set("resource", resource);

      log(`Opening your browser to sign in to Blue Note ID…`);
      log(`  If it does not open, paste this into a browser:\n  ${authUrl.toString()}\n`);
      // Say how long the window is. Without this the process just dies at the deadline with no
      // prior warning, which reads as a broken CLI rather than "you had five minutes".
      log(`Waiting for you to sign in… (this window closes in ${Math.round(timeoutMs / 1000)}s — widen it with --timeout)`);
      if (opts.openBrowser !== false) openInBrowser(authUrl.toString());
    });

    setTimeout(() => {
      srv.close();
      reject(new Error(`timed out after ${Math.round(timeoutMs / 1000)}s waiting for the browser`));
    }, timeoutMs).unref();
  });

  server.close();

  const res = await postForm(meta.token_endpoint, {
    grant_type: "authorization_code",
    code,
    redirect_uri: redirectUri,
    client_id: clientId,
    code_verifier: pkce.verifier,
    resource,
  });
  if (!res.ok) {
    const text = await safeText(res);
    if (oauthErrorCode(text) === "access_denied") throw new AccessDeniedError("browser");
    throw new Error(`token exchange failed: ${res.status} ${text}`);
  }
  return (await res.json()) as TokenResponse;
}

function loopbackUri(port: number): string {
  return `http://127.0.0.1:${port}/callback`;
}

function respond(res: import("node:http").ServerResponse, message: string): void {
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(
    `<!doctype html><meta charset="utf-8"><title>ProofMEM</title>` +
      `<body style="font:16px/1.5 system-ui,sans-serif;padding:3rem;max-width:34rem;margin:auto">` +
      `<h1 style="font-size:1.25rem">ProofMEM</h1><p>${escapeHtml(message)}</p></body>`
  );
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string
  );
}

/**
 * Device-code flow — for a headless box, an SSH session, or any machine where opening a
 * browser is not possible. Authentik supports this grant natively and `proofmem-mcp`
 * already has it enabled, so there is no server-side work behind this path.
 */
export async function authorizeViaDevice(opts: {
  meta: AsMetadata;
  clientId: string;
  scope: string;
  resource: string;
  timeoutMs?: number;
  log?: (msg: string) => void;
}): Promise<TokenResponse> {
  const { meta, clientId, scope, resource } = opts;
  const log = opts.log ?? (() => {});
  if (!meta.device_authorization_endpoint) {
    throw new Error("this server does not advertise a device_authorization_endpoint");
  }

  const startRes = await postForm(meta.device_authorization_endpoint, {
    client_id: clientId,
    scope,
  });
  if (!startRes.ok) {
    throw new Error(`device authorization failed: ${startRes.status} ${await safeText(startRes)}`);
  }
  const start = (await startRes.json()) as Record<string, unknown>;
  const deviceCode = String(start["device_code"] ?? "");
  const userCode = String(start["user_code"] ?? "");
  const verifyUri = String(start["verification_uri_complete"] ?? start["verification_uri"] ?? "");
  // RFC 8628 §3.5: honour the server's interval; default 5s. Poll faster and you get
  // slow_down responses, which only makes the flow take longer.
  let intervalMs = Math.max(1, Number(start["interval"] ?? 5)) * 1000;
  const serverExpiry = Date.now() + Math.max(60, Number(start["expires_in"] ?? 600)) * 1000;
  // A client-side --timeout can only ever SHORTEN this. The device code's lifetime belongs to
  // the IdP (ours issues 60s), so waiting past it would only poll a code the server has already
  // discarded — take whichever deadline lands first.
  const expiresAt = opts.timeoutMs
    ? Math.min(serverExpiry, Date.now() + opts.timeoutMs)
    : serverExpiry;

  log(`\n  Open:  ${verifyUri}`);
  log(`  Code:  ${userCode}\n`);
  // Surface the window: our IdP issues 60-second device codes, which is tight enough that a
  // user who wanders off to find their password comes back to an expired one. Saying so beats
  // a bare "expired" error after the fact.
  log(`Waiting for you to approve… (this code expires in ${Math.round((expiresAt - Date.now()) / 1000)}s)`);

  for (;;) {
    if (Date.now() > expiresAt) throw new Error("device code expired before approval");
    await sleep(intervalMs);
    const res = await postForm(meta.token_endpoint, {
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      device_code: deviceCode,
      client_id: clientId,
      resource,
    });
    if (res.ok) return (await res.json()) as TokenResponse;

    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    const error = String(body["error"] ?? "");
    if (error === "authorization_pending") continue;
    if (error === "slow_down") {
      intervalMs += 5000;
      continue;
    }
    // Blue Note ID (Authentik) answers a still-pending device grant with `invalid_grant`
    // instead of RFC 8628 §3.5's `authorization_pending`. A spec-literal client therefore
    // aborts on the FIRST poll — roughly five seconds in, long before a human can approve —
    // which made --device unusable against our own IdP. Treat it as pending: the expiresAt
    // deadline above still bounds the loop, so a genuinely bad or revoked device_code ends
    // as "device code expired before approval" rather than hanging forever.
    if (error === "invalid_grant") continue;
    if (error === "access_denied") throw new AccessDeniedError("device");
    throw new Error(`device authorization failed: ${error || res.status}`);
  }
}

/**
 * RFC 7009: end a sign-in's refresh grant. Best effort — true only when the server confirmed.
 *
 * WHY: the CLI asks for `offline_access`, so a sign-in comes back with a refresh token it never
 * uses — everything it needs is fetched with the access token seconds later. Through the
 * proofmem.com gateway that refresh token is a handle to an encrypted Blue Note ID refresh token
 * the gateway keeps for up to 35 days. Without this, every `init`, `--dry-run` included, left
 * one such record behind on the server (pilot review, 2026-10-26).
 *
 * Never throws and never logs: a failure here must not fail an install that already worked, and
 * the token is a credential.
 */
export async function revokeRefreshToken(
  meta: AsMetadata,
  clientId: string,
  refreshToken: string | undefined
): Promise<boolean> {
  if (!meta.revocation_endpoint || !refreshToken) return false;
  try {
    const res = await fetch(meta.revocation_endpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams({
        token: refreshToken,
        token_type_hint: "refresh_token",
        client_id: clientId,
      }).toString(),
      signal: AbortSignal.timeout(10_000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function safeText(res: Response): Promise<string> {
  try {
    return (await res.text()).slice(0, 300);
  } catch {
    return "";
  }
}

/**
 * The command that opens `url` in the default browser on `platform`, or null for anything that
 * is not an http(s) URL. No shell is involved on any platform.
 *
 * Windows uses `rundll32 url.dll,FileProtocolHandler <url>`. The old `cmd /c start "" <url>`
 * handed the URL to cmd.exe, which ends a command at every unquoted `&`: the browser opened
 * `/oauth/authorize?response_type=code` and nothing more, the server answered invalid_request,
 * and only pasting the printed URL worked (found in the Antigravity pilot, 2026-10-27).
 * rundll32 is started directly, so the URL arrives as one argument, query and all.
 */
export function browserCommand(
  url: string,
  platform: NodeJS.Platform = process.platform,
): { cmd: string; args: string[] } | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
  if (platform === "win32") return { cmd: "rundll32.exe", args: ["url.dll,FileProtocolHandler", url] };
  if (platform === "darwin") return { cmd: "open", args: [url] };
  return { cmd: "xdg-open", args: [url] };
}

/**
 * Best-effort browser launch. Failure is non-fatal — the URL is always printed first, so a
 * machine with no default browser still completes the flow by copy/paste.
 */
function openInBrowser(url: string): void {
  const command = browserCommand(url);
  if (!command) return;
  try {
    spawn(command.cmd, command.args, { stdio: "ignore", detached: true, shell: false }).unref();
  } catch {
    /* printed above; nothing to do */
  }
}
