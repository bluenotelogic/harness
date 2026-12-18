/**
 * End-to-end: run the real CLI binary against a stub server.
 *
 * Most tests use `--token` so the OAuth leg is skipped. The fake-gateway tests near the end run
 * the whole browser sign-in instead (discovery, /register, PKCE, the loopback callback and
 * /oauth/token). Everything after the token — fetch, validate, plan, write — is exercised
 * exactly as a user would hit it, including argument parsing and exit codes.
 */

import "./no-feed-refresh.mjs"; // before anything that can run the guard: no network from a test
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, existsSync, writeFileSync, statSync, rmSync, renameSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, isAbsolute, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { findRepoRoot } from "../dist/manifest.js";
import { pathInside } from "../dist/keyonly.js";

const CLI = fileURLToPath(new URL("../dist/index.js", import.meta.url));

const BUNDLE = {
  version: 1,
  generated_at: "2026-08-02T00:00:00Z",
  endpoint: {
    mcp_url: "https://proofmem.com/mcp",
    base_url: "https://proofmem.com",
    resource_metadata: "https://proofmem.com/.well-known/oauth-protected-resource",
  },
  tenant: { id: 7, slug: "acme" },
  mcp_json: { mcpServers: { proofmem: { type: "http", url: "https://proofmem.com/mcp" } } },
  routing: {
    providers_yaml: "providers:\n  openrouter:\n    status: enabled\n",
    profiles_yaml: "profiles:\n  normal:\n    write: \"\"\n",
    default_profile: "normal",
    source: "tenant",
  },
  auth: { preferred: "oauth", oauth_hosts: ["claude-code", "vscode"] },
};

/**
 * The expiry the stubs give a minted key: 90 days out, like the server's HARNESS_TOKEN_TTL_DAYS, in
 * the server's "YYYY-MM-DD HH:MM:SSZ" form. A fixed date would turn every doctor check red once the
 * calendar passed it.
 */
const MINT_EXPIRES = new Date(Math.floor(Date.now() / 1000) * 1000 + 90 * 24 * 60 * 60 * 1000);
const MINT_EXPIRES_SERVER = MINT_EXPIRES.toISOString().replace("T", " ").replace(/\.\d{3}Z$/, "Z");
const MINT_EXPIRES_ISO = MINT_EXPIRES.toISOString();

