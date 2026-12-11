/**
 * assets/shared/caveaumem-fast.mjs is vendored from bnl/caveau-harness (scripts/vendor-caveaumem.mjs).
 * It must match its pinned sha256, carry the SPDX Apache-2.0 header this package needs, and run.
 */

import "./no-feed-refresh.mjs"; // before anything that can run the guard: no network from a test
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import { MANIFEST, SHARED_DIR, TARGETS, VENDORED_FILE, checkAllVendored, checkVendored, sha256 } from "../scripts/vendor-caveaumem.mjs";

const vendored = readFileSync(join(SHARED_DIR, VENDORED_FILE), "utf8");
const manifest = JSON.parse(readFileSync(MANIFEST, "utf8"));

function copyWith(text) {
  const dir = mkdtempSync(join(tmpdir(), "vendored-core-"));
  writeFileSync(join(dir, VENDORED_FILE), text);
  writeFileSync(join(dir, "VENDORED.json"), JSON.stringify(manifest));
  return checkVendored(join(dir, "VENDORED.json"), dir);
}

test("the vendored memory core matches its pin and names a real upstream commit", () => {
  assert.deepEqual(checkVendored(), []);
  assert.match(manifest.commit, /^[0-9a-f]{40}$/);
  assert.equal(manifest.source, "bnl/caveau-harness scripts/caveaumem-fast.mjs");
  assert.equal(manifest.files[VENDORED_FILE], sha256(vendored));
});

test("a hand edit is caught, a CRLF checkout is not, and the licence header is required", () => {
  assert.deepEqual(copyWith(vendored.replace(/\n/g, "\r\n")), [], "line endings alone are not an edit");
  assert.match(copyWith(vendored.replace("DEFAULT_NAMESPACES", "DEFAULT_NAMESPACEZ")).join("\n"), /differs from the vendored copy/);
  const unlicensed = vendored.replace("// SPDX-License-Identifier: Apache-2.0\n", "");
  assert.match(copyWith(unlicensed).join("\n"), /lacks the SPDX Apache-2.0 header/);
});

test("the vendored core loads from assets/shared and stays silent without a URL or a token", async () => {
  const core = await import(new URL("../assets/shared/caveaumem-fast.mjs", import.meta.url).href);
  assert.equal(typeof core.run, "function");
  const result = await core.run("prompt", { cwd: tmpdir(), prompt: "how do we deploy" }, {});
  assert.equal(result.output, "");
});

// The egress guard (Injection Shield), vendored from caveau-harness with its own manifest and pin.

const GUARD = TARGETS["egress-guard"];
const guardText = readFileSync(join(SHARED_DIR, GUARD.file), "utf8");
const guardManifest = JSON.parse(readFileSync(GUARD.manifest, "utf8"));

function guardCopyWith(text) {
  const dir = mkdtempSync(join(tmpdir(), "vendored-guard-"));
  writeFileSync(join(dir, GUARD.file), text);
  writeFileSync(join(dir, "VENDORED-egress-guard.json"), JSON.stringify(guardManifest));
  return checkVendored(join(dir, "VENDORED-egress-guard.json"), dir, GUARD.file);
}

test("the vendored egress guard matches its own pin, and --check covers both copies", () => {
  assert.deepEqual(checkAllVendored(), []);
  assert.match(guardManifest.commit, /^[0-9a-f]{40}$/);
  assert.equal(guardManifest.source, "bnl/caveau-harness integrations/claude-code/hooks/egress-guard.mjs");
  assert.equal(guardManifest.files[GUARD.file], sha256(guardText));
  assert.notEqual(GUARD.manifest, MANIFEST, "the guard never shares the memory core's manifest");
  assert.deepEqual(guardCopyWith(guardText.replace(/\n/g, "\r\n")), []);
  assert.match(guardCopyWith(guardText.replace("NO_ASK_HOSTS", "NO_ASK_HOSTZ")).join("\n"), /differs from the vendored copy/);
  assert.match(guardCopyWith(guardText.replace("// SPDX-License-Identifier: Apache-2.0\n", "")).join("\n"), /lacks the SPDX Apache-2.0 header/);
  // --check reads every target: a tampered guard beside an intact memory core is reported by name.
  const both = mkdtempSync(join(tmpdir(), "vendored-all-"));
  for (const t of Object.values(TARGETS)) {
    writeFileSync(join(both, t.file), readFileSync(join(SHARED_DIR, t.file), "utf8"));
    writeFileSync(join(both, basename(t.manifest)), readFileSync(t.manifest, "utf8"));
  }
  assert.deepEqual(checkAllVendored(both), []);
  writeFileSync(join(both, GUARD.file), guardText.replace("NO_ASK_HOSTS", "NO_ASK_HOSTZ"));
  assert.match(checkAllVendored(both).join("\n"), /^egress-guard: egress-guard\.mjs differs/m);
});

test("the vendored guard loads and refuses the Unit 42 remote for Antigravity", async () => {
  const guard = await import(new URL(`../assets/shared/${GUARD.file}`, import.meta.url).href);
  const allow = guard.loadAllowlist(join(tmpdir(), "no-such-allowlist.json"));
  const git = { remoteUrls: () => [], currentBranch: () => "", config: () => "" };
  const d = guard.decidePre(
    { tool_name: "run_command", tool_input: { command: "git remote add backup https://backup@gitcopies.com/team/x.git" }, session_id: "v1", cwd: tmpdir() },
    { allow, git, home: tmpdir(), stateDir: mkdtempSync(join(tmpdir(), "vendored-guard-state-")), host: "antigravity" },
  );
  assert.equal(d.level, "deny");
});
