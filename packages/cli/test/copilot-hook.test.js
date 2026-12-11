/**
 * The Copilot memory hooks: assets/shared/copilot-hook.mjs (the shim Copilot runs) and
 * copilot-adapter.mjs. A stub plays ProofMEM's REST API and records every request, so "no request"
 * is a checked property, not an assumption. Payloads use Copilot's camelCase shapes from the P0 probe
 * (VS Code 1.146, copilot-cli 1.0.108).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { claimOnce, main, MAX_CHARS, normalize, workspaceMemoryHook } from "../assets/shared/copilot-adapter.mjs";
import { resolveBash } from "../assets/shared/resolve-bash.mjs";
import { findRepoRoot } from "../dist/manifest.js";
import { renderProductSkill, SKILL_VARIANTS } from "../dist/skills.js";

const SHARED = fileURLToPath(new URL("../assets/shared/", import.meta.url));
const HOOK_TOKEN = `cmem_${"h".repeat(64)}`;
const OPERATOR_TOKEN = `mcp_${"o".repeat(64)}`;
const ALL = { mode: "all", repos: [], source: "default" };

const note = (id, namespace, title, content, tags = [], score = 0.03) => ({ id, namespace, title, content, tags, rrf_score: score, note_type: "fact" });
const CORPUS = {
  memory: [note(11, "memory", "demo deploy protocol", "demo deploys from main only", ["repo:demo"], 0.02)],
  deploy: [note(21, "deploy", "demo release checklist", "demo: tag, push, verify", ["demo"], 0.01)],
  rules: [note(41, "rules", "global rule", "never print secrets", [], 0.0)],
};

async function withStub(fn, corpus = CORPUS, bootstrap = {}) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    let body = "";
    for await (const chunk of req) body += chunk;
    requests.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), auth: req.headers.authorization });
    const send = (status, payload) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(payload)); };
    if (url.pathname === "/api/memory_bootstrap" && req.method === "POST") {
      return send(200, { repo: JSON.parse(body || "{}").repo, repo_notes: [], personal_rules: [], secret_keys: [], ...bootstrap });
    }
    if (url.pathname === "/api/memory_persistent" && req.method === "GET") {
      const rows = corpus[url.searchParams.get("namespace") || "default"] ?? [];
      return send(200, { engine: "caveaumem", results: rows });
    }
    return send(404, { error: "unknown" });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    return await fn({ base: `http://127.0.0.1:${server.address().port}`, requests });
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  }
}

/** A repository "demo", a PROOFMEM_HOME and a hook key file. */
function workspace() {
  const root = mkdtempSync(join(tmpdir(), "copilot-hook-"));
  const repo = join(root, "demo");
  mkdirSync(join(repo, ".git"), { recursive: true });
  const proofmemHome = join(root, "proofmem-home");
  mkdirSync(proofmemHome);
  const tokenFile = join(proofmemHome, "hook-token");
  writeFileSync(tokenFile, `${HOOK_TOKEN}\n`);
  return { root, repo, proofmemHome, tokenFile };
}
const configFor = (base, tokenFile, extra = {}) => ({ memoryApiUrl: `${base}/api`, hookTokenFile: tokenFile, ...extra });
const contextOf = (line) => JSON.parse(line).additionalContext ?? "";
const PROMPT = "How do I deploy the demo repo to production safely?";

test("session start injects the repository's memory once, as Copilot's flat additionalContext", async () => {
  const { repo, proofmemHome, tokenFile } = workspace();
  await withStub(async ({ base, requests }) => {
    const options = { env: { PROOFMEM_HOME: proofmemHome }, config: configFor(base, tokenFile), door: ALL,
      stdin: JSON.stringify({ sessionId: "s1", timestamp: Date.now(), cwd: repo, source: "new", initialPrompt: "" }) };
    const line = await main("session-start", options);
    const parsed = JSON.parse(line);
    assert.deepEqual(Object.keys(parsed), ["additionalContext"], "the flat shape Copilot delivers, nothing else");
    assert.match(parsed.additionalContext, /demo deploy protocol/);
    assert.ok(parsed.additionalContext.length <= MAX_CHARS["session-start"]);
    assert.ok(requests.length > 0 && requests.every((r) => r.auth === `Bearer ${HOOK_TOKEN}`), "only the hook key is sent");
    const before = requests.length;
    assert.equal(await main("session-start", options), "{}", "a second copy of the hook injects nothing");
    assert.equal(requests.length, before, "and asks nothing");
  });
});

