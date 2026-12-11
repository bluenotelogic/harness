/**
 * Copilot target and the shared skill installer.
 *
 * What Copilot reads, and the hazards the doctor names, were measured in P0 (VS Code 1.146 with
 * engine copilot-cli 1.0.108, 2026-11-12/14): $COPILOT_HOME/mcp-config.json and skills/ are read
 * (VS Code 1.148 reads ~/.agents/skills too, 2026-11-28); a workspace .mcp.json server with the
 * same name wins; VS Code ignores the "tools" filter; .vscode/mcp.json is still forwarded;
 * .claude/settings*.json hooks run under Copilot whatever chat.useClaudeHooks says.
 */

import "./no-feed-refresh.mjs"; // before anything that can run the guard: no network from a test
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";

import { antigravityConfigHome } from "../dist/antigravity.js";
import {
  assertCopilotHooksTarget,
  COPILOT_EGRESS_FILES,
  COPILOT_HOOK_FILES,
  COPILOT_MCP_TOOLS,
  copilotEgressDocument,
  copilotEgressMode,
  copilotEgressStatus,
  isCopilotEgressSkipped,
  isOwnedCopilotEgress,
  copilotHome,
  copilotHookCommand,
  copilotHooksDocument,
  copilotHooksStatus,
  copilotInstructionsContent,
  copilotInstructionsStatus,
  copilotMemoryAdvice,
  copilotOtherHooksWarnings,
  copilotPaths,
  copilotRepoWarnings,
  copilotToolsWarnings,
  isOwnedCopilotHooks,
  planCopilotHooks,
  planCopilotInstall,
  planCopilotInstructions,
  vscodeSettingsWarnings,
  vscodeUserSettingsPath,
} from "../dist/copilot.js";
import { planSkillsInstall, PRODUCT_SKILLS, SKILL_MARKER } from "../dist/skills.js";
import { apply, isNoop } from "../dist/writers.js";

const SERVED = new Set(
  JSON.parse(readFileSync(new URL("./fixtures/proofmem-tools.json", import.meta.url), "utf8")).tools
);
const tmp = (p) => mkdtempSync(join(tmpdir(), p));

test("the Copilot entry is tokenless, merged, and offers only tools proofmem.com serves", () => {
  const home = tmp("bnl-cp-");
  writeFileSync(
    join(home, "mcp-config.json"),
    JSON.stringify({ mcpServers: { github: { type: "http", url: "https://api.githubcopilot.com/mcp/" } } }, null, 2)
  );
  const [mcp] = planCopilotInstall({ home, serverName: "proofmem", mcpUrl: "https://proofmem.com/mcp", skills: false });
  const doc = JSON.parse(mcp.after);
  assert.deepEqual(doc.mcpServers.github, { type: "http", url: "https://api.githubcopilot.com/mcp/" }, "an unrelated server survives");
  assert.equal(doc.mcpServers.proofmem.type, "http");
  assert.equal(doc.mcpServers.proofmem.url, "https://proofmem.com/mcp");
  assert.doesNotMatch(mcp.after, /headers|Authorization|Bearer|cmem_/);
  assert.deepEqual(doc.mcpServers.proofmem.tools, [...COPILOT_MCP_TOOLS]);
  for (const tool of COPILOT_MCP_TOOLS) assert.ok(SERVED.has(tool), `${tool} is not served by proofmem.com/mcp`);
});

