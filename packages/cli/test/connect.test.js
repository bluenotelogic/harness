/**
 * `bnl-harness connect` and `doctor --repo`: the repo manifest (.agents/repo.json), the memory slug
 * and where it comes from, duplicate ProofGit servers found by address, git sign-in through Git
 * Credential Manager, the Claude Code target (a fake `claude`), and the whole CLI run end to end.
 *
 * ISOLATION: every test points every per-user location (HOME/USERPROFILE, CODEX_HOME, COPILOT_HOME,
 * CLAUDE_CONFIG_DIR, the global git config) into its own temp folder; PATH keeps no folder that holds
 * a real `claude`; and the fake `claude` refuses to write outside the test's folder. Nothing here can
 * touch a developer's real ~/.claude.json, ~/.codex, ~/.copilot, ~/.agents or ~/.gitconfig.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import {
  MANIFEST_MAX_BYTES,
  findRepoRoot,
  formatKeyNames,
  freshCloneSlug,
  hookRepoSlug,
  manifestPath,
  planRepoManifest,
  renderManifest,
  resolveMemorySlug,
  validateManifest,
} from "../dist/manifest.js";
import { cloneArgs, parseCloneSource, parseRemoteUrl, pickForgeRemote, readRemotes } from "../dist/remotes.js";
import { GCM_OAUTH_CLIENT_ID, GIT_AUTH_SCOPE, gitAuthSettings, gitAuthStatus, globalReader, planGitAuth } from "../dist/gitauth.js";
import { claudeMcpAddArgs, claudeRunnerFor, claudeServers, findClaude, pluginShippedSkills } from "../dist/claude.js";
import {
  agentMemory,
  agentSkills,
  applyClaude,
  applyGitAuth,
  codexSameUrlEntries,
  planConnect,
  repoDoctor,
  sameMcpUrl,
  sameUrlEntries,
} from "../dist/connect.js";
import { GT_DOWNLOADS, gtEnv, gtLine, gtStatus } from "../dist/gt.js";
import { PROOFGIT_CODEX_BLOCK } from "../dist/proofgit.js";
import { linkInRepo } from "../dist/repopaths.js";
import { PRODUCT_SKILLS, PROOFGIT_SKILLS, SKILL_MARKER } from "../dist/skills.js";
import { apply, hasTokenShape, readIfExists, redactTokenShapes } from "../dist/writers.js";
import { repoSlug as vendoredRepoSlug } from "../assets/shared/caveaumem-fast.mjs";

const CLI = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const FAKE_CLAUDE = fileURLToPath(new URL("./fixtures/fake-claude.mjs", import.meta.url));
const FAKE_GT = fileURLToPath(new URL("./fixtures/fake-gt.mjs", import.meta.url));
const PG = "https://app.proofgit.com";
const MCP_URL = `${PG}/api/v1/bnlgit/mcp`;
const FORGE_SSH = "ssh://git@git.bluenotelogic.com:2222/bnl/caveau-mem.git";
const tmp = (prefix) => mkdtempSync(join(tmpdir(), prefix));

// --- Isolation ---------------------------------------------------------------------------------------

/** Inherited variables that would change what git or the CLI does: never passed on. */
const DROP = /^(path|caveau_repo|harness_home|git_dir|git_work_tree|git_index_file|git_common_dir|git_ceiling_directories)$/i;

const hasClaude = (dir) => ["claude", "claude.exe", "claude.cmd", "claude.bat", "claude.com"].some((n) => existsSync(join(dir, n)));
/** A developer's real Gitea `gt` is never run either: only the fake one a test puts in its own bin. */
const hasGt = (dir) => ["gt", "gt.exe", "gt.cmd", "gt.bat", "gt.com"].some((n) => existsSync(join(dir, n)));

/** A throwaway home with a fake `claude` on PATH; `env` holds every location the CLI reads. */
function isolation() {
  const root = tmp("bnl-connect-");
  const home = join(root, "home");
  const bin = join(root, "bin");
  mkdirSync(home);
  mkdirSync(bin);
  const env = {
    HOME: home,
    USERPROFILE: home,
    CODEX_HOME: join(home, ".codex"),
    COPILOT_HOME: join(home, ".copilot"),
    CLAUDE_CONFIG_DIR: join(home, ".claude"),
    PROOFMEM_HOME: join(home, ".proofmem"),
    APPDATA: join(home, "AppData", "Roaming"),
    XDG_CONFIG_HOME: join(home, ".config"),
    GIT_CONFIG_GLOBAL: join(root, "gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    FAKE_CLAUDE_LOG: join(root, "claude-argv.log"),
    FAKE_CLAUDE_WRITE_ROOT: root,
  };
  const paths = {
    codexConfig: join(env.CODEX_HOME, "config.toml"),
    codexSkills: join(home, ".agents", "skills"),
    copilotConfig: join(env.COPILOT_HOME, "mcp-config.json"),
    copilotSkills: join(env.COPILOT_HOME, "skills"),
    claudeUserConfig: join(env.CLAUDE_CONFIG_DIR, ".claude.json"),
    claudeConfigDir: env.CLAUDE_CONFIG_DIR,
    claudeSkills: join(env.CLAUDE_CONFIG_DIR, "skills"),
  };
  if (process.platform === "win32") {
    writeFileSync(join(bin, "claude.cmd"), `@echo off\r\n"${process.execPath}" "${FAKE_CLAUDE}" %*\r\n`);
  } else {
    writeFileSync(join(bin, "claude"), `#!/bin/sh\nexec "${process.execPath}" "${FAKE_CLAUDE}" "$@"\n`);
    chmodSync(join(bin, "claude"), 0o755);
  }
  return { root, home, bin, env, paths };
}

/** The environment a child process gets: inherited basics, the isolation, and a PATH with only the fake claude (and gt). */
function childEnv(iso, extra = {}) {
  const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !DROP.test(k)));
  const PATH = [iso.bin, ...String(process.env.PATH ?? "").split(delimiter).filter((d) => d && !hasClaude(d) && !hasGt(d))].join(delimiter);
  return { ...base, ...iso.env, PATH, ...extra };
}

function gitRunner(iso) {
  // Outside any repository by default, so no checkout's own config leaks into a read.
  return (args, cwd = iso.root) => {
    const r = spawnSync("git", args, { cwd, env: childEnv(iso), encoding: "utf8", windowsHide: true });
    return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  };
}

function git(iso, cwd, ...args) {
  const r = spawnSync(
    "git",
    ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "core.autocrlf=false",
      "-c", "init.defaultBranch=main", "-c", "commit.gpgsign=false", ...args],
    { cwd, env: childEnv(iso), encoding: "utf8", windowsHide: true }
  );
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout.trim();
}

/** A real repository with one commit and the given remotes. */
function makeRepo(iso, folder, remotes = { origin: FORGE_SSH }) {
  const dir = join(iso.root, folder);
  mkdirSync(dir, { recursive: true });
  git(iso, dir, "init", "-q");
  writeFileSync(join(dir, "README.md"), "# demo\n");
  git(iso, dir, "add", "README.md");
  git(iso, dir, "commit", "-q", "-m", "init");
  for (const [name, url] of Object.entries(remotes)) git(iso, dir, "remote", "add", name, url);
  return dir;
}

const input = (iso, dir, over = {}) => ({
  dir,
  proofgitUrl: PG,
  proofgitRepo: null,
  memoryRepo: null,
  codex: false,
  copilot: false,
  skills: true,
  project: false,
  gitAuth: false,
  replaceExisting: false,
  refresh: false,
  proofmemUrl: "https://proofmem.com/mcp",
  variant: null,
  env: { ...iso.env },
  paths: iso.paths,
  pendingClone: null,
  ...over,
});
const deps = (iso) => ({ read: readIfExists, git: gitRunner(iso) });

function runCli(iso, args, extra = {}) {
  return new Promise((done) => {
    execFile(process.execPath, [CLI, ...args], { env: childEnv(iso, extra), cwd: iso.root }, (err, stdout, stderr) =>
      done({ code: err?.code ?? 0, stdout, stderr })
    );
  });
}

const claudeCalls = (iso) =>
  (readIfExists(iso.env.FAKE_CLAUDE_LOG) ?? "").split("\n").filter(Boolean).map((line) => JSON.parse(line));

/**
 * Every file under a folder, with its contents, for "nothing changed" checks (a repo's .git aside).
 * A link is recorded as a link and never followed, so a dangling one cannot break the walk.
 */
function snapshot(dir) {
  const out = {};
  const walk = (d) => {
    for (const name of readdirSync(d)) {
      const full = join(d, name);
      if (name === ".git") continue;
      if (lstatSync(full).isSymbolicLink()) out[full] = "<link>";
      else if (statSync(full).isDirectory()) walk(full);
      else out[full] = readFileSync(full, "utf8");
    }
  };
  walk(dir);
  return out;
}

const userConfig = (servers) => JSON.stringify({ mcpServers: servers, projects: {} }, null, 2);
const PROOFGIT_TOKEN_ENTRY = { type: "http", url: MCP_URL, headersHelper: "node C:/tools/proofgit-token.mjs" };
const CODEX_TOKEN_TABLE = `model = "gpt-5"\n\n[mcp_servers.proofgit]\nurl = "${MCP_URL}"\nbearer_token_env_var = "PROOFGIT_CODEX_TOKEN"\n`;

// --- The manifest: validation ------------------------------------------------------------------------

const FULL = {
  schema: 1,
  memory: { repo: "caveau-harness-v2" },
  forge: { host: "git.bluenotelogic.com", repo: "bnl/caveau-harness" },
  proofgit: { host: "app.proofgit.com", repo: "BNL/caveau-harness" },
};

test("manifest: the plan's example is valid, renders canonically, and every block is optional", () => {
  const check = validateManifest(JSON.stringify(FULL));
  assert.equal(check.ok, true, JSON.stringify(check));
  assert.deepEqual(check.fields, ["memory", "forge", "proofgit"]);
  const text = renderManifest(FULL);
  assert.ok(text.endsWith("}\n") && !text.includes("\r"), "LF, one trailing newline");
  assert.deepEqual(JSON.parse(text), FULL);
  assert.deepEqual(validateManifest(text).manifest, FULL);
  const memoryOnly = validateManifest('{"schema":1,"memory":{"repo":"caveau-harness-v2"}}');
  assert.equal(memoryOnly.ok, true, "a ProofMEM-only manifest carries just memory");
  assert.deepEqual(memoryOnly.fields, ["memory"]);
  assert.equal(validateManifest('{"schema":1,"proofgit":{"host":"127.0.0.1","repo":"BNL/x"}}').ok, true, "an IPv4 host is a bare host");
});

test("manifest: anything that is not one plain value is refused, and the error never repeats it", () => {
  const withBlock = (block, value) => JSON.stringify({ schema: 1, [block]: value });
  const cases = [
    // URLs, user parts, ports, paths, case
    ["URL host", withBlock("proofgit", { host: "https://app.proofgit.com", repo: "BNL/x" }), "https://app.proofgit.com"],
    ["URL repo", withBlock("proofgit", { host: "app.proofgit.com", repo: "https://app.proofgit.com/BNL/x" }), "https://app.proofgit.com/BNL/x"],
    ["userinfo host", withBlock("forge", { host: "token123@git.example.com", repo: "a/b" }), "token123@git.example.com"],
    ["userinfo repo", withBlock("forge", { host: "git.example.com", repo: "user:pw@a/b" }), "user:pw@a/b"],
    ["port", withBlock("forge", { host: "git.example.com:2222", repo: "a/b" }), "git.example.com:2222"],
    ["path in host", withBlock("forge", { host: "git.example.com/a", repo: "a/b" }), "git.example.com/a"],
    ["upper-case host", withBlock("forge", { host: "Git.Example.com", repo: "a/b" }), "Git.Example.com"],
    // wildcards and lists
    ["wildcard repo", withBlock("proofgit", { host: "app.proofgit.com", repo: "BNL/*" }), "BNL/*"],
    ["wildcard alone", withBlock("proofgit", { host: "app.proofgit.com", repo: "*" }), null],
    ["wildcard slug", withBlock("memory", { repo: "*" }), null],
    ["two values, comma", withBlock("proofgit", { host: "app.proofgit.com", repo: "BNL/a,BNL/b" }), "BNL/a,BNL/b"],
    ["two values, space", withBlock("proofgit", { host: "app.proofgit.com", repo: "BNL/a BNL/b" }), "BNL/a BNL/b"],
    ["two values, list", withBlock("proofgit", { host: "app.proofgit.com", repo: ["BNL/a", "BNL/b"] }), null],
    // numeric ids: a JSON number is not a name (a digit-only STRING is; see the next test)
    ["numeric slug", withBlock("memory", { repo: 900991026 }), null],
    ["numeric repo", withBlock("proofgit", { host: "app.proofgit.com", repo: 42 }), null],
    ["digits-only host", withBlock("forge", { host: "900991026", repo: "a/b" }), "900991026"],
    // bad slugs
    ["upper-case slug", withBlock("memory", { repo: "Caveau" }), "Caveau"],
    ["underscore slug", withBlock("memory", { repo: "caveau_harness" }), "caveau_harness"],
    ["leading hyphen", withBlock("memory", { repo: "-caveau" }), "-caveau"],
    ["65 characters", withBlock("memory", { repo: "a".repeat(65) }), "a".repeat(65)],
    ["owner/name as a slug", withBlock("memory", { repo: "bnl/caveau" }), "bnl/caveau"],
    ["token-shaped slug", withBlock("memory", { repo: "0123456789abcdef0123456789abcdef01234567" }), "0123456789abcdef0123456789abcdef01234567"],
    // a credential voids the file wherever it is, an unknown key included
    ["ProofMEM key in an unknown key", JSON.stringify({ schema: 1, token: "cmem_0123456789abcdef0123" }), "cmem_0123456789abcdef0123"],
    ["bearer value in an unknown block key", withBlock("memory", { repo: "caveau", auth: "Bearer abcdefghijkl0123" }), "abcdefghijkl0123"],
    // a known field that is wrong voids the file, unknown keys beside it or not
    ["incomplete block", withBlock("forge", { host: "git.example.com" }), null],
    ["bad known field beside an unknown one", JSON.stringify({ schema: 1, future: 1, memory: { repo: "Bad_Slug" } }), "Bad_Slug"],
    ["block not an object", withBlock("memory", "caveau"), "caveau"],
    ["schema 2", JSON.stringify({ ...FULL, schema: 2 }), null],
    ["oversize", JSON.stringify(FULL).replace("{", `{${" ".repeat(MANIFEST_MAX_BYTES)}`), null],
    ["not JSON", "{ schema: 1", null],
  ];
  for (const [label, raw, secret] of cases) {
    const check = validateManifest(raw);
    assert.equal(check.ok, false, `${label} must be refused`);
    assert.ok(check.errors.length > 0, label);
    if (secret) assert.ok(!check.errors.join(" ").includes(secret), `${label}: the error repeats the value`);
  }
  assert.ok(Buffer.byteLength(JSON.stringify(FULL).replace("{", `{${" ".repeat(MANIFEST_MAX_BYTES)}`)) > MANIFEST_MAX_BYTES);
  const foreign = validateManifest(JSON.stringify({ name: "someone else's file" }));
  assert.equal(foreign.ok, false);
  assert.equal(foreign.foreign, true, "a file without schema is someone else's");
});

test("manifest: unknown keys are ignored and named, never read, and the known fields stay strict", () => {
  const raw = JSON.stringify({
    schema: 1,
    project: "acme-prod",
    namespaces: ["*"],
    memory: { repo: "caveau", aliases: ["old-slug"] },
    proofgit: { host: "app.proofgit.com", repo: "BNL/x", url: "https://elsewhere.example/mcp" },
    future: { pinned_commit: "0123456789abcdef0123456789abcdef01234567" },
  });
  const check = validateManifest(raw);
  assert.equal(check.ok, true, JSON.stringify(check));
  assert.deepEqual(check.fields, ["memory", "proofgit"]);
  assert.deepEqual(check.unknown, ["project", "namespaces", "future", "memory.aliases", "proofgit.url"]);
  assert.deepEqual(check.manifest, { schema: 1, memory: { repo: "caveau" }, proofgit: { host: "app.proofgit.com", repo: "BNL/x" } }, "a reader gets the known fields only");
  assert.ok(check.doc.future, "the whole document stays available for a rewrite");
  assert.equal(validateManifest(JSON.stringify({ schema: 1, anything: true })).ok, true, "no known block at all is still a manifest");
});