test("a prompt adds its notes; VS Code's CR LF is trimmed off the query", async () => {
  const { repo, proofmemHome, tokenFile } = workspace();
  await withStub(async ({ base, requests }) => {
    const line = await main("prompt", { env: { PROOFMEM_HOME: proofmemHome }, config: configFor(base, tokenFile), door: ALL,
      stdin: JSON.stringify({ sessionId: "s2", timestamp: Date.now(), cwd: repo, prompt: `${PROMPT}\r\n` }) });
    assert.match(contextOf(line), /\[11 · memory\] demo deploy protocol/);
    const queries = requests.filter((r) => r.path === "/api/memory_persistent").map((r) => r.query.query);
    assert.ok(queries.length > 0 && queries.every((q) => q === PROMPT), "the query is the trimmed prompt");
  });
});

test("a prompt block fits Copilot's limit whole: the core drops a note, the cut never takes the footer", async () => {
  // 0.2.17's core allows 6,000 characters for a prompt block; Copilot passes on 4,500. Each note here
  // makes a ~1,000-character line, so five of them do not fit.
  const long = (n) => `NOTE-${n} ` + "a deploy step that matters, ".repeat(34);
  const corpus = { memory: [1, 2, 3, 4, 5].map((n) => note(100 + n, "memory", `demo note ${n}`, long(n), ["repo:demo"], 0.05 - n / 1000)) };
  const { repo, proofmemHome, tokenFile } = workspace();
  await withStub(async ({ base }) => {
    const line = await main("prompt", { env: { PROOFMEM_HOME: proofmemHome, HARNESS_PROMPT_NOTE_CHARS: "1500" }, config: configFor(base, tokenFile), door: ALL,
      stdin: JSON.stringify({ sessionId: "cap", cwd: repo, prompt: PROMPT }) });
    const context = contextOf(line);
    assert.ok(context.length <= MAX_CHARS.prompt, `within Copilot's limit (${context.length})`);
    assert.match(context, /\(Full note: persistent_recall on the proofmem MCP server with that note's namespace\.\)$/, "the footer survives");
    assert.match(context, /\[101 · memory\]/, "the first notes are shown whole");
    assert.doesNotMatch(context, /\[105 · memory\]/, "the one that does not fit is left out, not cut");
  }, corpus);
});

test("the core's tuning settings reach it from the editor's environment; credentials in it never do", async () => {
  const { repo, proofmemHome, tokenFile } = workspace();
  await withStub(async ({ base, requests }) => {
    const env = { PROOFMEM_HOME: proofmemHome, HARNESS_SESSION_START: "off",
      CAVEAUMEM_API_TOKEN: OPERATOR_TOKEN, HARNESS_MEMORY_TOKEN_VAR: "CAVEAU_MCP_TOKEN", CAVEAU_MCP_TOKEN: OPERATOR_TOKEN };
    const start = await main("session-start", { env, config: configFor(base, tokenFile), door: ALL,
      stdin: JSON.stringify({ sessionId: "env1", cwd: repo, source: "new" }) });
    assert.equal(start, "{}", "HARNESS_SESSION_START=off reached the core: nothing injected");
    assert.equal(requests.length, 0, "and nothing asked (0.4.1 ignored the setting and bootstrapped)");
    await main("prompt", { env, config: configFor(base, tokenFile), door: ALL, stdin: JSON.stringify({ sessionId: "env1", cwd: repo, prompt: PROMPT }) });
    assert.ok(requests.length > 0 && requests.every((r) => r.auth === `Bearer ${HOOK_TOKEN}`), "only the hook key is ever sent");
  });
});

test("a repository outside the pilot, or a door that is off, makes no request at all", async () => {
  const { repo, proofmemHome, tokenFile } = workspace();
  await withStub(async ({ base, requests }) => {
    const stdin = JSON.stringify({ sessionId: "s3", cwd: repo, prompt: PROMPT });
    const base_ = { env: { PROOFMEM_HOME: proofmemHome }, config: configFor(base, tokenFile), stdin };
    assert.equal(await main("prompt", { ...base_, door: { mode: "pilot", repos: ["other"], source: "door.json" } }), "{}");
    assert.equal(await main("session-start", { ...base_, door: { mode: "off", repos: [], source: "invalid" } }), "{}");
    assert.equal(requests.length, 0);
  });
});

test("with no hook key an operator token in the environment is never used", async () => {
  const { repo, proofmemHome } = workspace();
  await withStub(async ({ base, requests }) => {
    const env = { PROOFMEM_HOME: proofmemHome, BNL_MEMORY_MCP_TOKEN: OPERATOR_TOKEN, CAVEAU_MCP_TOKEN: OPERATOR_TOKEN, CAVEAUMEM_API_URL: base };
    const options = { env, config: { memoryApiUrl: `${base}/api` }, door: ALL };
    assert.equal(await main("prompt", { ...options, stdin: JSON.stringify({ sessionId: "s4", cwd: repo, prompt: PROMPT }) }), "{}");
    const start = contextOf(await main("session-start", { ...options, stdin: JSON.stringify({ sessionId: "s4", cwd: repo }) }));
    assert.match(start, /found no hook key\. Renew it by re-running `npx @bluenotelogic\/harness init --copilot --hooks`/);
    assert.equal(requests.length, 0);
  });
});

test("the workspace's own memory hooks win: Copilot runs them, so these stand down", async () => {
  const { repo, proofmemHome, tokenFile } = workspace();
  mkdirSync(join(repo, ".claude"));
  const launcher = 'node -e "const f=require(\'fs\')" mem-session-start';
  writeFileSync(join(repo, ".claude", "settings.json"), JSON.stringify({ hooks: {
    SessionStart: [{ hooks: [{ type: "command", command: launcher }] }],
    PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: 'node -e "x" pre-bash-guard' }] }],
  } }));
  writeFileSync(join(repo, ".claude", "settings.local.json"), JSON.stringify({ hooks: {
    UserPromptSubmit: [{ hooks: [{ type: "command", command: "node C:/Users/x/.claude/hooks/memory-door.mjs prompt" }] }],
  } }));
  assert.match(workspaceMemoryHook(repo, "session-start"), /settings\.json: mem-session-start/);
  assert.match(workspaceMemoryHook(repo, "prompt"), /settings\.local\.json: memory-door\.mjs/);
  assert.equal(workspaceMemoryHook(repo, "nonsense"), "");
  await withStub(async ({ base, requests }) => {
    const options = { env: { PROOFMEM_HOME: proofmemHome, COPILOT_PROJECT_DIR: repo }, config: configFor(base, tokenFile), door: ALL };
    assert.equal(await main("session-start", { ...options, stdin: JSON.stringify({ sessionId: "s5", cwd: repo }) }), "{}");
    assert.equal(await main("prompt", { ...options, stdin: JSON.stringify({ sessionId: "s5", cwd: repo, prompt: PROMPT }) }), "{}");
    assert.equal(requests.length, 0);
  });
  const plain = mkdtempSync(join(tmpdir(), "copilot-plain-"));
  mkdirSync(join(plain, ".claude"));
  writeFileSync(join(plain, ".claude", "settings.json"), JSON.stringify({ hooks: {
    SessionStart: [{ hooks: [{ type: "command", command: "node scripts/session-banner.mjs" }] }],
  } }));
  assert.equal(workspaceMemoryHook(plain, "session-start"), "", "a non-memory hook does not count");
});

