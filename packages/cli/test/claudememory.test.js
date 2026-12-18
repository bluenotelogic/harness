// The ProofMEM memory hooks in Claude Code as a local plugin (src/claudememory.ts): the files it
// writes, the refusal over hand-installed Caveau memory hooks, the two `claude plugin` commands, the
// doctor's view, and the installed shim run as the plugin's hooks.json registers it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applyClaudeMemory,
  assertClaudeMemoryTarget,
  CLAUDE_MEMORY_FILES,
  CLAUDE_MEMORY_ID,
  claudeMemoryCommands,
  claudeMemoryInstalled,
  claudeMemoryPaths,
  claudeMemoryStatus,
  planClaudeMemory,
  userMemoryHooks,
} from "../dist/claudememory.js";
import { SKILL_MARKER } from "../dist/skills.js";
import { apply } from "../dist/writers.js";

const HOOK_TOKEN = `cmem_${"k".repeat(64)}`;

function home() {
  const root = mkdtempSync(join(tmpdir(), "bnl-claudememory-"));
  const env = { PROOFMEM_HOME: join(root, ".proofmem"), CLAUDE_CONFIG_DIR: join(root, ".claude") };
  mkdirSync(env.PROOFMEM_HOME, { recursive: true });
  mkdirSync(env.CLAUDE_CONFIG_DIR, { recursive: true });
  const keyFile = join(env.PROOFMEM_HOME, "hook-token");
  return { root, env, keyFile };
}
const byPath = (changes, path) => changes.find((c) => c.path === path);
const plan = (h) => planClaudeMemory({ hookTokenFile: h.keyFile, memoryApiUrl: "https://mem.acme.example/api", env: h.env });

test("the plugin: a folder marketplace of its own, two read-only hooks, the shared runtime, a config with no key", () => {
  const h = home();
  const paths = claudeMemoryPaths(h.env);
  const changes = plan(h);
  assert.equal(paths.root, join(h.env.PROOFMEM_HOME, "claude-memory"));
  assert.equal(changes.at(-1).path, paths.hooks, "hooks.json is written last, after every file it runs");
  assert.equal(changes[0].path, join(paths.root, SKILL_MARKER));

  const hooks = JSON.parse(byPath(changes, paths.hooks).after).hooks;
  assert.deepEqual(Object.keys(hooks), ["SessionStart", "UserPromptSubmit"], "no tool event, no Stop: only reads");
  const shim = paths.shim.replace(/\\/g, "/");
  assert.deepEqual(hooks.SessionStart, [{ hooks: [{ type: "command", command: `node "${shim}" session-start`, timeout: 30 }] }]);
  assert.deepEqual(hooks.UserPromptSubmit, [{ hooks: [{ type: "command", command: `node "${shim}" prompt`, timeout: 20 }] }]);

  for (const name of CLAUDE_MEMORY_FILES) {
    assert.equal(byPath(changes, join(paths.scripts, name)).after,
      readFileSync(new URL(`../assets/shared/${name}`, import.meta.url), "utf8"), `${name} is the shared file`);
  }
  assert.deepEqual(JSON.parse(byPath(changes, paths.config).after), { memoryApiUrl: "https://mem.acme.example/api", hookTokenFile: h.keyFile });
  const market = JSON.parse(byPath(changes, paths.marketplace).after);
  assert.equal(market.name, "proofmem-memory-local");
  assert.deepEqual(market.plugins.map((p) => [p.name, p.source]), [["proofmem-memory", "./proofmem-memory"]]);
  assert.match(JSON.parse(byPath(changes, paths.manifest).after).version, /^1\.0\.0-[0-9a-f]{8}$/);
  for (const file of [paths.marker, paths.config, paths.marketplace, paths.manifest, paths.readme, paths.hooks]) {
    assert.doesNotMatch(byPath(changes, file).after, /(?:cmem|mcp)_[A-Za-z0-9_-]{16}/, `${file} holds no key`);
  }

  // A different memory API is a different plugin version, so Claude Code reads it as changed.
  const other = planClaudeMemory({ hookTokenFile: h.keyFile, memoryApiUrl: "https://proofmem.com/api", env: h.env });
  assert.notEqual(byPath(other, paths.manifest).after, byPath(changes, paths.manifest).after);
});

test("refused over hand-installed Caveau memory hooks, and over a folder we did not make", () => {
  const h = home();
  const settings = join(h.env.CLAUDE_CONFIG_DIR, "settings.json");
  writeFileSync(settings, JSON.stringify({ hooks: {
    SessionStart: [{ hooks: [{ type: "command", command: "node C:/Users/x/.claude/hooks/memory-door.mjs session-start" }] }],
    UserPromptSubmit: [{ hooks: [{ type: "command", command: "node C:/Users/x/.claude/hooks/bnl-mcp-status.mjs" }] }],
    PreToolUse: [{ hooks: [{ type: "command", command: "node caveau-user-prompt.mjs" }] }],
  } }));
  assert.deepEqual(userMemoryHooks(h.env), ["SessionStart: memory-door"], "only the two memory events count");
  assert.throws(() => assertClaudeMemoryTarget(h.env), /already runs the Caveau memory hooks \(SessionStart: memory-door\).*inject it twice/s);
  assert.throws(() => plan(h), /already runs the Caveau memory hooks/);

  writeFileSync(settings, "{}");
  assert.doesNotThrow(() => assertClaudeMemoryTarget(h.env));
  mkdirSync(claudeMemoryPaths(h.env).root, { recursive: true });
  assert.throws(() => assertClaudeMemoryTarget(h.env), /did not install it/);
  writeFileSync(settings, "{not json");
  assert.deepEqual(userMemoryHooks(h.env), [], "an unreadable settings.json is Claude Code's problem, not a refusal");
});

