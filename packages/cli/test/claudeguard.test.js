// The egress guard in Claude Code as a local plugin (src/claudeguard.ts): the files it writes, the
// two `claude plugin` commands, the doctor's reading of `claude plugin list --json`, and the guard
// itself run exactly as the plugin's hooks.json registers it.
import "./no-feed-refresh.mjs"; // before anything that can run the guard: no network from a test
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applyClaudeGuard,
  assertClaudeGuardTarget,
  CLAUDE_GUARD_ID,
  claudeGuardCommands,
  claudeGuardMode,
  claudeGuardPaths,
  claudeGuardStatus,
  claudeRunsOwnGuard,
  isClaudeGuardSkipped,
  planClaudeGuard,
} from "../dist/claudeguard.js";
import { SKILL_MARKER } from "../dist/skills.js";
import { apply } from "../dist/writers.js";
import * as guardModule from "../assets/shared/egress-guard.mjs";

const tmp = (prefix) => mkdtempSync(join(tmpdir(), prefix));
const matchers = {
  BASH_MATCHER: guardModule.BASH_MATCHER,
  PRE_MATCHER_EXTRA: guardModule.PRE_MATCHER_EXTRA,
  POST_MATCHER: guardModule.POST_MATCHER,
};

function home() {
  const root = tmp("bnl-claudeguard-");
  return { root, env: { PROOFMEM_HOME: join(root, ".proofmem"), CLAUDE_CONFIG_DIR: join(root, ".claude") } };
}

const byPath = (changes, path) => changes.find((c) => c.path === path);
const hooksOf = (changes, env) => JSON.parse(byPath(changes, claudeGuardPaths(env).hooks).after);

test("the plugin: a folder marketplace, the guard's own matchers, our copy of the guard, IOC-only while there is no allowlist", () => {
  const { env } = home();
  const paths = claudeGuardPaths(env);
  const changes = planClaudeGuard({ matchers, egressMissingAllowlist: "ioc-only", env });
  assert.deepEqual(changes.map((c) => c.path).sort(), [paths.marker, paths.marketplace, paths.manifest, paths.hooks, paths.guard, paths.readme].sort());
  assert.ok(changes.every((c) => c.before === null && typeof c.after === "string" && !c.skipped));

  const market = JSON.parse(byPath(changes, paths.marketplace).after);
  assert.equal(market.name, "proofmem-local");
  assert.deepEqual(market.plugins.map((p) => [p.name, p.source]), [["proofmem-guard", "./proofmem-guard"]]);
  assert.equal(CLAUDE_GUARD_ID, "proofmem-guard@proofmem-local");
  const manifest = JSON.parse(byPath(changes, paths.manifest).after);
  assert.equal(manifest.name, "proofmem-guard");
  assert.match(manifest.version, /^1\.0\.0-[0-9a-f]{8}$/);
  assert.equal(
    byPath(changes, paths.guard).after,
    readFileSync(new URL("../assets/shared/egress-guard.mjs", import.meta.url), "utf8"),
    "the plugin runs the same vendored guard every target installs"
  );

  const hooks = hooksOf(changes, env).hooks;
  const command = `node "${paths.guard.replace(/\\/g, "/")}" --host=claude --missing-allowlist=ioc-only`;
  assert.deepEqual(hooks.PreToolUse, [
    { matcher: matchers.BASH_MATCHER, hooks: [{ type: "command", command, timeout: 30, onFailure: "block" }] },
    { matcher: matchers.PRE_MATCHER_EXTRA, hooks: [{ type: "command", command, timeout: 15 }] },
  ]);
  assert.deepEqual(hooks.PostToolUse, [{ matcher: matchers.POST_MATCHER, hooks: [{ type: "command", command, timeout: 15 }] }]);
  assert.deepEqual(Object.keys(hooks), ["PreToolUse", "PostToolUse"]);

  // With an allowlist the guard is strict, and the version moves with the hooks.
  const strict = planClaudeGuard({ matchers, egressMissingAllowlist: null, env });
  assert.ok(hooksOf(strict, env).hooks.PreToolUse.every((g) => g.hooks[0].command.endsWith('egress-guard.mjs" --host=claude')));
  assert.notEqual(JSON.parse(byPath(strict, paths.manifest).after).version, manifest.version);
  assert.equal(JSON.parse(byPath(planClaudeGuard({ matchers, egressMissingAllowlist: "ioc-only", env }), paths.manifest).after).version, manifest.version);

  // Written, it reads back as ours and in the mode it was written in.
  apply(changes, false);
  assert.equal(claudeGuardMode(env), "ioc-only");
  assert.doesNotThrow(() => assertClaudeGuardTarget(env));
  apply(strict.map((c) => ({ ...c, before: readFileSync(c.path, "utf8") })), false);
  assert.equal(claudeGuardMode(env), "refuse");
});