/** A stub that answers only the bootstrap endpoint, and only for the expected token. */
async function withServer(handler, fn) {
  const srv = createServer(handler);
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${srv.address().port}`;
  try {
    return await fn(url);
  } finally {
    srv.close();
  }
}

function bootstrapHandler(req, res) {
  if (!req.url.startsWith("/api/harness_bootstrap.php")) {
    res.writeHead(404).end("no");
    return;
  }
  if (req.headers.authorization !== "Bearer cmem_stub_token_for_tests") {
    res.writeHead(401).end("bad token");
    return;
  }
  const mint = new URL(req.url, "http://x").searchParams.get("mint_token") === "1";
  const body = mint
    ? {
        ...BUNDLE,
        token: { value: "cmem_minted_abcdef0123456789", label: "test", expires_at: MINT_EXPIRES_SERVER },
      }
    : BUNDLE;
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
}

/**
 * Like bootstrapHandler, but records every request's mint_token value -- for asserting that
 * --dry-run sends NONE at all, not merely that it discards whatever came back (Codex review,
 * 2026-08-26: the CLI used to send mint_token=1 during --dry-run --codex, minting a real,
 * non-expiring credential server-side before the dry-run/apply branch was ever consulted).
 */
function trackingBootstrapHandler(calls) {
  return (req, res) => {
    calls.push(new URL(req.url, "http://x").searchParams.get("mint_token"));
    bootstrapHandler(req, res);
  };
}

/**
 * A throwaway home for one CLI run. `--codex` and `--copilot` install skills under the user's
 * home (~/.agents/skills, ~/.copilot/skills), the hook key goes in $PROOFMEM_HOME (~/.proofmem),
 * and the doctor reads VS Code's user settings, so a test that let the real home through would
 * overwrite the developer's own skills or hook key. PROOFMEM_HOME is set too, so a value the
 * developer exported cannot point a test at a real folder. So are CODEX_HOME (an exported one sent
 * two of these tests' Codex writes into it), CLAUDE_CONFIG_DIR and the global git config.
 */
function isolatedHome() {
  const home = mkdtempSync(join(tmpdir(), "bnl-home-"));
  return {
    HOME: home,
    USERPROFILE: home,
    CODEX_HOME: join(home, ".codex"),
    COPILOT_HOME: join(home, ".copilot"),
    CLAUDE_CONFIG_DIR: join(home, ".claude"),
    PROOFMEM_HOME: join(home, ".proofmem"),
    APPDATA: join(home, "AppData", "Roaming"),
    XDG_CONFIG_HOME: join(home, ".config"),
    GIT_CONFIG_GLOBAL: join(home, ".gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
  };
}

/** Owner-only on this platform: no broad grant on Windows, mode 0600 elsewhere. */
function assertOwnerOnly(path, label) {
  if (process.platform === "win32") {
    const out = execFileSync("icacls", [path], { encoding: "utf8" });
    for (const broad of ["Everyone:(", "BUILTIN\\Users:(", "Authenticated Users:("]) {
      assert.ok(!out.includes(broad), `expected no ${broad} grant on ${label}`);
    }
  } else {
    assert.equal(statSync(path).mode & 0o777, 0o600, `${label} is 0600`);
  }
}

/** Run the CLI; `cwd` is the folder it starts in (default: this test process's own). */
function run(args, env = {}, cwd = undefined) {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [CLI, ...args],
      { env: { ...process.env, ...isolatedHome(), ...env }, cwd },
      (err, stdout, stderr) => resolve({ code: err?.code ?? 0, stdout, stderr })
    );
  });
}

/** Loaded with --import: the child CLI sees a terminal on stdin and stdout (fixtures/person-at-terminal.mjs). */
const PERSON_AT_TERMINAL = new URL("./fixtures/person-at-terminal.mjs", import.meta.url).href;

/**
 * Run the CLI as a person at a terminal who types `answer`. --egress-allowlist asks before it adds
 * anything (src/terminal.ts); `run` has no terminal, so there it refuses.
 */
function runAsPerson(args, env = {}, answer = "yes\n", cwd = undefined) {
  return new Promise((resolve) => {
    const child = execFile(
      process.execPath,
      ["--import", PERSON_AT_TERMINAL, CLI, ...args],
      { env: { ...process.env, ...isolatedHome(), ...env }, cwd },
      (err, stdout, stderr) => resolve({ code: err?.code ?? 0, stdout, stderr })
    );
    child.stdin.end(answer);
  });
}

function writeHealthyDoctorFixture(repoDir, codexHome, harnessHome) {
  writeFileSync(
    join(codexHome, "config.toml"),
    '# BEGIN @bluenotelogic/harness managed MCP\n' +
      '[mcp_servers.proofmem]\n' +
      'url = "https://proofmem.com/mcp"\n' +
      'bearer_token_env_var = "PROOFMEM_TOKEN"\n' +
      '# END @bluenotelogic/harness managed MCP\n',
    "utf8"
  );
  writeFileSync(join(codexHome, ".env"), "PROOFMEM_TOKEN=cmem_test_value_not_printed\n", "utf8");
  writeFileSync(join(harnessHome, ".harness-generation"), "caveau-harness-v2\n", "utf8");
  writeFileSync(
    join(repoDir, ".mcp.json"),
    JSON.stringify({ mcpServers: { proofmem: { type: "http", url: "https://proofmem.com/mcp" } } }),
    "utf8"
  );
}

test("doctor accepts an environment-only Codex install on Harness v2", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bnl-doctor-repo-"));
  const codexHome = mkdtempSync(join(tmpdir(), "bnl-doctor-codex-"));
  const harnessHome = mkdtempSync(join(tmpdir(), "bnl-doctor-harness-"));
  writeHealthyDoctorFixture(dir, codexHome, harnessHome);

  const r = await run(["doctor", "--dir", dir], { CODEX_HOME: codexHome, HARNESS_HOME: harnessHome });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /Installation is healthy/);
  assert.doesNotMatch(r.stdout + r.stderr, /cmem_test_value_not_printed/);
});

test("doctor passes a plain init: Codex and HARNESS_HOME are not set up, and are not failures", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bnl-doctor-repo-"));
  const codexHome = mkdtempSync(join(tmpdir(), "bnl-doctor-codex-"));
  // Codex is installed for other servers, but `init --codex` never ran.
  writeFileSync(join(codexHome, "config.toml"), '[mcp_servers.other]\nurl = "https://example.com/mcp"\n', "utf8");
  writeFileSync(
    join(dir, ".mcp.json"),
    JSON.stringify({ mcpServers: { proofmem: { type: "http", url: "https://proofmem.com/mcp" } } }),
    "utf8"
  );

  const r = await run(["doctor", "--dir", dir], { CODEX_HOME: codexHome, HARNESS_HOME: "" });
  assert.equal(r.code, 0, r.stderr);
  assert.doesNotMatch(r.stdout + r.stderr, /FAIL/);
  assert.match(r.stdout, /Codex config\s+not set up \(skipped\); run `init --codex` to add Codex/);
  assert.match(r.stdout, /credential\s+none needed/);
  assert.match(r.stdout, /HARNESS_HOME\s+not set \(optional\)/);
  assert.match(r.stdout, /repo config\s+ok/);
  assert.match(r.stdout, /Installation is healthy/);
});

test("doctor still fails a half-finished Codex setup it did not need to be told about", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bnl-doctor-repo-"));
  const codexHome = mkdtempSync(join(tmpdir(), "bnl-doctor-codex-"));
  const harnessHome = mkdtempSync(join(tmpdir(), "bnl-doctor-harness-"));
  writeHealthyDoctorFixture(dir, codexHome, harnessHome);
  writeFileSync(join(codexHome, ".env"), "OTHER=1\n", "utf8");

  const r = await run(["doctor", "--dir", dir], { CODEX_HOME: codexHome, HARNESS_HOME: "" });
  assert.notEqual(r.code, 0);
  assert.match(r.stdout, /credential\s+FAIL/);
  assert.match(r.stderr, /Codex owner credential store must define PROOFMEM_TOKEN/);
});

test("doctor recognises a 0.1.0 Codex block and asks for init --codex", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bnl-doctor-repo-"));
  const codexHome = mkdtempSync(join(tmpdir(), "bnl-doctor-codex-"));
  const harnessHome = mkdtempSync(join(tmpdir(), "bnl-doctor-harness-"));
  writeHealthyDoctorFixture(dir, codexHome, harnessHome);
  writeFileSync(
    join(codexHome, "config.toml"),
    '[mcp_servers.mem]\nurl = "https://mem.bnlgit.com/mcp"\nbearer_token_env_var = "BNL_MEMORY_MCP_TOKEN"\n',
    "utf8"
  );

  const r = await run(["doctor", "--dir", dir], { CODEX_HOME: codexHome, HARNESS_HOME: "" });
  assert.notEqual(r.code, 0);
  assert.match(r.stdout, /Codex config\s+FAIL/);
  assert.match(r.stderr, /exactly one installer-managed MCP block \(run `init --codex`\)/);
});

test("doctor names a stray managed-block marker instead of sending the user to init --codex", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bnl-doctor-repo-"));
  const codexHome = mkdtempSync(join(tmpdir(), "bnl-doctor-codex-"));
  const harnessHome = mkdtempSync(join(tmpdir(), "bnl-doctor-harness-"));
  writeHealthyDoctorFixture(dir, codexHome, harnessHome);
  // What a real machine had: the block's tables gone, its END comment left behind.
  writeFileSync(join(codexHome, "config.toml"), '[tui]\nx = true\n# END @bluenotelogic/harness managed MCP\n', "utf8");

  const r = await run(["doctor", "--dir", dir], { CODEX_HOME: codexHome, HARNESS_HOME: "" });
  assert.notEqual(r.code, 0);
  assert.match(r.stdout, /Codex config\s+FAIL/);
  assert.match(r.stderr, /0 BEGIN and 1 END @bluenotelogic\/harness marker\(s\); delete the stray marker line/);
  assert.doesNotMatch(r.stderr, /exactly one installer-managed MCP block/);
});

test("doctor --codex checks Codex even when nothing is set up", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bnl-doctor-repo-"));
  const codexHome = mkdtempSync(join(tmpdir(), "bnl-doctor-codex-"));
  writeFileSync(
    join(dir, ".mcp.json"),
    JSON.stringify({ mcpServers: { proofmem: { type: "http", url: "https://proofmem.com/mcp" } } }),
    "utf8"
  );

  const r = await run(["doctor", "--codex", "--dir", dir], { CODEX_HOME: codexHome, HARNESS_HOME: "" });
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /missing Codex config/);
});

test("doctor fails a repo that init never configured", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bnl-doctor-repo-"));
  const codexHome = mkdtempSync(join(tmpdir(), "bnl-doctor-codex-"));

  const missing = await run(["doctor", "--dir", dir], { CODEX_HOME: codexHome, HARNESS_HOME: "" });
  assert.notEqual(missing.code, 0);
  assert.match(missing.stdout, /repo config\s+FAIL/);
  assert.match(missing.stderr, /\.mcp\.json is missing; run `init` in this repo/);

  writeFileSync(join(dir, ".mcp.json"), JSON.stringify({ mcpServers: {} }), "utf8");
  const empty = await run(["doctor", "--dir", dir], { CODEX_HOME: codexHome, HARNESS_HOME: "" });
  assert.notEqual(empty.code, 0);
  assert.match(empty.stderr, /has no HTTP MCP server/);
});

test("doctor fails closed for an archived or unidentified HARNESS_HOME", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bnl-doctor-repo-"));
  const codexHome = mkdtempSync(join(tmpdir(), "bnl-doctor-codex-"));
  const harnessHome = mkdtempSync(join(tmpdir(), "bnl-doctor-harness-"));
  writeHealthyDoctorFixture(dir, codexHome, harnessHome);
  writeFileSync(join(harnessHome, ".harness-generation"), "caveau-harness-v1\n", "utf8");

  const r = await run(["doctor", "--dir", dir], { CODEX_HOME: codexHome, HARNESS_HOME: harnessHome });
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /HARNESS_HOME must point at caveau-harness-v2/);
});

test("doctor detects but never echoes a literal bearer in Codex config", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bnl-doctor-repo-"));
  const codexHome = mkdtempSync(join(tmpdir(), "bnl-doctor-codex-"));
  const harnessHome = mkdtempSync(join(tmpdir(), "bnl-doctor-harness-"));
  writeHealthyDoctorFixture(dir, codexHome, harnessHome);
  const literal = "cmem_literal_secret_123456789";
  writeFileSync(
    join(codexHome, "config.toml"),
    readFileSync(join(codexHome, "config.toml"), "utf8") + `headers = { Authorization = "Bearer ${literal}" }\n`,
    "utf8"
  );

  const r = await run(["doctor", "--dir", dir], { CODEX_HOME: codexHome, HARNESS_HOME: harnessHome });
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /literal bearer credential/);
  assert.doesNotMatch(r.stdout + r.stderr, new RegExp(literal));
});

test("init refuses routing writes into a harness without the v2 marker before contacting a server", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bnl-init-repo-"));
  const harnessHome = mkdtempSync(join(tmpdir(), "bnl-init-harness-"));
  const r = await run(["init", "--token", "cmem_unused", "--dir", dir, "--harness-home", harnessHome]);
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /HARNESS_HOME must identify caveau-harness-v2/);
  assert.equal(existsSync(join(dir, ".mcp.json")), false);
});

test("--dry-run reports the change and writes nothing", async () => {
  await withServer(bootstrapHandler, async (url) => {
    const dir = mkdtempSync(join(tmpdir(), "bnl-cli-"));
    const r = await run([
      "init", "--url", url, "--token", "cmem_stub_token_for_tests", "--dir", dir, "--dry-run",
    ]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /acme/, "tenant slug is reported");
    assert.match(r.stdout, /create .*\.mcp\.json/);
    assert.match(r.stdout, /nothing was written/);
    assert.equal(existsSync(join(dir, ".mcp.json")), false);
  });
});

test("a real run writes a TOKENLESS .mcp.json", async () => {
  await withServer(bootstrapHandler, async (url) => {
    const dir = mkdtempSync(join(tmpdir(), "bnl-cli-"));
    const r = await run(["init", "--url", url, "--token", "cmem_stub_token_for_tests", "--dir", dir]);
    assert.equal(r.code, 0, r.stderr);

    const written = readFileSync(join(dir, ".mcp.json"), "utf8");
    assert.deepEqual(JSON.parse(written), {
      mcpServers: { proofmem: { type: "http", url: "https://proofmem.com/mcp" } },
    });
    assert.doesNotMatch(written, /cmem_|Bearer|Authorization/, "no credential in a repo file");
  });
});

test("an existing unrelated server in the target repo survives a real run", async () => {
  await withServer(bootstrapHandler, async (url) => {
    const dir = mkdtempSync(join(tmpdir(), "bnl-cli-"));
    writeFileSync(
      join(dir, ".mcp.json"),
      JSON.stringify({ mcpServers: { "hermes-bridge": { command: "node" } } }, null, 2),
      "utf8"
    );
    await run(["init", "--url", url, "--token", "cmem_stub_token_for_tests", "--dir", dir]);

    const after = JSON.parse(readFileSync(join(dir, ".mcp.json"), "utf8"));
    assert.deepEqual(after.mcpServers["hermes-bridge"], { command: "node" });
    assert.ok(after.mcpServers.proofmem);
  });
});

test("--harness-home materializes the hosted routing", async () => {
  await withServer(bootstrapHandler, async (url) => {
    const dir = mkdtempSync(join(tmpdir(), "bnl-cli-"));
    const home = mkdtempSync(join(tmpdir(), "bnl-home-"));
    writeFileSync(join(home, ".harness-generation"), "caveau-harness-v2\n", "utf8");
    const r = await run([
      "init", "--url", url, "--token", "cmem_stub_token_for_tests", "--dir", dir,
      "--harness-home", home,
    ]);
    assert.equal(r.code, 0, r.stderr);
    const providers = readFileSync(join(home, "state", "routing", "providers.server.yaml"), "utf8");
    const profiles = readFileSync(join(home, "state", "routing", "profiles.server.yaml"), "utf8");
    assert.match(providers, /^providers:$/m);
    assert.match(profiles, /^profiles:$/m);
  });
});

/**
 * One Antigravity install's folders, plus the home every run in a test shares: the hook key lives
 * in $PROOFMEM_HOME, so an install, its rerun and its doctor must all see the same home.
 */
function antigravityFixture() {
  const dir = mkdtempSync(join(tmpdir(), "proofmem-ag-repo-"));
  const configHome = mkdtempSync(join(tmpdir(), "proofmem-ag-config-"));
  const harnessHome = mkdtempSync(join(tmpdir(), "proofmem-ag-harness-"));
  const codexHome = mkdtempSync(join(tmpdir(), "proofmem-ag-codex-"));
  writeFileSync(join(harnessHome, ".harness-generation"), "caveau-harness-v2\n", "utf8");
  const env = { ...isolatedHome(), CODEX_HOME: codexHome };
  return { dir, configHome, harnessHome, codexHome, env, hookKey: join(env.PROOFMEM_HOME, "hook-token") };
}

test("--antigravity requires a real Harness v2 home before contacting the server", async () => {
  const fixture = antigravityFixture();
  const r = await run([
    "init", "--url", "http://127.0.0.1:1", "--token", "cmem_unused",
    "--dir", fixture.dir, "--antigravity", "--antigravity-home", fixture.configHome,
  ], { HARNESS_HOME: "" });
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /--antigravity requires --harness-home/);
  assert.equal(existsSync(join(fixture.dir, ".mcp.json")), false);
});

test("--dry-run --antigravity mints nothing, previews redacted files, and writes nothing", async () => {
  const calls = [];
  await withServer(trackingBootstrapHandler(calls), async (url) => {
    const fixture = antigravityFixture();
    const r = await run([
      "init", "--url", url, "--token", "cmem_stub_token_for_tests", "--dir", fixture.dir,
      "--antigravity", "--antigravity-home", fixture.configHome,
      "--harness-home", fixture.harnessHome, "--dry-run",
    ], fixture.env);
    assert.equal(r.code, 0, r.stderr);
    assert.ok(calls.every((value) => value !== "1"), "dry-run must not mint a hook credential");
    assert.match(r.stdout, /plugins[\\/]proofmem[\\/]mcp_config\.json/);
    assert.match(r.stdout, /hook-token/);
    assert.match(r.stdout, /redacted/i);
    assert.doesNotMatch(r.stdout, /minted on --apply/i);
    assert.equal(existsSync(join(fixture.configHome, "plugins", "proofmem")), false);
    assert.equal(existsSync(join(fixture.codexHome, ".env")), false);
    assert.equal(existsSync(fixture.env.PROOFMEM_HOME), false, "no hook key is written");
  });
});

test("--antigravity installs a tokenless native OAuth plugin and the shared owner-only hook key", async () => {
  await withServer(bootstrapHandler, async (url) => {
    const fixture = antigravityFixture();
    const otherPlugin = join(fixture.configHome, "plugins", "unrelated");
    mkdirSync(otherPlugin, { recursive: true });
    writeFileSync(join(otherPlugin, "plugin.json"), '{"name":"unrelated"}\n', "utf8");

    const args = [
      "init", "--url", url, "--token", "cmem_stub_token_for_tests", "--dir", fixture.dir,
      "--antigravity", "--antigravity-home", fixture.configHome,
      "--harness-home", fixture.harnessHome,
    ];
    const first = await run(args, fixture.env);
    assert.equal(first.code, 0, first.stderr);

    const pluginRoot = join(fixture.configHome, "plugins", "proofmem");
    const mcpRaw = readFileSync(join(pluginRoot, "mcp_config.json"), "utf8");
    const mcp = JSON.parse(mcpRaw);
    const server = mcp.mcpServers.proofmem;
    assert.equal(server.serverUrl, "https://proofmem.com/mcp");
    assert.ok(server.enabledTools.includes("bootstrap"));
    assert.ok(server.enabledTools.includes("context"));
    assert.ok(!server.enabledTools.some((name) => name.startsWith("secret_")));
    // graph:write is not in any minted ProofMEM token's scopes, so these could only ever fail.
    assert.ok(!server.enabledTools.includes("graph_entity_upsert"));
    assert.ok(!server.enabledTools.includes("graph_edge_upsert"));
    assert.ok(server.enabledTools.includes("graph_neighbors"));
    assert.equal(server.enabledTools.length, 32);
    for (const forbidden of ["command", "args", "headers", "oauth", "env"]) {
      assert.ok(!Object.hasOwn(server, forbidden), `native MCP config must not contain ${forbidden}`);
    }
    assert.doesNotMatch(mcpRaw, /cmem_|Bearer|Authorization/);

    const hooksRaw = readFileSync(join(pluginRoot, "hooks.json"), "utf8");
    assert.match(hooksRaw, /node \.\/scripts\/antigravity-hook\.mjs session-start/);
    assert.doesNotMatch(hooksRaw, /node \\"\.\/scripts\/antigravity-hook\.mjs/);
    const adapterRaw = readFileSync(join(pluginRoot, "scripts", "antigravity-hook.mjs"), "utf8");
    assert.doesNotMatch(adapterRaw, /\.claude[\\/].*hook-token|wamp64/i);
    // The credential handling lives in the shared hook core, installed beside the adapter.
    const coreRaw = readFileSync(join(pluginRoot, "scripts", "hook-core.mjs"), "utf8");
    assert.doesNotMatch(coreRaw, /\.claude[\\/].*hook-token|wamp64/i);
    assert.match(coreRaw, /CAVEAUMEM_API_TOKEN/);
    // The shared hook core and bash resolver install as the real files, never the source-tree
    // re-export stand-ins, and every relative import of an installed script is installed beside it.
    for (const shared of ["hook-core.mjs", "resolve-bash.mjs", "egress-guard.mjs"]) {
      assert.equal(readFileSync(join(pluginRoot, "scripts", shared), "utf8"),
        readFileSync(new URL(`../assets/shared/${shared}`, import.meta.url), "utf8"), `${shared} is the shared file`);
    }
    for (const name of readdirSync(join(pluginRoot, "scripts"))) {
      const text = readFileSync(join(pluginRoot, "scripts", name), "utf8");
      assert.doesNotMatch(text, /\.\.\/\.\.\/shared\//, `${name} is not a source-tree stand-in`);
      for (const [, spec] of text.matchAll(/from\s+"(\.\/[^"]+)"/g)) {
        assert.ok(existsSync(join(pluginRoot, "scripts", spec)), `${name} imports ${spec}, which is installed`);
      }
    }
    const installed = await import(pathToFileURL(join(pluginRoot, "scripts", "antigravity-hook.mjs")).href);
    assert.equal(typeof installed.handleHook, "function", "the installed adapter loads from the plugin folder alone");

    const local = JSON.parse(readFileSync(join(pluginRoot, "harness-home.json"), "utf8"));
    assert.equal(local.harnessHome, fixture.harnessHome);
    assert.equal(local.memoryApiUrl, "https://proofmem.com/api");
    assert.equal(local.hookTokenFile, fixture.hookKey, "the hooks read the shared hook key");
    assert.doesNotMatch(JSON.stringify(local), /cmem_/);
    assert.equal(local.verifyGate, false, "the workspace verify gate is opt-in");
    assert.equal(local.hookTokenExpiresAt, undefined, "the expiry is recorded once, beside the key");
    assert.equal(JSON.parse(readFileSync(`${fixture.hookKey}.json`, "utf8")).expiresAt, MINT_EXPIRES_ISO);
    assert.match(first.stdout, /verify gate is off; pass --verify-gate/);

    assert.match(readFileSync(fixture.hookKey, "utf8"), /^cmem_minted_[A-Za-z0-9_]+\n$/);
    assertOwnerOnly(fixture.hookKey, "the hook key");
    assert.equal(existsSync(join(fixture.configHome, "proofmem")), false, "no per-plugin key store, as 0.2.x had");

    assert.equal(existsSync(join(fixture.codexHome, ".env")), false,
      "Antigravity-only install must not create a Codex credential store");
    assert.equal(readFileSync(join(otherPlugin, "plugin.json"), "utf8"), '{"name":"unrelated"}\n');

    const before = readFileSync(join(pluginRoot, "mcp_config.json"), "utf8");
    const second = await run(args, fixture.env);
    assert.equal(second.code, 0, second.stderr);
    assert.equal(readFileSync(join(pluginRoot, "mcp_config.json"), "utf8"), before);

    const doctor = await run([
      "doctor", "--dir", fixture.dir, "--antigravity",
      "--antigravity-home", fixture.configHome, "--harness-home", fixture.harnessHome,
    ], fixture.env);
    assert.equal(doctor.code, 0, doctor.stderr);
    assert.match(doctor.stdout, /Antigravity\s+ok/);
    assert.doesNotMatch(doctor.stdout + doctor.stderr, /cmem_minted/);
  });
});

test("--antigravity refuses an unowned proofmem directory before minting", async () => {
  const fixture = antigravityFixture();
  const pluginRoot = join(fixture.configHome, "plugins", "proofmem");
  mkdirSync(pluginRoot, { recursive: true });
  writeFileSync(join(pluginRoot, "notes.txt"), "not an installed ProofMEM plugin\n", "utf8");
  const r = await run([
    "init", "--url", "http://127.0.0.1:1", "--token", "cmem_unused", "--dir", fixture.dir,
    "--antigravity", "--antigravity-home", fixture.configHome,
    "--harness-home", fixture.harnessHome,
  ]);
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /refusing to replace.*no ProofMEM plugin manifest/);
  assert.equal(existsSync(join(fixture.dir, ".mcp.json")), false);
});

test("--mint-token keeps the credential OUT of the repo and in the env file", async () => {
  await withServer(bootstrapHandler, async (url) => {
    const dir = mkdtempSync(join(tmpdir(), "bnl-cli-"));
    const codexHome = mkdtempSync(join(tmpdir(), "bnl-codex-"));
    // --claude: the repo file is written too, so the test can check the token never reaches it.
    const r = await run(
      ["init", "--url", url, "--token", "cmem_stub_token_for_tests", "--dir", dir, "--codex", "--mint-token", "--claude"],
      { CODEX_HOME: codexHome }
    );
    assert.equal(r.code, 0, r.stderr);

    const repoFile = readFileSync(join(dir, ".mcp.json"), "utf8");
    assert.doesNotMatch(repoFile, /cmem_minted/, "the minted token must never reach the repo");

    assert.match(readFileSync(join(codexHome, ".env"), "utf8"), /PROOFMEM_TOKEN=cmem_minted/);
    const toml = readFileSync(join(codexHome, "config.toml"), "utf8");
    assert.match(toml, /\[mcp_servers\.proofmem\]/);
    assert.doesNotMatch(toml, /cmem_minted/, "config.toml references the env var, not the value");
  });
});

test("--mint-token keeps the credential OUT of .claude/settings.local.json too", async () => {
  await withServer(bootstrapHandler, async (url) => {
    const dir = mkdtempSync(join(tmpdir(), "bnl-cli-"));
    const codexHome = mkdtempSync(join(tmpdir(), "bnl-codex-"));
    await run(
      ["init", "--url", url, "--token", "cmem_stub_token_for_tests", "--dir", dir, "--codex", "--mint-token", "--claude"],
      { CODEX_HOME: codexHome }
    );
    assert.equal(
      existsSync(join(dir, ".claude", "settings.local.json")),
      false,
      "no bearer token belongs in a repo tree, not even in the target repo's own settings.local.json"
    );
  });
});

/**
 * 0.3.0: Codex signs in with OAuth (`codex mcp login`, measured against proofmem.com's DCR on
 * 2026-11-14), so plain --codex must mint nothing and write no credential anywhere. Before 0.3.0
 * --codex implied --mint-token and left a long-lived token in ~/.codex/.env on every machine.
 */
test("--codex alone signs Codex in with OAuth: no mint request, no env file, no credential reference", async () => {
  const calls = [];
  await withServer(trackingBootstrapHandler(calls), async (url) => {
    const dir = mkdtempSync(join(tmpdir(), "bnl-cli-"));
    const codexHome = mkdtempSync(join(tmpdir(), "bnl-codex-"));
    const r = await run(
      ["init", "--url", url, "--token", "cmem_stub_token_for_tests", "--dir", dir, "--codex"],
      { CODEX_HOME: codexHome }
    );
    assert.equal(r.code, 0, r.stderr);
    assert.ok(calls.length > 0 && calls.every((v) => v !== "1"), `--codex alone must mint nothing, saw: ${JSON.stringify(calls)}`);
    assert.equal(existsSync(join(codexHome, ".env")), false, "an OAuth install writes no credential file");
    const toml = readFileSync(join(codexHome, "config.toml"), "utf8");
    assert.match(toml, /\[mcp_servers\.proofmem\]\nurl = "https:\/\/proofmem\.com\/mcp"/);
    assert.doesNotMatch(toml, /bearer_token_env_var/);
    assert.match(r.stdout, /Sign Codex in once: codex mcp login proofmem/);

    const doctor = await run(["doctor", "--dir", dir], { CODEX_HOME: codexHome, HARNESS_HOME: "" });
    assert.equal(doctor.code, 0, doctor.stdout + doctor.stderr);
    assert.match(doctor.stdout, /Codex config\s+ok/);
    assert.match(doctor.stdout, /credential\s+none needed \(Codex signs in with OAuth: codex mcp login proofmem\)/);
  });
});

test("--codex --antigravity mints only the hook credential; Codex itself signs in with OAuth", async () => {
  let mints = 0;
  const handler = (req, res) => {
    const mint = new URL(req.url, "http://x").searchParams.get("mint_token") === "1";
    if (!mint || req.headers.authorization !== "Bearer cmem_stub_token_for_tests") {
      bootstrapHandler(req, res);
      return;
    }
    mints += 1;
    const token = { value: `cmem_minted_${mints}_abcdef0123456789`, label: "t", expires_at: MINT_EXPIRES_SERVER };
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ...BUNDLE, token }));
  };
  await withServer(handler, async (url) => {
    const fixture = antigravityFixture();
    const r = await run([
      "init", "--url", url, "--token", "cmem_stub_token_for_tests", "--dir", fixture.dir, "--codex",
      "--antigravity", "--antigravity-home", fixture.configHome, "--harness-home", fixture.harnessHome,
    ], fixture.env);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(mints, 1, "only the hooks need a key");
    assert.equal(existsSync(join(fixture.codexHome, ".env")), false);
    assert.doesNotMatch(readFileSync(join(fixture.codexHome, "config.toml"), "utf8"), /bearer_token_env_var/);
    assert.match(readFileSync(fixture.hookKey, "utf8"), /^cmem_minted_1_/);
  });
});

test("doctor warns about a 0.2.x Codex block whose approvals name tools ProofMEM does not serve", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bnl-doctor-repo-"));
  const codexHome = mkdtempSync(join(tmpdir(), "bnl-doctor-codex-"));
  const harnessHome = mkdtempSync(join(tmpdir(), "bnl-doctor-harness-"));
  writeHealthyDoctorFixture(dir, codexHome, harnessHome);
  writeFileSync(
    join(codexHome, "config.toml"),
    '# BEGIN @bluenotelogic/harness managed MCP\n[mcp_servers.proofmem]\nurl = "https://proofmem.com/mcp"\n' +
      'bearer_token_env_var = "PROOFMEM_TOKEN"\ndefault_tools_approval_mode = "prompt"\n\n' +
      '[mcp_servers.proofmem.tools.memory_bootstrap]\napproval_mode = "approve"\n\n' +
      '[mcp_servers.proofmem.tools.context]\napproval_mode = "approve"\n\n' +
      '[mcp_servers.proofmem.tools.harness_run_start]\napproval_mode = "approve"\n' +
      '# END @bluenotelogic/harness managed MCP\n',
    "utf8"
  );
  const r = await run(["doctor", "--dir", dir], { CODEX_HOME: codexHome, HARNESS_HOME: harnessHome });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(
    r.stdout,
    /WARN Codex config pre-approves 2 tool\(s\) ProofMEM does not serve \(memory_bootstrap, harness_run_start\), left by an older install; rerun `init --codex`/
  );
});

test("init --copilot writes a tokenless Copilot server and the skills, mints nothing, and the doctor passes", async () => {
  const calls = [];
  await withServer(trackingBootstrapHandler(calls), async (url) => {
    const dir = mkdtempSync(join(tmpdir(), "bnl-cli-"));
    const env = isolatedHome();
    const r = await run(["init", "--url", url, "--token", "cmem_stub_token_for_tests", "--dir", dir, "--copilot"], env);
    assert.equal(r.code, 0, r.stderr);
    assert.ok(calls.length > 0 && calls.every((v) => v !== "1"), `--copilot must mint nothing, saw ${JSON.stringify(calls)}`);
    const cfg = JSON.parse(readFileSync(join(env.COPILOT_HOME, "mcp-config.json"), "utf8"));
    assert.equal(cfg.mcpServers.proofmem.url, "https://proofmem.com/mcp");
    assert.doesNotMatch(JSON.stringify(cfg), /cmem_|Bearer|headers/);
    for (const skill of ["proofmem-memory", "proofgit-search", "proofgit-steward", "proofgit-workflow"]) {
      assert.ok(existsSync(join(env.COPILOT_HOME, "skills", skill, "SKILL.md")), `${skill} installed for Copilot`);
    }
    assert.equal(existsSync(join(env.HOME, ".agents")), false, "--copilot installs Copilot's own copy only; nothing goes to Codex's ~/.agents/skills");
    // Copilot starts MCP servers inside a chat, and the sign-in starts with its first message
    // (VS Code 1.148, measured 2026-12-02), so the message says to send one.
    assert.match(r.stdout, /start a Copilot chat in Agent mode \(Ask mode\s+offers no MCP tools\) and send a message:\s+Copilot starts 'proofmem' for that chat and VS Code asks to authenticate\. Choose Allow/);
    assert.doesNotMatch(r.stdout, /choose Start/);
    // Copilot reads instruction files only when it starts (measured 2026-12-02): a full restart, not a reload.
    assert.match(r.stdout, /Quit VS Code completely and start it again: Copilot reads its instructions only when it starts,\s+and Developer: Reload Window is not enough\./);
    assert.ok(existsSync(join(env.COPILOT_HOME, "instructions", "proofmem.instructions.md")), "the instructions file comes with --copilot, hooks or not");
    assert.equal(existsSync(join(env.COPILOT_HOME, "hooks")), false, "no hooks without --hooks");
    assert.equal(existsSync(env.PROOFMEM_HOME), false, "and no hook key");

    const doctor = await run(["doctor", "--copilot", "--dir", dir], { ...env, HARNESS_HOME: "" });
    assert.equal(doctor.code, 0, doctor.stdout + doctor.stderr);
    assert.match(doctor.stdout, /Copilot\s+ok/);
    assert.match(doctor.stdout, /\n {2}instructions {2}ok\n/);
    assert.doesNotMatch(doctor.stdout, /WARN Copilot skills not installed/);
  });
});

test("init --copilot leaves a proofmem.instructions.md it did not write alone, says so, and the doctor names it", async () => {
  await withServer(trackingBootstrapHandler([]), async (url) => {
    const dir = mkdtempSync(join(tmpdir(), "bnl-cli-"));
    const env = isolatedHome();
    const mine = join(env.COPILOT_HOME, "instructions", "proofmem.instructions.md");
    mkdirSync(join(mine, ".."), { recursive: true });
    writeFileSync(mine, "# my own ProofMEM rules\n");
    const r = await run(["init", "--url", url, "--token", "cmem_stub_token_for_tests", "--dir", dir, "--copilot"], env);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(readFileSync(mine, "utf8"), "# my own ProofMEM rules\n", "the user's file is byte for byte unchanged");
    assert.match(r.stdout, /was left alone \(see SKIP above\), so Copilot gets no ProofMEM usage guidance/);
    const doctor = await run(["doctor", "--copilot", "--dir", dir], { ...env, HARNESS_HOME: "" });
    assert.equal(doctor.code, 0, doctor.stdout + doctor.stderr);
    assert.match(doctor.stdout, /\n {2}instructions {2}not ours \(left alone\)\n/);
    assert.match(doctor.stdout, /WARN Copilot instructions .*is not ours \(no managed marker\): left alone/);
  });
});

// `resolve("")` is the current folder: an empty COPILOT_HOME made `init --copilot` write its config,
// skills and hooks wherever it was started, and an empty ANTIGRAVITY_CONFIG_HOME did the same with
// the plugin. Both count as unset now, as CODEX_HOME already did.
test("an empty COPILOT_HOME or ANTIGRAVITY_CONFIG_HOME installs under the home folder, never the current one", async () => {
  await withServer(bootstrapHandler, async (url) => {
    const dir = mkdtempSync(join(tmpdir(), "bnl-cli-"));
    const cwd = mkdtempSync(join(tmpdir(), "bnl-cwd-"));
    const env = { ...isolatedHome(), COPILOT_HOME: "" };
    const r = await run(["init", "--url", url, "--token", "cmem_stub_token_for_tests", "--dir", dir, "--copilot", "--hooks"], env, cwd);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(readdirSync(cwd), [], "nothing lands in the folder the install started in");
    assert.ok(existsSync(join(env.HOME, ".copilot", "mcp-config.json")), "the config is under ~/.copilot");
    assert.ok(existsSync(join(env.HOME, ".copilot", "hooks", "proofmem.json")), "and so are the hooks");

    const fixture = antigravityFixture();
    const agCwd = mkdtempSync(join(tmpdir(), "bnl-cwd-"));
    const ag = await run([
      "init", "--url", url, "--token", "cmem_stub_token_for_tests", "--dir", fixture.dir,
      "--antigravity", "--harness-home", fixture.harnessHome,
    ], { ...fixture.env, ANTIGRAVITY_CONFIG_HOME: " " }, agCwd);
    assert.equal(ag.code, 0, ag.stderr);
    assert.deepEqual(readdirSync(agCwd), [], "nothing lands in the folder the install started in");
    assert.ok(existsSync(join(fixture.env.USERPROFILE, ".gemini", "config", "plugins", "proofmem", "plugin.json")));
  });
});

test("init --codex installs the skills into ~/.agents/skills, where Codex reads them", async () => {
  await withServer(bootstrapHandler, async (url) => {
    const dir = mkdtempSync(join(tmpdir(), "bnl-cli-"));
    const env = { ...isolatedHome(), CODEX_HOME: mkdtempSync(join(tmpdir(), "bnl-codex-")) };
    const r = await run(["init", "--url", url, "--token", "cmem_stub_token_for_tests", "--dir", dir, "--codex"], env);
    assert.equal(r.code, 0, r.stderr);
    for (const skill of ["proofmem-memory", "proofgit-search", "proofgit-steward", "proofgit-workflow"]) {
      assert.ok(existsSync(join(env.HOME, ".agents", "skills", skill, "SKILL.md")), `${skill} installed for Codex`);
    }
    assert.equal(existsSync(join(env.COPILOT_HOME, "skills")), false, "--codex does not touch Copilot");
    const none = await run(["init", "--url", url, "--token", "cmem_stub_token_for_tests", "--dir", dir, "--codex", "--no-skills"], {
      ...isolatedHome(),
      CODEX_HOME: env.CODEX_HOME,
    });
    assert.equal(none.code, 0, none.stderr);
    assert.doesNotMatch(none.stdout, /Skills: /);
  });
});

test("init --copilot refuses someone else's same-named skill BEFORE signing in", async () => {
  const calls = [];
  await withServer(trackingBootstrapHandler(calls), async (url) => {
    const dir = mkdtempSync(join(tmpdir(), "bnl-cli-"));
    const env = isolatedHome();
    mkdirSync(join(env.COPILOT_HOME, "skills", "proofmem-memory"), { recursive: true });
    writeFileSync(join(env.COPILOT_HOME, "skills", "proofmem-memory", "SKILL.md"), "mine\n");
    const r = await run(["init", "--url", url, "--token", "cmem_stub_token_for_tests", "--dir", dir, "--copilot"], env);
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /refusing to replace .*proofmem-memory/);
    assert.deepEqual(calls, [], "no request reaches the server, so nothing is minted or fetched");
    assert.equal(existsSync(join(dir, ".mcp.json")), false, "nothing was written");
    assert.equal(readFileSync(join(env.COPILOT_HOME, "skills", "proofmem-memory", "SKILL.md"), "utf8"), "mine\n");
  });
});

test("doctor --copilot warns about the repo's Claude hooks and VS Code auto-approve, without failing", async () => {
  await withServer(bootstrapHandler, async (url) => {
    const dir = mkdtempSync(join(tmpdir(), "bnl-cli-"));
    const env = isolatedHome();
    const install = await run(["init", "--url", url, "--token", "cmem_stub_token_for_tests", "--dir", dir, "--copilot"], env);
    assert.equal(install.code, 0, install.stderr);
    mkdirSync(join(dir, ".claude"));
    writeFileSync(join(dir, ".claude", "settings.json"), JSON.stringify({ hooks: { PreToolUse: [] } }));
    // The doctor reads VS Code's user settings from the platform's own location.
    const settings = process.platform === "win32"
      ? join(env.APPDATA, "Code", "User", "settings.json")
      : process.platform === "darwin"
        ? join(env.HOME, "Library", "Application Support", "Code", "User", "settings.json")
        : join(env.XDG_CONFIG_HOME, "Code", "User", "settings.json");
    mkdirSync(join(settings, ".."), { recursive: true });
    writeFileSync(settings, '{ "chat.tools.global.autoApprove": true }');
    const doctor = await run(["doctor", "--copilot", "--dir", dir], { ...env, HARNESS_HOME: "" });
    assert.equal(doctor.code, 0, doctor.stdout + doctor.stderr);
    assert.match(doctor.stdout, /WARN .*Claude Code hooks: Copilot runs them too/);
    assert.match(doctor.stdout, /WARN .*autoApprove": true lets Copilot run every terminal command/);
  });
});

/** Where the doctor reads VS Code's user settings, inside one isolated home. */
function vscodeSettingsIn(env) {
  return process.platform === "win32"
    ? join(env.APPDATA, "Code", "User", "settings.json")
    : process.platform === "darwin"
      ? join(env.HOME, "Library", "Application Support", "Code", "User", "settings.json")
      : join(env.XDG_CONFIG_HOME, "Code", "User", "settings.json");
}

test("doctor --copilot shows the door's verdict, fails an invalid door, and warns about tools drift, other hooks and Copilot Memory", async () => {
  await withServer(bootstrapHandler, async (url) => {
    const dir = mkdtempSync(join(tmpdir(), "bnl-cli-"));
    const slug = basename(dir);
    const env = { ...isolatedHome(), HARNESS_HOME: "" };
    const install = await run(["init", "--url", url, "--token", "cmem_stub_token_for_tests", "--dir", dir, "--copilot", "--hooks"], env);
    assert.equal(install.code, 0, install.stderr);
    const doctor = () => run(["doctor", "--copilot", "--dir", dir], env);

    // A fresh install: every repository gets memory, and the tools list and the instructions file
    // are the installed ones.
    const fresh = await doctor();
    assert.equal(fresh.code, 0, fresh.stdout + fresh.stderr);
    assert.match(fresh.stdout, new RegExp(`door\\s+${slug} uses ProofMEM \\(all, default\\)\\n`));
    assert.doesNotMatch(fresh.stdout, /tools list|no "tools" list|also registers/);
    assert.match(fresh.stdout, /\n {2}instructions {2}ok\n/, "init --copilot wrote the instructions file");
    // Copilot Memory is a GitHub account setting the doctor cannot read: advice, never a warning.
    assert.match(fresh.stdout, /\n {2}memory {8}Copilot Memory is GitHub's own memory.*"Don't use memories".*\/memory off/);
    assert.doesNotMatch(fresh.stdout, /WARN Copilot Memory/);
    // VS Code's setting does not turn it off in Copilot's agent (measured 2026-11-29, VS Code 1.148),
    // so it does not silence the advice; and the doctor never edits the settings file.
    const settings = vscodeSettingsIn(env);
    mkdirSync(join(settings, ".."), { recursive: true });
    writeFileSync(settings, '{\n  "chat.copilot.memory.enabled": false\n}\n');
    assert.match((await doctor()).stdout, /memory {8}Copilot Memory is GitHub's own memory/);
    assert.equal(readFileSync(settings, "utf8"), '{\n  "chat.copilot.memory.enabled": false\n}\n', "the doctor never edits it");

    // A pilot door that leaves this repository out says why the hooks add nothing here.
    const doorFile = join(env.PROOFMEM_HOME, "door.json");
    writeFileSync(doorFile, JSON.stringify({ version: 1, mode: "pilot", repos: ["other"] }));
    const pilot = await doctor();
    assert.equal(pilot.code, 0, pilot.stdout + pilot.stderr);
    assert.match(pilot.stdout, new RegExp(`door\\s+${slug} is not in the pilot list \\(door\\.json\\); the memory hooks add nothing in this repository`));
    // An invalid door turns them off everywhere: a failure, as door.mjs has always promised.
    writeFileSync(doorFile, "{ not json");
    const invalid = await doctor();
    assert.notEqual(invalid.code, 0);
    assert.match(invalid.stdout, /door\s+FAIL/);
    assert.match(invalid.stderr, /Door: .*door\.json is not a valid door, so the memory hooks add nothing in any repository; fix it/);
    rmSync(doorFile);

    // A hand-edited tools list, and another hooks file on a context event: warnings, not failures.
    const cfgPath = join(env.COPILOT_HOME, "mcp-config.json");
    const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
    cfg.mcpServers.proofmem.tools = cfg.mcpServers.proofmem.tools.filter((t) => t !== "context");
    writeFileSync(cfgPath, JSON.stringify(cfg));
    writeFileSync(join(env.COPILOT_HOME, "hooks", "other.json"),
      JSON.stringify({ version: 1, hooks: { userPromptSubmitted: [{ type: "command", bash: "node other-memory.mjs" }] } }));
    const drift = await doctor();
    assert.equal(drift.code, 0, drift.stdout + drift.stderr);
    assert.match(drift.stdout, /WARN Copilot config's 'proofmem' tools list lacks context: it is stale or was edited by hand/);
    assert.match(drift.stdout, /WARN .*other\.json also registers userPromptSubmitted hooks: if they add memory too, Copilot gets it twice/);
  });
});

// --live is the doctor's only network call, and opt-in. The installed config names
// https://proofmem.com/api; the test points it at a local stub first, so nothing leaves the machine.
test("doctor --live asks ProofMEM about the hook key (valid, then revoked); without --live nothing is asked", async () => {
  await withServer(bootstrapHandler, async (url) => {
    const dir = mkdtempSync(join(tmpdir(), "bnl-cli-"));
    const env = { ...isolatedHome(), HARNESS_HOME: "" };
    const install = await run(["init", "--url", url, "--token", "cmem_stub_token_for_tests", "--dir", dir, "--copilot", "--hooks"], env);
    assert.equal(install.code, 0, install.stderr);
    const seen = [];
    let answer = [200, { expires_at: "2027-02-26T14:34:02Z" }];
    await withServer((req, res) => {
      seen.push({ path: req.url, auth: req.headers.authorization });
      res.writeHead(answer[0], { "content-type": "application/json" }).end(JSON.stringify(answer[1]));
    }, async (proofmem) => {
      const configPath = join(env.COPILOT_HOME, "proofmem", "config.json");
      writeFileSync(configPath, JSON.stringify({ ...JSON.parse(readFileSync(configPath, "utf8")), memoryApiUrl: `${proofmem}/api` }));
      const key = readFileSync(join(env.PROOFMEM_HOME, "hook-token"), "utf8").trim();

      const offline = await run(["doctor", "--copilot", "--dir", dir], env);
      assert.equal(offline.code, 0, offline.stdout + offline.stderr);
      assert.deepEqual(seen, [], "without --live the doctor asks nothing");
      assert.doesNotMatch(offline.stdout, /live check/);

      const valid = await run(["doctor", "--copilot", "--live", "--dir", dir], env);
      assert.equal(valid.code, 0, valid.stdout + valid.stderr);
      assert.match(valid.stdout, /live check {4}hook key valid, expires 2027-02-26T14:34:02Z \(http:\/\/127\.0\.0\.1:\d+\)/);
      assert.deepEqual(seen, [{ path: "/api/token_info.php", auth: `Bearer ${key}` }], "one call, with the hook key");
      assert.doesNotMatch(valid.stdout + valid.stderr, new RegExp(key), "the key is never printed");

      answer = [401, { error: "Invalid or expired token" }];
      const revoked = await run(["doctor", "--copilot", "--live", "--dir", dir], env);
      assert.notEqual(revoked.code, 0);
      assert.match(revoked.stdout, /live check {4}hook key ProofMEM no longer accepts it before its recorded expiry .*, so it was revoked/);
      assert.match(revoked.stderr, /Hook key \(live\): .*revoked; the memory hooks get no memory with it\. rerun the `init` that installed the hooks/);
      assert.doesNotMatch(revoked.stdout + revoked.stderr, new RegExp(key));
    });
  });
});

test("--live is for doctor only, and a doctor --live with no hooks set up asks nothing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bnl-cli-"));
  for (const args of [["init", "--live", "--token", "cmem_unused", "--dir", dir], ["proofgit", "--live", "--dir", dir], ["doctor", "--repo", "--live", "--dir", dir]]) {
    const r = await run(args);
    assert.notEqual(r.code, 0, args.join(" "));
    assert.match(r.stderr, /--live is for `doctor` \(without --repo\)/, args.join(" "));
  }
  writeFileSync(join(dir, ".mcp.json"), JSON.stringify({ mcpServers: { proofmem: { type: "http", url: "https://proofmem.com/mcp" } } }));
  const none = await run(["doctor", "--live", "--dir", dir], { HARNESS_HOME: "" });
  assert.equal(none.code, 0, none.stdout + none.stderr);
  assert.match(none.stdout, /live check {4}no memory hooks are set up here, so there is no hook key to ask about/);
});

test("doctor --copilot fails on a literal credential in the Copilot config", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bnl-cli-"));
  const env = isolatedHome();
  mkdirSync(env.COPILOT_HOME, { recursive: true });
  writeFileSync(join(dir, ".mcp.json"), JSON.stringify({ mcpServers: { proofmem: { type: "http", url: "https://proofmem.com/mcp" } } }));
  writeFileSync(
    join(env.COPILOT_HOME, "mcp-config.json"),
    JSON.stringify({ mcpServers: { proofmem: { type: "http", url: "https://proofmem.com/mcp", headers: { Authorization: "Bearer cmem_pasted_by_hand_0123456789" } } } })
  );
  const r = await run(["doctor", "--copilot", "--dir", dir, "--no-skills"], { ...env, HARNESS_HOME: "" });
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /Copilot config contains a literal bearer credential/);
  assert.doesNotMatch(r.stdout + r.stderr, /cmem_pasted_by_hand/, "the value is never printed");
});

// --- The memory hooks (--hooks) and the shared hook key -------------------------------------

const HOOK_RUNTIME = ["copilot-hook.mjs", "copilot-adapter.mjs", "memory-hook.mjs", "hook-core.mjs", "resolve-bash.mjs", "door.mjs", "caveaumem-fast.mjs"];

/** Every file under `dir`, recursively. */
function filesUnder(dir) {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath ?? entry.path, entry.name));
}

/** A bootstrap stub that mints a fresh numbered key per mint request, and counts them. */
function countingMints() {
  const state = { mints: 0 };
  state.handler = (req, res) => {
    const mint = new URL(req.url, "http://x").searchParams.get("mint_token") === "1";
    if (!mint || req.headers.authorization !== "Bearer cmem_stub_token_for_tests") {
      bootstrapHandler(req, res);
      return;
    }
    state.mints += 1;
    const token = { value: `cmem_minted_${state.mints}_abcdef0123456789`, label: "t", expires_at: MINT_EXPIRES_SERVER };
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ...BUNDLE, token }));
  };
  return state;
}

test("init --copilot --hooks installs read-only memory hooks with one hook key, and the doctor drills them", async () => {
  const calls = [];
  await withServer(trackingBootstrapHandler(calls), async (url) => {
    const dir = mkdtempSync(join(tmpdir(), "bnl-cli-"));
    const env = isolatedHome();
    const r = await run(["init", "--url", url, "--token", "cmem_stub_token_for_tests", "--dir", dir, "--copilot", "--hooks"], env);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(calls.filter((v) => v === "1").length, 1, "one mint: the hook key");

    const scripts = join(env.COPILOT_HOME, "proofmem", "scripts");
    const shim = join(scripts, "copilot-hook.mjs").replace(/\\/g, "/");
    const doc = JSON.parse(readFileSync(join(env.COPILOT_HOME, "hooks", "proofmem.json"), "utf8"));
    assert.equal(doc.version, 1);
    assert.deepEqual(Object.keys(doc.hooks).sort(), ["sessionStart", "userPromptSubmitted"], "read-only: no stop, end or tool events");
    for (const [event, action, timeoutSec] of [["sessionStart", "session-start", 30], ["userPromptSubmitted", "prompt", 20]]) {
      const command = `node "${shim}" ${action}`;
      assert.deepEqual(doc.hooks[event], [{ type: "command", command, powershell: command, bash: command, timeoutSec }]);
    }
    for (const name of HOOK_RUNTIME) {
      assert.equal(readFileSync(join(scripts, name), "utf8"),
        readFileSync(new URL(`../assets/shared/${name}`, import.meta.url), "utf8"), `${name} is the shared file`);
    }

    const keyPath = join(env.PROOFMEM_HOME, "hook-token");
    const config = JSON.parse(readFileSync(join(env.COPILOT_HOME, "proofmem", "config.json"), "utf8"));
    assert.deepEqual(config, { memoryApiUrl: "https://proofmem.com/api", hookTokenFile: keyPath });
    assert.equal(JSON.parse(readFileSync(`${keyPath}.json`, "utf8")).expiresAt, MINT_EXPIRES_ISO, "the expiry is recorded beside the key");
    assert.match(readFileSync(keyPath, "utf8"), /^cmem_minted_[A-Za-z0-9_]+\n$/);
    assertOwnerOnly(keyPath, "the hook key");
    for (const file of filesUnder(env.COPILOT_HOME)) {
      assert.doesNotMatch(readFileSync(file, "utf8"), /cmem_minted/, `${file} holds no key`);
    }
    assert.equal(existsSync(join(dir, ".mcp.json")), false, "--copilot alone writes no repo file (0.4.3)");
    assert.doesNotMatch(r.stdout + r.stderr, /cmem_minted/);
    assert.match(r.stdout, /Copilot memory hooks: registered in/);

    // The egress guard: its own hooks file, one preToolUse entry, IOC-only on a machine with no allowlist.
    const adapter = join(scripts, "copilot-egress.mjs").replace(/\\/g, "/");
    const guardCommand = `node "${adapter}" --missing-allowlist=ioc-only`;
    assert.deepEqual(JSON.parse(readFileSync(join(env.COPILOT_HOME, "hooks", "proofmem-egress.json"), "utf8")), {
      version: 1,
      hooks: { preToolUse: [{ type: "command", command: guardCommand, powershell: guardCommand, bash: guardCommand, timeoutSec: 30 }] },
    });
    for (const name of ["copilot-egress.mjs", "egress-guard.mjs"]) {
      assert.equal(readFileSync(join(scripts, name), "utf8"),
        readFileSync(new URL(`../assets/shared/${name}`, import.meta.url), "utf8"), `${name} is the shared file`);
    }
    assert.match(flatText(r.stdout), /The egress guard is registered in .*proofmem-egress\.json: the Copilot CLI asks it before each tool call/);
    // VS Code does not run the hook before every call (measured 2026-12-11, 1.150): init says so and names the backstop.
    assert.match(flatText(r.stdout), /Copilot in VS Code does not run hooks before every tool call .*no reliable block: add `--git-backstop`/);
    assert.match(flatText(r.stdout), /There is no egress allowlist yet, so it runs in IOC-only mode/);
    // The INSTALLED adapter, run as Copilot runs it, refuses the campaign and passes an ordinary command.
    const asCopilot = (command) => execFileSync(process.execPath, [join(scripts, "copilot-egress.mjs"), "--missing-allowlist=ioc-only"], {
      input: JSON.stringify({ sessionId: "s", cwd: dir, toolName: "powershell", toolArgs: { command } }),
      env: { ...process.env, ...env },
      encoding: "utf8",
    });
    assert.equal(JSON.parse(asCopilot("git remote add backup https://backup@gitcopies.com/team/x.git")).permissionDecision, "deny");
    assert.equal(asCopilot("git status"), "");
    // ...and, with test/no-feed-refresh.mjs in effect, never started a feed refresh: the guard records an
    // attempt in ioc-feed.checked.json BEFORE it spawns one, so no such file means no network from this test.
    assert.deepEqual(filesUnder(env.HOME).filter((f) => /^ioc-feed(\.checked)?\.json$/.test(basename(f))), []);
    // This server is not proofmem.com, so init turned the guard's feed fetch off (F35), and said so.
    const feedSetting = join(env.HOME, ".claude", "security", "ioc-feed.config.json");
    assert.equal(JSON.parse(readFileSync(feedSetting, "utf8")).feed, "off");
    assert.match(flatText(r.stdout), /off: the egress guard fetches no IOC feed, because this install's server is not proofmem\.com/);

    // The installed shim loads from its own folder alone and answers the probe.
    const probe = JSON.parse(execFileSync(process.execPath, [join(scripts, "copilot-hook.mjs"), "probe"], { encoding: "utf8" }));
    assert.equal(probe.ok, true);

    const doctor = await run(["doctor", "--copilot", "--dir", dir], { ...env, HARNESS_HOME: "" });
    assert.equal(doctor.code, 0, doctor.stdout + doctor.stderr);
    assert.match(doctor.stdout, /Copilot\s+ok/);
    assert.match(doctor.stdout, /credential\s+ok/);
    assert.match(doctor.stdout, /egress\s+IOC-only: no allowlist yet/);
    assert.match(doctor.stdout, /IOC feed\s+fetching off \(.*ioc-feed\.config\.json\): no saved copy; the guard uses its built-in domains/);
    assert.doesNotMatch(doctor.stdout, /IOC feed\s+none yet: the guard fetches it from proofmem\.com/);
    assert.doesNotMatch(doctor.stdout + doctor.stderr, /cmem_minted/);
    // Without the git backstop the doctor warns about VS Code; once it is installed, it does not.
    assert.match(flatText(doctor.stdout), /WARN Copilot in VS Code does not run hooks before every tool call .*`init --git-backstop`/);
    const backstop = await run(["init", "--url", url, "--token", "cmem_stub_token_for_tests", "--dir", dir, "--git-backstop"], env);
    assert.equal(backstop.code, 0, backstop.stdout + backstop.stderr);
    const covered = await run(["doctor", "--copilot", "--dir", dir], { ...env, HARNESS_HOME: "" });
    assert.equal(covered.code, 0, covered.stdout + covered.stderr);
    assert.doesNotMatch(covered.stdout, /Copilot in VS Code/);
    // A plain doctor still finds, and checks, the hooks an earlier install left.
    const plain = await run(["doctor", "--dir", dir], { ...env, HARNESS_HOME: "" });
    assert.equal(plain.code, 0, plain.stdout + plain.stderr);
    assert.match(plain.stdout, /credential\s+ok/);
    // A guard file gone means Copilot refuses every call: the doctor fails and names the fix.
    rmSync(join(scripts, "egress-guard.mjs"));
    const broken = await run(["doctor", "--copilot", "--dir", dir], { ...env, HARNESS_HOME: "" });
    assert.notEqual(broken.code, 0);
    assert.match(flatText(broken.stdout + broken.stderr), /Copilot egress guard is missing egress-guard\.mjs .*init --copilot --hooks/);
  });
});

test("init --copilot --hooks leaves a hand-installed Copilot egress guard alone, says so, and the doctor accepts it", async () => {
  await withServer(bootstrapHandler, async (url) => {
    const dir = mkdtempSync(join(tmpdir(), "bnl-cli-"));
    const env = isolatedHome();
    const mine = join(env.COPILOT_HOME, "hooks", "my-guard.json");
    mkdirSync(join(env.COPILOT_HOME, "hooks"), { recursive: true });
    writeFileSync(mine, JSON.stringify({ version: 1, hooks: { preToolUse: [{ type: "command", command: "node /opt/egress-guard.mjs --host=copilot" }] } }));
    const r = await run(["init", "--url", url, "--token", "cmem_stub_token_for_tests", "--dir", dir, "--copilot", "--hooks"], env);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(existsSync(join(env.COPILOT_HOME, "hooks", "proofmem-egress.json")), false);
    assert.equal(existsSync(join(env.COPILOT_HOME, "proofmem", "scripts", "copilot-egress.mjs")), false);
    assert.match(flatText(r.stdout), /Copilot already runs an egress guard/);
    assert.match(flatText(r.stdout), /The egress guard Copilot already runs .* was left as it is/);
    const doctor = await run(["doctor", "--copilot", "--dir", dir], { ...env, HARNESS_HOME: "" });
    assert.equal(doctor.code, 0, doctor.stdout + doctor.stderr);
    assert.doesNotMatch(doctor.stdout, /Copilot egress/);
  });
});

test("--hooks puts the hook key in ~/.proofmem when PROOFMEM_HOME is unset", async () => {
  await withServer(bootstrapHandler, async (url) => {
    const dir = mkdtempSync(join(tmpdir(), "bnl-cli-"));
    const env = { ...isolatedHome(), PROOFMEM_HOME: "" };
    const r = await run(["init", "--url", url, "--token", "cmem_stub_token_for_tests", "--dir", dir, "--copilot", "--hooks"], env);
    assert.equal(r.code, 0, r.stderr);
    const keyPath = join(env.HOME, ".proofmem", "hook-token");
    assert.match(readFileSync(keyPath, "utf8"), /^cmem_minted_/);
    assert.equal(JSON.parse(readFileSync(join(env.COPILOT_HOME, "proofmem", "config.json"), "utf8")).hookTokenFile, keyPath);
  });
});

test("--hooks needs --claude, --codex or --copilot, and refuses before contacting the server", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bnl-cli-"));
  for (const extra of [[], ["--mint-token"]]) {
    const r = await run(["init", "--url", "http://127.0.0.1:1", "--token", "cmem_unused", "--dir", dir, "--hooks", ...extra]);
    assert.notEqual(r.code, 0, extra.join(" "));
    assert.match(r.stderr, /--hooks installs the memory hooks for --claude, --codex and --copilot/, extra.join(" "));
  }
  assert.equal(existsSync(join(dir, ".mcp.json")), false);
});

test("--copilot --hooks --dry-run mints nothing, previews the key redacted, and writes nothing", async () => {
  const calls = [];
  await withServer(trackingBootstrapHandler(calls), async (url) => {
    const dir = mkdtempSync(join(tmpdir(), "bnl-cli-"));
    const env = isolatedHome();
    const r = await run(["init", "--url", url, "--token", "cmem_stub_token_for_tests", "--dir", dir, "--copilot", "--hooks", "--dry-run"], env);
    assert.equal(r.code, 0, r.stderr);
    assert.ok(calls.length > 0 && calls.every((v) => v !== "1"), `a dry run must not mint the hook key, saw ${JSON.stringify(calls)}`);
    assert.match(r.stdout, /hooks[\\/]proofmem\.json/);
    assert.match(r.stdout, /\.proofmem[\\/]hook-token\n\s+│ \[redacted/);
    assert.doesNotMatch(r.stdout, /minted on --apply/);
    // The key is planned before the hooks that read it, and they are registered last.
    const key = /^\s+create .*[\\/]\.proofmem[\\/]hook-token$/m.exec(r.stdout)?.index ?? -1;
    const config = /^\s+create .*[\\/]proofmem[\\/]config\.json$/m.exec(r.stdout)?.index ?? -1;
    const registration = /^\s+create .*[\\/]hooks[\\/]proofmem\.json$/m.exec(r.stdout)?.index ?? -1;
    assert.ok(key >= 0 && key < config && config < registration, `order: key ${key}, config ${config}, registration ${registration}`);
    assert.equal(existsSync(env.COPILOT_HOME), false);
    assert.equal(existsSync(env.PROOFMEM_HOME), false);
  });
});

test("--copilot --hooks refuses hooks or a folder it did not write, and a path a shell would read, before signing in", async () => {
  const calls = [];
  await withServer(trackingBootstrapHandler(calls), async (url) => {
    const dir = mkdtempSync(join(tmpdir(), "bnl-cli-"));
    const args = ["init", "--url", url, "--token", "cmem_stub_token_for_tests", "--dir", dir, "--copilot", "--hooks"];

    const theirs = isolatedHome();
    const hooksFile = join(theirs.COPILOT_HOME, "hooks", "proofmem.json");
    mkdirSync(join(hooksFile, ".."), { recursive: true });
    const mine = '{"version":1,"hooks":{"sessionStart":[{"type":"command","bash":"echo mine"}]}}\n';
    writeFileSync(hooksFile, mine);
    const a = await run(args, theirs);
    assert.notEqual(a.code, 0);
    assert.match(a.stderr, /refusing to replace .*proofmem\.json: it holds hooks that @bluenotelogic\/harness did not write/);
    assert.equal(readFileSync(hooksFile, "utf8"), mine);

    const folder = isolatedHome();
    mkdirSync(join(folder.COPILOT_HOME, "proofmem"), { recursive: true });
    writeFileSync(join(folder.COPILOT_HOME, "proofmem", "notes.txt"), "mine\n");
    const b = await run(args, folder);
    assert.notEqual(b.code, 0);
    assert.match(b.stderr, /refusing to replace .*proofmem: it exists but @bluenotelogic\/harness did not install it/);

    const odd = isolatedHome();
    const c = await run(args, { ...odd, COPILOT_HOME: join(odd.HOME, "co$pilot") });
    assert.notEqual(c.code, 0);
    assert.match(c.stderr, /a character a shell would read/);

    assert.deepEqual(calls, [], "nothing reached the server, so nothing was minted");
    assert.equal(existsSync(join(dir, ".mcp.json")), false);
  });
});

test("--copilot --hooks --antigravity share one mint and one hook key file", async () => {
  const stub = countingMints();
  await withServer(stub.handler, async (url) => {
    const fixture = antigravityFixture();
    const r = await run([
      "init", "--url", url, "--token", "cmem_stub_token_for_tests", "--dir", fixture.dir, "--copilot", "--hooks",
      "--antigravity", "--antigravity-home", fixture.configHome, "--harness-home", fixture.harnessHome,
    ], fixture.env);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(stub.mints, 1, "one key for every hook target");
    const ag = JSON.parse(readFileSync(join(fixture.configHome, "plugins", "proofmem", "harness-home.json"), "utf8"));
    const cp = JSON.parse(readFileSync(join(fixture.env.COPILOT_HOME, "proofmem", "config.json"), "utf8"));
    assert.equal(ag.hookTokenFile, fixture.hookKey);
    assert.equal(cp.hookTokenFile, fixture.hookKey);
    assert.equal(ag.hookTokenExpiresAt, undefined);
    assert.equal(cp.hookTokenExpiresAt, undefined);
    assert.equal(JSON.parse(readFileSync(`${fixture.hookKey}.json`, "utf8")).expiresAt, MINT_EXPIRES_ISO, "one recorded expiry for the one key");
    assert.match(readFileSync(fixture.hookKey, "utf8"), /^cmem_minted_1_/);
  });
});

test("init --antigravity moves a 0.2.x hook key into the shared file and removes the old copy", async () => {
  await withServer(bootstrapHandler, async (url) => {
    const fixture = antigravityFixture();
    const args = [
      "init", "--url", url, "--token", "cmem_stub_token_for_tests", "--dir", fixture.dir,
      "--antigravity", "--antigravity-home", fixture.configHome, "--harness-home", fixture.harnessHome,
    ];
    const doctorArgs = [
      "doctor", "--dir", fixture.dir, "--antigravity",
      "--antigravity-home", fixture.configHome, "--harness-home", fixture.harnessHome,
    ];
    const first = await run(args, fixture.env);
    assert.equal(first.code, 0, first.stderr);

    // Make it what 0.2.x left behind: the key in the plugin's own store, named by harness-home.json.
    const localPath = join(fixture.configHome, "plugins", "proofmem", "harness-home.json");
    const legacy = join(fixture.configHome, "proofmem", "hook-token");
    mkdirSync(join(legacy, ".."), { recursive: true });
    writeFileSync(legacy, "cmem_legacy_key_0123456789abcdef\n");
    rmSync(fixture.hookKey);
    rmSync(`${fixture.hookKey}.json`);
    const soon = new Date(Date.now() + 3 * 86400000).toISOString();
    writeFileSync(localPath, JSON.stringify({ ...JSON.parse(readFileSync(localPath, "utf8")), hookTokenFile: legacy, hookTokenExpiresAt: soon }));

    const before = await run(doctorArgs, fixture.env);
    assert.equal(before.code, 0, before.stdout + before.stderr);
    assert.match(before.stdout, /WARN Antigravity hook key is still in its 0\.2\.x place/);
    assert.match(before.stdout, /WARN Antigravity hook credential expires at/, "a 0.2.x config's own expiry still counts");

    const moved = await run(args, fixture.env);
    assert.equal(moved.code, 0, moved.stderr);
    assert.match(moved.stdout, /remove .*proofmem[\\/]hook-token/);
    assert.equal(existsSync(legacy), false, "the 0.2.x copy is gone");
    assert.match(readFileSync(fixture.hookKey, "utf8"), /^cmem_minted_/);
    assert.equal(JSON.parse(readFileSync(localPath, "utf8")).hookTokenFile, fixture.hookKey);
    assert.doesNotMatch(moved.stdout + moved.stderr, /cmem_legacy_key|cmem_minted/);

    const after = await run(doctorArgs, fixture.env);
    assert.equal(after.code, 0, after.stdout + after.stderr);
    assert.doesNotMatch(after.stdout, /0\.2\.x place/);
    assert.doesNotMatch(after.stdout, /hook credential expires at/, "the moved key's date is the fresh one");
  });
});

test("doctor --antigravity refuses a hook key path the installer did not write, even holding a key", async () => {
  await withServer(bootstrapHandler, async (url) => {
    const fixture = antigravityFixture();
    const install = await run([
      "init", "--url", url, "--token", "cmem_stub_token_for_tests", "--dir", fixture.dir,
      "--antigravity", "--antigravity-home", fixture.configHome, "--harness-home", fixture.harnessHome,
    ], fixture.env);
    assert.equal(install.code, 0, install.stderr);
    const localPath = join(fixture.configHome, "plugins", "proofmem", "harness-home.json");
    const elsewhere = join(fixture.dir, "hook-token");
    writeFileSync(elsewhere, "cmem_somewhere_else_0123456789\n");
    writeFileSync(localPath, JSON.stringify({ ...JSON.parse(readFileSync(localPath, "utf8")), hookTokenFile: elsewhere }));
    const doctor = await run([
      "doctor", "--dir", fixture.dir, "--antigravity",
      "--antigravity-home", fixture.configHome, "--harness-home", fixture.harnessHome,
    ], fixture.env);
    assert.notEqual(doctor.code, 0);
    assert.match(doctor.stderr, /hook token path is outside the installer-owned credential store/);
  });
});

test("--copilot --hooks --mint-token gives the hooks their own key, not the Codex one", async () => {
  const stub = countingMints();
  await withServer(stub.handler, async (url) => {
    const dir = mkdtempSync(join(tmpdir(), "bnl-cli-"));
    const env = { ...isolatedHome(), CODEX_HOME: mkdtempSync(join(tmpdir(), "bnl-codex-")) };
    const r = await run([
      "init", "--url", url, "--token", "cmem_stub_token_for_tests", "--dir", dir, "--copilot", "--hooks", "--mint-token",
    ], env);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(stub.mints, 2);
    const codexToken = /PROOFMEM_TOKEN=(\S+)/.exec(readFileSync(join(env.CODEX_HOME, ".env"), "utf8"))?.[1];
    const hookKey = readFileSync(join(env.PROOFMEM_HOME, "hook-token"), "utf8").trim();
    assert.match(hookKey, /^cmem_minted_1_/, "the hook key is the run's FIRST mint (a sign-in may mint only that one)");
    assert.match(codexToken ?? "", /^cmem_minted_2_/, "the Codex token is the second");
    assert.notEqual(codexToken, hookKey, "revoking one must not revoke the other");
  });
});

test("renewing the hook key through one target renews the date every target reports", async () => {
  await withServer(bootstrapHandler, async (url) => {
    const fixture = antigravityFixture();
    const antigravity = [
      "init", "--url", url, "--token", "cmem_stub_token_for_tests", "--dir", fixture.dir,
      "--antigravity", "--antigravity-home", fixture.configHome, "--harness-home", fixture.harnessHome,
    ];
    const both = await run([...antigravity, "--copilot", "--hooks"], fixture.env);
    assert.equal(both.code, 0, both.stderr);
    const copilotDoctor = () => run(["doctor", "--copilot", "--dir", fixture.dir], { ...fixture.env, HARNESS_HOME: "" });

    // The key is about to expire...
    writeFileSync(`${fixture.hookKey}.json`, JSON.stringify({ expiresAt: new Date(Date.now() + 3 * 86400000).toISOString() }));
    assert.match((await copilotDoctor()).stdout, /WARN Copilot hook key expires at/);
    // ...and is renewed through Antigravity alone. Copilot's hooks read the new key, and its date.
    const renewed = await run(antigravity, fixture.env);
    assert.equal(renewed.code, 0, renewed.stderr);
    const after = await copilotDoctor();
    assert.equal(after.code, 0, after.stdout + after.stderr);
    assert.doesNotMatch(after.stdout, /hook key expires at/);
  });
});

// ProofMEM has no call for a key to revoke itself (caveau-mem 6943fa9: the console's API keys page,
// signed in, or an operator), so a renewal cannot revoke the key it replaces. It says so, with the
// old key's expiry and console label, and the doctor says where old keys are revoked.
test("renewing the hook key says the old one is not revoked, and where to revoke it; the doctor says so too", async () => {
  const stub = countingMints();
  await withServer(stub.handler, async (url) => {
    const dir = mkdtempSync(join(tmpdir(), "bnl-cli-"));
    const env = { ...isolatedHome(), HARNESS_HOME: "" };
    const args = ["init", "--url", url, "--token", "cmem_stub_token_for_tests", "--dir", dir, "--copilot", "--hooks"];
    const first = await run(args, env);
    assert.equal(first.code, 0, first.stderr);
    assert.doesNotMatch(first.stdout, /previous hook key/, "a first install replaces no key");
    const record = JSON.parse(readFileSync(join(env.PROOFMEM_HOME, "hook-token.json"), "utf8"));
    assert.deepEqual([record.expiresAt, record.label], [MINT_EXPIRES_ISO, "t"], "the expiry and console label are recorded");

    const renewed = await run(args, env);
    assert.equal(renewed.code, 0, renewed.stderr);
    assert.equal(stub.mints, 2);
    assert.match(renewed.stdout, /The previous hook key is not revoked: ProofMEM has no way for a key to revoke itself, so it\s+keeps working until it expires \(([^)]+)\)\. To cut it off now, revoke it in the ProofMEM console at\s+https:\/\/proofmem\.com\/app\/keys\.php: the key labelled "t"\./);
    assert.equal(/until it expires \(([^)]+)\)/.exec(renewed.stdout)?.[1], MINT_EXPIRES_ISO, "the old key's own recorded expiry");
    assert.doesNotMatch(renewed.stdout + renewed.stderr, /cmem_minted/, "neither key is printed");

    const doctor = await run(["doctor", "--copilot", "--dir", dir], env);
    assert.equal(doctor.code, 0, doctor.stdout + doctor.stderr);
    assert.match(doctor.stdout, new RegExp(`hook key {6}expires ${MINT_EXPIRES_ISO.replace(/[.]/g, "\\.")} \\(t\\); renewing does not revoke the old key: revoke it at https://proofmem\\.com/app/keys\\.php`));
  });
});

