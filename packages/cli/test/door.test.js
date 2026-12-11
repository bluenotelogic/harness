/**
 * assets/shared/door.mjs: which repositories the ProofMEM memory hooks serve. Each default is pinned,
 * because a wrong one either drops a repository's memory or moves BNL repositories onto ProofMEM.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { decide, loadDoor, parseDoor, proofmemHome, route } from "../assets/shared/door.mjs";

function homeWith({ door, bnl } = {}) {
  const home = mkdtempSync(join(tmpdir(), "door-home-"));
  if (door !== undefined) {
    mkdirSync(join(home, ".proofmem"));
    writeFileSync(join(home, ".proofmem", "door.json"), typeof door === "string" ? door : JSON.stringify(door));
  }
  if (bnl !== undefined) {
    mkdirSync(join(home, ".bnl"));
    writeFileSync(join(home, ".bnl", "memory-door.json"), typeof bnl === "string" ? bnl : JSON.stringify(bnl));
  }
  return home;
}
const load = (home, env = {}) => loadDoor({ env, home });

test("with neither door file every repository uses ProofMEM (a customer machine)", () => {
  const door = load(homeWith());
  assert.deepEqual({ mode: door.mode, source: door.source }, { mode: "all", source: "default" });
  assert.equal(route(door, "any-repo"), "proofmem");
});

test("door.json decides when present: pilot routes only its repositories", () => {
  const door = load(homeWith({ door: { version: 1, mode: "pilot", repos: ["caveauai-web", "bad slug!"] } }));
  assert.equal(door.source, "door.json");
  assert.deepEqual(door.repos, ["caveauai-web"], "a malformed slug is dropped");
  assert.equal(route(door, "caveauai-web"), "proofmem");
  assert.equal(route(door, "ai-portal"), "skip");
  assert.equal(route(door, ""), "skip", "no slug, no memory");
});

test("an invalid door.json turns the hooks off, even beside a valid BNL door", () => {
  for (const bad of ["{not json", JSON.stringify({ mode: "pilot", repos: [] }), JSON.stringify({ version: 1, mode: "sometimes" })]) {
    const door = load(homeWith({ door: bad, bnl: { mode: "all", repos: [] } }));
    assert.deepEqual({ mode: door.mode, source: door.source }, { mode: "off", source: "invalid" }, bad);
    assert.equal(route(door, "caveauai-web"), "skip");
  }
});

test("without door.json the BNL door's mode and repos apply, and nothing else is taken from it", () => {
  const bnl = { mode: "pilot", repos: ["caveauai-web"], apiUrl: "https://elsewhere.example", tokenFile: "C:/x/token", harnessHome: "C:/h" };
  const door = load(homeWith({ bnl }));
  assert.deepEqual(Object.keys(door).sort(), ["file", "mode", "repos", "source"]);
  assert.deepEqual({ mode: door.mode, repos: door.repos, source: door.source }, { mode: "pilot", repos: ["caveauai-web"], source: "bnl" });
  assert.equal(route(door, "ai-portal"), "skip");
});

test("an invalid BNL door means off: ProofMEM never takes over the repositories it keeps on the old store", () => {
  const door = load(homeWith({ bnl: "{broken" }));
  assert.deepEqual({ mode: door.mode, source: door.source }, { mode: "off", source: "invalid" });
});

test("PROOFMEM_HOME moves the door file; a relative value is ignored", () => {
  const home = homeWith();
  const elsewhere = mkdtempSync(join(tmpdir(), "door-proofmem-home-"));
  writeFileSync(join(elsewhere, "door.json"), JSON.stringify({ version: 1, mode: "off" }));
  assert.equal(proofmemHome({ PROOFMEM_HOME: elsewhere }, home), elsewhere);
  assert.equal(load(home, { PROOFMEM_HOME: elsewhere }).mode, "off");
  assert.equal(proofmemHome({ PROOFMEM_HOME: "relative/dir" }, home), join(home, ".proofmem"));
});

test("decide() names the repository, not the worktree, and says why", () => {
  const root = mkdtempSync(join(tmpdir(), "door-repo-"));
  const repo = join(root, "caveauai-web");
  mkdirSync(join(repo, ".git", "worktrees", "feature-x"), { recursive: true });
  const worktree = join(root, "feature-x");
  mkdirSync(worktree);
  writeFileSync(join(worktree, ".git"), `gitdir: ${join(repo, ".git", "worktrees", "feature-x")}\n`);
  writeFileSync(join(repo, ".git", "worktrees", "feature-x", "commondir"), "../..\n");
  const door = { mode: "pilot", repos: ["caveauai-web"], source: "bnl" };
  const fromWorktree = decide({ cwd: worktree, env: {}, door });
  assert.equal(fromWorktree.slug, "caveauai-web");
  assert.equal(fromWorktree.route, "proofmem");
  assert.match(decide({ cwd: join(root), env: {}, door }).reason, /not in the pilot list/);
  assert.match(decide({ cwd: repo, env: {}, door: { mode: "off", repos: [], source: "invalid" } }).reason, /door is off/);
});

test("parseDoor rejects what is not a door", () => {
  for (const text of ["", "null", "[]", '"all"', JSON.stringify({ repos: ["x"] })]) assert.equal(parseDoor(text), null, text);
  assert.deepEqual(parseDoor(JSON.stringify({ mode: "all" })), { mode: "all", repos: [] });
});
