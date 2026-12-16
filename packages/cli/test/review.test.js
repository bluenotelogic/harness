/**
 * `egress review` (src/review.ts): ranks what the egress guard asked about or refused on this machine
 * and suggests allowlist lines; `--apply` adds them only after a person at a terminal types "yes".
 * Suggestions are judged by the vendored guard itself, so a suggested line is one the guard matches.
 */

import "./no-feed-refresh.mjs"; // before anything that can run the guard: no network from a test
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { loadGuard, mergeAllowlist } from "../dist/egress.js";
import { NEVER_SUGGEST, buildReview, formatReview, guardLogFiles, runReview } from "../dist/review.js";
import { confirmTrustAddition } from "../dist/terminal.js";

const guard = await loadGuard();
const IOC = guard.IOC_DOMAINS[0];
const CLI = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const PERSON_AT_TERMINAL = new URL("./fixtures/person-at-terminal.mjs", import.meta.url).href;
const NOW = Date.parse("2026-12-16T12:00:00Z");
const daysAgo = (n) => new Date(NOW - n * 86_400_000).toISOString();
const line = (o) => JSON.stringify(o);

const EVENTS = [
  // a push to an unlisted git owner, refused twice in Codex, asked once in Claude Code
  line({ at: daysAgo(1), event: "ask", agent: "codex", final: "deny", codes: ["git-dest"], dests: [{ kind: "git", host: "git.acme.example", owner: "tools" }], excerpt: "git push x" }),
  line({ at: daysAgo(2), event: "ask", agent: "codex", final: "deny", codes: ["git-dest"], dests: [{ kind: "git", host: "git.acme.example", owner: "tools" }] }),
  line({ at: daysAgo(20), event: "deny", agent: "claude", final: "deny", codes: ["git-dest"], dests: [{ kind: "git", host: "git.acme.example", owner: "tools" }] }),
  // uploads to a provider API, and the same host already on the list
  line({ at: daysAgo(3), event: "ask", agent: "claude", final: "ask", codes: ["upload-host"], dests: [{ kind: "host", host: "API.Provider.example" }] }),
  line({ at: daysAgo(3), event: "ask", agent: "claude", final: "ask", codes: ["upload-host"], dests: [{ kind: "host", host: "uploads.acme.example" }] }),
  // never suggested: a paste service and a campaign domain
  line({ at: daysAgo(4), event: "ask", agent: "claude", final: "ask", codes: ["upload-host"], dests: [{ kind: "host", host: "webhook.site" }] }),
  line({ at: daysAgo(4), event: "deny", agent: "claude", final: "deny", codes: ["ioc"], dests: [{ kind: "host", host: IOC }] }),
  line({ at: daysAgo(4), event: "push-refused", agent: "git", final: "deny", codes: ["git-dest"], dests: [{ kind: "git", host: IOC, owner: "x" }] }),
  // taint asks: the hosts behind them are listed, nothing suggested
  line({ at: daysAgo(5), event: "ask", agent: "claude", final: "ask", codes: ["taint"], taint_hosts: ["docs.example.org", "openrouter.ai"] }),
  line({ at: daysAgo(6), event: "ask", agent: "claude", final: "ask", codes: ["taint"], taint_hosts: ["openrouter.ai"] }),
  // a git push with no owner: a note, no line
  line({ at: daysAgo(6), event: "ask", agent: "claude", final: "ask", codes: ["git-dest"], dests: [{ kind: "git", host: "git.noowner.example" }] }),
  // an older guard: counted, not guessed at; outside the window and not decisions: ignored
  line({ at: daysAgo(7), event: "ask", tool: "Bash", reasons: ["curl sends data to x.example"] }),
  line({ at: daysAgo(40), event: "ask", agent: "claude", final: "ask", codes: ["upload-host"], dests: [{ kind: "host", host: "old.example" }] }),
  line({ at: daysAgo(1), event: "shield", verdict: "suspect" }),
  line({ at: daysAgo(1), event: "deferred", agent: "claude", final: "deferred", codes: ["taint"] }),
  "{not json",
];
const ALLOW = JSON.stringify({ git: ["git.bluenotelogic.com/*"], hosts: ["*.acme.example"], ioc: [] });