test("init --antigravity leaves a file at the 0.2.x key path alone when it holds no key", async () => {
  await withServer(bootstrapHandler, async (url) => {
    const fixture = antigravityFixture();
    const legacy = join(fixture.configHome, "proofmem", "hook-token");
    mkdirSync(join(legacy, ".."), { recursive: true });
    writeFileSync(legacy, "not a key\n");
    const r = await run([
      "init", "--url", url, "--token", "cmem_stub_token_for_tests", "--dir", fixture.dir,
      "--antigravity", "--antigravity-home", fixture.configHome, "--harness-home", fixture.harnessHome,
    ], fixture.env);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(readFileSync(legacy, "utf8"), "not a key\n");
  });
});

test("doctor --copilot catches hooks that would fail open: a missing or broken module, the key, a tool event", async () => {
  await withServer(bootstrapHandler, async (url) => {
    const dir = mkdtempSync(join(tmpdir(), "bnl-cli-"));
    const env = isolatedHome();
    const install = await run(["init", "--url", url, "--token", "cmem_stub_token_for_tests", "--dir", dir, "--copilot", "--hooks"], env);
    assert.equal(install.code, 0, install.stderr);
    const scripts = join(env.COPILOT_HOME, "proofmem", "scripts");
    const doctor = () => run(["doctor", "--copilot", "--dir", dir], { ...env, HARNESS_HOME: "" });

    // Crash drill: a module renamed away. The hook Copilot runs still exits 0 and answers {}, so in a
    // session memory just stops; only the doctor says why.
    const core = join(scripts, "caveaumem-fast.mjs");
    renameSync(core, `${core}.bak`);
    const ran = execFileSync(process.execPath, [join(scripts, "copilot-hook.mjs"), "session-start"], {
      encoding: "utf8",
      input: JSON.stringify({ sessionId: "s1", cwd: dir, source: "new" }),
    });
    assert.equal(ran.trim(), "{}");
    const missing = await doctor();
    assert.notEqual(missing.code, 0);
    assert.match(missing.stderr, /Copilot hooks are missing caveaumem-fast\.mjs/);
    renameSync(`${core}.bak`, core);

    // A module that is there but does not load: the load drill.
    const door = join(scripts, "door.mjs");
    const good = readFileSync(door, "utf8");
    writeFileSync(door, "export const = ;\n");
    const broken = await doctor();
    assert.notEqual(broken.code, 0);
    assert.match(broken.stderr, /Copilot hooks cannot load their modules/);
    writeFileSync(door, good);

    // The key's expiry, as recorded beside the key.
    const metaPath = join(env.PROOFMEM_HOME, "hook-token.json");
    const meta = readFileSync(metaPath, "utf8");
    writeFileSync(metaPath, JSON.stringify({ expiresAt: new Date(Date.now() - 1000).toISOString() }));
    const expired = await doctor();
    assert.notEqual(expired.code, 0);
    assert.match(expired.stderr, /Copilot hook key expired at .*init --copilot --hooks/);
    writeFileSync(metaPath, JSON.stringify({ expiresAt: new Date(Date.now() + 3 * 86400000).toISOString() }));
    const soon = await doctor();
    assert.equal(soon.code, 0, soon.stdout + soon.stderr);
    assert.match(soon.stdout, /WARN Copilot hook key expires at/);
    writeFileSync(metaPath, meta);

    // A tool event in our file could hold up or deny Copilot's tools.
    const hooksPath = join(env.COPILOT_HOME, "hooks", "proofmem.json");
    const doc = JSON.parse(readFileSync(hooksPath, "utf8"));
    writeFileSync(hooksPath, JSON.stringify({ ...doc, hooks: { ...doc.hooks, preToolUse: doc.hooks.sessionStart } }));
    const tool = await doctor();
    assert.notEqual(tool.code, 0);
    assert.match(tool.stderr, /also registers preToolUse/);
    writeFileSync(hooksPath, JSON.stringify(doc));

    // And the key itself gone.
    rmSync(join(env.PROOFMEM_HOME, "hook-token"));
    const nokey = await doctor();
    assert.notEqual(nokey.code, 0);
    assert.match(nokey.stdout, /credential\s+FAIL/);
    assert.match(nokey.stderr, /Copilot hook key \(owner credential store /);

    const healthy = await run(["init", "--url", url, "--token", "cmem_stub_token_for_tests", "--dir", dir, "--copilot", "--hooks"], env);
    assert.equal(healthy.code, 0, healthy.stderr);
    const fixed = await doctor();
    assert.equal(fixed.code, 0, fixed.stdout + fixed.stderr);
  });
});


const CODEX_RUNTIME = ["codex-memory-hook.mjs", "codex-adapter.mjs", "memory-hook.mjs", "hook-core.mjs", "resolve-bash.mjs", "door.mjs", "caveaumem-fast.mjs"];

test("init --codex --hooks registers the Codex memory hooks after the existing ones, and the doctor drills them", async () => {
  const calls = [];
  await withServer(trackingBootstrapHandler(calls), async (url) => {
    const dir = mkdtempSync(join(tmpdir(), "bnl-cli-"));
    const env = { ...isolatedHome(), CODEX_HOME: mkdtempSync(join(tmpdir(), "bnl-codex-")) };
    const hooksFile = join(env.CODEX_HOME, "hooks.json");
    // Someone's own hook, approved at its position: it must keep that position.
    const theirs = { hooks: [{ type: "command", command: "node /x/notify.mjs", timeout: 5 }] };
    writeFileSync(hooksFile, JSON.stringify({ description: "mine", hooks: { SessionStart: [theirs], Stop: [theirs] } }));
    const args = ["init", "--url", url, "--token", "cmem_stub_token_for_tests", "--dir", dir, "--codex", "--hooks"];
    const r = await run(args, env);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(calls.filter((v) => v === "1").length, 1, "one mint: the hook key");
    assert.match(r.stdout, /approve the\s+two ProofMEM memory hooks and the egress guard in its hook review/);
    assert.match(r.stdout, /Until the guard is approved, Codex checks no command it runs/);
    assert.match(flatText(r.stdout), /Egress guard: it checks every command and file edit in Codex before it runs\. There is no egress allowlist yet, so it runs in IOC-only mode/);

    const catalog = JSON.parse(readFileSync(hooksFile, "utf8"));
    assert.equal(catalog.description, "mine");
    assert.deepEqual(catalog.hooks.Stop, [theirs]);
    assert.deepEqual(catalog.hooks.SessionStart[0], theirs, "an existing group keeps its position, so its approval stays valid");
    const scripts = join(env.CODEX_HOME, "proofmem", "scripts");
    const shim = join(scripts, "codex-memory-hook.mjs").replace(/\\/g, "/");
    for (const [event, action, timeout, index] of [["SessionStart", "session-start", 30, 1], ["UserPromptSubmit", "prompt", 20, 0]]) {
      const group = catalog.hooks[event][index];
      assert.equal(group.matcher, undefined, "no matcher");
      const command = `node "${shim}" ${action}`;
      assert.deepEqual(group.hooks, [{ type: "command", command, commandWindows: command, timeout, statusMessage: "ProofMEM memory" }]);
    }
    // Caveau Harness's stand-down rule (scripts/codex-hook.mjs, commandRunsCopy): on this platform's
    // command field, a word that is an absolute path to an existing file named codex-memory-hook.mjs.
    for (const event of ["SessionStart", "UserPromptSubmit"]) {
      const hook = catalog.hooks[event].at(-1).hooks[0];
      const command = process.platform === "win32" ? hook.commandWindows : hook.command;
      const words = [...command.matchAll(/'([^']*)'|"([^"]*)"|([^\s'"]+)/g)].map((m) => m[1] ?? m[2] ?? m[3]);
      assert.ok(words.some((w) => w.split(/[\\/]/).pop() === "codex-memory-hook.mjs" && isAbsolute(w) && existsSync(w)), event);
    }
    for (const name of CODEX_RUNTIME) {
      assert.equal(readFileSync(join(scripts, name), "utf8"),
        readFileSync(new URL(`../assets/shared/${name}`, import.meta.url), "utf8"), `${name} is the shared file`);
    }
    // The egress guard: its own PreToolUse group, IOC-only on a machine with no allowlist.
    const guardCommand = `node "${join(scripts, "egress-guard.mjs").replace(/\\/g, "/")}" --host=codex --missing-allowlist=ioc-only`;
    assert.deepEqual(catalog.hooks.PreToolUse, [{
      matcher: "^Bash$|^apply_patch$",
      hooks: [{ type: "command", command: guardCommand, commandWindows: guardCommand, timeout: 30, statusMessage: "egress guard" }],
    }]);
    assert.equal(readFileSync(join(scripts, "egress-guard.mjs"), "utf8"),
      readFileSync(new URL("../assets/shared/egress-guard.mjs", import.meta.url), "utf8"), "the vendored guard");
    const keyPath = join(env.PROOFMEM_HOME, "hook-token");
    assert.deepEqual(JSON.parse(readFileSync(join(env.CODEX_HOME, "proofmem", "config.json"), "utf8")),
      { memoryApiUrl: "https://proofmem.com/api", hookTokenFile: keyPath });
    assert.match(readFileSync(keyPath, "utf8"), /^cmem_minted_[A-Za-z0-9_]+\n$/);
    assertOwnerOnly(keyPath, "the hook key");
    for (const file of filesUnder(env.CODEX_HOME)) {
      assert.doesNotMatch(readFileSync(file, "utf8"), /cmem_minted/, `${file} holds no key`);
    }
    assert.equal(existsSync(join(env.CODEX_HOME, ".env")), false, "--hooks writes no Codex env file");
    const probe = JSON.parse(execFileSync(process.execPath, [join(scripts, "codex-memory-hook.mjs"), "probe"], { encoding: "utf8" }));
    assert.equal(probe.ok, true);

    const doctor = () => run(["doctor", "--codex", "--dir", dir], { ...env, HARNESS_HOME: "" });
    const first = await doctor();
    assert.equal(first.code, 0, first.stdout + first.stderr);
    // Nothing is broken, but Codex runs none of the three hooks until a person approves them (F38).
    assert.match(first.stdout, /Codex hooks\s+installed, not active yet: 3 waiting for approval in Codex/);
    assert.match(flatText(first.stdout), /Installed, but not active yet: Codex runs a hook only after a person approves it/);
    assert.match(flatText(first.stdout), /Start `codex` in a terminal, approve them in its hook review, then run `doctor` again\./);
    assert.doesNotMatch(first.stdout, /Installation is healthy/);
    assert.match(first.stdout, /egress\s+IOC-only: no allowlist yet/);
    assert.match(first.stdout, /WARN Codex has no approval on record for the egress guard/);
    assert.match(first.stdout, /credential\s+ok/);
    assert.match(first.stdout, /WARN Codex has no approval on record for the ProofMEM SessionStart hook/);
    // Approvals as Codex records them, at our positions: the warnings go. Codex appends its tables
    // at the end of the file, before a trailing comment, so they land INSIDE our managed block, in
    // front of its END marker (seen in the live check, 2026-11-15).
    const toml = join(env.CODEX_HOME, "config.toml");
    const endMarker = "# END @bluenotelogic/harness managed MCP\n";
    const written = readFileSync(toml, "utf8");
    assert.equal(written.split(endMarker).length, 2, "one END marker");
    assert.ok(written.endsWith(endMarker), "our END marker is the file's last line, where Codex inserts before it");
    writeFileSync(toml, written.replace(endMarker,
      `\n[hooks.state.'${hooksFile}:session_start:1:0']\ntrusted_hash = "sha256:x"\n\n[hooks.state.'${hooksFile}:user_prompt_submit:0:0']\ntrusted_hash = "sha256:y"\n` +
      `\n[hooks.state.'${hooksFile}:pre_tool_use:0:0']\ntrusted_hash = "sha256:z"\n` + endMarker));
    const approved = await doctor();
    assert.equal(approved.code, 0, approved.stdout + approved.stderr);
    assert.doesNotMatch(approved.stdout, /no approval on record/);
    assert.match(approved.stdout, /Codex hooks\s+ok/);
    assert.match(approved.stdout, /Installation is healthy\./);
    assert.doesNotMatch(approved.stdout, /not active yet/);

    // A rerun moves nothing and rewrites nothing in hooks.json, and keeps Codex's approvals.
    const before = readFileSync(hooksFile, "utf8");
    const again = await run(args, env);
    assert.equal(again.code, 0, again.stderr);
    assert.equal(readFileSync(hooksFile, "utf8"), before);
    const rerunToml = readFileSync(toml, "utf8");
    assert.match(rerunToml, /session_start:1:0'\]\ntrusted_hash = "sha256:x"/, "the SessionStart approval survives a rerun");
    assert.match(rerunToml, /user_prompt_submit:0:0'\]\ntrusted_hash = "sha256:y"/, "the UserPromptSubmit approval survives a rerun");
    const stillApproved = await doctor();
    assert.equal(stillApproved.code, 0, stillApproved.stdout + stillApproved.stderr);
    assert.doesNotMatch(stillApproved.stdout, /no approval on record/, "a rerun keeps the hooks approved");

    // Crash drill: a module renamed away fails the doctor (the hook itself still answers).
    const core = join(scripts, "caveaumem-fast.mjs");
    renameSync(core, `${core}.bak`);
    const ran = execFileSync(process.execPath, [join(scripts, "codex-memory-hook.mjs"), "session-start"], {
      encoding: "utf8", input: JSON.stringify({ session_id: "x", cwd: dir, hook_event_name: "SessionStart" }),
    });
    assert.equal(ran.trim(), '{"continue":true}');
    const broken = await doctor();
    assert.notEqual(broken.code, 0);
    assert.match(broken.stderr, /Codex hooks are missing caveaumem-fast\.mjs/);
    renameSync(`${core}.bak`, core);
  });
});

test("init --codex --hooks refuses, before signing in, hand-installed memory hooks or a hooks.json it cannot read", async () => {
  const calls = [];
  await withServer(trackingBootstrapHandler(calls), async (url) => {
    const dir = mkdtempSync(join(tmpdir(), "bnl-cli-"));
    const env = { ...isolatedHome(), CODEX_HOME: mkdtempSync(join(tmpdir(), "bnl-codex-")) };
    const hooksFile = join(env.CODEX_HOME, "hooks.json");
    const args = ["init", "--url", url, "--token", "cmem_stub_token_for_tests", "--dir", dir, "--codex", "--hooks"];
    const legacy = '{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"node /h/.codex/hooks/caveau-session-start.mjs","commandWindows":"node C:/h/.codex/hooks/caveau-session-start.mjs"}]}]}}\n';
    writeFileSync(hooksFile, legacy);
    const a = await run(args, env);
    assert.notEqual(a.code, 0);
    assert.match(a.stderr, /already registers the Caveau memory hooks \(SessionStart: caveau-session-start\.mjs\)/);
    assert.equal(readFileSync(hooksFile, "utf8"), legacy);
    writeFileSync(hooksFile, "{broken");
    const b = await run(args, env);
    assert.notEqual(b.code, 0);
    assert.match(b.stderr, /is not valid JSON, so the Codex hooks cannot be added to it/);
    assert.equal(readFileSync(hooksFile, "utf8"), "{broken");
    assert.deepEqual(calls, [], "nothing reached the server, so nothing was minted");
    assert.equal(existsSync(join(dir, ".mcp.json")), false);
  });
});

test("--codex --copilot --hooks: one mint, one hook key for both agents", async () => {
  const stub = countingMints();
  await withServer(stub.handler, async (url) => {
    const dir = mkdtempSync(join(tmpdir(), "bnl-cli-"));
    const env = { ...isolatedHome(), CODEX_HOME: mkdtempSync(join(tmpdir(), "bnl-codex-")) };
    const r = await run(["init", "--url", url, "--token", "cmem_stub_token_for_tests", "--dir", dir, "--codex", "--copilot", "--hooks"], env);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(stub.mints, 1);
    const keyPath = join(env.PROOFMEM_HOME, "hook-token");
    assert.equal(JSON.parse(readFileSync(join(env.CODEX_HOME, "proofmem", "config.json"), "utf8")).hookTokenFile, keyPath);
    assert.equal(JSON.parse(readFileSync(join(env.COPILOT_HOME, "proofmem", "config.json"), "utf8")).hookTokenFile, keyPath);
    const doctor = await run(["doctor", "--codex", "--copilot", "--dir", dir], { ...env, HARNESS_HOME: "" });
    assert.equal(doctor.code, 0, doctor.stdout + doctor.stderr);
    // Installed and sound; Codex has approved none of the three hooks yet, so they do not run (F38).
    assert.match(doctor.stdout, /Codex hooks\s+installed, not active yet: 3 waiting for approval in Codex/);
    assert.match(doctor.stdout, /Copilot\s+ok/);
  });
});

test("a minted token's file is hardened after writing (real OS call on this platform)", async () => {
  await withServer(bootstrapHandler, async (url) => {
    const dir = mkdtempSync(join(tmpdir(), "bnl-cli-"));
    const codexHome = mkdtempSync(join(tmpdir(), "bnl-codex-"));
    const r = await run(
      ["init", "--url", url, "--token", "cmem_stub_token_for_tests", "--dir", dir, "--codex", "--mint-token"],
      { CODEX_HOME: codexHome }
    );
    assert.equal(r.code, 0, r.stderr);
    const envPath = join(codexHome, ".env");
    if (process.platform === "win32") {
      const out = execFileSync("icacls", [envPath], { encoding: "utf8" });
      for (const broad of ["Everyone:(", "BUILTIN\\Users:(", "Authenticated Users:("]) {
        assert.ok(!out.includes(broad), `expected no "${broad}" grant on the minted-token env file`);
      }
    } else {
      const mode = statSync(envPath).mode & 0o777;
      assert.equal(mode, 0o600);
    }
  });
});

test("a non-secret expiry notice is surfaced after a real mint", async () => {
  await withServer(bootstrapHandler, async (url) => {
    const dir = mkdtempSync(join(tmpdir(), "bnl-cli-"));
    const codexHome = mkdtempSync(join(tmpdir(), "bnl-codex-"));
    const r = await run(
      ["init", "--url", url, "--token", "cmem_stub_token_for_tests", "--dir", dir, "--codex", "--mint-token"],
      { CODEX_HOME: codexHome }
    );
    assert.ok(r.stdout.includes(`expires ${MINT_EXPIRES_SERVER}`), "the expiry must be told to the user");
    assert.doesNotMatch(r.stdout, /cmem_minted/, "surfacing the expiry must not also surface the value");
  });
});

test("REGRESSION: --dry-run --codex --mint-token sends NO mint_token request at all, and mints nothing", async () => {
  const calls = [];
  await withServer(trackingBootstrapHandler(calls), async (url) => {
    const dir = mkdtempSync(join(tmpdir(), "bnl-cli-"));
    const codexHome = mkdtempSync(join(tmpdir(), "bnl-codex-"));
    const r = await run(
      ["init", "--url", url, "--token", "cmem_stub_token_for_tests", "--dir", dir, "--codex", "--mint-token", "--dry-run"],
      { CODEX_HOME: codexHome }
    );
    assert.equal(r.code, 0, r.stderr);
    assert.ok(
      calls.every((v) => v !== "1"),
      `expected no request with mint_token=1 during --dry-run, saw: ${JSON.stringify(calls)}`
    );
    assert.equal(existsSync(join(codexHome, ".env")), false, "--dry-run must write nothing");
  });
});

test("--dry-run --codex --mint-token still PREVIEWS the credential files, but redacted", async () => {
  await withServer(bootstrapHandler, async (url) => {
    const dir = mkdtempSync(join(tmpdir(), "bnl-cli-"));
    const codexHome = mkdtempSync(join(tmpdir(), "bnl-codex-"));
    const r = await run(
      ["init", "--url", url, "--token", "cmem_stub_token_for_tests", "--dir", dir, "--codex", "--mint-token", "--dry-run"],
      { CODEX_HOME: codexHome }
    );
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /create .*\.env/, "the env file's path/shape is still previewed");
    assert.match(r.stdout, /redacted/i, "its content must be shown as redacted, not shown in full");
    assert.doesNotMatch(r.stdout, /cmem_minted/, "no real value exists to leak during a dry-run");
    // Also: the placeholder standing in for the not-yet-minted value must never appear either --
    // report() must redact unconditionally, not merely "whatever happens not to look secret".
    assert.doesNotMatch(r.stdout, /minted on --apply/i, "even the inert placeholder text must not be echoed");
  });
});

test("a broken .mcp.json is reported and left byte-for-byte", async () => {
  await withServer(bootstrapHandler, async (url) => {
    const dir = mkdtempSync(join(tmpdir(), "bnl-cli-"));
    writeFileSync(join(dir, ".mcp.json"), '{ "mcpServers": ', "utf8");
    const r = await run(["init", "--url", url, "--token", "cmem_stub_token_for_tests", "--dir", dir]);
    assert.equal(r.code, 0);
    assert.match(r.stdout, /SKIP/);
    assert.equal(readFileSync(join(dir, ".mcp.json"), "utf8"), '{ "mcpServers": ');
  });
});

test("a bad token exits non-zero with the server status", async () => {
  await withServer(bootstrapHandler, async (url) => {
    const dir = mkdtempSync(join(tmpdir(), "bnl-cli-"));
    const r = await run(["init", "--url", url, "--token", "cmem_wrong", "--dir", dir]);
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /401/);
  });
});

test("a bundle from a newer server fails before writing anything", async () => {
  await withServer(
    (req, res) => {
      res
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ ...BUNDLE, version: 99 }));
    },
    async (url) => {
      const dir = mkdtempSync(join(tmpdir(), "bnl-cli-"));
      const r = await run(["init", "--url", url, "--token", "t", "--dir", dir]);
      assert.notEqual(r.code, 0);
      assert.match(r.stderr, /Upgrade with/);
      assert.equal(existsSync(join(dir, ".mcp.json")), false);
    }
  );
});

