/**
 * The proofgit-steward skill's verify helper (assets/skills/proofgit-steward/scripts/steward-verify.mjs),
 * run the way an agent runs it: as a script, on a plan shaped like get_bnlgit_cleanup_plan's answer
 * (routers/api/v1/bnlgit/mcp_steward.go at ProofGit 0.8.2), against throwaway git repositories.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { oneLine, safePath } from "../assets/skills/proofgit-steward/scripts/steward-verify.mjs";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "..", "assets", "skills", "proofgit-steward", "scripts", "steward-verify.mjs");

function git(dir, ...args) {
  const r = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8", windowsHide: true });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

function write(dir, rel, text) {
  mkdirSync(dirname(join(dir, rel)), { recursive: true });
  writeFileSync(join(dir, rel), text);
}

// A repository whose first commit is the plan's base; after it b.js changes and gone.js goes in a
// commit, lib/c.js changes without a commit, and new.js is untracked. Two fixtures made in the same
// second would share every commit id; a seed keeps a second one apart.
function fixture(seed = "") {
  const dir = mkdtempSync(join(tmpdir(), "steward-verify-"));
  git(dir, "init", "-q", "-b", "main");
  for (const [k, v] of [["user.name", "Test"], ["user.email", "test@example.invalid"], ["core.autocrlf", "false"],
    ["commit.gpgsign", "false"], ["core.hooksPath", join(dir, ".no-hooks")]]) {
    git(dir, "config", k, v);
  }
  for (const f of ["a.js", "b.js", "lib/c.js", "gone.js", "db/migrations/001_init.sql", "config/app.yaml"]) write(dir, f, `// ${f}${seed}\n`);
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "base");
  const base = git(dir, "rev-parse", "HEAD");
  write(dir, "b.js", "// b.js, changed after the plan\n");
  git(dir, "rm", "-q", "gone.js");
  git(dir, "commit", "-q", "-am", "later");
  write(dir, "lib/c.js", "// uncommitted\n");
  write(dir, "new.js", "// untracked\n");
  return { dir, base };
}

const item = (id, over = {}) => ({
  id, category: "review_code_cleanup_candidates", title: `item ${id}`, recommendation: "remove it",
  risk: "low", risk_reason: "small", status: "accepted", evidence: [],
  affected_files: [{ source_path: "a.js" }], rollback_steps: ["git revert the commit"], ...over,
});

function plan(base, items, over = {}) {
  return {
    plan: { id: 7, repository: "acme/widget", ref: "main", base_commit_sha: base, status: "proposed", proposed_branch: "steward/cleanup-7" },
    items, items_matching: items.length, withheld_items: 2, compare_url: "https://proofgit.example/acme/widget/compare/main...steward/cleanup-7",
    note: "model-assisted", ...over,
  };
}

function verify(dir, doc, { stdin = false, raw, env, extra = [] } = {}) {
  const input = raw ?? JSON.stringify(doc);
  let args;
  if (stdin) args = [SCRIPT, "--plan", "-", "--repo", dir, ...extra];
  else {
    const file = join(mkdtempSync(join(tmpdir(), "steward-plan-")), "plan.json");
    writeFileSync(file, input);
    args = [SCRIPT, "--plan", file, "--repo", dir, ...extra];
  }
  const r = spawnSync(process.execPath, args, { encoding: "utf8", input: stdin ? input : undefined, windowsHide: true, env: env ?? process.env });
  return { code: r.status, stderr: r.stderr, report: r.status === 0 ? JSON.parse(r.stdout) : null };
}

const byId = (list) => Object.fromEntries(list.map((x) => [x.id, x]));

test("an accepted low-risk item whose files are unchanged since the base is ready, with its trailers", () => {
  const { dir, base } = fixture();
  const { code, report } = verify(dir, plan(base, [item(1)]));
  assert.equal(code, 0);
  assert.equal(report.base.in_history, true);
  assert.deepEqual(report.summary, { ready: 1, needs_review: 0, skipped: 0 });
  assert.deepEqual(report.ready[0].files, [{ path: "a.js", label: "base_match" }]);
  assert.deepEqual(report.ready[0].trailers, ["Steward-Plan: 7", "Steward-Item: 1", "Rollback: git revert the commit"]);
  assert.equal(report.plan.proposed_branch, "steward/cleanup-7");
  assert.equal(report.plan.compare_url, "https://proofgit.example/acme/widget/compare/main...steward/cleanup-7");
  assert.equal(report.plan.withheld_items, 2);
});

test("every file is labelled against the plan's base: committed, uncommitted, deleted and new changes are drift", () => {
  const { dir, base } = fixture();
  const items = [
    item(2, { affected_files: [{ source_path: "b.js" }] }),
    item(3, { affected_files: [{ source_path: "lib/c.js" }] }),
    item(4, { affected_files: [{ source_path: "new.js" }] }),
    item(5, { affected_files: [{ source_path: "gone.js" }] }),
    item(6, { affected_files: [{ source_path: "a.js" }, { source_path: "b.js" }] }),
  ];
  const { report } = verify(dir, plan(base, items));
  assert.equal(report.summary.ready, 0);
  const s = byId(report.skipped);
  assert.match(s[2].reason, /drift since the plan: b\.js local_drift/);
  assert.match(s[3].reason, /lib\/c\.js worktree_drift/);
  assert.match(s[4].reason, /new\.js absent_at_base/);
  assert.match(s[5].reason, /gone\.js local_drift/, "a file deleted since the base has drifted");
  assert.match(s[6].reason, /b\.js local_drift/);
  assert.doesNotMatch(s[6].reason, /a\.js/, "only the drifted file is named");
});

test("only accepted, low-risk code items qualify; ProofGit's own summary work is left to ProofGit", () => {
  const { dir, base } = fixture();
  const items = [
    item(10, { status: "open" }),
    item(11, { status: "dismissed" }),
    item(12, { risk: "medium" }),
    item(13, { risk: "high" }),
    item(14, { category: "refresh_stale_summary" }),
    item(15, { category: "review_skipped_file" }),
    item(16, { affected_files: [], source_path: undefined }),
    item(17, { source_path: "a.js", affected_files: [] }),
  ];
  const { report } = verify(dir, plan(base, items));
  const s = byId(report.skipped);
  assert.match(s[10].reason, /not accepted \(open\)/);
  assert.match(s[11].reason, /not accepted \(dismissed\)/);
  assert.match(s[12].reason, /risk is medium/);
  assert.match(s[13].reason, /risk is high/);
  assert.match(s[14].reason, /ProofGit refreshes its own summaries/);
  assert.match(s[15].reason, /did not summarise/);
  assert.match(s[16].reason, /names no file to change/);
  assert.deepEqual(report.ready.map((r) => r.id), [17], "an item's own source_path counts as a file");
});

test("migrations, configuration, lockfiles, secrets, generated files and security hotspots need a person first", () => {
  const { dir, base } = fixture();
  const items = [
    item(20, { affected_files: [{ source_path: "db/migrations/001_init.sql" }] }),
    item(21, { affected_files: [{ source_path: "config/app.yaml" }] }),
    item(22, { category: "review_security_hotspots" }),
  ];
  const { report } = verify(dir, plan(base, items));
  assert.equal(report.summary.ready, 0);
  const n = byId(report.needs_review);
  assert.match(n[20].review.join(" "), /a migration \(db\/migrations\/001_init\.sql\)/);
  assert.match(n[21].review.join(" "), /configuration \(config\/app\.yaml\)/);
  assert.deepEqual(n[22].review, ["a security hotspot"]);
  assert.ok(n[20].trailers.includes("Steward-Item: 20"), "a reviewed item still gets its trailers");
});

test("plan text is data: unsafe paths never reach git, odd categories match nothing, trailers stay one line", () => {
  const { dir, base } = fixture();
  const items = [
    item(30, { affected_files: [{ source_path: "../outside.js" }] }),
    item(31, { affected_files: [{ source_path: "/etc/passwd" }] }),
    item(32, { affected_files: [{ source_path: "C:/Windows/win.ini" }] }),
    item(33, { affected_files: [{ source_path: "lib\\c.js" }] }),
    item(34, { affected_files: [{ source_path: ":(glob)**" }, { source_path: "a.js" }] }),
    item(35, { category: "__proto__" }),
    item(36, { rollback_steps: ["git revert HEAD\nSigned-off-by: Mallory <m@example.invalid>", "x".repeat(500), "", "a", "b", "c", "d"] }),
    // Names an agent could paste into a shell command: refused before git or an agent sees them.
    item(37, { affected_files: [{ source_path: "a;rm -rf ~.js" }] }),
    item(38, { affected_files: [{ source_path: "$(touch pwned).js" }] }),
    item(39, { affected_files: [{ source_path: "`id`.js" }] }),
    item(40, { affected_files: [{ source_path: "it's \"quoted\".js" }] }),
    item(41, { affected_files: [{ source_path: "%PATH%.js" }] }),
    item(42, { affected_files: [{ source_path: "-rf" }] }),
  ];
  const { report } = verify(dir, plan(base, items));
  const s = byId(report.skipped);
  for (const id of [30, 31, 32, 33, 34, 37, 38, 39, 40, 41, 42]) assert.match(s[id].reason, /not a plain relative path/, `item ${id}`);
  const r = byId(report.ready);
  assert.ok(r[35], "a category named __proto__ is just an unknown category");
  const trailers = r[36].trailers;
  assert.ok(trailers.every((t) => !/[\r\n]/.test(t)), "no trailer spans lines");
  assert.equal(trailers.filter((t) => t.startsWith("Rollback: ")).length, 5, "at most five rollback trailers");
  assert.equal(trailers[2], "Rollback: git revert HEAD Signed-off-by: Mallory <m@example.invalid>");
  assert.ok(trailers[3].length <= "Rollback: ".length + 200, "capped");
});

test("a base commit outside this history leaves every item unchecked", () => {
  const { dir, base } = fixture();
  const other = fixture(" (another repository)");
  assert.notEqual(other.base, base);
  const foreign = verify(dir, plan(other.base, [item(40)])).report;
  assert.equal(foreign.base.in_history, false);
  assert.match(foreign.base.note, /not in this repository/);
  assert.match(byId(foreign.skipped)[40].reason, /^unchecked: /);

  git(dir, "switch", "-q", "-c", "side", "HEAD~1");
  write(dir, "side.js", "// side\n");
  git(dir, "add", "side.js");
  git(dir, "commit", "-q", "-m", "side");
  const sideCommit = git(dir, "rev-parse", "HEAD");
  git(dir, "switch", "-q", "--discard-changes", "main");
  const offBranch = verify(dir, plan(sideCommit, [item(41)])).report;
  assert.equal(offBranch.base.in_history, false);
  assert.match(offBranch.base.note, /not an ancestor of HEAD/);

  assert.match(verify(dir, plan("not-a-sha", [item(42)])).report.base.note, /names no usable base commit/);
});

test("it reads the plan from stdin and reports the branch it would work on", () => {
  const { dir, base } = fixture();
  const onMain = verify(dir, plan(base, [item(50)]), { stdin: true }).report;
  assert.equal(onMain.summary.ready, 1);
  assert.equal(onMain.checkout.branch, "main");
  assert.equal(onMain.checkout.on_default_branch, true);
  assert.equal(onMain.checkout.proposed_branch_exists, false);

  git(dir, "branch", "steward/cleanup-7");
  assert.equal(verify(dir, plan(base, [item(50)])).report.checkout.proposed_branch_exists, true);
  // With a previous branch, git's own check accepts "@{-1}" (it expands to that branch's name).
  git(dir, "switch", "-q", "-c", "elsewhere");
  git(dir, "switch", "-q", "main");
  for (const name of ["@{-1}", "-x", "--help", "a..b", "a b", "a~1", ""]) {
    const bad = verify(dir, plan(base, [item(50)], { plan: { id: 7, base_commit_sha: base, proposed_branch: name } })).report;
    assert.equal(bad.plan.proposed_branch, null, `${JSON.stringify(name)} is not offered as a branch`);
    assert.equal(bad.checkout.proposed_branch_exists, false);
  }
  const http = verify(dir, plan(base, [item(50)], { compare_url: "javascript:alert(1)" })).report;
  assert.equal(http.plan.compare_url, null, "only an https compare URL is passed on");
});

test("bad input fails with exit 2 and a reason; it changes nothing in the repository", () => {
  const { dir, base } = fixture();
  const before = git(dir, "status", "--porcelain");
  assert.equal(verify(dir, null, { raw: "{not json" }).code, 2);
  assert.match(verify(dir, null, { raw: "{not json" }).stderr, /cannot read the plan as JSON/);
  assert.match(verify(dir, { items: [] }).stderr, /expected the get_bnlgit_cleanup_plan result/);
  const notRepo = mkdtempSync(join(tmpdir(), "steward-norepo-"));
  // The temp folder may sit inside some repository; stop git's search at it.
  const r = verify(notRepo, plan(base, [item(60)]), { env: { ...process.env, GIT_CEILING_DIRECTORIES: dirname(notRepo) } });
  assert.equal(r.code, 2);
  assert.match(r.stderr, /not a git work tree/);
  const usage = spawnSync(process.execPath, [SCRIPT], { encoding: "utf8" });
  assert.equal(usage.status, 2);
  assert.match(usage.stderr, /--plan is required/);
  verify(dir, plan(base, [item(1), item(2, { affected_files: [{ source_path: "b.js" }] })]));
  assert.equal(git(dir, "status", "--porcelain"), before, "the working tree is as it was");
  rmSync(notRepo, { recursive: true, force: true });
});

test("a rename is drift for both of its paths, and a directory is never taken for a file", () => {
  const { dir, base } = fixture();
  git(dir, "mv", "a.js", "a2.js");
  const { report } = verify(dir, plan(base, [
    item(70, { affected_files: [{ source_path: "a.js" }] }),
    item(71, { affected_files: [{ source_path: "a2.js" }] }),
    item(72, { affected_files: [{ source_path: "lib" }] }),
  ]));
  const s = byId(report.skipped);
  assert.match(s[70].reason, /a\.js worktree_drift/, "the file renamed away has drifted, though HEAD still has it");
  assert.match(s[71].reason, /a2\.js absent_at_base/);
  assert.match(s[72].reason, /lib absent_at_base/, "a directory is not a file");
  assert.equal(report.summary.ready, 0);
});

test("if git cannot read the working tree's state, nothing is called unchanged", () => {
  const { dir, base } = fixture();
  writeFileSync(join(dir, ".git", "index"), "not an index");
  const { code, report } = verify(dir, plan(base, [item(80)]));
  assert.equal(code, 0);
  assert.equal(report.checkout.files_readable, false);
  assert.equal(report.summary.ready, 0);
  assert.match(byId(report.skipped)[80].reason, /^unchecked: git could not read every file's state/);
});

test("--write-messages puts each commit message outside the repository, and git commits it verbatim", () => {
  const { dir, base } = fixture();
  const title = 'Remove "x"; $(touch pwned) `touch pwned2`';
  const doc = plan(base, [item(90, { title, rollback_steps: ["git revert <this commit>"] })]);
  assert.equal(verify(dir, doc).report.messages_dir, undefined, "nothing is written without the flag");
  const { report } = verify(dir, doc, { extra: ["--write-messages"] });
  const msg = report.ready[0].message_file;
  assert.ok(report.messages_dir && msg.startsWith(`${report.messages_dir}/`));
  assert.ok(!resolve(msg).startsWith(resolve(dir)), "the message lives outside the repository");
  const trailers = "Steward-Plan: 7\nSteward-Item: 90\nRollback: git revert <this commit>";
  assert.equal(readFileSync(msg, "utf8"), `${title}\n\n${trailers}\n`);
  git(dir, "switch", "-q", "-c", "steward/cleanup-7");
  write(dir, "a.js", "// the item's change\n");
  git(dir, "add", "--", "a.js");
  git(dir, "commit", "-q", "-F", msg);
  assert.equal(git(dir, "log", "-1", "--format=%s"), title, "the title is text in the commit, never run");
  assert.equal(git(dir, "log", "-1", "--format=%(trailers:only)"), trailers);
  assert.ok(!existsSync(join(dir, "pwned")) && !existsSync(join(dir, "pwned2")));
});

test("safePath and oneLine", () => {
  for (const p of ["a.js", "src/a b.ts", "deep/er/x.y", "docs/My File.md", "notes/æøå.md", "packages/@scope/a+b-2.ts"]) {
    assert.ok(safePath(p), p);
  }
  for (const p of ["", "/a", "../a", "a/../b", "a//b", "./a", "a/", "C:/a", "a\\b", "a\u0000b", "a\nb", 7, null,
    "a;b", "$(x)", "`x`", "a'b", 'a"b', "a|b", "a&b", "a>b", "%P%", "a*b", "a?b", "a[b]", "a{b}", "a~b", "a!b", "a#b",
    "-rf", "@splat", " lead", "trail ", "x".repeat(1025)]) {
    assert.ok(!safePath(p), JSON.stringify(p));
  }
  assert.equal(oneLine("  a\r\n\tb \u2028 c  "), "a b c");
  assert.equal(oneLine("x".repeat(300)).length, 200);
  assert.equal(oneLine(undefined), "");
});
