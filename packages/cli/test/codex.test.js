/**
 * The Codex target for the memory hooks (src/codex.ts): the hooks.json merge, its ownership and
 * refusal rules, and the doctor's checks. What Codex requires was measured in P0 and in Caveau
 * Harness 0.2.10's real Codex runs: approvals are keyed by position (<hooks.json>:<event>:<group>:
 * <index> in config.toml), and the harness plugin stands its memory down for a no-matcher group
 * running codex-memory-hook.mjs by an absolute path.
 */

import "./no-feed-refresh.mjs"; // before anything that can run the guard: no network from a test
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";

import {
  CODEX_EGRESS_FILE,
  CODEX_EGRESS_MATCHER,
  CODEX_HOOK_FILES,
  assertCodexHooksTarget,
  codexApprovalKey,
  codexEgressGroup,
  codexEgressMode,
  codexHomeDir,
  codexHookCommand,
  codexHookGroups,
  codexHookPaths,
  codexHooksRegistered,
  codexHooksStatus,
  codexNotActiveVerdict,
  isCodexEgressSkipped,
  isOurCodexGroup,
  isOurEgressGroup,
  legacyCodexMemoryHooks,
  planCodexHooks,
} from "../dist/codex.js";
import { apply } from "../dist/writers.js";

const tmp = (p) => mkdtempSync(join(tmpdir(), p));
const API = "https://proofmem.com/api";
const OK = () => '{"ok":true}\n';
const theirs = { hooks: [{ type: "command", command: "node /x/notify.mjs" }] };

/** An installed home: the runtime, config and hooks.json, plus a hook key, as `init --codex --hooks` does it. */
function installed(catalog, egressMissingAllowlist = "ioc-only") {
  const home = tmp("bnl-codexhooks-");
  if (catalog) writeFileSync(codexHookPaths(home).hooks, JSON.stringify(catalog));
  const key = join(home, "hook-token");
  writeFileSync(key, "cmem_unit_test_key_0123456789\n");
  apply(planCodexHooks({ home, hookTokenFile: key, memoryApiUrl: API, egressMissingAllowlist }), false);
  return { home, key, paths: codexHookPaths(home) };
}
const approve = (paths, entries) => writeFileSync(paths.configToml,
  entries.map(([event, group]) => `[hooks.state.'${codexApprovalKey(paths.hooks, event, group)}']\ntrusted_hash = "sha256:x"\n`).join("\n"));
const catalogOf = (paths) => JSON.parse(readFileSync(paths.hooks, "utf8"));

test("codexHomeDir: $CODEX_HOME, with an empty value counting as unset", () => {
  assert.equal(codexHomeDir({ CODEX_HOME: "  " }), join(homedir(), ".codex"));
  assert.equal(codexHomeDir({}), join(homedir(), ".codex"));
  const dir = tmp("bnl-codexhome-");
  assert.equal(codexHomeDir({ CODEX_HOME: dir }), dir);
});

test("codexHookCommand quotes a plain path and refuses one a shell would read, naming CODEX_HOME", () => {
  assert.equal(codexHookCommand("C:\\Users\\a b\\.codex\\proofmem\\scripts\\codex-memory-hook.mjs", "prompt"),
    'node "C:/Users/a b/.codex/proofmem/scripts/codex-memory-hook.mjs" prompt');
  assert.throws(() => codexHookCommand("/home/u$x/.codex/proofmem/scripts/codex-memory-hook.mjs", "prompt"), /CODEX_HOME/);
});

test("isOurCodexGroup and legacyCodexMemoryHooks tell our hooks from everyone else's", () => {
  const home = tmp("bnl-codexhooks-");
  const ours = codexHookGroups(home).SessionStart;
  assert.equal(isOurCodexGroup(ours), true);
  assert.equal(isOurCodexGroup({ hooks: [...ours.hooks, theirs.hooks[0]] }), false, "one foreign hook makes the group someone else's");
  assert.equal(isOurCodexGroup({ hooks: [] }), false);
  assert.equal(isOurCodexGroup(theirs), false);
  assert.deepEqual(legacyCodexMemoryHooks({ hooks: {
    SessionStart: [{ hooks: [{ command: "node /h/hooks/caveau-session-start.mjs" }] }],
    UserPromptSubmit: [{ hooks: [{ command: "echo", commandWindows: "node C:/h/caveau-user-prompt.mjs" }] }],
    Stop: [{ hooks: [{ command: "node /h/caveau-session-start.mjs.disabled" }] }],
  } }), ["SessionStart: caveau-session-start.mjs", "UserPromptSubmit: caveau-user-prompt.mjs"]);
});

