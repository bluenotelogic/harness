/**
 * Writer tests. The first one is the reason this file exists.
 *
 * On 2026-07-17 the shell predecessor of this code overwrote three `.mcp.json` files that
 * already defined unrelated MCP servers; one was never git-tracked and had to be rebuilt by
 * hand. Everything below pins the behaviour that prevents a repeat.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, existsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

import {
  CODEX_APPROVED_TOOLS,
  planMcpJson,
  planCodexConfig,
  planEnvVar,
  planRoutingFile,
  assertNoSecret,
  assertWindowsAclIsOwnerOnly,
  assertWindowsSddlIsOwnerOnly,
  secureCredentialFile,
  isNoop,
  apply,
} from "../dist/writers.js";

const MEM = { mem: { type: "http", url: "https://mem.bnlgit.com/mcp" } };

test("REGRESSION 2026-07-17: an unrelated server entry survives the merge", () => {
  const existing = JSON.stringify(
    {
      mcpServers: {
        "caveau-skills": { type: "http", url: "https://example.invalid/skills" },
        "hermes-bridge": { command: "node", args: ["bridge.js"] },
      },
    },
    null,
    2
  );

  const change = planMcpJson("/x/.mcp.json", existing, MEM);
  const after = JSON.parse(change.after);

  assert.deepEqual(
    after.mcpServers["caveau-skills"],
    { type: "http", url: "https://example.invalid/skills" },
    "the pre-existing caveau-skills entry must be preserved exactly"
  );
  assert.deepEqual(after.mcpServers["hermes-bridge"], { command: "node", args: ["bridge.js"] });
  assert.deepEqual(after.mcpServers.mem, MEM.mem, "and ours must be added");
  assert.equal(Object.keys(after.mcpServers).length, 3);
});

test("unrelated TOP-LEVEL keys survive too", () => {
  const existing = JSON.stringify({ $schema: "https://example.invalid/s.json", mcpServers: {} });
  const after = JSON.parse(planMcpJson("/x/.mcp.json", existing, MEM).after);
  assert.equal(after.$schema, "https://example.invalid/s.json");
});

test("a file that is not valid JSON is SKIPPED, never rewritten", () => {
  const broken = '{ "mcpServers": { "mem": ';
  const change = planMcpJson("/x/.mcp.json", broken, MEM);
  assert.equal(change.after, null, "must not produce content for a broken file");
  assert.match(change.skipped, /not valid JSON/);
});

test("a JSON array is treated as broken, not merged into", () => {
  const change = planMcpJson("/x/.mcp.json", "[1,2,3]", MEM);
  assert.equal(change.after, null);
  assert.match(change.skipped, /not valid JSON/);
});

test("re-running replaces our key rather than duplicating it", () => {
  const first = planMcpJson("/x/.mcp.json", null, MEM).after;
  const moved = { mem: { type: "http", url: "https://self-hosted.invalid/mcp" } };
  const second = JSON.parse(planMcpJson("/x/.mcp.json", first, moved).after);
  assert.equal(Object.keys(second.mcpServers).length, 1);
  assert.equal(second.mcpServers.mem.url, "https://self-hosted.invalid/mcp");
});

test("an identical re-run is a no-op", () => {
  const first = planMcpJson("/x/.mcp.json", null, MEM).after;
  assert.ok(isNoop(planMcpJson("/x/.mcp.json", first, MEM)));
});

test("missing file is a create, and the result carries no token", () => {
  const change = planMcpJson("/x/.mcp.json", null, MEM);
  assert.equal(change.before, null);
  assert.doesNotMatch(change.after, /Authorization|Bearer|cmem_|mcp_/);
});

test("assertNoSecret refuses to write a live-looking token into a repo file", () => {
  const leaked = planMcpJson("/x/.mcp.json", null, {
    mem: { type: "http", url: "https://m/mcp", headers: { Authorization: "Bearer cmem_ab12cd34ef56gh78ij90" } },
  });
  assert.throws(() => assertNoSecret(leaked), /refusing to write what looks like a live token/);
});

test("assertNoSecret allows an env-var reference", () => {
  const ok = planMcpJson("/x/.mcp.json", null, {
    mem: { type: "http", url: "https://m/mcp", headers: { Authorization: "Bearer ${BNL_MEMORY_MCP_TOKEN}" } },
  });
  assert.doesNotThrow(() => assertNoSecret(ok));
});

test("codex config appends one marked, self-owned block when the table is absent", () => {
  const change = planCodexConfig("/x/config.toml", 'model = "gpt-5"\n', "mem", "https://m/mcp", "TOK");
  assert.match(change.after, /^model = "gpt-5"$/m, "existing config must survive");
  assert.match(change.after, /\[mcp_servers\.mem\]/);
  assert.match(change.after, /bearer_token_env_var = "TOK"/);
  assert.match(change.after, /BEGIN @bluenotelogic\/harness managed MCP/);
  assert.match(change.after, /END @bluenotelogic\/harness managed MCP/);
  assert.match(change.after, /default_tools_approval_mode = "prompt"/);
  for (const tool of CODEX_APPROVED_TOOLS) {
    assert.match(change.after, new RegExp(`\\[mcp_servers\\.mem\\.tools\\.${tool}\\]\\napproval_mode = "approve"`));
  }
  assert.doesNotMatch(change.after, /cmem_/, "the token value never goes in config.toml");
});

/**
 * REGRESSION (0.2.x): the block pre-approved 18 operator-plane names (memory_bootstrap,
 * harness_run_*, ...) that proofmem.com does not serve, so no approval ever matched a real tool.
 * Every approved name must be one ProofMEM really serves, and only read-tier ones.
 */