test("buildReview ranks destinations and suggests only lines a person may reasonably trust", () => {
  const r = buildReview([EVENTS.join("\n")], guard, ALLOW, { now: NOW, days: 30 });
  assert.equal(r.events, 12, "asks, refusals and refused pushes in the window");
  assert.equal(r.unstructured, 1);
  const row = (dest) => r.rows.find((x) => x.dest === dest);

  const git = row("git.acme.example/tools");
  assert.deepEqual(
    { entry: git.entry, prompts: git.prompts, refusals: git.refusals, last7: git.last7, agents: git.agents, note: git.note },
    { entry: "git.acme.example/tools", prompts: 0, refusals: 3, last7: 2, agents: ["claude", "codex"], note: null }
  );
  assert.equal(git.lastSeen, daysAgo(1));
  assert.equal(r.rows[0].dest, "git.acme.example/tools", "ranked first: most prompts and refusals");

  assert.equal(row("api.provider.example").entry, "api.provider.example", "hosts are lower-cased");
  assert.equal(row("uploads.acme.example").note, "already on the allowlist");
  assert.equal(row("webhook.site").entry, null);
  assert.match(row("webhook.site").note, /anyone can read/);
  assert.equal(row(`${IOC}/x`).entry, null);
  assert.match(row(`${IOC}/x`).note, /exfiltration/);
  assert.equal(row(IOC), undefined, "an ioc refusal is not a destination the allowlist lifts");
  assert.equal(row("git.noowner.example/?").entry, null);
  assert.match(row("git.noowner.example/?").note, /git\.noowner\.example\/\* yourself/);
  assert.equal(row("old.example"), undefined, "older than the window");

  assert.deepEqual(r.add, { git: ["git.acme.example/tools"], hosts: ["api.provider.example"] });
  assert.deepEqual(r.taint, [{ host: "openrouter.ai", asks: 2 }, { host: "docs.example.org", asks: 1 }]);
  assert.deepEqual(r.other, [{ code: "taint", count: 2 }, { code: "ioc", count: 1 }]);

  // a suggested line is one the guard reads back and then allows
  const after = guard.normalizeAllowlist(JSON.parse(mergeAllowlist(ALLOW, r.add.git, "f", r.add.hosts)));
  assert.ok(guard.gitDestinationAllowed({ kind: "remote", host: "git.acme.example", owner: "tools" }, after));
  assert.ok(guard.hostAllowed("api.provider.example", after));

  // a shorter window keeps only the recent events
  const week = buildReview([EVENTS.join("\n")], guard, ALLOW, { now: NOW, days: 7 });
  assert.equal(week.rows.find((x) => x.dest === "git.acme.example/tools").refusals, 2);
});

test("buildReview refuses an allowlist it cannot read, and never suggests a service on the never list", () => {
  assert.throws(() => buildReview([], guard, "{broken", { now: NOW }), /not valid JSON/);
  for (const host of NEVER_SUGGEST) {
    const ev = line({ at: daysAgo(1), event: "ask", agent: "claude", final: "ask", codes: ["upload-host"], dests: [{ kind: "host", host: `a.${host}` }] });
    const r = buildReview([ev], guard, null, { now: NOW });
    assert.equal(r.rows[0].entry, null, host);
    assert.deepEqual(r.add.hosts, [], host);
  }
});

test("formatReview says where the lines go and how to add them, and that nothing leaves the machine", () => {
  const r = buildReview([EVENTS.join("\n")], guard, ALLOW, { now: NOW, files: ["events.jsonl"] });
  const text = formatReview(r, "/home/dev/.claude/security/egress-allowlist.json");
  assert.match(text, /nothing leaves it/);
  assert.match(text, /git  git\.acme\.example\/tools  0 prompt\(s\), 3 refused, 2 in the last 7 days; claude, codex; last 2026-12-15/);
  assert.match(text, /"git":   "git\.acme\.example\/tools"/);
  assert.match(text, /"hosts": "api\.provider\.example"/);
  assert.match(text, /egress review --apply/);
  assert.match(text, /openrouter\.ai  behind 2 ask\(s\)/);
  assert.match(text, /1 older event\(s\)/);
  assert.doesNotMatch(text, /git push x/, "the logged command text is never shown");
  assert.match(formatReview(buildReview([], guard, null, { now: NOW }), "f"), /No guard log yet/);
});