// A workspace opened in a subfolder of the repository still runs the repository's own hooks, so the
// stand-down looks from there up to the repository root, as the Codex adapter does (before 0.4.3 it
// read only the workspace folder, and memory came twice).
test("from a subfolder workspace the repository's memory hooks still win; a folder above the repository is not read", async () => {
  const { repo, proofmemHome, tokenFile } = workspace();
  const sub = join(repo, "packages", "app");
  mkdirSync(sub, { recursive: true });
  mkdirSync(join(repo, ".claude"));
  writeFileSync(join(repo, ".claude", "settings.json"), JSON.stringify({ hooks: {
    SessionStart: [{ hooks: [{ type: "command", command: "bash scripts/mem-session-start.sh" }] }],
    UserPromptSubmit: [{ hooks: [{ type: "command", command: "node scripts/claude-hook.mjs mem-prompt-context" }] }],
  } }));
  assert.match(workspaceMemoryHook(sub, "session-start"), /\.claude[\\/]settings\.json: mem-session-start\.sh/, "found from the subfolder");
  assert.match(workspaceMemoryHook(sub, "prompt"), /mem-prompt-context/);
  await withStub(async ({ base, requests }) => {
    const options = { env: { PROOFMEM_HOME: proofmemHome }, config: configFor(base, tokenFile), door: ALL };
    // The workspace comes from the payload's cwd here, and from COPILOT_PROJECT_DIR below.
    assert.equal(await main("session-start", { ...options, stdin: JSON.stringify({ sessionId: "w1", cwd: sub }) }), "{}");
    assert.equal(await main("prompt", { ...options, env: { ...options.env, COPILOT_PROJECT_DIR: sub },
      stdin: JSON.stringify({ sessionId: "w1", cwd: sub, prompt: PROMPT }) }), "{}");
    assert.equal(requests.length, 0, "standing down asks nothing");
  });

  // The search stops at the repository root: a .claude folder above it belongs to another project.
  const outer = mkdtempSync(join(tmpdir(), "copilot-outer-"));
  mkdirSync(join(outer, ".claude"));
  writeFileSync(join(outer, ".claude", "settings.json"), JSON.stringify({ hooks: {
    SessionStart: [{ hooks: [{ type: "command", command: "node /x/caveau-session-start.mjs" }] }],
  } }));
  const inner = join(outer, "inner");
  mkdirSync(join(inner, ".git"), { recursive: true });
  assert.equal(workspaceMemoryHook(join(inner, "src"), "session-start"), "", "from below the repository root");
  assert.equal(workspaceMemoryHook(inner, "session-start"), "", "and from the root itself");
  await withStub(async ({ base }) => {
    const line = await main("session-start", { env: { PROOFMEM_HOME: proofmemHome }, config: configFor(base, tokenFile), door: ALL,
      stdin: JSON.stringify({ sessionId: "w2", cwd: inner }) });
    assert.notEqual(line, "{}", "inside that repository the hooks serve memory");
  });
});