test("codex approvals are exactly ProofMEM's read tier, and every one is a real ProofMEM tool", () => {
  const served = new Set(
    JSON.parse(readFileSync(new URL("./fixtures/proofmem-tools.json", import.meta.url), "utf8")).tools
  );
  assert.deepEqual([...CODEX_APPROVED_TOOLS].sort(), ["bootstrap", "context", "episodic_recall", "persistent_recall", "scratch_get"]);
  for (const tool of CODEX_APPROVED_TOOLS) assert.ok(served.has(tool), `${tool} is not served by proofmem.com/mcp`);
  const block = planCodexConfig("/x/config.toml", null, "proofmem", "https://proofmem.com/mcp", null).after;
  assert.doesNotMatch(block, /tools\.(memory_|harness_run_)/, "no operator-plane name may be approved");
  assert.doesNotMatch(block, /tools\.(proposal_create|feedback_file|persistent_save)\]/, "write-tier tools keep prompting");
});

test("the default codex block signs in with OAuth and carries no credential reference", () => {
  const change = planCodexConfig("/x/config.toml", 'model = "gpt-5"\n', "proofmem", "https://proofmem.com/mcp", null);
  assert.match(change.after, /^model = "gpt-5"$/m);
  assert.match(change.after, /\[mcp_servers\.proofmem\]\nurl = "https:\/\/proofmem\.com\/mcp"\ndefault_tools_approval_mode = "prompt"/);
  assert.match(change.after, /codex mcp login proofmem/);
  assert.doesNotMatch(change.after, /bearer_token_env_var/);
  assert.doesNotMatch(change.after, /^required\s*=\s*true/m, "a required OAuth server bricks Codex when its token lapses");
});

test("re-running without a token switches an existing token block to OAuth in place", () => {
  const token = planCodexConfig("/x/config.toml", '[mcp_servers.other]\nurl = "x"\n', "mem", "https://m/mcp", "TOK").after;
  const oauth = planCodexConfig("/x/config.toml", token, "mem", "https://m/mcp", null);
  assert.doesNotMatch(oauth.after, /bearer_token_env_var/);
  assert.equal((oauth.after.match(/BEGIN @bluenotelogic\/harness managed MCP/g) ?? []).length, 1);
  assert.match(oauth.after, /\[mcp_servers\.other\]\nurl = "x"/);
});