test("mergeAllowlist adds hosts without touching anything else, and refuses a hosts value that is not a list", () => {
  const before = `${JSON.stringify({ note: "mine", git: ["a.example/x"], hosts: ["Keep.example"], ioc: ["bad.example"] }, null, 2)}\n`;
  const after = JSON.parse(mergeAllowlist(before, [], "f", ["keep.example", "new.example", "new.example"]));
  assert.deepEqual(after, { note: "mine", git: ["a.example/x"], hosts: ["Keep.example", "new.example"], ioc: ["bad.example"] });
  assert.equal(mergeAllowlist(before, [], "f"), before.replace(/\n$/, "\n"), "nothing to add: same content");
  assert.throws(() => mergeAllowlist(JSON.stringify({ hosts: "x" }), [], "f", ["h.example"]), /"hosts" is not a list/);
  const fresh = JSON.parse(mergeAllowlist(null, [], "f", ["h.example"]));
  assert.deepEqual(fresh.hosts, ["h.example"]);
});

test("confirmTrustAddition: no terminal, no change; only a typed yes", async () => {
  const add = { git: ["git.acme.example/tools"], hosts: ["api.provider.example"] };
  const noTerm = { interactive: false, ask: async () => { throw new Error("must not ask"); } };
  assert.match(await confirmTrustAddition(add, "f", "egress review --apply", "egress review", noTerm), /no terminal to ask in .* nothing was changed/);
  const person = (answer) => ({ interactive: true, ask: async () => answer });
  assert.equal(await confirmTrustAddition(add, "f", "egress review --apply", "egress review", person(" YES ")), null);
  assert.match(await confirmTrustAddition(add, "f", "egress review --apply", "egress review", person("y")), /was not confirmed/);
  assert.match(await confirmTrustAddition(add, "f", "egress review --apply", "egress review", person("")), /was not confirmed/);
});

// ---------------------------------------------------------------------------------------------
// The CLI
// ---------------------------------------------------------------------------------------------

function fixture({ allowlist = ALLOW, events = EVENTS } = {}) {
  const home = mkdtempSync(join(tmpdir(), "bnl-review-"));
  const env = { HOME: home, USERPROFILE: home, PROOFMEM_HOME: join(home, ".proofmem"), CLAUDE_CONFIG_DIR: join(home, ".claude") };
  // recent timestamps: the CLI reads the real clock
  const shift = Date.now() - NOW;
  const moved = events.map((l) => l.replace(/"at":"([^"]+)"/, (_, at) => `"at":"${new Date(Date.parse(at) + shift).toISOString()}"`));
  const shield = join(home, ".claude", "state", "shield");
  mkdirSync(shield, { recursive: true });
  writeFileSync(join(shield, "events.jsonl"), `${moved.join("\n")}\n`);
  const backstop = join(home, ".proofmem", "git-backstop", "state", "shield");
  mkdirSync(backstop, { recursive: true });
  writeFileSync(join(backstop, "events.jsonl"), `${line({ at: new Date().toISOString(), event: "push-refused", agent: "git", final: "deny", codes: ["git-dest"], dests: [{ kind: "git", host: "git.other.example", owner: "team" }] })}\n`);
  const file = join(home, ".claude", "security", "egress-allowlist.json");
  if (allowlist !== null) {
    mkdirSync(join(home, ".claude", "security"), { recursive: true });
    writeFileSync(file, allowlist);
  }
  return { home, env, file };
}

function cli(args, env, { person = false, answer = "" } = {}) {
  return new Promise((resolve) => {
    const child = execFile(process.execPath, [...(person ? ["--import", PERSON_AT_TERMINAL] : []), CLI, ...args], { env: { ...process.env, ...env } },
      (err, stdout, stderr) => resolve({ code: err?.code ?? 0, stdout, stderr }));
    child.stdin.end(answer);
  });
}

test("CLI egress review: reads both guard logs, prints suggestions, changes nothing", async () => {
  const fx = fixture();
  assert.deepEqual(guardLogFiles(fx.home, fx.env).length, 2);
  const r = await cli(["egress", "review"], fx.env);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /git\.acme\.example\/tools/);
  assert.match(r.stdout, /git\.other\.example\/team/, "the git backstop's refusals are read too");
  assert.equal(readFileSync(fx.file, "utf8"), ALLOW);
  const json = JSON.parse((await cli(["egress", "review", "--json", "--days", "7"], fx.env)).stdout);
  assert.equal(json.days, 7);
  assert.deepEqual(json.add.git, ["git.acme.example/tools", "git.other.example/team"]);
});

