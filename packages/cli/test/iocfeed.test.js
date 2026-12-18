/**
 * The doctor's IOC feed line (src/iocfeed.ts). It asks the VENDORED guard (assets/shared/egress-guard.mjs)
 * for its verdict, so these tests sign feeds with a throwaway Ed25519 key and pass that key in; the default
 * (the key the guard pins) must refuse them. Files live in a temp folder; nothing touches the network.
 */

import "./no-feed-refresh.mjs"; // before anything that can run the guard: no network from a test
import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { iocFeedReport } from "../dist/iocfeed.js";

const DAY = 86_400_000;
const NOW = Date.parse("2026-12-20T00:00:00Z");

function keypair(id = "test-1") {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = publicKey.export({ format: "der", type: "spki" }).subarray(12).toString("base64");
  return { id, keys: { [id]: raw }, privateKey };
}

function feedDoc(k, issued, domains = ["evil-feed.example", "b.example"]) {
  const payload = Buffer.from(JSON.stringify({
    seq: Math.floor(Date.parse(issued) / 1000), issued, expires: new Date(Date.parse(issued) + 7 * DAY).toISOString(), domains,
  }));
  return JSON.stringify({
    format: "proofmem-ioc-feed/1", key_id: k.id, payload: payload.toString("base64"),
    signature: sign(null, payload, k.privateKey).toString("base64"),
  });
}

function machine() {
  const dir = mkdtempSync(join(tmpdir(), "iocfeed-doctor-"));
  mkdirSync(join(dir, "security"));
  return { allowlist: join(dir, "security", "egress-allowlist.json"), feed: join(dir, "security", "ioc-feed.json"),
    checked: join(dir, "security", "ioc-feed.checked.json"), setting: join(dir, "security", "ioc-feed.config.json") };
}

test("no feed yet: a plain line, no warning; a failed fetch is named", async () => {
  const m = machine();
  const r = await iocFeedReport({ allowlist: m.allowlist, now: NOW });
  assert.match(r.line, /^none yet: the guard fetches it from proofmem\.com/);
  assert.equal(r.warning, null);
  writeFileSync(m.checked, JSON.stringify({ lastAttempt: NOW - 1000, lastError: "HTTP 404" }));
  assert.match((await iocFeedReport({ allowlist: m.allowlist, now: NOW })).line, /last fetch failed: HTTP 404$/);
});

test("a fresh feed: ok with its domain count and date; a week-old one warns", async () => {
  const m = machine();
  const k = keypair();
  writeFileSync(m.feed, feedDoc(k, "2026-12-19T03:00:00Z"));
  const ok = await iocFeedReport({ allowlist: m.allowlist, keys: k.keys, now: NOW });
  assert.equal(ok.line, "ok: 2 domains, signed 2026-12-19T03:00:00Z");
  assert.equal(ok.warning, null);

  writeFileSync(m.feed, feedDoc(k, "2026-12-11T03:00:00Z"));
  const stale = await iocFeedReport({ allowlist: m.allowlist, keys: k.keys, now: NOW });
  assert.match(stale.line, /^STALE: 2 domains, signed 2026-12-11T03:00:00Z/);
  assert.match(stale.warning, /over 7 days ago\. The guard still uses it/);
});

test("a feed the guard would not accept warns, and the pinned key refuses a throwaway-signed feed", async () => {
  const m = machine();
  const k = keypair();
  writeFileSync(m.feed, feedDoc(k, "2026-12-19T03:00:00Z"));
  const pinned = await iocFeedReport({ allowlist: m.allowlist, now: NOW });
  assert.equal(pinned.line, "INVALID");
  assert.match(pinned.warning, /does not verify \(unknown signing key "test-1"\)/);

  writeFileSync(m.feed, "{not json");
  assert.equal((await iocFeedReport({ allowlist: m.allowlist, keys: k.keys, now: NOW })).line, "INVALID");
});