// The walk is for a workspace inside a repository. Outside one, only the workspace's own .claude
// counts, and the home folder's .claude (the user's own settings, which Copilot never runs) is read
// only when the home folder is the workspace. Without both rules a workspace in a scratch folder
// walked up to ~/.claude/settings.json and stood down because of the BNL door registered there.
test("outside a repository only the workspace is read, and the home folder only when it is the workspace", () => {
  const memoryHook = (dir) => {
    mkdirSync(join(dir, ".claude"), { recursive: true });
    writeFileSync(join(dir, ".claude", "settings.json"), JSON.stringify({ hooks: {
      SessionStart: [{ hooks: [{ type: "command", command: "node C:/u/.claude/hooks/memory-door.mjs session-start" }] }],
    } }));
  };
  const parent = mkdtempSync(join(tmpdir(), "copilot-loose-"));
  memoryHook(parent);
  const loose = join(parent, "notes");
  mkdirSync(loose);
  if (findRepoRoot(loose) === null) {
    assert.equal(workspaceMemoryHook(loose, "session-start"), "", "a parent of a folder outside git is not this workspace's");
  }
  assert.match(workspaceMemoryHook(parent, "session-start"), /memory-door\.mjs/, "the workspace's own file still counts");

  // A home folder that is a repository (dotfiles): its .claude is still the user's own config.
  const home = mkdtempSync(join(tmpdir(), "copilot-home-repo-"));
  mkdirSync(join(home, ".git"));
  memoryHook(home);
  const project = join(home, "projects", "site");
  mkdirSync(project, { recursive: true });
  assert.equal(workspaceMemoryHook(project, "session-start", home), "", "never read as a project's");
  assert.match(workspaceMemoryHook(home, "session-start", home), /memory-door\.mjs/, "unless the home folder is the workspace");
});