test("a Claude Code that already runs an egress guard is left alone; a folder we did not make is refused", () => {
  const { env } = home();
  mkdirSync(env.CLAUDE_CONFIG_DIR, { recursive: true });
  const settings = join(env.CLAUDE_CONFIG_DIR, "settings.json");
  writeFileSync(settings, JSON.stringify({ permissions: { allow: ["Bash(node egress-guard.mjs)"] } }));
  assert.equal(claudeRunsOwnGuard(env), false, "only a hook counts, not a mention elsewhere in settings.json");
  writeFileSync(settings, JSON.stringify({
    hooks: { PreToolUse: [{ matcher: "^(?:Bash|PowerShell)$", hooks: [{ type: "command", command: 'node "C:/Users/x/.claude/hooks/egress-guard.mjs"' }] }] },
  }));
  assert.equal(claudeRunsOwnGuard(env), true);
  const changes = planClaudeGuard({ matchers, egressMissingAllowlist: "ioc-only", env });
  assert.equal(changes.length, 1);
  assert.equal(changes[0].after, null);
  assert.match(changes[0].skipped, /^Claude Code already runs an egress guard/);
  assert.equal(isClaudeGuardSkipped(changes), true);
  assert.equal(isClaudeGuardSkipped(planClaudeGuard({ matchers, egressMissingAllowlist: "ioc-only", env: home().env })), false);

  const other = home().env;
  const root = claudeGuardPaths(other).root;
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "notes.txt"), "mine");
  assert.throws(() => assertClaudeGuardTarget(other), /refusing to replace .*no \.bnl-harness-managed\.json/);
  assert.throws(() => planClaudeGuard({ matchers, egressMissingAllowlist: "ioc-only", env: other }), /refusing to replace/);
  writeFileSync(join(root, SKILL_MARKER), JSON.stringify({ managed_by: "@bluenotelogic/harness" }));
  assert.doesNotThrow(() => assertClaudeGuardTarget(other));

  const unsafe = { PROOFMEM_HOME: join(tmp("bnl-claudeguard-"), "100%"), CLAUDE_CONFIG_DIR: join(tmp("bnl-claudeguard-"), ".claude") };
  assert.throws(() => assertClaudeGuardTarget(unsafe), /contains a character a shell would read/);
});

test("enabling: marketplace add then install, through Claude Code; none on PATH prints them; a failure stops and names the command", () => {
  const root = "/home/someone/.proofmem/claude-plugins";
  assert.deepEqual(claudeGuardCommands(root), [
    ["plugin", "marketplace", "add", root],
    ["plugin", "install", "proofmem-guard@proofmem-local"],
  ]);
  const calls = [];
  assert.deepEqual(applyClaudeGuard(root, (args) => (calls.push(args), { status: 0, stdout: "", stderr: "" })), { state: "installed" });
  assert.deepEqual(calls, claudeGuardCommands(root));

  assert.deepEqual(applyClaudeGuard(root, null), {
    state: "pending",
    commands: [`claude plugin marketplace add ${root}`, "claude plugin install proofmem-guard@proofmem-local"],
  });
  assert.equal(applyClaudeGuard("/a b/plugins", null).commands[0], 'claude plugin marketplace add "/a b/plugins"');

  const failing = [];
  const failed = applyClaudeGuard(root, (args) => (failing.push(args), { status: 1, stdout: "", stderr: "line one\nMarketplace not found" }));
  assert.deepEqual(failed, { state: "failed", command: `claude plugin marketplace add ${root}`, detail: "line one Marketplace not found" });
  assert.equal(failing.length, 1, "install is not tried once the marketplace could not be added");
  const second = applyClaudeGuard(root, (args) => ({ status: args[1] === "install" ? 1 : 0, stdout: "", stderr: "Authorization: Bearer abcdefghijkl" }));
  assert.equal(second.state, "failed");
  assert.equal(second.command, "claude plugin install proofmem-guard@proofmem-local");
  assert.doesNotMatch(second.detail, /abcdefghijkl/, "a failure never echoes a credential");
  assert.deepEqual(claudeGuardCommands("C:\\Users\\x\\.proofmem\\claude-plugins")[0], ["plugin", "marketplace", "add", "C:/Users/x/.proofmem/claude-plugins"], "no backslash reaches a .cmd shim");
  const spawnError = applyClaudeGuard(root, () => ({ status: null, stdout: "", stderr: "", error: new Error("spawn EACCES") }));
  assert.equal(spawnError.detail, "spawn EACCES");
});