test("the url-only table `codex mcp add --url` writes is adopted by an OAuth install", () => {
  const cli = '[mcp_servers.proofmem]\nurl = "https://proofmem.com/mcp"\n\n[mcp_servers.other]\nurl = "https://other/mcp"\n';
  const change = planCodexConfig("/x/config.toml", cli, "proofmem", "https://proofmem.com/mcp", null);
  assert.equal((change.after.match(/\[mcp_servers\.proofmem\]/g) ?? []).length, 1);
  assert.equal((change.after.match(/BEGIN @bluenotelogic\/harness managed MCP/g) ?? []).length, 1);
  assert.match(change.after, /\[mcp_servers\.other\]\nurl = "https:\/\/other\/mcp"/);
  // ...but not when it points somewhere else: that table is someone else's.
  const elsewhere = planCodexConfig("/x/config.toml", cli, "proofmem", "https://self-hosted.invalid/mcp", null);
  assert.equal(elsewhere.after, null);
  assert.match(elsewhere.skipped, /ownership is ambiguous/);
});

/**
 * REGRESSION (live check 2026-11-15): Codex writes its own tables into config.toml (folder trust,
 * hook approvals, sandbox choices) and appends them at the end of the file, before a trailing
 * comment. Our END marker was that comment, so they landed inside our block, and a rerun of `init`
 * deleted them: both hook approvals went, so the memory hooks silently stopped running.
 */
