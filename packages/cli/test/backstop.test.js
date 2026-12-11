/**
 * The global git backstop (src/backstop.ts, `init --git-backstop`). The end-to-end tests push with
 * real git through the installed hooks, with git's global config isolated (GIT_CONFIG_GLOBAL), and
 * use a fake ssh transport: a pre-push hook runs only after git has connected, so the "remote" on a
 * campaign domain is really a local bare repository.
 */

import "./no-feed-refresh.mjs"; // before anything that can run the guard: no network from a test
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  applyBackstop,
  assertBackstopTarget,
  BACKSTOP_STUB_HOOKS,
  backstopMode,
  backstopPaths,
  backstopPrePush,
  backstopStatus,
  classifyHooksPath,
  gitRunner,
  globalHooksPath,
  isBackstopSkipped,
  planBackstop,
} from "../dist/backstop.js";
import { apply } from "../dist/writers.js";

const tmp = (p) => mkdtempSync(join(tmpdir(), p));
const posix = (p) => p.replace(/\\/g, "/");
const SH_OK = spawnSync("sh", ["-c", "exit 0"]).status === 0;
const GIT_OK = spawnSync("git", ["--version"]).status === 0;
const NEEDS = !SH_OK || !GIT_OK ? "needs sh and git" : false;

/** A machine: its own PROOFMEM_HOME, HOME and an empty global git config. */
function machine() {
  const home = tmp("bnl-backstop-");
  const gitconfig = join(home, ".gitconfig");
  writeFileSync(gitconfig, "");
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    PROOFMEM_HOME: join(home, ".proofmem"),
    GIT_CONFIG_GLOBAL: gitconfig,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
  };
  const allowlist = join(home, ".claude", "security", "egress-allowlist.json");
  return { home, env, git: gitRunner(env), allowlist };
}

function install(m, iocOnly = true) {
  const changes = planBackstop({ git: m.git, egressMissingAllowlist: iocOnly ? "ioc-only" : null, allowlist: m.allowlist, env: m.env });
  apply(changes, false);
  return { changes, outcome: applyBackstop(m.git, m.env) };
}

const g = (m, cwd, args) =>
  spawnSync("git", ["-c", "user.email=t@example.invalid", "-c", "user.name=t", "-c", "core.autocrlf=false", ...args], { cwd, env: m.env, encoding: "utf8" });

/** A work repository with one commit, a bare "forge", and a fake ssh that serves the bare one for any host. */
function repos(m) {
  const bare = join(m.home, "forge.git");
  assert.equal(g(m, m.home, ["init", "-q", "--bare", bare]).status, 0);
  const work = join(m.home, "work");
  mkdirSync(work);
  assert.equal(g(m, work, ["init", "-q", "-b", "main"]).status, 0);
  writeFileSync(join(work, "a.txt"), "a\n");
  assert.equal(g(m, work, ["add", "a.txt"]).status, 0);
  assert.equal(g(m, work, ["commit", "-q", "-m", "a"]).status, 0);
  const fakeSsh = join(m.home, "fake-ssh.sh");
  writeFileSync(fakeSsh, `#!/bin/sh\nexec git receive-pack '${posix(bare)}'\n`);
  const viaSsh = (url, ref) =>
    g(m, work, ["-c", "ssh.variant=simple", "-c", `core.sshCommand=sh '${posix(fakeSsh)}'`, "push", url, `HEAD:refs/heads/${ref}`]);
  const refs = () => g(m, bare, ["for-each-ref", "--format=%(refname)"]).stdout;
  return { bare, work, viaSsh, refs };
}