test("CLI egress review --apply: refused without a terminal; a person's yes adds the lines, anything else adds nothing", async () => {
  const fx = fixture();
  const agent = await cli(["egress", "review", "--apply"], fx.env);
  assert.equal(agent.code, 1);
  assert.match(agent.stderr, /no terminal to ask in/);
  assert.equal(readFileSync(fx.file, "utf8"), ALLOW, "nothing written");

  const no = await cli(["egress", "review", "--apply"], fx.env, { person: true, answer: "no\n" });
  assert.equal(no.code, 1);
  assert.equal(readFileSync(fx.file, "utf8"), ALLOW);

  const yes = await cli(["egress", "review", "--apply"], fx.env, { person: true, answer: "yes\n" });
  assert.equal(yes.code, 0, yes.stderr);
  assert.match(yes.stdout, /push code to:\s+git\.acme\.example\/tools\s+git\.other\.example\/team/);
  assert.match(yes.stdout, /send data .* to:\s+api\.provider\.example/);
  const after = JSON.parse(readFileSync(fx.file, "utf8"));
  assert.deepEqual(after, { git: ["git.bluenotelogic.com/*", "git.acme.example/tools", "git.other.example/team"], hosts: ["*.acme.example", "api.provider.example"], ioc: [] });

  // a second run has nothing left to add and asks nothing
  const again = await cli(["egress", "review", "--apply"], fx.env);
  assert.equal(again.code, 0, again.stderr);
  assert.match(again.stdout, /Nothing to add/);
});

test("runReview --apply merges into the file as it is after the person answers, not as it was before", async () => {
  const fx = fixture();
  const edited = `${JSON.stringify({ git: ["git.bluenotelogic.com/*", "mine.example/me"], hosts: ["*.acme.example"], ioc: [] }, null, 2)}\n`;
  // the person (or another tool) edits the file while the question is on screen
  const term = { interactive: true, ask: async () => { writeFileSync(fx.file, edited); return "yes"; } };
  const { code } = await runReview({ days: 30, apply: true, json: true }, guard, { home: fx.home, env: fx.env, term });
  assert.equal(code, 0);
  const after = JSON.parse(readFileSync(fx.file, "utf8"));
  assert.deepEqual(after.git, ["git.bluenotelogic.com/*", "mine.example/me", "git.acme.example/tools", "git.other.example/team"]);
});

test("CLI egress review: no logs yet, a broken allowlist, and bad arguments", async () => {
  const empty = mkdtempSync(join(tmpdir(), "bnl-review-empty-"));
  const env = { HOME: empty, USERPROFILE: empty, PROOFMEM_HOME: join(empty, ".proofmem") };
  const none = await cli(["egress", "review"], env);
  assert.equal(none.code, 0, none.stderr);
  assert.match(none.stdout, /No guard log yet/);

  const fx = fixture({ allowlist: "{broken" });
  const broken = await cli(["egress", "review", "--apply"], fx.env, { person: true, answer: "yes\n" });
  assert.equal(broken.code, 1);
  assert.match(broken.stderr, /not valid JSON/);
  assert.equal(readFileSync(fx.file, "utf8"), "{broken", "a file it cannot read is never replaced");

  const missing = fixture({ allowlist: null });
  const created = await cli(["egress", "review", "--apply"], missing.env, { person: true, answer: "yes\n" });
  assert.equal(created.code, 0, created.stderr);
  assert.ok(existsSync(missing.file));
  assert.deepEqual(JSON.parse(readFileSync(missing.file, "utf8")).hosts, ["api.provider.example", "uploads.acme.example"]);

  assert.match((await cli(["egress"], env)).stderr, /unknown egress command/);
  assert.match((await cli(["egress", "trust"], env)).stderr, /unknown egress command/);
  assert.match((await cli(["egress", "review", "--days", "0"], env)).stderr, /between 1 and 365/);
  assert.match((await cli(["doctor", "--apply"], env)).stderr, /are for `egress review`/);
  assert.match((await cli(["init", "--json"], env)).stderr, /are for `egress review`/);
});
