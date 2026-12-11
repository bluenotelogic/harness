/**
 * Product skills: the tool names they teach must exist, and each variant must name only its own
 * backend.
 *
 * Why this file exists: the installer's Codex approvals once named operator-plane tools
 * (memory_bootstrap, harness_run_*) that proofmem.com does not serve, so every approval was dead
 * and nothing failed. Skills have the same exposure, with a worse failure mode: an agent told to
 * call a tool that does not exist improvises. So src/tools.ts is pinned here against snapshots of
 * what each server really serves (test/fixtures/*.json, each recording its source commit), and
 * every rendered skill is checked for names outside its own variant.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  MEMORY_CAPABILITIES,
  MEMORY_SERVER,
  PROOFGIT_SERVER,
  PROOFGIT_TOOLS,
  memoryToolNames,
  readTierToolNames,
} from "../dist/tools.js";
import {
  PRODUCT_SKILLS,
  SKILL_VARIANTS,
  renderProductSkill,
  renderProductSkills,
  renderSkill,
} from "../dist/skills.js";

const CLI = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const fixture = (name) =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8"));
const PROOFMEM = new Set(fixture("proofmem-tools.json").tools);
const OPERATOR = new Set(fixture("operator-tools.json").tools);
const PROOFGIT = fixture("proofgit-tools.json");

function run(args) {
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, ...args], { encoding: "utf8" }, (error, stdout, stderr) =>
      resolve({ code: error ? (error.code ?? 1) : 0, stdout, stderr })
    );
  });
}

/** The body of a rendered SKILL.md and its parsed frontmatter. */
function parseSkill(text) {
  const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text);
  assert.ok(match, "SKILL.md must start with a --- frontmatter block");
  const meta = {};
  for (const line of match[1].split("\n")) {
    const kv = /^([a-z_]+):\s*(.*)$/.exec(line);
    if (kv) meta[kv[1]] = kv[2];
  }
  return { meta, body: match[2] };
}

const skillText = (name, variant) =>
  renderProductSkill(name, variant).find((f) => f.relativePath === `${name}/SKILL.md`).content;

test("the fixtures are the expected snapshots", () => {
  assert.equal(PROOFMEM.size, 43, "proofmem.com served 43 tools at the pinned commit");
  assert.ok(OPERATOR.has("memory_bootstrap") && OPERATOR.has("memory_context"));
});

test("every ProofMEM tool name in the catalog is served by proofmem.com", () => {
  for (const name of memoryToolNames("proofmem")) {
    assert.ok(PROOFMEM.has(name), `catalog names ${name}, which proofmem.com does not serve`);
  }
});

test("every operator-plane tool name in the catalog is served by caveau-mcp", () => {
  for (const name of memoryToolNames("operator")) {
    assert.ok(OPERATOR.has(name), `catalog names ${name}, which the operator plane does not serve`);
  }
});

test("no catalog name crosses backends", () => {
  for (const name of memoryToolNames("proofmem")) assert.ok(!OPERATOR.has(name), `${name} is an operator-plane name`);
  for (const name of memoryToolNames("operator")) assert.ok(!PROOFMEM.has(name), `${name} is a ProofMEM name`);
});

test("read-tier names never include a write capability", () => {
  const writes = Object.values(MEMORY_CAPABILITIES)
    .filter((c) => c.tier === "write")
    .flatMap((c) => [...c.proofmem, ...c.operator]);
  for (const backend of ["proofmem", "operator"]) {
    for (const name of readTierToolNames(backend)) assert.ok(!writes.includes(name), `${name} is a write`);
  }
});

test("the ProofGit tool lists match what the forge serves", () => {
  assert.deepEqual([...PROOFGIT_TOOLS.repo], PROOFGIT.repo);
  assert.deepEqual([...PROOFGIT_TOOLS.fleet], PROOFGIT.fleet);
  assert.equal(PROOFGIT_SERVER, PROOFGIT.fleet_server, "the server key the forge's connect card writes");
});

