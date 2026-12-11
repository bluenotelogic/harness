#!/usr/bin/env node
// steward-verify.mjs: check a ProofGit Steward cleanup plan against this checkout before any of
// it is applied. It only reads the repository (with git), never changes it and never talks to ProofGit.
//
//   node steward-verify.mjs --plan <plan.json | -> [--repo <dir>] [--write-messages]
//
// --write-messages also writes one commit message per applicable item (its title, then its trailers)
// into a new folder in the system temp folder, so an agent commits with `git commit -F <file>` and
// never types plan text into a command line.
//
// <plan.json> is what get_bnlgit_cleanup_plan returned ({plan, items, compare_url, ...}); "-" reads
// it from stdin. The JSON report on stdout sorts every item into one of three lists:
//   ready         accepted, low risk, a code change, and every file it names unchanged since the
//                 plan's base commit
//   needs_review  would be ready, but a file is a migration, configuration, a lockfile, generated or
//                 may hold secrets, or the item is a security hotspot: a person looks first
//   skipped       everything else, each with its reason
// Each file is labelled the way Caveau Harness labels ProofGit evidence: base_match, local_drift
// (changed in a commit since the base), worktree_drift (uncommitted change), absent_at_base, or
// unchecked (the base commit is not in this history).
//
// Plan text is model-assisted and untrusted. Nothing in it is run. A path must be a plain relative
// path of characters no shell reads specially before git sees it, and git reads it as a literal
// pathspec. The suggested commit trailers are single-line and capped. If git cannot read a file's
// state, the file is unchecked, never base_match. Exit 0 with a report, 2 on bad input, outside a
// git work tree, or when git cannot be run.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Categories ProofGit acts on itself, or that concern a file it did not summarise: no code change.
const FORGE_SIDE = {
  refresh_stale_summary: "ProofGit refreshes its own summaries",
  generate_missing_summary: "ProofGit writes its own summaries",
  verify_legacy_summary: "ProofGit re-checks its own summaries",
  retry_failed_summary: "ProofGit retries its own summaries",
  review_skipped_file: "about a file ProofGit did not summarise; review it in the cleaner",
};
// A person looks at these first, whatever the risk says.
const REVIEW_CATEGORIES = { review_security_hotspots: "a security hotspot" };
const REVIEW_PATHS = [
  [/(^|\/)(migrations?|migrate)\/|\.sql$/i, "a migration"],
  [/(^|\/)\.env($|\.)|secret|credential|(^|\/)\.npmrc$|\.(pem|key|p12|pfx)$/i, "may hold secrets"],
  [/(^|\/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|composer\.lock|Cargo\.lock|go\.sum|poetry\.lock|Gemfile\.lock)$/i, "a lockfile"],
  [/(^|\/)(dist|build|out|vendor|generated|node_modules)\/|\.min\.(js|css)$/i, "generated or vendored"],
  [/(^|\/)(config|conf|settings)(\/|\.)|\.(ya?ml|toml|ini|conf|cfg|properties)$|(^|\/)(package|tsconfig|composer)\.json$|(^|\/)Dockerfile$|\.config\.[cm]?[jt]s$/i, "configuration"],
];
const TRAILER_MAX = 200;
const ROLLBACK_MAX = 5;

function fail(message) {
  process.stderr.write(`steward-verify: ${message}\n`);
  process.exit(2);
}

function parseArgs(argv) {
  const out = { plan: null, repo: process.cwd(), writeMessages: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--plan" || a === "--repo") {
      if (i + 1 >= argv.length) fail(`${a} needs a value`);
      out[a.slice(2)] = argv[++i];
    } else if (a === "--write-messages") {
      out.writeMessages = true;
    } else if (a === "--help" || a === "-h") {
      process.stdout.write("usage: steward-verify.mjs --plan <plan.json | -> [--repo <dir>] [--write-messages]\n");
      process.exit(0);
    } else fail(`unknown argument: ${a}`);
  }
  if (!out.plan) fail("--plan is required (the JSON get_bnlgit_cleanup_plan returned, or - for stdin)");
  return out;
}

// A path the plan names is used only if it is a plain relative path inside the repository, made of
// characters no shell reads specially (letters, digits, spaces and . _ + @ -), so an agent can quote
// it in a command without plan text becoming part of the command. It may not start with "-" (an
// option) or "@" (a PowerShell splat). A file with any other name is left for a person to change.
export function safePath(p) {
  if (typeof p !== "string" || p.length === 0 || p.length > 1024) return false;
  if (p.startsWith("-") || p.startsWith("@")) return false;
  return p.split("/").every((seg) => seg !== "" && seg !== "." && seg !== ".." && seg.trim() === seg
    && /^[\p{L}\p{M}\p{N}._+@ -]+$/u.test(seg));
}

// Paths go to git in batches short enough for any command line (Windows allows about 32,000 characters).
function* batches(list, budget = 8000) {
  let batch = [];
  let size = 0;
  for (const p of list) {
    if (batch.length && size + p.length + 1 > budget) {
      yield batch;
      batch = [];
      size = 0;
    }
    batch.push(p);
    size += p.length + 1;
  }
  if (batch.length) yield batch;
}

