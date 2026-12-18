/**
 * Company trust list enrolment (src/company.ts): `init --egress-guard --company <code>`, `egress status`,
 * `egress sync`. A fake Trust Center answers enroll.php; bundles are signed here with a throwaway Ed25519 key
 * and judged by the vendored guard itself, so what the installer writes is what the guard reads.
 */

import "./no-feed-refresh.mjs"; // before anything that can run the guard: no network from a test
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { enrolCompany, leaveCompany, parseCompanyCode, statusLines, syncCompany } from "../dist/company.js";
import { loadGuard } from "../dist/egress.js";

const realGuard = await loadGuard();
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const raw = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
const KEY_ID = `caveauai-trust-${createHash("sha256").update(raw).digest("hex").slice(0, 16)}`;
const KEYS = Object.freeze({ [KEY_ID]: raw.toString("base64") });

/** The vendored guard with the test key pinned, as a release with a real key would be. */
function pinnedGuard(keys = KEYS) {
  return {
    ...realGuard,
    TRUST_BUNDLE_KEYS: keys,
    verifyTrustBundle: (text, enr, o = {}) => realGuard.verifyTrustBundle(text, enr, { keys, ...o }),
    trustBundleStatus: (p, o = {}) => realGuard.trustBundleStatus(p, { keys, ...o }),
    refreshTrustBundle: (o) => realGuard.refreshTrustBundle({ keys, ...o }),
  };
}

const ENTRIES = [
  { kind: "host", pattern: "openrouter.ai", as_destination: true, as_source: true },
  { kind: "git", pattern: "github.com/tmforum-apis", as_destination: true, as_source: false },
  { kind: "host", pattern: "*.tmforum.org", as_destination: false, as_source: true },
];

function bundleFor({ tenant = 39, device = "dev_0123456789abcdef", seq = 1_797_000_000, entries = ENTRIES, key = privateKey } = {}) {
  const now = Date.now();
  const payload = Buffer.from(JSON.stringify({
    tenant: { id: tenant, name: "Blue Note Logic Inc" }, device, seq,
    issued: new Date(now).toISOString(), expires: new Date(now + 7 * 86400_000).toISOString(),
    entries, deny: ["evil-example.com"], report: true,
  }));
  return JSON.stringify({ format: "caveauai-trust-bundle/1", key_id: KEY_ID, payload: payload.toString("base64"), signature: sign(null, payload, key).toString("base64") });
}

/** A fake enroll.php. Records every request body. */
function server({ tenant = 39, replyTenant = tenant, bundle, fail } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body });
    if (fail) return new Response(JSON.stringify({ ok: false, error: "code_not_valid", message: fail }), { status: 404 });
    const common = { ok: true, tenant: { id: body.preview ? tenant : replyTenant, name: "Blue Note Logic Inc" }, report: true, entries: ENTRIES, deny: ["evil-example.com"] };
    if (body.preview) return Response.json({ ...common, preview: true });
    return Response.json({ ...common, device: "dev_0123456789abcdef", token: "cgd_" + "A".repeat(43), bundle: bundle ?? bundleFor({ tenant: replyTenant }) }, { status: 201 });
  };
  return { calls, fetchImpl };
}

const term = (answer, interactive = true) => ({ interactive, asked: [], async ask(q) { this.asked.push(q); return answer; } });

function home() {
  const dir = mkdtempSync(join(tmpdir(), "company-"));
  return { dir, allowlist: join(dir, "security", "egress-allowlist.json"), state: join(dir, "state") };
}

const run = (o) => {
  const lines = [];
  return enrolCompany({ secure: () => {}, log: (l) => lines.push(l), ...o }).then((r) => ({ r, out: lines.join("\n") }));
};

test("codes: any case, spaces or dashes; anything else is not a code", () => {
  assert.equal(parseCompanyCode("abcd efgh-jklm"), "ABCD-EFGH-JKLM");
  assert.equal(parseCompanyCode("ABCDEFGHJKLM"), "ABCD-EFGH-JKLM");
  assert.equal(parseCompanyCode("ABCD-EFGH"), null);
  assert.equal(parseCompanyCode("ABCD-EFGH-JKL!"), null);
});

test("no terminal: refused before any request, so the code is not spent", async () => {
  const h = home();
  const s = server();
  const { r } = await run({ code: "ABCD-EFGH-JKLM", allowlistPath: h.allowlist, guard: pinnedGuard(), term: term("yes", false), fetchImpl: s.fetchImpl });
  assert.match(r, /person confirms it in a terminal/);
  assert.match(r, /the code was not used/);
  assert.equal(s.calls.length, 0);
  assert.equal(existsSync(realGuard.trustPaths(h.allowlist).device), false);
});

