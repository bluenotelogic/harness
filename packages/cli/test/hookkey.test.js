/**
 * src/hookkey.ts: the live check (`doctor --live`), GET <memoryApiUrl>/token_info.php with the hook
 * key, and the record beside the key (its expiry and console label). A stub plays ProofMEM and
 * records every request, so "sent nowhere" is a checked property. The stub's answers follow
 * caveau-mem's api/v1/token_info.php (6943fa9): 200 with the calling key's expires_at, 401
 * "Invalid or expired token" for a revoked or expired key, 403 for a refused one.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { liveHookKeyStatus } from "../dist/hookkey.js";

const KEY = `cmem_${"k".repeat(48)}`;

/** A key file, with its expiry record beside it when `expiresAt` is given. */
function keyFile(expiresAt) {
  const dir = mkdtempSync(join(tmpdir(), "bnl-hookkey-"));
  const file = join(dir, "hook-token");
  writeFileSync(file, `${KEY}\n`);
  if (expiresAt !== undefined) writeFileSync(`${file}.json`, JSON.stringify({ expiresAt }));
  return file;
}

async function withProofmem(answer, fn) {
  const requests = [];
  const server = createServer((req, res) => {
    requests.push({ method: req.method, path: req.url, auth: req.headers.authorization });
    const [status, body, headers = {}] = answer(req);
    res.writeHead(status, { "content-type": "application/json", ...headers }).end(body === undefined ? "" : JSON.stringify(body));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    return await fn({ api: `http://127.0.0.1:${server.address().port}/api`, requests });
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  }
}

const future = new Date(Date.now() + 30 * 86400000).toISOString();
const past = new Date(Date.now() - 86400000).toISOString();

test("a key ProofMEM accepts is valid, with the server's expiry; only token_info is asked, with the hook key", async () => {
  await withProofmem(() => [200, { tenant: { id: 3, slug: "bnl" }, principal: "user", scopes: ["memory:read"], expires_at: "2027-02-26T14:34:02Z" }], async ({ api, requests }) => {
    const result = await liveHookKeyStatus({ memoryApiUrl: `${api}/`, keyFile: keyFile(future) });
    assert.equal(result.state, "valid");
    assert.equal(result.expiresAt, "2027-02-26T14:34:02Z");
    assert.match(result.detail, /^valid, expires 2027-02-26T14:34:02Z \(http:\/\/127\.0\.0\.1:\d+\)$/);
    assert.deepEqual(requests, [{ method: "GET", path: "/api/token_info.php", auth: `Bearer ${KEY}` }]);
    assert.ok(!result.detail.includes(KEY), "the key is never in the report");
  });
  await withProofmem(() => [200, { expires_at: null }], async ({ api }) => {
    assert.match((await liveHookKeyStatus({ memoryApiUrl: api, keyFile: keyFile() })).detail, /^valid, no expiry/);
  });
});

test("a 401 is expired past the recorded expiry, revoked before it, and rejected with none recorded", async () => {
  await withProofmem(() => [401, { error: "Invalid or expired token" }], async ({ api }) => {
    const expired = await liveHookKeyStatus({ memoryApiUrl: api, keyFile: keyFile(past) });
    assert.equal(expired.state, "expired");
    assert.match(expired.detail, new RegExp(`it expired at ${past.replace(/[.]/g, "\\.")}`));
    const revoked = await liveHookKeyStatus({ memoryApiUrl: api, keyFile: keyFile(future) });
    assert.equal(revoked.state, "revoked");
    assert.match(revoked.detail, /before its recorded expiry .*, so it was revoked/);
    const unknown = await liveHookKeyStatus({ memoryApiUrl: api, keyFile: keyFile() });
    assert.equal(unknown.state, "rejected");
    assert.match(unknown.detail, /expired or was revoked \(no expiry is recorded beside it\)/);
  });
});

test("a 403 is refused with the server's one-line reason; a 404 or other status cannot say", async () => {
  await withProofmem(() => [403, { error: "Tenant is not active\n\u001b[31mfake" }], async ({ api }) => {
    const refused = await liveHookKeyStatus({ memoryApiUrl: api, keyFile: keyFile(future) });
    assert.equal(refused.state, "refused");
    assert.equal(refused.detail, "ProofMEM refused it (403: Tenant is not active??[31mfake)", "control characters are neutralised");
  });
  await withProofmem(() => [404, { error: "not found" }], async ({ api }) => {
    const missing = await liveHookKeyStatus({ memoryApiUrl: api, keyFile: keyFile(future) });
    assert.equal(missing.state, "unknown");
    assert.match(missing.detail, /has no token_info endpoint \(404\)/);
  });
  await withProofmem(() => [429, { error: "Too many requests" }], async ({ api }) => {
    assert.equal((await liveHookKeyStatus({ memoryApiUrl: api, keyFile: keyFile(future) })).detail, "ProofMEM answered 429: Too many requests");
  });
});

test("a redirect is not followed, so the key cannot be carried to the address it names", async () => {
  await withProofmem((req) => (req.url.startsWith("/elsewhere") ? [200, { expires_at: null }] : [302, undefined, { location: "/elsewhere/token_info.php" }]), async ({ api, requests }) => {
    const result = await liveHookKeyStatus({ memoryApiUrl: api, keyFile: keyFile(future) });
    assert.equal(result.state, "unknown");
    assert.match(result.detail, /answered with a redirect, which is not followed, so the key went nowhere else/);
    assert.deepEqual(requests.map((r) => r.path), ["/api/token_info.php"], "the redirect target was never asked");
  });
});

test("the key is sent only over https or to this machine, never with no key, and an unreachable server is said so", async () => {
  const calls = [];
  const fetchImpl = async (...args) => {
    calls.push(args);
    throw new Error("must not be called");
  };
  for (const memoryApiUrl of ["http://proofmem.example/api", "https://user:pw@proofmem.example/api", "ftp://proofmem.example/api", "not a url"]) {
    const result = await liveHookKeyStatus({ memoryApiUrl, keyFile: keyFile(future), fetchImpl });
    assert.equal(result.state, "unsafe", memoryApiUrl);
    assert.doesNotMatch(result.detail, /pw/, "a password in the URL is never printed");
  }
  const none = await liveHookKeyStatus({ memoryApiUrl: "https://proofmem.example/api", keyFile: join(tmpdir(), "no-such-hook-token"), fetchImpl });
  assert.equal(none.state, "no-key");
  assert.equal(calls.length, 0, "nothing was sent anywhere");

  // A port nothing listens on: the stub is closed before the call.
  const closed = await withProofmem(() => [200, {}], async ({ api }) => api);
  const unreachable = await liveHookKeyStatus({ memoryApiUrl: closed, keyFile: keyFile(future), timeoutMs: 5000 });
  assert.equal(unreachable.state, "unreachable");
  assert.match(unreachable.detail, /did not answer/);
});

test("the record beside the key holds its expiry and console label; the console URL is the memory API's origin", async () => {
  const { hookKeyExpiresAt, hookKeyLabel, hookKeyMeta, keysConsoleUrl } = await import("../dist/hookkey.js");
  const file = keyFile();
  writeFileSync(`${file}.json`, hookKeyMeta("2027-02-26T14:34:02.000Z", "harness-bootstrap 2026-11-28"));
  assert.equal(hookKeyExpiresAt(file, undefined), "2027-02-26T14:34:02.000Z");
  assert.equal(hookKeyLabel(file), "harness-bootstrap 2026-11-28");
  assert.doesNotMatch(readFileSync(`${file}.json`, "utf8"), /cmem_/, "the record is not secret and holds no key");
  writeFileSync(`${file}.json`, hookKeyMeta(undefined));
  assert.equal(hookKeyLabel(file), undefined, "a key minted without a label (before 0.4.3) has none");
  assert.equal(hookKeyLabel(file, JSON.stringify({ label: "a\nb" })), "a?b", "a label is one line");
  assert.equal(keysConsoleUrl("https://proofmem.com/api"), "https://proofmem.com/app/keys.php");
  assert.equal(keysConsoleUrl("https://mem.example.org:8443/api/"), "https://mem.example.org:8443/app/keys.php");
  assert.equal(keysConsoleUrl("not a url"), "the ProofMEM console's API keys page");
});
