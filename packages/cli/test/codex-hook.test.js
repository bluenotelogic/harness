/**
 * The Codex memory hooks: assets/shared/codex-memory-hook.mjs (the shim Codex runs) and
 * codex-adapter.mjs, over the shared flow in memory-hook.mjs. A stub plays ProofMEM's REST API and
 * records every request, so "no request" is a checked property, not an assumption. Payloads and
 * output use Codex's snake_case and hookSpecificOutput shapes, as Caveau Harness's Codex adapter
 * (scripts/codex-hook.mjs) has used them with real Codex runs since 0.2.10.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { main, MAX_CHARS, normalize, projectMemoryHook } from "../assets/shared/codex-adapter.mjs";
import { resolveBash } from "../assets/shared/resolve-bash.mjs";
import { findRepoRoot } from "../dist/manifest.js";

const SHARED = fileURLToPath(new URL("../assets/shared/", import.meta.url));
const HOOK_TOKEN = `cmem_${"k".repeat(64)}`;
const OPERATOR_TOKEN = `mcp_${"o".repeat(64)}`;
const ALL = { mode: "all", repos: [], source: "default" };
const NOTHING = '{"continue":true}';

const note = (id, namespace, title, content, tags = [], score = 0.03) => ({ id, namespace, title, content, tags, rrf_score: score, note_type: "fact" });
const CORPUS = {
  memory: [note(11, "memory", "demo deploy protocol", "demo deploys from main only", ["repo:demo"], 0.02)],
  deploy: [note(21, "deploy", "demo release checklist", "demo: tag, push, verify", ["demo"], 0.01)],
  rules: [note(41, "rules", "global rule", "never print secrets", [], 0.0)],
};

async function withStub(fn) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    let body = "";
    for await (const chunk of req) body += chunk;
    requests.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), auth: req.headers.authorization });
    const send = (status, payload) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(payload)); };
    if (url.pathname === "/api/memory_bootstrap" && req.method === "POST") {
      return send(200, { repo: JSON.parse(body || "{}").repo, repo_notes: [], personal_rules: [], secret_keys: [] });
    }
    if (url.pathname === "/api/memory_persistent" && req.method === "GET") {
      const rows = CORPUS[url.searchParams.get("namespace") || "default"] ?? [];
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
  const root = mkdtempSync(join(tmpdir(), "codex-hook-"));
  const repo = join(root, "demo");
  mkdirSync(join(repo, ".git"), { recursive: true });
  const proofmemHome = join(root, "proofmem-home");
  mkdirSync(proofmemHome);
  const tokenFile = join(proofmemHome, "hook-token");
  writeFileSync(tokenFile, `${HOOK_TOKEN}\n`);
  return { root, repo, proofmemHome, tokenFile };
}
const configFor = (base, tokenFile) => ({ memoryApiUrl: `${base}/api`, hookTokenFile: tokenFile });
const contextOf = (line) => JSON.parse(line).hookSpecificOutput?.additionalContext ?? "";
const PROMPT = "How do I deploy the demo repo to production safely?";
const startPayload = (sessionId, cwd) => JSON.stringify({
  session_id: sessionId, cwd, hook_event_name: "SessionStart", source: "startup", model: "gpt-5", transcript_path: null,
});
const promptPayload = (sessionId, cwd, prompt = PROMPT) => JSON.stringify({
  session_id: sessionId, cwd, hook_event_name: "UserPromptSubmit", prompt, turn_id: "t1", model: "gpt-5",
});

test("session start injects the repository's memory once, in Codex's hookSpecificOutput", async () => {
  const { repo, proofmemHome, tokenFile } = workspace();
  await withStub(async ({ base, requests }) => {
    const options = { env: { PROOFMEM_HOME: proofmemHome }, config: configFor(base, tokenFile), door: ALL, stdin: startPayload("c1", repo) };
    const parsed = JSON.parse(await main("session-start", options));
    assert.equal(parsed.continue, true);
    assert.equal(parsed.hookSpecificOutput.hookEventName, "SessionStart");
    assert.match(parsed.hookSpecificOutput.additionalContext, /demo deploy protocol/);
    assert.ok(parsed.hookSpecificOutput.additionalContext.length <= MAX_CHARS["session-start"]);
    assert.ok(requests.length > 0 && requests.every((r) => r.auth === `Bearer ${HOOK_TOKEN}`), "only the hook key is sent");
    const before = requests.length;
    assert.equal(await main("session-start", options), NOTHING, "a second copy of the hook injects nothing");
    assert.equal(requests.length, before, "and asks nothing");
  });
});

test("a prompt adds its notes as UserPromptSubmit context", async () => {
  const { repo, proofmemHome, tokenFile } = workspace();
  await withStub(async ({ base, requests }) => {
    const line = await main("prompt", { env: { PROOFMEM_HOME: proofmemHome }, config: configFor(base, tokenFile), door: ALL,
      stdin: promptPayload("c2", repo, `${PROMPT}\n`) });
    assert.equal(JSON.parse(line).hookSpecificOutput.hookEventName, "UserPromptSubmit");
    assert.match(contextOf(line), /\[11 · memory\] demo deploy protocol/);
    const queries = requests.filter((r) => r.path === "/api/memory_persistent").map((r) => r.query.query);
    assert.ok(queries.length > 0 && queries.every((q) => q === PROMPT), "the query is the trimmed prompt");
  });
});

test("outside the pilot, with the door off, or for another event's payload: no request at all", async () => {
  const { repo, proofmemHome, tokenFile } = workspace();
  await withStub(async ({ base, requests }) => {
    const options = { env: { PROOFMEM_HOME: proofmemHome }, config: configFor(base, tokenFile) };
    assert.equal(await main("prompt", { ...options, door: { mode: "pilot", repos: ["other"], source: "door.json" }, stdin: promptPayload("c3", repo) }), NOTHING);
    assert.equal(await main("session-start", { ...options, door: { mode: "off", repos: [], source: "invalid" }, stdin: startPayload("c3", repo) }), NOTHING);
    assert.equal(await main("session-start", { ...options, door: ALL, stdin: promptPayload("c3", repo) }), NOTHING,
      "a hook registered under the wrong event injects nothing");
    assert.equal(requests.length, 0);
  });
});

test("with no hook key an operator token in the environment is never used", async () => {
  const { repo, proofmemHome } = workspace();
  await withStub(async ({ base, requests }) => {
    const env = { PROOFMEM_HOME: proofmemHome, BNL_MEMORY_MCP_TOKEN: OPERATOR_TOKEN, PROOFMEM_TOKEN: OPERATOR_TOKEN, CAVEAUMEM_API_URL: base };
    const options = { env, config: { memoryApiUrl: `${base}/api` }, door: ALL };
    assert.equal(await main("prompt", { ...options, stdin: promptPayload("c4", repo) }), NOTHING);
    const start = contextOf(await main("session-start", { ...options, stdin: startPayload("c4", repo) }));
    assert.match(start, /found no hook key\. Renew it by re-running `npx @bluenotelogic\/harness init --codex --hooks`/);
    assert.equal(requests.length, 0);
  });
});

test("a project hook running the memory scripts directly wins; Caveau Harness's own Codex hook does not", async () => {
  const { repo, proofmemHome, tokenFile } = workspace();
  const sub = join(repo, "packages", "app");
  mkdirSync(sub, { recursive: true });
  mkdirSync(join(repo, ".codex"));
  const harness = { type: "command", command: "node scripts/codex-hook.mjs session-start", commandWindows: "node scripts/codex-hook.mjs session-start" };
  writeFileSync(join(repo, ".codex", "hooks.json"), JSON.stringify({ hooks: {
    SessionStart: [{ hooks: [harness] }],
    UserPromptSubmit: [{ hooks: [{ type: "command", command: "node scripts/codex-hook.mjs prompt-context" }] }],
  } }));
  assert.equal(projectMemoryHook(sub, "session-start"), "", "the harness hook stands its memory down for ours");
  assert.equal(projectMemoryHook(sub, "prompt"), "");

  writeFileSync(join(repo, ".codex", "hooks.json"), JSON.stringify({ hooks: {
    SessionStart: [{ hooks: [harness, { type: "command", command: "node /x/caveau-session-start.mjs", commandWindows: "node C:/x/caveau-session-start.mjs" }] }],
    UserPromptSubmit: [{ hooks: [{ type: "command", command: "echo", commandWindows: "node C:/x/caveau-user-prompt.mjs" }] }],
  } }));
  assert.match(projectMemoryHook(sub, "session-start"), /hooks\.json: caveau-session-start\.mjs/, "found from a subfolder, up to the repo root");
  assert.match(projectMemoryHook(sub, "prompt"), /caveau-user-prompt\.mjs/, "commandWindows counts too");
  assert.equal(projectMemoryHook(sub, "nonsense"), "");
  await withStub(async ({ base, requests }) => {
    const options = { env: { PROOFMEM_HOME: proofmemHome }, config: configFor(base, tokenFile), door: ALL };
    assert.equal(await main("session-start", { ...options, stdin: startPayload("c5", sub) }), NOTHING);
    assert.equal(await main("prompt", { ...options, stdin: promptPayload("c5", sub) }), NOTHING);
    assert.equal(requests.length, 0);
  });

  // The search stops at the repository root: a hooks file above it is another project's.
  const outer = mkdtempSync(join(tmpdir(), "codex-outer-"));
  mkdirSync(join(outer, ".codex"));
  writeFileSync(join(outer, ".codex", "hooks.json"), JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ command: "node /x/caveau-session-start.mjs" }] }] } }));
  const inner = join(outer, "inner");
  mkdirSync(join(inner, ".git"), { recursive: true });
  assert.equal(projectMemoryHook(inner, "session-start"), "");
});

// The same walk as Copilot's (memory-hook.mjs findUpToRepoRoot): outside a repository only the
// folder Codex runs in counts, and ~/.codex/hooks.json, where these hooks register themselves, is
// never read as a project's file unless Codex runs in the home folder itself.
test("outside a repository only cwd's .codex/hooks.json is read, and the home folder's only as cwd", () => {
  const direct = (dir) => {
    mkdirSync(join(dir, ".codex"), { recursive: true });
    writeFileSync(join(dir, ".codex", "hooks.json"), JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ command: "node /x/caveau-session-start.mjs" }] }] } }));
  };
  const parent = mkdtempSync(join(tmpdir(), "codex-loose-"));
  direct(parent);
  const loose = join(parent, "notes");
  mkdirSync(loose);
  if (findRepoRoot(loose) === null) assert.equal(projectMemoryHook(loose, "session-start"), "");
  assert.match(projectMemoryHook(parent, "session-start"), /caveau-session-start\.mjs/);
  const home = mkdtempSync(join(tmpdir(), "codex-home-repo-"));
  mkdirSync(join(home, ".git"));
  direct(home);
  mkdirSync(join(home, "src", "app"), { recursive: true });
  assert.equal(projectMemoryHook(join(home, "src", "app"), "session-start", home), "");
  assert.match(projectMemoryHook(home, "session-start", home), /caveau-session-start\.mjs/);
});

test("malformed stdin, an unknown action and the doctor's probe", async () => {
  assert.equal(await main("prompt", { stdin: "{not json", env: {}, door: ALL }), NOTHING);
  assert.equal(await main("pre-tool", { stdin: "{}", env: {}, door: ALL }), NOTHING, "a memory-only install has no tool hooks");
  const probe = JSON.parse(await main("probe", { env: {} }));
  assert.equal(probe.ok, true);
  assert.equal(probe.adapter, "codex");
  assert.deepEqual(normalize({ session_id: "a", cwd: "C:/w", prompt: "x \n", source: "resume" }),
    { session_id: "a", cwd: "C:/w", source: "resume", prompt: "x" });
});

function runNode(command, args, { input = "", env = process.env } = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { env, windowsHide: true });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("close", (status) => resolve({ status, stdout, stderr }));
    child.stdin.end(input);
  });
}

test("the shim prints {\"continue\":true} and exits 0 when the adapter is missing or throws", async () => {
  for (const adapter of [null, "throw new Error('broken at import');\n", "export async function main() { throw new Error('broken'); }\n"]) {
    const dir = mkdtempSync(join(tmpdir(), "codex-shim-"));
    copyFileSync(join(SHARED, "codex-memory-hook.mjs"), join(dir, "codex-memory-hook.mjs"));
    if (adapter) writeFileSync(join(dir, "codex-adapter.mjs"), adapter);
    const result = await runNode(process.execPath, [join(dir, "codex-memory-hook.mjs"), "prompt"], { input: "{}" });
    assert.equal(result.status, 0, String(adapter));
    assert.equal(result.stdout.trim(), NOTHING, String(adapter));
  }
});

// The command the installer registers, run the way Codex runs it (through PowerShell on Windows, and
// through bash), from an installed-layout folder with its config.json.
test("the registered command delivers memory under PowerShell and bash", async (t) => {
  const { repo, proofmemHome, tokenFile } = workspace();
  const root = join(proofmemHome, "..", "codex-home", "proofmem");
  mkdirSync(join(root, "scripts"), { recursive: true });
  for (const name of readdirSync(SHARED).filter((n) => n.endsWith(".mjs"))) copyFileSync(join(SHARED, name), join(root, "scripts", name));
  writeFileSync(join(proofmemHome, "door.json"), JSON.stringify({ version: 1, mode: "all" }));
  const hook = join(root, "scripts", "codex-memory-hook.mjs").replace(/\\/g, "/");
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
      const result = await runNode(shell, args, { input: promptPayload(`e2e-${index}`, repo), env });
      assert.equal(result.status, 0, `${shell}: ${result.stderr}`);
      assert.match(contextOf(result.stdout.trim()), /demo deploy protocol/, shell);
    }
    assert.ok(requests.every((r) => r.auth === `Bearer ${HOOK_TOKEN}`), "the operator token in the environment never left the machine");
  });
});
