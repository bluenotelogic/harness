/**
 * The Claude Code memory hooks: assets/shared/claude-memory-hook.mjs (the shim the proofmem-memory
 * plugin runs) and claude-adapter.mjs, over the shared flow in memory-hook.mjs. A stub plays ProofMEM's
 * REST API and records every request. Payloads and output follow Claude Code's hooks reference:
 * {session_id, cwd, hook_event_name, source | prompt} in, {"hookSpecificOutput": {hookEventName,
 * additionalContext}} out.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { main, MAX_CHARS, normalize, otherMemoryHook } from "../assets/shared/claude-adapter.mjs";

const SHARED = fileURLToPath(new URL("../assets/shared/", import.meta.url));
const HOOK_TOKEN = `cmem_${"k".repeat(64)}`;
const OPERATOR_TOKEN = `mcp_${"o".repeat(64)}`;
const ALL = { mode: "all", repos: [], source: "default" };
const NOTHING = "{}";

const note = (id, namespace, title, content, tags = [], score = 0.03) => ({ id, namespace, title, content, tags, rrf_score: score, note_type: "fact" });
const CORPUS = {
  memory: [note(11, "memory", "demo deploy protocol", "demo deploys from main only", ["repo:demo"], 0.02)],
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
      return send(200, { engine: "caveaumem", results: CORPUS[url.searchParams.get("namespace") || "default"] ?? [] });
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

/** A repository "demo", a PROOFMEM_HOME, a hook key file and an empty Claude Code config folder. */
function workspace() {
  const root = mkdtempSync(join(tmpdir(), "claude-hook-"));
  const repo = join(root, "demo");
  mkdirSync(join(repo, ".git"), { recursive: true });
  const proofmemHome = join(root, "proofmem-home");
  mkdirSync(proofmemHome);
  const claudeDir = join(root, "claude-config");
  mkdirSync(claudeDir);
  const tokenFile = join(proofmemHome, "hook-token");
  writeFileSync(tokenFile, `${HOOK_TOKEN}\n`);
  return { root, repo, proofmemHome, claudeDir, tokenFile, env: { PROOFMEM_HOME: proofmemHome, CLAUDE_CONFIG_DIR: claudeDir } };
}
const configFor = (base, tokenFile) => ({ memoryApiUrl: `${base}/api`, hookTokenFile: tokenFile });
const contextOf = (line) => JSON.parse(line).hookSpecificOutput?.additionalContext ?? "";
const PROMPT = "How do I deploy the demo repo to production safely?";
const startPayload = (sessionId, cwd) => JSON.stringify({
  session_id: sessionId, transcript_path: "/tmp/t.jsonl", cwd, hook_event_name: "SessionStart", source: "startup",
});
const promptPayload = (sessionId, cwd, prompt = PROMPT) => JSON.stringify({
  session_id: sessionId, transcript_path: "/tmp/t.jsonl", cwd, permission_mode: "default", hook_event_name: "UserPromptSubmit", prompt,
});
const settingsWith = (event, command) => JSON.stringify({ hooks: { [event]: [{ hooks: [{ type: "command", command }] }] } });

test("session start injects the repository's memory once, as Claude Code's additionalContext", async () => {
  const w = workspace();
  await withStub(async ({ base, requests }) => {
    const options = { env: w.env, config: configFor(base, w.tokenFile), door: ALL, stdin: startPayload("s1", w.repo), home: w.root };
    const parsed = JSON.parse(await main("session-start", options));
    assert.deepEqual(Object.keys(parsed), ["hookSpecificOutput"]);
    assert.equal(parsed.hookSpecificOutput.hookEventName, "SessionStart");
    assert.match(parsed.hookSpecificOutput.additionalContext, /demo deploy protocol/);
    assert.ok(parsed.hookSpecificOutput.additionalContext.length <= MAX_CHARS["session-start"]);
    assert.ok(requests.length > 0 && requests.every((r) => r.auth === `Bearer ${HOOK_TOKEN}`), "only the hook key is sent");
    const before = requests.length;
    assert.equal(await main("session-start", options), NOTHING, "a second copy of the hook injects nothing");
    assert.equal(requests.length, before, "and asks nothing");
  });
});

test("a prompt adds its notes as UserPromptSubmit context, within Claude Code's 10,000-character cap", async () => {
  const w = workspace();
  await withStub(async ({ base, requests }) => {
    const line = await main("prompt", { env: w.env, config: configFor(base, w.tokenFile), door: ALL,
      stdin: promptPayload("s2", w.repo, `${PROMPT}\n`), home: w.root });
    assert.equal(JSON.parse(line).hookSpecificOutput.hookEventName, "UserPromptSubmit");
    assert.match(contextOf(line), /\[11 · memory\] demo deploy protocol/);
    const queries = requests.filter((r) => r.path === "/api/memory_persistent").map((r) => r.query.query);
    assert.ok(queries.length > 0 && queries.every((q) => q === PROMPT), "the query is the trimmed prompt");
  });
  assert.deepEqual(MAX_CHARS, { "session-start": 10_000, prompt: 10_000 });
});