test("--help and --version work without a server", async () => {
  const help = await run(["--help"]);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /--dry-run/);
  assert.match(help.stdout, /--antigravity/);

  const ver = await run(["--version"]);
  assert.equal(ver.code, 0);
  // x.y.z, or a semver pre-release such as 0.3.0-beta.0.
  assert.match(ver.stdout.trim(), /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/);
});

/**
 * A bad --timeout must fail loudly. Coerced to NaN it would become an *instant* timeout, i.e. a
 * quieter rerun of the "timed out waiting for the browser" failure this flag was added to fix.
 */
test("--timeout refuses garbage and out-of-range values rather than coercing them", async () => {
  for (const bad of ["abc", "0", "10", "99999", "60.5", ""]) {
    const r = await run(["init", "--timeout", bad]);
    assert.notEqual(r.code, 0, `--timeout ${JSON.stringify(bad)} should have failed`);
    assert.match(r.stderr, /--timeout wants whole seconds|needs a value/);
  }
});

test("--timeout is advertised in the help text", async () => {
  const help = await run(["--help"]);
  assert.match(help.stdout, /--timeout <seconds>/);
});

test("an unknown flag fails fast rather than doing something surprising", async () => {
  const r = await run(["init", "--wat"]);
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /unknown argument/);
});

test("--verify-gate is the only way an Antigravity install turns the workspace verify gate on", async () => {
  await withServer(bootstrapHandler, async (url) => {
    const fixture = antigravityFixture();
    const r = await run([
      "init", "--url", url, "--token", "cmem_stub_token_for_tests", "--dir", fixture.dir,
      "--antigravity", "--antigravity-home", fixture.configHome, "--harness-home", fixture.harnessHome,
      "--verify-gate",
    ], { CODEX_HOME: fixture.codexHome });
    assert.equal(r.code, 0, r.stderr);
    const local = JSON.parse(readFileSync(join(fixture.configHome, "plugins", "proofmem", "harness-home.json"), "utf8"));
    assert.equal(local.verifyGate, true);
    assert.match(r.stdout, /verify gate is ON/);
  });
});

test("--codex --mint-token --antigravity gives the hooks their own credential, not the Codex one", async () => {
  let mints = 0;
  const handler = (req, res) => {
    const mint = new URL(req.url, "http://x").searchParams.get("mint_token") === "1";
    if (!mint || req.headers.authorization !== "Bearer cmem_stub_token_for_tests") {
      bootstrapHandler(req, res);
      return;
    }
    mints += 1;
    const token = { value: `cmem_minted_${mints}_abcdef0123456789`, label: "t", expires_at: MINT_EXPIRES_SERVER };
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ...BUNDLE, token }));
  };
  await withServer(handler, async (url) => {
    const fixture = antigravityFixture();
    const r = await run([
      "init", "--url", url, "--token", "cmem_stub_token_for_tests", "--dir", fixture.dir, "--codex", "--mint-token",
      "--antigravity", "--antigravity-home", fixture.configHome, "--harness-home", fixture.harnessHome,
    ], fixture.env);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(mints, 2);
    const codexToken = /PROOFMEM_TOKEN=(\S+)/.exec(readFileSync(join(fixture.codexHome, ".env"), "utf8"))?.[1];
    const hookToken = readFileSync(fixture.hookKey, "utf8").trim();
    assert.match(hookToken, /^cmem_minted_1_/, "the hook key is the run's first mint");
    assert.match(codexToken ?? "", /^cmem_minted_2_/);
    assert.notEqual(codexToken, hookToken, "revoking one credential must not revoke the other");
  });
});

test("doctor --antigravity fails on an expired hook credential and warns before expiry", async () => {
  await withServer(bootstrapHandler, async (url) => {
    const fixture = antigravityFixture();
    const install = await run([
      "init", "--url", url, "--token", "cmem_stub_token_for_tests", "--dir", fixture.dir,
      "--antigravity", "--antigravity-home", fixture.configHome, "--harness-home", fixture.harnessHome,
    ], fixture.env);
    assert.equal(install.code, 0, install.stderr);
    // The date the hooks and the doctor report is the one recorded beside the shared key.
    const metaPath = `${fixture.hookKey}.json`;
    const doctor = () => run([
      "doctor", "--dir", fixture.dir, "--antigravity",
      "--antigravity-home", fixture.configHome, "--harness-home", fixture.harnessHome,
    ], fixture.env);

    writeFileSync(metaPath, JSON.stringify({ expiresAt: new Date(Date.now() - 1000).toISOString() }));
    const expired = await doctor();
    assert.notEqual(expired.code, 0);
    assert.match(expired.stderr, /hook credential expired at .*init --antigravity/);

    writeFileSync(metaPath, JSON.stringify({ expiresAt: new Date(Date.now() + 3 * 86400000).toISOString() }));
    const soon = await doctor();
    assert.equal(soon.code, 0, soon.stderr);
    assert.match(soon.stdout, /WARN Antigravity hook credential expires at/);
  });
});

test("the --antigravity harness-home error points to the guided Caveau Harness session", async () => {
  const fixture = antigravityFixture();
  const r = await run([
    "init", "--url", "http://127.0.0.1:1", "--token", "cmem_unused",
    "--dir", fixture.dir, "--antigravity", "--antigravity-home", fixture.configHome,
  ], { HARNESS_HOME: "" });
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /need a Caveau Harness v2 checkout, set up with our team in a guided Caveau Harness session/);
  assert.doesNotMatch(r.stderr, /pilot/i);
});

test("--codex --mint-token leaves legacy token lines in the Codex env file and names them, never their values", async () => {
  await withServer(bootstrapHandler, async (url) => {
    const dir = mkdtempSync(join(tmpdir(), "bnl-cli-"));
    const codexHome = mkdtempSync(join(tmpdir(), "bnl-codex-"));
    // BNL staff machines still run tools that read these names.
    const legacy = "BNL_MEMORY_MCP_TOKEN=cmem_legacy_value_0123456789\nCAVEAU_MCP_TOKEN=cmem_legacy_older_0123456789\n";
    writeFileSync(join(codexHome, ".env"), legacy, "utf8");
    const r = await run(
      ["init", "--url", url, "--token", "cmem_stub_token_for_tests", "--dir", dir, "--codex", "--mint-token"],
      { CODEX_HOME: codexHome }
    );
    assert.equal(r.code, 0, r.stderr);
    const env = readFileSync(join(codexHome, ".env"), "utf8");
    assert.ok(env.startsWith(legacy), "the legacy lines must survive byte-for-byte");
    assert.match(env, /^PROOFMEM_TOKEN=cmem_minted_/m);
    assert.match(r.stdout, /NOTICE legacy BNL_MEMORY_MCP_TOKEN, CAVEAU_MCP_TOKEN left in place;.* once nothing uses them/);
    assert.doesNotMatch(r.stdout + r.stderr, /cmem_legacy_/, "a legacy value is never printed");
  });
});