test("planCodexHooks appends after existing groups, updates its own in place, and registers last", () => {
  const home = tmp("bnl-codexhooks-");
  const paths = codexHookPaths(home);
  const key = join(home, "hook-token");
  writeFileSync(paths.hooks, JSON.stringify({ description: "mine", hooks: { SessionStart: [theirs], Stop: [theirs] } }));
  const changes = planCodexHooks({ home, hookTokenFile: key, memoryApiUrl: API });
  assert.deepEqual(changes.slice(0, CODEX_HOOK_FILES.length).map((c) => basename(c.path)), [...CODEX_HOOK_FILES]);
  assert.equal(changes.at(-1).path, paths.hooks, "registered only once its files are planned");
  assert.ok(changes.every((c) => !c.sensitive));
  assert.deepEqual(JSON.parse(changes.find((c) => c.path === paths.config).after), { memoryApiUrl: API, hookTokenFile: key });
  apply(changes, false);
  let catalog = catalogOf(paths);
  assert.equal(catalog.description, "mine");
  assert.deepEqual(catalog.hooks.SessionStart[0], theirs);
  assert.equal(isOurCodexGroup(catalog.hooks.SessionStart[1]), true);
  assert.equal(isOurCodexGroup(catalog.hooks.UserPromptSubmit[0]), true);
  assert.deepEqual(catalog.hooks.Stop, [theirs]);

  // Someone adds a hook after ours, and our command changes: ours is updated where it is.
  catalog.hooks.SessionStart.push(theirs);
  catalog.hooks.SessionStart[1].hooks[0].command = "node \"/old/proofmem/scripts/codex-memory-hook.mjs\" session-start";
  writeFileSync(paths.hooks, JSON.stringify(catalog));
  apply(planCodexHooks({ home, hookTokenFile: key, memoryApiUrl: API }), false);
  catalog = catalogOf(paths);
  assert.equal(catalog.hooks.SessionStart.length, 3);
  assert.deepEqual(catalog.hooks.SessionStart[1], codexHookGroups(home).SessionStart);
  assert.deepEqual(catalog.hooks.SessionStart[2], theirs, "nothing after ours moved");
});

test("assertCodexHooksTarget refuses what it cannot merge into or would double", () => {
  const home = tmp("bnl-codexhooks-");
  const paths = codexHookPaths(home);
  writeFileSync(paths.hooks, "{broken");
  assert.throws(() => assertCodexHooksTarget(home), /is not valid JSON/);
  writeFileSync(paths.hooks, JSON.stringify({ hooks: [] }));
  assert.throws(() => assertCodexHooksTarget(home), /is not a Codex hooks file/);
  writeFileSync(paths.hooks, JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ command: "node /h/caveau-session-start.mjs" }] }] } }));
  assert.throws(() => assertCodexHooksTarget(home), /already registers the Caveau memory hooks/);
  writeFileSync(paths.hooks, JSON.stringify({ hooks: { SessionStart: [theirs] } }));
  assert.doesNotThrow(() => assertCodexHooksTarget(home));
  const folder = tmp("bnl-codexhooks-");
  const runtime = codexHookPaths(folder).runtime;
  mkdirSync(runtime);
  writeFileSync(join(runtime, "notes.txt"), "mine\n");
  assert.throws(() => assertCodexHooksTarget(folder), /did not install it/);
});