test("a guard without the feed, or one that cannot load, never breaks doctor", async () => {
  const m = machine();
  const dir = mkdtempSync(join(tmpdir(), "iocfeed-guard-"));
  const old = join(dir, "old-guard.mjs");
  writeFileSync(old, "export const IOC_DOMAINS = [];\n");
  const none = await iocFeedReport({ allowlist: m.allowlist, guardUrl: new URL(`file:///${old.replace(/\\/g, "/")}`) });
  assert.equal(none.line, "unknown (this guard has no IOC feed)");
  assert.equal(none.warning, null);
  const broken = await iocFeedReport({ allowlist: m.allowlist, guardUrl: new URL(`file:///${join(dir, "missing.mjs").replace(/\\/g, "/")}`) });
  assert.equal(broken.line, "unknown");
  assert.match(broken.warning, /^IOC feed: could not check it/);
});

test("fetching off by the setting: no warning, and the line says what the guard still checks", async () => {
  const m = machine();
  const k = keypair();
  writeFileSync(m.setting, '{"feed":"off"}\n');
  const none = await iocFeedReport({ allowlist: m.allowlist, keys: k.keys, now: NOW });
  assert.equal(none.line, `fetching off (${m.setting}): no saved copy; the guard uses its built-in domains and the allowlist's ioc list`);
  assert.equal(none.warning, null);
  assert.doesNotMatch(none.line, /fetches it from proofmem\.com/, "no promise of a fetch that will not happen");

  // A copy saved before is still used, however old (the feed only adds domains), and never replaced.
  writeFileSync(m.feed, feedDoc(k, "2026-11-01T03:00:00Z"));
  writeFileSync(m.checked, JSON.stringify({ lastAttempt: NOW - 1000, lastError: "HTTP 404" }));
  const old = await iocFeedReport({ allowlist: m.allowlist, keys: k.keys, now: NOW });
  assert.match(old.line, /^fetching off \(.*\): .*a saved copy of 2 domains signed 2026-11-01T03:00:00Z that it will not replace$/);
  assert.equal(old.warning, null, "a stale copy is expected with fetching off");

  writeFileSync(m.feed, "{not json");
  const bad = await iocFeedReport({ allowlist: m.allowlist, keys: k.keys, now: NOW });
  assert.match(bad.line, /^fetching off \(.*\): the saved copy does not verify/);
});

test("an invalid setting warns that nothing is fetched and names the fix", async () => {
  const m = machine();
  writeFileSync(m.setting, '{"feed":"sometimes"}\n');
  const r = await iocFeedReport({ allowlist: m.allowlist, now: NOW });
  assert.equal(r.line, `NOT FETCHED: the setting ${m.setting} is invalid`);
  assert.match(r.warning, /is invalid \(set "feed" to "on" or "off", or give a "url"\), so the guard fetches no feed until it is fixed/);
  assert.match(r.warning, /`init --ioc-feed on`/);
});

test("a mirror: the doctor names its host, where it would name proofmem.com", async () => {
  const m = machine();
  const k = keypair();
  writeFileSync(m.setting, '{"url":"https://mirror.acme.example/security/ioc-feed.json"}\n');
  const none = await iocFeedReport({ allowlist: m.allowlist, keys: k.keys, now: NOW });
  assert.match(none.line, /^none yet: the guard fetches it from the mirror mirror\.acme\.example within a day/);
  writeFileSync(m.feed, feedDoc(k, "2026-12-19T03:00:00Z"));
  const ok = await iocFeedReport({ allowlist: m.allowlist, keys: k.keys, now: NOW });
  assert.equal(ok.line, "ok: 2 domains, signed 2026-12-19T03:00:00Z, from the mirror mirror.acme.example");
  // {"feed": "on"} is the default address, reported as before.
  writeFileSync(m.setting, '{"feed":"on"}\n');
  assert.equal((await iocFeedReport({ allowlist: m.allowlist, keys: k.keys, now: NOW })).line, "ok: 2 domains, signed 2026-12-19T03:00:00Z");
});