test("enabling: marketplace add then install, through Claude Code; none on PATH prints them", () => {
  const root = "C:\\Users\\x\\.proofmem\\claude-memory";
  assert.deepEqual(claudeMemoryCommands(root), [
    ["plugin", "marketplace", "add", "C:/Users/x/.proofmem/claude-memory"],
    ["plugin", "install", "proofmem-memory@proofmem-memory-local"],
  ]);
  const calls = [];
  assert.deepEqual(applyClaudeMemory(root, (args) => (calls.push(args), { status: 0, stdout: "", stderr: "" })), { state: "installed" });
  assert.deepEqual(calls, claudeMemoryCommands(root));
  assert.equal(applyClaudeMemory(root, null).state, "pending");
  const failed = applyClaudeMemory(root, (args) => ({ status: args[1] === "install" ? 1 : 0, stdout: "", stderr: "Plugin not found" }));
  assert.deepEqual(failed, { state: "failed", command: "claude plugin install proofmem-memory@proofmem-memory-local", detail: "Plugin not found" });
});

test("the doctor: files, key file, probe, Claude Code's verdict, and the Caveau hooks it would stand down for", () => {
  const h = home();
  const paths = claudeMemoryPaths(h.env);
  const list = (entries) => () => ({ status: 0, stdout: JSON.stringify(entries), stderr: "" });
  const ours = { id: CLAUDE_MEMORY_ID, enabled: true, readFromFolder: paths.plugin };
  const okProbe = () => JSON.stringify({ ok: true, adapter: "claude" });

  assert.equal(claudeMemoryInstalled(h.env), false);
  const missing = claudeMemoryStatus(list([ours]), h.keyFile, h.env, okProbe);
  assert.match(missing.failures.join("\n"), /file\(s\) missing/);
  assert.equal(missing.plugin, null);

  apply(plan(h), false);
  assert.equal(claudeMemoryInstalled(h.env), true);
  const noKey = claudeMemoryStatus(list([ours]), h.keyFile, h.env, okProbe);
  assert.match(noKey.failures.join("\n"), /no hook key file/);

  writeFileSync(h.keyFile, `${HOOK_TOKEN}\n`);
  assert.deepEqual(claudeMemoryStatus(list([ours]), h.keyFile, h.env, okProbe), { failures: [], warnings: [], plugin: { state: "installed" } });
  assert.match(claudeMemoryStatus(list([]), h.keyFile, h.env, okProbe).failures.join("\n"), /does not list the proofmem-memory@proofmem-memory-local plugin/);
  assert.match(claudeMemoryStatus(list([{ ...ours, enabled: false }]), h.keyFile, h.env, okProbe).failures.join("\n"), /disabled/);
  assert.match(claudeMemoryStatus(list([{ ...ours, readFromFolder: "/else" }]), h.keyFile, h.env, okProbe).warnings.join("\n"), /reads .* from \/else/);
  assert.match(claudeMemoryStatus(null, h.keyFile, h.env, okProbe).warnings.join("\n"), /Could not ask Claude Code/);
  assert.match(claudeMemoryStatus(list([ours]), h.keyFile, h.env, () => null).failures.join("\n"), /no `node` on PATH/);
  assert.match(claudeMemoryStatus(list([ours]), h.keyFile, h.env, () => "boom").failures.join("\n"), /did not load/);
  assert.match(claudeMemoryStatus(list([ours]), join(h.root, "elsewhere"), h.env, okProbe).warnings.join("\n"), /not the shared hook key/);

  writeFileSync(join(h.env.CLAUDE_CONFIG_DIR, "settings.json"), JSON.stringify({ hooks: {
    UserPromptSubmit: [{ hooks: [{ type: "command", command: "node memory-door.mjs prompt" }] }] } }));
  assert.match(claudeMemoryStatus(list([ours]), h.keyFile, h.env, okProbe).warnings.join("\n"), /stands down while they are there/);
});

test("the installed shim loads from its own folder alone and answers the probe", () => {
  const h = home();
  apply(plan(h), false);
  const probe = JSON.parse(execFileSync(process.execPath, [claudeMemoryPaths(h.env).shim, "probe"], { encoding: "utf8" }));
  assert.equal(probe.ok, true);
  assert.equal(probe.adapter, "claude");
});