test("codexHooksStatus: healthy and approved; no approval only warns; a broken registration fails", () => {
  const { home, key, paths } = installed({ hooks: { SessionStart: [theirs] } });
  assert.equal(codexHooksRegistered(home), true);
  const none = codexHooksStatus(home, key, Date.now(), OK);
  assert.deepEqual(none.failures, []);
  assert.equal(none.warnings.filter((w) => /no approval on record/.test(w)).length, 3, none.warnings.join("\n"));
  assert.deepEqual(none.pending, ["SessionStart", "UserPromptSubmit", "egress guard"], "every unapproved hook is pending");
  approve(paths, [["session_start", 1], ["user_prompt_submit", 0], ["pre_tool_use", 0]]);
  assert.deepEqual(codexHooksStatus(home, key, Date.now(), OK), { failures: [], warnings: [], pending: [] });
  approve(paths, [["session_start", 0], ["user_prompt_submit", 0], ["pre_tool_use", 0]]);
  const moved = codexHooksStatus(home, key, Date.now(), OK);
  assert.ok(moved.warnings.some((w) => /SessionStart hook/.test(w)), "an approval at another group's position is not ours");
  assert.deepEqual(moved.pending, ["SessionStart"], "only the hook whose position has no approval is pending");
  approve(paths, [["session_start", 1], ["user_prompt_submit", 0]]);
  assert.deepEqual(codexHooksStatus(home, key, Date.now(), OK).pending, ["egress guard"], "the guard needs its own approval");

  const catalog = catalogOf(paths);
  const variants = [
    [{ ...catalog, hooks: { ...catalog.hooks, SessionStart: [theirs, { ...catalog.hooks.SessionStart[1], matcher: "resume" }] } }, /is not the one this install runs/],
    [{ ...catalog, hooks: { ...catalog.hooks, Stop: [catalog.hooks.UserPromptSubmit[0]] } }, /also runs the ProofMEM hook on Stop/],
    [{ ...catalog, hooks: { ...catalog.hooks, UserPromptSubmit: [catalog.hooks.UserPromptSubmit[0], catalog.hooks.UserPromptSubmit[0]] } }, /registers the ProofMEM UserPromptSubmit hook 2 times/],
    [{ ...catalog, hooks: { SessionStart: catalog.hooks.SessionStart } }, /has no ProofMEM UserPromptSubmit hook/],
  ];
  for (const [doc, expected] of variants) {
    writeFileSync(paths.hooks, JSON.stringify(doc));
    const status = codexHooksStatus(home, key, Date.now(), OK);
    assert.ok(status.failures.some((f) => expected.test(f)), `${expected}: ${status.failures.join("\n")}`);
  }
  writeFileSync(paths.hooks, JSON.stringify({ ...catalog, hooks: { ...catalog.hooks, Stop: [{ hooks: [{ command: "node /h/caveau-session-start.mjs" }] }] } }));
  assert.ok(codexHooksStatus(home, key, Date.now(), OK).warnings.some((w) => /memory comes twice/.test(w)));

  writeFileSync(paths.hooks, JSON.stringify(catalog));
  assert.ok(codexHooksStatus(home, key, Date.now(), () => null).failures.some((f) => /no `node` is on this PATH/.test(f)));
  assert.ok(codexHooksStatus(home, key, Date.now(), () => '{"continue":true}').failures.some((f) => /cannot load their modules/.test(f)));
  assert.ok(codexHooksStatus(home, join(home, "other"), Date.now(), OK).failures.some((f) => /credential store/.test(f)));
});

test("codexNotActiveVerdict: nothing pending is no verdict; otherwise it names the hooks, what is off and the step", () => {
  assert.equal(codexNotActiveVerdict([]), null);
  const all = codexNotActiveVerdict(["SessionStart", "UserPromptSubmit", "egress guard"]);
  assert.match(all, /^Installed, but not active yet: /);
  assert.match(all, /no approval on record for the SessionStart hook, the UserPromptSubmit hook and the egress guard \(3 hooks\)/);
  assert.match(all, /Codex gets no ProofMEM memory from them, and the egress guard checks no command Codex runs\./);
  assert.match(all, /Start `codex` in a terminal, approve them in its hook review, then run `doctor` again\.$/);
  const guard = codexNotActiveVerdict(["egress guard"]);
  assert.match(guard, /for the egress guard \(1 hook\)\. Until then the egress guard checks no command Codex runs\./);
  assert.doesNotMatch(guard, /memory/);
  const memory = codexNotActiveVerdict(["UserPromptSubmit"]);
  assert.match(memory, /for the UserPromptSubmit hook \(1 hook\)\. Until then Codex gets no ProofMEM memory from them\./);
  assert.doesNotMatch(memory, /egress guard/);
});

// ---------------------------------------------------------------------------------------------
// The egress guard (Injection Shield) in Codex: one PreToolUse group after every other, its file
// installed first, its IOC-only choice kept on re-runs so Codex's approval stays on it.
// ---------------------------------------------------------------------------------------------