test("manifest: a later schema is reported as newer, never read as v1; other schema values are invalid", () => {
  const newer = validateManifest(JSON.stringify({ ...FULL, schema: 2 }));
  assert.equal(newer.ok, false);
  assert.equal(newer.newer, 2);
  assert.match(newer.errors[0], /its schema 2 is newer than this harness, which reads schema 1; upgrade @bluenotelogic\/harness/);
  for (const schema of [0, 1.5, "1", "2", null, -3]) {
    const check = validateManifest(JSON.stringify({ ...FULL, schema }));
    assert.equal(check.ok, false, JSON.stringify(schema));
    assert.equal(check.newer, undefined, `${JSON.stringify(schema)} is not a later schema`);
  }
});

test("manifest plan: a rewrite keeps unknown keys where they are; a later schema is left untouched, visibly", () => {
  const root = tmp("bnl-manifest-");
  const existing = '{\n  "schema": 1,\n  "future": { "x": 1 },\n  "memory": { "repo": "pinned", "aliases": ["a"] }\n}\n';
  const plan = planRepoManifest({ root, existing, computed: computedOf("pinned"), explicit: { memoryRepo: null, proofgit: { host: "app.proofgit.com", repo: "BNL/x" } } });
  assert.deepEqual(JSON.parse(plan.change.after), {
    schema: 1,
    future: { x: 1 },
    memory: { repo: "pinned", aliases: ["a"] },
    proofgit: { host: "app.proofgit.com", repo: "BNL/x" },
  });
  assert.deepEqual(Object.keys(JSON.parse(plan.change.after)), ["schema", "future", "memory", "proofgit"], "existing keys keep their place; a new block goes last");
  assert.match(plan.notices.join("\n"), /keys this harness does not read are kept as they are: future, memory\.aliases/);
  const again = planRepoManifest({ root, existing: plan.change.after, computed: computedOf("pinned"), explicit: { memoryRepo: null, proofgit: { host: "app.proofgit.com", repo: "BNL/x" } } });
  assert.equal(again.change.after, again.change.before, "a rerun writes nothing");

  const later = JSON.stringify({ schema: 2, memory: { repo: "x" }, newthing: {} });
  const skipped = planRepoManifest({ root, existing: later, computed: computedOf("x"), explicit: { memoryRepo: "y", proofgit: null } });
  assert.equal(skipped.change.after, null);
  assert.match(skipped.change.skipped, /is schema 2, newer than this harness \(it reads schema 1\), so it was left untouched and this harness ignores it\. Upgrade @bluenotelogic\/harness/);
});