test("a malformed code or a non-https server is refused before any request", async () => {
  const h = home();
  const s = server();
  assert.match((await run({ code: "nope", allowlistPath: h.allowlist, guard: pinnedGuard(), term: term("yes"), fetchImpl: s.fetchImpl })).r, /one-time code/);
  assert.match((await run({ code: "ABCD-EFGH-JKLM", base: "http://ai.example.com", allowlistPath: h.allowlist, guard: pinnedGuard(), term: term("yes"), fetchImpl: s.fetchImpl })).r, /must be https/);
  assert.equal(s.calls.length, 0);
});

test("the person sees the company, both sides of the list, the blocks and what is reported, before the code is spent", async () => {
  const h = home();
  const s = server();
  const t = term("no");
  const { r, out } = await run({ code: "abcd-efgh-jklm", allowlistPath: h.allowlist, guard: pinnedGuard(), term: t, fetchImpl: s.fetchImpl });
  assert.match(r, /was not confirmed/);
  assert.match(out, /Blue Note Logic Inc's trust list/);
  assert.match(out, /send data to these without asking:\n {4}openrouter\.ai\n {4}github\.com\/tmforum-apis \(git pushes\)/);
  assert.match(out, /treat what they read from these as trusted:\n {4}openrouter\.ai\n {4}\*\.tmforum\.org/);
  assert.match(out, /blocks: evil-example\.com/);
  assert.match(out, /Never commands, file contents, paths or who was at the machine/);
  assert.match(out, /the time, which agent, what the guard decided and the host\s+names involved/);
  assert.match(out, /caveauAI keeps daily totals/);
  assert.doesNotMatch(out, /report daily counts/, "the machine sends a record per event, not daily counts");
  assert.deepEqual(s.calls.map((c) => c.body), [{ code: "ABCD-EFGH-JKLM", preview: true }], "only the preview was asked for");
  assert.equal(t.asked.length, 1);
  assert.equal(existsSync(realGuard.trustPaths(h.allowlist).device), false);
});

test("--dry-run shows the preview and changes nothing", async () => {
  const h = home();
  const s = server();
  const t = term("yes");
  const { r, out } = await run({ code: "ABCD-EFGH-JKLM", allowlistPath: h.allowlist, guard: pinnedGuard(), term: t, fetchImpl: s.fetchImpl, dryRun: true });
  assert.equal(r, null);
  assert.match(out, /--dry-run: this machine was not enrolled/);
  assert.equal(s.calls.length, 1);
  assert.equal(t.asked.length, 0);
  assert.equal(existsSync(realGuard.trustPaths(h.allowlist).device), false);
});

test("yes: the machine is enrolled, the guard reads the enrolment and applies the list", async () => {
  const h = home();
  const s = server();
  const guard = pinnedGuard();
  const { r, out } = await run({ code: "ABCD-EFGH-JKLM", allowlistPath: h.allowlist, guard, term: term(" YES "), fetchImpl: s.fetchImpl, name: "ada-laptop", agents: ["claude", "codex"] });
  assert.equal(r, null);
  assert.match(out, /Enrolled in Blue Note Logic Inc as dev_0123456789abcdef/);
  assert.deepEqual(s.calls[1].body, { code: "ABCD-EFGH-JKLM", name: "ada-laptop", agents: ["claude", "codex"] });
  const p = realGuard.trustPaths(h.allowlist);
  const dev = JSON.parse(readFileSync(p.device, "utf8"));
  assert.equal(dev.format, "caveauai-trust-device/1");
  assert.equal(dev.base, "https://ai.bluenotelogic.com");
  assert.deepEqual(realGuard.readEnrollment(h.allowlist), { base: "https://ai.bluenotelogic.com", tenant: { id: 39, name: "Blue Note Logic Inc" }, device: "dev_0123456789abcdef", token: "cgd_" + "A".repeat(43) });
  const loaded = realGuard.loadTrustBundle(h.allowlist, { keys: KEYS });
  assert.ok(loaded, "the saved bundle verifies for this enrolment");
  assert.deepEqual(loaded.entries.map((e) => e.pattern).sort(), ["*.tmforum.org", "github.com/tmforum-apis", "openrouter.ai"]);
  const status = statusLines(h.allowlist, guard).join("\n");
  assert.match(status, /enrolled in Blue Note Logic Inc as dev_0123456789abcdef/);
  assert.match(status, /In force: 3 entries, 1 blocked/);
  assert.match(status, /Reporting: a record per ask or refusal \(time, agent, decision, host names\), never commands or text/);
  assert.doesNotMatch(status, /cgd_/, "status never prints the token");
  assert.doesNotMatch(out, /cgd_/, "enrolment never prints the token");

  const again = await run({ code: "WXYZ-WXYZ-WXYZ", allowlistPath: h.allowlist, guard, term: term("yes"), fetchImpl: s.fetchImpl });
  assert.match(again.r, /already enrolled in Blue Note Logic Inc/);
  assert.match(again.r, /egress leave/);
  assert.equal(s.calls.length, 2, "a second enrolment asks the server nothing");
});

test("a reply for another company, or a list that does not verify, writes nothing", async () => {
  for (const [label, s] of [
    ["other company", server({ replyTenant: 40 })],
    ["bad signature", server({ bundle: bundleFor({ key: generateKeyPairSync("ed25519").privateKey }) })],
    ["other device", server({ bundle: bundleFor({ device: "dev_ffffffffffffffff" }) })],
  ]) {
    const h = home();
    const { r } = await run({ code: "ABCD-EFGH-JKLM", allowlistPath: h.allowlist, guard: pinnedGuard(), term: term("yes"), fetchImpl: s.fetchImpl });
    assert.match(r, /nothing was written/, label);
    assert.match(r, /Revoke the new machine/, label);
    assert.equal(existsSync(realGuard.trustPaths(h.allowlist).device), false, label);
    assert.equal(existsSync(realGuard.trustPaths(h.allowlist).bundle), false, label);
  }
});

test("a device file that cannot be made private is removed", async () => {
  const h = home();
  const { r } = await run({ code: "ABCD-EFGH-JKLM", allowlistPath: h.allowlist, guard: pinnedGuard(), term: term("yes"), fetchImpl: server().fetchImpl,
    secure: () => { throw new Error("icacls said no"); } });
  assert.match(r, /could not make .* private to you \(icacls said no\)/);
  assert.equal(existsSync(realGuard.trustPaths(h.allowlist).device), false);
});

test("the server's refusal is shown as written", async () => {
  const h = home();
  const { r } = await run({ code: "ABCD-EFGH-JKLM", allowlistPath: h.allowlist, guard: pinnedGuard(), term: term("yes"), fetchImpl: server({ fail: "That code is not valid: it expired." }).fetchImpl });
  assert.equal(r, "--company: That code is not valid: it expired.");
});

test("a guard with no key pinned still enrols, and says the list applies after an update", async () => {
  const h = home();
  const guard = pinnedGuard({});
  const { r, out } = await run({ code: "ABCD-EFGH-JKLM", allowlistPath: h.allowlist, guard, term: term("yes"), fetchImpl: server().fetchImpl });
  assert.equal(r, null);
  assert.match(out, /no Trust Center key pinned yet/);
  assert.match(statusLines(h.allowlist, guard).join("\n"), /Not applied: this guard version has no Trust Center key pinned/);
});

test("status and sync on a machine that is not enrolled", async () => {
  const h = home();
  const guard = pinnedGuard();
  assert.match(statusLines(h.allowlist, guard).join("\n"), /not enrolled[\s\S]*init --egress-guard --company <code>/);
  const lines = [];
  assert.equal(await syncCompany(h.allowlist, h.state, guard, (l) => lines.push(l)), 1);
  assert.match(lines.join("\n"), /not enrolled/);
});

test("sync fetches the list with the device token and reports a revoked machine", async () => {
  const h = home();
  const guard = pinnedGuard();
  await run({ code: "ABCD-EFGH-JKLM", allowlistPath: h.allowlist, guard, term: term("yes"), fetchImpl: server().fetchImpl });
  const seen = [];
  const ok = { ...guard, refreshTrustBundle: (o) => realGuard.refreshTrustBundle({ keys: KEYS, ...o, fetchImpl: async (url, init) => {
    seen.push([url, init.headers.authorization]);
    return new Response(bundleFor({ seq: 1_797_000_100 }), { status: 200, headers: { etag: '"1797000100-aa"' } });
  } }) };
  const lines = [];
  assert.equal(await syncCompany(h.allowlist, h.state, ok, (l) => lines.push(l)), 0);
  assert.deepEqual(seen[0], ["https://ai.bluenotelogic.com/api/agent-guard/bundle.php", "Bearer cgd_" + "A".repeat(43)]);
  assert.match(lines.join("\n"), /Fetched a new company trust list/);
  const revoked = { ...guard, refreshTrustBundle: (o) => realGuard.refreshTrustBundle({ keys: KEYS, ...o, fetchImpl: async () => new Response("{}", { status: 401 }) }) };
  const l2 = [];
  assert.equal(await syncCompany(h.allowlist, h.state, revoked, (l) => l2.push(l)), 1);
  assert.match(l2.join("\n"), /revoked/);
});

test("sync: the server's revocation removes the list at once, and status says why", async () => {
  for (const [status, code, why] of [[401, "device_unknown", /Not applied: an admin took this machine off the company list/], [403, "feature_disabled", /Not applied: your company no longer has the Trust Center/]]) {
    const h = home();
    const guard = pinnedGuard();
    await run({ code: "ABCD-EFGH-JKLM", allowlistPath: h.allowlist, guard, term: term("yes"), fetchImpl: server().fetchImpl });
    const p = realGuard.trustPaths(h.allowlist);
    assert.ok(realGuard.loadTrustBundle(h.allowlist, { keys: KEYS }), `${code}: the list is in force before`);
    const answer = { ...guard, refreshTrustBundle: (o) => realGuard.refreshTrustBundle({ keys: KEYS, ...o,
      fetchImpl: async () => new Response(JSON.stringify({ ok: false, error: code, message: "x" }), { status }) }) };
    const lines = [];
    assert.equal(await syncCompany(h.allowlist, h.state, answer, (l) => lines.push(l)), 1, code);
    const text = lines.join("\n");
    assert.match(text, why, code);
    assert.match(text, /egress leave/, code);
    assert.equal(existsSync(p.bundle), false, `${code}: the saved list is gone`);
    assert.equal(realGuard.loadTrustBundle(h.allowlist, { keys: KEYS }), null, `${code}: nothing is in force`);
    assert.match(statusLines(h.allowlist, guard).join("\n"), why, `${code}: status says so too`);
  }
});

test("egress leave removes the enrolment and the list; the guard asks as before", async () => {
  const h = home();
  const guard = pinnedGuard();
  await run({ code: "ABCD-EFGH-JKLM", allowlistPath: h.allowlist, guard, term: term("yes"), fetchImpl: server().fetchImpl });
  const p = realGuard.trustPaths(h.allowlist);
  const { writeFileSync } = await import("node:fs");
  writeFileSync(p.checked, "{}\n");
  writeFileSync(p.cursor, "{}\n");
  const lines = [];
  assert.equal(leaveCompany(h.allowlist, guard, (l) => lines.push(l)), 0);
  for (const f of [p.device, p.bundle, p.checked, p.cursor]) assert.equal(existsSync(f), false, f);
  assert.match(lines.join("\n"), /Left Blue Note Logic Inc \(dev_0123456789abcdef\)'s trust list/);
  assert.match(lines.join("\n"), /revoke this machine on the Trust Center page/);
  assert.equal(realGuard.readEnrollment(h.allowlist), null);
  assert.match(statusLines(h.allowlist, guard).join("\n"), /not enrolled/);
  const again = [];
  assert.equal(leaveCompany(h.allowlist, guard, (l) => again.push(l)), 0, "leaving twice is fine");
  assert.match(again.join("\n"), /nothing to remove/);
  // After leaving, the machine can be enrolled again with a new code.
  const re = await run({ code: "WXYZ-WXYZ-WXYZ", allowlistPath: h.allowlist, guard, term: term("yes"), fetchImpl: server().fetchImpl });
  assert.equal(re.r, null);
  assert.ok(realGuard.readEnrollment(h.allowlist));
});

test("the CLI: --company needs init --egress-guard; egress status runs without a network", () => {
  const cli = fileURLToPath(new URL("../dist/index.js", import.meta.url));
  const h = home();
  const env = { ...process.env, HOME: h.dir, USERPROFILE: h.dir };
  const bad = spawnSync(process.execPath, [cli, "init", "--company", "ABCD-EFGH-JKLM"], { env, encoding: "utf8" });
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr + bad.stdout, /--company is for `init --egress-guard`/);
  const st = spawnSync(process.execPath, [cli, "egress", "status"], { env, encoding: "utf8" });
  assert.equal(st.status, 0, st.stderr);
  assert.match(st.stdout, /this machine is not enrolled/);
  const lv = spawnSync(process.execPath, [cli, "egress", "leave"], { env, encoding: "utf8" });
  assert.equal(lv.status, 0, lv.stderr);
  assert.match(lv.stdout, /not enrolled in a company trust list; nothing to remove/);
});