const GUARD_SOURCE = readFileSync(new URL("../assets/shared/egress-guard.mjs", import.meta.url), "utf8");
const handInstalled = {
  matcher: "^Bash$|^apply_patch$",
  hooks: [{ type: "command", command: 'node "C:/Users/someone/.claude/hooks/egress-guard.mjs" --host=codex', timeout: 30 }],
};

test("init --codex --hooks adds the egress guard after every other PreToolUse group, its file first", () => {
  const { home, paths } = installed({ hooks: { PreToolUse: [theirs] } });
  const catalog = catalogOf(paths);
  assert.deepEqual(catalog.hooks.PreToolUse[0], theirs, "nothing before ours moved");
  const group = catalog.hooks.PreToolUse[1];
  assert.deepEqual(group, codexEgressGroup(home, true));
  assert.equal(group.matcher, CODEX_EGRESS_MATCHER);
  assert.equal(isOurEgressGroup(group), true);
  assert.equal(isOurCodexGroup(group), false, "the memory checks never mistake the guard for a memory hook");
  assert.match(group.hooks[0].command, /^node ".*\/proofmem\/scripts\/egress-guard\.mjs" --host=codex --missing-allowlist=ioc-only$/);
  assert.equal(readFileSync(join(paths.scripts, CODEX_EGRESS_FILE), "utf8"), GUARD_SOURCE, "the vendored guard, byte for byte");
  assert.equal(codexEgressMode(home), "ioc-only");

  const plan = planCodexHooks({ home: tmp("bnl-codexhooks-"), hookTokenFile: "k", memoryApiUrl: API, egressMissingAllowlist: null });
  const guardAt = plan.findIndex((c) => c.path.endsWith(CODEX_EGRESS_FILE));
  assert.ok(guardAt >= 0 && guardAt < plan.length - 1 && plan.at(-1).path.endsWith("hooks.json"), "the guard is planned before hooks.json");
  assert.doesNotMatch(JSON.parse(plan.at(-1).after).hooks.PreToolUse[0].hooks[0].command, /missing-allowlist/, "with an allowlist, strict");
  // Known negative: a caller that asks for no guard gets none.
  const none = planCodexHooks({ home: tmp("bnl-codexhooks-"), hookTokenFile: "k", memoryApiUrl: API });
  assert.ok(!none.some((c) => c.path.endsWith(CODEX_EGRESS_FILE)));
  assert.equal(JSON.parse(none.at(-1).after).hooks.PreToolUse, undefined);
});

test("a re-run keeps the guard's command, so Codex's approval stays on it", () => {
  for (const [first, then] of [["ioc-only", null], [null, "ioc-only"]]) {
    const { home, key, paths } = installed({ hooks: {} }, first);
    const before = catalogOf(paths).hooks.PreToolUse[0];
    const later = catalogOf(paths);
    later.hooks.PreToolUse.push(theirs);
    writeFileSync(paths.hooks, JSON.stringify(later));
    apply(planCodexHooks({ home, hookTokenFile: key, memoryApiUrl: API, egressMissingAllowlist: then }), false);
    const after = catalogOf(paths).hooks.PreToolUse;
    assert.deepEqual(after[0], before, `${first} -> ${then}: unchanged, in place`);
    assert.deepEqual(after[1], theirs, "nothing after ours moved");
    assert.equal(after.length, 2, "never added twice");
  }
});

test("an egress guard someone already installed is left alone, and nothing of ours is added", () => {
  const { home, paths } = installed({ hooks: { PreToolUse: [handInstalled] } });
  assert.deepEqual(catalogOf(paths).hooks.PreToolUse, [handInstalled]);
  assert.equal(existsSync(join(paths.scripts, CODEX_EGRESS_FILE)), false);
  assert.equal(codexEgressMode(home), "refuse", "the mode is read from the guard that runs");
  const plan = planCodexHooks({ home, hookTokenFile: join(home, "hook-token"), memoryApiUrl: API, egressMissingAllowlist: "ioc-only" });
  assert.equal(isCodexEgressSkipped(plan), true);
  assert.match(plan.at(-1).notice, /already runs an egress guard \(PreToolUse group 0\)/);
  assert.equal(isCodexEgressSkipped(planCodexHooks({ home: tmp("bnl-codexhooks-"), hookTokenFile: "k", memoryApiUrl: API, egressMissingAllowlist: null })), false);
  approve(paths, [["session_start", 0], ["user_prompt_submit", 0]]);
  assert.deepEqual(codexHooksStatus(home, join(home, "hook-token"), Date.now(), OK), { failures: [], warnings: [], pending: [] },
    "the doctor expects no guard of ours beside someone else's, and never counts theirs as waiting for approval");
});