test("REGRESSION 2026-11-15: a rerun keeps the tables Codex wrote inside the managed block", () => {
  const first = planCodexConfig("/x/config.toml", 'model = "gpt-5"\n', "proofmem", "https://proofmem.com/mcp", null).after;
  const end = "# END @bluenotelogic/harness managed MCP\n";
  // The shape Codex 0.153 left in the live profile: its tables after our last one, our END marker last.
  const theirs = [
    "[projects.'c:\\tmp\\ws\\repo']\ntrust_level = \"trusted\"",
    "[hooks.state]",
    "[hooks.state.'C:\\home\\.codex\\hooks.json:session_start:0:0']\ntrusted_hash = \"sha256:aaa\"",
    "[hooks.state.'C:\\home\\.codex\\hooks.json:user_prompt_submit:0:0']\ntrusted_hash = \"sha256:bbb\"",
    "# kept with the table below it\n[windows]\nsandbox = \"elevated\"",
  ];
  const codex = first.replace(end, `\n${theirs.join("\n\n")}\n${end}`);
  const rerun = planCodexConfig("/x/config.toml", codex, "proofmem", "https://proofmem.com/mcp", null);
  for (const table of theirs) {
    assert.equal(rerun.after.split(table).length - 1, 1, `kept exactly once: ${table.split("\n")[0]}`);
  }
  assert.match(rerun.after, /^model = "gpt-5"$/m);
  assert.equal((rerun.after.match(/^\[mcp_servers\.proofmem\]$/gm) ?? []).length, 1);
  // ...and outside our block now, so no later rerun can swallow them.
  const block = rerun.after.slice(rerun.after.indexOf("# BEGIN"), rerun.after.indexOf("# END"));
  assert.doesNotMatch(block, /\[(projects|hooks\.state|windows)/);
  assert.doesNotMatch(block, /kept with the table below it/);
  // A second rerun changes nothing (compared as text: isNoop would also pass a skipped write).
  const again = planCodexConfig("/x/config.toml", rerun.after, "proofmem", "https://proofmem.com/mcp", null);
  assert.equal(again.after, rerun.after);
});

test("a table under our own server inside the block stays the installer's: a rerun resets it", () => {
  const first = planCodexConfig("/x/config.toml", null, "proofmem", "https://proofmem.com/mcp", null).after;
  const end = "# END @bluenotelogic/harness managed MCP\n";
  const approvedWrite = first.replace(end, `\n[mcp_servers.proofmem.tools.persistent_save]\napproval_mode = "approve"\n${end}`);
  const rerun = planCodexConfig("/x/config.toml", approvedWrite, "proofmem", "https://proofmem.com/mcp", null).after;
  assert.doesNotMatch(rerun, /tools\.persistent_save/, "a rerun never leaves a write tool pre-approved");
  assert.equal(rerun, first);
});

test("codex config refuses an unowned conflicting table", () => {
  const existing = '[mcp_servers.mem]\nurl = "https://old/mcp"\n';
  const change = planCodexConfig("/x/config.toml", existing, "mem", "https://new/mcp", "TOK");
  assert.equal(change.after, null);
  assert.match(change.skipped, /ownership is ambiguous/);
  assert.doesNotMatch(change.skipped, /https:\/\/new\/mcp/);
});

test("codex managed-block update is idempotent and preserves unrelated TOML", () => {
  const unrelated = 'model = "gpt-5"\n\n[mcp_servers.other]\nurl = "https://other/mcp"\n';
  const first = planCodexConfig("/x/config.toml", unrelated, "mem", "https://m/mcp", "TOK");
  const second = planCodexConfig("/x/config.toml", first.after, "mem", "https://m/mcp", "TOK");
  assert.equal(second.after, first.after);
  assert.ok(isNoop(second));
  assert.match(second.after, /\[mcp_servers\.other\]\nurl = "https:\/\/other\/mcp"/);
  assert.equal((second.after.match(/BEGIN @bluenotelogic\/harness managed MCP/g) ?? []).length, 1);
});

test("codex managed block updates only its URL and env reference", () => {
  const first = planCodexConfig("/x/config.toml", '[mcp_servers.other]\nurl = "x"\n', "mem", "https://old/mcp", "OLD");
  const updated = planCodexConfig("/x/config.toml", first.after, "mem", "https://new/mcp", "BNL_MEMORY_MCP_TOKEN");
  assert.match(updated.after, /url = "https:\/\/new\/mcp"/);
  assert.match(updated.after, /bearer_token_env_var = "BNL_MEMORY_MCP_TOKEN"/);
  assert.match(updated.after, /\[mcp_servers\.other\]\nurl = "x"/);
  assert.doesNotMatch(updated.after, /https:\/\/old\/mcp|bearer_token_env_var = "OLD"/);
});

test("the exact legacy installer block migrates into one managed block", () => {
  const legacy = 'model = "gpt-5"\n\n# Added by @bluenotelogic/harness. Codex cannot do OAuth yet, so it reads a token\n' +
    '# from the environment; the value lives in ~/.codex/.env, never in this file.\n' +
    '[mcp_servers.mem]\nurl = "https://old/mcp"\nbearer_token_env_var = "CAVEAU_MCP_TOKEN"\n';
  const change = planCodexConfig("/x/config.toml", legacy, "mem", "https://new/mcp", "BNL_MEMORY_MCP_TOKEN");
  assert.match(change.after, /^model = "gpt-5"$/m);
  assert.doesNotMatch(change.after, /Added by @bluenotelogic\/harness/);
  assert.equal((change.after.match(/\[mcp_servers\.mem\]/g) ?? []).length, 1);
  assert.match(change.after, /bearer_token_env_var = "BNL_MEMORY_MCP_TOKEN"/);
});

test("the exact tokenless Codex CLI table is adopted into the managed block", () => {
  const cli = 'model = "gpt-5"\n\n[mcp_servers.mem]\n' +
    'url = "https://m/mcp"\nbearer_token_env_var = "BNL_MEMORY_MCP_TOKEN"\n\n' +
    '[mcp_servers.other]\nurl = "https://other/mcp"\n';
  const change = planCodexConfig(
    "/x/config.toml", cli, "mem", "https://m/mcp", "BNL_MEMORY_MCP_TOKEN"
  );
  assert.equal((change.after.match(/\[mcp_servers\.mem\]/g) ?? []).length, 1);
  assert.equal((change.after.match(/BEGIN @bluenotelogic\/harness managed MCP/g) ?? []).length, 1);
  assert.match(change.after, /\[mcp_servers\.other\]\nurl = "https:\/\/other\/mcp"/);
});

test("a Codex CLI table with extra child settings remains an unowned conflict", () => {
  const cli = '[mcp_servers.mem]\nurl = "https://m/mcp"\n' +
    'bearer_token_env_var = "BNL_MEMORY_MCP_TOKEN"\n\n' +
    '[mcp_servers.mem.tools.memory_context]\napproval_mode = "approve"\n';
  const change = planCodexConfig(
    "/x/config.toml", cli, "mem", "https://m/mcp", "BNL_MEMORY_MCP_TOKEN"
  );
  assert.equal(change.after, null);
  assert.match(change.skipped, /ownership is ambiguous/);
});

test("ambiguous managed markers are refused without mutation", () => {
  const existing = "# BEGIN @bluenotelogic/harness managed MCP\n[mcp_servers.mem]\n";
  const change = planCodexConfig("/x/config.toml", existing, "mem", "https://new/mcp", "TOK");
  assert.equal(change.after, null);
  assert.match(change.skipped, /ambiguous/);
});

test("env var is replaced in place, not appended twice", () => {
  const existing = "OTHER=1\nTOK=old\nMORE=2\n";
  const after = planEnvVar("/x/.env", existing, "TOK", "new").after;
  assert.equal(after, "OTHER=1\nTOK=new\nMORE=2\n");
  assert.equal(after.match(/^TOK=/gm).length, 1);
});

test("env var is appended when absent", () => {
  assert.equal(planEnvVar("/x/.env", "OTHER=1\n", "TOK", "v").after, "OTHER=1\nTOK=v\n");
});

test("legacy token lines are left in place and named, never shown, in a notice", () => {
  // BNL staff machines still run tools that read the legacy names; deleting them broke those tools.
  const legacy = ["BNL_MEMORY_MCP_TOKEN", "CAVEAU_MCP_TOKEN"];
  const existing = "OTHER=1\nCAVEAU_MCP_TOKEN=old-secret\nBNL_MEMORY_MCP_TOKEN=older-secret\n";
  const change = planEnvVar("/x/.env", existing, "PROOFMEM_TOKEN", "new-secret", legacy);
  assert.equal(change.after, `${existing}PROOFMEM_TOKEN=new-secret\n`);
  assert.match(change.notice, /legacy BNL_MEMORY_MCP_TOKEN, CAVEAU_MCP_TOKEN left in place/);
  assert.match(change.notice, /remove them once nothing uses them/);
  assert.doesNotMatch(change.notice, /secret/);

  const one = planEnvVar("/x/.env", "CAVEAU_MCP_TOKEN=old-secret\n", "PROOFMEM_TOKEN", "v", legacy);
  assert.match(one.notice, /^legacy CAVEAU_MCP_TOKEN left in place; PROOFMEM_TOKEN is now used, so remove it /);
  assert.equal(planEnvVar("/x/.env", "OTHER=1\n", "PROOFMEM_TOKEN", "v", legacy).notice, undefined);
  assert.equal(planEnvVar("/x/.env", null, "PROOFMEM_TOKEN", "v", legacy).notice, undefined);
});

test("planEnvVar's change is always marked sensitive", () => {
  assert.equal(planEnvVar("/x/.env", null, "TOK", "v").sensitive, true);
});

/**
 * assertWindowsAclIsOwnerOnly — REGRESSION for the exact bug a real run against this machine
 * surfaced: a first implementation parsed each principal with a character-class regex that did
 * not include '-', so `WORK-PC\dev` silently matched as `PC\dev` and the owner-must-be-
 * granted check failed even though the underlying `icacls /grant:r` had actually succeeded.
 * Substring matching on `<name>:(` avoids modelling valid principal-name characters at all.
 */
test("REGRESSION: a hyphenated domain name in the owner is recognised, not truncated", () => {
  const output = "C:\\Users\\dev\\.codex\\.env WORK-PC\\dev:(F)\n\nSuccessfully processed 1 files";
  assert.doesNotThrow(() => assertWindowsAclIsOwnerOnly(output, "WORK-PC\\dev", "C:\\x\\.env"));
});

test("a sandbox-local principal ending in Users is not mistaken for the broad Users group", () => {
  const listing = [
    "C:\\x\\token WORK-PC\\dev:(F)",
    "             WORK-PC\\CodexSandboxUsers:(RX)",
  ].join("\n");
  assert.doesNotThrow(() => assertWindowsAclIsOwnerOnly(listing, "WORK-PC\\dev", "C:\\x\\token"));
});

test("a broad principal surviving the tighten is rejected", () => {
  const output =
    "C:\\x\\.env WORK-PC\\dev:(F)\n                  BUILTIN\\Users:(RX)\n\nSuccessfully processed 1 files";
  assert.throws(
    () => assertWindowsAclIsOwnerOnly(output, "WORK-PC\\dev", "C:\\x\\.env"),
    /still grants access to BUILTIN\\Users/
  );
});

test("Everyone surviving the tighten is rejected even though the owner is also present", () => {
  const output = "C:\\x\\.env Everyone:(F)\n                  WORK-PC\\dev:(F)\n\nSuccessfully processed 1 files";
  assert.throws(() => assertWindowsAclIsOwnerOnly(output, "WORK-PC\\dev", "C:\\x\\.env"), /Everyone/);
});

test("an ACL that grants nothing to the owner is rejected, not silently accepted", () => {
  const output = "C:\\x\\.env BUILTIN\\Administrators:(F)\n\nSuccessfully processed 1 files";
  assert.throws(
    () => assertWindowsAclIsOwnerOnly(output, "WORK-PC\\dev", "C:\\x\\.env"),
    /does not grant the current user/
  );
});

test("case is ignored on both sides of the comparison", () => {
  const output = "c:\\x\\.env work-pc\\DEV:(f)\n\nSuccessfully processed 1 files";
  assert.doesNotThrow(() => assertWindowsAclIsOwnerOnly(output, "WORK-PC\\dev", "C:\\x\\.env"));
});

test("routing files always end in a newline", () => {
  assert.equal(planRoutingFile("/x/p.yaml", null, "providers:").after, "providers:\n");
  assert.equal(planRoutingFile("/x/p.yaml", null, "providers:\n").after, "providers:\n");
});

test("--dry-run writes nothing; a real apply writes and creates parent dirs", () => {
  const dir = mkdtempSync(join(tmpdir(), "bnl-harness-"));
  const nested = join(dir, "deep", "state", "routing", "providers.server.yaml");
  const change = planRoutingFile(nested, null, "providers:\n");

  apply([change], true);
  assert.equal(existsSync(nested), false, "--dry-run must not touch the filesystem");

  apply([change], false);
  assert.equal(readFileSync(nested, "utf8"), "providers:\n");
});

test("a skipped change is never applied", () => {
  const dir = mkdtempSync(join(tmpdir(), "bnl-harness-"));
  const p = join(dir, ".mcp.json");
  writeFileSync(p, "{ broken", "utf8");
  apply([planMcpJson(p, "{ broken", MEM)], false);
  assert.equal(readFileSync(p, "utf8"), "{ broken", "the broken file must be left byte-for-byte");
});

/**
 * A sensitive change gets hardened for real on THIS platform, using the real OS call --
 * assertWindowsAclIsOwnerOnly's unit coverage above proves the parsing logic; this proves the
 * actual chmod/icacls invocation the CLI will really make in the field.
 */
test("apply() hardens a sensitive file's real permissions after writing it", () => {
  const dir = mkdtempSync(join(tmpdir(), "bnl-harness-"));
  const p = join(dir, ".env");
  apply([{ path: p, before: null, after: "TOK=secret\n", sensitive: true }], false);
  assert.equal(readFileSync(p, "utf8"), "TOK=secret\n");

  if (process.platform === "win32") {
    const out = execFileSync("icacls", [p], { encoding: "utf8" });
    for (const broad of ["Everyone:(", "BUILTIN\\Users:(", "Authenticated Users:("]) {
      assert.ok(!out.includes(broad), `expected no "${broad}" grant in: ${out}`);
    }
  } else {
    const mode = statSync(p).mode & 0o777;
    assert.equal(mode, 0o600, `expected mode 0600, got 0${mode.toString(8)}`);
  }
});

test("apply() removes a sensitive file and fails closed when hardening cannot be verified", async () => {
  if (process.platform !== "win32") {
    // POSIX chmod on a file this process owns essentially cannot fail; the fail-closed branch
    // is exercised on Windows instead, where currentWindowsUser() can be made to throw.
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "bnl-harness-"));
  const p = join(dir, ".env");
  const savedUser = process.env.USERNAME;
  delete process.env.USERNAME;
  try {
    assert.throws(
      () => apply([{ path: p, before: null, after: "TOK=secret\n", sensitive: true }], false),
      /could not verify it is protected, so it was removed/
    );
    assert.equal(existsSync(p), false, "the unverified credential file must not survive");
  } finally {
    process.env.USERNAME = savedUser;
  }
});