test("the door off, another event's payload, or no hook key: nothing asked, and an operator token is never used", async () => {
  const w = workspace();
  await withStub(async ({ base, requests }) => {
    const options = { env: w.env, config: configFor(base, w.tokenFile), home: w.root };
    assert.equal(await main("prompt", { ...options, door: { mode: "pilot", repos: ["other"], source: "door.json" }, stdin: promptPayload("s3", w.repo) }), NOTHING);
    assert.equal(await main("session-start", { ...options, door: ALL, stdin: promptPayload("s3", w.repo) }), NOTHING);
    const env = { ...w.env, BNL_MEMORY_MCP_TOKEN: OPERATOR_TOKEN, PROOFMEM_TOKEN: OPERATOR_TOKEN };
    const noKey = { env, config: { memoryApiUrl: `${base}/api` }, door: ALL, home: w.root };
    assert.equal(await main("prompt", { ...noKey, stdin: promptPayload("s4", w.repo) }), NOTHING);
    assert.match(contextOf(await main("session-start", { ...noKey, stdin: startPayload("s4", w.repo) })),
      /found no hook key\. Renew it by re-running `npx @bluenotelogic\/harness init --claude --hooks`/);
    assert.equal(requests.length, 0);
  });
});

test("it stands down where a Caveau memory hook already injects the same memory: user or project settings", async () => {
  const w = workspace();
  await withStub(async ({ base, requests }) => {
    const options = { env: w.env, config: configFor(base, w.tokenFile), door: ALL, home: w.root };
    // The user's own settings.json runs memory-door.mjs on prompts (a hand-installed Caveau setup).
    writeFileSync(join(w.claudeDir, "settings.json"), settingsWith("UserPromptSubmit", "node C:/Users/x/.claude/hooks/memory-door.mjs prompt"));
    assert.equal(await main("prompt", { ...options, stdin: promptPayload("s5", w.repo) }), NOTHING);
    assert.match(otherMemoryHook(w.repo, "prompt", w.env, w.root), /settings\.json: memory-door\.mjs/);
    // ...but only for that event: session start still injects.
    assert.match(contextOf(await main("session-start", { ...options, stdin: startPayload("s5", w.repo) })), /demo deploy protocol/);

    // A project's .claude/settings.local.json, from a subfolder up to the repository root.
    writeFileSync(join(w.claudeDir, "settings.json"), "{}");
    mkdirSync(join(w.repo, ".claude"));
    mkdirSync(join(w.repo, "src"));
    writeFileSync(join(w.repo, ".claude", "settings.local.json"), settingsWith("SessionStart", "node \"$CLAUDE_PROJECT_DIR/hooks/caveau-session-start.mjs\""));
    assert.match(otherMemoryHook(join(w.repo, "src"), "session-start", w.env, w.root), /settings\.local\.json: caveau-session-start\.mjs/);
    const before = requests.length;
    assert.equal(await main("session-start", { ...options, stdin: startPayload("s6", join(w.repo, "src")) }), NOTHING);
    assert.equal(requests.length, before);

    // Other hooks (a status line, a guard) are not memory hooks.
    writeFileSync(join(w.repo, ".claude", "settings.local.json"), settingsWith("SessionStart", "node hooks/bnl-mcp-status.mjs --session-start"));
    assert.equal(otherMemoryHook(w.repo, "session-start", w.env, w.root), "");
  });
});

test("malformed stdin, an unknown action and the doctor's probe", async () => {
  assert.equal(await main("prompt", { stdin: "{not json", env: {}, door: ALL }), NOTHING);
  assert.equal(await main("pre-tool", { stdin: "{}", env: {}, door: ALL }), NOTHING, "a memory-only install has no tool hooks");
  const probe = JSON.parse(await main("probe", { env: {} }));
  assert.equal(probe.ok, true);
  assert.equal(probe.adapter, "claude");
  assert.deepEqual(normalize({ session_id: "a", cwd: "C:/w", prompt: "x \n", source: "resume" }),
    { session_id: "a", cwd: "C:/w", source: "resume", prompt: "x" });
});

function runNode(args, input) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { windowsHide: true });
    let stdout = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.on("close", (status) => resolve({ status, stdout }));
    child.stdin.end(input);
  });
}

test("the shim prints {} and exits 0 when the adapter is missing or throws", async () => {
  for (const adapter of [null, "throw new Error('broken at import');\n", "export async function main() { throw new Error('broken'); }\n"]) {
    const dir = mkdtempSync(join(tmpdir(), "claude-shim-"));
    copyFileSync(join(SHARED, "claude-memory-hook.mjs"), join(dir, "claude-memory-hook.mjs"));
    if (adapter) writeFileSync(join(dir, "claude-adapter.mjs"), adapter);
    const result = await runNode([join(dir, "claude-memory-hook.mjs"), "prompt"], "{}");
    assert.equal(result.status, 0, String(adapter));
    assert.equal(result.stdout.trim(), NOTHING, String(adapter));
  }
});