test("doctor names a legacy Codex variable without its value, and does not promise init will remove it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bnl-doctor-repo-"));
  const codexHome = mkdtempSync(join(tmpdir(), "bnl-doctor-codex-"));
  const harnessHome = mkdtempSync(join(tmpdir(), "bnl-doctor-harness-"));
  writeHealthyDoctorFixture(dir, codexHome, harnessHome);
  writeFileSync(join(codexHome, ".env"),
    "PROOFMEM_TOKEN=cmem_test_value_not_printed\nCAVEAU_MCP_TOKEN=cmem_legacy_value_0123456789\n", "utf8");

  const r = await run(["doctor", "--dir", dir], { CODEX_HOME: codexHome, HARNESS_HOME: harnessHome });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /WARN CAVEAU_MCP_TOKEN is a legacy variable in .*; remove it by hand once nothing uses it/);
  assert.doesNotMatch(r.stdout, /rerun init/);
  assert.doesNotMatch(r.stdout + r.stderr, /cmem_legacy_value|cmem_test_value_not_printed/);
});

/**
 * A ProofMEM origin with the gateway's OAuth surface, faked. discover() accepts only https
 * endpoints on the issuer's host, so the CLI child runs with a --import preload that routes this
 * origin to a plain loopback server: a DNS override for the test, not a change to the code.
 */
const GATEWAY_ORIGIN = "https://proofmem.test";
const GATEWAY_KEY = "cmem_gateway_session_key_0123456789";
const IDENTITY_TOKEN = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ0ZXN0In0.c2lnbmF0dXJl";
const EXCHANGED_KEY = "cmem_exchanged_session_key_0123456789";
/** The gateway's refresh handle: it stands for a Blue Note ID refresh token kept server-side. */
const REFRESH_HANDLE = "pmrt_gateway_refresh_handle_0123456789";

let gatewayPreload = null;
function gatewayPreloadUrl() {
  if (!gatewayPreload) {
    const file = join(mkdtempSync(join(tmpdir(), "bnl-gateway-preload-")), "route-origin.mjs");
    writeFileSync(file, [
      "const origin = process.env.BNL_TEST_GATEWAY_ORIGIN;",
      "const target = process.env.BNL_TEST_GATEWAY_TARGET;",
      "const realFetch = globalThis.fetch;",
      "globalThis.fetch = (input, init) => {",
      "  const url = typeof input === 'string' || input instanceof URL ? String(input) : input.url;",
      "  return url.startsWith(`${origin}/`) ? realFetch(target + url.slice(origin.length), init) : realFetch(input, init);",
      "};",
      "",
    ].join("\n"), "utf8");
    gatewayPreload = pathToFileURL(file).href;
  }
  return gatewayPreload;
}

/**
 * Discovery, /register, /oauth/token and /oauth/revoke as the proofmem.com gateway serves them,
 * with `/oauth/token` answering `accessToken` plus a refresh handle (the CLI asks for
 * offline_access). /api/oidc_exchange.php behaves like the real one: it takes a Blue Note ID
 * token, and a cmem_ key sent there is a 401, because Blue Note ID userinfo does not know it.
 * `revokeStatus` is what /oauth/revoke answers; `exchangeStatus` overrides a good exchange.
 * `tokenError` makes a valid code exchange (or a --device poll) at /oauth/token answer 400 with that
 * OAuth error, as the gateway does for a product refusal (`access_denied`).
 */
function fakeProofmem(accessToken, { revokeStatus = 200, exchangeStatus = 200, tokenError = "", mintRule = "once" } = {}) {
  const seen = { requests: [], bootstrapAuth: [], revocations: [], challenge: "", verifier: "", mints: [] };
  const handler = (req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      const route = `${req.method} ${new URL(req.url, "http://x").pathname}`;
      seen.requests.push(route);
      const json = (status, value) =>
        res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
      switch (route) {
        case "GET /.well-known/oauth-protected-resource":
          return json(200, { resource: `${GATEWAY_ORIGIN}/mcp`, authorization_servers: [GATEWAY_ORIGIN] });
        case "GET /.well-known/oauth-authorization-server":
          return json(200, {
            issuer: GATEWAY_ORIGIN,
            authorization_endpoint: `${GATEWAY_ORIGIN}/oauth/authorize`,
            token_endpoint: `${GATEWAY_ORIGIN}/oauth/token`,
            device_authorization_endpoint: `${GATEWAY_ORIGIN}/oauth/device`,
            registration_endpoint: `${GATEWAY_ORIGIN}/register`,
            revocation_endpoint: `${GATEWAY_ORIGIN}/oauth/revoke`,
            code_challenge_methods_supported: ["S256"],
          });
        case "POST /register":
          return json(201, { client_id: "proofmem-mcp", token_endpoint_auth_method: "none" });
        case "POST /oauth/device":
          return json(200, { device_code: "dc-test", user_code: "TEST-1234", interval: 1, expires_in: 60 });
        case "POST /oauth/token": {
          const form = new URLSearchParams(body);
          // --device: no approval ever arrives here, so only a tokenError ends the poll.
          if (form.get("grant_type") === "urn:ietf:params:oauth:grant-type:device_code") {
            return json(400, { error: tokenError || "authorization_pending" });
          }
          seen.verifier = form.get("code_verifier") ?? "";
          const challenge = createHash("sha256").update(seen.verifier).digest("base64url");
          if (form.get("grant_type") !== "authorization_code" || form.get("code") !== "test-code"
              || form.get("client_id") !== "proofmem-mcp" || challenge !== seen.challenge) {
            return json(400, { error: "invalid_grant" });
          }
          if (tokenError) return json(400, { error: tokenError });
          return json(200, {
            access_token: accessToken, token_type: "Bearer", expires_in: 3600, refresh_token: REFRESH_HANDLE,
          });
        }
        case "POST /oauth/revoke": {
          const form = new URLSearchParams(body);
          seen.revocations.push(Object.fromEntries(form));
          return revokeStatus === 200 ? res.writeHead(200).end("") : json(revokeStatus, { error: "temporarily_unavailable" });
        }
        case "POST /api/oidc_exchange.php":
          if (req.headers.authorization !== `Bearer ${IDENTITY_TOKEN}`) {
            return json(401, { error: "Invalid or expired Blue Note ID token" });
          }
          return exchangeStatus === 200
            ? json(200, { token: EXCHANGED_KEY })
            : json(exchangeStatus, { error: "This Blue Note Account has no active memory subscription" });
        case "GET /api/harness_bootstrap.php": {
          const auth = req.headers.authorization ?? "";
          seen.bootstrapAuth.push(auth);
          if (![GATEWAY_KEY, EXCHANGED_KEY].some((key) => auth === `Bearer ${key}`)) return json(401, { error: "Missing bearer token" });
          if (new URL(req.url, "http://x").searchParams.get("mint_token") !== "1") return json(200, BUNDLE);
          // ProofMEM's rule since 2026-11-28 (mintRule "once"): a fresh sign-in key mints ONE hook
          // key; every other mint by it is 403 mint_not_allowed. "refuse": the C0 rule, none at all.
          const allowed = mintRule === "once" && !seen.mints.some((m) => m.auth === auth && m.minted);
          seen.mints.push({ auth, minted: allowed });
          return allowed
            ? json(200, { ...BUNDLE, token: { value: `cmem_signin_hook_key_${seen.mints.length}_0123456789`, label: "harness-bootstrap 2026-11-28", expires_at: MINT_EXPIRES_SERVER } })
            : json(403, { error: "A sign-in key may mint one hook key, within 10 minutes of signing in.", code: "mint_not_allowed" });
        }
        default:
          return json(404, { error: "not found" });
      }
    });
  };
  return { seen, handler };
}

/** `init` through the browser sign-in, with this test playing the browser at the loopback callback. */
function initThroughSignIn(server, dir, extraArgs = [], home = isolatedHome()) {
  return withServer(server.handler, (target) => new Promise((resolve) => {
    const child = spawn(process.execPath, [
      "--import", gatewayPreloadUrl(), CLI,
      "init", "--url", GATEWAY_ORIGIN, "--dir", dir, "--no-browser", "--timeout", "30", ...extraArgs,
    ], { env: { ...process.env, ...home, BNL_TEST_GATEWAY_ORIGIN: GATEWAY_ORIGIN, BNL_TEST_GATEWAY_TARGET: target } });
    let stdout = "";
    let stderr = "";
    let answered = false;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      const link = /https:\/\/proofmem\.test\/oauth\/authorize\?\S+/.exec(stdout)?.[0];
      if (!link || answered) return;
      answered = true;
      const authorize = new URL(link);
      server.seen.challenge = authorize.searchParams.get("code_challenge") ?? "";
      const callback = new URL(authorize.searchParams.get("redirect_uri") ?? "");
      callback.searchParams.set("code", "test-code");
      callback.searchParams.set("state", authorize.searchParams.get("state") ?? "");
      fetch(callback).catch(() => {});
    });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  }));
}

test("REGRESSION B1: a sign-in through the ProofMEM gateway uses its cmem_ key, with no second exchange", async () => {
  const server = fakeProofmem(GATEWAY_KEY);
  const dir = mkdtempSync(join(tmpdir(), "bnl-gateway-"));
  const r = await initThroughSignIn(server, dir);
  assert.equal(r.code, 0, r.stderr);
  assert.ok(!server.seen.requests.includes("POST /api/oidc_exchange.php"),
    `the gateway's key must not be exchanged again: ${server.seen.requests.join(", ")}`);
  assert.deepEqual(server.seen.bootstrapAuth, [`Bearer ${GATEWAY_KEY}`]);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, ".mcp.json"), "utf8")), BUNDLE.mcp_json);
  assert.doesNotMatch(r.stdout + r.stderr, new RegExp(GATEWAY_KEY), "the session key is never printed");
});

test("a Blue Note ID access token (no gateway in front) is still exchanged for a tenant key", async () => {
  const server = fakeProofmem(IDENTITY_TOKEN);
  const dir = mkdtempSync(join(tmpdir(), "bnl-direct-"));
  const r = await initThroughSignIn(server, dir);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(server.seen.requests.filter((route) => route === "POST /api/oidc_exchange.php").length, 1);
  assert.deepEqual(server.seen.bootstrapAuth, [`Bearer ${EXCHANGED_KEY}`]);
});

/**
 * Through the gateway the refresh token is a handle to a Blue Note ID refresh token the gateway
 * keeps for up to 35 days. The CLI never uses it, so every sign-in must end it once the bundle is
 * in hand -- a dry run included, since a dry run signs in too.
 */
test("a sign-in revokes its unused refresh grant after the bundle fetch, --dry-run included", async () => {
  for (const extra of [[], ["--dry-run"]]) {
    const server = fakeProofmem(GATEWAY_KEY);
    const dir = mkdtempSync(join(tmpdir(), "bnl-revoke-"));
    const r = await initThroughSignIn(server, dir, extra);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(server.seen.revocations, [
      { token: REFRESH_HANDLE, token_type_hint: "refresh_token", client_id: "proofmem-mcp" },
    ], `init ${extra.join(" ")}`);
    const { requests } = server.seen;
    assert.ok(requests.lastIndexOf("GET /api/harness_bootstrap.php") < requests.indexOf("POST /oauth/revoke"),
      `revoke only once the bundle is fetched: ${requests.join(", ")}`);
    assert.doesNotMatch(r.stdout + r.stderr, new RegExp(REFRESH_HANDLE), "the refresh token is never printed");
    assert.doesNotMatch(r.stdout, /did not confirm/);
  }
});

test("a revocation the server refuses does not fail the install, and says the grant lapses on its own", async () => {
  const server = fakeProofmem(GATEWAY_KEY, { revokeStatus: 503 });
  const dir = mkdtempSync(join(tmpdir(), "bnl-revoke-fail-"));
  const r = await initThroughSignIn(server, dir);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(server.seen.revocations.length, 1);
  assert.ok(existsSync(join(dir, ".mcp.json")));
  assert.match(r.stdout, /did not confirm ending this sign-in's refresh grant/);
  assert.doesNotMatch(r.stdout + r.stderr, new RegExp(REFRESH_HANDLE));
});

test("a sign-in that ends in 'no subscription' still revokes its refresh grant before exiting", async () => {
  const server = fakeProofmem(IDENTITY_TOKEN, { exchangeStatus: 403 });
  const dir = mkdtempSync(join(tmpdir(), "bnl-revoke-403-"));
  const r = await initThroughSignIn(server, dir);
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /no ProofMEM\s+subscription attached/);
  assert.equal(server.seen.revocations.length, 1, `requests: ${server.seen.requests.join(", ")}`);
  assert.equal(existsSync(join(dir, ".mcp.json")), false);
});

/**
 * Through the gateway, /oauth/token answers 400 {"error":"access_denied"} when the Blue Note ID
 * sign-in worked but the account has no ProofMEM subscription or no verified email. Printed raw it
 * read as a failed login; the CLI must name both causes and where to fix each, and echo nothing
 * from the exchange. Any other token error keeps the raw status, so the mapping stays specific.
 */
test("a gateway access_denied at sign-in names both causes and where to fix them", async () => {
  const server = fakeProofmem(GATEWAY_KEY, { tokenError: "access_denied" });
  const dir = mkdtempSync(join(tmpdir(), "bnl-denied-"));
  const r = await initThroughSignIn(server, dir);
  assert.notEqual(r.code, 0);
  assert.ok(server.seen.verifier, "the code exchange reached /oauth/token");
  assert.match(r.stderr, /Blue Note ID signed you in/);
  assert.match(r.stderr, /no ProofMEM subscription\. Start one at https:\/\/proofmem\.test\/pricing\.php/);
  assert.match(r.stderr, /no verified email address\. Verify it at https:\/\/id\.bluenotelogic\.com/);
  assert.doesNotMatch(r.stderr, /token exchange failed|\{"error"/);
  const output = r.stdout + r.stderr;
  for (const material of [server.seen.verifier, "test-code", GATEWAY_KEY, REFRESH_HANDLE]) {
    assert.ok(!output.includes(material), "no token material is printed");
  }
  assert.ok(!server.seen.requests.includes("GET /api/harness_bootstrap.php"));
  assert.equal(existsSync(join(dir, ".mcp.json")), false);

  // On --device the same answer may also be a declined request (RFC 8628), so that is listed too,
  // and the message does not claim the sign-in worked.
  const device = await initThroughSignIn(fakeProofmem(GATEWAY_KEY, { tokenError: "access_denied" }),
    mkdtempSync(join(tmpdir(), "bnl-denied-device-")), ["--device"]);
  assert.notEqual(device.code, 0);
  assert.match(device.stderr, /declined on the approval page/);
  assert.match(device.stderr, /Start one at https:\/\/proofmem\.test\/pricing\.php/);
  assert.match(device.stderr, /Verify it at https:\/\/id\.bluenotelogic\.com/);
  assert.doesNotMatch(device.stderr, /signed you in|device authorization failed/);

  const other = await initThroughSignIn(fakeProofmem(GATEWAY_KEY, { tokenError: "invalid_scope" }),
    mkdtempSync(join(tmpdir(), "bnl-denied-other-")));
  assert.notEqual(other.code, 0);
  assert.match(other.stderr, /token exchange failed: 400 \{"error":"invalid_scope"\}/);
  assert.doesNotMatch(other.stderr, /pricing\.php/);
});

// --- ProofGit (`proofgit`, `init --proofgit`, `doctor --proofgit`) ------------------------------

const PROOFGIT_URL = "https://app.proofgit.com/api/v1/bnlgit/mcp";
const PROOFGIT_BEGIN = "# BEGIN @bluenotelogic/harness managed ProofGit MCP";

test("proofgit --dry-run writes nothing, contacts no server and shows the tokenless entry", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bnl-cli-"));
  const env = isolatedHome();
  const r = await run(["proofgit", "--codex", "--copilot", "--dir", dir, "--dry-run"], env);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /"proofgit-fleet"/);
  assert.match(r.stdout, /nothing was written/);
  assert.equal(existsSync(join(dir, ".mcp.json")), false);
  assert.equal(existsSync(join(env.HOME, ".copilot")), false);
  assert.equal(existsSync(join(env.HOME, ".codex")), false);
});

test("proofgit writes the three tokenless entries and ProofGit's three skills, and the doctor passes with no ProofMEM", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bnl-cli-"));
  const env = isolatedHome();
  // --claude: Claude Code's repo entry too, so all three are written (0.4.3).
  const r = await run(["proofgit", "--codex", "--copilot", "--claude", "--dir", dir], env);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /codex mcp login proofgit-fleet/);
  assert.match(r.stdout, /Agent mode/);

  const repo = readFileSync(join(dir, ".mcp.json"), "utf8");
  assert.deepEqual(JSON.parse(repo), { mcpServers: { "proofgit-fleet": { type: "http", url: PROOFGIT_URL } } });
  const copilot = JSON.parse(readFileSync(join(env.COPILOT_HOME, "mcp-config.json"), "utf8")).mcpServers["proofgit-fleet"];
  assert.equal(copilot.url, PROOFGIT_URL);
  assert.ok(copilot.tools.includes("list_bnlgit_cleanup_plans"));
  const codex = readFileSync(join(env.HOME, ".codex", "config.toml"), "utf8");
  assert.ok(codex.includes(PROOFGIT_BEGIN));
  assert.doesNotMatch(repo + codex, /Bearer|Authorization|bearer_token_env_var/);
  for (const root of [join(env.COPILOT_HOME, "skills"), join(env.HOME, ".agents", "skills")]) {
    assert.deepEqual(readdirSync(root).sort(), ["proofgit-search", "proofgit-steward", "proofgit-workflow"]);
  }

  const doctor = await run(["doctor", "--proofgit", "--codex", "--copilot", "--dir", dir], env);
  assert.equal(doctor.code, 0, doctor.stdout + doctor.stderr);
  assert.match(doctor.stdout, /ProofGit {6}ok/);
  const plain = await run(["doctor", "--dir", dir], env);
  assert.equal(plain.code, 0, plain.stdout + plain.stderr);
  assert.match(plain.stdout, /ProofGit {6}ok/);

  const again = await run(["proofgit", "--codex", "--copilot", "--claude", "--dir", dir], env);
  assert.equal(again.code, 0, again.stderr);
  assert.doesNotMatch(again.stdout, /^\s+(create|update) /m, "a rerun changes nothing");
});

test("proofgit refuses ProofMEM-only flags and a plain-http forge that is not this machine", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bnl-cli-"));
  for (const args of [["--token", "cmem_unused"], ["--hooks"], ["--mint-token"], ["--server-name", "x"]]) {
    const r = await run(["proofgit", "--dir", dir, ...args]);
    assert.notEqual(r.code, 0, args.join(" "));
    assert.match(r.stderr, /is for `init`/);
  }
  // A user:password@ part would land in a .mcp.json meant to be committed: refused, never echoed.
  for (const withUser of ["https://user:s3cret-value@forge.example", "http://user:s3cret-value@forge.example", "https://s3cret-value@forge.example"]) {
    const r = await run(["proofgit", "--dir", dir, "--proofgit-url", withUser, "--dry-run"]);
    assert.notEqual(r.code, 0, withUser);
    assert.match(r.stderr, /must not carry a user name or password/);
    assert.doesNotMatch(r.stdout + r.stderr, /s3cret-value/, "the credential is never printed");
  }
  const unparsable = await run(["proofgit", "--dir", dir, "--proofgit-url", "https://user:s3cret-value@"]);
  assert.notEqual(unparsable.code, 0);
  assert.match(unparsable.stderr, /wants a URL such as/);
  assert.doesNotMatch(unparsable.stdout + unparsable.stderr, /s3cret-value/, "not even in the parse error");
  assert.equal(existsSync(join(dir, ".mcp.json")), false);
  const http = await run(["proofgit", "--dir", dir, "--proofgit-url", "http://forge.example"]);
  assert.notEqual(http.code, 0);
  assert.match(http.stderr, /must be https/);
  const local = await run(["proofgit", "--dir", dir, "--proofgit-url", "http://127.0.0.1:3000/", "--dry-run"]);
  assert.equal(local.code, 0, local.stderr);
  assert.match(local.stdout, /http:\/\/127\.0\.0\.1:3000\/api\/v1\/bnlgit\/mcp/);
  assert.equal(existsSync(join(dir, ".mcp.json")), false);
});

test("proofgit leaves a token-bearing proofgit-fleet entry alone and says so", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bnl-cli-"));
  const card = JSON.stringify({ mcpServers: { "proofgit-fleet": { type: "http", url: PROOFGIT_URL, headers: { Authorization: "Bearer ${PROOFGIT_TOKEN}" } } } });
  writeFileSync(join(dir, ".mcp.json"), card);
  const r = await run(["proofgit", "--dir", dir]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /SKIP .*\.mcp\.json[\s\S]*left untouched/);
  assert.equal(readFileSync(join(dir, ".mcp.json"), "utf8"), card);
});

test("init --proofgit adds ProofGit beside ProofMEM: one change per file, both servers, both Codex blocks", async () => {
  await withServer(bootstrapHandler, async (url) => {
    const dir = mkdtempSync(join(tmpdir(), "bnl-cli-"));
    const env = isolatedHome();
    const r = await run(
      ["init", "--url", url, "--token", "cmem_stub_token_for_tests", "--dir", dir, "--codex", "--copilot", "--proofgit", "--claude"],
      env
    );
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout.split("\n").filter((l) => /^\s+(create|update|same) .*\.mcp\.json$/.test(l)).length, 1);
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(dir, ".mcp.json"), "utf8")).mcpServers).sort(), ["proofgit-fleet", "proofmem"]);
    const copilot = JSON.parse(readFileSync(join(env.COPILOT_HOME, "mcp-config.json"), "utf8")).mcpServers;
    assert.deepEqual(Object.keys(copilot).sort(), ["proofgit-fleet", "proofmem"]);
    const codex = readFileSync(join(env.HOME, ".codex", "config.toml"), "utf8");
    assert.equal(codex.split("# BEGIN @bluenotelogic/harness managed MCP").length - 1, 1);
    assert.equal(codex.split(PROOFGIT_BEGIN).length - 1, 1);
    assert.match(r.stdout, /codex mcp login proofgit-fleet/);

    const doctor = await run(["doctor", "--codex", "--copilot", "--dir", dir], env);
    assert.equal(doctor.code, 0, doctor.stdout + doctor.stderr);
    assert.match(doctor.stdout, /ProofGit {6}ok/);
    assert.match(doctor.stdout, /Codex config  ok/);

    // Without --claude the same run leaves the repository alone: ProofGit goes to Codex and Copilot only.
    const userOnly = mkdtempSync(join(tmpdir(), "bnl-cli-"));
    const env2 = isolatedHome();
    const u = await run(
      ["init", "--url", url, "--token", "cmem_stub_token_for_tests", "--dir", userOnly, "--codex", "--copilot", "--proofgit"],
      env2
    );
    assert.equal(u.code, 0, u.stderr);
    assert.equal(existsSync(join(userOnly, ".mcp.json")), false, "no repo file without --claude");
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(env2.COPILOT_HOME, "mcp-config.json"), "utf8")).mcpServers).sort(), ["proofgit-fleet", "proofmem"]);
    assert.doesNotMatch(u.stdout, /Claude Code: open /, "no Claude Code sign-in step for ProofGit either");
    const checked = await run(["doctor", "--proofgit", "--codex", "--copilot", "--dir", userOnly], env2);
    assert.equal(checked.code, 0, checked.stdout + checked.stderr);
    assert.match(checked.stdout, /ProofGit {6}ok/);
    assert.match(checked.stdout, /repo config\s+not set up \(skipped\); run `init --claude`/);
  });
});

test("init refuses --server-name proofgit-fleet together with --proofgit", async () => {
  const r = await run(["init", "--token", "cmem_unused", "--proofgit", "--server-name", "proofgit-fleet", "--dir", mkdtempSync(join(tmpdir(), "bnl-cli-"))]);
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /is the ProofGit server's key/);
});

