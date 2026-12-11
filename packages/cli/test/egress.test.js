/**
 * The egress allowlist the installer proposes and merge-writes (src/egress.ts). The entries are
 * judged by the vendored guard itself (assets/shared/egress-guard.mjs), so every test here also
 * checks that what the installer writes is what the guard matches.
 */

import "./no-feed-refresh.mjs"; // before anything that can run the guard: no network from a test
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  EGRESS_ALLOWLIST_README,
  egressAllowlistPath,
  egressMissingMode,
  egressStatus,
  loadGuard,
  mergeAllowlist,
  parseAllowlistFile,
  planEgressAllowlist,
  proposeEgress,
  readEgressPlan,
} from "../dist/egress.js";

const guard = await loadGuard();
const FILE = join(tmpdir(), "egress-allowlist.json");

const REMOTES = [
  { name: "origin", url: "https://git.acme.example/Acme/app.git" },
  { name: "backup", url: "https://backup@gitcopies.com/team/app.git" },
  { name: "mirror", url: "../mirror.git" },
  { name: "gh", url: "git@github.com:acme/tool.git" },
  { name: "bare", url: "ssh://git.acme.example/" },
  { name: "v6", url: "https://[2001:db8::1]/acme/app.git" },
  { name: "again", url: "ssh://git@git.acme.example:2222/acme/other.git" },
];

test("the proposal: host/owner per remote, once each; campaign hosts reported, never proposed", () => {
  const p = proposeEgress(REMOTES, null, guard, FILE);
  assert.deepEqual(p.add, ["git.acme.example/acme", "github.com/acme"]);
  assert.deepEqual(p.ioc, [{ remote: "backup", host: "gitcopies.com" }]);
  assert.deepEqual(p.covered, ["mirror"], "a local path needs no entry");
  assert.deepEqual(p.skipped.map((s) => s.remote), ["bare", "v6"]);
  assert.match(p.skipped[0].why, /names no owner; add git\.acme\.example\/\* yourself/);
  // No remote URL leaves the function: the user name in backup's URL appears nowhere.
  assert.doesNotMatch(JSON.stringify(p), /backup@/);
});

test("the proposal skips what the file already allows, and honours the file's own IOC list", () => {
  const existing = JSON.stringify({ git: ["git.acme.example/acme"], ioc: ["github.com"] });
  const p = proposeEgress(REMOTES, existing, guard, FILE);
  assert.deepEqual(p.add, []);
  assert.ok(p.covered.includes("origin") && p.covered.includes("again"));
  assert.deepEqual(p.ioc.map((i) => i.remote), ["backup", "gh"]);
});

test("what the installer writes is exactly what the guard allows, and nothing more", () => {
  const p = proposeEgress(REMOTES, null, guard, FILE);
  const allow = guard.normalizeAllowlist(JSON.parse(mergeAllowlist(null, p.add, FILE)));
  for (const url of ["https://git.acme.example/acme/app.git", "ssh://git@git.acme.example:2222/acme/other.git", "git@github.com:acme/tool.git"]) {
    assert.equal(guard.gitDestinationAllowed(guard.parseDestination(url), allow), true, url);
  }
  // Known negatives: another owner on the same host, and the campaign host, stay refused.
  for (const url of ["https://git.acme.example/someone-else/app.git", "https://github.com/attacker/app.git", "https://backup@gitcopies.com/team/app.git"]) {
    assert.equal(guard.gitDestinationAllowed(guard.parseDestination(url), allow), false, url);
  }
});

test("a new file gets the readme and empty lists; an existing one is only added to", () => {
  const created = JSON.parse(mergeAllowlist(null, ["git.acme.example/acme"], FILE));
  assert.deepEqual(created, { _readme: [...EGRESS_ALLOWLIST_README], git: ["git.acme.example/acme"], hosts: [], ioc: [] });

  const before = JSON.stringify({ note: "mine", git: ["Git.Acme.Example/Acme", 7, "github.com/acme"], hosts: ["*.acme.example"], ioc: ["bad.example"] });
  const merged = JSON.parse(mergeAllowlist(before, ["git.acme.example/acme", "git.acme.example/tools"], FILE));
  assert.deepEqual(Object.keys(merged), ["note", "git", "hosts", "ioc"], "keys and their order are kept");
  assert.deepEqual(merged.git, ["Git.Acme.Example/Acme", 7, "github.com/acme", "git.acme.example/tools"],
    "existing entries stay as written (case and all); a case-insensitive duplicate is not added");
  assert.deepEqual(merged.hosts, ["*.acme.example"]);
  assert.deepEqual(merged.ioc, ["bad.example"]);
  // A file with no git list gets one.
  assert.deepEqual(JSON.parse(mergeAllowlist('{"hosts":["x.example"]}', ["a.example/b"], FILE)), { hosts: ["x.example"], git: ["a.example/b"] });
});

test("a file that is not an allowlist is refused, never replaced", () => {
  for (const [raw, why] of [["{not json", /not valid JSON/], ["[]", /not a JSON object/], ['"x"', /not a JSON object/], ['{"git":"a/b"}', /"git" is not a list/]]) {
    assert.throws(() => parseAllowlistFile(raw, FILE), why);
    assert.throws(() => mergeAllowlist(raw, ["a.example/b"], FILE), why);
    const plan = readEgressPlan(REMOTES, guard, FILE, raw);
    assert.equal(plan.proposal, null);
    assert.match(plan.error, why);
  }
  assert.deepEqual(parseAllowlistFile(null, FILE), {});
});

test("--egress-allowlist plans a change only when there is something to add, and warns when it creates the file", () => {
  assert.equal(planEgressAllowlist(FILE, null, []), null);
  const created = planEgressAllowlist(FILE, null, ["a.example/b"]);
  assert.equal(created.path, FILE);
  assert.equal(created.before, null);
  assert.match(created.notice, /refuses every git remote not on this list, in every repository/);
  const added = planEgressAllowlist(FILE, '{"git":[]}', ["a.example/b"]);
  assert.match(added.notice, /added a\.example\/b/);
  assert.notEqual(created.sensitive, true, "the allowlist holds no credential");
});

test("IOC-only is recorded only while the machine has no allowlist", () => {
  assert.equal(egressMissingMode(null), "ioc-only");
  assert.equal(egressMissingMode('{"git":[]}'), null);
  assert.equal(egressMissingMode("{broken"), null, "a broken file stays strict: the guard refuses everything");
});

test("the doctor's view of the guard's mode", () => {
  assert.deepEqual(egressStatus(FILE, null, "ioc-only"), { state: "ioc-only" });
  for (const mode of [undefined, null, "refuse", "IOC-only", true]) {
    assert.deepEqual(egressStatus(FILE, null, mode), { state: "missing" }, String(mode));
  }
  assert.deepEqual(egressStatus(FILE, '{"git":["a.example/b","c.example/d"]}', undefined), { state: "allowlist", entries: 2 });
  assert.deepEqual(egressStatus(FILE, '{"hosts":[]}', "ioc-only"), { state: "allowlist", entries: 0 });
  const broken = egressStatus(FILE, "{broken", "ioc-only");
  assert.equal(broken.state, "broken");
  assert.match(broken.error, /not valid JSON/);
});

test("the allowlist path is the one the Antigravity adapter hands the guard", async () => {
  const home = mkdtempSync(join(tmpdir(), "egress-home-"));
  const { egressPaths } = await import("../assets/antigravity-plugin/scripts/antigravity-hook.mjs");
  assert.equal(egressAllowlistPath(home), egressPaths(home).allowlist);
});