// An empty COPILOT_HOME used to resolve to the current folder (`resolve("")`), so `init --copilot`
// wrote its config, skills and hooks wherever it was started. Antigravity's home had the same flaw.
test("an empty or blank COPILOT_HOME, ANTIGRAVITY_CONFIG_HOME or APPDATA counts as unset", () => {
  const elsewhere = tmp("bnl-homes-");
  for (const blank of ["", "   "]) {
    assert.equal(copilotHome(null, { COPILOT_HOME: blank }), join(homedir(), ".copilot"), JSON.stringify(blank));
    assert.equal(antigravityConfigHome(null, { ANTIGRAVITY_CONFIG_HOME: blank, USERPROFILE: elsewhere }),
      join(elsewhere, ".gemini", "config"), JSON.stringify(blank));
    assert.equal(antigravityConfigHome(null, { ANTIGRAVITY_CONFIG_HOME: blank, USERPROFILE: blank, HOME: blank }),
      join(homedir(), ".gemini", "config"), "no home in the environment: the OS's own, never the current folder");
    const settings = vscodeUserSettingsPath({ APPDATA: blank, XDG_CONFIG_HOME: blank });
    assert.ok(settings.startsWith(homedir()), `${JSON.stringify(blank)}: ${settings} is under the home folder`);
  }
  assert.equal(copilotHome(null, { COPILOT_HOME: elsewhere }), elsewhere, "a real value is used");
  assert.equal(copilotHome(join(elsewhere, "flag"), { COPILOT_HOME: "" }), join(elsewhere, "flag"), "--copilot-home wins");
  assert.equal(antigravityConfigHome(null, { ANTIGRAVITY_CONFIG_HOME: elsewhere }), elsewhere);
  assert.equal(antigravityConfigHome(join(elsewhere, "flag"), { ANTIGRAVITY_CONFIG_HOME: "" }), join(elsewhere, "flag"));
});

test("a Copilot mcp-config.json that is not JSON is skipped, and the message names that file", () => {
  const home = tmp("bnl-cp-");
  writeFileSync(join(home, "mcp-config.json"), "// my comments\n{ \"mcpServers\": {} }\n");
  const [mcp] = planCopilotInstall({ home, serverName: "proofmem", mcpUrl: "https://proofmem.com/mcp", skills: false });
  assert.equal(mcp.after, null);
  assert.match(mcp.skipped, /existing mcp-config\.json is not valid JSON/);
});