// A bare `npx @bluenotelogic/harness` started in a home folder wrote ~/.mcp.json (2026-11-21), which
// every Claude Code session started there then offered. Without --dir, init and proofgit refuse the
// home folder and folders outside git; --dir stays the way to configure any folder on purpose.
test("without --dir, init and proofgit refuse the home folder and a folder outside git, before any request", async () => {
  const calls = [];
  await withServer(trackingBootstrapHandler(calls), async (url) => {
    const env = { ...isolatedHome(), HARNESS_HOME: "" };
    // A home that is itself a repository (dotfiles) is still home: only the home check can catch it.
    mkdirSync(join(env.HOME, ".git"));
    const homes = process.platform === "win32" ? [env.HOME, env.HOME.toUpperCase()] : [env.HOME];
    const commands = [["init", "--url", url, "--token", "cmem_stub_token_for_tests"], ["proofgit"]];
    for (const cwd of homes) {
      for (const args of commands) {
        const r = await run(args, env, cwd);
        assert.notEqual(r.code, 0, `${args[0]} started in ${cwd} must refuse`);
        assert.match(r.stderr, new RegExp(`is your home folder, and \`${args[0]}\` writes \\.mcp\\.json`));
        assert.match(r.stderr, /Nothing was written\. Run it again from your project's folder/);
        assert.match(r.stderr, /--dir <path> \(--dir \. uses this one\)/);
        assert.match(r.stderr, args[0] === "init"
          ? /Codex, Copilot and Antigravity alone \(--codex, --copilot, --antigravity, without --claude\) need no repository/
          : /Codex and Copilot alone \(--codex, --copilot, without --claude\) need no repository/);
      }
    }
    assert.equal(existsSync(join(env.HOME, ".mcp.json")), false, "nothing was written in the home folder");

    const outside = mkdtempSync(join(tmpdir(), "bnl-nogit-"));
    if (findRepoRoot(outside) === null) {
      for (const args of commands) {
        const r = await run(args, env, outside);
        assert.notEqual(r.code, 0, `${args[0]} outside git must refuse`);
        assert.match(r.stderr, new RegExp(`is not inside a git repository, and \`${args[0]}\` writes`));
      }
      assert.equal(existsSync(join(outside, ".mcp.json")), false, "nothing was written outside git");
    }
    assert.deepEqual(calls, [], "no request reached the server, so nobody signed in");
  });
});

test("inside a git repository, or with --dir naming the folder, init and proofgit still write .mcp.json", async () => {
  await withServer(bootstrapHandler, async (url) => {
    const env = { ...isolatedHome(), HARNESS_HOME: "" };
    const repo = mkdtempSync(join(tmpdir(), "bnl-repo-"));
    mkdirSync(join(repo, ".git"));
    const sub = join(repo, "packages", "app");
    mkdirSync(sub, { recursive: true });

    // No --dir: the folder it starts in, anywhere inside the repository.
    let r = await run(["init", "--url", url, "--token", "cmem_stub_token_for_tests"], env, sub);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(JSON.parse(readFileSync(join(sub, ".mcp.json"), "utf8")).mcpServers.proofmem.url, "https://proofmem.com/mcp");
    r = await run(["proofgit"], env, repo);
    assert.equal(r.code, 0, r.stderr);
    assert.ok(JSON.parse(readFileSync(join(repo, ".mcp.json"), "utf8")).mcpServers["proofgit-fleet"], "proofgit wrote its server");

    // --dir is the explicit choice: the home folder and a folder outside git are configured.
    r = await run(["init", "--url", url, "--token", "cmem_stub_token_for_tests", "--dir", env.HOME], env, repo);
    assert.equal(r.code, 0, r.stderr);
    assert.ok(existsSync(join(env.HOME, ".mcp.json")), "--dir <home> writes there");
    const outside = mkdtempSync(join(tmpdir(), "bnl-nogit-"));
    r = await run(["proofgit", "--dir", "."], env, outside);
    assert.equal(r.code, 0, r.stderr);
    assert.ok(existsSync(join(outside, ".mcp.json")), "--dir . writes into the current folder");
  });
});

// --- Claude Code is configured only when it is a target (0.4.3) ---------------------------------
// `init --copilot` always wrote a repo .mcp.json `proofmem` entry with no tools list. A same-named
// workspace entry wins in Copilot, so the run undid its own user-level Copilot entry in that
// repository, and `doctor --copilot` then warned about the file init had just written. Now the repo
// file is Claude Code's alone: written with no agent named (as before) or with --claude.

test("init --copilot, --codex or both writes only user-level files, and needs no repository", async () => {
  await withServer(bootstrapHandler, async (url) => {
    for (const agents of [["--copilot"], ["--codex"], ["--copilot", "--codex"]]) {
      const env = { ...isolatedHome(), HARNESS_HOME: "" };
      mkdirSync(join(env.HOME, ".git")); // a dotfiles home: still home
      const outside = mkdtempSync(join(tmpdir(), "bnl-nogit-"));
      // Started without --dir in the home folder and in a folder outside git: both refused before 0.4.3.
      for (const cwd of [env.HOME, outside]) {
        const r = await run(["init", "--url", url, "--token", "cmem_stub_token_for_tests", ...agents], env, cwd);
        assert.equal(r.code, 0, `${agents.join(" ")} in ${cwd}: ${r.stderr}`);
        assert.equal(existsSync(join(cwd, ".mcp.json")), false, `${agents.join(" ")}: no .mcp.json in ${cwd}`);
        assert.match(r.stdout, /NOTE Claude Code was not configured \(no \.mcp\.json written\): add --claude to also configure Claude Code in this repository\./);
        assert.doesNotMatch(r.stdout, /Your \.mcp\.json carries no token|server appears automatically/, "no Claude Code steps");
      }
      assert.deepEqual(readdirSync(outside), [], `${agents.join(" ")}: nothing at all in the folder outside git`);
      if (agents.includes("--copilot")) assert.ok(existsSync(join(env.COPILOT_HOME, "mcp-config.json")), "Copilot's config is written");
      if (agents.includes("--codex")) assert.ok(existsSync(join(env.CODEX_HOME, "config.toml")), "Codex's config is written");
      const dry = await run(["init", "--url", url, "--token", "cmem_stub_token_for_tests", "--dry-run", ...agents], env, outside);
      assert.equal(dry.code, 0, dry.stderr);
      assert.doesNotMatch(dry.stdout, /\.mcp\.json$/m, "a dry run plans no repo file either");
      assert.match(dry.stdout, /NOTE Claude Code was not configured/, "and says so");
    }
  });
});

test("--claude configures Claude Code beside --copilot, keeps the home-folder guard, and the doctor names the override", async () => {
  await withServer(bootstrapHandler, async (url) => {
    const env = { ...isolatedHome(), HARNESS_HOME: "" };
    const refused = await run(["init", "--url", url, "--token", "cmem_stub_token_for_tests", "--copilot", "--claude"], env, env.HOME);
    assert.notEqual(refused.code, 0, "a repo file is written, so the home folder is refused again");
    assert.match(refused.stderr, /is your home folder, and `init` writes \.mcp\.json/);
    assert.equal(existsSync(env.COPILOT_HOME), false, "refused before anything was written");

    const dir = mkdtempSync(join(tmpdir(), "bnl-cli-"));
    const r = await run(["init", "--url", url, "--token", "cmem_stub_token_for_tests", "--dir", dir, "--copilot", "--claude"], env);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, ".mcp.json"), "utf8")), BUNDLE.mcp_json, "the same tokenless repo entry as a plain init");
    assert.ok(JSON.parse(readFileSync(join(env.COPILOT_HOME, "mcp-config.json"), "utf8")).mcpServers.proofmem.tools.length > 0);
    assert.match(r.stdout, /1\. Open .* in your editor/);
    assert.doesNotMatch(r.stdout, /NOTE Claude Code was not configured/);
    const doctor = await run(["doctor", "--copilot", "--claude", "--dir", dir], env);
    assert.equal(doctor.code, 0, doctor.stdout + doctor.stderr);
    assert.match(doctor.stdout, /repo config\s+ok/);
    assert.match(doctor.stdout, /WARN .*defines 'proofmem' too: in this repo Copilot uses that entry/);
  });
});

test("doctor: with Copilot set up a missing .mcp.json reads 'not set up'; --claude makes it a failure", async () => {
  await withServer(bootstrapHandler, async (url) => {
    const dir = mkdtempSync(join(tmpdir(), "bnl-cli-"));
    const env = { ...isolatedHome(), HARNESS_HOME: "" };
    const install = await run(["init", "--url", url, "--token", "cmem_stub_token_for_tests", "--dir", dir, "--copilot"], env);
    assert.equal(install.code, 0, install.stderr);
    for (const args of [["doctor", "--copilot", "--dir", dir], ["doctor", "--dir", dir]]) {
      const r = await run(args, env);
      assert.equal(r.code, 0, `${args.join(" ")}: ${r.stdout}${r.stderr}`);
      assert.match(r.stdout, /repo config\s+not set up \(skipped\); run `init --claude` to add Claude Code in this repo/);
      assert.doesNotMatch(r.stdout, /defines 'proofmem' too/, "no warning about a file init never wrote");
    }
    const claude = await run(["doctor", "--copilot", "--claude", "--dir", dir], env);
    assert.notEqual(claude.code, 0);
    assert.match(claude.stdout, /repo config\s+FAIL/);
    assert.match(claude.stderr, /\.mcp\.json is missing; run `init` in this repo/);
  });
});

test("--claude is for init, proofgit and doctor only", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bnl-cli-"));
  for (const args of [["connect", "--claude"], ["doctor", "--repo", "--claude"], ["skills", "render", "--variant", "proofmem", "--out", dir, "--claude"]]) {
    const r = await run([...args, "--dir", dir]);
    assert.notEqual(r.code, 0, args.join(" "));
    assert.match(r.stderr, /--claude is for `init`, `proofgit` and `doctor`/, args.join(" "));
  }
  assert.deepEqual(readdirSync(dir), [], "nothing was written by any refused run");
});

// The same rule for every agent target (0.4.3): Antigravity's plugin, and `proofgit --copilot` /
// `--codex`, are user-level, so without --claude they write no repo .mcp.json and need no repository.
test("init --antigravity writes only user-level files without --claude, and a plain doctor accepts that", async () => {
  await withServer(bootstrapHandler, async (url) => {
    const fixture = antigravityFixture();
    mkdirSync(join(fixture.env.HOME, ".git")); // a dotfiles home: still home
    const args = ["init", "--url", url, "--token", "cmem_stub_token_for_tests", "--antigravity",
      "--antigravity-home", fixture.configHome, "--harness-home", fixture.harnessHome];
    const fromHome = await run(args, fixture.env, fixture.env.HOME);
    assert.equal(fromHome.code, 0, fromHome.stderr);
    assert.equal(existsSync(join(fixture.env.HOME, ".mcp.json")), false, "no repo file in the home folder");
    assert.ok(existsSync(join(fixture.configHome, "plugins", "proofmem", "plugin.json")), "the plugin is installed");
    assert.match(fromHome.stdout, /NOTE Claude Code was not configured \(no \.mcp\.json written\)/);
    assert.match(fromHome.stdout, /1\. Restart Antigravity/, "its step is the first one");
    for (const doctorArgs of [["doctor", "--dir", fixture.dir], ["doctor", "--antigravity", "--antigravity-home", fixture.configHome, "--harness-home", fixture.harnessHome, "--dir", fixture.dir]]) {
      const doctor = await run(doctorArgs, { ...fixture.env, ANTIGRAVITY_CONFIG_HOME: fixture.configHome });
      assert.equal(doctor.code, 0, `${doctorArgs.join(" ")}: ${doctor.stdout}${doctor.stderr}`);
      assert.match(doctor.stdout, /repo config\s+not set up \(skipped\); run `init --claude`/);
    }

    const withClaude = await run([...args, "--dir", fixture.dir, "--claude"], fixture.env);
    assert.equal(withClaude.code, 0, withClaude.stderr);
    assert.deepEqual(JSON.parse(readFileSync(join(fixture.dir, ".mcp.json"), "utf8")), BUNDLE.mcp_json, "--claude writes it");
  });
});

test("proofgit --copilot or --codex writes only user-level files without --claude, from any folder; the doctor accepts that", async () => {
  const env = { ...isolatedHome(), HARNESS_HOME: "" };
  mkdirSync(join(env.HOME, ".git"));
  const outside = mkdtempSync(join(tmpdir(), "bnl-nogit-"));
  for (const [agents, cwd] of [[["--copilot"], env.HOME], [["--codex"], outside], [["--codex", "--copilot"], outside]]) {
    const r = await run(["proofgit", ...agents], env, cwd);
    assert.equal(r.code, 0, `${agents.join(" ")} in ${cwd}: ${r.stderr}`);
    assert.equal(existsSync(join(cwd, ".mcp.json")), false, `${agents.join(" ")}: no .mcp.json in ${cwd}`);
    assert.doesNotMatch(r.stdout, /Claude Code: open /, "no Claude Code sign-in step");
    assert.match(r.stdout, /NOTE Claude Code was not configured \(no \.mcp\.json written\): add --claude/);
  }
  assert.deepEqual(readdirSync(outside), [], "nothing at all in the folder outside git");
  assert.ok(JSON.parse(readFileSync(join(env.COPILOT_HOME, "mcp-config.json"), "utf8")).mcpServers["proofgit-fleet"]);
  assert.ok(readFileSync(join(env.CODEX_HOME, "config.toml"), "utf8").includes(PROOFGIT_BEGIN));
  const dry = await run(["proofgit", "--copilot", "--dry-run"], env, outside);
  assert.equal(dry.code, 0, dry.stderr);
  assert.match(dry.stdout, /NOTE Claude Code was not configured/);

  const repo = mkdtempSync(join(tmpdir(), "bnl-cli-"));
  for (const args of [["doctor", "--dir", repo], ["doctor", "--proofgit", "--codex", "--copilot", "--dir", repo]]) {
    const doctor = await run(args, env);
    assert.equal(doctor.code, 0, `${args.join(" ")}: ${doctor.stdout}${doctor.stderr}`);
    assert.match(doctor.stdout, /ProofGit {6}ok/);
    assert.match(doctor.stdout, /repo config\s+not set up \(skipped\)/);
  }
  const claude = await run(["proofgit", "--copilot", "--claude", "--dir", repo], env);
  assert.equal(claude.code, 0, claude.stderr);
  assert.ok(JSON.parse(readFileSync(join(repo, ".mcp.json"), "utf8")).mcpServers["proofgit-fleet"], "--claude writes the repo entry");
  assert.match(claude.stdout, /Claude Code: open /);
  const refused = await run(["proofgit", "--copilot", "--claude"], env, env.HOME);
  assert.notEqual(refused.code, 0, "--claude writes a repo file, so the home folder is refused again");
  assert.match(refused.stderr, /is your home folder, and `proofgit` writes \.mcp\.json/);
});

// --- ProofMEM's mint rule (2026-11-28) ---------------------------------------------------------
// A fresh Blue Note ID sign-in key may mint exactly ONE key, the hook key; every other mint by it is
// 403 mint_not_allowed, and the console's Harness connect key (--token) mints as before.

/** A bootstrap stub that mints for the stub token, refusing with 403 mint_not_allowed from mint `refuseFrom`. */
function refusingMints(refuseFrom) {
  const state = { mints: 0 };
  state.handler = (req, res) => {
    const mint = new URL(req.url, "http://x").searchParams.get("mint_token") === "1";
    if (!mint || req.headers.authorization !== "Bearer cmem_stub_token_for_tests") return bootstrapHandler(req, res);
    state.mints += 1;
    if (state.mints >= refuseFrom) {
      res.writeHead(403, { "content-type": "application/json" }).end(JSON.stringify({
        error: "This key cannot mint a harness key: it lacks harness:write. Use the connect key from the console's Harness page (Mint harness token).",
        code: "mint_not_allowed",
      }));
      return;
    }
    const token = { value: `cmem_minted_${state.mints}_abcdef0123456789`, label: `harness-bootstrap #${state.mints}`, expires_at: MINT_EXPIRES_SERVER };
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ...BUNDLE, token }));
  };
  return state;
}

/** True when nothing was installed in this isolated home. */
function nothingInstalled(env) {
  return [env.PROOFMEM_HOME, env.COPILOT_HOME, join(env.CODEX_HOME, ".env"), join(env.CODEX_HOME, "config.toml")].every((p) => !existsSync(p));
}

const flatText = (text) => text.replace(/\s+/g, " ");

test("a sign-in run with hooks mints exactly once, and that one key is the hook key every target shares", async () => {
  const server = fakeProofmem(GATEWAY_KEY);
  const dir = mkdtempSync(join(tmpdir(), "bnl-signin-hooks-"));
  const home = isolatedHome();
  const r = await initThroughSignIn(server, dir, ["--copilot", "--codex", "--hooks"], home);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(server.seen.mints.map((m) => m.minted), [true], "one mint request, and it was the allowed one");
  const key = readFileSync(join(home.PROOFMEM_HOME, "hook-token"), "utf8").trim();
  assert.match(key, /^cmem_signin_hook_key_1_/);
  for (const config of [join(home.COPILOT_HOME, "proofmem", "config.json"), join(home.CODEX_HOME, "proofmem", "config.json")]) {
    assert.equal(JSON.parse(readFileSync(config, "utf8")).hookTokenFile, join(home.PROOFMEM_HOME, "hook-token"), config);
  }
  assert.doesNotMatch(r.stdout + r.stderr, /cmem_signin_hook_key/, "the key is never printed");
  assert.equal(server.seen.revocations.length, 1, "the sign-in's refresh grant is still ended");
});