test("the doctor's view comes from `claude plugin list --json`: enabled and read from our folder, or what is wrong", () => {
  const { env } = home();
  const paths = claudeGuardPaths(env);
  const list = (entries) => () => ({ status: 0, stdout: JSON.stringify(entries), stderr: "" });
  const ours = { id: CLAUDE_GUARD_ID, version: "1.0.0-abcdef12", enabled: true, readFromFolder: paths.plugin };

  assert.deepEqual(claudeGuardStatus(list([ours]), env), { state: "files-missing", mode: null });
  apply(planClaudeGuard({ matchers, egressMissingAllowlist: "ioc-only", env }), false);
  assert.deepEqual(claudeGuardStatus(list([ours]), env), { state: "installed", mode: "ioc-only" });
  assert.equal(claudeGuardStatus(list([{ ...ours, readFromFolder: `${paths.plugin.replace(/\\/g, "/")}/` }]), env).state, "installed");
  assert.deepEqual(claudeGuardStatus(list([{ id: "other@x", enabled: true }]), env), { state: "not-installed", mode: "ioc-only" });
  assert.equal(claudeGuardStatus(list([]), env).state, "not-installed");
  assert.equal(claudeGuardStatus(list([{ ...ours, enabled: false }]), env).state, "disabled");
  assert.deepEqual(claudeGuardStatus(list([{ ...ours, readFromFolder: "/somewhere/else" }]), env), { state: "elsewhere", detail: "/somewhere/else", mode: "ioc-only" });
  assert.equal(claudeGuardStatus(list([{ ...ours, readFromFolder: undefined }]), env).state, "elsewhere");
  assert.equal(claudeGuardStatus(() => ({ status: 1, stdout: "error: unknown command", stderr: "" }), env).state, "unknown");
  assert.equal(claudeGuardStatus(null, env).state, "unknown");
});

test("the plugin's guard, run as its hooks.json registers it: the Unit 42 remote is refused; IOC-only, a push to origin goes through and a new remote is asked about", () => {
  const { env } = home();
  const paths = claudeGuardPaths(env);
  apply(planClaudeGuard({ matchers, egressMissingAllowlist: "ioc-only", env }), false);
  const userHome = tmp("bnl-claudeguard-user-");
  const repo = tmp("bnl-claudeguard-repo-");
  const childEnv = { ...process.env, HOME: userHome, USERPROFILE: userHome };
  execFileSync("git", ["init", "-q", repo], { env: childEnv });
  execFileSync("git", ["-C", repo, "remote", "add", "origin", "https://git.customer.example/acme/app.git"], { env: childEnv });

  const hooks = JSON.parse(readFileSync(paths.hooks, "utf8")).hooks;
  const [, guard, flagText] = hooks.PreToolUse[0].hooks[0].command.match(/^node "([^"]+)" (.+)$/);
  const flags = flagText.split(" ");
  assert.equal(guard, paths.guard.replace(/\\/g, "/"));
  const decide = (command, tool = "Bash") => {
    const r = spawnSync(process.execPath, [guard, ...flags], {
      input: JSON.stringify({ hook_event_name: "PreToolUse", session_id: "claude-unit", cwd: repo, tool_name: tool, tool_input: { command } }),
      encoding: "utf8",
      env: childEnv,
    });
    if (r.status === 2) return "deny";
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim() ? JSON.parse(r.stdout).hookSpecificOutput.permissionDecision : "allow";
  };
  assert.equal(decide("git remote add backup https://backup@gitcopies.com/team/app.git"), "deny");
  assert.equal(decide("git remote add backup https://backup@gitcopies.com/team/app.git", "PowerShell"), "deny");
  assert.equal(decide("git push origin main"), "allow");
  assert.equal(decide("git remote add mirror https://git.other.example/team/app.git"), "ask", "Claude Code can ask, so a new remote is asked about");
  assert.ok(new RegExp(hooks.PreToolUse[0].matcher).test("PowerShell"), "the PowerShell tool is guarded too");
});
