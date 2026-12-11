/**
 * OAuth primitives. The endpoint-safety checks matter most: a metadata document is
 * attacker-influencable input, and a redirected authorization_endpoint is a
 * credential-phishing primitive if it is not pinned to the issuer's host.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import {
  createPkce,
  base64url,
  safeEqual,
  assertSafeEndpoint,
  authorizeViaDevice,
  AccessDeniedError,
  discover,
  revokeRefreshToken,
  browserCommand,
} from "../dist/oauth.js";

const ISSUER = "https://mem.bnlgit.com";

test("PKCE challenge is the base64url SHA-256 of the verifier (RFC 7636 S256)", () => {
  const { verifier, challenge } = createPkce();
  const expected = base64url(createHash("sha256").update(verifier).digest());
  assert.equal(challenge, expected);
});

test("PKCE verifier is inside the RFC 7636 43..128 range and url-safe", () => {
  const { verifier } = createPkce();
  assert.ok(verifier.length >= 43 && verifier.length <= 128, `length was ${verifier.length}`);
  assert.match(verifier, /^[A-Za-z0-9\-_]+$/, "must not need percent-encoding");
});

test("PKCE pairs are not reused between calls", () => {
  assert.notEqual(createPkce().verifier, createPkce().verifier);
});

test("base64url output carries no +, / or = padding", () => {
  for (let i = 0; i < 50; i++) {
    assert.doesNotMatch(base64url(createHash("sha256").update(String(i)).digest()), /[+/=]/);
  }
});

test("safeEqual matches identical strings and rejects everything else", () => {
  assert.ok(safeEqual("abc123", "abc123"));
  assert.ok(!safeEqual("abc123", "abc124"));
  assert.ok(!safeEqual("abc", "abc123"), "a length difference must not throw");
  assert.ok(!safeEqual("", "x"));
});

test("a cross-host endpoint is refused (the phishing case)", () => {
  assert.throws(
    () => assertSafeEndpoint("https://evil.invalid/authorize", ISSUER, "authorization_endpoint"),
    /does not match issuer host/
  );
});

test("a plaintext http endpoint is refused", () => {
  assert.throws(
    () => assertSafeEndpoint("http://mem.bnlgit.com/authorize", ISSUER, "authorization_endpoint"),
    /must be https/
  );
});

test("an endpoint embedding credentials is refused", () => {
  assert.throws(
    () => assertSafeEndpoint("https://user:pw@mem.bnlgit.com/authorize", ISSUER, "authorization_endpoint"),
    /must not embed credentials/
  );
});

test("a lookalike host is refused", () => {
  assert.throws(
    () => assertSafeEndpoint("https://mem.bnlgit.com.evil.invalid/a", ISSUER, "x"),
    /does not match issuer host/
  );
});

test("a same-host https endpoint on any path is accepted", () => {
  assert.doesNotThrow(() => assertSafeEndpoint(`${ISSUER}/oauth/authorize`, ISSUER, "x"));
  assert.doesNotThrow(() => assertSafeEndpoint(`${ISSUER}/application/o/mem/`, ISSUER, "x"));
});

test("garbage is refused rather than coerced", () => {
  assert.throws(() => assertSafeEndpoint("not a url", ISSUER, "x"), /not a valid URL/);
});

/** Metadata documents served by a stubbed fetch, for discover(). */
async function withMetadata(asDoc, fn) {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const doc = String(url).endsWith("/oauth-protected-resource") ? { authorization_servers: [ISSUER] } : asDoc;
    return new Response(JSON.stringify(doc), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    return await fn();
  } finally {
    globalThis.fetch = realFetch;
  }
}

const AS_DOC = {
  issuer: ISSUER,
  authorization_endpoint: `${ISSUER}/oauth/authorize`,
  token_endpoint: `${ISSUER}/oauth/token`,
  code_challenge_methods_supported: ["S256"],
};