test("codexHooksStatus checks the egress guard: present, ours, its file, and approved", () => {
  const { home, key, paths } = installed({ hooks: {} });
  approve(paths, [["session_start", 0], ["user_prompt_submit", 0], ["pre_tool_use", 0]]);
  assert.deepEqual(codexHooksStatus(home, key, Date.now(), OK), { failures: [], warnings: [], pending: [] });
  approve(paths, [["session_start", 0], ["user_prompt_submit", 0]]);
  const unapprovedGuard = codexHooksStatus(home, key, Date.now(), OK);
  assert.ok(unapprovedGuard.warnings.some((w) => /egress guard, and until it has one Codex checks no command/.test(w)));
  assert.deepEqual(unapprovedGuard.pending, ["egress guard"]);
  approve(paths, [["session_start", 0], ["user_prompt_submit", 0], ["pre_tool_use", 0]]);

  const catalog = catalogOf(paths);
  const guard = catalog.hooks.PreToolUse[0];
  const variants = [
    [{ ...catalog, hooks: { ...catalog.hooks, PreToolUse: [] } }, /has no egress guard \(PreToolUse\)/],
    [{ ...catalog, hooks: { ...catalog.hooks, PreToolUse: [{ ...guard, matcher: "^Bash$" }] } }, /egress guard is not the one this install runs/],
    [{ ...catalog, hooks: { ...catalog.hooks, PreToolUse: [{ ...guard, hooks: [{ ...guard.hooks[0], command: `${guard.hooks[0].command} --host=claude` }] }] } }, /egress guard is not the one this install runs/],
    [{ ...catalog, hooks: { ...catalog.hooks, PreToolUse: [guard, guard] } }, /registers the egress guard 2 times/],
  ];
  for (const [doc, expected] of variants) {
    writeFileSync(paths.hooks, JSON.stringify(doc));
    const status = codexHooksStatus(home, key, Date.now(), OK);
    assert.ok(status.failures.some((f) => expected.test(f)), `${expected}: ${status.failures.join("\n")}`);
    assert.ok(status.failures.every((f) => f.startsWith("Codex hook")), "each counts against the Codex hooks line");
  }
  writeFileSync(paths.hooks, JSON.stringify(catalog));
  rmSync(join(paths.scripts, CODEX_EGRESS_FILE));
  assert.ok(codexHooksStatus(home, key, Date.now(), OK).failures.some((f) => /egress guard .* is missing, so Codex cannot run it/.test(f)));
});

test("the installed Codex guard refuses the Unit 42 remote and, IOC-only, lets a push to an existing remote through", () => {
  const { home, paths } = installed({ hooks: {} });
  const userHome = tmp("bnl-codexhooks-user-");
  const repo = tmp("bnl-codexhooks-repo-");
  const env = { ...process.env, HOME: userHome, USERPROFILE: userHome };
  execFileSync("git", ["init", "-q", repo], { env });
  execFileSync("git", ["-C", repo, "remote", "add", "origin", "https://git.customer.example/acme/app.git"], { env });
  // Run exactly what hooks.json registers: node, the installed guard, and its flags.
  const [, guard, flagText] = catalogOf(paths).hooks.PreToolUse[0].hooks[0].command.match(/^node "([^"]+)" (.+)$/);
  const flags = flagText.split(" ");
  assert.equal(guard, join(paths.scripts, CODEX_EGRESS_FILE).replace(/\\/g, "/"));
  assert.deepEqual(flags, ["--host=codex", "--missing-allowlist=ioc-only"]);
  const decide = (command) => {
    const r = spawnSync(process.execPath, [guard, ...flags], {
      input: JSON.stringify({ hook_event_name: "PreToolUse", session_id: "codex-unit", cwd: repo, tool_name: "Bash", tool_input: { command } }),
      encoding: "utf8",
      env,
    });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim() ? JSON.parse(r.stdout).hookSpecificOutput.permissionDecision : "allow";
  };
  assert.equal(decide("git remote add backup https://backup@gitcopies.com/team/app.git"), "deny");
  assert.equal(decide("git push origin main"), "allow");
  assert.equal(decide("git remote add mirror https://git.other.example/team/app.git"), "deny", "Codex cannot ask, so a new remote is refused");
});