/*
 * assertWindowsSddlIsOwnerOnly -- the authoritative, language-independent owner-only proof. The
 * icacls check above is a denylist of ENGLISH group names: it accepted a German
 * `VORDEFINIERT\Benutzer`, a grant to any other named account, and the Codex sandbox group.
 */
const ME = "S-1-5-21-111-222-333-1001";

test("an SDDL whose only allow entry is the current user is owner-only", () => {
  assert.doesNotThrow(() =>
    assertWindowsSddlIsOwnerOnly(`O:${ME}G:${ME}D:PAI(A;;FA;;;${ME})`, ME, "f"));
});

test("SDDL: any other SID is rejected, whatever language its name would print in", () => {
  for (const other of ["BU", "WD", "AU", "S-1-5-21-111-222-333-1004", "S-1-5-32-545"]) {
    assert.throws(
      () => assertWindowsSddlIsOwnerOnly(`O:${ME}D:PAI(A;;FA;;;${ME})(A;;0x1200a9;;;${other})`, ME, "f"),
      new RegExp(`grants access to ${other}`),
    );
  }
});

test("SDDL: an unprotected (still inheriting) DACL is rejected", () => {
  assert.throws(
    () => assertWindowsSddlIsOwnerOnly(`O:${ME}D:AI(A;ID;FA;;;${ME})`, ME, "f"),
    /still inherits permissions/,
  );
});