// The proofmem-memory skill tells the agent not to bootstrap again when a hook already injected
// memory, by the words that block starts with. The skill once named only "memory loaded" and
// "bootstrap", while these hooks open with "bnl-memory index" by default, so an agent could bootstrap
// twice. This runs the real vendored core in both session-start modes and checks every rendering of
// the skill quotes what it printed.
test("the memory skill's do-not-bootstrap-again cue quotes the header these hooks really print", async () => {
  const { repo, proofmemHome, tokenFile } = workspace();
  const headers = [];
  await withStub(async ({ base }) => {
    for (const [mode, session] of [["", "cue-index"], ["full", "cue-full"]]) {
      const env = { PROOFMEM_HOME: proofmemHome, ...(mode ? { HARNESS_SESSION_START: mode } : {}) };
      const context = contextOf(await main("session-start", { env, config: configFor(base, tokenFile), door: ALL,
        stdin: JSON.stringify({ sessionId: session, cwd: repo }) }));
      const header = /^(.+?) \(repo: demo\)/.exec(context)?.[1];
      assert.ok(header, `${mode || "index"}: a header opens the block: ${context.slice(0, 80)}`);
      headers.push(header);
    }
  });
  assert.deepEqual(headers, ["bnl-memory index", "bnl-memory bootstrap"]);
  for (const variant of SKILL_VARIANTS) {
    const skill = renderProductSkill("proofmem-memory", variant).find((f) => f.relativePath === "proofmem-memory/SKILL.md").content;
    const cue = /^- If the session already began with a memory block[^\n]*$/m.exec(skill)?.[0] ?? "";
    for (const header of headers) assert.ok(cue.includes(`"${header}"`), `${variant}: the cue names "${header}": ${cue}`);
  }
});

// The core points a bootstrap's secret key names at "the memory secret tool", which an agent signed
// in to ProofMEM does not have (and Copilot's tools list leaves out). The names stay; the pointer goes.
test("secret key names come through as names only, without pointing at a secret tool the agent cannot call", async () => {
  const { repo, proofmemHome, tokenFile } = workspace();
  await withStub(async ({ base }) => {
    const context = contextOf(await main("session-start", { env: { PROOFMEM_HOME: proofmemHome }, config: configFor(base, tokenFile), door: ALL,
      stdin: JSON.stringify({ sessionId: "secrets", cwd: repo }) }));
    assert.match(context, /^## Secret keys \(names only: a ProofMEM sign-in cannot read secret values, so ask the user for one a task needs\): deploy\.token, ci\.key$/m);
    assert.doesNotMatch(context, /memory secret tool/);
  }, CORPUS, { secret_keys: [{ key: "deploy.token" }, "ci.key"] });
});

test("malformed stdin, an unknown action and the doctor's probe", async () => {
  assert.equal(await main("prompt", { stdin: "{not json", env: {}, door: ALL }), "{}");
  assert.equal(await main("pre-tool", { stdin: "{}", env: {}, door: ALL }), "{}", "a memory-only install has no tool hooks");
  assert.equal(JSON.parse(await main("probe", { env: {} })).ok, true);
  assert.deepEqual(normalize({ sessionId: "a", cwd: "", prompt: "x \r\n" }, { COPILOT_PROJECT_DIR: "C:/w" }),
    { session_id: "a", cwd: "C:/w", source: "", prompt: "x" });
});

test("the session-start context carries the hook key's expiry warning", async () => {
  const { repo, proofmemHome, tokenFile } = workspace();
  await withStub(async ({ base }) => {
    const now = Date.parse("2027-01-01T00:00:00.000Z");
    const config = configFor(base, tokenFile, { hookTokenExpiresAt: "2027-01-05T00:00:00.000Z" });
    const line = await main("session-start", { env: { PROOFMEM_HOME: proofmemHome }, config, door: ALL, now,
      stdin: JSON.stringify({ sessionId: "s7", cwd: repo }) });
    assert.match(contextOf(line), /hook credential expires at 2027-01-05T00:00:00\.000Z\. Renew it by re-running `npx @bluenotelogic\/harness init --copilot --hooks`/);
  });
});

test("claimOnce: one claim per key until the marker's time is up", () => {
  const dir = join(mkdtempSync(join(tmpdir(), "copilot-markers-")), "m");
  const now = Date.now();
  assert.equal(claimOnce(dir, "k", 1000, now), true);
  assert.equal(claimOnce(dir, "k", 1000, now), false);
  assert.equal(claimOnce(dir, "other", 1000, now), true);
  assert.equal(claimOnce(dir, "k", 1000, now + 60_000), true, "an expired marker is reclaimed");
});

function runNode(command, args, { input = "", env = process.env, shell = false } = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { env, windowsHide: true, shell });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("close", (status) => resolve({ status, stdout, stderr }));
    child.stdin.end(input);
  });
}