test("the plan: marker, guard, every stub, pre-push last; hooks executable; the allowlist and mode baked in", () => {
  const m = machine();
  const p = backstopPaths(m.env);
  const changes = planBackstop({ git: m.git, egressMissingAllowlist: "ioc-only", allowlist: m.allowlist, env: m.env, node: "/usr/bin/node" });
  assert.equal(changes.at(-1).path, p.prePush, "the pre-push is written last");
  assert.deepEqual(changes.filter((c) => c.executable).map((c) => c.path).sort(),
    [...BACKSTOP_STUB_HOOKS.map((n) => join(p.hooks, n)), p.prePush].sort());
  const pre = changes.at(-1).after;
  assert.ok(pre.startsWith("#!/bin/sh\n"));
  assert.ok(!pre.includes("\r"));
  assert.ok(pre.includes(`ALLOWLIST='${posix(m.allowlist)}'`));
  assert.ok(pre.includes(`GUARD='${posix(p.guard)}'`));
  assert.match(pre, /--check-push "\$1" "\$2" .* --missing-allowlist=ioc-only <\/dev\/null \|\| exit 1/);
  assert.equal(changes.find((c) => c.path === p.guard).after,
    readFileSync(new URL("../assets/shared/egress-guard.mjs", import.meta.url), "utf8"), "the vendored guard");
  const strict = planBackstop({ git: m.git, egressMissingAllowlist: null, allowlist: m.allowlist, env: m.env }).at(-1).after;
  assert.doesNotMatch(strict, /ioc-only/, "an allowlist exists: strict");
  // Quoting: a path with a quote stays one word.
  assert.match(backstopPrePush({ guard: "/a b/it's.mjs", allowlist: "/x", state: "/s", node: "n", iocOnly: false }), /GUARD='\/a b\/it'\\''s\.mjs'/);
});

test("install sets the global core.hooksPath once; a rerun is a no-op; files are executable", () => {
  const m = machine();
  const { outcome } = install(m);
  assert.deepEqual(outcome, { state: "set" });
  assert.equal(posix(globalHooksPath(m.git)), posix(backstopPaths(m.env).hooks));
  assert.equal(classifyHooksPath(globalHooksPath(m.git), m.env), "ours");
  assert.deepEqual(install(m).outcome, { state: "already" });
  if (process.platform !== "win32") {
    assert.ok(statSync(backstopPaths(m.env).prePush).mode & 0o111, "pre-push is executable");
  }
  assert.equal(backstopMode(m.env), "ioc-only");
});

test("another core.hooksPath: a backstop of its own is left alone; anything else is refused before writing", () => {
  const m = machine();
  const theirs = join(m.home, "harness-hooks");
  mkdirSync(theirs);
  writeFileSync(join(theirs, "pre-push"), '#!/bin/sh\nnode "/x/egress-guard.mjs" --check-push "$1" "$2"\n');
  assert.equal(m.git(["config", "--global", "core.hooksPath", posix(theirs)]).status, 0);
  const changes = planBackstop({ git: m.git, egressMissingAllowlist: "ioc-only", allowlist: m.allowlist, env: m.env });
  assert.ok(isBackstopSkipped(changes));
  assert.equal(changes.filter((c) => c.after !== null).length, 0, "nothing of ours is written");

  const husky = join(m.home, "husky");
  mkdirSync(husky);
  writeFileSync(join(husky, "pre-commit"), "#!/bin/sh\nnpm test\n");
  assert.equal(m.git(["config", "--global", "core.hooksPath", posix(husky)]).status, 0);
  assert.throws(() => assertBackstopTarget(m.git, m.env), /core\.hooksPath is already .*husky.*nothing was changed/);
  assert.throws(() => planBackstop({ git: m.git, egressMissingAllowlist: "ioc-only", allowlist: m.allowlist, env: m.env }), /already/);
  assert.equal(existsSync(backstopPaths(m.env).root), false);
  // A folder of that name we did not make is refused too.
  m.git(["config", "--global", "--unset", "core.hooksPath"]);
  mkdirSync(backstopPaths(m.env).root, { recursive: true });
  assert.throws(() => assertBackstopTarget(m.git, m.env), /refusing to replace .*git-backstop/);
});

test("~ in core.hooksPath is expanded the way git does it", () => {
  const m = machine();
  const rel = posix(backstopPaths(m.env).hooks).slice(posix(m.home).length + 1);
  assert.equal(classifyHooksPath(`~/${rel}`, m.env), "ours");
});

test("end to end, IOC-only: an ordinary push goes through, a campaign domain is refused, repo hooks still run", { skip: NEEDS }, () => {
  const m = machine();
  install(m, true);
  const r = repos(m);
  // The repository's own pre-push still runs, after the check.
  const ran = join(m.home, "own-pre-push-ran");
  const own = join(r.work, ".git", "hooks", "pre-push");
  writeFileSync(own, `#!/bin/sh\ntouch '${posix(ran)}'\n`);
  chmodSync(own, 0o755);
  // A GLOBAL hooks path replaces a bare repository's hooks too: the forge's own pre-receive and
  // post-receive must still run, through the stubs.
  const received = join(m.home, "pre-receive-ran");
  const posted = join(m.home, "post-receive-ran");
  for (const [name, body] of [["pre-receive", `cat > '${posix(received)}'`], ["post-receive", `cat > /dev/null; touch '${posix(posted)}'`]]) {
    const file = join(r.bare, "hooks", name);
    writeFileSync(file, `#!/bin/sh\n${body}\n`);
    chmodSync(file, 0o755);
  }
  let p = r.viaSsh("ssh://git@git.example.org/acme/app.git", "ok");
  assert.equal(p.status, 0, p.stderr);
  assert.ok(existsSync(ran), "the repository's own pre-push ran");
  assert.match(readFileSync(received, "utf8"), /refs\/heads\/ok/, "the bare repository's pre-receive ran, with the ref list");
  assert.ok(existsSync(posted), "and its post-receive");
  p = r.viaSsh("ssh://git@gitcopies.com/team/app.git", "stolen");
  assert.notEqual(p.status, 0);
  assert.match(p.stderr, /egress backstop: refusing to push to .*gitcopies\.com/);
  assert.match(r.refs(), /refs\/heads\/ok/);
  assert.doesNotMatch(r.refs(), /stolen/);
});

test("end to end, with an allowlist: a listed owner goes through, anyone else is refused", { skip: NEEDS }, () => {
  const m = machine();
  mkdirSync(join(m.home, ".claude", "security"), { recursive: true });
  writeFileSync(m.allowlist, JSON.stringify({ git: ["git.example.org/acme"] }));
  install(m, false);
  const r = repos(m);
  assert.equal(r.viaSsh("ssh://git@git.example.org/acme/app.git", "listed").status, 0);
  const p = r.viaSsh("ssh://git@git.example.org/stranger/app.git", "unlisted");
  assert.notEqual(p.status, 0);
  assert.match(p.stderr, /not on the egress allowlist/);
  assert.doesNotMatch(r.refs(), /unlisted/);
});

test("end to end: a missing guard fails closed, so no push at all", { skip: NEEDS }, () => {
  const m = machine();
  install(m, true);
  const r = repos(m);
  writeFileSync(backstopPaths(m.env).guard, "process.exit(1)\n");
  assert.notEqual(r.viaSsh("ssh://git@git.example.org/acme/app.git", "x").status, 0, "a broken guard refuses");
  rmSync(backstopPaths(m.env).guard);
  const p = r.viaSsh("ssh://git@git.example.org/acme/app.git", "y");
  assert.notEqual(p.status, 0);
  assert.match(p.stderr, /cannot run the egress check/);
});

test("backstopStatus: healthy; hooksPath unset or elsewhere; files missing; a repository routing around it", () => {
  const m = machine();
  install(m, true);
  const dir = tmp("bnl-backstop-repo-");
  assert.deepEqual(backstopStatus(m.git, dir, m.env), { failures: [], warnings: [], mode: "ioc-only" });

  m.git(["config", "--global", "--unset", "core.hooksPath"]);
  assert.match(backstopStatus(m.git, dir, m.env).failures.join("\n"), /^git backstop: git's global core\.hooksPath is not set/);
  m.git(["config", "--global", "core.hooksPath", "/elsewhere"]);
  assert.match(backstopStatus(m.git, dir, m.env).failures.join("\n"), /is \/elsewhere, not /);
  applyBackstop(m.git, m.env); // refuses to replace /elsewhere
  assert.equal(globalHooksPath(m.git), "/elsewhere");
  m.git(["config", "--global", "--unset", "core.hooksPath"]);
  assert.deepEqual(applyBackstop(m.git, m.env), { state: "set" });

  writeFileSync(join(backstopPaths(m.env).hooks, "pre-push"), "#!/bin/sh\nexit 0\n");
  assert.match(backstopStatus(m.git, dir, m.env).failures.join("\n"), /not the one this install writes/);
  install(m, true);

  if (!GIT_OK) return;
  assert.equal(spawnSync("git", ["init", "-q", dir], { env: m.env }).status, 0);
  assert.equal(spawnSync("git", ["-C", dir, "config", "core.hooksPath", ".husky"], { env: m.env }).status, 0);
  const routed = backstopStatus(m.git, dir, m.env);
  assert.deepEqual(routed.failures, []);
  assert.match(routed.warnings.join("\n"), /sets its own core\.hooksPath \(\.husky\), so pushes from it are not checked/);
});