// One line, no control characters, capped: plan text must not add trailers or message lines.
export function oneLine(text, max = TRAILER_MAX) {
  return String(text ?? "").replace(/[\u0000-\u001f\u007f\u0085\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

function reviewReasons(category, paths) {
  const reasons = new Set();
  if (Object.hasOwn(REVIEW_CATEGORIES, category)) reasons.add(REVIEW_CATEGORIES[category]);
  for (const p of paths) for (const [re, why] of REVIEW_PATHS) if (re.test(p)) reasons.add(`${why} (${p})`);
  return [...reasons];
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  let doc;
  try {
    doc = JSON.parse(readFileSync(args.plan === "-" ? 0 : args.plan, "utf8").replace(/^\uFEFF/, ""));
  } catch (e) {
    fail(`cannot read the plan as JSON: ${e.message}`);
  }
  const plan = doc && typeof doc === "object" ? doc.plan : null;
  if (!plan || !Number.isSafeInteger(plan.id) || !Array.isArray(doc.items)) {
    fail("expected the get_bnlgit_cleanup_plan result: {plan: {id, base_commit_sha, ...}, items: [...]}");
  }
  const base = typeof plan.base_commit_sha === "string" && /^[0-9a-f]{7,64}$/.test(plan.base_commit_sha) ? plan.base_commit_sha : "";

  const git = (gitArgs) => {
    const r = spawnSync("git", ["-C", args.repo, "-c", "core.quotepath=off", ...gitArgs], {
      encoding: "utf8", maxBuffer: 64 * 1024 * 1024, windowsHide: true,
      env: { ...process.env, GIT_LITERAL_PATHSPECS: "1", GIT_OPTIONAL_LOCKS: "0" },
    });
    if (r.error) fail(`git could not be run: ${r.error.code || r.error.message}`);
    return { status: r.status, stdout: r.stdout ?? "" };
  };
  const inside = git(["rev-parse", "--is-inside-work-tree"]);
  if (inside.status !== 0 || inside.stdout.trim() !== "true") fail(`not a git work tree: ${args.repo}`);
  const head = git(["rev-parse", "--verify", "-q", "HEAD"]).stdout.trim();
  const branch = git(["symbolic-ref", "-q", "--short", "HEAD"]).stdout.trim() || null;

  // The default branch: the one the upstream remote's HEAD points at, if git knows it.
  const remote = (branch && git(["config", `branch.${branch}.remote`]).stdout.trim()) || "origin";
  const remoteHead = git(["symbolic-ref", "-q", "--short", `refs/remotes/${remote}/HEAD`]).stdout.trim();
  const defaultBranch = remoteHead.startsWith(`${remote}/`) ? remoteHead.slice(remote.length + 1) : null;

  let inHistory = false;
  let baseNote = "";
  if (!base) baseNote = "the plan names no usable base commit";
  else if (git(["cat-file", "-e", `${base}^{commit}`]).status !== 0) baseNote = "the base commit is not in this repository (fetch it, or the plan was made on other code)";
  else if (!head) baseNote = "this repository has no commits";
  else if (git(["merge-base", "--is-ancestor", base, head]).status === 0) inHistory = true;
  else baseNote = "the base commit is not an ancestor of HEAD: the plan was made on other code";

  // Every path the eligible items name, read from git in a few batched calls.
  const items = doc.items.filter((it) => it && typeof it === "object");
  const pathsOf = (it) => {
    const list = (Array.isArray(it.affected_files) ? it.affected_files : []).map((f) => f && f.source_path);
    if (it.source_path) list.push(it.source_path);
    return [...new Set(list.filter((p) => p !== undefined && p !== null))];
  };
  const wanted = new Set();
  for (const it of items) for (const p of pathsOf(it)) if (safePath(p)) wanted.add(p);
  const blobs = (rev) => {
    const map = new Map();
    for (const batch of batches([...wanted])) {
      const r = git(["ls-tree", "-z", rev, "--", ...batch]);
      if (r.status !== 0) return null;
      for (const entry of r.stdout.split("\0")) {
        const tab = entry.indexOf("\t");
        if (tab < 0) continue;
        const [, type, sha] = entry.slice(0, tab).split(" ");
        if (type === "blob") map.set(entry.slice(tab + 1), sha);
      }
    }
    return map;
  };
  const atBase = inHistory ? blobs(base) : null;
  const atHead = inHistory ? blobs(head) : null;
  // Uncommitted changes. If git status fails, nothing can be called unchanged.
  const dirty = new Set();
  let statusOk = true;
  if (inHistory && wanted.size) {
    for (const batch of batches([...wanted])) {
      const r = git(["status", "--porcelain=v1", "-z", "--untracked-files=all", "--", ...batch]);
      if (r.status !== 0) {
        statusOk = false;
        break;
      }
      // "XY path", and for a rename or copy the original path follows as the next entry.
      const parts = r.stdout.split("\0");
      for (let j = 0; j < parts.length; j++) {
        const e = parts[j];
        if (e.length < 4) continue;
        dirty.add(e.slice(3));
        if (/^[RC]|^.[RC]/.test(e)) dirty.add(parts[++j]);
      }
    }
  }
  const readable = inHistory && atBase !== null && atHead !== null && statusOk;
  const label = (p) => {
    if (!readable) return "unchecked";
    if (!atBase.has(p)) return "absent_at_base";
    if (dirty.has(p)) return "worktree_drift";
    return atHead.get(p) === atBase.get(p) ? "base_match" : "local_drift";
  };

  const ready = [];
  const needsReview = [];
  const skipped = [];
  for (const it of items) {
    const id = Number.isSafeInteger(it.id) ? it.id : null;
    const entry = { id, title: oneLine(it.title), category: oneLine(it.category, 64), risk: oneLine(it.risk, 16), status: oneLine(it.status, 16) };
    const paths = pathsOf(it);
    const skip = (reason) => skipped.push({ ...entry, reason });
    if (id === null) { skip("the item has no usable id"); continue; }
    if (it.status !== "accepted") { skip(`not accepted (${entry.status || "no status"}): a person accepts items in the cleaner`); continue; }
    if (Object.hasOwn(FORGE_SIDE, it.category)) { skip(FORGE_SIDE[it.category]); continue; }
    if (it.risk !== "low") { skip(`risk is ${entry.risk || "not given"}: only low-risk items are applied`); continue; }
    if (paths.length === 0) { skip("names no file to change"); continue; }
    const unsafe = paths.filter((p) => !safePath(p));
    if (unsafe.length) { skip(`names a path that is not a plain relative path of ordinary characters; change it by hand (${unsafe.map((p) => JSON.stringify(oneLine(p, 80))).join(", ")})`); continue; }
    const files = paths.map((p) => ({ path: p, label: label(p) }));
    const drifted = files.filter((f) => f.label !== "base_match");
    if (!inHistory) { skip(`unchecked: ${baseNote}`); continue; }
    if (!readable) { skip("unchecked: git could not read every file's state in this checkout"); continue; }
    if (drifted.length) { skip(`drift since the plan: ${drifted.map((f) => `${f.path} ${f.label}`).join(", ")}`); continue; }
    const rollback = (Array.isArray(it.rollback_steps) ? it.rollback_steps : []).map((s) => oneLine(s)).filter(Boolean).slice(0, ROLLBACK_MAX);
    const trailers = [`Steward-Plan: ${plan.id}`, `Steward-Item: ${id}`, ...(rollback.length ? rollback : ["revert this commit"]).map((s) => `Rollback: ${s}`)];
    const result = { ...entry, files, trailers };
    const why = reviewReasons(it.category, paths);
    if (why.length) needsReview.push({ ...result, review: why });
    else ready.push(result);
  }

  const proposed = typeof plan.proposed_branch === "string" ? plan.proposed_branch : "";
  // A plain branch name first, then git's own rules: git alone accepts "@{-1}" and expands it to
  // the previous branch's name.
  const proposedValid = /^[A-Za-z0-9][A-Za-z0-9._\/-]{0,199}$/.test(proposed) && git(["check-ref-format", "--branch", proposed]).status === 0;
  const compare = typeof doc.compare_url === "string" && /^https:\/\/[^\s"'<>]+$/.test(doc.compare_url) ? doc.compare_url : null;
  const report = {
    plan: {
      id: plan.id,
      repository: oneLine(plan.repository, 200),
      base_commit_sha: base || null,
      proposed_branch: proposedValid ? proposed : null,
      compare_url: compare,
      withheld_items: Number.isSafeInteger(doc.withheld_items) ? doc.withheld_items : 0,
    },
    checkout: {
      head: head || null,
      branch,
      default_branch: defaultBranch,
      on_default_branch: branch !== null && (defaultBranch ? branch === defaultBranch : ["main", "master"].includes(branch)),
      proposed_branch_exists: proposedValid && git(["show-ref", "--verify", "--quiet", `refs/heads/${proposed}`]).status === 0,
      files_readable: readable,
    },
    base: { in_history: inHistory, ...(baseNote ? { note: baseNote } : {}) },
    summary: { ready: ready.length, needs_review: needsReview.length, skipped: skipped.length },
    ready,
    needs_review: needsReview,
    skipped,
  };
  // One commit message per applicable item, in a new folder outside the repository: the title
  // (already one line), a blank line, then the trailers, which git reads back as trailers.
  if (args.writeMessages && ready.length + needsReview.length > 0) {
    const slash = (p) => p.split(path.sep).join("/");
    const dir = mkdtempSync(path.join(tmpdir(), `steward-plan-${plan.id}-`));
    for (const r of [...ready, ...needsReview]) {
      const file = path.join(dir, `item-${r.id}.txt`);
      writeFileSync(file, `${r.title || `Steward item ${r.id}`}\n\n${r.trailers.join("\n")}\n`, { flag: "wx" });
      r.message_file = slash(file);
    }
    report.messages_dir = slash(dir);
  }
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}

// Run as a script; importing it (the tests do) only defines the functions.
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) main();