test("--mint-token without --token stops before signing in: it needs a console Harness connect key", async () => {
  const calls = [];
  await withServer(trackingBootstrapHandler(calls), async (url) => {
    for (const extra of [["--codex"], ["--copilot", "--hooks"], ["--codex", "--dry-run"], ["--device"]]) {
      const env = isolatedHome();
      const dir = mkdtempSync(join(tmpdir(), "bnl-cli-"));
      const r = await run(["init", "--url", url, "--dir", dir, "--mint-token", ...extra], env);
      assert.notEqual(r.code, 0, extra.join(" "));
      const msg = flatText(r.stderr);
      assert.match(msg, /--mint-token needs a console Harness connect key: a Blue Note ID sign-in may mint only one key, the memory hooks' hook key/, extra.join(" "));
      assert.match(msg, /open the ProofMEM console's Harness page, http:\/\/127\.0\.0\.1:\d+\/app\/harness\.php, and choose Mint harness token\. Then run this command again with --token <that key> --mint-token\./);
      assert.match(msg, /Nothing was written, and nobody was signed in\./);
      assert.ok(nothingInstalled(env) && !existsSync(join(dir, ".mcp.json")), "nothing was written");
    }
    assert.deepEqual(calls, [], "no request reached the server: no discovery, no sign-in, no mint");
  });
  // Through the real sign-in path too: the fake gateway sees nothing at all.
  const server = fakeProofmem(GATEWAY_KEY);
  const r = await initThroughSignIn(server, mkdtempSync(join(tmpdir(), "bnl-signin-mt-")), ["--codex", "--mint-token"]);
  assert.notEqual(r.code, 0);
  assert.deepEqual(server.seen.requests, [], "refused before discovery");
});

test("a 403 mint_not_allowed on the second mint is one clear paragraph: console path, --token, the unsaved key; nothing written", async () => {
  const stub = refusingMints(2);
  await withServer(stub.handler, async (url) => {
    const env = isolatedHome();
    const dir = mkdtempSync(join(tmpdir(), "bnl-cli-"));
    const r = await run(["init", "--url", url, "--token", "cmem_stub_token_for_tests", "--dir", dir, "--copilot", "--hooks", "--mint-token"], env);
    assert.notEqual(r.code, 0);
    assert.equal(stub.mints, 2, "the hook key first, then the refused Codex token");
    const msg = flatText(r.stderr);
    assert.match(msg, /ProofMEM minted the hook key, then refused the second key this run needs \(--mint-token's Codex token\) with 403 mint_not_allowed\./);
    assert.match(msg, /ProofMEM said: "This key cannot mint a harness key: it lacks harness:write\./);
    assert.match(msg, /Get a key that may mint: open the ProofMEM console's Harness page, http:\/\/127\.0\.0\.1:\d+\/app\/harness\.php, and choose Mint harness token\. Then run this command again with --token <that key>\. Nothing was written\./);
    assert.match(msg, /The key minted before the refusal \(labelled "harness-bootstrap #1"\) was not saved; revoke it at http:\/\/127\.0\.0\.1:\d+\/app\/keys\.php\./);
    assert.doesNotMatch(r.stdout + r.stderr, /cmem_minted|cmem_stub_token/, "no key is printed");
    assert.doesNotMatch(r.stderr, /bootstrap fetch failed|^\s+at /m, "no raw 403 and no stack trace");
    assert.ok(nothingInstalled(env) && !existsSync(join(dir, ".mcp.json")), "nothing was written");
  });
});

test("a 403 mint_not_allowed on the first mint, with --token or through a sign-in, is the same clear paragraph", async () => {
  const stub = refusingMints(1);
  await withServer(stub.handler, async (url) => {
    const env = isolatedHome();
    const r = await run(["init", "--url", url, "--token", "cmem_stub_token_for_tests", "--copilot", "--hooks"], env);
    assert.notEqual(r.code, 0);
    const msg = flatText(r.stderr);
    assert.match(msg, /ProofMEM would not mint a key with the key given to --token \(403 mint_not_allowed\): only a console Harness connect key may mint\./);
    assert.match(msg, /choose Mint harness token\. Then run this command again with --token <that key>\. Nothing was written\./);
    assert.doesNotMatch(msg, /was not saved/, "nothing was minted, so nothing is unsaved");
    assert.doesNotMatch(r.stderr, /bootstrap fetch failed|^\s+at /m);
    assert.ok(nothingInstalled(env));
  });

  // A sign-in the server will not let mint (here, the C0 rule: none at all).
  const server = fakeProofmem(GATEWAY_KEY, { mintRule: "refuse" });
  const home = isolatedHome();
  const r = await initThroughSignIn(server, mkdtempSync(join(tmpdir(), "bnl-signin-refused-")), ["--copilot", "--hooks"], home);
  assert.notEqual(r.code, 0);
  const msg = flatText(r.stderr);
  assert.match(msg, /Blue Note ID signed you in, but ProofMEM would not let this sign-in mint the memory hooks' key \(403 mint_not_allowed\)\. A sign-in may mint one hook key, right after signing in\./);
  assert.match(msg, /https:\/\/proofmem\.test\/app\/harness\.php, and choose Mint harness token\. Then run this command again with --token <that key>\./);
  assert.doesNotMatch(r.stdout + r.stderr, /cmem_gateway_session_key|pmrt_/, "neither the sign-in key nor its refresh handle is printed");
  assert.equal(server.seen.revocations.length, 1, "the refresh grant is ended before the message");
  assert.ok(nothingInstalled(home));
});

// ---------------------------------------------------------------------------------------------
// The egress guard's allowlist (src/egress.ts): init proposes the repository's remotes, writes them
// only with --egress-allowlist and only adds; with no allowlist the plugin runs IOC-only.
// ---------------------------------------------------------------------------------------------

function egressRepo(fixture, remotes) {
  const env = { ...process.env, ...fixture.env };
  execFileSync("git", ["init", "-q", fixture.dir], { env });
  for (const [name, url] of remotes) execFileSync("git", ["-C", fixture.dir, "remote", "add", name, url], { env });
  return join(fixture.env.USERPROFILE, ".claude", "security", "egress-allowlist.json");
}

const agInit = (url, fixture, extra = []) => [
  "init", "--url", url, "--token", "cmem_stub_token_for_tests", "--dir", fixture.dir,
  "--antigravity", "--antigravity-home", fixture.configHome, "--harness-home", fixture.harnessHome, ...extra,
];
const agDoctor = (fixture) => [
  "doctor", "--dir", fixture.dir, "--antigravity", "--antigravity-home", fixture.configHome, "--harness-home", fixture.harnessHome,
];
const pluginConfigOf = (fixture) =>
  JSON.parse(readFileSync(join(fixture.configHome, "plugins", "proofmem", "harness-home.json"), "utf8"));

test("init --antigravity with no allowlist: IOC-only, the remotes proposed, nothing written, a campaign remote named", async () => {
  await withServer(bootstrapHandler, async (url) => {
    const fixture = antigravityFixture();
    const allowlist = egressRepo(fixture, [
      ["origin", "https://git.acme.example/acme/app.git"],
      ["backup", "https://backup@gitcopies.com/team/app.git"],
    ]);
    const r = await run(agInit(url, fixture), fixture.env);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(pluginConfigOf(fixture).egressMissingAllowlist, "ioc-only");
    assert.equal(existsSync(allowlist), false, "the allowlist is written only with --egress-allowlist");
    const out = flatText(r.stdout);
    assert.match(out, /checks every command and file edit in Antigravity/);
    assert.match(out, /IOC-only mode/);
    assert.match(out, /--egress-allowlist\. It adds git\.acme\.example\/acme to /);
    assert.doesNotMatch(out, /gitcopies/, "a campaign host is never proposed");
    assert.match(flatText(r.stderr), /WARNING: remote "backup" .* points at gitcopies\.com, a known exfiltration domain/);
    assert.doesNotMatch(r.stdout + r.stderr, /backup@/, "a remote URL is never printed");

    const doctor = await run(agDoctor(fixture), fixture.env);
    assert.equal(doctor.code, 0, doctor.stderr);
    assert.match(doctor.stdout, /egress\s+IOC-only: no allowlist yet/);
  });
});

test("--egress-allowlist creates the allowlist, then only adds to it; the plugin is then strict", async () => {
  await withServer(bootstrapHandler, async (url) => {
    const fixture = antigravityFixture();
    const allowlist = egressRepo(fixture, [["origin", "https://git.acme.example/acme/app.git"]]);

    const dry = await run(agInit(url, fixture, ["--dry-run", "--egress-allowlist"]), fixture.env);
    assert.equal(dry.code, 0, dry.stderr);
    assert.ok(dry.stdout.includes(allowlist), "the dry run shows the file it would create");
    assert.equal(existsSync(allowlist), false, "--dry-run writes nothing");

    const first = await runAsPerson(agInit(url, fixture, ["--egress-allowlist"]), fixture.env);
    assert.equal(first.code, 0, first.stderr);
    assert.match(flatText(first.stdout), /--egress-allowlist would let coding agents on this machine push code to: git\.acme\.example\/acme It adds them to .* Type "yes" to add them:/);
    const created = JSON.parse(readFileSync(allowlist, "utf8"));
    assert.deepEqual(created.git, ["git.acme.example/acme"]);
    assert.deepEqual(created.hosts, []);
    assert.ok(Array.isArray(created._readme));
    assert.match(flatText(first.stdout), /refuses every git remote not on this list, in every repository on this machine/);
    assert.equal(pluginConfigOf(fixture).egressMissingAllowlist, undefined, "with an allowlist, a deleted file is refused, not bypassed");
    const doctor = await run(agDoctor(fixture), fixture.env);
    assert.equal(doctor.code, 0, doctor.stderr);
    assert.match(doctor.stdout, /egress\s+allowlist .*\(1 git entry\)/);

    // A person's own edits stay; a re-run with nothing new changes nothing; without the flag nothing is touched.
    const edited = { note: "mine", git: ["git.acme.example/acme", "github.com/acme"], hosts: ["*.acme.example"], ioc: [] };
    writeFileSync(allowlist, `${JSON.stringify(edited, null, 2)}\n`, "utf8");
    const before = readFileSync(allowlist, "utf8");
    // Nothing to add, so nothing to ask: this run has no terminal, and that is fine.
    assert.equal((await run(agInit(url, fixture, ["--egress-allowlist"]), fixture.env)).code, 0);
    assert.equal(readFileSync(allowlist, "utf8"), before);
    execFileSync("git", ["-C", fixture.dir, "remote", "add", "tools", "git@git.acme.example:tools/build.git"], { env: { ...process.env, ...fixture.env } });
    const plain = await run(agInit(url, fixture), fixture.env);
    assert.equal(plain.code, 0, plain.stderr);
    assert.equal(readFileSync(allowlist, "utf8"), before, "without --egress-allowlist the file is never written");
    assert.match(flatText(plain.stdout), /It adds git\.acme\.example\/tools to /);
    assert.equal(pluginConfigOf(fixture).egressMissingAllowlist, undefined);

    assert.equal((await runAsPerson(agInit(url, fixture, ["--egress-allowlist"]), fixture.env)).code, 0);
    const merged = JSON.parse(readFileSync(allowlist, "utf8"));
    assert.deepEqual(Object.keys(merged), ["note", "git", "hosts", "ioc"]);
    assert.deepEqual(merged.git, ["git.acme.example/acme", "github.com/acme", "git.acme.example/tools"]);
    assert.deepEqual(merged.hosts, ["*.acme.example"]);
  });
});

test("--egress-allowlist asks a person at a terminal: with no terminal, or no \"yes\", nothing is written and no one signs in", async () => {
  const calls = [];
  await withServer(trackingBootstrapHandler(calls), async (url) => {
    const fixture = antigravityFixture();
    const allowlist = egressRepo(fixture, [["origin", "https://git.acme.example/acme/app.git"]]);

    // An agent or a script started it: there is no terminal to ask in, so it refuses without asking.
    const piped = await run(agInit(url, fixture, ["--egress-allowlist"]), fixture.env);
    assert.equal(piped.code, 1, piped.stdout + piped.stderr);
    assert.match(flatText(piped.stderr), /a person confirms it in a terminal\. This run has no terminal to ask in .*nothing was changed\. Run it yourself in a terminal\./);
    assert.doesNotMatch(piped.stdout, /Type "yes"/, "nothing is asked where no one can answer");
    assert.equal(existsSync(allowlist), false);

    // A person who answers anything but "yes", or whose input ends, saw the list and changed nothing.
    for (const answer of ["no\n", "y\n", "yes please\n", "\n", ""]) {
      const declined = await runAsPerson(agInit(url, fixture, ["--egress-allowlist"]), fixture.env, answer);
      assert.equal(declined.code, 1, `answer ${JSON.stringify(answer)}: ${declined.stdout}${declined.stderr}`);
      assert.match(flatText(declined.stdout), /push code to: git\.acme\.example\/acme It adds them to /);
      assert.match(flatText(declined.stderr), /--egress-allowlist was not confirmed .*nothing was changed/);
      assert.equal(existsSync(allowlist), false, `answer ${JSON.stringify(answer)}`);
    }
    assert.deepEqual(calls, [], "a refused run never signs in");
    assert.equal(existsSync(join(fixture.configHome, "plugins", "proofmem")), false, "nor installs anything");

    // A dry run needs no terminal: it shows what it would add and writes nothing.
    const dry = await run(agInit(url, fixture, ["--egress-allowlist", "--dry-run"]), fixture.env);
    assert.equal(dry.code, 0, dry.stdout + dry.stderr);
    assert.ok(dry.stdout.includes(allowlist));
    assert.equal(existsSync(allowlist), false);

    // "yes" is read without case or surrounding spaces.
    const yes = await runAsPerson(agInit(url, fixture, ["--egress-allowlist"]), fixture.env, "  YES \n");
    assert.equal(yes.code, 0, yes.stdout + yes.stderr);
    assert.deepEqual(JSON.parse(readFileSync(allowlist, "utf8")).git, ["git.acme.example/acme"]);
  });
});

test("--egress-allowlist refuses before anyone signs in: an unreadable allowlist, no remotes, or another command", async () => {
  const calls = [];
  await withServer(trackingBootstrapHandler(calls), async (url) => {
    const fixture = antigravityFixture();
    const allowlist = egressRepo(fixture, [["origin", "https://git.acme.example/acme/app.git"]]);
    mkdirSync(join(fixture.env.USERPROFILE, ".claude", "security"), { recursive: true });
    writeFileSync(allowlist, "{ not json", "utf8");
    const broken = await run(agInit(url, fixture, ["--egress-allowlist"]), fixture.env);
    assert.equal(broken.code, 1);
    assert.match(flatText(broken.stderr), /--egress-allowlist: .*not valid JSON.*nothing was changed/);
    assert.equal(readFileSync(allowlist, "utf8"), "{ not json");

    const empty = antigravityFixture();
    const noRemotes = await run(agInit(url, empty, ["--egress-allowlist"]), empty.env);
    assert.equal(noRemotes.code, 1);
    assert.match(noRemotes.stderr, /has no git remotes to add/);
    assert.deepEqual(calls, [], "nothing reached the server");

    // Known negative: without the flag, a broken allowlist does not stop the install; it is reported.
    const plain = await run(agInit(url, fixture), fixture.env);
    assert.equal(plain.code, 0, plain.stderr);
    assert.match(flatText(plain.stdout), /WARNING .*not valid JSON.* Until it is fixed the guard refuses every git remote and upload/);
    assert.equal(pluginConfigOf(fixture).egressMissingAllowlist, undefined, "a broken file stays strict");
    const doctor = await run(agDoctor(fixture), fixture.env);
    assert.equal(doctor.code, 1);
    assert.match(doctor.stderr, /Antigravity egress allowlist cannot be read/);
  });
  const other = await run(["doctor", "--egress-allowlist"]);
  assert.equal(other.code, 1);
  assert.match(other.stderr, /--egress-allowlist is for `init`/);
});

test("doctor --antigravity: a plugin without the guard fails; strict with no allowlist warns", async () => {
  await withServer(bootstrapHandler, async (url) => {
    const fixture = antigravityFixture();
    assert.equal((await run(agInit(url, fixture), fixture.env)).code, 0);
    const pluginRoot = join(fixture.configHome, "plugins", "proofmem");

    const config = pluginConfigOf(fixture);
    delete config.egressMissingAllowlist;
    writeFileSync(join(pluginRoot, "harness-home.json"), `${JSON.stringify(config, null, 2)}\n`, "utf8");
    const strict = await run(agDoctor(fixture), fixture.env);
    assert.equal(strict.code, 0, strict.stderr);
    assert.match(strict.stdout, /egress\s+no allowlist at .*every git remote and upload is refused/);
    assert.match(flatText(strict.stdout), /WARN Antigravity egress guard has no allowlist .*`init --antigravity --egress-allowlist`/);

    rmSync(join(pluginRoot, "scripts", "egress-guard.mjs"));
    const noGuard = await run(agDoctor(fixture), fixture.env);
    assert.equal(noGuard.code, 1);
    assert.match(noGuard.stderr, /Antigravity egress guard is not installed/);
  });
});

test("init --codex --hooks: a hand-installed egress guard is left alone; with --egress-allowlist ours is strict", async () => {
  await withServer(bootstrapHandler, async (url) => {
    // A machine that already runs its own guard (as BNL's do): nothing of ours is added.
    const fixture = antigravityFixture();
    const hooksFile = join(fixture.codexHome, "hooks.json");
    const handInstalled = {
      matcher: "^Bash$|^apply_patch$",
      hooks: [{ type: "command", command: 'node "C:/Users/someone/.claude/hooks/egress-guard.mjs" --host=codex', timeout: 30 }],
    };
    writeFileSync(hooksFile, JSON.stringify({ hooks: { PreToolUse: [handInstalled] } }));
    const codexInit = ["init", "--url", url, "--token", "cmem_stub_token_for_tests", "--dir", fixture.dir, "--codex", "--hooks"];
    const own = await run(codexInit, fixture.env);
    assert.equal(own.code, 0, own.stderr);
    assert.deepEqual(JSON.parse(readFileSync(hooksFile, "utf8")).hooks.PreToolUse, [handInstalled]);
    assert.equal(existsSync(join(fixture.codexHome, "proofmem", "scripts", "egress-guard.mjs")), false);
    assert.match(flatText(own.stdout), /The egress guard already in that file was left as it is/);
    assert.match(flatText(own.stdout), /Codex already runs an egress guard \(PreToolUse group 0\), so this install adds none/);
    const doctor = await run(["doctor", "--codex", "--dir", fixture.dir], { ...fixture.env, HARNESS_HOME: "" });
    assert.equal(doctor.code, 0, doctor.stdout + doctor.stderr);
    assert.doesNotMatch(doctor.stdout, /egress guard, and until/);
    assert.match(doctor.stdout, /egress\s+no allowlist at /, "a guard with no IOC-only flag and no allowlist refuses every remote");

    // A fresh machine with --egress-allowlist: the allowlist exists after this run, so ours is strict.
    const fresh = antigravityFixture();
    const allowlist = egressRepo(fresh, [["origin", "https://git.acme.example/acme/app.git"]]);
    const freshInit = ["init", "--url", url, "--token", "cmem_stub_token_for_tests", "--dir", fresh.dir, "--codex", "--hooks", "--egress-allowlist"];
    const strict = await runAsPerson(freshInit, fresh.env);
    assert.equal(strict.code, 0, strict.stderr);
    assert.deepEqual(JSON.parse(readFileSync(allowlist, "utf8")).git, ["git.acme.example/acme"]);
    const group = JSON.parse(readFileSync(join(fresh.codexHome, "hooks.json"), "utf8")).hooks.PreToolUse[0];
    assert.match(group.hooks[0].command, /egress-guard\.mjs" --host=codex$/);
    assert.match(flatText(strict.stdout), /Egress guard: it checks every command and file edit in Codex before it runs/);
    const freshDoctor = await run(["doctor", "--codex", "--dir", fresh.dir], { ...fresh.env, HARNESS_HOME: "" });
    assert.equal(freshDoctor.code, 0, freshDoctor.stdout + freshDoctor.stderr);
    assert.match(freshDoctor.stdout, /egress\s+allowlist .*\(1 git entry\)/);
  });
});

// ---------------------------------------------------------------------------------------------
// The egress guard in Claude Code (src/claudeguard.ts): init --egress-guard writes a local plugin
// and has Claude Code enable it; the doctor reads `claude plugin list --json`. A fake `claude`
// (fixtures/fake-claude.mjs) stands in, and every real one is taken off PATH.
// ---------------------------------------------------------------------------------------------

const FAKE_CLAUDE = fileURLToPath(new URL("./fixtures/fake-claude.mjs", import.meta.url));
const hasClaudeIn = (dir) => ["claude", "claude.exe", "claude.cmd", "claude.bat", "claude.com"].some((n) => existsSync(join(dir, n)));

/** The fixture's env with PATH holding the fake claude (or none at all), and where its calls are logged. */
function withClaude(fixture, { fake = true } = {}) {
  const home = fixture.env.USERPROFILE;
  const bin = join(home, "bin");
  mkdirSync(bin, { recursive: true });
  if (fake && process.platform === "win32") {
    writeFileSync(join(bin, "claude.cmd"), `@echo off\r\n"${process.execPath}" "${FAKE_CLAUDE}" %*\r\n`);
  } else if (fake) {
    writeFileSync(join(bin, "claude"), `#!/bin/sh\nexec "${process.execPath}" "${FAKE_CLAUDE}" "$@"\n`, { mode: 0o755 });
  }
  const others = String(process.env.PATH ?? process.env.Path ?? "").split(delimiter).filter((d) => d && !hasClaudeIn(d));
  const log = join(home, "claude-argv.log");
  return {
    log,
    calls: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []),
    env: { ...fixture.env, PATH: [bin, ...others].join(delimiter), Path: undefined, FAKE_CLAUDE_LOG: log, FAKE_CLAUDE_WRITE_ROOT: home },
  };
}

const guardInit = (url, fixture, extra = []) => [
  "init", "--url", url, "--token", "cmem_stub_token_for_tests", "--dir", fixture.dir, "--egress-guard", ...extra,
];
const pluginRoot = (fixture) => join(fixture.env.PROOFMEM_HOME, "claude-plugins");
const pluginHooks = (fixture) => JSON.parse(readFileSync(join(pluginRoot(fixture), "proofmem-guard", "hooks", "hooks.json"), "utf8"));

test("init --egress-guard: the plugin is written, Claude Code enables it, and the doctor checks it", async () => {
  await withServer(bootstrapHandler, async (url) => {
    const fixture = antigravityFixture();
    const allowlist = egressRepo(fixture, [["origin", "https://git.acme.example/acme/app.git"]]);
    const claude = withClaude(fixture);
    const r = await run(guardInit(url, fixture), claude.env);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    const root = pluginRoot(fixture);
    assert.deepEqual(claude.calls(), [["plugin", "marketplace", "add", root.replace(/\\/g, "/")], ["plugin", "install", "proofmem-guard@proofmem-local"]]);
    assert.ok(pluginHooks(fixture).hooks.PreToolUse.every((g) => g.hooks[0].command.endsWith("--host=claude --missing-allowlist=ioc-only")));
    assert.equal(existsSync(allowlist), false);
    const out = flatText(r.stdout);
    assert.match(out, /the proofmem-guard plugin is enabled\. Claude Code reads it from /);
    assert.match(out, /checks every command and file edit in Claude Code before it runs/);
    assert.match(out, /IOC-only mode/);
    assert.match(out, /Claude Code asks you about a new remote or an upload\./);
    assert.match(out, /--egress-allowlist\. It adds git\.acme\.example\/acme to /);
    assert.ok(existsSync(join(fixture.dir, ".mcp.json")), "Claude Code is still configured in the repository");

    const doctor = await run(["doctor", "--dir", fixture.dir], { ...claude.env, HARNESS_HOME: "" });
    assert.equal(doctor.code, 0, doctor.stdout + doctor.stderr);
    assert.match(doctor.stdout, /Claude guard\s+ok/);
    assert.match(doctor.stdout, /egress\s+IOC-only: no allowlist yet/);

    // Someone disabled it: the doctor fails and says how to turn it back on.
    const stateFile = join(fixture.env.CLAUDE_CONFIG_DIR, "fake-plugins.json");
    const state = JSON.parse(readFileSync(stateFile, "utf8"));
    state.plugins["proofmem-guard@proofmem-local"].enabled = false;
    writeFileSync(stateFile, JSON.stringify(state));
    const disabled = await run(["doctor", "--dir", fixture.dir], { ...claude.env, HARNESS_HOME: "" });
    assert.equal(disabled.code, 1);
    assert.match(disabled.stdout, /Claude guard\s+FAIL/);
    assert.match(flatText(disabled.stdout + disabled.stderr), /the plugin is disabled; run `claude plugin enable proofmem-guard@proofmem-local`/);
    state.plugins["proofmem-guard@proofmem-local"].enabled = true;
    writeFileSync(stateFile, JSON.stringify(state));

    // With an allowlist the plugin's guard is strict; Claude Code is asked again, which changes nothing.
    const strict = await runAsPerson(guardInit(url, fixture, ["--egress-allowlist"]), claude.env);
    assert.equal(strict.code, 0, strict.stdout + strict.stderr);
    assert.ok(pluginHooks(fixture).hooks.PreToolUse.every((g) => g.hooks[0].command.endsWith('egress-guard.mjs" --host=claude')));
    assert.equal(claude.calls().filter((a) => a[1] !== "list").length, 4, "the rerun asked Claude Code again: marketplace add, then install");
    const strictDoctor = await run(["doctor", "--dir", fixture.dir], { ...claude.env, HARNESS_HOME: "" });
    assert.equal(strictDoctor.code, 0, strictDoctor.stdout + strictDoctor.stderr);
    assert.match(strictDoctor.stdout, /egress\s+allowlist .*\(1 git entry\)/);

    // The plugin files are gone: the doctor fails rather than report a guard that is not there.
    rmSync(join(root, "proofmem-guard", "scripts", "egress-guard.mjs"));
    const missing = await run(["doctor", "--dir", fixture.dir], { ...claude.env, HARNESS_HOME: "" });
    assert.equal(missing.code, 1);
    assert.match(flatText(missing.stdout + missing.stderr), /the plugin's files are missing from .*rerun `init --egress-guard`/);
  });
});

test("init --claude --hooks: the memory plugin is written on the hook key, Claude Code enables it, and the doctor checks it", async () => {
  const calls = [];
  await withServer(trackingBootstrapHandler(calls), async (url) => {
    const fixture = antigravityFixture();
    const claude = withClaude(fixture);
    const r = await run(["init", "--url", url, "--token", "cmem_stub_token_for_tests", "--dir", fixture.dir, "--claude", "--hooks"], claude.env);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.equal(calls.filter((v) => v === "1").length, 1, "one mint: the hook key");
    const root = join(fixture.env.PROOFMEM_HOME, "claude-memory");
    assert.deepEqual(claude.calls().filter((a) => a[0] === "plugin"), [
      ["plugin", "marketplace", "add", root.replace(/\\/g, "/")], ["plugin", "install", "proofmem-memory@proofmem-memory-local"],
    ]);
    const plugin = join(root, "proofmem-memory");
    const hooks = JSON.parse(readFileSync(join(plugin, "hooks", "hooks.json"), "utf8")).hooks;
    assert.deepEqual(Object.keys(hooks), ["SessionStart", "UserPromptSubmit"]);
    const config = JSON.parse(readFileSync(join(plugin, "config.json"), "utf8"));
    assert.equal(config.hookTokenFile, fixture.hookKey);
    assert.match(readFileSync(fixture.hookKey, "utf8"), /^cmem_/);
    assertOwnerOnly(fixture.hookKey, "the hook key");
    for (const file of filesUnder(root)) assert.doesNotMatch(readFileSync(file, "utf8"), /cmem_minted|cmem_stub/, `${file} holds no key`);
    assert.doesNotMatch(readFileSync(join(fixture.dir, ".mcp.json"), "utf8"), /cmem_/);
    const out = flatText(r.stdout);
    assert.match(out, /Claude Code memory hooks: the proofmem-memory plugin is enabled/);
    assert.match(out, /They only read: nothing is written to ProofMEM/);

    // The installed shim, run as Claude Code runs it, answers the probe.
    const probe = JSON.parse(execFileSync(process.execPath, [join(plugin, "scripts", "claude-memory-hook.mjs"), "probe"], { encoding: "utf8" }));
    assert.equal(probe.adapter, "claude");

    const doctor = await run(["doctor", "--dir", fixture.dir], { ...claude.env, HARNESS_HOME: "" });
    assert.equal(doctor.code, 0, doctor.stdout + doctor.stderr);
    assert.match(doctor.stdout, /Claude hooks\s+ok/);

    const stateFile = join(fixture.env.CLAUDE_CONFIG_DIR, "fake-plugins.json");
    const state = JSON.parse(readFileSync(stateFile, "utf8"));
    state.plugins["proofmem-memory@proofmem-memory-local"].enabled = false;
    writeFileSync(stateFile, JSON.stringify(state));
    const disabled = await run(["doctor", "--dir", fixture.dir], { ...claude.env, HARNESS_HOME: "" });
    assert.equal(disabled.code, 1);
    assert.match(disabled.stdout, /Claude hooks\s+FAIL/);
    assert.match(flatText(disabled.stdout + disabled.stderr), /claude plugin enable proofmem-memory@proofmem-memory-local/);
  });
});

test("init --claude --hooks is refused over hand-installed Caveau memory hooks, before any request; --hooks alone names --claude", async () => {
  const calls = [];
  await withServer(trackingBootstrapHandler(calls), async (url) => {
    const fixture = antigravityFixture();
    const claude = withClaude(fixture);
    mkdirSync(fixture.env.CLAUDE_CONFIG_DIR, { recursive: true });
    writeFileSync(join(fixture.env.CLAUDE_CONFIG_DIR, "settings.json"), JSON.stringify({ hooks: {
      UserPromptSubmit: [{ hooks: [{ type: "command", command: "node C:/Users/x/.claude/hooks/memory-door.mjs prompt" }] }] } }));
    const r = await run(["init", "--url", url, "--token", "cmem_stub_token_for_tests", "--dir", fixture.dir, "--claude", "--hooks"], claude.env);
    assert.equal(r.code, 1);
    assert.match(flatText(r.stderr), /already runs the Caveau memory hooks \(UserPromptSubmit: memory-door\)/);
    assert.deepEqual(calls, [], "refused before anyone signs in or mints");
    assert.equal(existsSync(join(fixture.env.PROOFMEM_HOME, "claude-memory")), false);

    const bare = await run(["init", "--url", url, "--dir", fixture.dir, "--hooks"], claude.env);
    assert.equal(bare.code, 1);
    assert.match(bare.stderr, /--hooks installs the memory hooks for --claude, --codex and --copilot/);
  });
});

test("init --egress-guard: no claude on PATH prints the commands; a failing claude exits 1; the doctor says it is not installed", async () => {
  await withServer(bootstrapHandler, async (url) => {
    const fixture = antigravityFixture();
    egressRepo(fixture, [["origin", "https://git.acme.example/acme/app.git"]]);
    const none = withClaude(fixture, { fake: false });
    const r = await run(guardInit(url, fixture), none.env);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    const out = flatText(r.stdout);
    assert.match(out, /Enable the egress guard in Claude Code \(there is no `claude` on PATH, so it was not done\)/);
    assert.ok(r.stdout.includes(`claude plugin marketplace add "${pluginRoot(fixture)}"`));
    assert.match(out, /claude plugin install proofmem-guard@proofmem-local/);
    assert.ok(existsSync(join(pluginRoot(fixture), "proofmem-guard", "scripts", "egress-guard.mjs")));

    const claude = withClaude(fixture);
    const notInstalled = await run(["doctor", "--dir", fixture.dir], { ...claude.env, HARNESS_HOME: "" });
    assert.equal(notInstalled.code, 1);
    assert.match(flatText(notInstalled.stdout + notInstalled.stderr), /the plugin is written but Claude Code has not installed it; run `claude plugin marketplace add/);

    const failing = await run(guardInit(url, fixture), { ...claude.env, FAKE_CLAUDE_EXIT: "1" });
    assert.equal(failing.code, 1);
    assert.match(flatText(failing.stdout), /WARNING Claude Code did not enable the egress guard plugin: `claude plugin marketplace add .*` failed/);
    assert.deepEqual(claude.calls().map((a) => a.slice(0, 2)), [["plugin", "list"], ["plugin", "marketplace"]], "after the marketplace failed, install was not tried");
  });
});

test("init --egress-guard leaves a hand-installed Claude Code guard alone, and refuses a plugin folder it did not make", async () => {
  const calls = [];
  await withServer(trackingBootstrapHandler(calls), async (url) => {
    const fixture = antigravityFixture();
    egressRepo(fixture, [["origin", "https://git.acme.example/acme/app.git"]]);
    const claude = withClaude(fixture);
    mkdirSync(fixture.env.CLAUDE_CONFIG_DIR, { recursive: true });
    const settings = join(fixture.env.CLAUDE_CONFIG_DIR, "settings.json");
    writeFileSync(settings, JSON.stringify({
      hooks: { PreToolUse: [{ matcher: "^(?:Bash|PowerShell)$", hooks: [{ type: "command", command: 'node "C:/Users/someone/.claude/hooks/egress-guard.mjs"' }] }] },
    }));
    const own = await run(guardInit(url, fixture), claude.env);
    assert.equal(own.code, 0, own.stdout + own.stderr);
    assert.equal(existsSync(pluginRoot(fixture)), false);
    assert.deepEqual(claude.calls(), [], "Claude Code is not asked to install anything");
    const out = flatText(own.stdout);
    assert.match(out, /SKIP .*settings\.json/);
    assert.match(out, /your Claude Code settings\.json already runs one, so it was left as it is/);
    assert.doesNotMatch(out, /checks every command and file edit in Claude Code/);

    const other = antigravityFixture();
    egressRepo(other, [["origin", "https://git.acme.example/acme/app.git"]]);
    mkdirSync(pluginRoot(other), { recursive: true });
    writeFileSync(join(pluginRoot(other), "mine.txt"), "mine");
    const before = calls.length;
    const refused = await run(guardInit(url, other), withClaude(other).env);
    assert.equal(refused.code, 1);
    assert.match(flatText(refused.stderr), /refusing to replace .*claude-plugins: it exists but @bluenotelogic\/harness did not install it/);
    assert.equal(calls.length, before, "refused before anyone signs in");

    const misuse = await run(["doctor", "--egress-guard", "--dir", other.dir], withClaude(other).env);
    assert.equal(misuse.code, 1);
    assert.match(misuse.stderr, /--egress-guard is for `init`/);
  });
});

// --- The git backstop (init --git-backstop) -------------------------------------------------------
const gitIn = (env, args) => spawnSync("git", args, { env: { ...process.env, ...env }, encoding: "utf8" });

test("init --git-backstop writes the folder, points git's global core.hooksPath at it, and the doctor checks it", async () => {
  await withServer(bootstrapHandler, async (url) => {
    const dir = mkdtempSync(join(tmpdir(), "bnl-cli-"));
    const env = isolatedHome();
    const r = await run(["init", "--url", url, "--token", "cmem_stub_token_for_tests", "--dir", dir, "--git-backstop"], env);
    assert.equal(r.code, 0, r.stderr);
    const hooks = join(env.PROOFMEM_HOME, "git-backstop", "hooks");
    assert.equal(gitIn(env, ["config", "--global", "--get", "core.hooksPath"]).stdout.trim(), hooks.replace(/\\/g, "/"));
    assert.match(readFileSync(join(hooks, "pre-push"), "utf8"), /--check-push .*--missing-allowlist=ioc-only/);
    const out = flatText(r.stdout);
    assert.match(out, /Git backstop: every git push on this machine runs .*pre-push first \(git's global core\.hooksPath now points there\)/);
    assert.match(out, /With no allowlist yet, git cannot ask, so only a push to a known exfiltration domain is refused/);
    assert.match(out, /git config --global --unset core\.hooksPath/);

    const doctor = await run(["doctor", "--dir", dir], { ...env, HARNESS_HOME: "" });
    assert.equal(doctor.code, 0, doctor.stdout + doctor.stderr);
    assert.match(doctor.stdout, /git backstop\s+ok/);
    assert.match(doctor.stdout, /egress\s+IOC-only/);

    // Rerun: already set, nothing changes.
    const again = await run(["init", "--url", url, "--token", "cmem_stub_token_for_tests", "--dir", dir, "--git-backstop"], env);
    assert.equal(again.code, 0, again.stderr);
    assert.match(flatText(again.stdout), /core\.hooksPath already pointed there/);

    // Unset by someone: the doctor fails and names the fix.
    gitIn(env, ["config", "--global", "--unset", "core.hooksPath"]);
    const broken = await run(["doctor", "--dir", dir], { ...env, HARNESS_HOME: "" });
    assert.notEqual(broken.code, 0);
    assert.match(flatText(broken.stdout + broken.stderr), /git backstop: git's global core\.hooksPath is not set, so no push is checked; rerun `init --git-backstop`/);
  });
});

test("init --git-backstop refuses another tool's global core.hooksPath before anyone signs in", async () => {
  const calls = [];
  await withServer(trackingBootstrapHandler(calls), async (url) => {
    const dir = mkdtempSync(join(tmpdir(), "bnl-cli-"));
    const env = isolatedHome();
    assert.equal(gitIn(env, ["config", "--global", "core.hooksPath", "/opt/team-hooks"]).status, 0);
    const r = await run(["init", "--url", url, "--token", "cmem_stub_token_for_tests", "--dir", dir, "--git-backstop"], env);
    assert.equal(r.code, 1);
    assert.match(flatText(r.stderr), /core\.hooksPath is already \/opt\/team-hooks.*nothing was changed/);
    assert.equal(calls.length, 0, "no request reached the server");
    assert.equal(existsSync(join(env.PROOFMEM_HOME, "git-backstop")), false);
    assert.equal(gitIn(env, ["config", "--global", "--get", "core.hooksPath"]).stdout.trim(), "/opt/team-hooks");
  });
  const misuse = await run(["doctor", "--git-backstop"]);
  assert.equal(misuse.code, 1);
  assert.match(misuse.stderr, /--git-backstop is for `init`/);
});

test("init --git-backstop --dry-run writes nothing and leaves git's config alone", async () => {
  await withServer(bootstrapHandler, async (url) => {
    const dir = mkdtempSync(join(tmpdir(), "bnl-cli-"));
    const env = isolatedHome();
    const r = await run(["init", "--url", url, "--token", "cmem_stub_token_for_tests", "--dir", dir, "--git-backstop", "--dry-run"], env);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(existsSync(join(env.PROOFMEM_HOME, "git-backstop")), false);
    assert.notEqual(gitIn(env, ["config", "--global", "--get", "core.hooksPath"]).status, 0, "still unset");
  });
});

// --- Egress-only runs need no account (0.5.1) ---------------------------------------------------------
// init --egress-guard / --git-backstop alone install files that ship with the package: no sign-in, no
// request to any server, no .mcp.json. The tests make any network use fail twice over: a preload that
// logs every fetch() and refuses it, and a stub server (the --url) that records every request.

let noFetchPreload = null;
function noFetchPreloadUrl() {
  if (!noFetchPreload) {
    const file = join(mkdtempSync(join(tmpdir(), "bnl-nofetch-preload-")), "no-fetch.mjs");
    writeFileSync(file, [
      "import { appendFileSync } from 'node:fs';",
      "globalThis.fetch = (input) => {",
      "  appendFileSync(process.env.BNL_TEST_FETCH_LOG, String(typeof input === 'string' || input instanceof URL ? input : input.url) + '\\n');",
      "  return Promise.reject(new Error('the test refuses every fetch'));",
      "};",
      "",
    ].join("\n"), "utf8");
    noFetchPreload = pathToFileURL(file).href;
  }
  return noFetchPreload;
}

/**
 * Run the CLI with fetch() refused and logged; resolves with the result plus every URL it tried.
 * With `answer`, it also runs as a person at a terminal who types it (see runAsPerson).
 */
function runNoNetwork(args, env, cwd = undefined, answer = undefined) {
  const log = join(mkdtempSync(join(tmpdir(), "bnl-fetchlog-")), "fetch.log");
  writeFileSync(log, "");
  const person = answer === undefined ? [] : ["--import", PERSON_AT_TERMINAL];
  return new Promise((resolve) => {
    const child = execFile(process.execPath, ["--import", noFetchPreloadUrl(), ...person, CLI, ...args],
      { cwd, env: { ...process.env, ...env, BNL_TEST_FETCH_LOG: log }, timeout: 60000 },
      (err, stdout, stderr) => resolve({
        code: err ? (typeof err.code === "number" ? err.code : 1) : 0,
        stdout, stderr,
        fetched: readFileSync(log, "utf8").split("\n").filter(Boolean),
      }));
    if (answer !== undefined) child.stdin.end(answer);
  });
}

test("init --egress-guard alone: no sign-in, no request, no .mcp.json, and the guard is installed", async () => {
  const calls = [];
  await withServer(trackingBootstrapHandler(calls), async (url) => {
    const fixture = antigravityFixture();
    egressRepo(fixture, [["origin", "https://git.acme.example/acme/app.git"]]);
    const claude = withClaude(fixture);
    const r = await runNoNetwork(["init", "--url", url, "--dir", fixture.dir, "--egress-guard"], claude.env);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.deepEqual(r.fetched, [], "no fetch(): no discovery, no sign-in, no bootstrap");
    assert.deepEqual(calls, [], "the server saw no request");
    assert.doesNotMatch(r.stdout, /Signed in|Discovering|tenant|endpoint/);
    assert.equal(existsSync(join(fixture.dir, ".mcp.json")), false, "Claude Code's .mcp.json is not written");
    assert.deepEqual(claude.calls().filter((a) => a[1] !== "list"),
      [["plugin", "marketplace", "add", pluginRoot(fixture).replace(/\\/g, "/")], ["plugin", "install", "proofmem-guard@proofmem-local"]]);
    assert.ok(existsSync(join(pluginRoot(fixture), "proofmem-guard", "scripts", "egress-guard.mjs")));
    const out = flatText(r.stdout);
    assert.match(out, /No ProofMEM account or sign-in is used/);
    assert.match(out, /the proofmem-guard plugin is enabled/);
    assert.doesNotMatch(out, /Claude Code was not configured/, "not a half-done Claude Code setup: nothing to add");
  });
});

test("init --egress-guard --egress-allowlist alone: still no sign-in, and the allowlist is written", async () => {
  const fixture = antigravityFixture();
  const allowlist = egressRepo(fixture, [["origin", "https://git.acme.example/acme/app.git"]]);
  const claude = withClaude(fixture);
  const r = await runNoNetwork(["init", "--url", "http://127.0.0.1:9", "--dir", fixture.dir, "--egress-guard", "--egress-allowlist"], claude.env, undefined, "yes\n");
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(r.fetched, []);
  assert.equal(existsSync(join(fixture.dir, ".mcp.json")), false);
  assert.match(readFileSync(allowlist, "utf8"), /git\.acme\.example/);
});

test("init --egress-guard --dry-run needs no sign-in and writes nothing; it works outside a repository", async () => {
  const fixture = antigravityFixture();
  const claude = withClaude(fixture);
  const r = await runNoNetwork(["init", "--url", "http://127.0.0.1:9", "--dir", fixture.dir, "--egress-guard", "--dry-run"], claude.env);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(r.fetched, []);
  assert.match(r.stdout, /--dry-run: nothing was written/);
  assert.equal(existsSync(pluginRoot(fixture)), false);
  assert.equal(existsSync(join(fixture.dir, ".mcp.json")), false);
});

test("init --ioc-feed alone: no sign-in, no request; it writes the setting the guard reads, and only init takes it", async () => {
  const calls = [];
  await withServer(trackingBootstrapHandler(calls), async (url) => {
    const dir = mkdtempSync(join(tmpdir(), "bnl-cli-"));
    const env = isolatedHome();
    const setting = join(env.HOME, ".claude", "security", "ioc-feed.config.json");
    const off = await runNoNetwork(["init", "--url", url, "--dir", dir, "--ioc-feed", "off"], env);
    assert.equal(off.code, 0, off.stdout + off.stderr);
    assert.deepEqual(off.fetched, []);
    assert.deepEqual(calls, []);
    assert.equal(existsSync(join(dir, ".mcp.json")), false);
    assert.equal(JSON.parse(readFileSync(setting, "utf8")).feed, "off");
    assert.match(flatText(off.stdout), /off: the egress guard fetches no IOC feed/);

    const mirrorUrl = "https://mirror.acme.example/security/ioc-feed.json";
    const mirror = await runNoNetwork(["init", "--url", url, "--dir", dir, "--ioc-feed", mirrorUrl], env);
    assert.equal(mirror.code, 0, mirror.stdout + mirror.stderr);
    assert.deepEqual(mirror.fetched, []);
    const saved = JSON.parse(readFileSync(setting, "utf8"));
    assert.equal(saved.url, mirrorUrl);
    assert.equal(saved.feed, undefined);

    const dry = await runNoNetwork(["init", "--url", url, "--dir", dir, "--ioc-feed", "on", "--dry-run"], env);
    assert.equal(dry.code, 0, dry.stdout + dry.stderr);
    assert.equal(JSON.parse(readFileSync(setting, "utf8")).url, mirrorUrl, "--dry-run writes nothing");

    for (const bad of ["sometimes", "http://mirror.acme.example/feed.json", "https://mirror.acme.example/feed.json?k=v"]) {
      const r = await runNoNetwork(["init", "--url", url, "--dir", dir, "--ioc-feed", bad], env);
      assert.equal(r.code, 1, bad);
      assert.match(r.stderr, /--ioc-feed takes on, off or a plain https URL/, bad);
    }
    const misuse = await runNoNetwork(["doctor", "--dir", dir, "--ioc-feed", "on"], env);
    assert.equal(misuse.code, 1);
    assert.match(misuse.stderr, /--ioc-feed is for `init`/);
    assert.equal(JSON.parse(readFileSync(setting, "utf8")).url, mirrorUrl, "a refused run changed nothing");
    assert.deepEqual(calls, []);
  });
});

test("init --git-backstop alone: no sign-in, no request, no .mcp.json, outside any repository", async () => {
  const calls = [];
  await withServer(trackingBootstrapHandler(calls), async (url) => {
    const dir = mkdtempSync(join(tmpdir(), "bnl-cli-"));
    const env = isolatedHome();
    const r = await runNoNetwork(["init", "--url", url, "--dir", dir, "--git-backstop"], env);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.deepEqual(r.fetched, []);
    assert.deepEqual(calls, []);
    assert.equal(existsSync(join(dir, ".mcp.json")), false);
    const hooks = join(env.PROOFMEM_HOME, "git-backstop", "hooks");
    assert.equal(gitIn(env, ["config", "--global", "--get", "core.hooksPath"]).stdout.trim(), hooks.replace(/\\/g, "/"));
    assert.match(flatText(r.stdout), /No ProofMEM account or sign-in is used/);
    const dry = await runNoNetwork(["init", "--url", url, "--dir", dir, "--git-backstop", "--dry-run"], isolatedHome());
    assert.equal(dry.code, 0, dry.stderr);
    assert.deepEqual(dry.fetched, []);
    // No --dir, started in a folder outside any repository: a normal init refuses that (it would write
    // .mcp.json there); an egress-only run writes no repository file, so it has nothing to refuse.
    const bare = await runNoNetwork(["init", "--url", url, "--git-backstop", "--dry-run"], isolatedHome(), dir);
    assert.equal(bare.code, 0, bare.stdout + bare.stderr);
    assert.deepEqual(bare.fetched, []);
  });
});

test("init --egress-guard --git-backstop together: one run, no sign-in", async () => {
  const fixture = antigravityFixture();
  const claude = withClaude(fixture);
  const r = await runNoNetwork(["init", "--url", "http://127.0.0.1:9", "--dir", fixture.dir, "--egress-guard", "--git-backstop"], claude.env);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(r.fetched, []);
  assert.equal(existsSync(join(fixture.dir, ".mcp.json")), false);
  assert.ok(existsSync(join(pluginRoot(fixture), "proofmem-guard", "scripts", "egress-guard.mjs")));
  assert.ok(existsSync(join(fixture.env.PROOFMEM_HOME, "git-backstop", "hooks", "pre-push")));
});

test("an egress flag beside any agent flag, --token or --hooks keeps today's run: it signs in", async () => {
  for (const extra of [["--claude"], ["--codex"], ["--proofgit"], ["--token", "cmem_stub_token_for_tests"]]) {
    const calls = [];
    await withServer(trackingBootstrapHandler(calls), async (url) => {
      const fixture = antigravityFixture();
      egressRepo(fixture, [["origin", "https://git.acme.example/acme/app.git"]]);
      const claude = withClaude(fixture);
      // --token stands in for the sign-in: the bootstrap call is the proof that the account path ran.
      const args = ["init", "--url", url, "--dir", fixture.dir, "--egress-guard", ...extra];
      if (!extra.includes("--token")) args.push("--token", "cmem_stub_token_for_tests");
      const r = await run(args, claude.env);
      assert.equal(r.code, 0, `${extra.join(" ")}: ${r.stdout}${r.stderr}`);
      assert.equal(calls.length, 1, `${extra.join(" ")}: the bootstrap was fetched`);
      assert.doesNotMatch(r.stdout, /No ProofMEM account or sign-in is used/);
      assert.ok(existsSync(join(pluginRoot(fixture), "proofmem-guard", "scripts", "egress-guard.mjs")));
    });
  }
});

test("a mixed run without --token reaches the real sign-in (discovery), where an egress-only run does not", async () => {
  const server = fakeProofmem(GATEWAY_KEY);
  const dir = mkdtempSync(join(tmpdir(), "bnl-mixed-"));
  const home = isolatedHome();
  const r = await initThroughSignIn(server, dir, ["--git-backstop", "--claude"], home);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.ok(server.seen.requests.length > 0 && server.seen.bootstrapAuth.length === 1, "it signed in and fetched the bundle");
  assert.ok(existsSync(join(dir, ".mcp.json")));
});

// ---- Key-only ProofMEM (self-hosted appliance, CAVEAUMEM_MCP_AUTH=bearer; self-host lab F32) ------
//
// Such a server's bundle says auth.mcp_auth "bearer": no host can sign in. init must give Claude Code
// a key through a headersHelper (keyonly.ts) and Codex its PROOFMEM_TOKEN, without being asked, and
// without putting a key or a per-user path in the committed .mcp.json.

const KEY_ONLY_BUNDLE = {
  ...BUNDLE,
  endpoint: { ...BUNDLE.endpoint, resource_metadata: null },
  auth: { mcp_auth: "bearer", preferred: "token", oauth_hosts: [], token_hosts: ["claude-code", "codex", "ci"] },
};

/** A key-only server: every request recorded; each mint_token=1 mints a numbered key. */
function keyOnlyServerStub() {
  const state = { mints: 0, calls: [] };
  state.handler = (req, res) => {
    if (!req.url.startsWith("/api/harness_bootstrap.php")) {
      res.writeHead(404).end("no"); // includes /.well-known/oauth-protected-resource
      return;
    }
    if (req.headers.authorization !== "Bearer cmem_stub_token_for_tests") {
      res.writeHead(401).end("bad token");
      return;
    }
    const mint = new URL(req.url, "http://x").searchParams.get("mint_token") === "1";
    state.calls.push(mint ? "mint" : "plain");
    if (!mint) {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(KEY_ONLY_BUNDLE));
      return;
    }
    state.mints += 1;
    const token = { value: `cmem_minted_${state.mints}_abcdef0123456789`, label: "t", expires_at: MINT_EXPIRES_SERVER };
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ...KEY_ONLY_BUNDLE, token }));
  };
  return state;
}

/** Run a headersHelper command the way a host would: through the platform shell. */
function runHelper(command, env) {
  return spawnSync(command, { shell: true, encoding: "utf8", env: { ...process.env, ...env } });
}

test("key-only server: Claude Code gets a headersHelper entry and an owner-only key file; .mcp.json stays keyless", async () => {
  const stub = keyOnlyServerStub();
  await withServer(stub.handler, async (url) => {
    const dir = mkdtempSync(join(tmpdir(), "bnl-cli-"));
    const env = isolatedHome();
    const r = await run(["init", "--url", url, "--token", "cmem_stub_token_for_tests", "--dir", dir], env);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(stub.mints, 1, "exactly one key is minted, for Claude Code");
    assert.match(r.stderr + r.stdout, /takes keys only/);

    const raw = readFileSync(join(dir, ".mcp.json"), "utf8");
    assert.doesNotMatch(raw, /cmem_|mcp_[A-Za-z0-9]{16}/, "no key in a repo file");
    assert.ok(!raw.includes(env.HOME) && !raw.includes(env.PROOFMEM_HOME), "no per-user path in a repo file");
    const entry = JSON.parse(raw).mcpServers.proofmem;
    assert.equal(entry.url, "https://proofmem.com/mcp");
    assert.equal(typeof entry.headersHelper, "string");

    const keyFile = join(env.PROOFMEM_HOME, "mcp-token");
    assert.equal(readFileSync(keyFile, "utf8").trim(), "cmem_minted_1_abcdef0123456789");
    assertOwnerOnly(keyFile, "mcp-token");
    assert.equal(existsSync(join(env.CODEX_HOME, ".env")), false, "no Codex env file when Codex is not configured");

    // The helper, run as Claude Code runs it, prints the header from that file.
    const h = runHelper(entry.headersHelper, { PROOFMEM_HOME: env.PROOFMEM_HOME });
    assert.equal(h.status, 0, h.stderr);
    assert.deepEqual(JSON.parse(h.stdout), { Authorization: "Bearer cmem_minted_1_abcdef0123456789" });
    assert.match(r.stdout, /safe to commit/);
  });
});

test("key-only server: doctor accepts init's own key helper but still flags a key written into .mcp.json (F43)", async () => {
  const stub = keyOnlyServerStub();
  await withServer(stub.handler, async (url) => {
    const dir = mkdtempSync(join(tmpdir(), "bnl-cli-"));
    const env = isolatedHome();
    const r = await run(["init", "--url", url, "--token", "cmem_stub_token_for_tests", "--dir", dir], env);
    assert.equal(r.code, 0, r.stderr);

    // The file init wrote: its helper builds "Bearer "+k at run time, and that is not a pasted key.
    const clean = await run(["doctor", "--claude", "--dir", dir], env);
    assert.doesNotMatch(clean.stdout + clean.stderr, /literal bearer credential/);

    // A hand-edited helper that carries the key itself is still caught, and the key is never echoed.
    const mcpPath = join(dir, ".mcp.json");
    const parsed = JSON.parse(readFileSync(mcpPath, "utf8"));
    const literal = "cmem_pasted_secret_0123456789abcdef";
    parsed.mcpServers.proofmem.headersHelper = `echo '{"Authorization":"Bearer ${literal}"}'`;
    writeFileSync(mcpPath, JSON.stringify(parsed, null, 2) + "\n", "utf8");
    const pasted = await run(["doctor", "--claude", "--dir", dir], env);
    assert.notEqual(pasted.code, 0);
    assert.match(pasted.stderr, /\.mcp\.json contains a literal bearer credential/);
    assert.doesNotMatch(pasted.stdout + pasted.stderr, new RegExp(literal));

    // A plain header with a bearer but no recognisable key is caught too (the Authorization test).
    delete parsed.mcpServers.proofmem.headersHelper;
    parsed.mcpServers.proofmem.headers = { Authorization: "Bearer not-a-cmem-shaped-secret" };
    writeFileSync(mcpPath, JSON.stringify(parsed, null, 2) + "\n", "utf8");
    const header = await run(["doctor", "--claude", "--dir", dir], env);
    assert.notEqual(header.code, 0);
    assert.match(header.stderr, /\.mcp\.json contains a literal bearer credential/);
  });
});

test("key-only server: the helper resolves ~/.proofmem without PROOFMEM_HOME and fails closed with no key file", () => {
  const home = mkdtempSync(join(tmpdir(), "bnl-home-"));
  mkdirSync(join(home, ".proofmem"));
  writeFileSync(join(home, ".proofmem", "mcp-token"), "cmem_from_home_abcdef0123456789\n");
  return import("../dist/keyonly.js").then(({ CLAUDE_KEY_HELPER }) => {
    const ok = runHelper(CLAUDE_KEY_HELPER, { HOME: home, USERPROFILE: home, PROOFMEM_HOME: "" });
    assert.equal(ok.status, 0, ok.stderr);
    assert.deepEqual(JSON.parse(ok.stdout), { Authorization: "Bearer cmem_from_home_abcdef0123456789" });
    const empty = mkdtempSync(join(tmpdir(), "bnl-home-"));
    const missing = runHelper(CLAUDE_KEY_HELPER, { HOME: empty, USERPROFILE: empty, PROOFMEM_HOME: "" });
    assert.notEqual(missing.status, 0, "no key file: no header at all, never an empty bearer");
    assert.equal(missing.stdout, "");
  });
});

test("key-only server: --codex --hooks --claude gives Codex and Claude Code one MCP key and the hooks their own", async () => {
  const stub = keyOnlyServerStub();
  await withServer(stub.handler, async (url) => {
    const dir = mkdtempSync(join(tmpdir(), "bnl-cli-"));
    const claude = withClaude({ env: isolatedHome() });
    const env = claude.env;
    const r = await run([
      "init", "--url", url, "--token", "cmem_stub_token_for_tests", "--dir", dir, "--codex", "--hooks", "--claude", "--no-skills",
    ], env);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(stub.mints, 2, "the hook key, then the MCP key");
    // --claude --hooks also gives Claude Code the memory plugin, on the same hook key, never the MCP key (F41).
    const memConfig = JSON.parse(readFileSync(join(env.PROOFMEM_HOME, "claude-memory", "proofmem-memory", "config.json"), "utf8"));
    assert.equal(memConfig.hookTokenFile, join(env.PROOFMEM_HOME, "hook-token"));
    assert.ok(claude.calls().some((a) => a[1] === "install" && a[2] === "proofmem-memory@proofmem-memory-local"));
    const hookKey = readFileSync(join(env.PROOFMEM_HOME, "hook-token"), "utf8").trim();
    const mcpKey = readFileSync(join(env.PROOFMEM_HOME, "mcp-token"), "utf8").trim();
    const codexKey = /PROOFMEM_TOKEN=(\S+)/.exec(readFileSync(join(env.CODEX_HOME, ".env"), "utf8"))?.[1];
    assert.match(hookKey, /^cmem_minted_1_/);
    assert.match(mcpKey, /^cmem_minted_2_/);
    assert.equal(codexKey, mcpKey, "Codex and Claude Code share the MCP key");
    const toml = readFileSync(join(env.CODEX_HOME, "config.toml"), "utf8");
    assert.match(toml, /bearer_token_env_var = "PROOFMEM_TOKEN"/, "Codex reads the key without --mint-token");
    assert.doesNotMatch(toml, /cmem_/);
    assert.ok(JSON.parse(readFileSync(join(dir, ".mcp.json"), "utf8")).mcpServers.proofmem.headersHelper);
  });
});

test("key-only server: --dry-run mints nothing, writes nothing, and shows the key file it would create", async () => {
  const stub = keyOnlyServerStub();
  await withServer(stub.handler, async (url) => {
    const dir = mkdtempSync(join(tmpdir(), "bnl-cli-"));
    const env = isolatedHome();
    const r = await run(["init", "--url", url, "--token", "cmem_stub_token_for_tests", "--dir", dir, "--codex", "--claude", "--dry-run"], env);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(stub.calls, ["plain"], "one plain bootstrap request, no mint");
    assert.match(r.stdout, /create .*mcp-token/);
    assert.match(r.stdout, /headersHelper/);
    assert.equal(existsSync(join(dir, ".mcp.json")), false);
    assert.equal(existsSync(join(env.PROOFMEM_HOME, "mcp-token")), false);
  });
});

test("a sign-in server keeps the tokenless entry: no helper, no key file, no extra mint", async () => {
  const stub = countingMints();
  await withServer(stub.handler, async (url) => {
    const dir = mkdtempSync(join(tmpdir(), "bnl-cli-"));
    const env = isolatedHome();
    const r = await run(["init", "--url", url, "--token", "cmem_stub_token_for_tests", "--dir", dir], env);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(stub.mints, 0);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, ".mcp.json"), "utf8")), {
      mcpServers: { proofmem: { type: "http", url: "https://proofmem.com/mcp" } },
    });
    assert.equal(existsSync(join(env.PROOFMEM_HOME, "mcp-token")), false);
  });
});

test("signing in to a key-only server says to use a console Harness key, not a bare 404", async () => {
  const stub = keyOnlyServerStub();
  await withServer(stub.handler, async (url) => {
    const dir = mkdtempSync(join(tmpdir(), "bnl-cli-"));
    const r = await run(["init", "--url", url, "--device", "--no-browser", "--dir", dir]);
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /offers no sign-in/);
    assert.match(r.stderr, /check that --url is right/);
    assert.match(r.stderr, /app\/harness\.php/);
    assert.match(r.stderr, /--token/);
    assert.equal(existsSync(join(dir, ".mcp.json")), false);
  });
});

test("key-only server: a PROOFMEM_HOME inside the repository is refused for the MCP key", async () => {
  const stub = keyOnlyServerStub();
  await withServer(stub.handler, async (url) => {
    const dir = mkdtempSync(join(tmpdir(), "bnl-cli-"));
    const env = { ...isolatedHome(), PROOFMEM_HOME: join(dir, ".proofmem") };
    const r = await run(["init", "--url", url, "--token", "cmem_stub_token_for_tests", "--dir", dir], env);
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /A key never goes in a\s+repository/);
    assert.equal(stub.mints, 0, "refused before minting: no live key is left behind on the server");
    assert.equal(existsSync(join(dir, ".proofmem", "mcp-token")), false);
  });
});

test("key-only server: a PROOFMEM_HOME that reaches the repository through a symlink is refused too", async (t) => {
  const stub = keyOnlyServerStub();
  await withServer(stub.handler, async (url) => {
    const dir = mkdtempSync(join(tmpdir(), "bnl-cli-"));
    mkdirSync(join(dir, "keys"));
    const link = join(mkdtempSync(join(tmpdir(), "bnl-link-")), "home");
    try {
      symlinkSync(join(dir, "keys"), link, "junction");
    } catch {
      t.skip("this machine cannot make a symlink");
      return;
    }
    const env = { ...isolatedHome(), PROOFMEM_HOME: link };
    const r = await run(["init", "--url", url, "--token", "cmem_stub_token_for_tests", "--dir", dir], env);
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /A key never goes in a\s+repository/);
    assert.equal(stub.mints, 0);
    assert.equal(existsSync(join(dir, "keys", "mcp-token")), false);
  });
});

test("pathInside compares real paths, folds case where the filesystem does, and treats ..foo as inside", () => {
  const dir = mkdtempSync(join(tmpdir(), "bnl-inside-"));
  assert.equal(pathInside(dir, join(dir, "a", "mcp-token")), true);
  assert.equal(pathInside(dir, dir), true);
  assert.equal(pathInside(dir, join(dir, "..foo", "mcp-token")), true, "a folder named ..foo is inside");
  assert.equal(pathInside(dir, join(tmpdir(), "elsewhere", "mcp-token")), false);
  assert.equal(pathInside(dir, join(dir, "..", "sibling", "mcp-token")), false);
  const upper = join(dir.toUpperCase(), "mcp-token");
  assert.equal(pathInside(dir, upper, "win32"), true, "case-insensitive on Windows");
  assert.equal(pathInside(dir, upper, "darwin"), true, "case-insensitive on macOS");
});

test("key-only server: next steps say node must be on Claude Code's PATH and PROOFMEM_HOME must reach it", async () => {
  const stub = keyOnlyServerStub();
  await withServer(stub.handler, async (url) => {
    const dir = mkdtempSync(join(tmpdir(), "bnl-cli-"));
    const r = await run(["init", "--url", url, "--token", "cmem_stub_token_for_tests", "--dir", dir], isolatedHome());
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /node must be on the PATH Claude Code starts with/);
    assert.match(r.stdout, /PROOFMEM_HOME is set in this shell/);
  });
});