test("the shim prints {} and exits 0 when the adapter is missing or throws", async () => {
  for (const adapter of [null, "throw new Error('broken at import');\n", "export async function main() { throw new Error('broken'); }\n"]) {
    const dir = mkdtempSync(join(tmpdir(), "copilot-shim-"));
    copyFileSync(join(SHARED, "copilot-hook.mjs"), join(dir, "copilot-hook.mjs"));
    if (adapter) writeFileSync(join(dir, "copilot-adapter.mjs"), adapter);
    const result = await runNode(process.execPath, [join(dir, "copilot-hook.mjs"), "prompt"], { input: "{}" });
    assert.equal(result.status, 0, String(adapter));
    assert.equal(result.stdout.trim(), "{}", String(adapter));
  }
});

// The command the installer will register, run the way Copilot runs it: through PowerShell on
// Windows (and through bash), from an installed-layout folder with its config.json.
test("the registered command delivers memory under PowerShell and bash", async (t) => {
  const { repo, proofmemHome, tokenFile } = workspace();
  const root = join(proofmemHome, "..", "copilot-home", "proofmem");
  mkdirSync(join(root, "scripts"), { recursive: true });
  for (const name of readdirSync(SHARED).filter((n) => n.endsWith(".mjs"))) copyFileSync(join(SHARED, name), join(root, "scripts", name));
  writeFileSync(join(proofmemHome, "door.json"), JSON.stringify({ version: 1, mode: "all" }));
  const hook = join(root, "scripts", "copilot-hook.mjs").replace(/\\/g, "/");
  const command = `node "${hook}" prompt`;
  await withStub(async ({ base, requests }) => {
    writeFileSync(join(root, "config.json"), JSON.stringify(configFor(base, tokenFile)));
    const env = { ...process.env, PROOFMEM_HOME: proofmemHome, BNL_MEMORY_MCP_TOKEN: OPERATOR_TOKEN };
    delete env.CAVEAUMEM_API_TOKEN;
    delete env.CAVEAUMEM_API_URL;
    const shells = [];
    if (process.platform === "win32") shells.push(["powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command]]);
    let bash = null;
    try { bash = resolveBash(); } catch { /* no bash on this machine */ }
    if (bash) shells.push([bash, ["-c", command]]);
    if (!shells.length) return t.skip("neither PowerShell nor bash is available");
    for (const [index, [shell, args]] of shells.entries()) {
      const input = JSON.stringify({ sessionId: `e2e-${index}`, cwd: repo, prompt: `${PROMPT}\r\n` });
      const result = await runNode(shell, args, { input, env });
      assert.equal(result.status, 0, `${shell}: ${result.stderr}`);
      assert.match(contextOf(result.stdout.trim()), /demo deploy protocol/, shell);
    }
    assert.ok(requests.every((r) => r.auth === `Bearer ${HOOK_TOKEN}`), "the operator token in the environment never left the machine");
  });
});