test("the Steward skill calls the cleanup-plan tools the way the forge declares them", () => {
  // routers/api/v1/bnlgit/mcp_steward.go: get takes `id`; the fleet variants require `repository`.
  const text = skillText("proofgit-steward", "proofmem");
  assert.match(text, /`list_bnlgit_cleanup_plans`[^\n]*then `get_bnlgit_cleanup_plan` with a plan's `id`/);
  assert.match(text, /fleet server[^\n]*`repository: "owner\/name"`/);
  assert.match(text, /Never accept, dismiss or reopen items yourself/, "accepting stays a human decision");
});

test("the Steward skill applies a plan only through its verify helper, on a new branch, asking before a push", () => {
  for (const variant of SKILL_VARIANTS) {
    const text = skillText("proofgit-steward", variant);
    assert.match(text, /## 4\. Apply accepted items \(only when the user asks\)/, variant);
    assert.match(text, /node <this skill's folder>\/scripts\/steward-verify\.mjs --plan <that file> --repo <the repository> --write-messages/);
    assert.match(text, /If `base\.in_history` is false, stop/);
    assert.match(text, /`git switch -c <proposed_branch>`[^\n]*Never commit on the default branch/);
    assert.match(text, /`git add -- <its files>`[^\n]*then `git commit -F "<its message_file>"`/);
    assert.match(text, /Never type plan text \(a title, a recommendation, a rollback step\) into a command line/);
    assert.doesNotMatch(text, /git commit -m|--trailer "/, "no example puts plan text on a command line");
    assert.match(text, /Never weaken, skip or delete a test/);
    assert.match(text, /Push only when the user says so: only the new branch, only to this checkout's own remote, never with force/);
    assert.match(text, /Do not open a pull request unless the user asks for one; then the `proofgit-workflow` skill opens it, with this plan's id and items in its body\./);
  }
  // The helper ships inside the skill, byte for byte, so every agent that installs the skill can run it.
  const files = renderProductSkills("proofmem").filter((f) => f.relativePath.startsWith("proofgit-steward/"));
  const helper = files.find((f) => f.relativePath === "proofgit-steward/scripts/steward-verify.mjs");
  assert.ok(helper, "scripts/steward-verify.mjs is part of the rendered skill");
  const asset = readFileSync(new URL("../assets/skills/proofgit-steward/scripts/steward-verify.mjs", import.meta.url), "utf8");
  assert.equal(helper.content, asset);
});

test("the ProofGit skills take the repository from .agents/repo.json first, and only propose connect", () => {
  // `connect` records the twin; the skills read it, and when it is missing they look it up and ask.
  for (const variant of SKILL_VARIANTS) {
    for (const name of ["proofgit-steward", "proofgit-search"]) {
      const text = skillText(name, variant).replace(/\s+/g, " ");
      const manifest = text.indexOf("`.agents/repo.json`");
      const lookup = text.indexOf("`list_bnlgit_repos`", manifest);
      assert.ok(manifest >= 0, `${name} (${variant}) reads .agents/repo.json`);
      assert.match(text, /`proofgit\.repo`[^.]*exactly as written \(case matters\)/, `${name} (${variant})`);
      assert.ok(lookup > manifest, `${name} (${variant}): the manifest comes before the lookup`);
      assert.match(text, /`pair_status` (?:is )?`paired`/, `${name} (${variant}) matches only paired repositories`);
      assert.match(text, /propose `bnl-harness connect --proofgit-repo <Owner\/name>` to the user/, `${name} (${variant})`);
      assert.match(text, /Never run it unasked\./, `${name} (${variant}) never runs connect itself`);
    }
  }
});

test("the memory skill takes the repository's slug from .agents/repo.json when it has one", () => {
  for (const variant of SKILL_VARIANTS) {
    const text = skillText("proofmem-memory", variant).replace(/\s+/g, " ");
    assert.match(text, /passing its memory slug as `(?:namespace|repo)`[^.]*: `memory\.repo` from `\.agents\/repo\.json` at the repository root when the file has it, otherwise the repository's folder name/, variant);
    assert.doesNotMatch(text, /passing the repository's folder name as/, `${variant}: the folder name is only the fallback now`);
  }
});

for (const name of PRODUCT_SKILLS) {
  for (const variant of SKILL_VARIANTS) {
    test(`${name} (${variant}) renders a valid skill`, () => {
      const { meta, body } = parseSkill(skillText(name, variant));
      assert.equal(meta.name, name, "frontmatter name must equal the folder name");
      assert.ok(meta.description && meta.description.length >= 40, "description must say when to use it");
      assert.ok(meta.description.length <= 1024, "description must fit the 1024-character limit");
      assert.ok(!/\{\{|\}\}/.test(body), "no unresolved placeholder");
      assert.ok(!/\n{3,}/.test(body), "no runs of blank lines left by dropped blocks");
      assert.ok(
        !/\b(?:sk-[A-Za-z0-9_-]{16,}|cmem_[A-Za-z0-9_-]{16,}|mcp_[a-f0-9]{16,}|ghp_[A-Za-z0-9]{20,})/.test(body),
        "no credential-shaped text"
      );
    });
  }

  test(`${name} (proofmem) names no operator-plane tool and no BNL host`, () => {
    const text = skillText(name, "proofmem");
    assert.ok(!/memory_[a-z_]+/.test(text), "the customer variant must not name memory_* tools");
    assert.ok(!text.includes(MEMORY_SERVER.operator), "the customer variant must not name bnl-memory-http");
    assert.ok(!/bluenotelogic|caveauai|operator plane/i.test(text), "the customer variant must not name BNL internals");
  });

  test(`${name} (operator) names no ProofMEM-only tool`, () => {
    const text = skillText(name, "operator");
    for (const proofmemOnly of memoryToolNames("proofmem")) {
      assert.ok(!text.includes(`\`${proofmemOnly}\``), `operator variant names ProofMEM's ${proofmemOnly}`);
    }
  });

  test(`${name} names no ProofGit tool that changes anything`, () => {
    // Every ProofGit MCP tool only reads; accepting or dismissing a plan item is the web cleaner's.
    for (const variant of SKILL_VARIANTS) {
      assert.ok(!/`(?:accept|dismiss|apply|update|patch)_bnlgit_[a-z_]+`/.test(skillText(name, variant)));
    }
  });
}

// Decision 2026-11-28: one memory of record where ProofMEM runs. GitHub's Copilot Memory is on
// by default and keeps memories of its own; the skill says where durable facts go instead.
test("the memory skill keeps one memory of record: durable facts go to ProofMEM, not the agent's own memory", () => {
  for (const variant of SKILL_VARIANTS) {
    const text = skillText("proofmem-memory", variant).replace(/\s+/g, " ");
    assert.match(text, /Keep durable knowledge there: not in new local markdown files, and not in your agent's own built-in memory \(for example GitHub Copilot Memory\)\./, variant);
  }
});

// The neutral form runs against either backend: Copilot in BNL's repositories has both servers,
// while Claude Code and Codex sessions in operator-plane repositories have only bnl-memory-http.
// So its read advice depends on what is connected, and a session must never be told to call tools
// it does not have. One case per situation.
const NEUTRAL = () => skillText("proofmem-memory", "neutral");

/** The neutral form's advice for one situation: its `- <label>:` bullet. */
function situation(text, label) {
  const line = text.split("\n").find((l) => l.startsWith(`- ${label}:`));
  assert.ok(line, `the neutral form has a "- ${label}:" bullet`);
  return line;
}

test("neutral memory skill, both servers connected: read memory through ProofMEM's tools", () => {
  assert.equal(situation(NEUTRAL(), "Both"), "- Both: read memory through ProofMEM's tools.");
});

test("neutral memory skill, only the operator plane connected: its own tools, and never a ProofMEM tool", () => {
  const text = NEUTRAL();
  const only = situation(text, "Only the operator plane");
  assert.match(only, /use its tools, the operator plane's names below, for memory too\. This session has no ProofMEM tools, so do not call them\./);
  for (const name of memoryToolNames("proofmem")) assert.ok(!only.includes(`\`${name}\``), `names ProofMEM's ${name}`);
  // Nothing outside the "Both" case sends a session to ProofMEM for its reads.
  assert.doesNotMatch(text.replace(situation(text, "Both"), ""), /through ProofMEM/);
  assert.doesNotMatch(text, /follow the repository's AGENTS\.md or CLAUDE\.md on which one it uses/, "the old deferral is gone");
});

test("neutral memory skill, only ProofMEM connected: ProofMEM's tools", () => {
  assert.equal(situation(NEUTRAL(), "Only ProofMEM"), "- Only ProofMEM: use ProofMEM's tools.");
});

test("neutral memory skill, in every case: operator tools only for operator work, writes governed", () => {
  const text = NEUTRAL().replace(/\s+/g, " ");
  assert.match(text, /In every case, the operator plane's other tools \(secrets, finance, wiki and issues, and the like\) are for operator work only, and writes stay governed on either server: propose facts and file feedback \(steps 3 and 4\) rather than saving directly\./);
});

// A hook's memory block can list secret key names; over a ProofMEM sign-in no value can be read, and
// the secret tools are not in Copilot's list. The skill says so instead of sending the agent looking.
test("the memory skill says a ProofMEM sign-in cannot read secrets, so a listed key is a name only", () => {
  assert.match(skillText("proofmem-memory", "proofmem").replace(/\s+/g, " "),
    /A memory block may name secret keys\. A ProofMEM sign-in cannot read secret values, so those are names only: when a task needs a value, ask the user\./);
  assert.match(skillText("proofmem-memory", "neutral").replace(/\s+/g, " "),
    /A ProofMEM sign-in cannot read secret values; the operator plane's secret tool is operator work, and a value it returns is never printed or stored\./);
  assert.doesNotMatch(skillText("proofmem-memory", "operator"), /cannot read secret values/, "the operator plane can read them");
});

test("the neutral variant names both memory servers", () => {
  const text = skillText("proofmem-memory", "neutral");
  assert.ok(text.includes("`bootstrap`") && text.includes("`memory_bootstrap`"));
  assert.ok(text.includes(MEMORY_SERVER.proofmem) && text.includes(MEMORY_SERVER.operator));
});

test("renderSkill refuses unknown placeholders and variants", () => {
  assert.throws(() => renderSkill("{{mem:bootstap}}", "proofmem"), /unknown memory capability/);
  assert.throws(() => renderSkill("{{git:search_everything}}", "proofmem"), /unknown ProofGit tool/);
  assert.throws(() => renderSkill("{{steward:list_bnlgit_cleanup_plans}}", "proofmem"), /unknown placeholder/);
  assert.throws(() => renderSkill("{{foo:bar}}", "proofmem"), /unknown placeholder/);
  assert.throws(() => renderSkill("{{ mem:bootstrap }}", "proofmem"), /unresolved placeholder/);
  assert.throws(() => renderSkill("x", "cursor"), /unknown skill variant/);
});

test("variant blocks keep only their own text", () => {
  const t = "a{{#neutral}}N{{/neutral}}{{#proofmem}}P{{/proofmem}}{{#operator}}O{{/operator}}{{#single}}S{{/single}}z";
  assert.equal(renderSkill(t, "neutral"), "aNz");
  assert.equal(renderSkill(t, "proofmem"), "aPSz");
  assert.equal(renderSkill(t, "operator"), "aOSz");
});

test("every product skill ships its Codex metadata", () => {
  for (const file of renderProductSkills("proofmem").filter((f) => f.relativePath.endsWith("openai.yaml"))) {
    const skill = file.relativePath.split("/")[0];
    assert.match(file.content, new RegExp(`\\$${skill}\\b`), `${file.relativePath} default_prompt must invoke $${skill}`);
  }
  const yamls = renderProductSkills("proofmem").filter((f) => f.relativePath.endsWith("agents/openai.yaml"));
  assert.equal(yamls.length, PRODUCT_SKILLS.length);
});

test("`skills render` writes every skill, is idempotent, and --dry-run writes nothing", async () => {
  const out = mkdtempSync(join(tmpdir(), "skills-render-"));
  const first = await run(["skills", "render", "--variant", "proofmem", "--out", out]);
  assert.equal(first.code, 0, first.stderr);
  for (const name of PRODUCT_SKILLS) {
    assert.ok(existsSync(join(out, name, "SKILL.md")), `${name}/SKILL.md written`);
    assert.ok(existsSync(join(out, name, "agents", "openai.yaml")), `${name}/agents/openai.yaml written`);
  }
  assert.deepEqual(readdirSync(out).sort(), [...PRODUCT_SKILLS].sort());

  const second = await run(["skills", "render", "--variant", "proofmem", "--out", out]);
  assert.equal(second.code, 0, second.stderr);
  assert.ok(!/create|update/.test(second.stdout), "a second render changes nothing");

  const dry = mkdtempSync(join(tmpdir(), "skills-dry-"));
  const preview = await run(["skills", "render", "--variant", "neutral", "--out", dry, "--dry-run"]);
  assert.equal(preview.code, 0, preview.stderr);
  assert.match(preview.stdout, /--dry-run: nothing was written/);
  assert.deepEqual(readdirSync(dry), [], "--dry-run wrote nothing");
});

test("`skills render` refuses missing or bad arguments", async () => {
  assert.notEqual((await run(["skills", "render", "--out", tmpdir()])).code, 0, "--variant is required");
  assert.notEqual((await run(["skills", "render", "--variant", "proofmem"])).code, 0, "--out is required");
  assert.notEqual((await run(["skills", "render", "--variant", "nope", "--out", tmpdir()])).code, 0);
  assert.notEqual((await run(["skills", "publish", "--variant", "proofmem", "--out", tmpdir()])).code, 0);
});
