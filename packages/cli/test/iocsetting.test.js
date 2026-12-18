/**
 * The IOC feed setting init writes (src/iocsetting.ts): `--ioc-feed on|off|<https URL>`, and "off" for a
 * guard installed against a server other than proofmem.com. The vendored guard reads the file it writes, so
 * the last test runs the guard's own reader on each one. Files live in a temp folder; no network.
 */

import "./no-feed-refresh.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { iocFeedSettingPath, isHostedProofmem, parseIocFeedOption, planIocFeedSetting } from "../dist/iocsetting.js";
import { readIocFeedSetting } from "../assets/shared/egress-guard.mjs";

function machine() {
  const dir = mkdtempSync(join(tmpdir(), "iocsetting-"));
  mkdirSync(join(dir, "security"));
  const allowlist = join(dir, "security", "egress-allowlist.json");
  return { allowlist, file: iocFeedSettingPath(allowlist) };
}

test("--ioc-feed takes on, off or a plain https mirror URL, and nothing else", () => {
  assert.deepEqual(parseIocFeedOption("on"), { feed: "on" });
  assert.deepEqual(parseIocFeedOption(" OFF "), { feed: "off" });
  assert.deepEqual(parseIocFeedOption("https://mirror.acme.example/security/ioc-feed.json"),
    { url: "https://mirror.acme.example/security/ioc-feed.json" });
  for (const bad of [
    "", "maybe", "http://mirror.acme.example/feed.json", "https://user:pw@mirror.acme.example/feed.json",
    "https://mirror.acme.example/feed.json?x=1", "https://mirror.acme.example/feed.json#a", "file:///etc/passwd",
    "https://mirror.acme.example/$(whoami)",
  ]) {
    assert.throws(() => parseIocFeedOption(bad), /--ioc-feed takes on, off or a plain https URL/, bad);
  }
});

test("hosted means proofmem.com or its own subdomains, nothing that merely contains the name", () => {
  for (const url of ["https://proofmem.com", "https://proofmem.com/api", "https://eu.proofmem.com/"]) {
    assert.equal(isHostedProofmem(url), true, url);
  }
  for (const url of ["https://mem.acme.example", "https://proofmem.com.evil.example", "https://notproofmem.com",
    "http://127.0.0.1:8080", "not a url"]) {
    assert.equal(isHostedProofmem(url), false, url);
  }
});

test("without --ioc-feed: off only for a guard installed against another server, on a machine with no setting", () => {
  const m = machine();
  // Hosted: the default (on) stays; no file.
  assert.equal(planIocFeedSetting({ explicit: null, baseUrl: "https://proofmem.com", installsGuard: true, file: m.file }), null);
  // No guard in this run: nothing to set.
  assert.equal(planIocFeedSetting({ explicit: null, baseUrl: "https://mem.acme.example", installsGuard: false, file: m.file }), null);
  // A run that connects to no server (init --egress-guard alone) does not guess.
  assert.equal(planIocFeedSetting({ explicit: null, baseUrl: null, installsGuard: true, file: m.file }), null);

  const off = planIocFeedSetting({ explicit: null, baseUrl: "https://mem.acme.example", installsGuard: true, file: m.file });
  assert.equal(off.path, m.file);
  assert.equal(off.before, null);
  assert.equal(JSON.parse(off.after).feed, "off");
  assert.match(off.notice, /^off: .*this install's server is not proofmem\.com.*`init --ioc-feed on` turns it on$/);

  // A setting that is already there is the person's: never changed without the flag, whatever it says.
  for (const existing of ['{"feed":"on"}\n', "not even json"]) {
    writeFileSync(m.file, existing);
    assert.equal(planIocFeedSetting({ explicit: null, baseUrl: "https://mem.acme.example", installsGuard: true, file: m.file }), null);
  }
});

test("with --ioc-feed: that choice is written over whatever is there, with a value-free notice", () => {
  const m = machine();
  writeFileSync(m.file, '{"feed":"off"}\n');
  const on = planIocFeedSetting({ explicit: { feed: "on" }, baseUrl: "https://mem.acme.example", installsGuard: false, file: m.file });
  assert.equal(on.before, '{"feed":"off"}\n');
  assert.equal(JSON.parse(on.after).feed, "on");
  assert.match(on.notice, /fetches its IOC feed from proofmem\.com/);
  const mirror = planIocFeedSetting({
    explicit: { url: "https://mirror.acme.example/security/ioc-feed.json" }, baseUrl: null, installsGuard: false, file: m.file,
  });
  assert.equal(JSON.parse(mirror.after).url, "https://mirror.acme.example/security/ioc-feed.json");
  assert.match(mirror.notice, /from the mirror mirror\.acme\.example \(it must still verify against the pinned key\)/);
  assert.doesNotMatch(mirror.notice, /security\/ioc-feed/, "the notice names the host, not the path");
});

test("the guard reads every file init writes as the choice that was made", () => {
  const cases = [
    [{ feed: "on" }, { state: "default", url: "https://proofmem.com/security/ioc-feed.json" }],
    [{ feed: "off" }, { state: "off" }],
    [{ url: "https://mirror.acme.example/security/ioc-feed.json" }, { state: "url", url: "https://mirror.acme.example/security/ioc-feed.json" }],
  ];
  for (const [explicit, expected] of cases) {
    const m = machine();
    const change = planIocFeedSetting({ explicit, baseUrl: null, installsGuard: true, file: m.file });
    writeFileSync(m.file, change.after);
    assert.deepEqual(readIocFeedSetting(m.allowlist), expected, JSON.stringify(explicit));
  }
  const m = machine();
  const implied = planIocFeedSetting({ explicit: null, baseUrl: "https://mem.acme.example", installsGuard: true, file: m.file });
  writeFileSync(m.file, implied.after);
  assert.deepEqual(readIocFeedSetting(m.allowlist), { state: "off" });
});
