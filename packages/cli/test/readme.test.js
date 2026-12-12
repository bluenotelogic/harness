/**
 * The README's Codex, CI and GitHub Copilot claims, pinned to what the CLI really does.
 *
 * The README once said Codex and CI "cannot do OAuth yet". Codex CLI 0.163.0 signs in to an
 * MCP server on its own (`codex mcp login`), so that line went (2026-10-27). Nothing tested
 * the README, so the stale line could come back with every test green, and the README's
 * claims about --codex and --token could drift from the code. These tests read the README
 * and run the real CLI against a stub server, so a change to either side fails here.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { validateManifest } from "../dist/manifest.js";

const CLI = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const README = readFileSync(new URL("../README.md", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const STUB_TOKEN = "cmem_stub_token_for_readme_tests";

/** The body of one `## <title>` section, up to the next `## ` heading. */
function section(title) {
  const start = README.indexOf(`\n## ${title}\n`);
  assert.notEqual(start, -1, `README has no "## ${title}" section`);
  const rest = README.slice(start + title.length + 5);
  const end = rest.search(/\n## /);
  return end === -1 ? rest : rest.slice(0, end);
}

/** Collapse line wraps, so a sentence can be matched however the README wraps it. */
const flat = (text) => text.replace(/\s+/g, " ");

const BUNDLE = {
  version: 1,
  generated_at: "2026-10-27T00:00:00Z",
  endpoint: {
    mcp_url: "https://proofmem.com/mcp",
    base_url: "https://proofmem.com",
    resource_metadata: "https://proofmem.com/.well-known/oauth-protected-resource",
  },
  tenant: { id: 7, slug: "acme" },
  mcp_json: { mcpServers: { proofmem: { type: "http", url: "https://proofmem.com/mcp" } } },
  auth: { preferred: "oauth", oauth_hosts: ["claude-code", "vscode"] },
};

/**
 * A minted key's expiry: 90 days out, in the server's "YYYY-MM-DD HH:MM:SSZ" form. Relative, because a
 * doctor run after `--hooks` checks it, and a fixed date would turn that red once the calendar passed it.
 */
const MINT_EXPIRES = new Date(Date.now() + 90 * 86400000).toISOString().replace("T", " ").replace(/\.\d{3}Z$/, "Z");

/** Run `init` against a stub bootstrap endpoint that records every mint_token value. */
async function initWith(extraArgs) {
  const mints = [];
  const srv = createServer((req, res) => {
    if (!req.url.startsWith("/api/harness_bootstrap.php")) return res.writeHead(404).end("no");
    if (req.headers.authorization !== `Bearer ${STUB_TOKEN}`) return res.writeHead(401).end("bad token");
    const mint = new URL(req.url, "http://x").searchParams.get("mint_token");
    mints.push(mint);
    const body = mint === "1"
      ? { ...BUNDLE, token: { value: "cmem_minted_readme_0123456789", label: "t", expires_at: MINT_EXPIRES } }
      : BUNDLE;
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${srv.address().port}`;
  const dir = mkdtempSync(join(tmpdir(), "bnl-readme-"));
  const codexHome = mkdtempSync(join(tmpdir(), "bnl-readme-codex-"));
  // A throwaway home: --codex installs skills under ~/.agents/skills, --hooks a key under
  // ~/.proofmem, and the doctor reads VS Code's settings, never the developer's own.
  const home = mkdtempSync(join(tmpdir(), "bnl-readme-home-"));
  const env = {
    ...process.env, CODEX_HOME: codexHome, HOME: home, USERPROFILE: home, COPILOT_HOME: join(home, ".copilot"),
    PROOFMEM_HOME: join(home, ".proofmem"), CLAUDE_CONFIG_DIR: join(home, ".claude"),
    APPDATA: join(home, "AppData", "Roaming"), XDG_CONFIG_HOME: join(home, ".config"), HARNESS_HOME: "",
  };
  try {
    const r = await new Promise((resolve) => {
      execFile(
        process.execPath,
        [CLI, "init", "--url", url, "--token", STUB_TOKEN, "--dir", dir, ...extraArgs],
        { env },
        (err, stdout, stderr) => resolve({ code: err?.code ?? 0, stdout, stderr })
      );
    });
    return { ...r, mints, dir, codexHome, home, env };
  } finally {
    srv.close();
  }
}

/** Run the CLI with the environment an initWith() run used. */
function cliWith(env, args) {
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, ...args], { env }, (err, stdout, stderr) => resolve({ code: err?.code ?? 0, stdout, stderr }));
  });
}

test("README: no line says Codex cannot do OAuth", () => {
  assert.doesNotMatch(README, /cannot do OAuth yet/i);
  assert.doesNotMatch(flat(README), /Codex[^.]{0,40}cannot do OAuth/i);
  assert.doesNotMatch(README, /^## Codex and CI$/m, "Codex and CI are separate sections now");
});

test("README ## Codex: Codex signs in on its own, after adding the server", () => {
  const codex = flat(section("Codex"));
  assert.match(codex, /Codex can sign in with OAuth on its own\./);
  assert.match(codex, /codex mcp add proofmem --url https:\/\/proofmem\.com\/mcp/);
  assert.match(codex, /codex mcp login proofmem/);
  assert.match(codex, /This CLI does not run Codex's sign-in for you\./);
});

test("README ## Codex: `--codex` writes a tokenless OAuth block, and the CLI really mints nothing for it", async () => {
  const codex = flat(section("Codex"));
  assert.match(codex, /`--codex` writes that server entry for you, without a token, and pre-approves ProofMEM's read-only tools/);
  assert.match(README, /\| `--codex` \| Configure Codex, at user level; it signs in with OAuth \(`codex mcp login proofmem`\) \|/);
  assert.doesNotMatch(README, /`--codex` implies `--mint-token`/, "the 0.2.x promise is gone");

  const r = await initWith(["--codex"]);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(r.mints, [null], "--codex alone must not request a mint");
  assert.equal(existsSync(join(r.codexHome, ".env")), false, "no Codex env file");
  const toml = readFileSync(join(r.codexHome, "config.toml"), "utf8");
  assert.doesNotMatch(toml, /bearer_token_env_var/);
  for (const tool of ["bootstrap", "context", "persistent_recall", "scratch_get", "episodic_recall"]) {
    assert.match(codex, new RegExp(`\`${tool}\``), `README names the pre-approved ${tool}`);
    assert.match(toml, new RegExp(`\\[mcp_servers\\.proofmem\\.tools\\.${tool}\\]\\napproval_mode = "approve"`));
  }
});