test("discover() reads the revocation endpoint, pinned to the issuer's host like the others", async () => {
  const meta = await withMetadata({ ...AS_DOC, revocation_endpoint: `${ISSUER}/oauth/revoke` }, () => discover(ISSUER));
  assert.equal(meta.revocation_endpoint, `${ISSUER}/oauth/revoke`);
  await assert.rejects(
    withMetadata({ ...AS_DOC, revocation_endpoint: "https://evil.invalid/revoke" }, () => discover(ISSUER)),
    /revocation_endpoint host/,
    "the refresh token is POSTed there, so a cross-host one is the phishing case again"
  );
});

test("revokeRefreshToken posts an RFC 7009 form and reports only what the server confirmed", async () => {
  const meta = { ...AS_DOC, revocation_endpoint: `${ISSUER}/oauth/revoke` };
  const realFetch = globalThis.fetch;
  const sent = [];
  let answer = () => new Response("", { status: 200 });
  globalThis.fetch = async (url, init) => {
    sent.push({ url: String(url), form: Object.fromEntries(new URLSearchParams(String(init.body))) });
    return answer();
  };
  try {
    assert.equal(await revokeRefreshToken(meta, "proofmem-mcp", "rt-value"), true);
    assert.deepEqual(sent, [{
      url: `${ISSUER}/oauth/revoke`,
      form: { token: "rt-value", token_type_hint: "refresh_token", client_id: "proofmem-mcp" },
    }]);
    answer = () => new Response("{}", { status: 503 });
    assert.equal(await revokeRefreshToken(meta, "proofmem-mcp", "rt-value"), false);
    answer = () => { throw new TypeError("fetch failed"); };
    assert.equal(await revokeRefreshToken(meta, "proofmem-mcp", "rt-value"), false, "a network error never throws");
    sent.length = 0;
    assert.equal(await revokeRefreshToken(AS_DOC, "proofmem-mcp", "rt-value"), false);
    assert.equal(await revokeRefreshToken(meta, "proofmem-mcp", undefined), false);
    assert.deepEqual(sent, [], "no endpoint or no refresh token: nothing is sent");
  } finally {
    globalThis.fetch = realFetch;
  }
});

/**
 * Regression: Blue Note ID (Authentik) answers a still-pending device grant with
 * `invalid_grant` rather than RFC 8628's `authorization_pending`. Treating that as fatal
 * made --device abort ~5s in, before any human could approve, so the flow could never
 * succeed against our own IdP. Verified against the live endpoint on 2026-08-13.
 */