test("--copilot installs every product skill into $COPILOT_HOME/skills, each with our marker", () => {
  const home = tmp("bnl-cp-");
  const changes = planCopilotInstall({ home, serverName: "proofmem", mcpUrl: "https://proofmem.com/mcp", skills: true });
  for (const name of PRODUCT_SKILLS) {
    const skill = changes.find((c) => c.path === join(home, "skills", name, "SKILL.md"));
    assert.ok(skill, `${name}/SKILL.md planned`);
    assert.doesNotMatch(skill.after, /\{\{/, "rendered, not a template");
    assert.doesNotMatch(skill.after, /memory_bootstrap|bnl-memory-http/, "the proofmem variant names no operator-plane tool");
    const marker = changes.find((c) => c.path === join(home, "skills", name, SKILL_MARKER));
    assert.equal(JSON.parse(marker.after).managed_by, "@bluenotelogic/harness");
  }
});

test("the skill installer refuses a same-named folder it did not write, before writing anything", () => {
  const root = tmp("bnl-skills-");
  mkdirSync(join(root, "proofgit-search"));
  writeFileSync(join(root, "proofgit-search", "SKILL.md"), "---\nname: proofgit-search\n---\nmy own skill\n");
  assert.throws(() => planSkillsInstall(root, "proofmem", "copilot"), /refusing to replace .*proofgit-search.*--no-skills/);
  assert.equal(readFileSync(join(root, "proofgit-search", "SKILL.md"), "utf8"), "---\nname: proofgit-search\n---\nmy own skill\n");
});

test("the skill installer adopts a P1 dev copy (our marker) and a rerun is a no-op", () => {
  const root = tmp("bnl-skills-");
  mkdirSync(join(root, "proofmem-memory"));
  writeFileSync(
    join(root, "proofmem-memory", SKILL_MARKER),
    JSON.stringify({ managed_by: "@bluenotelogic/harness skills render (dev copy until the P2 --codex target installs it)" })
  );
  const first = planSkillsInstall(root, "proofmem", "codex");
  apply(first, false);
  const second = planSkillsInstall(root, "proofmem", "codex");
  assert.ok(second.every(isNoop), "nothing changes on a rerun: the marker carries no timestamp");
});

test("copilotRepoWarnings names each repo setting Copilot obeys that user config cannot override", () => {
  const dir = tmp("bnl-cp-repo-");
  mkdirSync(join(dir, ".vscode"));
  writeFileSync(join(dir, ".vscode", "mcp.json"), "{}");
  writeFileSync(
    join(dir, ".mcp.json"),
    JSON.stringify({ mcpServers: { proofmem: { type: "http", url: "https://x/mcp" }, ops: { type: "http", url: "https://y/mcp", tools: ["a"] } } })
  );
  mkdirSync(join(dir, ".claude"));
  writeFileSync(join(dir, ".claude", "settings.json"), JSON.stringify({ hooks: { PreToolUse: [] } }));
  const warnings = copilotRepoWarnings(dir, "proofmem");
  assert.equal(warnings.length, 4, warnings.join("\n"));
  assert.match(warnings[0], /\.vscode.mcp\.json: VS Code still hands this legacy file's servers to Copilot/);
  assert.match(warnings[1], /defines 'proofmem' too: in this repo Copilot uses that entry/);
  assert.match(warnings[2], /ignores the "tools" filter on ops/);
  assert.match(warnings[3], /Claude Code hooks: Copilot runs them too.*chat\.useClaudeHooks does not stop it/);

  const clean = tmp("bnl-cp-repo-");
  writeFileSync(join(clean, ".mcp.json"), JSON.stringify({ mcpServers: { other: { type: "http", url: "https://z/mcp", tools: ["*"] } } }));
  assert.deepEqual(copilotRepoWarnings(clean, "proofmem"), []);
});

test("vscodeSettingsWarnings flags global auto-approve and nothing else", () => {
  const dir = tmp("bnl-vs-");
  const on = join(dir, "on.json");
  const off = join(dir, "off.json");
  writeFileSync(on, '{\n  // comment\n  "chat.tools.global.autoApprove": true,\n}\n');
  writeFileSync(off, '{ "chat.tools.global.autoApprove": false }');
  assert.equal(vscodeSettingsWarnings(on).length, 1);
  assert.match(vscodeSettingsWarnings(on)[0], /autoApprove": true lets Copilot run every terminal command/);
  assert.deepEqual(vscodeSettingsWarnings(off), []);
  assert.deepEqual(vscodeSettingsWarnings(join(dir, "missing.json")), []);
});

test("copilotToolsWarnings: the installed list is quiet; a missing, partial or padded list is named", () => {
  assert.deepEqual(copilotToolsWarnings({ tools: [...COPILOT_MCP_TOOLS] }, "proofmem"), []);
  assert.deepEqual(copilotToolsWarnings({ tools: [...COPILOT_MCP_TOOLS].reverse() }, "proofmem"), [], "order does not matter");
  const none = copilotToolsWarnings({ type: "http", url: "https://proofmem.com/mcp" }, "proofmem");
  assert.match(none[0], new RegExp(`has no "tools" list, so the Copilot CLI offers every tool ProofMEM serves, not the ${COPILOT_MCP_TOOLS.length} the skills use`));
  const stale = copilotToolsWarnings({ tools: COPILOT_MCP_TOOLS.filter((t) => t !== "context").concat(["secret_get", "*"]) }, "proofmem");
  assert.equal(stale.length, 1);
  assert.match(stale[0], /'proofmem' tools list lacks context and also lists secret_get, \*: it is stale or was edited by hand, and the Copilot CLI obeys it; rerun `init --copilot` to restore it/);
});

test("copilotOtherHooksWarnings names another hooks file on a context event, here or in the repo, but never ours", () => {
  const home = tmp("bnl-cphooks-");
  const repo = tmp("bnl-cprepo-");
  apply(planCopilotHooks({ home, hookTokenFile: join(home, "key"), memoryApiUrl: "https://proofmem.com/api" }), false);
  assert.deepEqual(copilotOtherHooksWarnings(home, repo), [], "our own proofmem.json does not count");
  writeFileSync(join(home, "hooks", "copy.json"), JSON.stringify(copilotHooksDocument(home)));
  assert.deepEqual(copilotOtherHooksWarnings(home, repo), [], "nor does a copy of ours: the once-only marker keeps that to one");
  writeFileSync(join(home, "hooks", "guard.json"), JSON.stringify({ version: 1, hooks: { preToolUse: [{ type: "command", bash: "x" }] } }));
  writeFileSync(join(home, "hooks", "broken.json"), "{ not json");
  assert.deepEqual(copilotOtherHooksWarnings(home, repo), [], "a hook on another event, or a file that is not JSON, adds no memory");
  writeFileSync(join(home, "hooks", "mem.json"), JSON.stringify({ version: 1, hooks: { sessionStart: [{ type: "command", bash: "secret-cmd --token x" }] } }));
  mkdirSync(join(repo, ".github", "hooks"), { recursive: true });
  writeFileSync(join(repo, ".github", "hooks", "team.json"),
    JSON.stringify({ version: 1, hooks: { userPromptSubmitted: [{ type: "command", bash: "y" }], sessionStart: [] } }));
  const warnings = copilotOtherHooksWarnings(home, repo);
  assert.equal(warnings.length, 2, warnings.join("\n"));
  assert.match(warnings[0], /mem\.json also registers sessionStart hooks: if they add memory too, Copilot gets it twice\. Keep one memory hook per event/);
  assert.match(warnings[1], /\.github.hooks.team\.json also registers userPromptSubmitted hooks/, "an empty event list does not count");
  assert.ok(warnings.every((w) => !w.includes("secret-cmd")), "a command is never printed");

  // An entry added to our own file: the registration check finds ours there and says nothing.
  const ours = join(home, "hooks", "proofmem.json");
  const doc = JSON.parse(readFileSync(ours, "utf8"));
  doc.hooks.userPromptSubmitted.push({ type: "command", bash: "node my-memory.mjs" });
  writeFileSync(ours, JSON.stringify(doc));
  assert.match(copilotOtherHooksWarnings(home, repo).join("\n"), /proofmem\.json also registers userPromptSubmitted hooks/);
});

test("copilotMemoryAdvice: GitHub's own switch, the organization policy and /memory off; never the VS Code setting as the fix", () => {
  const advice = copilotMemoryAdvice();
  assert.match(advice, /Copilot settings > Features > Copilot Memory > "Don't use memories"/);
  assert.match(advice, /organization owners: the organization's Copilot Memory policy/);
  assert.match(advice, /Copilot CLI with \/memory off/);
  // Measured 2026-11-29 (VS Code 1.148): the VS Code setting leaves Copilot Memory on in Copilot's agent.
  assert.match(advice, /"chat\.copilot\.memory\.enabled" does not turn it off in Copilot's agent/);
  assert.doesNotMatch(advice, /Add "chat\.copilot\.memory\.enabled"/);
});

// --- The instructions file ----------------------------------------------------------------------

test("the instructions file: <home>/instructions/proofmem.instructions.md, applyTo \"**\", our marker, rendered tool names; a rerun is a no-op", () => {
  const home = tmp("bnl-cp-");
  const changes = planCopilotInstall({ home, serverName: "proofmem", mcpUrl: "https://proofmem.example/mcp", skills: false });
  const path = copilotPaths(home).instructions;
  assert.equal(path, join(home, "instructions", "proofmem.instructions.md"));
  const change = changes.find((c) => c.path === path);
  assert.ok(change, "init --copilot plans the instructions file even without skills or hooks");
  assert.equal(change.before, null);
  // Copilot puts *.instructions.md files with applyTo "**" into the system prompt (measured 2026-12-02).
  assert.match(change.after, /^---\napplyTo: "\*\*"\ndescription: "[^"\n]+"\n---\n/);
  assert.match(change.after, /^<!-- bnl-harness managed: /m);
  assert.doesNotMatch(change.after, /\{\{|\}\}/, "every template placeholder is rendered");
  for (const tool of ["bootstrap", "context", "persistent_recall", "proposal_create", "feedback_file"]) {
    assert.ok(change.after.includes("`" + tool + "`"), `names ${tool} as the installed skill does`);
    assert.ok(COPILOT_MCP_TOOLS.includes(tool), `${tool} is in the user-level tools list, so Copilot can call it`);
  }
  assert.equal(change.after, copilotInstructionsContent());
  apply(changes, false);
  assert.equal(readFileSync(path, "utf8"), copilotInstructionsContent());
  assert.ok(isNoop(planCopilotInstructions(home)), "a rerun over our own unchanged file changes nothing");
});

test("the instructions file: a same-named file we did not write is never replaced, and the skip says why", () => {
  const home = tmp("bnl-cp-");
  const path = copilotPaths(home).instructions;
  mkdirSync(join(home, "instructions"), { recursive: true });
  const mine = "---\napplyTo: \"**\"\n---\n\n# My own ProofMEM notes\n";
  writeFileSync(path, mine);
  const change = planCopilotInstructions(home);
  assert.equal(change.after, null);
  assert.match(change.skipped, /did not write \(no managed marker\), so it was left untouched/);
  apply([change], false);
  assert.equal(readFileSync(path, "utf8"), mine, "the user's file is byte for byte unchanged");
});

test("the instructions file: ours but out of date is rewritten", () => {
  const home = tmp("bnl-cp-");
  const path = copilotPaths(home).instructions;
  mkdirSync(join(home, "instructions"), { recursive: true });
  writeFileSync(path, "<!-- bnl-harness managed: an older version -->\n# ProofMEM memory\n- old advice\n");
  const change = planCopilotInstructions(home);
  assert.equal(change.skipped, undefined);
  assert.equal(change.after, copilotInstructionsContent());
  apply([change], false);
  assert.equal(readFileSync(path, "utf8"), copilotInstructionsContent());
});

test("copilotInstructionsStatus: ok, missing, not ours, out of date; only ok is quiet", () => {
  const home = tmp("bnl-cp-");
  const path = copilotPaths(home).instructions;
  const missing = copilotInstructionsStatus(home);
  assert.equal(missing.state, "missing");
  assert.match(missing.warning, /is missing, so Copilot gets no ProofMEM usage guidance; rerun `init --copilot`/);
  mkdirSync(join(home, "instructions"), { recursive: true });
  writeFileSync(path, "# someone else's file\n");
  const foreign = copilotInstructionsStatus(home);
  assert.equal(foreign.state, "foreign");
  assert.match(foreign.warning, /is not ours \(no managed marker\): left alone/);
  writeFileSync(path, "<!-- bnl-harness managed: older -->\n");
  const stale = copilotInstructionsStatus(home);
  assert.equal(stale.state, "stale");
  assert.match(stale.warning, /is out of date .*rerun `init --copilot`, then quit and restart VS Code/);
  writeFileSync(path, copilotInstructionsContent());
  assert.deepEqual(copilotInstructionsStatus(home), { state: "ok", warning: null });
  writeFileSync(path, copilotInstructionsContent().replace(/\n/g, "\r\n"));
  assert.deepEqual(copilotInstructionsStatus(home), { state: "ok", warning: null }, "a CRLF copy of our own file is not out of date");
});

// --- The memory hooks -------------------------------------------------------------------------

test("copilotHookCommand quotes a plain path with forward slashes and refuses one a shell would read", () => {
  assert.equal(
    copilotHookCommand("C:\\Users\\a b\\.copilot\\proofmem\\scripts\\copilot-hook.mjs", "prompt"),
    'node "C:/Users/a b/.copilot/proofmem/scripts/copilot-hook.mjs" prompt'
  );
  for (const ch of ['"', "$", "`", "!", "%", "'"]) {
    assert.throws(() => copilotHookCommand(`/home/u${ch}x/.copilot/proofmem/scripts/copilot-hook.mjs`, "prompt"),
      /a character a shell would read/, `refuses ${ch}`);
  }
});

test("isOwnedCopilotHooks: ours only when every command runs our shim", () => {
  const home = tmp("bnl-cphooks-");
  assert.equal(isOwnedCopilotHooks(JSON.stringify(copilotHooksDocument(home))), true);
  const mixed = copilotHooksDocument(home);
  mixed.hooks.sessionStart.push({ type: "command", bash: "echo mine" });
  assert.equal(isOwnedCopilotHooks(JSON.stringify(mixed)), false, "one foreign command makes the file someone else's");
  assert.equal(isOwnedCopilotHooks('{"version":1,"hooks":{}}'), false, "an empty file is not provably ours");
  assert.equal(isOwnedCopilotHooks("not json"), false);
});

test("planCopilotHooks writes the runtime and a credential-free config, and registers the hooks last", () => {
  const home = tmp("bnl-cphooks-");
  const changes = planCopilotHooks({ home, hookTokenFile: join(home, "key"), memoryApiUrl: "https://proofmem.com/api" });
  assert.deepEqual(changes.slice(0, COPILOT_HOOK_FILES.length).map((c) => basename(c.path)), [...COPILOT_HOOK_FILES]);
  assert.equal(changes.at(-1).path, join(home, "hooks", "proofmem.json"), "registered only once its files are planned");
  assert.ok(changes.every((c) => !c.sensitive), "no credential in any of them");
  assert.deepEqual(JSON.parse(changes.find((c) => basename(c.path) === "config.json").after),
    { memoryApiUrl: "https://proofmem.com/api", hookTokenFile: join(home, "key") });
});

test("copilotHooksStatus: healthy with the probe answering ok; no node on PATH fails the load drill", () => {
  const home = tmp("bnl-cphooks-");
  const key = join(home, "key");
  writeFileSync(key, "cmem_unit_test_key_0123456789\n");
  apply(planCopilotHooks({ home, hookTokenFile: key, memoryApiUrl: "https://proofmem.com/api" }), false);
  assert.deepEqual(copilotHooksStatus(home, key, Date.now(), () => '{"ok":true}\n'), { failures: [], warnings: [] });
  const noNode = copilotHooksStatus(home, key, Date.now(), () => null);
  assert.ok(noNode.failures.some((f) => /no `node` is on this PATH/.test(f)), noNode.failures.join("\n"));
  const silent = copilotHooksStatus(home, key, Date.now(), () => "{}\n");
  assert.ok(silent.failures.some((f) => /cannot load their modules/.test(f)), silent.failures.join("\n"));
  const elsewhere = copilotHooksStatus(home, join(home, "other-key"), Date.now(), () => '{"ok":true}\n');
  assert.ok(elsewhere.failures.some((f) => /does not name the hook key/.test(f)), elsewhere.failures.join("\n"));
});

// --- The egress guard (init --copilot --hooks) ---------------------------------------------------
const HOOKS_INSTALL = (home, egressMissingAllowlist) =>
  ({ home, hookTokenFile: join(home, "key"), memoryApiUrl: "https://proofmem.com/api", egressMissingAllowlist });

test("planCopilotHooks adds the egress guard only when asked: its files first, its registration last", () => {
  const home = tmp("bnl-cpegress-");
  const without = planCopilotHooks(HOOKS_INSTALL(home, undefined));
  assert.ok(!without.some((c) => basename(c.path) === "proofmem-egress.json"), "undefined = no guard (callers other than init)");
  const changes = planCopilotHooks(HOOKS_INSTALL(home, "ioc-only"));
  const egress = changes.map((c) => c.path).slice(-3);
  assert.deepEqual(egress, [
    ...COPILOT_EGRESS_FILES.map((n) => join(home, "proofmem", "scripts", n)),
    join(home, "hooks", "proofmem-egress.json"),
  ]);
  const doc = JSON.parse(changes.at(-1).after);
  const [entry] = doc.hooks.preToolUse;
  assert.deepEqual(Object.keys(doc.hooks), ["preToolUse"]);
  assert.equal(entry.timeoutSec, 30);
  assert.equal(entry.command, entry.powershell);
  assert.equal(entry.command, entry.bash);
  assert.match(entry.command, /\/proofmem\/scripts\/copilot-egress\.mjs" --missing-allowlist=ioc-only$/);
  assert.ok(!entry.command.includes("\\"), "forward slashes only");
  const strict = JSON.parse(planCopilotHooks(HOOKS_INSTALL(home, null)).at(-1).after);
  assert.match(strict.hooks.preToolUse[0].command, /copilot-egress\.mjs"$/, "an allowlist exists: no IOC-only flag");
  assert.equal(isCopilotEgressSkipped(changes), false);
});

test("the installed guard files are byte copies of the shipped assets, and a rerun is a no-op", () => {
  const home = tmp("bnl-cpegress-");
  apply(planCopilotHooks(HOOKS_INSTALL(home, "ioc-only")), false);
  for (const name of COPILOT_EGRESS_FILES) {
    assert.equal(
      readFileSync(join(home, "proofmem", "scripts", name), "utf8"),
      readFileSync(new URL(`../assets/shared/${name}`, import.meta.url), "utf8"),
      name
    );
  }
  assert.ok(isNoop(planCopilotHooks(HOOKS_INSTALL(home, "ioc-only"))));
  assert.equal(copilotEgressMode(home), "ioc-only");
  assert.deepEqual(copilotEgressStatus(home), { failures: [], warnings: [], mode: "ioc-only" });
  apply(planCopilotHooks(HOOKS_INSTALL(home, null)), false);
  assert.equal(copilotEgressMode(home), "refuse", "the mode is recomputed on every run");
});

test("a hooks file that already runs an egress guard is left alone, and nothing of ours is added", () => {
  const home = tmp("bnl-cpegress-");
  mkdirSync(join(home, "hooks"), { recursive: true });
  const mine = join(home, "hooks", "my-guard.json");
  writeFileSync(mine, JSON.stringify({ version: 1, hooks: { preToolUse: [{ type: "command", command: "node C:/tools/egress-guard.mjs --host=copilot" }] } }));
  const changes = planCopilotHooks(HOOKS_INSTALL(home, "ioc-only"));
  assert.ok(isCopilotEgressSkipped(changes));
  const skip = changes.find((c) => c.skipped);
  assert.ok(skip.skipped.includes(mine), skip.skipped);
  assert.ok(!changes.some((c) => c.after !== null && COPILOT_EGRESS_FILES.includes(basename(c.path))), "no guard files either");
  apply(changes, false);
  const status = copilotEgressStatus(home);
  assert.deepEqual(status.failures, [], "theirs counts: not a failure");
  assert.equal(status.mode, null);
});

test("isOwnedCopilotEgress and the install target: ours only when every command runs our adapter", () => {
  const home = tmp("bnl-cpegress-");
  assert.equal(isOwnedCopilotEgress(JSON.stringify(copilotEgressDocument(home, true))), true);
  const mixed = copilotEgressDocument(home, true);
  mixed.hooks.preToolUse.push({ type: "command", bash: "echo mine" });
  assert.equal(isOwnedCopilotEgress(JSON.stringify(mixed)), false);
  assert.equal(isOwnedCopilotEgress('{"version":1,"hooks":{}}'), false);
  assert.equal(isOwnedCopilotEgress("not json"), false);
  mkdirSync(join(home, "hooks"), { recursive: true });
  writeFileSync(join(home, "hooks", "proofmem-egress.json"), JSON.stringify(mixed));
  assert.throws(() => assertCopilotHooksTarget(home), /refusing to replace .*proofmem-egress\.json/);
});

test("copilotEgressStatus: missing, edited and incomplete installs fail, each with the fix", () => {
  const home = tmp("bnl-cpegress-");
  const missing = copilotEgressStatus(home);
  assert.equal(missing.mode, null);
  assert.ok(missing.failures.some((f) => /^Copilot egress guard is not registered/.test(f) && /init --copilot --hooks/.test(f)), missing.failures.join("\n"));
  apply(planCopilotHooks(HOOKS_INSTALL(home, "ioc-only")), false);
  const file = join(home, "hooks", "proofmem-egress.json");
  const edited = JSON.parse(readFileSync(file, "utf8"));
  edited.hooks.preToolUse[0].timeoutSec = 300;
  writeFileSync(file, JSON.stringify(edited, null, 2) + "\n");
  assert.ok(copilotEgressStatus(home).failures.some((f) => /is not the one this install writes/.test(f)), "a longer timeout lets a hang fail open");
  apply(planCopilotHooks(HOOKS_INSTALL(home, "ioc-only")), false);
  writeFileSync(join(home, "proofmem", "scripts", "egress-guard.mjs"), "");
  assert.deepEqual(copilotEgressStatus(home).failures, []);
  rmSync(join(home, "proofmem", "scripts", "egress-guard.mjs"));
  assert.ok(copilotEgressStatus(home).failures.some((f) => /missing egress-guard\.mjs/.test(f)));
  for (const f of copilotEgressStatus(home).failures) assert.match(f, /^Copilot egress/);
});
