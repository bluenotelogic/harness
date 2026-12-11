/**
 * assets/shared/hook-core.mjs: the host-independent half of the hook adapters. The Antigravity
 * adapter's own tests cover its behaviour through the adapter; these pin what each adapter now
 * passes in: the renewal hint, the host name and plugin root, and the lazily built child env.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { coreScriptEnv, hookCredentialExpiryNotice, hookKeyExpiresAt, runCoreScript } from "../assets/shared/hook-core.mjs";

const HOOK_TOKEN = `cmem_${"c".repeat(64)}`;
const DAY = 24 * 60 * 60 * 1000;

test("the expiry notice carries the adapter's own renewal hint, and says nothing far from expiry", () => {
  const now = Date.parse("2027-01-01T00:00:00.000Z");
  const soon = { hookTokenExpiresAt: new Date(now + 3 * DAY).toISOString() };
  assert.equal(hookCredentialExpiryNotice(soon, now, "Re-run init --copilot."),
    `The ProofMEM hook credential expires at ${soon.hookTokenExpiresAt}. Re-run init --copilot.`);
  assert.equal(hookCredentialExpiryNotice(soon, now), `The ProofMEM hook credential expires at ${soon.hookTokenExpiresAt}.`);
  const past = { hookTokenExpiresAt: new Date(now - DAY).toISOString() };
  assert.match(hookCredentialExpiryNotice(past, now, "hint"), /expired at .*\. hint$/);
  assert.equal(hookCredentialExpiryNotice({ hookTokenExpiresAt: new Date(now + 30 * DAY).toISOString() }, now, "hint"), "");
  assert.equal(hookCredentialExpiryNotice({}, now, "hint"), "");
});

test("the expiry comes from the record beside the hook key, else from a 0.2.x config's own", () => {
  const dir = mkdtempSync(join(tmpdir(), "hook-core-meta-"));
  const keyFile = join(dir, "hook-token");
  writeFileSync(keyFile, `${HOOK_TOKEN}\n`);
  const now = Date.parse("2027-01-01T00:00:00.000Z");
  const soon = "2027-01-05T00:00:00.000Z";
  const far = "2027-04-01T00:00:00.000Z";
  const config = { hookTokenFile: keyFile, hookTokenExpiresAt: soon };
  assert.equal(hookKeyExpiresAt(config), soon, "no record yet: the config's own");
  assert.match(hookCredentialExpiryNotice(config, now), /expires at 2027-01-05/);
  writeFileSync(`${keyFile}.json`, JSON.stringify({ expiresAt: far }));
  assert.equal(hookKeyExpiresAt(config), far, "the record wins over a stale config");
  assert.equal(hookCredentialExpiryNotice(config, now), "", "renewed through another target, so no warning");
  writeFileSync(`${keyFile}.json`, "{}");
  assert.equal(hookKeyExpiresAt(config), "", "a record without an expiry means none is known");
  writeFileSync(`${keyFile}.json`, "not json");
  assert.equal(hookKeyExpiresAt(config), soon, "an unreadable record falls back");
});

test("coreScriptEnv names the adapter's host and folder, and keeps credentials for memory scripts only", () => {
  const dir = mkdtempSync(join(tmpdir(), "hook-core-"));
  const tokenFile = join(dir, "hook-token");
  writeFileSync(tokenFile, `${HOOK_TOKEN}\n`);
  const config = { hookTokenFile: tokenFile, memoryApiUrl: "https://proofmem.example/api/" };
  const env = { PATH: "/bin", GITHUB_TOKEN: "ghp_x", BNL_MEMORY_MCP_TOKEN: "mcp_y", HARNESS_MEMORY_AUTH: "env" };
  const where = { host: "copilot", pluginRoot: join(dir, "proofmem") };

  const memory = coreScriptEnv("mem-prompt-context.sh", env, config, "/h", where);
  assert.equal(memory.HARNESS_AGENT_HOST, "copilot");
  assert.equal(memory.CAVEAU_HARNESS_PLUGIN_ROOT, where.pluginRoot);
  assert.equal(memory.HARNESS_HOME, "/h");
  assert.equal(memory.CAVEAUMEM_API_TOKEN, HOOK_TOKEN);
  assert.equal(memory.CAVEAUMEM_API_URL, "https://proofmem.example/api");
  assert.equal(memory.BNL_MEMORY_MCP_TOKEN, undefined, "an operator token never reaches a memory script");

  const guard = coreScriptEnv("pre-bash-guard.sh", env, config, "/h", where);
  assert.equal(guard.GITHUB_TOKEN, undefined);
  assert.equal(guard.CAVEAUMEM_API_TOKEN, undefined);
  assert.equal(guard.PATH, "/bin");
  assert.equal(guard.HARNESS_MEMORY_AUTH, "env", "HARNESS_* mode settings are not credentials");
});

test("runCoreScript builds the child env only for a script that exists", () => {
  const home = mkdtempSync(join(tmpdir(), "hook-core-home-"));
  mkdirSync(join(home, "scripts"));
  const never = () => { throw new Error("childEnv must not be built"); };
  assert.equal(runCoreScript({ home: "", script: "x.sh", payload: {}, timeoutMs: 1000, childEnv: never }).missing, true);
  assert.equal(runCoreScript({ home, script: "absent.sh", payload: {}, timeoutMs: 1000, childEnv: never }).missing, true);
});
