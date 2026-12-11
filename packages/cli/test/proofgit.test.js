/**
 * ProofGit target: the tokenless `proofgit-fleet` server for Claude Code, Codex and Copilot.
 *
 * What it relies on was measured on ProofGit 0.8.1 (2026-11-16): the fleet endpoint answers an
 * anonymous call with a 401 that names its OAuth metadata, every MCP grant is forced to
 * read:repository, and Claude Code, Codex and Copilot (Agent mode) each signed in and called
 * list_bnlgit_repos from a tokenless entry.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  DEFAULT_PROOFGIT_URL,
  PROOFGIT_CODEX_BLOCK,
  foldChanges,
  isTokenlessEntry,
  planProofgitEntry,
  planProofgitInstall,
  plannedContent,
  proofgitMcpUrl,
  proofgitStatus,
} from "../dist/proofgit.js";
import { PROOFGIT_SERVER, PROOFGIT_TOOLS } from "../dist/tools.js";
import { PROOFMEM_CODEX_BLOCK, apply, planCodexConfig, readIfExists } from "../dist/writers.js";
import { PROOFGIT_SKILLS, SKILL_MARKER } from "../dist/skills.js";

const tmp = (p) => mkdtempSync(join(tmpdir(), p));
const URL_ = "https://app.proofgit.com/api/v1/bnlgit/mcp";
const servers = (text) => JSON.parse(text).mcpServers;

function plan(dir, extra = {}) {
  return planProofgitInstall({
    base: DEFAULT_PROOFGIT_URL,
    dir,
    codexConfig: null,
    codexSkills: null,
    copilotConfig: null,
    copilotSkills: null,
    read: readIfExists,
    ...extra,
  });
}

test("the fleet URL is built from the base, with or without a trailing slash", () => {
  assert.equal(proofgitMcpUrl("https://app.proofgit.com"), URL_);
  assert.equal(proofgitMcpUrl("https://app.proofgit.com/"), URL_);
  assert.equal(PROOFGIT_SERVER, "proofgit-fleet");
});

test("the repo entry is tokenless and every other server survives the merge", () => {
  const dir = tmp("bnl-pg-");
  writeFileSync(join(dir, ".mcp.json"), JSON.stringify({ mcpServers: { proofmem: { type: "http", url: "https://proofmem.com/mcp" } }, keep: 1 }));
  const [change] = plan(dir);
  const doc = JSON.parse(change.after);
  assert.deepEqual(doc.mcpServers[PROOFGIT_SERVER], { type: "http", url: URL_ });
  assert.deepEqual(doc.mcpServers.proofmem, { type: "http", url: "https://proofmem.com/mcp" });
  assert.equal(doc.keep, 1);
  assert.ok(isTokenlessEntry(doc.mcpServers[PROOFGIT_SERVER]));
});

test("a same-named entry that carries a token is left untouched (it works today; replacing it signs the user out)", () => {
  for (const entry of [
    { type: "http", url: URL_, headers: { Authorization: "Bearer ${PROOFGIT_TOKEN}" } },
    { type: "http", url: URL_, env: { PROOFGIT_TOKEN: "x" } },
    { type: "http", url: "https://other.example/api/v1/bnlgit/mcp" },
  ]) {
    const before = JSON.stringify({ mcpServers: { [PROOFGIT_SERVER]: entry } });
    const change = planProofgitEntry("/r/.mcp.json", before, PROOFGIT_SERVER, { type: "http", url: URL_ });
    assert.equal(change.after, null, JSON.stringify(entry));
    assert.match(change.skipped, /left untouched/);
  }
});

test("a tokenless same-named entry at the same URL is adopted (the card's own snippet), and a rerun is a no-op", () => {
  const card = JSON.stringify({ mcpServers: { [PROOFGIT_SERVER]: { type: "http", url: URL_ } } });
  const adopt = planProofgitEntry("/h/mcp-config.json", card, PROOFGIT_SERVER, { type: "http", url: URL_, tools: ["a"] });
  assert.deepEqual(servers(adopt.after)[PROOFGIT_SERVER].tools, ["a"]);
  const again = planProofgitEntry("/h/mcp-config.json", adopt.after, PROOFGIT_SERVER, { type: "http", url: URL_, tools: ["a"] });
  assert.equal(again.after, again.before);
});

test("an invalid JSON file is skipped, never rewritten", () => {
  const change = planProofgitEntry("/r/.mcp.json", "{ not json", PROOFGIT_SERVER, { type: "http", url: URL_ });
  assert.equal(change.after, null);
  assert.match(change.skipped, /not valid JSON/);
});

test("Copilot gets the fleet tools list; the skills are ProofGit's three, never the ProofMEM one", () => {
  const dir = tmp("bnl-pg-");
  const home = tmp("bnl-pg-cp-");
  const changes = plan(dir, { copilotConfig: join(home, "mcp-config.json"), copilotSkills: join(home, "skills") });
  const cfg = changes.find((c) => c.path === join(home, "mcp-config.json"));
  assert.deepEqual(servers(cfg.after)[PROOFGIT_SERVER].tools, [...PROOFGIT_TOOLS.fleet]);
  const root = join(home, "skills");
  const skillDirs = new Set(
    changes.filter((c) => c.path.startsWith(root)).map((c) => c.path.slice(root.length + 1).split(/[\\/]/)[0])
  );
  assert.deepEqual([...skillDirs].sort(), [...PROOFGIT_SKILLS].sort());
  assert.ok(!changes.some((c) => c.path.includes("proofmem-memory")));
});

test("Codex: a separate ProofGit block, every fleet tool approved, and no credential", () => {
  const change = planCodexConfig("/c/config.toml", 'model = "gpt-5"\n', PROOFGIT_SERVER, URL_, null, PROOFGIT_CODEX_BLOCK);
  const text = change.after;
  assert.ok(text.startsWith('model = "gpt-5"\n'));
  assert.ok(text.includes(PROOFGIT_CODEX_BLOCK.start) && text.includes(PROOFGIT_CODEX_BLOCK.end));
  assert.ok(text.includes(`[mcp_servers.${PROOFGIT_SERVER}]\nurl = "${URL_}"\n`));
  for (const tool of PROOFGIT_TOOLS.fleet) {
    assert.ok(text.includes(`[mcp_servers.${PROOFGIT_SERVER}.tools.${tool}]\napproval_mode = "approve"`), tool);
  }
  assert.ok(!/bearer_token_env_var/.test(text));
  assert.ok(text.includes(`codex mcp login ${PROOFGIT_SERVER}`));
});

test("Codex: the two blocks' markers never contain each other, so each is found by its own alone", () => {
  for (const [a, b] of [[PROOFMEM_CODEX_BLOCK, PROOFGIT_CODEX_BLOCK], [PROOFGIT_CODEX_BLOCK, PROOFMEM_CODEX_BLOCK]]) {
    assert.ok(!a.start.includes(b.start) && !a.start.includes(b.end) && !a.end.includes(b.start) && !a.end.includes(b.end));
  }
});

test("Codex: ProofMEM and ProofGit blocks coexist in either order, and reruns change nothing", () => {
  const pm = (t) => planCodexConfig("/c/config.toml", t, "proofmem", "https://proofmem.com/mcp", null).after;
  const pg = (t) => planCodexConfig("/c/config.toml", t, PROOFGIT_SERVER, URL_, null, PROOFGIT_CODEX_BLOCK).after;
  for (const both of [pg(pm('model = "gpt-5"\n')), pm(pg('model = "gpt-5"\n'))]) {
    assert.equal(both.split(PROOFMEM_CODEX_BLOCK.start).length - 1, 1);
    assert.equal(both.split(PROOFGIT_CODEX_BLOCK.start).length - 1, 1);
    assert.equal(pm(both), both, "a ProofMEM rerun keeps the ProofGit block");
    assert.equal(pg(both), both, "a ProofGit rerun keeps the ProofMEM block");
  }
});

test("Codex: a ProofGit run never adopts 0.1.0's ProofMEM token block", () => {
  const legacy =
    "# Added by @bluenotelogic/harness. Codex cannot do OAuth yet, so it reads a token\n" +
    "# from the environment; the value lives in ~/.codex/.env, never in this file.\n" +
    '[mcp_servers.proofmem]\nurl = "https://proofmem.com/mcp"\nbearer_token_env_var = "PROOFMEM_TOKEN"\n';
  const after = planCodexConfig("/c/config.toml", legacy, PROOFGIT_SERVER, URL_, null, PROOFGIT_CODEX_BLOCK).after;
  assert.ok(after.startsWith(legacy), "the ProofMEM block is left exactly as it was");
  assert.ok(after.includes(PROOFGIT_CODEX_BLOCK.start));
});

test("Codex: tables Codex wrote inside the ProofGit block move out on a rerun, they are not deleted", () => {
  const first = planCodexConfig("/c/config.toml", null, PROOFGIT_SERVER, URL_, null, PROOFGIT_CODEX_BLOCK).after;
  const codexWrote = first.replace(PROOFGIT_CODEX_BLOCK.end, `[projects.'C:\\work']\ntrust_level = "trusted"\n${PROOFGIT_CODEX_BLOCK.end}`);
  const rerun = planCodexConfig("/c/config.toml", codexWrote, PROOFGIT_SERVER, URL_, null, PROOFGIT_CODEX_BLOCK).after;
  assert.ok(rerun.includes(`[projects.'C:\\work']\ntrust_level = "trusted"`));
  assert.ok(rerun.indexOf("[projects.") > rerun.indexOf(PROOFGIT_CODEX_BLOCK.end));
});

test("init --proofgit: the ProofGit plan is made on top of the ProofMEM one, one change per file", () => {
  const dir = tmp("bnl-pg-");
  const mcpPath = join(dir, ".mcp.json");
  const first = [{ path: mcpPath, before: null, after: JSON.stringify({ mcpServers: { proofmem: { type: "http", url: "https://proofmem.com/mcp" } } }) }];
  const second = plan(dir, { read: (p) => plannedContent(first, p, readIfExists) });
  const folded = foldChanges(first, second);
  assert.equal(folded.filter((c) => c.path === mcpPath).length, 1);
  assert.equal(folded[0].before, null, "keeps the first change's before");
  assert.deepEqual(Object.keys(servers(folded[0].after)).sort(), ["proofgit-fleet", "proofmem"]);
  apply(folded, false);
  assert.deepEqual(Object.keys(servers(readFileSync(mcpPath, "utf8"))).sort(), ["proofgit-fleet", "proofmem"]);
});

test("foldChanges keeps a skipped ProofGit change as its own line and leaves the earlier write alone", () => {
  const prior = [{ path: "/r/.mcp.json", before: "{}", after: '{"mcpServers":{"proofmem":{}}}\n' }];
  const skipped = { path: "/r/.mcp.json", before: "{}", after: null, skipped: "left untouched" };
  const folded = foldChanges(prior, [skipped]);
  assert.equal(folded.length, 2);
  assert.equal(folded[0].after, prior[0].after);
});

test("the doctor finds a token-bearing ProofGit entry, and is silent where ProofGit was never set up", () => {
  const status = (repoRaw, explicit = false) =>
    proofgitStatus({
      explicit,
      repoMcp: { path: "/r/.mcp.json", raw: repoRaw },
      copilot: { path: "/h/mcp-config.json", raw: null, asked: false },
      codex: { path: "/c/config.toml", raw: null, asked: false },
    });
  assert.equal(status(null).checked, false);
  assert.equal(status(JSON.stringify({ mcpServers: { proofmem: {} } })).checked, false);
  assert.deepEqual(status(JSON.stringify({ mcpServers: { [PROOFGIT_SERVER]: { type: "http", url: URL_ } } })).failures, []);
  const pat = "0123456789abcdef0123456789abcdef01234567";
  for (const bad of [
    { type: "http", url: URL_, headers: { Authorization: `token ${pat}` } },
    { type: "http", url: `${URL_}?t=${pat}` },
    { type: "stdio", command: "x" },
  ]) {
    const s = status(JSON.stringify({ mcpServers: { [PROOFGIT_SERVER]: bad } }));
    assert.equal(s.failures.length, 1, JSON.stringify(bad));
    assert.ok(s.failures[0].startsWith("ProofGit"));
    assert.ok(!s.failures[0].includes(pat), "a failure never prints the value");
  }
  assert.match(status(null, true).failures[0], /has no 'proofgit-fleet' server/);
});

test("the doctor checks the Codex block for credentials and stray markers", () => {
  const block = planCodexConfig("/c/config.toml", null, PROOFGIT_SERVER, URL_, null, PROOFGIT_CODEX_BLOCK).after;
  const status = (raw) =>
    proofgitStatus({
      explicit: false,
      repoMcp: { path: "/r/.mcp.json", raw: null },
      copilot: { path: "/h/mcp-config.json", raw: null, asked: false },
      codex: { path: "/c/config.toml", raw, asked: true },
    });
  assert.deepEqual(status(block).failures, []);
  assert.match(status(block.replace(`url = "${URL_}"`, `url = "${URL_}"\nbearer_token_env_var = "PROOFGIT_TOKEN"`)).failures[0], /carries a credential/);
  assert.match(status(block + PROOFGIT_CODEX_BLOCK.start + "\n").failures[0], /unmatched or repeated/);
});

test("a full apply writes the three entries and the skills into a fresh home, and a rerun is a no-op", () => {
  const dir = tmp("bnl-pg-");
  const home = tmp("bnl-pg-home-");
  mkdirSync(join(home, ".codex"));
  const opts = {
    codexConfig: join(home, ".codex", "config.toml"),
    codexSkills: join(home, ".agents", "skills"),
    copilotConfig: join(home, ".copilot", "mcp-config.json"),
    copilotSkills: join(home, ".copilot", "skills"),
  };
  apply(plan(dir, opts), false);
  for (const skill of PROOFGIT_SKILLS) {
    assert.ok(readIfExists(join(opts.copilotSkills, skill, SKILL_MARKER)));
    assert.ok(readIfExists(join(opts.codexSkills, skill, "SKILL.md")));
  }
  assert.ok(readFileSync(opts.codexConfig, "utf8").includes(PROOFGIT_CODEX_BLOCK.start));
  assert.ok(plan(dir, opts).every((c) => c.after === c.before), "a rerun with nothing new writes nothing");
});

test("with no Claude Code target (dir null) the plan has no repo entry, and the doctor does not require one", () => {
  const home = tmp("bnl-pg-home-");
  const changes = plan(null, { copilotConfig: join(home, "mcp-config.json") });
  assert.deepEqual(changes.map((c) => c.path), [join(home, "mcp-config.json")], "only the Copilot entry is planned");
  const status = (asked) =>
    proofgitStatus({
      explicit: true,
      repoMcp: { path: "/r/.mcp.json", raw: null, asked },
      copilot: { path: "/h/mcp-config.json", raw: changes[0].after, asked: true },
      codex: { path: "/c/config.toml", raw: null, asked: false },
    });
  assert.deepEqual(status(false).failures, [], "--copilot without --claude: the repo entry is not required");
  assert.match(status(true).failures.join("\n"), /\/r\/\.mcp\.json has no 'proofgit-fleet' server/, "--claude: it is");
  assert.match(status(undefined).failures.join("\n"), /has no 'proofgit-fleet' server/, "absent means asked, as before");
});