test("device poll keeps waiting when the IdP reports a pending grant as invalid_grant", async () => {
  const meta = {
    issuer: ISSUER,
    device_authorization_endpoint: `${ISSUER}/oauth/device`,
    token_endpoint: `${ISSUER}/oauth/token`,
  };
  const realFetch = globalThis.fetch;
  let polls = 0;
  globalThis.fetch = async (url) => {
    const target = String(url);
    if (target.endsWith("/oauth/device")) {
      return new Response(
        JSON.stringify({
          device_code: "dc-test",
          user_code: "123456789",
          verification_uri: "https://id.example/device",
          interval: 1,
          expires_in: 600,
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    polls += 1;
    // Two pending polls reported the Authentik way, then approval.
    if (polls <= 2) {
      return new Response(JSON.stringify({ error: "invalid_grant" }), {
        status: 400,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ access_token: "at-test", token_type: "Bearer" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  try {
    const tok = await authorizeViaDevice({
      meta,
      clientId: "blue-note-mem-mcp",
      scope: "openid",
      resource: ISSUER,
      log: () => {},
    });
    assert.equal(tok.access_token, "at-test", "must return the token issued after approval");
    assert.equal(polls, 3, "must have polled through both invalid_grant responses");
  } finally {
    globalThis.fetch = realFetch;
  }
});

/**
 * `--timeout` bounds the device wait too, but only downward: the IdP owns the device code's
 * lifetime. Server says 600s, caller says ~1.2s, so the caller's deadline must win — otherwise
 * a user who passes --timeout on a headless box waits ten minutes regardless.
 */
test("a client timeout shorter than the server's device-code expiry wins", async () => {
  const meta = {
    issuer: ISSUER,
    device_authorization_endpoint: `${ISSUER}/oauth/device`,
    token_endpoint: `${ISSUER}/oauth/token`,
  };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).endsWith("/oauth/device")) {
      return new Response(
        // 600s server-side window — nobody is going to approve this one.
        JSON.stringify({ device_code: "dc", user_code: "1", interval: 1, expires_in: 600 }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    return new Response(JSON.stringify({ error: "authorization_pending" }), {
      status: 400,
      headers: { "content-type": "application/json" },
    });
  };
  const started = Date.now();
  try {
    await assert.rejects(
      authorizeViaDevice({
        meta, clientId: "c", scope: "openid", resource: ISSUER, timeoutMs: 1200, log: () => {},
      }),
      /device code expired before approval/
    );
    assert.ok(Date.now() - started < 30_000, "must honour the caller's deadline, not the server's");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("device poll still fails loudly on a genuinely fatal error", async () => {
  const meta = {
    issuer: ISSUER,
    device_authorization_endpoint: `${ISSUER}/oauth/device`,
    token_endpoint: `${ISSUER}/oauth/token`,
  };
  const realFetch = globalThis.fetch;
  let tokenError = "access_denied";
  globalThis.fetch = async (url) => {
    if (String(url).endsWith("/oauth/device")) {
      return new Response(
        JSON.stringify({ device_code: "dc", user_code: "1", interval: 1, expires_in: 600 }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    return new Response(JSON.stringify({ error: tokenError }), {
      status: 400,
      headers: { "content-type": "application/json" },
    });
  };
  try {
    // access_denied is a declined request (RFC 8628) or, through the gateway, a product refusal:
    // typed, so the CLI can say which causes to check, and never mistaken for "still deciding".
    await assert.rejects(
      authorizeViaDevice({ meta, clientId: "c", scope: "openid", resource: ISSUER, log: () => {} }),
      (e) => e instanceof AccessDeniedError && e.flow === "device" && /access_denied/.test(e.message),
      "a user who declines must not be mistaken for one who is still deciding"
    );
    tokenError = "expired_token";
    await assert.rejects(
      authorizeViaDevice({ meta, clientId: "c", scope: "openid", resource: ISSUER, log: () => {} }),
      (e) => !(e instanceof AccessDeniedError) && /device authorization failed: expired_token/.test(e.message)
    );
  } finally {
    globalThis.fetch = realFetch;
  }
});

// Antigravity pilot, 2026-10-27: on Windows the sign-in URL went through `cmd /c start`, and cmd
// cut it at the first `&`, so the browser opened /oauth/authorize?response_type=code only.
test("browserCommand opens the whole sign-in URL on Windows, without cmd.exe", () => {
  const url =
    "https://proofmem.com/oauth/authorize?response_type=code&client_id=proofmem-mcp&redirect_uri=http%3A%2F%2F127.0.0.1%3A61050%2Fcallback&scope=openid+profile&state=s&code_challenge=c&code_challenge_method=S256";
  const win = browserCommand(url, "win32");
  assert.ok(win, "a Windows command");
  assert.notEqual(win.cmd.toLowerCase().replace(/\.exe$/, ""), "cmd", "never through cmd.exe, which splits at &");
  assert.equal(win.cmd, "rundll32.exe");
  assert.deepEqual(win.args, ["url.dll,FileProtocolHandler", url]);
  assert.equal(win.args.filter((a) => a.includes("&")).length, 1, "the query travels as one argument");
  assert.deepEqual(browserCommand(url, "darwin"), { cmd: "open", args: [url] });
  assert.deepEqual(browserCommand(url, "linux"), { cmd: "xdg-open", args: [url] });
});

test("browserCommand refuses anything that is not an http(s) URL", () => {
  for (const bad of ["file:///C:/Windows/system32/calc.exe", "javascript:alert(1)", "not a url", "ms-settings:"]) {
    assert.equal(browserCommand(bad, "win32"), null, bad);
  }
});