test("SDDL: a DACL granting the owner nothing is rejected, and a deny entry for others is fine", () => {
  assert.throws(() => assertWindowsSddlIsOwnerOnly(`O:${ME}D:P`, ME, "f"), /does not grant the current user/);
  assert.doesNotThrow(() =>
    assertWindowsSddlIsOwnerOnly(`O:${ME}D:P(D;;FA;;;WD)(A;;FA;;;${ME})`, ME, "f"));
});

test("apply() leaves a sensitive file with exactly one DACL entry, even over a stale explicit grant", () => {
  if (process.platform !== "win32") return; // POSIX 0600 is asserted by the test above.
  const sddl = (p) => execFileSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", "(Get-Acl -LiteralPath $env:P).Sddl"],
    { encoding: "utf8", env: { ...process.env, P: p } },
  ).trim();
  const me = /S-1-\d+(?:-\d+)+/.exec(
    execFileSync(join(process.env.SystemRoot || "C:/Windows", "System32", "whoami.exe"), ["/user", "/fo", "csv", "/nh"], { encoding: "utf8" }),
  )[0];
  const dir = mkdtempSync(join(tmpdir(), "bnl-harness-"));
  const p = join(dir, "hook-token");
  // An earlier tool left an explicit grant to another account (NETWORK SERVICE, by SID).
  writeFileSync(p, "old\n", "utf8");
  execFileSync("icacls", [p, "/grant", "*S-1-5-20:R"], { stdio: "ignore" });
  assert.match(sddl(p), /S-1-5-20|NS\)/, "fixture: the stale grant must exist before apply()");

  apply([{ path: p, before: "old\n", after: "cmem_new\n", sensitive: true }], false);
  assert.equal(readFileSync(p, "utf8"), "cmem_new\n");
  const dacl = sddl(p).replace(/^.*?D:/, "D:");
  assert.equal(dacl, `D:PAI(A;;FA;;;${me})`);
});

test("a remove change deletes the file on apply, keeps it on a dry run, and is a no-op once it is gone", () => {
  const dir = mkdtempSync(join(tmpdir(), "bnl-harness-"));
  const p = join(dir, "hook-token");
  writeFileSync(p, "cmem_old_key_0123456789\n", "utf8");
  const change = { path: p, before: "cmem_old_key_0123456789\n", after: null, remove: true, sensitive: true };
  assert.equal(isNoop(change), false);
  apply([change], true);
  assert.ok(existsSync(p), "a dry run removes nothing");
  apply([change], false);
  assert.equal(existsSync(p), false);
  assert.equal(isNoop({ path: p, before: null, after: null, remove: true }), true);
  apply([change], false);
  assert.equal(existsSync(p), false, "removing a file that is already gone is not an error");
});