test("README ## Codex: `--codex --mint-token` is the token flavour, written to ~/.codex/.env", async () => {
  assert.match(flat(section("Codex")), /add `--mint-token` with a console Harness connect key \(`init --codex --mint-token --token <key>`\)\. A Blue Note ID sign-in may mint only one key, the memory hooks' hook key, so `--mint-token` without `--token` stops before signing in/);
  assert.match(flat(section("Codex")), /The minted token goes to `~\/\.codex\/\.env` as `PROOFMEM_TOKEN`/);

  const r = await initWith(["--codex", "--mint-token"]);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(r.mints, ["1"], "--codex --mint-token must request exactly one mint");
  assert.match(readFileSync(join(r.codexHome, ".env"), "utf8"), /^PROOFMEM_TOKEN=cmem_minted_readme_/m);
  assert.match(readFileSync(join(r.codexHome, "config.toml"), "utf8"), /bearer_token_env_var = "PROOFMEM_TOKEN"/);
});

test("README ## CI: `--token` alone stores no credential", async () => {
  const ci = flat(section("CI"));
  assert.match(ci, /A CI runner has no browser and nobody there to sign in, so it needs a real credential\./);
  assert.match(ci, /init --token "\$PROOFMEM_TOKEN"/);
  assert.match(ci, /It writes the same tokenless `\.mcp\.json` and stores no credential, so an agent on the runner gets no key from it\./);

  const r = await initWith([]);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(r.mints, [null], "--token alone must not request a mint");
  assert.equal(existsSync(join(r.codexHome, ".env")), false, "no Codex env file");
  assert.equal(existsSync(join(r.codexHome, "config.toml")), false, "no Codex config");
  assert.doesNotMatch(readFileSync(join(r.dir, ".mcp.json"), "utf8"), /cmem_|Bearer|Authorization/);
});

test("README ## Connect a repository: user-scope Claude Code, a scoped git sign-in, and a manifest with no URL", () => {
  const connect = flat(section("Connect a repository"));
  assert.match(connect, /`claude mcp add --scope user --transport http proofgit-fleet https:\/\/app\.proofgit\.com\/api\/v1\/bnlgit\/mcp`/);
  assert.match(connect, /It never edits `~\/\.claude\.json`/);
  assert.match(connect, /the scope `write:repository`\. Never an empty scope/);
  assert.match(connect, /The manifest holds no URLs, no credentials, no namespace lists or `\*`, no numeric ids and no project slugs/);
  assert.match(connect, /`proofgit\.repo` comes only from `--proofgit-repo`, stored exactly as you type it/);
  assert.match(connect, /found by its address/);
  assert.match(connect, /doctor --repo/);
  // The example is a manifest the CLI itself accepts, and it names hosts, never addresses.
  const example = /```json\n([\s\S]*?)```/.exec(section("Connect a repository"))?.[1] ?? "";
  const check = validateManifest(example);
  assert.equal(check.ok, true, JSON.stringify(check));
  assert.deepEqual(check.fields, ["memory", "forge", "proofgit"]);
  assert.doesNotMatch(example, /:\/\//);
});

test("README ## CI: `--token --mint-token` writes the minted key to ~/.codex/.env only", async () => {
  assert.match(
    flat(section("CI")),
    /add `--mint-token`: the CLI mints one and writes it to `~\/\.codex\/\.env` as `PROOFMEM_TOKEN`, outside the repo\./
  );

  const r = await initWith(["--mint-token"]);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(r.mints, ["1"], "--mint-token must request a mint");
  assert.match(readFileSync(join(r.codexHome, ".env"), "utf8"), /^PROOFMEM_TOKEN=cmem_minted_readme_/m);
  assert.equal(existsSync(join(r.codexHome, "config.toml")), false, "a bare --mint-token writes no Codex config");
  assert.doesNotMatch(readFileSync(join(r.dir, ".mcp.json"), "utf8"), /cmem_minted/, "the key stays out of the repo");
});

test("README: init --codex and --copilot write only user-level files; --claude adds Claude Code's repo file", async () => {
  assert.match(flat(README), /`init --codex`, `init --copilot` and `init --antigravity` set up only those agents, in user-level files, so they need no repository and write nothing into one, and the same goes for `proofgit --codex` and `proofgit --copilot`; add `--claude` to configure Claude Code in the repository in the same run\./);
  assert.match(flat(section("ProofGit")), /the repo's `\.mcp\.json` \(Claude Code\), when you name no agent or add `--claude`;/);
  assert.match(flat(section("Google Antigravity")), /The plugin is user-level: the command writes nothing into a repository and runs from any folder/);
  assert.match(README, /\| `--claude` \| Configure Claude Code: a tokenless server in the repo's `\.mcp\.json`\./);
  assert.match(flat(section("GitHub Copilot")), /It writes nothing into the repository, so it runs anywhere: a repo `\.mcp\.json` server with the same name would override this entry in Copilot/);

  const codex = await initWith(["--codex"]);
  assert.equal(codex.code, 0, codex.stderr);
  assert.equal(existsSync(join(codex.dir, ".mcp.json")), false, "--codex alone writes no repo file");
  const copilot = await initWith(["--copilot"]);
  assert.equal(copilot.code, 0, copilot.stderr);
  assert.equal(existsSync(join(copilot.dir, ".mcp.json")), false, "--copilot alone writes no repo file");
  const both = await initWith(["--codex", "--claude"]);
  assert.equal(both.code, 0, both.stderr);
  assert.ok(existsSync(join(both.dir, ".mcp.json")), "--claude writes it");
});

// D1: the Copilot section was the one README section no test read, so its sign-in steps and the
// doctor's list could drift from the code with every test green.
test("README ## GitHub Copilot: Agent mode, Allow, Copilot's own sign-in and the doctor's list, as the CLI does them", async () => {
  const copilot = flat(section("GitHub Copilot"));
  assert.match(copilot, /Copilot signs in with OAuth and keeps the credential itself\./);
  assert.match(copilot, /It also writes `~\/\.copilot\/instructions\/proofmem\.instructions\.md` \(`applyTo: "\*\*"`\), which puts ProofMEM's ground rules into every Copilot chat/);
  assert.match(copilot, /A file of that name that this CLI did not write is left alone, and the doctor says so\./);
  assert.match(copilot, /Quit VS Code completely and start it again: Copilot reads instruction files only when it starts, and \*\*Developer: Reload Window\*\* is not enough/);
  assert.match(copilot, /In VS Code, start a Copilot chat in \*\*Agent\*\* mode and send a message: Copilot starts MCP servers inside a chat, and the sign-in starts with that first message\./);
  assert.match(copilot, /ProofMEM's read tools then run without asking, and its write tools ask first/);
  assert.match(copilot, /Ask mode offers the model no MCP tools at all/);
  assert.match(copilot, /When VS Code says the server wants to authenticate, choose \*\*Allow\*\* and sign in in the browser\./);
  const doctorList = [
    /a `\.mcp\.json` server with the same name: Copilot uses the repo's entry instead of yours;/,
    /a `"tools"` filter in `\.mcp\.json`: VS Code's Copilot ignores it \(the Copilot CLI honours it\);/,
    /a `\.vscode\/mcp\.json`: VS Code still hands its servers to Copilot;/,
    /Claude Code hooks in `\.claude\/settings\.json` or `\.claude\/settings\.local\.json`: Copilot runs them too, whatever `chat\.useClaudeHooks` says/,
    /It also warns when VS Code's `"chat\.tools\.global\.autoApprove"` is on/,
    /when your `proofmem` entry's `"tools"` list is not the one this version installs/,
    /when a hook other than ProofMEM's is registered on `sessionStart` or `userPromptSubmitted`/,
    /when `~\/\.copilot\/instructions\/proofmem\.instructions\.md` is missing, not ours, or out of date;/,
    /It also prints advice about GitHub's Copilot Memory, which keeps memories of its own: ProofMEM should be the one memory of record\. Turn it off in GitHub \(profile picture > \*\*Copilot settings\*\* > \*\*Features\*\* > \*\*Copilot Memory\*\* > "Don't use memories"; organization owners use the organization's Copilot Memory policy\), and run `\/memory off` in the Copilot CLI\. VS Code's `"chat\.copilot\.memory\.enabled"` does not turn it off in Copilot's agent/,
    /The doctor cannot read the GitHub setting, so this is advice, never a warning\./,
    /With the memory hooks installed it shows the door's verdict for the repository/,
    /The doctor never edits VS Code settings\./,
  ];
  for (const item of doctorList) assert.match(copilot, item);
  assert.match(flat(section("GitHub Copilot")), /Renewing does not revoke the old key, because ProofMEM has no way for a key to revoke itself/);

  // The closing message gives the same steps...
  const r = await initWith(["--copilot", "--hooks"]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(flat(r.stdout), /Instructions: \S+proofmem\.instructions\.md tells Copilot how to use the memory\./);
  assert.match(flat(r.stdout), /Quit VS Code completely and start it again: Copilot reads its instructions only when it starts, and Developer: Reload Window is not enough\./);
  assert.match(flat(r.stdout), /start a Copilot chat in Agent mode \(Ask mode offers no MCP tools\) and send a message: Copilot starts 'proofmem' for that chat and VS Code asks to authenticate\. Choose Allow and sign in in the browser\./);

  // ...and the doctor warns about each item on the list, in a repository that has all of them.
  const repo = r.dir;
  writeFileSync(join(repo, ".mcp.json"), JSON.stringify({ mcpServers: {
    proofmem: { type: "http", url: "https://proofmem.com/mcp" }, ops: { type: "http", url: "https://ops.example/mcp", tools: ["a"] } } }));
  mkdirSync(join(repo, ".vscode"));
  writeFileSync(join(repo, ".vscode", "mcp.json"), "{}");
  mkdirSync(join(repo, ".claude"));
  writeFileSync(join(repo, ".claude", "settings.json"), JSON.stringify({ hooks: { PreToolUse: [] } }));
  mkdirSync(join(repo, ".github", "hooks"), { recursive: true });
  writeFileSync(join(repo, ".github", "hooks", "team.json"), JSON.stringify({ version: 1, hooks: { sessionStart: [{ type: "command", bash: "x" }] } }));
  const settings = process.platform === "win32"
    ? join(r.env.APPDATA, "Code", "User", "settings.json")
    : process.platform === "darwin"
      ? join(r.home, "Library", "Application Support", "Code", "User", "settings.json")
      : join(r.env.XDG_CONFIG_HOME, "Code", "User", "settings.json");
  mkdirSync(join(settings, ".."), { recursive: true });
  writeFileSync(settings, '{ "chat.tools.global.autoApprove": true }');
  const cfgPath = join(r.env.COPILOT_HOME, "mcp-config.json");
  const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
  cfg.mcpServers.proofmem.tools.pop();
  writeFileSync(cfgPath, JSON.stringify(cfg));
  const doctor = await cliWith(r.env, ["doctor", "--copilot", "--claude", "--dir", repo]);
  assert.equal(doctor.code, 0, doctor.stdout + doctor.stderr);
  for (const warning of [
    /WARN .*defines 'proofmem' too: in this repo Copilot uses that entry/,
    /WARN .*ignores the "tools" filter on ops/,
    /WARN .*\.vscode.mcp\.json: VS Code still hands this legacy file's servers to Copilot/,
    /WARN .*Claude Code hooks: Copilot runs them too/,
    /WARN .*"chat\.tools\.global\.autoApprove": true lets Copilot run every terminal command/,
    /WARN Copilot config's 'proofmem' tools list lacks /,
    /WARN .*team\.json also registers sessionStart hooks/,
    /\n {2}instructions {2}ok\n/,
    /\n {2}memory {8}Copilot Memory is GitHub's own memory/,
    /door\s+.* uses ProofMEM \(all, default\)/,
  ]) assert.match(doctor.stdout, warning);
  assert.equal(readFileSync(settings, "utf8"), '{ "chat.tools.global.autoApprove": true }', "the doctor never edits VS Code settings");
});

test("package.json names GitHub Copilot in its description and keywords", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.match(pkg.description, /GitHub Copilot/);
  assert.ok(pkg.keywords.includes("github-copilot") && pkg.keywords.includes("copilot"), JSON.stringify(pkg.keywords));
  for (const agent of ["Claude Code", "Codex", "Antigravity"]) assert.match(pkg.description, new RegExp(agent));
});

// 0.5.2's Egress guard section said "GitHub Copilot runs it before every shell command ...", which
// contradicted the GitHub Copilot section: measured 2026-12-11 in VS Code 1.150, Copilot ran the
// preToolUse hook for the first terminal command and not for the next three. Only the Copilot CLI
// runs it before every call; the README and --help must say so everywhere they name the guard.
test("README ### Egress guard and --help: only the Copilot CLI runs the guard before every call; VS Code needs --git-backstop", async () => {
  assert.doesNotMatch(flat(README), /GitHub Copilot runs it before every/);
  // "### Egress guard" sits under "## Google Antigravity".
  const egress = flat(section("Google Antigravity"));
  assert.match(egress, /with `--copilot --hooks`, the GitHub Copilot CLI runs it before every shell command, file write or edit, web fetch and MCP tool call, but Copilot in VS Code does not run it before every call \(see \[GitHub Copilot\]\(#github-copilot\)\), so add `--git-backstop` there;/);
  assert.match(egress, /means the call is refused \(when Copilot runs the hook at all: in VS Code it often does not\);/);
  assert.match(flat(section("GitHub Copilot")), /Copilot in VS Code does not run these hooks before every tool call/);
  const help = await cliWith(process.env, ["--help"]);
  assert.equal(help.code, 0);
  assert.match(flat(help.stdout), /with --copilot, every shell command, file edit, web fetch and MCP call in the Copilot CLI \(Copilot in VS Code skips it: add --git-backstop\)\./);
});