test("manifest plan: --refresh takes forge from the push remote; without it the recorded forge is kept", () => {
  const root = tmp("bnl-manifest-");
  const existing = renderManifest({ schema: 1, memory: { repo: "pinned" }, forge: { host: "git.example.com", repo: "bnl/old-name" } });
  const remote = { host: "git.example.com", repo: "bnl/new-name", remote: "origin" };
  const kept = planRepoManifest({ root, existing, computed: computedOf("other", remote), explicit: noFlags });
  assert.equal(kept.change.after, existing);
  assert.match(kept.notices.join("\n"), /forge kept as the manifest has it; remote 'origin' points at git\.example\.com bnl\/new-name \(rerun with --refresh/);
  const refreshed = planRepoManifest({ root, existing, computed: computedOf("other", remote), explicit: { ...noFlags, refreshForge: true } });
  assert.deepEqual(JSON.parse(refreshed.change.after), { schema: 1, memory: { repo: "pinned" }, forge: { host: "git.example.com", repo: "bnl/new-name" } }, "only forge changes; the pinned slug stays");
  assert.equal(refreshed.sources.forge, "remote 'origin' (--refresh)");
  assert.match(refreshed.notices.join("\n"), /forge refreshed from remote 'origin' \(it was git\.example\.com bnl\/old-name\)/);
  const noRemote = planRepoManifest({ root, existing, computed: computedOf("other"), explicit: { ...noFlags, refreshForge: true } });
  assert.equal(noRemote.change.after, existing);
  assert.match(noRemote.notices.join("\n"), /--refresh: no push remote points at a forge, so forge was kept/);
});

test("manifest: digit-only names are names (owner decision): a slug, an owner and a repository name of digits", () => {
  for (const doc of [
    { schema: 1, memory: { repo: "900991026" } },
    { schema: 1, memory: { repo: "2048" } },
    { schema: 1, forge: { host: "git.example.com", repo: "12/34" } },
    { schema: 1, proofgit: { host: "app.proofgit.com", repo: "2048/2048" } },
  ]) {
    const check = validateManifest(JSON.stringify(doc));
    assert.equal(check.ok, true, `${JSON.stringify(doc)}: ${JSON.stringify(check.errors)}`);
  }
  const plan = planRepoManifest({
    root: tmp("bnl-digits-"),
    existing: null,
    computed: { memory: { slug: "x", source: "common-dir" }, forge: null },
    explicit: { memoryRepo: "900991026", proofgit: { host: "app.proofgit.com", repo: "12/34" } },
  });
  assert.deepEqual(JSON.parse(plan.change.after), { schema: 1, memory: { repo: "900991026" }, proofgit: { host: "app.proofgit.com", repo: "12/34" } });
});

// --- The memory slug -------------------------------------------------------------------------------

test("slug: CAVEAU_REPO, then the manifest, then the git common dir, then the folder name", () => {
  const iso = isolation();
  const repo = makeRepo(iso, "alpha");
  const sub = join(repo, "src", "deep");
  mkdirSync(sub, { recursive: true });
  const manifest = { schema: 1, memory: { repo: "pinned-slug" } };
  assert.deepEqual(resolveMemorySlug(sub, manifest, { CAVEAU_REPO: "from-env" }), { slug: "from-env", source: "env" });
  assert.deepEqual(resolveMemorySlug(sub, manifest, {}), { slug: "pinned-slug", source: "manifest" });
  assert.deepEqual(resolveMemorySlug(sub, null, {}), { slug: "alpha", source: "common-dir" });
  assert.deepEqual(resolveMemorySlug(sub, manifest, { CAVEAU_REPO: "not/a-slug" }), { slug: "pinned-slug", source: "manifest" }, "an invalid CAVEAU_REPO is ignored, as the hooks ignore it");
  const outside = join(iso.root, "plain-folder");
  mkdirSync(outside);
  assert.deepEqual(resolveMemorySlug(outside, null, {}), { slug: "plain-folder", source: "folder" });
  assert.equal(findRepoRoot(sub), repo);
  assert.equal(findRepoRoot(outside), null);
});

test("slug: the mirror agrees with the vendored hooks' repoSlug, worktrees and gitdir files included", () => {
  const iso = isolation();
  const main = makeRepo(iso, "main-checkout");
  const nested = join(main, "packages", "x");
  mkdirSync(nested, { recursive: true });
  const worktree = join(iso.root, "a-worktree");
  git(iso, main, "worktree", "add", "-q", worktree, "-b", "feature");
  const gitdirFile = join(iso.root, "odd");
  mkdirSync(gitdirFile);
  writeFileSync(join(gitdirFile, ".git"), "not a gitdir line\n");
  const outside = join(iso.root, "loose");
  mkdirSync(outside);
  for (const dir of [main, nested, worktree, gitdirFile, outside]) {
    for (const env of [{}, { CAVEAU_REPO: "override" }, { CAVEAU_REPO: "bad slug" }]) {
      assert.equal(hookRepoSlug(dir, env)?.slug ?? "", vendoredRepoSlug(dir, env), `${dir} ${JSON.stringify(env)}`);
    }
  }
  assert.deepEqual(hookRepoSlug(worktree, {}), { slug: "main-checkout", source: "common-dir" }, "a worktree shares its repository's slug");
  assert.deepEqual(freshCloneSlug(join(main, "inner-clone"), {}), { slug: "inner-clone", source: "common-dir" }, "a pending clone never borrows a parent's .git");
});

test("slug: one repository cloned under two folder names plus a worktree resolves one slug through its manifest", () => {
  const iso = isolation();
  const first = makeRepo(iso, "caveau-mem");
  mkdirSync(join(first, ".agents"));
  writeFileSync(manifestPath(first), renderManifest({ schema: 1, memory: { repo: "caveau-mem" } }));
  git(iso, first, "add", ".agents/repo.json");
  git(iso, first, "commit", "-q", "-m", "manifest");
  const second = join(iso.root, "caveau-mem-copy");
  git(iso, iso.root, "clone", "-q", first, second);
  const worktree = join(iso.root, "wt-elsewhere");
  git(iso, second, "worktree", "add", "-q", worktree, "-b", "topic");

  const resolved = [first, second, worktree].map((dir) => {
    const read = validateManifest(readFileSync(manifestPath(findRepoRoot(dir)), "utf8"));
    assert.equal(read.ok, true);
    return resolveMemorySlug(dir, read.manifest, {});
  });
  for (const r of resolved) assert.deepEqual(r, { slug: "caveau-mem", source: "manifest" });
  // Without the manifest the two clones disagree, which is why it exists.
  assert.deepEqual([first, second, worktree].map((d) => hookRepoSlug(d, {}).slug), ["caveau-mem", "caveau-mem-copy", "caveau-mem-copy"]);

  // And connect in the second clone keeps the committed slug rather than writing its folder name.
  const plan = planConnect(input(iso, second), deps(iso));
  assert.equal(plan.manifest.manifest.memory.repo, "caveau-mem");
  assert.match(plan.notices.join("\n"), /memory\.repo kept as the manifest has it; the hooks compute caveau-mem-copy/);
});

// --- The manifest: planning --------------------------------------------------------------------------

const computedOf = (slug, forge = null) => ({ memory: slug ? { slug, source: "common-dir" } : null, forge });
const noFlags = { memoryRepo: null, proofgit: null };

test("manifest plan: a fresh file, then nothing on a rerun, a CRLF checkout or a reformatted copy", () => {
  const root = tmp("bnl-manifest-");
  const forge = { host: "git.bluenotelogic.com", repo: "bnl/caveau-mem", remote: "origin" };
  const proofgit = { host: "app.proofgit.com", repo: "BNL/caveau-mem" };
  const first = planRepoManifest({ root, existing: null, computed: computedOf("caveau-mem", forge), explicit: { memoryRepo: null, proofgit } });
  assert.equal(first.change.before, null);
  assert.deepEqual(JSON.parse(first.change.after), { schema: 1, memory: { repo: "caveau-mem" }, forge: { host: forge.host, repo: forge.repo }, proofgit });
  assert.deepEqual(first.sources, { memory: "the hooks' slug, from the git common dir", forge: "remote 'origin'", proofgit: "--proofgit-repo" });
  apply([first.change], false);
  const onDisk = readFileSync(manifestPath(root), "utf8");
  for (const existing of [onDisk, onDisk.replace(/\n/g, "\r\n"), JSON.stringify(JSON.parse(onDisk))]) {
    const again = planRepoManifest({ root, existing, computed: computedOf("caveau-mem", forge), explicit: { memoryRepo: null, proofgit } });
    assert.equal(again.change.after, again.change.before, "the same content is no write, whatever its line endings or layout");
  }
  const withoutFlag = planRepoManifest({ root, existing: onDisk, computed: computedOf("caveau-mem", forge), explicit: noFlags });
  assert.equal(withoutFlag.change.after, withoutFlag.change.before, "a rerun without --proofgit-repo keeps the twin");
});

test("manifest plan: a pinned value survives; only a flag changes it; the twin is never guessed", () => {
  const root = tmp("bnl-manifest-");
  const pinned = renderManifest({ schema: 1, memory: { repo: "caveau-harness-v2" }, forge: { host: "git.bluenotelogic.com", repo: "bnl/caveau-harness" } });
  const remote = { host: "git.bluenotelogic.com", repo: "bnl/renamed", remote: "origin" };
  const kept = planRepoManifest({ root, existing: pinned, computed: computedOf("caveau-harness", remote), explicit: noFlags });
  assert.equal(kept.change.after, pinned, "the hand pin and the recorded forge survive");
  assert.match(kept.notices.join("\n"), /memory\.repo kept as the manifest has it; the hooks compute caveau-harness/);
  assert.match(kept.notices.join("\n"), /forge kept as the manifest has it; remote 'origin' points at git\.bluenotelogic\.com bnl\/renamed/);
  assert.equal(kept.manifest.proofgit, undefined, "no ProofGit twin without --proofgit-repo");

  const flagged = planRepoManifest({ root, existing: pinned, computed: computedOf("caveau-harness", remote), explicit: { memoryRepo: "caveau-harness", proofgit: { host: "app.proofgit.com", repo: "BNL/caveau-harness" } } });
  assert.equal(JSON.parse(flagged.change.after).memory.repo, "caveau-harness");
  assert.equal(JSON.parse(flagged.change.after).proofgit.repo, "BNL/caveau-harness", "stored exactly as given");
  assert.match(flagged.notices.join("\n"), /memory\.repo changed by --memory-repo \(it was caveau-harness-v2\)/);

  assert.throws(() => planRepoManifest({ root, existing: null, computed: computedOf("x"), explicit: { memoryRepo: "Not_A_Slug", proofgit: null } }), /--memory-repo/);
  assert.throws(() => planRepoManifest({ root, existing: null, computed: computedOf("x"), explicit: { memoryRepo: null, proofgit: { host: "app.proofgit.com", repo: "BNL/a,BNL/b" } } }), /--proofgit-repo/);
});

test("manifest plan: someone else's file, or an invalid one, is left byte for byte and reported", () => {
  const root = tmp("bnl-manifest-");
  mkdirSync(join(root, ".agents"));
  for (const [existing, why] of [
    ['{"name":"another tool"}\n', /is not a bnl-harness repo manifest/],
    ['{"schema":1,"memory":{"repo":"Bad_Slug"}}\n', /is not a valid repo manifest/],
    ["{ not json", /is not a valid repo manifest/],
  ]) {
    writeFileSync(manifestPath(root), existing);
    const plan = planRepoManifest({ root, existing, computed: computedOf("caveau-mem"), explicit: { memoryRepo: "caveau-mem", proofgit: null } });
    assert.equal(plan.change.after, null);
    assert.match(plan.change.skipped, why);
    assert.match(plan.change.skipped, /left untouched/);
    apply([plan.change], false);
    assert.equal(readFileSync(manifestPath(root), "utf8"), existing);
  }
});

test("manifest plan: a slug the manifest cannot hold is left out and said; nothing at all writes nothing", () => {
  const root = tmp("bnl-manifest-");
  const plan = planRepoManifest({ root, existing: null, computed: { memory: { slug: "My_Repo", source: "folder" }, forge: null }, explicit: { memoryRepo: null, proofgit: { host: "app.proofgit.com", repo: "BNL/x" } } });
  assert.equal(JSON.parse(plan.change.after).memory, undefined);
  assert.match(plan.notices.join("\n"), /no memory block: the hooks use My_Repo .* they keep using it\. Pass --memory-repo <slug>/);
  const nothing = planRepoManifest({ root, existing: null, computed: { memory: { slug: "My_Repo", source: "folder" }, forge: null }, explicit: noFlags });
  assert.equal(nothing.change, null);
  assert.match(nothing.notices.join("\n"), /nothing to record/);
});

// --- Remotes and --clone -----------------------------------------------------------------------------

test("remotes: ssh://, scp-like and https forms give a bare host and owner/name in the remote's own case", () => {
  const cases = [
    [FORGE_SSH, { host: "git.bluenotelogic.com", repo: "bnl/caveau-mem" }],
    ["git@git.bluenotelogic.com:bnl/caveau-mem.git", { host: "git.bluenotelogic.com", repo: "bnl/caveau-mem" }],
    ["GIT.Example.COM:Owner/Name", { host: "git.example.com", repo: "Owner/Name" }],
    [`${PG}/BNL/caveau-mem`, { host: "app.proofgit.com", repo: "BNL/caveau-mem" }],
    ["https://user:s3cret-token@git.example.com/Owner/Name.git/", { host: "git.example.com", repo: "Owner/Name" }],
    ["git://git.example.com/o/n.git", { host: "git.example.com", repo: "o/n" }],
  ];
  for (const [url, want] of cases) {
    const got = parseRemoteUrl(url);
    assert.deepEqual(got, want, url);
    assert.ok(!JSON.stringify(got).includes("s3cret"), "a user part never survives");
  }
  for (const url of ["C:/work/repo", "C:\\work\\repo", "/srv/git/x.git", "../sibling", "file:///srv/x.git", "https://gitlab.example.com/group/sub/name.git", "ext::sh -c id", "", "https://[::1]/a/b"]) {
    assert.equal(parseRemoteUrl(url), null, url);
  }
});

test("remotes: the forge is the push remote that is neither GitHub nor ProofGit, preferring the branch's own, then origin", () => {
  const remotes = [
    { name: "github", url: "https://github.com/bluenotelogic/caveau-mem.git" },
    { name: "mirror", url: "git@ssh.github.com:bluenotelogic/caveau-mem.git" },
    { name: "twin", url: `${PG}/BNL/caveau-mem.git` },
    { name: "aaa", url: "ssh://git@other.example.com/x/y.git" },
    { name: "origin", url: FORGE_SSH },
  ];
  const exclude = ["app.proofgit.com"];
  assert.deepEqual(pickForgeRemote(remotes, [], exclude), { host: "git.bluenotelogic.com", repo: "bnl/caveau-mem", remote: "origin", others: ["aaa"] });
  assert.equal(pickForgeRemote(remotes, ["aaa"], exclude).remote, "aaa", "the branch's push remote wins");
  assert.equal(pickForgeRemote(remotes.slice(0, 3), [], exclude), null, "GitHub and ProofGit alone give no forge");
  assert.equal(pickForgeRemote([remotes[3]], [], exclude).remote, "aaa");

  const iso = isolation();
  const repo = makeRepo(iso, "remotes", { github: "https://github.com/o/n.git", origin: FORGE_SSH });
  git(iso, repo, "remote", "set-url", "--push", "origin", "ssh://git@git.bluenotelogic.com:2222/bnl/push-target.git");
  const read = readRemotes(repo, gitRunner(iso));
  assert.deepEqual(read.remotes.map((r) => r.name).sort(), ["github", "origin"]);
  assert.equal(pickForgeRemote(read.remotes, read.preferred, exclude).repo, "bnl/push-target", "the PUSH url is the one that counts");
});

test("--clone: a full ssh, scp-like or https URL is accepted; the short form, a credential, a local path or a command transport never", () => {
  assert.deepEqual(parseCloneSource(FORGE_SSH), { url: FORGE_SSH, name: "caveau-mem" });
  assert.deepEqual(parseCloneSource("git@git.bluenotelogic.com:bnl/caveau-mem.git").name, "caveau-mem");
  assert.deepEqual(parseCloneSource("https://git.example.com/o/n.git"), { url: "https://git.example.com/o/n.git", name: "n" });
  assert.deepEqual(parseCloneSource("http://127.0.0.1:3000/o/n.git").name, "n", "plain http only on this machine");
  for (const short of ["BNL/caveau-mem", "bnl/caveau-mem.git", "o/n"]) {
    assert.throws(
      () => parseCloneSource(short),
      /--clone wants the repository's full clone URL from its own forge, such as ssh:\/\/git@<forge>\/<owner>\/<name>\.git or https:\/\/<forge>\/<owner>\/<name>\.git; the owner\/name short form is not supported/,
      short
    );
  }
  for (const [raw, why] of [
    ["https://user:s3cret-token@git.example.com/o/n.git", /must not carry a user name, password or token/],
    ["https://s3cret-token@git.example.com/o/n.git", /must not carry a user name, password or token/],
    ["ssh://git:s3cret-token@git.example.com/o/n.git", /must not carry a password/],
    ["git:s3cret-token@git.example.com:o/n.git", /never a password/],
    ["http://git.example.com/o/n.git", /must be https/],
    ["https://git.example.com/o/n.git?token=s3cret-token", /no \?query/],
    ["file:///srv/o/n.git", /wants the repository.s full clone URL/],
    ["ext::sh -c id", /wants the repository.s full clone URL/],
    ["C:\\work\\repo", /not a local path/],
    ["../repo", /not a local path/],
    ["--upload-pack=touch /tmp/x", /wants the repository.s full clone URL/],
  ]) {
    assert.throws(() => parseCloneSource(raw), (e) => why.test(e.message) && !e.message.includes("s3cret"), raw);
  }
  assert.deepEqual(cloneArgs({ url: FORGE_SSH, name: "caveau-mem" }, "C:/t/caveau-mem"), ["clone", "--", FORGE_SSH, "C:/t/caveau-mem"], "-- ends the options");
});

// --- Duplicates by address ---------------------------------------------------------------------------

test("duplicates: a ProofGit server under another name is found by address in JSON and TOML configs", () => {
  assert.ok(sameMcpUrl(`${MCP_URL}/`, MCP_URL) && sameMcpUrl("https://APP.proofgit.com:443/api/v1/bnlgit/mcp", MCP_URL));
  assert.ok(!sameMcpUrl("https://app.proofgit.com/api/v1/repos/BNL/x/bnlgit/mcp", MCP_URL), "a per-repository endpoint is another server");
  const servers = {
    "proofgit-fleet": { type: "http", url: MCP_URL },
    proofgit: PROOFGIT_TOKEN_ENTRY,
    tokenless: { type: "http", url: `${MCP_URL}/` },
    query: { type: "http", url: `${MCP_URL}?token=abc` },
    other: { type: "http", url: "https://proofmem.com/mcp", headers: { Authorization: "Bearer x" } },
    stdio: { type: "stdio", command: "node" },
  };
  assert.deepEqual(sameUrlEntries(servers, MCP_URL), [
    { name: "proofgit", credential: true },
    { name: "tokenless", credential: false },
    { name: "query", credential: true },
  ]);
  const toml =
    CODEX_TOKEN_TABLE +
    `\n[mcp_servers."quoted name"]\nurl = '${MCP_URL}'\n[mcp_servers."quoted name".http_headers]\nX = "y"\n` +
    `\n[mcp_servers]\ninline = { url = "${MCP_URL}", bearer_token_env_var = "INLINE_TOKEN" }\n` +
    `\n[mcp_servers.plain]\nurl = "${MCP_URL}"\n` +
    `\n[[profiles]]\nurl = "${MCP_URL}"\n` +
    `\n${PROOFGIT_CODEX_BLOCK.start}\n[mcp_servers.proofgit-fleet]\nurl = "${MCP_URL}"\n${PROOFGIT_CODEX_BLOCK.end}\n`;
  assert.deepEqual(codexSameUrlEntries(toml, MCP_URL), [
    { name: "proofgit", credential: true, envVar: "PROOFGIT_CODEX_TOKEN" },
    { name: "quoted name", credential: true },
    { name: "inline", credential: true, envVar: "INLINE_TOKEN" },
    { name: "plain", credential: false },
  ]);
  assert.deepEqual(claudeServers(userConfig({ proofgit: PROOFGIT_TOKEN_ENTRY }), "C:/x").user.proofgit, PROOFGIT_TOKEN_ENTRY);
  assert.ok(hasTokenShape("Authorization: Bearer abcdefgh1234") && hasTokenShape("cmem_0123456789abcdef0123") && !hasTokenShape(MCP_URL));
  assert.equal(
    redactTokenShapes(`a cmem_0123456789abcdef0123 b 0123456789abcdef0123456789abcdef01234567 "Bearer abcdefgh1234" ${MCP_URL}`),
    `a <redacted> b <redacted> "Bearer <redacted>" ${MCP_URL}`
  );
  assert.equal(hasTokenShape("x"), false, "the global patterns keep no state between calls");
  assert.equal(hasTokenShape("cmem_0123456789abcdef0123"), true);
  assert.equal(hasTokenShape("cmem_0123456789abcdef0123"), true);
});

test("duplicates: a token-based ProofGit under another name gets no tokenless twin, only the steps to move", () => {
  const iso = isolation();
  const repo = makeRepo(iso, "dup-repo");
  mkdirSync(iso.env.CLAUDE_CONFIG_DIR, { recursive: true });
  writeFileSync(iso.paths.claudeUserConfig, userConfig({ proofgit: PROOFGIT_TOKEN_ENTRY }));
  mkdirSync(iso.env.CODEX_HOME, { recursive: true });
  writeFileSync(iso.paths.codexConfig, CODEX_TOKEN_TABLE);
  mkdirSync(iso.env.COPILOT_HOME, { recursive: true });
  writeFileSync(iso.paths.copilotConfig, JSON.stringify({ mcpServers: { proofgit: { type: "http", url: MCP_URL, headers: { Authorization: "token x" } } } }));

  const plan = planConnect(input(iso, repo, { codex: true, copilot: true }), deps(iso));
  assert.equal(plan.claude.action, "leave", "no second ProofGit server for Claude Code");
  assert.ok(!plan.changes.some((c) => c.path === iso.paths.codexConfig), "no Codex block beside the token table");
  assert.ok(!plan.changes.some((c) => c.path === iso.paths.copilotConfig), "no Copilot entry beside the token entry");
  assert.equal(plan.codexServer, false);
  assert.equal(plan.copilotServer, false);
  assert.deepEqual(plan.duplicates.map((d) => d.name), ["proofgit", "proofgit", "proofgit"]);
  const steps = plan.steps.join("\n");
  for (const line of [
    `1. claude mcp add --scope user --transport http proofgit-fleet ${MCP_URL}`,
    "2. claude mcp login proofgit-fleet",
    "claude mcp remove proofgit --scope user",
    "codex mcp login proofgit-fleet",
    "codex mcp remove proofgit   (then unset PROOFGIT_CODEX_TOKEN",
    "rerun with --replace-existing",
  ]) {
    assert.ok(steps.includes(line), `steps lack: ${line}\n${steps}`);
  }
  assert.ok(steps.indexOf("claude mcp add") < steps.indexOf("claude mcp remove"), "add and sign in first, remove after");
});

test("duplicates: --replace-existing swaps them in the files this CLI owns and prints the rest", () => {
  const iso = isolation();
  const repo = makeRepo(iso, "replace-repo");
  mkdirSync(iso.env.CLAUDE_CONFIG_DIR, { recursive: true });
  writeFileSync(iso.paths.claudeUserConfig, userConfig({ proofgit: PROOFGIT_TOKEN_ENTRY }));
  mkdirSync(iso.env.CODEX_HOME, { recursive: true });
  writeFileSync(iso.paths.codexConfig, CODEX_TOKEN_TABLE);
  mkdirSync(iso.env.COPILOT_HOME, { recursive: true });
  const copilotBefore = JSON.stringify({ mcpServers: { proofgit: { type: "http", url: MCP_URL, headers: { Authorization: "token x" } }, keep: { type: "http", url: "https://other.example/mcp" } } });
  writeFileSync(iso.paths.copilotConfig, copilotBefore);
  writeFileSync(join(repo, ".mcp.json"), JSON.stringify({ mcpServers: { "pg-old": { type: "http", url: MCP_URL, headers: { Authorization: "token y" } } } }));

  const plan = planConnect(input(iso, repo, { codex: true, copilot: true, project: true, replaceExisting: true }), deps(iso));
  const copilot = plan.changes.find((c) => c.path === iso.paths.copilotConfig);
  assert.equal(copilot.before, copilotBefore, "the change shows what is on disk now");
  assert.deepEqual(Object.keys(JSON.parse(copilot.after).mcpServers).sort(), ["keep", "proofgit-fleet"], "theirs removed, ours added, others kept");
  const project = plan.changes.find((c) => c.path === join(repo, ".mcp.json"));
  assert.deepEqual(Object.keys(JSON.parse(project.after).mcpServers), ["proofgit-fleet"]);
  const codex = plan.changes.find((c) => c.path === iso.paths.codexConfig);
  assert.ok(codex.after.startsWith(CODEX_TOKEN_TABLE), "the unowned Codex table is not edited");
  assert.ok(codex.after.includes(PROOFGIT_CODEX_BLOCK.start));
  assert.match(plan.steps.join("\n"), /codex mcp remove proofgit/);
  assert.equal(plan.claude.action, "project", "--project: .mcp.json, not user scope");

  const userScope = planConnect(input(iso, repo, { replaceExisting: true }), deps(iso));
  assert.equal(userScope.claude.action, "add", "--replace-existing adds the tokenless one");
  assert.match(userScope.steps.join("\n"), /once 'proofgit-fleet' is signed in .*\n\s+claude mcp remove proofgit --scope user/);
});

test("duplicates: an agent this run does not configure is reported, never touched", () => {
  const iso = isolation();
  const repo = makeRepo(iso, "report-repo");
  mkdirSync(iso.env.CODEX_HOME, { recursive: true });
  writeFileSync(iso.paths.codexConfig, CODEX_TOKEN_TABLE);
  const plan = planConnect(input(iso, repo), deps(iso));
  assert.match(plan.notices.join("\n"), /Codex .* has ProofGit as 'proofgit', with a credential: rerun connect --codex/);
  assert.ok(!plan.changes.some((c) => c.path === iso.paths.codexConfig));
});

// --- Claude Code: the runner, the user scope, the skills ---------------------------------------------

test("Claude Code: the server is added by `claude mcp add --scope user`, run once, only when it is missing", () => {
  assert.deepEqual(claudeMcpAddArgs("proofgit-fleet", MCP_URL), ["mcp", "add", "--scope", "user", "--transport", "http", "proofgit-fleet", MCP_URL]);
  const calls = [];
  const fake = (args) => {
    calls.push(args);
    return { status: 0, stdout: "Added", stderr: "" };
  };
  const iso = isolation();
  const repo = makeRepo(iso, "claude-repo");
  const plan = planConnect(input(iso, repo), deps(iso));
  assert.equal(plan.claude.action, "add");
  assert.deepEqual(applyClaude(plan.claude, fake), { state: "added" });
  assert.deepEqual(calls, [["mcp", "add", "--scope", "user", "--transport", "http", "proofgit-fleet", MCP_URL]]);
  assert.ok(!existsSync(iso.paths.claudeUserConfig), "connect itself never writes Claude Code's config");

  mkdirSync(iso.env.CLAUDE_CONFIG_DIR, { recursive: true });
  writeFileSync(iso.paths.claudeUserConfig, userConfig({ "proofgit-fleet": { type: "http", url: MCP_URL } }));
  const again = planConnect(input(iso, repo), deps(iso));
  assert.equal(again.claude.action, "same");
  assert.deepEqual(applyClaude(again.claude, fake), { state: "none" });
  writeFileSync(iso.paths.claudeUserConfig, userConfig({ "proofgit-fleet": { ...PROOFGIT_TOKEN_ENTRY } }));
  assert.equal(planConnect(input(iso, repo), deps(iso)).claude.action, "leave", "a same-named entry with a credential is not ours to replace");
  assert.equal(planConnect(input(iso, repo, { project: true }), deps(iso)).claude.action, "project");
  assert.equal(calls.length, 1, "nothing ran for same, leave or project");

  assert.deepEqual(applyClaude(plan.claude, null), { state: "pending" }, "no claude on PATH: the command is printed instead");
  const failed = applyClaude(plan.claude, () => ({ status: 1, stdout: "", stderr: "boom\nAuthorization: Bearer abcdefghijkl" }));
  assert.equal(failed.state, "failed");
  assert.ok(!failed.detail.includes("abcdefghijkl"), "a failure never echoes a credential");
});

test("Claude Code: the real runner finds the first claude on PATH and runs it with exactly those arguments", () => {
  const iso = isolation();
  const env = childEnv(iso);
  const bin = findClaude(env);
  assert.ok(bin && resolve(bin).startsWith(resolve(iso.bin)), `found ${bin}`);
  const r = claudeRunnerFor(bin, env)(claudeMcpAddArgs("proofgit-fleet", MCP_URL));
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(claudeCalls(iso), [["mcp", "add", "--scope", "user", "--transport", "http", "proofgit-fleet", MCP_URL]]);
  assert.deepEqual(JSON.parse(readFileSync(iso.paths.claudeUserConfig, "utf8")).mcpServers["proofgit-fleet"], { type: "http", url: MCP_URL });
  assert.equal(findClaude({ PATH: join(iso.root, "nowhere"), PATHEXT: ".EXE;.CMD" }), null);
  if (process.platform === "win32") {
    const refused = claudeRunnerFor(bin, env)(["mcp", "add", "x", "https://a.example/mcp?x=1&calc"]);
    assert.notEqual(refused.status, 0, "an argument cmd.exe would read is never passed through it");
    assert.equal(claudeCalls(iso).length, 1);
  }
});

/** A plugin as Claude Code installs it: settings.json enables it, installed_plugins.json says where it is. */
function fakePlugin(configDir, { key = "caveau-harness@caveau-harness", enabled = true, skills = ["proofgit-search"], registry = true, skillsField = null } = {}) {
  const [plugin, marketplace] = key.split("@");
  const root = registry ? join(dirname(configDir), "marketplace-src", plugin) : join(configDir, "plugins", "cache", marketplace, plugin, "0.2.13");
  const skillsDir = join(root, skillsField ?? "skills");
  for (const s of skills) {
    mkdirSync(join(skillsDir, s), { recursive: true });
    writeFileSync(join(skillsDir, s, "SKILL.md"), `---\nname: ${s}\n---\n`);
  }
  mkdirSync(join(root, ".claude-plugin"), { recursive: true });
  writeFileSync(join(root, ".claude-plugin", "plugin.json"), JSON.stringify({ name: plugin, ...(skillsField ? { skills: `./${skillsField}` } : {}) }));
  mkdirSync(join(configDir, "plugins"), { recursive: true });
  writeFileSync(join(configDir, "settings.json"), JSON.stringify({ enabledPlugins: { [key]: enabled } }));
  if (registry) {
    writeFileSync(join(configDir, "plugins", "installed_plugins.json"), JSON.stringify({ version: 2, plugins: { [key]: [{ scope: "user", installPath: root, version: "0.2.13" }] } }));
  }
}

test("Claude Code skills: one an enabled plugin already ships is not installed again", () => {
  for (const variant of [{}, { registry: false }, { skillsField: "playbooks", registry: true }]) {
    const iso = isolation();
    fakePlugin(iso.paths.claudeConfigDir, { ...variant, skills: ["proofgit-search", "proofmem-memory"] });
    const shipped = pluginShippedSkills(iso.paths.claudeConfigDir, PRODUCT_SKILLS);
    assert.deepEqual([...shipped.keys()].sort(), ["proofgit-search", "proofmem-memory"], JSON.stringify(variant));
    const repo = makeRepo(iso, "skills-repo");
    const plan = planConnect(input(iso, repo), deps(iso));
    const installed = new Set(plan.changes.filter((c) => c.path.startsWith(iso.paths.claudeSkills + sep)).map((c) => c.path.slice(iso.paths.claudeSkills.length + 1).split(/[\\/]/)[0]));
    assert.deepEqual([...installed], ["proofgit-steward", "proofgit-workflow"], "only the skills no plugin ships");
  }
  const iso = isolation();
  fakePlugin(iso.paths.claudeConfigDir, { enabled: false });
  assert.equal(pluginShippedSkills(iso.paths.claudeConfigDir, PRODUCT_SKILLS).size, 0, "a disabled plugin ships nothing");
  const repo = makeRepo(iso, "skills-repo");
  // Claude Code here has ProofMEM (in the repository's .mcp.json, where `init` puts it), so it gets all three.
  writeFileSync(join(repo, ".mcp.json"), JSON.stringify({ mcpServers: { proofmem: { type: "http", url: "https://proofmem.com/mcp" } } }));
  const plan = planConnect(input(iso, repo), deps(iso));
  for (const skill of PRODUCT_SKILLS) {
    assert.ok(plan.changes.some((c) => c.path === join(iso.paths.claudeSkills, skill, SKILL_MARKER)), skill);
  }
  assert.ok(!plan.changes.some((c) => c.path.startsWith(join(iso.home, ".agents"))), "Claude Code's skills never go to ~/.agents/skills");
});

// --- Skills per agent: what is configured decides (owner decision 3) ------------------------------------

const PROOFMEM_ENTRY = { type: "http", url: "https://proofmem.com/mcp" };
// The operator plane counts by its server name only: this host is deliberately not a BNL one.
const OPERATOR_ENTRY = { type: "http", url: "https://operator.example.invalid/mcp" };
const MEMORY_STATES = {
  none: { servers: {}, skills: ["proofgit-search", "proofgit-steward", "proofgit-workflow"], variant: "proofmem" },
  proofmem: { servers: { proofmem: PROOFMEM_ENTRY }, skills: ["proofmem-memory", "proofgit-search", "proofgit-steward", "proofgit-workflow"], variant: "proofmem" },
  operator: { servers: { "bnl-memory-http": OPERATOR_ENTRY }, skills: ["proofgit-search", "proofgit-steward", "proofgit-workflow"], variant: "neutral" },
  both: { servers: { proofmem: PROOFMEM_ENTRY, "bnl-memory-http": OPERATOR_ENTRY }, skills: ["proofmem-memory", "proofgit-search", "proofgit-steward", "proofgit-workflow"], variant: "neutral" },
};

/** Give one agent exactly these MCP servers, in that agent's own config format. */
function giveServers(iso, agent, servers) {
  if (agent === "Claude Code") {
    mkdirSync(iso.env.CLAUDE_CONFIG_DIR, { recursive: true });
    writeFileSync(iso.paths.claudeUserConfig, userConfig(servers));
  } else if (agent === "Codex") {
    mkdirSync(iso.env.CODEX_HOME, { recursive: true });
    const toml = Object.entries(servers).map(([name, s]) => `[mcp_servers.${name.replace(/-/g, "_")}]\nurl = "${s.url}"\n`).join("\n");
    writeFileSync(iso.paths.codexConfig, toml);
  } else {
    mkdirSync(iso.env.COPILOT_HOME, { recursive: true });
    writeFileSync(iso.paths.copilotConfig, JSON.stringify({ mcpServers: servers }));
  }
}

const skillsRootOf = (iso, agent) => ({ "Claude Code": iso.paths.claudeSkills, Codex: iso.paths.codexSkills, Copilot: iso.paths.copilotSkills })[agent];

test("skills per agent: every memory state for Claude Code, Codex and Copilot, and --variant changes the form only", () => {
  for (const agent of ["Claude Code", "Codex", "Copilot"]) {
    for (const [state, want] of Object.entries(MEMORY_STATES)) {
      for (const variant of [null, "operator"]) {
        const iso = isolation();
        const repo = makeRepo(iso, `skills-${state}`);
        giveServers(iso, agent, want.servers);
        const plan = planConnect(input(iso, repo, { codex: agent === "Codex", copilot: agent === "Copilot", variant }), deps(iso));
        const label = `${agent}, ${state}, --variant ${variant}`;
        const mine = plan.skills.find((s) => s.agent === agent);
        assert.deepEqual(mine.install, want.skills, label);
        assert.equal(mine.variant, variant ?? want.variant, label);
        const root = skillsRootOf(iso, agent);
        for (const skill of want.skills) {
          const marker = plan.changes.find((c) => c.path === join(root, skill, SKILL_MARKER));
          assert.equal(JSON.parse(marker.after).variant, variant ?? want.variant, `${label}: ${skill}'s marker`);
        }
        assert.equal(plan.changes.some((c) => c.path.startsWith(join(root, "proofmem-memory") + sep)), want.skills.includes("proofmem-memory"), `${label}: proofmem-memory`);
        if (agent !== "Claude Code") {
          const claude = plan.skills.find((s) => s.agent === "Claude Code");
          assert.deepEqual(claude.install, MEMORY_STATES.none.skills, `${label}: another agent's memory does not change Claude Code's skills`);
        }
      }
    }
  }
});

test("skills per agent: the memory rule reads names and the configured ProofMEM endpoint, never a BNL host", () => {
  const url = "https://proofmem.com/mcp";
  assert.deepEqual(agentMemory([{ name: "ProofMEM", url: "https://elsewhere.example/x" }], url), { proofmem: true, operator: false }, "by name, any case");
  assert.deepEqual(agentMemory([{ name: "my-memory", url: `${url}/` }], url), { proofmem: true, operator: false }, "a renamed server at the ProofMEM endpoint");
  assert.deepEqual(agentMemory([{ name: "bnl_memory_http", url: "https://x.example/mcp" }], url), { proofmem: false, operator: true }, "the underscore spelling");
  assert.deepEqual(agentMemory([{ name: "ops", url: "https://ai.bluenotelogic.com/api/mcp" }], url), { proofmem: false, operator: false }, "a BNL host under another name does not count");
  assert.deepEqual(agentMemory([{ name: "x", url: "https://self-hosted.example/mcp" }], "https://self-hosted.example/mcp"), { proofmem: true, operator: false }, "--url's endpoint");
  assert.deepEqual(agentSkills({ proofmem: false, operator: true }, null), { skills: ["proofgit-search", "proofgit-steward", "proofgit-workflow"], variant: "neutral" });
  assert.deepEqual(agentSkills({ proofmem: true, operator: false }, "neutral").variant, "neutral", "--variant wins");

  const iso = isolation();
  const repo = makeRepo(iso, "init-mcp");
  writeFileSync(join(repo, ".mcp.json"), JSON.stringify({ mcpServers: { proofmem: PROOFMEM_ENTRY } }));
  assert.ok(planConnect(input(iso, repo), deps(iso)).skills[0].install.includes("proofmem-memory"), "Claude Code reads the repository's .mcp.json too");
});

test("skills per agent through the CLI: each skills folder holds what that agent's memory calls for, and the doctor agrees", async () => {
  const iso = isolation();
  const repo = makeRepo(iso, "skills-cli");
  giveServers(iso, "Codex", MEMORY_STATES.proofmem.servers);
  giveServers(iso, "Copilot", MEMORY_STATES.both.servers);
  const r = await runCli(iso, ["connect", "--codex", "--copilot", "--dir", repo]);
  assert.equal(r.code, 0, r.stderr);
  const variantOf = (root, skill) => JSON.parse(readFileSync(join(root, skill, SKILL_MARKER), "utf8")).variant;
  assert.deepEqual(readdirSync(iso.paths.claudeSkills).sort(), ["proofgit-search", "proofgit-steward", "proofgit-workflow"]);
  assert.deepEqual(readdirSync(iso.paths.codexSkills).sort(), ["proofgit-search", "proofgit-steward", "proofgit-workflow", "proofmem-memory"]);
  assert.deepEqual(readdirSync(iso.paths.copilotSkills).sort(), ["proofgit-search", "proofgit-steward", "proofgit-workflow", "proofmem-memory"]);
  assert.equal(variantOf(iso.paths.claudeSkills, "proofgit-search"), "proofmem");
  assert.equal(variantOf(iso.paths.codexSkills, "proofmem-memory"), "proofmem");
  assert.equal(variantOf(iso.paths.copilotSkills, "proofmem-memory"), "neutral");
  assert.match(readFileSync(join(iso.paths.copilotSkills, "proofmem-memory", "SKILL.md"), "utf8"), /`bnl-memory-http`/, "the neutral form names the operator server");
  assert.match(r.stdout, /skills {4}Claude Code: proofgit-search, proofgit-steward, proofgit-workflow; form proofmem \(no memory server\)/);
  assert.match(r.stdout, /Copilot: proofmem-memory, proofgit-search, proofgit-steward, proofgit-workflow; form neutral \(ProofMEM and the operator plane\)/);
  const doctor = await runCli(iso, ["doctor", "--repo", "--codex", "--copilot", "--dir", repo]);
  assert.equal(doctor.code, 0, doctor.stdout + doctor.stderr);
  assert.match(doctor.stdout, /skills {8}Claude Code 3 of 3; Codex 4 of 4; Copilot 4 of 4/);
  assert.doesNotMatch(doctor.stdout, /skills not installed/);
});

// --- git sign-in ---------------------------------------------------------------------------------------

test("git sign-in: Git Credential Manager's settings for the forge's built-in app, never with an empty scope", () => {
  assert.equal(GIT_AUTH_SCOPE, "write:repository");
  assert.equal(GCM_OAUTH_CLIENT_ID, "e90ee53c-94e2-48ac-9358-a874fb9e0662");
  const settings = Object.fromEntries(gitAuthSettings());
  assert.deepEqual(settings, {
    provider: "generic",
    oauthClientId: "e90ee53c-94e2-48ac-9358-a874fb9e0662",
    oauthRedirectUri: "http://127.0.0.1",
    oauthAuthorizeEndpoint: "/login/oauth/authorize",
    oauthTokenEndpoint: "/login/oauth/access_token",
    oauthScopes: "write:repository",
  });
  assert.ok(settings.oauthScopes.trim().length > 0, "an empty scope is full API access on these forges");
  assert.equal(Object.fromEntries(gitAuthSettings("/forge/")).oauthAuthorizeEndpoint, "/forge/login/oauth/authorize", "a forge under a path keeps it");
  const [plan] = planGitAuth([{ origin: "https://app.proofgit.com", basePath: "" }], () => []);
  assert.equal(plan.commands.length, 6);
  for (const args of plan.commands) assert.deepEqual(args.slice(0, 2), ["config", "--global"]);
  assert.deepEqual(plan.commands.at(-1), ["config", "--global", "credential.https://app.proofgit.com.oauthScopes", "write:repository"]);
});

test("git sign-in: written through git into the global config, read back by URL, and a rerun writes nothing", () => {
  const iso = isolation();
  const run = gitRunner(iso);
  const hosts = [{ origin: "https://app.proofgit.com", basePath: "" }, { origin: "https://git.bluenotelogic.com", basePath: "" }];
  const first = planGitAuth(hosts, globalReader(run));
  assert.deepEqual(applyGitAuth(first, run), []);
  for (const { origin } of hosts) {
    const scope = run(["config", "--get-urlmatch", "credential.oauthScopes", `${origin}/some/repo.git`]);
    assert.equal(scope.stdout.trim(), "write:repository", origin);
    const status = gitAuthStatus(origin, run);
    assert.equal(status.state, "ok", JSON.stringify(status));
    assert.ok(status.warnings.some((w) => /Git Credential Manager is not git's credential helper/.test(w)), "says when GCM is not the helper");
  }
  assert.ok(planGitAuth(hosts, globalReader(run)).every((h) => h.commands.length === 0 && h.same.length === 6), "idempotent");
  assert.ok(readFileSync(iso.env.GIT_CONFIG_GLOBAL, "utf8").includes("oauthScopes = write:repository"));
});

test("git sign-in: a host whose settings differ, an empty scope above all, gets no writes and a reason", () => {
  const iso = isolation();
  const run = gitRunner(iso);
  run(["config", "--global", "credential.https://app.proofgit.com.oauthScopes", ""]);
  run(["config", "--global", "credential.https://app.proofgit.com.oauthClientId", "someone-elses-client"]);
  const [plan] = planGitAuth([{ origin: "https://app.proofgit.com", basePath: "" }], globalReader(run));
  assert.deepEqual(plan.commands, [], "nothing is written beside someone else's settings");
  const scope = plan.conflicts.find((c) => c.key.endsWith("oauthScopes"));
  assert.match(scope.detail, /empty value, which these forges treat as full API access/);
  assert.deepEqual(scope.fix, ["config", "--global", "--replace-all", "credential.https://app.proofgit.com.oauthScopes", "write:repository"]);
  assert.ok(!plan.conflicts.some((c) => c.detail.includes("someone-elses-client")), "values are never printed");
  const status = gitAuthStatus("https://app.proofgit.com", run);
  assert.equal(status.state, "bad");
  assert.match(status.problems[0], /no oauthScopes \(or an empty one\).*full API access/);
});

// --- doctor --repo -----------------------------------------------------------------------------------

const doctorInput = (iso, dir, over = {}) => ({
  dir, proofgitUrl: PG, codex: false, copilot: false, skills: true, proofmemUrl: "https://proofmem.com/mcp", env: {}, paths: iso.paths, read: readIfExists, git: gitRunner(iso), ...over,
});
const line = (report, label) => report.lines.find(([l]) => l === label)?.[1] ?? "";

test("doctor --repo: the slug and its source, the twin, tokenless entries, and what is missing", () => {
  const iso = isolation();
  const repo = makeRepo(iso, "doctor-repo");
  const empty = repoDoctor(doctorInput(iso, repo));
  assert.match(empty.failures.join("\n"), /manifest: .*repo\.json is missing; run `bnl-harness connect`/);
  assert.equal(line(empty, "Claude Code"), "not configured", "an agent with no ProofGit is not a failure");
  assert.ok(!empty.failures.some((f) => f.startsWith("Claude Code")));
  assert.equal(line(empty, "memory slug"), "doctor-repo (from the git common dir)");

  mkdirSync(join(repo, ".agents"));
  writeFileSync(manifestPath(repo), renderManifest({ schema: 1, memory: { repo: "pinned" }, proofgit: { host: "app.proofgit.com", repo: "BNL/doctor" } }));
  mkdirSync(iso.env.CLAUDE_CONFIG_DIR, { recursive: true });
  writeFileSync(iso.paths.claudeUserConfig, userConfig({ "proofgit-fleet": { type: "http", url: MCP_URL } }));
  const ok = repoDoctor(doctorInput(iso, repo, { skills: false }));
  assert.deepEqual(ok.failures, []);
  assert.equal(line(ok, "manifest"), "ok: memory, proofgit (.agents/repo.json)");
  assert.equal(line(ok, "memory slug"), "pinned (from .agents/repo.json)");
  assert.match(line(ok, "ProofGit twin"), /^BNL\/doctor on app\.proofgit\.com/);
  assert.equal(line(ok, "Claude Code"), "ok: 'proofgit-fleet' (user scope), tokenless");
  assert.equal(line(ok, "git sign-in"), "not set up (optional: bnl-harness connect --git-auth)");
  assert.match(ok.warnings.join("\n"), /today's memory hooks do not read \.agents\/repo\.json: they use doctor-repo \(from the git common dir\)/);
  const env = repoDoctor(doctorInput(iso, repo, { skills: false, env: { CAVEAU_REPO: "shell-slug" } }));
  assert.equal(line(env, "memory slug"), "shell-slug (from CAVEAU_REPO)");
  assert.match(env.warnings.join("\n"), /CAVEAU_REPO=shell-slug overrides the manifest's memory\.repo pinned/);
  const elsewhere = repoDoctor(doctorInput(iso, repo, { skills: false, proofgitUrl: "https://proofgit.example.com" }));
  assert.match(elsewhere.warnings.join("\n"), /the manifest's ProofGit host is app\.proofgit\.com, but this ProofGit is proofgit\.example\.com/);
});

test("doctor --repo: fails on an invalid manifest, our entry pointing elsewhere, a credential in our managed block, or an empty scope", () => {
  const iso = isolation();
  const repo = makeRepo(iso, "doctor-red");
  mkdirSync(join(repo, ".agents"));
  writeFileSync(manifestPath(repo), '{"schema":1,"memory":{"repo":"ok-slug"},"proofgit":{"host":"app.proofgit.com","repo":"BNL/*"}}');
  mkdirSync(iso.env.CLAUDE_CONFIG_DIR, { recursive: true });
  writeFileSync(iso.paths.claudeUserConfig, userConfig({ "proofgit-fleet": { type: "http", url: "https://elsewhere.example/api/v1/bnlgit/mcp", headers: { Authorization: "Bearer abcdefghijklmnop" } }, proofgit: PROOFGIT_TOKEN_ENTRY }));
  mkdirSync(iso.env.CODEX_HOME, { recursive: true });
  writeFileSync(iso.paths.codexConfig, `${PROOFGIT_CODEX_BLOCK.start}\n[mcp_servers.proofgit-fleet]\nurl = "${MCP_URL}"\nbearer_token_env_var = "X"\n${PROOFGIT_CODEX_BLOCK.end}\n`);
  const run = gitRunner(iso);
  run(["config", "--global", "credential.https://app.proofgit.com.oauthClientId", GCM_OAUTH_CLIENT_ID]);
  run(["config", "--global", "credential.https://app.proofgit.com.oauthScopes", " "]);
  const report = repoDoctor(doctorInput(iso, repo, { skills: false }));
  const failures = report.failures.join("\n");
  assert.match(failures, /manifest: .* is ignored, because "proofgit\.repo" must be exactly one owner\/name/);
  assert.match(failures, /Claude Code \(user scope\): its 'proofgit-fleet' server points elsewhere/);
  assert.match(failures, /Codex \(.*config\.toml\): its managed ProofGit block carries a credential, which this CLI never writes there/);
  assert.match(failures, /git sign-in for https:\/\/app\.proofgit\.com has no oauthScopes \(or an empty one\)/);
  assert.equal(line(report, "memory slug"), "doctor-red (from the git common dir)", "an ignored manifest gives no slug");
  assert.ok(!JSON.stringify(report).includes("abcdefghijklmnop"), "never prints a credential");
});

test("doctor --repo: a token-based ProofGit entry on its own is a warning with the way to sign-in, for every agent (owner decision)", () => {
  const iso = isolation();
  const repo = makeRepo(iso, "doctor-tokens");
  mkdirSync(join(repo, ".agents"));
  writeFileSync(manifestPath(repo), renderManifest({ schema: 1, memory: { repo: "doctor-tokens" } }));
  // The forge card's token snippet: our own name, at the right address, with a token.
  giveServers(iso, "Claude Code", { "proofgit-fleet": { type: "http", url: MCP_URL, headers: { Authorization: "token 0123456789abcdef0123456789abcdef01234567" } } });
  giveServers(iso, "Copilot", { "proofgit-fleet": { type: "http", url: MCP_URL, headers: { Authorization: "token x" }, tools: [] } });
  mkdirSync(iso.env.CODEX_HOME, { recursive: true });
  writeFileSync(iso.paths.codexConfig, CODEX_TOKEN_TABLE);
  const report = repoDoctor(doctorInput(iso, repo, { skills: false, codex: true, copilot: true }));
  assert.deepEqual(report.failures, [], "token-based entries alone never fail: read-only bot tokens are kept on purpose");
  assert.equal(line(report, "Claude Code"), "token-based: 'proofgit-fleet' (user scope); see the warning");
  assert.equal(line(report, "Codex"), "token-based: 'proofgit' (" + iso.paths.codexConfig + "); see the warning");
  assert.equal(line(report, "Copilot"), `token-based: 'proofgit-fleet' (${iso.paths.copilotConfig}); see the warning`);
  const warnings = report.warnings.join("\n");
  assert.match(warnings, /Claude Code has ProofGit only as 'proofgit-fleet' \(user scope\), which uses a token\. That works, .*to move it to sign-in instead: claude mcp remove proofgit-fleet --scope user, then `bnl-harness connect` \(it adds the tokenless one\), then claude mcp login proofgit-fleet; then revoke the token on the forge/);
  assert.match(warnings, /Codex has ProofGit only as 'proofgit' .*which uses a token\..*`bnl-harness connect --codex --replace-existing`, then codex mcp login proofgit-fleet, then codex mcp remove proofgit/);
  assert.match(warnings, /Copilot has ProofGit only as 'proofgit-fleet' .*`bnl-harness connect --copilot --replace-existing` swaps it/);
  assert.ok(!JSON.stringify(report).includes("0123456789abcdef0123456789abcdef01234567"), "the token is never printed");
  assert.ok(!report.warnings.some((w) => /sees its tools twice/.test(w)), "one entry each is not a duplicate");
});

test("doctor --repo: a hand-written Codex proofgit-fleet table outside the managed block is ProofGit too", () => {
  const iso = isolation();
  const repo = makeRepo(iso, "doctor-codex-table");
  mkdirSync(iso.env.CODEX_HOME, { recursive: true });
  const where = `${iso.paths.codexConfig}, outside the managed block`;
  for (const [toml, want, failing] of [
    [`[mcp_servers.proofgit-fleet]\nurl = "${MCP_URL}"\nbearer_token_env_var = "PROOFGIT_CODEX_TOKEN"\n`, `token-based: 'proofgit-fleet' (${where}); see the warning`, false],
    [`[mcp_servers.proofgit-fleet]\nurl = "${MCP_URL}"\n`, `ok: 'proofgit-fleet' (${where}), tokenless`, false],
    [`[mcp_servers.proofgit-fleet]\nurl = "https://elsewhere.example/mcp"\n`, "FAIL", true],
  ]) {
    writeFileSync(iso.paths.codexConfig, toml);
    const report = repoDoctor(doctorInput(iso, repo, { skills: false }));
    assert.equal(line(report, "Codex"), want, toml);
    assert.equal(report.failures.some((f) => f.startsWith("Codex")), failing, toml);
  }
  writeFileSync(iso.paths.codexConfig, `[mcp_servers.proofgit-fleet]\nurl = "${MCP_URL}"\nbearer_token_env_var = "PROOFGIT_CODEX_TOKEN"\n`);
  assert.match(repoDoctor(doctorInput(iso, repo, { skills: false })).warnings.join("\n"), /codex mcp remove proofgit-fleet, then `bnl-harness connect --codex`, then codex mcp login proofgit-fleet/);
});

test("doctor --repo checks only the agents that have ProofGit configured; a missing one is 'not configured' (owner decision 5)", () => {
  const iso = isolation();
  const repo = makeRepo(iso, "doctor-configured");
  mkdirSync(join(repo, ".agents"));
  writeFileSync(manifestPath(repo), renderManifest({ schema: 1, memory: { repo: "doctor-configured" } }));
  const none = repoDoctor(doctorInput(iso, repo));
  assert.deepEqual(none.failures, [], "a ProofMEM-only repository with no agent set up is healthy");
  for (const agent of ["Claude Code", "Codex", "Copilot"]) assert.equal(line(none, agent), "not configured", agent);
  assert.equal(line(none, "skills"), "none expected (no agent has ProofGit configured)");
  assert.ok(!none.warnings.some((w) => /skills not installed/.test(w)), "no skills are expected of an agent that is not configured");

  writeFileSync(manifestPath(repo), renderManifest({ schema: 1, memory: { repo: "doctor-configured" }, proofgit: { host: "app.proofgit.com", repo: "BNL/x" } }));
  const twin = repoDoctor(doctorInput(iso, repo));
  assert.deepEqual(twin.failures, []);
  assert.match(twin.warnings.join("\n"), /the manifest names a ProofGit twin, but no agent has ProofGit configured; run `bnl-harness connect`/);

  // Copilot alone set up: only Copilot (and its skills) is checked.
  giveServers(iso, "Copilot", { "proofgit-fleet": { type: "http", url: MCP_URL, tools: [] } });
  const copilot = repoDoctor(doctorInput(iso, repo));
  assert.equal(line(copilot, "Copilot"), `ok: 'proofgit-fleet' (${iso.paths.copilotConfig}), tokenless`);
  assert.equal(line(copilot, "Claude Code"), "not configured");
  assert.equal(line(copilot, "skills"), "Copilot 0 of 3");
  assert.match(copilot.warnings.join("\n"), /Copilot skills not installed in .*: proofgit-search, proofgit-steward, proofgit-workflow \(rerun `bnl-harness connect --copilot`\)/);
  assert.ok(!copilot.warnings.some((w) => w.startsWith("Claude Code skills")), "Claude Code is not configured, so its skills are not expected");
  assert.ok(!copilot.warnings.some((w) => /no agent has ProofGit configured/.test(w)));

  // Asking for an agent makes it required.
  const asked = repoDoctor(doctorInput(iso, repo, { codex: true }));
  assert.equal(line(asked, "Codex"), "FAIL (no ProofGit server)");
  assert.match(asked.failures.join("\n"), /Codex has no tokenless ProofGit server; run `bnl-harness connect --codex`/);
});

test("doctor --repo: names unknown keys, fails on a newer schema, and warns when forge differs from the push remote", () => {
  const iso = isolation();
  const repo = makeRepo(iso, "doctor-compat", { origin: "ssh://git@git.bluenotelogic.com:2222/bnl/moved-name.git" });
  mkdirSync(join(repo, ".agents"));
  writeFileSync(manifestPath(repo), JSON.stringify({ schema: 1, future: 1, memory: { repo: "doctor-compat", extra: true }, forge: { host: "git.bluenotelogic.com", repo: "bnl/old-name" } }));
  const report = repoDoctor(doctorInput(iso, repo, { skills: false }));
  assert.equal(line(report, "manifest"), "ok: memory, forge (.agents/repo.json)");
  const warnings = report.warnings.join("\n");
  assert.match(warnings, /manifest: keys this harness does not read are ignored: future, memory\.extra/);
  assert.match(warnings, /manifest: forge is git\.bluenotelogic\.com bnl\/old-name, but the push remote 'origin' points at git\.bluenotelogic\.com bnl\/moved-name; `bnl-harness connect --refresh` takes it from the remote/);
  assert.ok(!report.failures.some((f) => f.startsWith("manifest")), "unknown keys and a moved remote are warnings, not failures");

  writeFileSync(manifestPath(repo), JSON.stringify({ schema: 2, memory: { repo: "doctor-compat" } }));
  const newer = repoDoctor(doctorInput(iso, repo, { skills: false }));
  assert.equal(line(newer, "manifest"), "FAIL (schema 2 is newer than this harness)");
  assert.match(newer.failures.join("\n"), /manifest: .*repo\.json is schema 2, newer than this harness \(it reads schema 1\); upgrade @bluenotelogic\/harness\. Until then this harness ignores the whole file/);
  assert.equal(line(newer, "memory slug"), "doctor-compat (from the git common dir)", "an ignored file gives no slug");
});

test("connect --refresh updates forge from the push remote, and the doctor stops warning", async () => {
  const iso = isolation();
  const repo = makeRepo(iso, "refresh-cli", { origin: "ssh://git@git.bluenotelogic.com:2222/bnl/new-home.git" });
  mkdirSync(join(repo, ".agents"));
  const before = JSON.stringify({ schema: 1, memory: { repo: "pinned" }, forge: { host: "git.bluenotelogic.com", repo: "bnl/old-home" }, later: "kept" });
  writeFileSync(manifestPath(repo), before);
  const plain = await runCli(iso, ["connect", "--no-skills", "--dir", repo]);
  assert.equal(plain.code, 0, plain.stderr);
  assert.equal(readFileSync(manifestPath(repo), "utf8"), before, "without --refresh the recorded forge is kept");
  assert.match(plain.stdout, /\(rerun with --refresh to take it from the remote\)/);
  const refreshed = await runCli(iso, ["connect", "--refresh", "--no-skills", "--dir", repo]);
  assert.equal(refreshed.code, 0, refreshed.stderr);
  assert.deepEqual(JSON.parse(readFileSync(manifestPath(repo), "utf8")), {
    schema: 1,
    memory: { repo: "pinned" },
    forge: { host: "git.bluenotelogic.com", repo: "bnl/new-home" },
    later: "kept",
  });
  const doctor = await runCli(iso, ["doctor", "--repo", "--no-skills", "--dir", repo]);
  assert.doesNotMatch(doctor.stdout, /points at/, "no forge drift any more");
  assert.match(doctor.stdout, /keys this harness does not read are ignored: later/);
});

test("doctor --repo: 'twice' only when an agent has two ProofGit servers; a token-only one is a warning wherever it is configured", () => {
  const iso = isolation();
  const repo = makeRepo(iso, "doctor-pairs");
  mkdirSync(join(repo, ".agents"));
  writeFileSync(manifestPath(repo), renderManifest({ schema: 1, memory: { repo: "doctor-pairs" } }));
  mkdirSync(iso.env.CLAUDE_CONFIG_DIR, { recursive: true });
  mkdirSync(iso.env.CODEX_HOME, { recursive: true });
  writeFileSync(iso.paths.codexConfig, CODEX_TOKEN_TABLE);
  writeFileSync(iso.paths.claudeUserConfig, userConfig({ proofgit: PROOFGIT_TOKEN_ENTRY }));
  const only = repoDoctor(doctorInput(iso, repo, { skills: false }));
  assert.deepEqual(only.failures, [], "token-only agents are warnings: this repository can go green");
  assert.equal(line(only, "Claude Code"), "token-based: 'proofgit' (user scope); see the warning");
  assert.match(only.warnings.join("\n"), /Claude Code has ProofGit only as 'proofgit' \(user scope\), which uses a token\..*claude mcp add --scope user --transport http proofgit-fleet .*, then claude mcp login proofgit-fleet, check it in \/mcp, then claude mcp remove proofgit --scope user/);
  assert.equal(line(only, "Codex"), `token-based: 'proofgit' (${iso.paths.codexConfig}); see the warning`, "Codex has ProofGit configured, so it is checked unasked");
  assert.equal(line(only, "Copilot"), "not configured");
  assert.ok(![...only.warnings, ...only.failures].some((m) => /sees its tools twice/.test(m)), "one server is not two");
  const asked = repoDoctor(doctorInput(iso, repo, { skills: false, codex: true }));
  assert.equal(line(asked, "Codex"), `token-based: 'proofgit' (${iso.paths.codexConfig}); see the warning`);
  assert.deepEqual(asked.failures, []);

  writeFileSync(iso.paths.claudeUserConfig, userConfig({ proofgit: PROOFGIT_TOKEN_ENTRY, "proofgit-fleet": { type: "http", url: MCP_URL } }));
  const both = repoDoctor(doctorInput(iso, repo, { skills: false }));
  assert.equal(line(both, "Claude Code"), "ok: 'proofgit-fleet' (user scope), tokenless");
  assert.match(both.warnings.join("\n"), /Claude Code \(user scope\) also has ProofGit as 'proofgit', with a credential, so Claude Code sees its tools twice; once 'proofgit-fleet' answers, remove 'proofgit'/);

  writeFileSync(iso.paths.claudeUserConfig, userConfig({ "my-proofgit": { type: "http", url: MCP_URL } }));
  const renamed = repoDoctor(doctorInput(iso, repo, { skills: false }));
  assert.equal(line(renamed, "Claude Code"), "ok: 'my-proofgit' (user scope), tokenless", "a tokenless server under another name is fine alone");
  assert.ok(!renamed.failures.some((f) => f.startsWith("Claude Code")));
  assert.ok(!renamed.warnings.some((w) => w.startsWith("Claude Code")));
});

// --- The CLI, end to end ---------------------------------------------------------------------------------

test("connect --dry-run writes nothing, runs nothing, contacts nothing, and shows what it would do", async () => {
  const iso = isolation();
  const repo = makeRepo(iso, "caveau-mem");
  const requests = [];
  const srv = createServer((req, res) => {
    requests.push(req.url);
    res.writeHead(500).end();
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const pgUrl = `http://127.0.0.1:${srv.address().port}`;
  try {
    const before = snapshot(iso.root);
    const r = await runCli(iso, ["connect", "--dir", repo, "--proofgit-url", pgUrl, "--proofgit-repo", "BNL/caveau-mem", "--codex", "--copilot", "--git-auth", "--dry-run"]);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(snapshot(iso.root), before, "not one file written or changed");
    assert.deepEqual(claudeCalls(iso), [], "claude was not run");
    assert.equal(existsSync(iso.env.GIT_CONFIG_GLOBAL), false, "git config was not run");
    assert.deepEqual(requests, [], "nothing was contacted: no sign-in, no mint");
    assert.match(r.stdout, new RegExp(`would run claude mcp add --scope user --transport http proofgit-fleet ${pgUrl}/api/v1/bnlgit/mcp`));
    assert.match(r.stdout, /"repo": "BNL\/caveau-mem"/, "the manifest's contents are shown");
    assert.match(r.stdout, /--dry-run: nothing was written, cloned, run or signed in/);
    assert.match(r.stdout, /would run git config --global credential\.https:\/\/git\.bluenotelogic\.com\.oauthScopes write:repository/);
    assert.doesNotMatch(r.stdout, /credential\.https?:\/\/127\.0\.0\.1/, "--git-auth sets up https only; this ProofGit is http");
    assert.match(r.stdout, /--git-auth sets up https sign-in; http:\/\/127\.0\.0\.1:\d+ is not https/);
  } finally {
    srv.close();
  }
});

test("connect writes the manifest, tokenless entries and skills, runs claude once, and doctor --repo is green", async () => {
  const iso = isolation();
  const repo = makeRepo(iso, "caveau-mem", { origin: FORGE_SSH, github: "https://github.com/bluenotelogic/caveau-mem.git" });
  const r = await runCli(iso, ["connect", "--dir", repo, "--proofgit-repo", "BNL/caveau-mem", "--codex", "--copilot", "--git-auth"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);

  const manifest = readFileSync(manifestPath(repo), "utf8");
  assert.equal(validateManifest(manifest).ok, true);
  assert.deepEqual(JSON.parse(manifest), {
    schema: 1,
    memory: { repo: "caveau-mem" },
    forge: { host: "git.bluenotelogic.com", repo: "bnl/caveau-mem" },
    proofgit: { host: "app.proofgit.com", repo: "BNL/caveau-mem" },
  });
  assert.deepEqual(claudeCalls(iso), [["mcp", "add", "--scope", "user", "--transport", "http", "proofgit-fleet", MCP_URL]]);
  assert.equal(existsSync(join(repo, ".mcp.json")), false, "no repo .mcp.json without --project");
  const codex = readFileSync(iso.paths.codexConfig, "utf8");
  assert.ok(codex.includes(PROOFGIT_CODEX_BLOCK.start) && !/bearer_token_env_var/.test(codex));
  assert.deepEqual(JSON.parse(readFileSync(iso.paths.copilotConfig, "utf8")).mcpServers["proofgit-fleet"].url, MCP_URL);
  for (const root of [iso.paths.claudeSkills, iso.paths.codexSkills, iso.paths.copilotSkills]) {
    assert.deepEqual(readdirSync(root).sort(), [...PROOFGIT_SKILLS].sort(), `${root}: no agent here has ProofMEM, so no memory skill`);
  }
  const gitconfig = readFileSync(iso.env.GIT_CONFIG_GLOBAL, "utf8");
  for (const host of ["app.proofgit.com", "git.bluenotelogic.com"]) assert.ok(gitconfig.includes(`[credential "https://${host}"]`), host);
  assert.match(gitconfig, /oauthScopes = write:repository/);
  assert.doesNotMatch(gitconfig, /oauthScopes = *$/m, "never an empty scope");
  assert.match(r.stdout, /Commit \.agents\/repo\.json/);

  const doctor = await runCli(iso, ["doctor", "--repo", "--dir", repo, "--codex", "--copilot"]);
  assert.equal(doctor.code, 0, doctor.stdout + doctor.stderr);
  assert.match(doctor.stdout, /memory slug {3}caveau-mem \(from \.agents\/repo\.json\)/);
  assert.match(doctor.stdout, /Claude Code {3}ok: 'proofgit-fleet' \(user scope\), tokenless/);
  assert.match(doctor.stdout, /git sign-in {3}ok: app\.proofgit\.com, git\.bluenotelogic\.com/);

  for (const [file, text] of Object.entries(snapshot(iso.root))) {
    assert.ok(!hasTokenShape(text), `token shape in ${file}`);
  }

  const again = await runCli(iso, ["connect", "--dir", repo, "--proofgit-repo", "BNL/caveau-mem", "--codex", "--copilot", "--git-auth"]);
  assert.equal(again.code, 0, again.stderr);
  assert.doesNotMatch(again.stdout, /^\s+(create|update) /m, "a rerun writes nothing");
  assert.doesNotMatch(again.stdout, /^\s+run\s+/m, "and runs nothing");
  assert.equal(claudeCalls(iso).length, 1, "claude ran once in all");
});

test("connect with an existing token-based ProofGit server adds no second one, and doctor --repo says why", async () => {
  const iso = isolation();
  const repo = makeRepo(iso, "dup-cli");
  mkdirSync(iso.env.CLAUDE_CONFIG_DIR, { recursive: true });
  const claudeBefore = userConfig({ proofgit: PROOFGIT_TOKEN_ENTRY });
  writeFileSync(iso.paths.claudeUserConfig, claudeBefore);
  const r = await runCli(iso, ["connect", "--dir", repo]);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(claudeCalls(iso), [], "claude mcp add was not run");
  assert.equal(readFileSync(iso.paths.claudeUserConfig, "utf8"), claudeBefore, "Claude Code's config is never edited");
  assert.match(r.stdout, /SKIP {3}Claude Code: ProofGit is already there as 'proofgit', with a credential/);
  assert.match(r.stdout, /claude mcp remove proofgit --scope user/);
  const doctor = await runCli(iso, ["doctor", "--repo", "--dir", repo]);
  assert.equal(doctor.code, 0, `a token-based entry alone is a warning, so the doctor is green otherwise: ${doctor.stdout}${doctor.stderr}`);
  assert.match(doctor.stdout, /Claude Code {3}token-based: 'proofgit' \(user scope\); see the warning/);
  assert.match(doctor.stdout, /WARN Claude Code has ProofGit only as 'proofgit' \(user scope\), which uses a token\./);
  assert.doesNotMatch(doctor.stdout + doctor.stderr, /sees its tools twice/, "Claude Code has one ProofGit server, not two");
  assert.doesNotMatch(doctor.stdout + doctor.stderr, /proofgit-token\.mjs/, "the helper's command line is never printed");
});

test("connect --dry-run never echoes a credential from a config it merges into", async () => {
  const iso = isolation();
  const repo = makeRepo(iso, "echo-repo");
  mkdirSync(iso.env.COPILOT_HOME, { recursive: true });
  const bearer = "abcdefghijklmnopqrstuvwxyzABCDEF012345";
  const pat = "0123456789abcdef0123456789abcdef01234567";
  writeFileSync(iso.paths.copilotConfig, JSON.stringify({ mcpServers: { other: { type: "http", url: "https://other.example/mcp", headers: { Authorization: `Bearer ${bearer}`, "X-Pat": pat } } } }));
  const r = await runCli(iso, ["connect", "--copilot", "--no-skills", "--dir", repo, "--dry-run"]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /"other"/, "the merged file is still previewed whole");
  assert.match(r.stdout, /"Authorization": "Bearer <redacted>"/);
  assert.doesNotMatch(r.stdout + r.stderr, new RegExp(`${bearer}|${pat}`), "not one token shape is printed");

  // A ProofMEM key there trips the write guard, which runs before anything is shown.
  const key = "cmem_live_key_0123456789abcdefXYZ";
  writeFileSync(iso.paths.copilotConfig, JSON.stringify({ mcpServers: { other: { type: "http", url: "https://other.example/mcp", headers: { Authorization: `Bearer ${key}` } } } }));
  const refused = await runCli(iso, ["connect", "--copilot", "--no-skills", "--dir", repo, "--dry-run"]);
  assert.notEqual(refused.code, 0);
  assert.match(refused.stderr, /refusing to write what looks like a live token/);
  assert.doesNotMatch(refused.stdout, /would run|create |update /, "a refused plan is not previewed at all");
  assert.doesNotMatch(refused.stdout + refused.stderr, new RegExp(key));
});

test("connect --project gives Claude Code the repo's .mcp.json and runs no claude", async () => {
  const iso = isolation();
  const repo = makeRepo(iso, "project-repo");
  writeFileSync(join(repo, ".mcp.json"), JSON.stringify({ mcpServers: { keep: { type: "http", url: "https://other.example/mcp" } } }));
  const r = await runCli(iso, ["connect", "--project", "--no-skills", "--dir", repo]);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(repo, ".mcp.json"), "utf8")).mcpServers).sort(), ["keep", "proofgit-fleet"]);
  assert.deepEqual(claudeCalls(iso), []);
  assert.equal(existsSync(iso.paths.claudeSkills), false, "--no-skills");
  const doctor = await runCli(iso, ["doctor", "--repo", "--no-skills", "--dir", repo]);
  assert.equal(doctor.code, 0, doctor.stdout + doctor.stderr);
  assert.match(doctor.stdout, /Claude Code {3}ok: 'proofgit-fleet' \(\.mcp\.json\), tokenless/);
});

test("connect without claude on PATH prints the command instead, and fails no write", async () => {
  const iso = isolation();
  const repo = makeRepo(iso, "no-claude");
  for (const name of readdirSync(iso.bin)) rmSync(join(iso.bin, name));
  const r = await runCli(iso, ["connect", "--no-skills", "--dir", repo]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /`claude` is not on this PATH, so the server was not added\. Where Claude Code's CLI is, run:\n\s+claude mcp add --scope user --transport http proofgit-fleet/);
  assert.ok(existsSync(manifestPath(repo)));
});

test("connect refuses what it cannot do safely, before writing anything, and never echoes a credential", async () => {
  const iso = isolation();
  const repo = makeRepo(iso, "refusals");
  const before = snapshot(iso.root);
  for (const [args, why] of [
    [["--token", "cmem_unused_0123456789abcd"], /is for `init`/],
    [["--hooks"], /is for `init`/],
    [["--proofgit-repo", "https://s3cret-token@app.proofgit.com/BNL/x"], /--proofgit-repo wants one Owner\/name/],
    [["--proofgit-repo", "BNL/a,BNL/b"], /--proofgit-repo wants one Owner\/name/],
    [["--memory-repo", "Not_A_Slug"], /--memory-repo wants a slug/],
    [["--clone", "https://user:s3cret-token@git.example.com/o/n.git"], /--clone must not carry a user name, password or token/],
    [["--clone", "file:///srv/o/n.git"], /--clone wants the repository.s full clone URL/],
    [["--clone", "BNL/caveau-mem"], /--clone wants the repository.s full clone URL from its own forge.*the owner\/name short form is not supported/],
    // A mistyped --dir inside a checkout must not walk up and connect the enclosing repository.
    [["--dir", join(repo, "mistyped")], /--dir .*mistyped does not exist/],
  ]) {
    const r = await runCli(iso, ["connect", "--dir", repo, ...args]);
    assert.notEqual(r.code, 0, args.join(" "));
    assert.match(r.stderr, why, args.join(" "));
    assert.doesNotMatch(r.stdout + r.stderr, /s3cret-token/, "never echoed");
  }
  const doctorMissing = await runCli(iso, ["doctor", "--repo", "--dir", join(repo, "mistyped")]);
  assert.notEqual(doctorMissing.code, 0);
  assert.match(doctorMissing.stderr, /--dir .*mistyped does not exist/);
  for (const [args, why] of [
    [["init", "--proofgit-repo", "BNL/x"], /--proofgit-repo is for `connect`/],
    [["proofgit", "--git-auth"], /--git-auth is for `connect`/],
    [["doctor", "--clone", "BNL/x"], /--clone is for `connect`/],
    [["proofgit", "--repo"], /--repo is for `doctor`/],
  ]) {
    const r = await runCli(iso, [...args, "--dir", repo]);
    assert.notEqual(r.code, 0, args.join(" "));
    assert.match(r.stderr, why);
  }
  mkdirSync(join(iso.root, "taken"));
  writeFileSync(join(iso.root, "taken", "x"), "x");
  const taken = await runCli(iso, ["connect", "--clone", FORGE_SSH, "--dir", join(iso.root, "taken")]);
  assert.notEqual(taken.code, 0);
  assert.match(taken.stderr, /already exists and is not empty/);
  delete before[join(iso.root, "taken", "x")];
  const after = snapshot(iso.root);
  delete after[join(iso.root, "taken", "x")];
  assert.deepEqual(after, before, "nothing was written by any refused run");
  assert.deepEqual(claudeCalls(iso), []);
});

test("connect --clone really clones (git's plain HTTP transport, on this machine) into --dir, then connects the clone", async () => {
  const iso = isolation();
  const work = makeRepo(iso, "upstream", {});
  const bareRoot = join(iso.root, "served");
  mkdirSync(join(bareRoot, "BNL"), { recursive: true });
  git(iso, iso.root, "clone", "-q", "--bare", work, join(bareRoot, "BNL", "demo.git"));
  git(iso, join(bareRoot, "BNL", "demo.git"), "update-server-info");
  // git's "dumb" HTTP protocol: plain files, so a tiny static server is a real remote.
  const srv = createServer((req, res) => {
    const file = resolve(bareRoot, `.${decodeURIComponent(new URL(req.url, "http://x").pathname)}`);
    if (!file.startsWith(resolve(bareRoot) + sep)) return res.writeHead(403).end();
    try {
      res.writeHead(200).end(readFileSync(file));
    } catch {
      res.writeHead(404).end();
    }
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    const target = join(iso.root, "demo-clone");
    const r = await runCli(iso, ["connect", "--clone", `${base}/BNL/demo.git`, "--proofgit-url", base, "--proofgit-repo", "BNL/demo", "--dir", target, "--no-skills"]);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.equal(readFileSync(join(target, "README.md"), "utf8"), "# demo\n", "the clone happened");
    assert.equal(git(iso, target, "remote", "get-url", "origin"), `${base}/BNL/demo.git`);
    assert.deepEqual(JSON.parse(readFileSync(manifestPath(target), "utf8")), {
      schema: 1,
      memory: { repo: "demo-clone" },
      proofgit: { host: "127.0.0.1", repo: "BNL/demo" },
    });
    assert.deepEqual(claudeCalls(iso), [["mcp", "add", "--scope", "user", "--transport", "http", "proofgit-fleet", `${base}/api/v1/bnlgit/mcp`]]);
    const dry = await runCli(iso, ["connect", "--clone", FORGE_SSH, "--proofgit-repo", "BNL/caveau-mem", "--dir", join(iso.root, "never-made"), "--dry-run", "--no-skills"]);
    assert.equal(dry.code, 0, dry.stderr);
    assert.match(dry.stdout, /--dry-run: not cloned/);
    assert.match(dry.stdout, /memory {4}never-made \(the hooks' slug, from the git common dir\)/);
    assert.match(dry.stdout, /forge {5}git\.bluenotelogic\.com bnl\/caveau-mem \(remote 'origin'\)/);
    assert.equal(existsSync(join(iso.root, "never-made")), false);
  } finally {
    srv.close();
  }
});

// --- Links inside the repository (the review's High finding) -------------------------------------------
//
// A repository can commit .agents/repo.json, .agents/ or .mcp.json as a link. Writes follow links, so a
// dangling one had connect create a file wherever it pointed, outside the checkout. Junctions need no
// privilege on Windows (and are plain directory links elsewhere), so those cases run everywhere; a FILE
// symlink needs SeCreateSymbolicLinkPrivilege or Developer Mode on Windows, and those cases skip with
// that reason where the machine refuses one.

const NO_FILE_LINKS = "this machine cannot create file symlinks (Windows without SeCreateSymbolicLinkPrivilege or Developer Mode)";

/**
 * A file symlink at `path` to `target`: true when made, false only where Windows refuses the
 * privilege (EPERM). Anywhere else a failure throws, so a POSIX run can never skip these silently.
 */
function fileLink(target, path) {
  try {
    symlinkSync(target, path, "file");
    return true;
  } catch (e) {
    if (process.platform === "win32" && e.code === "EPERM") return false;
    throw e;
  }
}
const junction = (target, path) => symlinkSync(target, path, "junction");

test("links: every component below the root is checked, and the root itself is not", () => {
  const iso = isolation();
  const repo = makeRepo(iso, "links-unit");
  assert.equal(linkInRepo(repo, ".agents/repo.json"), null, "nothing there yet");
  mkdirSync(join(repo, ".agents"));
  writeFileSync(manifestPath(repo), renderManifest({ schema: 1, memory: { repo: "x" } }));
  assert.equal(linkInRepo(repo, ".agents/repo.json"), null, "plain folder and file");

  const outside = join(iso.root, "outside");
  mkdirSync(outside);
  const linked = makeRepo(iso, "links-unit-2");
  junction(outside, join(linked, ".agents"));
  assert.equal(linkInRepo(linked, ".agents/repo.json"), join(linked, ".agents"), "a junction folder above the leaf");
  junction(join(iso.root, "nowhere"), join(linked, ".mcp.json"));
  assert.equal(linkInRepo(linked, ".mcp.json"), join(linked, ".mcp.json"), "a dangling link at the leaf");

  // The checkout's own location may be a link: that is the user's choice, not the repository's.
  const via = join(iso.root, "via-junction");
  junction(repo, via);
  assert.equal(linkInRepo(via, ".agents/repo.json"), null);
});

test("links: a dangling .agents junction refuses connect, and nothing is created where it points", async () => {
  const iso = isolation();
  const repo = makeRepo(iso, "dangling-dir");
  const target = join(iso.root, "planted-here");
  junction(target, join(repo, ".agents"));
  const before = snapshot(iso.root);
  const r = await runCli(iso, ["connect", "--proofgit-repo", "BNL/x", "--codex", "--copilot", "--dir", repo]);
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /\.agents is a symbolic link, junction or mount point inside the repository, so nothing was read or written through it/);
  assert.equal(existsSync(target), false, "nothing created at the link's target");
  assert.deepEqual(snapshot(iso.root), before, "no file written anywhere: refused before planning finished");
  assert.deepEqual(claudeCalls(iso), [], "claude was not run");
});

test("links: a .agents junction to a real folder outside is refused, and that folder is left alone", async () => {
  const iso = isolation();
  const repo = makeRepo(iso, "real-dir");
  const outside = join(iso.root, "someone-elses");
  mkdirSync(outside);
  writeFileSync(join(outside, "repo.json"), renderManifest({ schema: 1, memory: { repo: "looks-fine" } }));
  junction(outside, join(repo, ".agents"));
  const r = await runCli(iso, ["connect", "--memory-repo", "other", "--dir", repo]);
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /junction or mount point inside the repository/);
  assert.deepEqual(readdirSync(outside), ["repo.json"]);
  assert.equal(JSON.parse(readFileSync(join(outside, "repo.json"), "utf8")).memory.repo, "looks-fine", "not rewritten through the link");
  const doctor = await runCli(iso, ["doctor", "--repo", "--dir", repo]);
  assert.notEqual(doctor.code, 0, "the doctor fails too");
  assert.match(doctor.stdout, /manifest {6}FAIL \(a link inside the repository: not read\)/);
  assert.match(doctor.stderr, /repository: .*\.agents is a symbolic link, junction or mount point/);
});

test("links: neither planning nor the doctor reads anything through a link inside the repository", () => {
  const iso = isolation();
  const repo = makeRepo(iso, "links-reads");
  const outside = join(iso.root, "outside-reads");
  mkdirSync(outside);
  writeFileSync(join(outside, "repo.json"), renderManifest({ schema: 1, memory: { repo: "from-outside" } }));
  junction(outside, join(repo, ".agents"));
  junction(join(iso.root, "nowhere-mcp"), join(repo, ".mcp.json"));
  const reads = [];
  const spy = (p) => {
    reads.push(resolve(p));
    return readIfExists(p);
  };
  const inRepo = (p) => p === resolve(manifestPath(repo)) || p === resolve(join(repo, ".mcp.json"));
  assert.throws(() => planConnect(input(iso, repo), { read: spy, git: gitRunner(iso) }), /junction or mount point inside the repository/);
  assert.deepEqual(reads.filter(inRepo), [], "planning refused before reading either path");
  const report = repoDoctor(doctorInput(iso, repo, { read: spy }));
  assert.deepEqual(reads.filter(inRepo), [], "the doctor did not read them either");
  assert.equal(report.failures.filter((f) => f.startsWith("repository:")).length, 2, "one failure per link");
  assert.ok(!JSON.stringify(report).includes("from-outside"), "nothing from the linked file reached the report");
});

test("links: a dangling .agents/repo.json FILE symlink refuses connect; nothing is created at its target", async (t) => {
  const iso = isolation();
  const repo = makeRepo(iso, "dangling-file");
  mkdirSync(join(repo, ".agents"));
  const target = join(iso.root, "planted.json");
  if (!fileLink(target, manifestPath(repo))) return t.skip(NO_FILE_LINKS);
  const r = await runCli(iso, ["connect", "--dir", repo]);
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /repo\.json is a symbolic link, junction or mount point inside the repository/);
  assert.equal(existsSync(target), false, "the target was not created");
});

test("links: an existing .agents/repo.json FILE symlink to a real file is refused and the file left unchanged", async (t) => {
  const iso = isolation();
  const repo = makeRepo(iso, "real-file");
  mkdirSync(join(repo, ".agents"));
  const target = join(iso.root, "elsewhere.json");
  const text = renderManifest({ schema: 1, memory: { repo: "elsewhere" } });
  writeFileSync(target, text);
  if (!fileLink(target, manifestPath(repo))) return t.skip(NO_FILE_LINKS);
  const r = await runCli(iso, ["connect", "--memory-repo", "changed", "--dir", repo]);
  assert.notEqual(r.code, 0);
  assert.equal(readFileSync(target, "utf8"), text);
});

test("links: --project never writes .mcp.json through a junction", async () => {
  const iso = isolation();
  const viaJunction = makeRepo(iso, "mcp-junction");
  const dirTarget = join(iso.root, "mcp-dir-target");
  junction(dirTarget, join(viaJunction, ".mcp.json"));
  const r = await runCli(iso, ["connect", "--project", "--no-skills", "--dir", viaJunction]);
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /\.mcp\.json is a symbolic link, junction or mount point inside the repository/);
  assert.equal(existsSync(dirTarget), false);
});

test("links: --project never writes .mcp.json through a FILE symlink to a real file outside", async (t) => {
  const iso = isolation();
  const viaFile = makeRepo(iso, "mcp-file");
  const fileTarget = join(iso.root, "outside-mcp.json");
  writeFileSync(fileTarget, '{"mcpServers":{}}\n');
  if (!fileLink(fileTarget, join(viaFile, ".mcp.json"))) return t.skip(NO_FILE_LINKS);
  const viaLink = await runCli(iso, ["connect", "--project", "--no-skills", "--dir", viaFile]);
  assert.notEqual(viaLink.code, 0);
  assert.equal(readFileSync(fileTarget, "utf8"), '{"mcpServers":{}}\n', "the outside file is unchanged");
});

test("links: init and proofgit refuse a linked .mcp.json too, before signing in or writing", async () => {
  const iso = isolation();
  const repo = makeRepo(iso, "init-link");
  const target = join(iso.root, "init-target");
  junction(target, join(repo, ".mcp.json"));
  for (const args of [
    ["proofgit", "--dir", repo],
    ["init", "--url", "http://127.0.0.1:9", "--token", "cmem_unused_0123456789abcdef", "--dir", repo],
  ]) {
    const r = await runCli(iso, args);
    assert.notEqual(r.code, 0, args[0]);
    assert.match(r.stderr, /\.mcp\.json is a symbolic link, junction or mount point inside the repository/, args[0]);
    assert.doesNotMatch(r.stdout + r.stderr, /ECONNREFUSED|fetch failed/, `${args[0]} refused before contacting anything`);
  }
  assert.equal(existsSync(target), false);
});

test("links: home config folders may be links; the refusal is only for the repository's own paths", async () => {
  const iso = isolation();
  const repo = makeRepo(iso, "home-links");
  const realCopilot = join(iso.root, "real-copilot-home");
  mkdirSync(realCopilot);
  junction(realCopilot, iso.env.COPILOT_HOME);
  const r = await runCli(iso, ["connect", "--copilot", "--no-skills", "--dir", repo]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(JSON.parse(readFileSync(join(realCopilot, "mcp-config.json"), "utf8")).mcpServers["proofgit-fleet"].url, MCP_URL);
});

// --- Review round 3 -----------------------------------------------------------------------------------

test("manifest: key names that could forge output are counted, never printed; an escaped credential voids the file", () => {
  assert.equal(formatKeyNames(["future", "memory.aliases"]), "future, memory.aliases");
  assert.equal(formatKeyNames(["future", "x\n  manifest      ok", "e\u001b]8;;https://evil.example\u0007"]), "future, 2 other keys with unsafe names");
  assert.equal(formatKeyNames(["a".repeat(65)]), "1 other key with unsafe names");
  // JSON escapes hide a credential from a pattern on the raw text; the parsed names and values do not.
  for (const raw of [
    '{"schema":1,"memory":{"repo":"x"},"cmem\\u005f0123456789abcdef0123":1}',
    '{"schema":1,"future":"cmem\\u005f0123456789abcdef0123"}',
    '{"schema":1,"memory":{"repo":"x","b\\u0065arer abcdefghijkl":true}}',
    '{"schema":1,"future":{"deeper":["mcp\\u005f0123456789abcdef0123"]}}',
  ]) {
    assert.doesNotMatch(raw, /cmem_|mcp_|bearer /, "the raw text holds no plain credential shape");
    const check = validateManifest(raw);
    assert.equal(check.ok, false, raw);
    assert.match(check.errors.join(" "), /credential-shaped/, raw);
  }
});

test("doctor --repo and connect --dry-run print no escape or forged line from a committed key or server name", async () => {
  const iso = isolation();
  const repo = makeRepo(iso, "unsafe-keys");
  mkdirSync(join(repo, ".agents"));
  const hostile = {
    schema: 1,
    memory: { repo: "unsafe-keys" },
    ["x\n  manifest      ok: forged\n  WARN visit https://evil.example"]: 1,
    ["e\u001b]8;;https://evil.example\u0007click\u001b]8;;\u0007"]: 2,
    future: 3,
  };
  writeFileSync(manifestPath(repo), JSON.stringify(hostile));
  // The repository's own .mcp.json names a server too, and that name is printed.
  writeFileSync(join(repo, ".mcp.json"), JSON.stringify({ mcpServers: { "pg\u001b[2J\n  Codex         ok: forged": { type: "http", url: MCP_URL } } }));
  const doctor = await runCli(iso, ["doctor", "--repo", "--no-skills", "--dir", repo]);
  const out = doctor.stdout + doctor.stderr;
  assert.ok(!out.includes("\u001b"), "no ESC byte reaches the terminal");
  assert.doesNotMatch(out, /^\s*(manifest\s+ok: forged|WARN visit|Codex\s+ok: forged)/m, "no forged line");
  assert.doesNotMatch(out, /evil\.example/);
  assert.match(out, /keys this harness does not read are ignored: future, 2 other keys with unsafe names/);
  assert.equal(out.split("\n").filter((l) => /^\s+manifest\s/.test(l)).length, 1, "one manifest line");
  assert.match(out, /Claude Code {3}ok: 'pg\?\[2J\? {2}Codex {9}ok: forged' \(\.mcp\.json\), tokenless/, "the server name is shown on its one line, control characters as ?");

  const dry = await runCli(iso, ["connect", "--proofgit-repo", "BNL/x", "--no-skills", "--dir", repo, "--dry-run"]);
  const dryOut = dry.stdout + dry.stderr;
  assert.equal(dry.code, 0, dry.stderr);
  assert.ok(!dryOut.includes("\u001b"), "no ESC byte in the dry run either");
  assert.doesNotMatch(dryOut, /^\s*(manifest\s+ok: forged|WARN visit|Codex\s+ok: forged)/m);
  assert.match(dryOut, /NOTICE \.agents\/repo\.json: keys this harness does not read are kept as they are: future, 2 other keys with unsafe names/);
});

test("links: what lstat calls a folder but whose real path is elsewhere is refused (an injected fs)", () => {
  const root = resolve(tmp("bnl-realpath-"));
  const folder = { isSymbolicLink: () => false };
  const elsewhere = join(tmpdir(), "another-volume");
  const redirecting = { lstatSync: () => folder, realpathSync: (p) => (resolve(p) === join(root, ".agents") ? elsewhere : resolve(p)) };
  assert.equal(linkInRepo(root, ".agents/repo.json", redirecting), join(root, ".agents"), "a mount point, as realpath sees it");
  const unreadable = {
    lstatSync: () => folder,
    realpathSync: (p) => {
      if (resolve(p) === join(root, ".agents")) throw Object.assign(new Error("no real path"), { code: "ENOENT" });
      return resolve(p);
    },
  };
  assert.equal(linkInRepo(root, ".agents/repo.json", unreadable), join(root, ".agents"), "a real path that cannot be read fails closed");
  // A checkout whose own path is a link: the root's real path is resolved once, and the rest follows it.
  const realRoot = join(tmpdir(), "real-checkout");
  const moved = { lstatSync: () => folder, realpathSync: (p) => join(realRoot, resolve(p).slice(root.length)) };
  assert.equal(linkInRepo(root, ".agents/repo.json", moved), null);
  if (process.platform === "win32") {
    const cased = { lstatSync: () => folder, realpathSync: (p) => resolve(p).replace(".agents", ".Agents") };
    assert.equal(linkInRepo(root, ".agents/repo.json", cased), null, "Windows names compare case-blind");
  }
});

test("links: a real Windows volume mount point, which lstat calls a plain folder, is refused", (t) => {
  if (process.platform !== "win32") return t.skip("volume mount points made with mklink /J are a Windows case");
  // Only a letterless volume this user cannot list is mounted: even something that walked into the
  // mount point could do nothing there. The reparse point itself is removed in finally.
  const volumes = [...execFileSync("mountvol", [], { encoding: "utf8" }).matchAll(/(\\\\\?\\Volume\{[0-9a-fA-F-]+\}\\)\s+\*\*\* NO MOUNT POINTS \*\*\*/g)].map((m) => m[1]);
  const iso = isolation();
  const repo = makeRepo(iso, "mount-point");
  const mp = join(repo, ".agents");
  let made = false;
  try {
    for (const volume of volumes) {
      if (spawnSync("cmd.exe", ["/d", "/c", "mklink", "/J", mp, volume], { encoding: "utf8" }).status !== 0) continue;
      let listable = true;
      try {
        readdirSync(mp);
      } catch {
        listable = false;
      }
      if (lstatSync(mp).isSymbolicLink() || listable) {
        rmdirSync(mp);
        continue;
      }
      made = true;
      break;
    }
    if (!made) return t.skip("no letterless volume this user cannot list, so no safe mount point to test with");
    assert.equal(lstatSync(mp).isSymbolicLink(), false, "lstat calls it a plain folder: the case the real-path check is for");
    assert.equal(linkInRepo(repo, ".agents/repo.json"), mp);
    assert.throws(() => planConnect(input(iso, repo), deps(iso)), /junction or mount point inside the repository/);
    const report = repoDoctor(doctorInput(iso, repo, { skills: false }));
    assert.match(report.failures.join("\n"), /repository: .*\.agents is a symbolic link, junction or mount point/);
  } finally {
    if (made) rmdirSync(mp); // the reparse point only, never what it mounts
  }
});

test("links: proofgit and init check --dir from the repository root, so a --dir through a committed link is refused", async (t) => {
  const iso = isolation();
  const repo = makeRepo(iso, "dir-link");
  const outside = join(iso.root, "outside-tools");
  mkdirSync(outside);
  junction(outside, join(repo, "tools"));
  for (const args of [
    ["proofgit", "--dir", join(repo, "tools")],
    ["init", "--url", "http://127.0.0.1:9", "--token", "cmem_unused_0123456789abcdef", "--dir", join(repo, "tools")],
  ]) {
    const r = await runCli(iso, args);
    assert.notEqual(r.code, 0, args[0]);
    assert.match(r.stderr, /tools is a symbolic link, junction or mount point inside the repository/, args[0]);
  }
  assert.deepEqual(readdirSync(outside), [], "nothing was written outside the repository");

  // Outside any checkout, --dir is the user's own choice, links and all, as before.
  const target = join(iso.root, "plain-target");
  mkdirSync(target);
  const viaLink = join(iso.root, "plain-link");
  junction(target, viaLink);
  if (findRepoRoot(viaLink) !== null) return t.skip("this machine's temp folder is inside a git checkout");
  const plain = await runCli(iso, ["proofgit", "--dir", viaLink]);
  assert.equal(plain.code, 0, plain.stderr);
  assert.ok(existsSync(join(target, ".mcp.json")));
});

test("skills: Claude Code's proofmem-memory installed for another repository is left alone, with no advice to delete it", () => {
  const iso = isolation();
  const repoA = makeRepo(iso, "repo-a");
  writeFileSync(join(repoA, ".mcp.json"), JSON.stringify({ mcpServers: { proofmem: PROOFMEM_ENTRY } }));
  apply(planConnect(input(iso, repoA), deps(iso)).changes, false);
  assert.ok(existsSync(join(iso.paths.claudeSkills, "proofmem-memory", SKILL_MARKER)), "repository A's ProofMEM installed it");
  const planB = planConnect(input(iso, makeRepo(iso, "repo-b")), deps(iso));
  const notes = planB.notices.join("\n");
  assert.match(notes, /Claude Code has no ProofMEM server in this repository, so proofmem-memory is not installed for it here; the copy in .* serves every repository, so it is left as it is/);
  assert.doesNotMatch(notes, /delete the folder/, "repository A still needs it");
  assert.ok(!planB.changes.some((c) => c.path.includes("proofmem-memory") && c.remove));

  // Codex's MCP config is the user's alone, so there the advice stands.
  giveServers(iso, "Codex", { proofmem: PROOFMEM_ENTRY });
  apply(planConnect(input(iso, repoA, { codex: true }), deps(iso)).changes, false);
  giveServers(iso, "Codex", {});
  const codex = planConnect(input(iso, repoA, { codex: true }), deps(iso)).notices.join("\n");
  assert.match(codex, /proofmem-memory is a copy this CLI installed, but Codex has no ProofMEM server: delete the folder if it no longer uses ProofMEM/);
});

// --- gt, the CLI proofgit-workflow drives: detected, never required, never fetched --------------------

/** Put a fake Gitea `gt` (fixtures/fake-gt.mjs) first on the isolated PATH; returns its call log. */
function addFakeGt(iso) {
  if (process.platform === "win32") {
    writeFileSync(join(iso.bin, "gt.cmd"), `@echo off\r\n"${process.execPath}" "${FAKE_GT}" %*\r\n`);
  } else {
    writeFileSync(join(iso.bin, "gt"), `#!/bin/sh\nexec "${process.execPath}" "${FAKE_GT}" "$@"\n`);
    chmodSync(join(iso.bin, "gt"), 0o755);
  }
  return join(iso.root, "gt-argv.log");
}
const gtCalls = (log) => (readIfExists(log) ?? "").split("\n").filter(Boolean).map((l) => JSON.parse(l));

test("gt: found on PATH, asked only for its version, and only the version it parsed is ever shown", () => {
  const iso = isolation();
  const dir = join(iso.root, "path-dir");
  mkdirSync(dir);
  const env = { PATH: dir, PATHEXT: ".EXE;.CMD" };
  assert.deepEqual(gtStatus(env, () => { throw new Error("nothing is on PATH, so nothing may run"); }), { state: "missing" });
  const bin = join(dir, process.platform === "win32" ? "gt.exe" : "gt");
  writeFileSync(bin, "");
  const calls = [];
  const answering = (stdout, status = 0) => (path) => (args) => {
    calls.push([path, args]);
    return { status, stdout, stderr: "" };
  };
  assert.deepEqual(gtStatus(env, answering("gt version 2.0.0 (2026-11-18)\nhttps://gitea.com/gitea/cli/releases/tag/v2.0.0\n")), { state: "found", path: bin, version: "2.0.0" });
  assert.deepEqual(calls, [[bin, ["--version"]]], "the one command run is `gt --version`");
  assert.equal(gtStatus(env, answering("gt version 2.4.0-rc.1;rm -rf /\n")).version, "2.4.0-rc.1", "nothing after the version is kept");
  assert.deepEqual(gtStatus(env, answering("1.4.3\n")), { state: "other", path: bin }, "another program called gt (Graphite's CLI answers a bare number)");
  assert.equal(gtStatus(env, answering("gt version 2.0.0\n", 1)).state, "other", "a gt that fails");

  assert.equal(GT_DOWNLOADS, "https://dl.gitea.com/gitea-cli/");
  assert.equal(gtLine({ state: "found", path: bin, version: "2.0.0" }), "gt 2.0.0 found");
  assert.equal(gtLine({ state: "found", path: bin, version: "3.1.0" }), "gt 3.1.0 found");
  assert.equal(
    gtLine({ state: "found", path: bin, version: "0.1.0" }),
    "gt 0.1.0 found; the proofgit-workflow skill uses gt 2.0.0's commands, so get a newer release from https://dl.gitea.com/gitea-cli/"
  );
  const install = "install Gitea's CLI from https://dl.gitea.com/gitea-cli/ and check the file against the .sha256 beside it (the proofgit-workflow skill uses it; this CLI never downloads it)";
  assert.equal(gtLine({ state: "missing" }), `gt not found: ${install}`);
  assert.equal(gtLine({ state: "other", path: bin }), `the gt at ${bin} did not answer \`gt --version\` as Gitea's CLI does: ${install}`);
  // gt's own release check (it asks gitea.com) and its extensions are off; the rest of the environment is kept.
  assert.deepEqual(gtEnv({ KEEP: "x", GITEA_CLI_NO_UPDATE_NOTIFIER: "" }), { KEEP: "x", GITEA_CLI_NO_UPDATE_NOTIFIER: "1", GITEA_CLI_NO_EXTENSIONS: "1" });
  // Detection only: nothing in it can download or reach a server.
  assert.doesNotMatch(readFileSync(new URL("../dist/gt.js", import.meta.url), "utf8"), /\bfetch\(|node:https?\b|node:net\b|["'`]upgrade["'`]/);
});

test("gt: doctor --repo gives it one information line, and changes no failure or warning whatever it says", () => {
  const iso = isolation();
  const repo = makeRepo(iso, "gt-doctor");
  const base = repoDoctor(doctorInput(iso, repo));
  assert.equal(line(base, "gt"), "", "no line unless the caller detected gt");
  for (const gt of [{ state: "missing" }, { state: "other", path: "/x/gt" }, { state: "found", path: "/x/gt", version: "0.1.0" }, { state: "found", path: "/x/gt", version: "2.0.0" }]) {
    const report = repoDoctor(doctorInput(iso, repo, { gt }));
    assert.equal(line(report, "gt"), gtLine(gt), JSON.stringify(gt));
    assert.deepEqual(report.failures, base.failures, `${JSON.stringify(gt)}: never a failure`);
    assert.deepEqual(report.warnings, base.warnings, `${JSON.stringify(gt)}: never a warning`);
  }
});

test("gt: connect and both doctors print whether Gitea's gt is on PATH, run only `gt --version` with its release check off, and never fail on it", async () => {
  const iso = isolation();
  const repo = makeRepo(iso, "gt-line");
  const missing = await runCli(iso, ["connect", "--dir", repo, "--proofgit-repo", "BNL/gt-line"]);
  assert.equal(missing.code, 0, missing.stdout + missing.stderr);
  assert.match(missing.stdout, /^ {2}gt {8}gt not found: install Gitea's CLI from https:\/\/dl\.gitea\.com\/gitea-cli\/ and check the file against the \.sha256 beside it \(the proofgit-workflow skill uses it; this CLI never downloads it\)$/m);
  const doctorMissing = await runCli(iso, ["doctor", "--repo", "--dir", repo]);
  assert.equal(doctorMissing.code, 0, `no gt is not a failure: ${doctorMissing.stdout}${doctorMissing.stderr}`);
  assert.match(doctorMissing.stdout, /^ {2}gt {12}gt not found: install Gitea's CLI from https:\/\/dl\.gitea\.com\/gitea-cli\//m);
  assert.doesNotMatch(doctorMissing.stdout, /^ {2}WARN .*\bgt\b/m, "and not a warning");
  assert.match(doctorMissing.stdout, /This repository is connected\./);
  const pg = await runCli(iso, ["proofgit", "--dir", repo]);
  assert.equal(pg.code, 0, pg.stderr);
  const plainMissing = await runCli(iso, ["doctor", "--dir", repo]);
  assert.equal(plainMissing.code, 0, `no gt is not a failure of the plain doctor either: ${plainMissing.stdout}${plainMissing.stderr}`);
  assert.match(plainMissing.stdout, /^ {2}gt {12}gt not found: install Gitea's CLI from https:\/\/dl\.gitea\.com\/gitea-cli\//m);
  assert.doesNotMatch(plainMissing.stdout, /^ {2}WARN .*\bgt\b/m);
  assert.match(plainMissing.stdout, /Installation is healthy\./);

  const log = addFakeGt(iso);
  const extra = { FAKE_GT_LOG: log };
  const found = await runCli(iso, ["doctor", "--repo", "--dir", repo], extra);
  assert.equal(found.code, 0, found.stdout + found.stderr);
  assert.match(found.stdout, /^ {2}gt {12}gt 2\.0\.0 found$/m);
  const dry = await runCli(iso, ["connect", "--dir", repo, "--dry-run"], extra);
  assert.equal(dry.code, 0, dry.stdout + dry.stderr);
  assert.match(dry.stdout, /^ {2}gt {8}gt 2\.0\.0 found$/m);
  const plain = await runCli(iso, ["doctor", "--dir", repo], extra);
  assert.equal(plain.code, 0, plain.stdout + plain.stderr);
  assert.match(plain.stdout, /^ {2}gt {12}gt 2\.0\.0 found$/m);
  assert.match(plain.stdout, /Installation is healthy\./);
  const calls = gtCalls(log);
  assert.equal(calls.length, 3, "one `gt --version` for each run that found it");
  for (const call of calls) assert.deepEqual(call, { args: ["--version"], noUpdateNotifier: "1", noExtensions: "1" });

  // An old gt, another program called gt, a broken one: still information, never a failure.
  const cases = [
    ["0.1.0", /^ {2}gt {12}gt 0\.1\.0 found; the proofgit-workflow skill uses gt 2\.0\.0's commands, so get a newer release from https:\/\/dl\.gitea\.com\/gitea-cli\/$/m],
    ["graphite", /^ {2}gt {12}the gt at .+ did not answer `gt --version` as Gitea's CLI does: install Gitea's CLI from /m],
    ["broken", /^ {2}gt {12}the gt at .+ did not answer `gt --version` as Gitea's CLI does/m],
  ];
  for (const [version, want] of cases) {
    const r = await runCli(iso, ["doctor", "--repo", "--dir", repo], { ...extra, FAKE_GT_VERSION: version });
    assert.equal(r.code, 0, `${version}: ${r.stdout}${r.stderr}`);
    assert.match(r.stdout, want, version);
  }
});
