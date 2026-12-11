#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Blue Note Logic Inc.
// caveaumem-fast.mjs — SessionStart / UserPromptSubmit memory for the caveaumem provider, in ONE process.
//
// Why (measured 2026-11-06 on Windows): the bash hooks spawn ~90 (SessionStart) and ~150-240
// (prompt) processes — sourcing six facades, jq envelopes around every curl — at 0.2-0.9 s per spawn
// under load. SessionStart took 25 s and the prompt hook 14-70 s while ProofMEM itself answers
// every call in 0.13-0.35 s, so the adapters' 25-30 s budgets killed them and nothing was injected.
// They also read only the namespace named after the repo slug, while BNL's notes live in topical
// namespaces (memory, decisions, deploy, ...) and name their repo in tags (repo:<slug>, project:<slug>).
//
// mem-session-start.sh / mem-prompt-context.sh exec this file on their first lines for LOCAL
// caveaumem sessions (see the hand-off block there). Cloud sessions, HARNESS_CAVEAUMEM_NODE=0 and
// configurations without CAVEAUMEM_API_URL in the environment keep the bash path.
//
// Contract: hook JSON on stdin; on stdout either nothing or
//   {"hookSpecificOutput":{"hookEventName":"SessionStart"|"UserPromptSubmit","additionalContext":...}}
// Always exits 0 (fail-open). The bearer travels in a request header only — never argv, never logged.
//
// Env:
//   CAVEAUMEM_API_URL | CAVEAU_MEM_API   ProofMEM REST base. A bare origin gets /api appended.
//   HARNESS_MEMORY_TOKEN_VAR, CAVEAUMEM_API_TOKEN > CAVEAU_MEM_TOKEN > BNL_MEMORY_MCP_TOKEN > CAVEAU_MCP_TOKEN
//   HARNESS_MEMORY_AUTH                  auto|env (default) | proxy (no header) | none (silent)
//   HARNESS_CAVEAUMEM_NAMESPACES         comma list read on each hook (default: <slug> + DEFAULT_NAMESPACES)
//   HARNESS_CAVEAUMEM_BUDGET_MS          overall deadline (default 2500 SessionStart, 2000 prompt)
//   HARNESS_BOOTSTRAP_MAX_CHARS / HARNESS_BOOTSTRAP_NOTE_MAX_CHARS  (9000 / 900, as bootstrap-format-lib.sh)
//   HARNESS_SESSION_START (index)        index = one id/title/snippet line per note, left out of the
//                                        dedup window; full = note bodies; off = nothing at session start.
//                                        The bash path (no node) always injects full note bodies.
//   HARNESS_SESSION_INDEX_MAX (12), HARNESS_SESSION_INDEX_SNIPPET (80)  index lines and snippet length
//   HARNESS_PROMPT_MAX_CHARS (6000), HARNESS_MEM_TOP_K (5), HARNESS_DEDUP_TURNS (3),
//   HARNESS_PROMPT_MIN_WORDS (4), HARNESS_MEM_MODE (off = nothing), CAVEAU_REPO (slug override)
//   HARNESS_PROMPT_QUERY_CHARS (600)     how much of the prompt is the recall query (all of it, not the first sentence)
//   HARNESS_MEM_RULES_K (3), HARNESS_MEM_RULES_TAG (type:rules)  the rules lane on each prompt; K=0 turns it off
//   HARNESS_PROMPT_NOTE_CHARS (300)      how much of a note WITHOUT a rule card a per-prompt line shows (min 80);
//                                        a note with a card (ProofMEM serves them on search rows) shows the card.
//                                        Claude Code caps a hook's context at 10,000 characters, so keep
//                                        HARNESS_PROMPT_MAX_CHARS at most ~9800
//   HARNESS_STOP_REVIEW (on)             the stop-review event searches memory with what this session changed and,
//                                        when team rules match, blocks that stop once to list them; a later stop
//                                        reviews again only if the change set is different. off / 0 / false / no
//                                        turns it off. HARNESS_STOP_REVIEW_K (3) notes, HARNESS_STOP_REVIEW_MAX_RANK (5)
//   HARNESS_STATE_HOME                   state folder when HARNESS_HOME is unset (the @bluenotelogic/harness
//                                        hooks run this core with no checkout). Absolute paths only; with
//                                        neither set nothing is written: no dedup, and every call re-probes.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const DEFAULT_NAMESPACES = Object.freeze(["memory", "decisions", "deploy", "architecture", "rules", "conventions"]);
const SLUG = /^[A-Za-z0-9_.-]+$/;
const NAMESPACE = /^[A-Za-z0-9_.:-]{1,64}$/;
const TOKEN_CHAIN = ["CAVEAUMEM_API_TOKEN", "CAVEAU_MEM_TOKEN", "BNL_MEMORY_MCP_TOKEN", "CAVEAU_MCP_TOKEN"];
const CAPABILITY_TTL_MS = 60 * 60 * 1000;
const TENANT_LIMIT_MAX = 30; // the longest single tenant-wide list a prompt asks for
const HOT_TTL_SECONDS = 4 * 60 * 60;
const SESSION_STATE_TTL_MS = 24 * 60 * 60 * 1000; // per-session dedup folders older than this are pruned at SessionStart
const GENERIC = /^(please |pls |just )?(continue|go|go ahead|go on|carry on|proceed|next|ok|okay|yes|yep|yeah|y|do it|do that|sure|thanks|thank you|resume|keep going|and then|what next|now what|fine|great|good|k)( please| pls| now| then)?$/;
const FILLER = /\b(please|can you|could you|i want to|i need to|let's|lets|we need to|would you|we want to)\b ?/gi;

const intEnv = (env, name, fallback) => {
  const v = String(env[name] ?? "").trim();
  return /^[0-9]+$/.test(v) ? Number(v) : fallback;
};

// ProofMEM serves its REST API under /api: a bare origin (Door 2's memory-door.json carries
// "https://proofmem.com") 404s on every call. Plain http is only accepted for loopback (tests,
// a local appliance), so a bearer is never sent in clear over the network.
export function normalizeApiUrl(raw) {
  if (typeof raw !== "string" || !raw.trim()) return "";
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    return "";
  }
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) return "";
  let pathname = url.pathname.replace(/\/+$/, "");
  if (pathname === "") pathname = "/api";
  return `${url.origin}${pathname}`;
}

// Same precedence as interfaces/common.sh harness_memory_env_token for the caveaumem dialect.
export function resolveToken(env) {
  const named = String(env.HARNESS_MEMORY_TOKEN_VAR ?? "");
  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(named) && String(env[named] ?? "").trim()) return String(env[named]).trim();
  for (const name of TOKEN_CHAIN) {
    const v = String(env[name] ?? "").trim();
    if (v) return v;
  }
  return "";
}

// repo-slug-lib.sh without spawning git: the parent of the git COMMON dir names the repository,
// so every worktree of a repo shares one slug. Outside git: basename(dir).
export function repoSlug(dir, env = {}) {
  const override = String(env.CAVEAU_REPO ?? "");
  if (override && SLUG.test(override)) return override;
  const start = path.resolve(dir);
  let current = start;
  for (let depth = 0; depth < 64; depth += 1) {
    const dotGit = path.join(current, ".git");
    if (existsSync(dotGit)) {
      try {
        let common = dotGit;
        if (!statSync(dotGit).isDirectory()) {
          const match = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dotGit, "utf8"));
          if (!match) break;
          const gitdir = path.resolve(current, match[1]);
          common = gitdir;
          const commondirFile = path.join(gitdir, "commondir");
          if (existsSync(commondirFile)) common = path.resolve(gitdir, readFileSync(commondirFile, "utf8").trim());
        }
        const base = path.basename(common);
        const slug = base === ".git" ? path.basename(path.dirname(common)) : base.replace(/\.git$/, "");
        if (slug && SLUG.test(slug)) return slug;
      } catch {
        // fall through to the basename
      }
      break;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  const base = path.basename(start);
  return SLUG.test(base) ? base : "";
}

export function parseNamespaces(env, slug) {
  const raw = String(env.HARNESS_CAVEAUMEM_NAMESPACES ?? "").trim();
  const listed = raw ? raw.split(",").map((s) => s.trim()).filter(Boolean) : [slug, ...DEFAULT_NAMESPACES];
  return [...new Set(listed.filter((ns) => NAMESPACE.test(ns)))];
}

// The forms a note uses to say it belongs to a repo: bare slug (older notes), repo:<slug>, project:<slug>.
export function tagForms(slug) {
  const s = String(slug).toLowerCase();
  return new Set([s, `repo:${s}`, `project:${s}`]);
}

export function isRepoTagged(row, slug) {
  const forms = tagForms(slug);
  return Array.isArray(row?.tags) && row.tags.some((t) => forms.has(String(t).toLowerCase()));
}

// A note scoped to some OTHER repo (it carries repo:/project: tags, none of them ours).
export function isOtherRepo(row, slug) {
  if (!Array.isArray(row?.tags)) return false;
  const scoped = row.tags.filter((t) => /^(repo|project):/i.test(String(t)));
  return scoped.length > 0 && !isRepoTagged(row, slug);
}

// The recall query is the prompt's first `max` characters, ALL of them: the first sentence alone is
// whatever the prompt opens with. Every ProofBench prompt opened with the same workspace sentence, so
// every task recalled the same 5 unrelated notes (pilot, 2026-11-20); people open prompts with context
// too. Measured on the bench ProofMEM: right note in the top 5 for 0 of 19 held-out tasks with the
// first sentence, 6 with the first 600 characters, 16 with the rules lane below added.
export const PROMPT_QUERY_CHARS = 600;
export function cleanPrompt(prompt, max = PROMPT_QUERY_CHARS) {
  const head = String(prompt ?? "").replace(/\s+/g, " ").trim().slice(0, Math.max(1, max));
  return head.replace(FILLER, "").replace(/\s+/g, " ").trim();
}

export function isGenericPrompt(text, env = {}) {
  const p = String(text ?? "").toLowerCase().replace(/[\p{P}\p{S}]+/gu, " ").replace(/\s+/g, " ").trim();
  if (!p) return true;
  if (GENERIC.test(p)) return true;
  return p.split(" ").length < intEnv(env, "HARNESS_PROMPT_MIN_WORDS", 4);
}

const readJson = (file, fallback) => {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
};

const writeJson = (file, value) => {
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    const temp = `${file}.${process.pid}.tmp`;
    writeFileSync(temp, `${JSON.stringify(value)}\n`, "utf8");
    renameSync(temp, file);
  } catch {
    // state is advisory
  }
};

function handoffGoal(file) {
  try {
    const line = readFileSync(file, "utf8").split(/\r?\n/).find((l) => /^\*\*goal:\*\*/.test(l));
    const goal = line ? line.replace(/^\*\*goal:\*\*\s*/, "").trim() : "";
    return goal && !goal.startsWith("(set me") ? goal : "";
  } catch {
    return "";
  }
}

// prompt-query-lib.sh: a generic turn ("continue", "ok") recalls on the last substantive query plus
// the handoff goal; a substantive one is remembered in the per-checkout ring (last 5).
export function effectiveQuery(clean, stateDir, env = {}) {
  const ringFile = stateDir ? path.join(stateDir, "prompt-ring.json") : "";
  if (isGenericPrompt(clean, env)) {
    const recent = ringFile ? readJson(ringFile, {}).recent : [];
    const last = Array.isArray(recent) && recent.length ? String(recent[recent.length - 1]) : "";
    const goal = stateDir ? handoffGoal(path.join(stateDir, "handoff.md")) : "";
    const q = [last, goal].filter(Boolean).join(" — ");
    return { query: q || clean, source: q ? "carried" : "prompt" };
  }
  if (ringFile && clean) {
    const ring = readJson(ringFile, {});
    const recent = Array.isArray(ring.recent) ? ring.recent : [];
    writeJson(ringFile, { ...ring, recent: [...recent, clean].slice(-5) });
  }
  return { query: clean, source: "prompt" };
}

const clip = (text, max) => {
  const s = String(text ?? "");
  return max > 0 && s.length > max ? `${s.slice(0, max)} …[truncated]` : s;
};
const oneLine = (text) => String(text ?? "").replace(/\s+/g, " ").trim();

// Merge per-namespace result lists: dedupe by id, rank notes tagged for this repo first, then by score.
export function mergeResults(lists, slug) {
  const byId = new Map();
  for (const row of lists.flat()) {
    if (!row || row.id === undefined || row.id === null) continue;
    const key = String(row.id);
    const prev = byId.get(key);
    if (!prev || Number(row.rrf_score ?? 0) > Number(prev.rrf_score ?? 0)) byId.set(key, row);
  }
  return [...byId.values()].sort((a, b) => {
    const ta = isRepoTagged(a, slug) ? 1 : 0;
    const tb = isRepoTagged(b, slug) ? 1 : 0;
    if (ta !== tb) return tb - ta;
    return Number(b.rrf_score ?? 0) - Number(a.rrf_score ?? 0);
  });
}

// node:http(s) with agent:false (one connection per request, closed after it) instead of fetch:
// undici's keep-alive pool leaves sockets open at exit, and on Windows a process.exit() over open
// sockets aborts the process with 0xC0000409 — a hook must end cleanly and promptly.
function httpJson(url, { method, headers, body, signal }) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (status, text = "") => {
      if (!settled) {
        settled = true;
        resolve({ status, text });
      }
    };
    let req;
    try {
      const lib = url.protocol === "https:" ? https : http;
      req = lib.request(url, { method, headers, agent: false, signal }, (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => done(res.statusCode ?? 0, Buffer.concat(chunks).toString("utf8")));
        res.on("error", () => done(0));
      });
    } catch {
      done(0);
      return;
    }
    req.on("error", () => done(0));
    if (body) req.write(body);
    req.end();
  });
}

class Client {
  constructor({ api, token, authMode, budgetMs }) {
    this.api = api;
    this.token = token;
    this.authMode = authMode;
    this.signal = AbortSignal.timeout(budgetMs);
    this.requests = 0;
    this.unauthorized = false;
  }

  async call(method, endpoint, { query, body } = {}) {
    this.requests += 1;
    const url = new URL(`${this.api}/${endpoint}`);
    for (const [k, v] of Object.entries(query ?? {})) url.searchParams.set(k, String(v));
    const headers = { Accept: "application/json" };
    if (this.authMode !== "proxy") headers.Authorization = `Bearer ${this.token}`;
    const payload = body === undefined ? "" : JSON.stringify(body);
    if (payload) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = Buffer.byteLength(payload);
    }
    if (this.signal.aborted) return null;
    const res = await httpJson(url, { method, headers, body: payload, signal: this.signal });
    if (res.status === 401) this.unauthorized = true;
    if (res.status < 200 || res.status >= 300) return null;
    try {
      return JSON.parse(res.text);
    } catch {
      return null;
    }
  }

  search(namespace, query, limit) {
    return this.call("GET", "memory_persistent", { query: { namespace, query, limit } });
  }

  // ProofMEM's multi-namespace read (namespaces=*: every namespace the key may read, one embed,
  // one ranking). A server without it ignores the parameter and answers from `default`, so only a
  // response carrying namespace_scope:"tenant" is trusted.
  searchTenant(query, limit) {
    return this.call("GET", "memory_persistent", { query: { namespaces: "*", query, limit } });
  }

  list(namespace, limit) {
    return this.call("GET", "memory_persistent", { query: { namespace, list: 1, limit } });
  }

  // The rules lane: one tenant-wide read limited to notes carrying `tag`. A server that does not know
  // the tag filter answers unfiltered, so the reply is used only when it is tenant-wide AND echoes the
  // tag it applied (filters_applied, ProofMEM since 2026-11-06).
  async searchTagged(query, tag, limit) {
    const payload = await this.call("GET", "memory_persistent", { query: { namespaces: "*", tag, query, limit } });
    const applied = payload?.filters_applied?.tags_all;
    if (payload?.namespace_scope !== "tenant" || !Array.isArray(applied) || !applied.includes(tag)) return null;
    return payload;
  }
}

const rowsOf = (payload) => (Array.isArray(payload?.results) ? payload.results : []);

// One namespaces=* request rides along with the list fan-out. Only a server that answers with the
// tenant-wide marker is trusted with it; the verdict is cached for an hour per state folder.
// tenantLimit is the size of that single ranked list, so it must cover whatever the caller will skip.
function capabilityCache(client, ctx) {
  const capFile = ctx.stateRoot ? path.join(ctx.stateRoot, ".caveaumem-capabilities.json") : "";
  const cached = capFile ? readJson(capFile, {}) : {};
  const fresh = cached.api === client.api && Date.now() - Number(cached.checked_at ?? 0) < CAPABILITY_TTL_MS;
  return { capFile, cached, fresh };
}

// false only when the cache says this server cannot search tenant-wide; unknown counts as maybe.
function maybeTenantWide(client, ctx) {
  const { cached, fresh } = capabilityCache(client, ctx);
  return !(fresh && cached.tenant_wide === false);
}

async function searchAll(client, ctx, query, perNamespace, tenantLimit) {
  const { capFile, cached, fresh } = capabilityCache(client, ctx);
  if (fresh && cached.tenant_wide === true) {
    const payload = await client.searchTenant(query, tenantLimit);
    if (payload?.namespace_scope === "tenant") return { rows: rowsOf(payload), scope: "tenant" };
  }
  const probe = fresh ? Promise.resolve(null) : client.searchTenant(query, tenantLimit);
  const lists = Promise.all(ctx.namespaces.map((ns) => client.search(ns, query, perNamespace)));
  const [probed, perNs] = await Promise.all([probe, lists]);
  if (!fresh && capFile) {
    writeJson(capFile, { api: client.api, tenant_wide: probed?.namespace_scope === "tenant", checked_at: Date.now() });
  }
  if (probed?.namespace_scope === "tenant") return { rows: rowsOf(probed), scope: "tenant" };
  return { rows: perNs.flatMap(rowsOf), scope: "list" };
}

function authNotice(api) {
  let origin = "";
  try {
    origin = new URL(api).origin;
  } catch {
    // ignore
  }
  return "ProofMEM rejected this hook's memory key (HTTP 401), so these hooks inject no memory. "
    + "Renew the key: re-run the Caveau Harness init for this agent, or mint a new key"
    + (origin ? ` at ${origin}/app/keys.php` : "")
    + " and update the hook's token file.";
}

function resetSeen(stateDir) {
  const hot = readJson(path.join(stateDir, "hot.json"), null);
  const age = Math.floor(Date.now() / 1000) - Number(hot?.created_at ?? 0);
  const blocks = hot && age < HOT_TTL_SECONDS && hot.blocks && typeof hot.blocks === "object" ? hot.blocks : {};
  // started_at: the stop review counts only files changed after it (see changedText).
  return { turn_count: 0, blocks, started_at: Date.now() };
}

// Dedup state is per session: several sessions open in one repo must not reset or suppress each
// other. An id that is not a plain token is hashed, so it can never name a path outside sessions/.
export function sessionKey(sessionId) {
  const sid = typeof sessionId === "string" ? sessionId.trim() : "";
  if (!sid) return "";
  return /^[A-Za-z0-9_-]{1,128}$/.test(sid) ? sid : createHash("sha256").update(sid).digest("hex").slice(0, 32);
}

export function seenFileFor(stateDir, sessionId) {
  if (!stateDir) return "";
  const key = sessionKey(sessionId);
  return key ? path.join(stateDir, "sessions", key, "seen-blocks.json") : path.join(stateDir, "seen-blocks.json");
}

function pruneSessions(stateDir, keep) {
  const root = path.join(stateDir, "sessions");
  let names = [];
  try {
    names = readdirSync(root);
  } catch {
    return;
  }
  const cutoff = Date.now() - SESSION_STATE_TTL_MS;
  for (const name of names) {
    if (name === keep) continue;
    const dir = path.join(root, name);
    try {
      const file = path.join(dir, "seen-blocks.json");
      const mtime = existsSync(file) ? statSync(file).mtimeMs : statSync(dir).mtimeMs;
      if (mtime < cutoff) rmSync(dir, { recursive: true, force: true });
    } catch {
      // pruning is advisory
    }
  }
}

export async function sessionStart(ctx, client) {
  if (ctx.input.source === "compact") return { context: "", notes: 0 };
  if (ctx.stateDir) pruneSessions(ctx.stateDir, sessionKey(ctx.input.session_id));
  const seen = ctx.seenFile ? resetSeen(ctx.stateDir) : null;
  // HARNESS_SESSION_START: index (default) injects one line per note (id, title, the opening of its
  // body) and leaves them out of the dedup window, so the per-prompt hook can still show the ones a
  // prompt needs; full injects note bodies; off injects nothing. ProofBench, 2026-11-20: full session
  // start cost ~3,500 tokens on every request and supplied the right note in 0 of 11 cases on Sonnet
  // (the per-prompt hook found all 11). In real runs index cut the overhead from ~6.0K to ~3.9K tokens
  // per request, with the same or better pass rates (Sonnet 16 vs 15 of 20, Haiku 19 vs 18).
  const mode = String(ctx.env.HARNESS_SESSION_START ?? "index").trim().toLowerCase() || "index";
  if (mode === "off") {
    if (seen) writeJson(ctx.seenFile, seen);
    return { context: "", notes: 0 };
  }
  const { found, always, entries, cap } = await bootstrapEntries(ctx, client);
  // Only an explicit `full` gets note bodies: a mistyped value falls back to the default, never to the
  // expensive form.
  if (mode !== "full") return sessionIndex(ctx, client, seen, { found, always, entries });

  const budget = intEnv(ctx.env, "HARNESS_BOOTSTRAP_MAX_CHARS", 9000);
  const notes = entries.map((e) => (e.id === null
    ? `## ${e.title}\n${clip(e.content, cap)}`
    : `## [${e.id} · ${e.namespace}] ${e.title}\n${clip(e.content, e.listed ? Math.min(cap || 400, 400) : cap)}`));
  const parts = [bootstrapHeader(ctx, found, "bootstrap")];
  if (client.unauthorized) parts.push(authNotice(client.api));
  parts.push(...always);
  const footer = namespacesFooter(ctx, found);
  const room = budget > 0 ? budget - footer.length - 200 : Infinity;
  let used = parts.join("\n\n").length;
  let kept = 0;
  for (const note of notes) {
    if (used + 2 + note.length > room) break;
    parts.push(note);
    used += 2 + note.length;
    kept += 1;
  }
  if (kept < notes.length) parts.push(`(${notes.length - kept} more note(s) not shown, to keep this block under the hook-output size limit.)`);
  parts.push(footer);

  if (seen) {
    // Only the notes actually shown enter the dedup window. Counting bootstrap repo notes (which carry
    // no id) against the id list used to mark notes that were never shown, hiding them from the
    // per-prompt hook for the next turns.
    for (const e of entries.slice(0, kept)) if (e.id !== null) seen.blocks[`pm:${e.id}`] = 0;
    writeJson(ctx.seenFile, seen);
  }
  const hasContent = always.length > 0 || kept > 0 || client.unauthorized;
  return { context: hasContent ? parts.join("\n\n") : "", notes: kept, scope: found.scope };
}

// The session-start candidates, in order: the bootstrap's repo notes (no id), then the repo's search
// hits, then the rules and conventions lists (`listed`, clipped harder in full mode).
async function bootstrapEntries(ctx, client) {
  const words = ctx.slug.split(/[-_.]+/).filter((w) => w.length > 1);
  const slugQuery = [...new Set([ctx.slug, ...words])].join(" ");
  const [boot, found, ...lists] = await Promise.all([
    client.call("POST", "memory_bootstrap", { body: { repo: ctx.slug } }),
    searchAll(client, ctx, slugQuery, 5, 10),
    ...["rules", "conventions"].map((ns) => client.list(ns, 30)),
  ]);

  const cap = intEnv(ctx.env, "HARNESS_BOOTSTRAP_NOTE_MAX_CHARS", 900);
  const always = [];
  for (const rule of boot?.personal_rules ?? []) always.push(`## (pref) ${rule.title || "rule"}\n${clip(rule.content, cap)}`);
  const keys = (boot?.secret_keys ?? []).map((k) => (typeof k === "string" ? k : k?.key)).filter(Boolean);
  if (keys.length) always.push(`## Secret keys (fetch by exact name via the memory secret tool): ${keys.join(", ")}`);

  const entries = [];
  for (const note of boot?.repo_notes ?? []) entries.push({ id: null, namespace: null, title: note.title || "note", content: note.content, listed: false });
  const lower = ctx.slug.toLowerCase();
  const mentions = (row) => `${row.title ?? ""} ${row.content ?? ""}`.toLowerCase().includes(lower);
  const shown = new Set();
  for (const row of mergeResults([found.rows], ctx.slug)) {
    if (!isRepoTagged(row, ctx.slug) && !mentions(row)) continue;
    entries.push({ id: row.id, namespace: row.namespace, title: row.title || "note", content: row.content, listed: false });
    shown.add(String(row.id));
  }
  for (const row of lists.flatMap(rowsOf)) {
    if (shown.has(String(row.id)) || isOtherRepo(row, ctx.slug)) continue;
    entries.push({ id: row.id, namespace: row.namespace, title: row.title || "note", content: row.content, listed: true });
    shown.add(String(row.id));
  }
  return { found, always, entries, cap };
}

const bootstrapHeader = (ctx, found, kind) => `bnl-memory ${kind} (repo: ${ctx.slug}) · ProofMEM, ${found.scope === "tenant" ? "tenant-wide" : `${ctx.namespaces.length} namespaces`}`;

// ProofMEM's persistent_recall searches one namespace unless told otherwise: an agent that named
// none searched `default` and was told "nothing" (exosdemo rehearsal, 2026-11-12). Say how to
// search them all, and what the reply's `elsewhere` means.
const namespacesFooter = (ctx, found) => `(Read from ProofMEM namespaces: ${found.scope === "tenant" ? "all (tenant-wide)" : ctx.namespaces.join(", ")}. `
  + 'For more, call persistent_recall with a query and namespaces: ["*"] (every namespace you can read), or one namespace; '
  + "when one namespace has no keyword match, the reply's elsewhere names the namespaces that do.)";

// HARNESS_SESSION_START=index: one line per note (id, title and the opening of its body), at most
// HARNESS_SESSION_INDEX_MAX (12) lines of HARNESS_SESSION_INDEX_SNIPPET (80) body characters. None of
// them enters the dedup window: the per-prompt hook decides which ones a prompt needs in full.
function sessionIndex(ctx, client, seen, { found, always, entries }) {
  const max = Math.max(0, intEnv(ctx.env, "HARNESS_SESSION_INDEX_MAX", 12));
  const snippet = Math.max(0, intEnv(ctx.env, "HARNESS_SESSION_INDEX_SNIPPET", 80));
  const lines = entries.slice(0, max).map((e) => {
    const head = `- ${e.id === null ? "" : `[${e.id} · ${e.namespace}] `}${clip(oneLine(e.title), 120)}`;
    const body = snippet > 0 ? clip(oneLine(e.content), snippet) : "";
    return body ? `${head} — ${body}` : head;
  });
  const parts = [`${bootstrapHeader(ctx, found, "index")} · one line per note`];
  if (client.unauthorized) parts.push(authNotice(client.api));
  parts.push(...always);
  if (lines.length) parts.push(lines.join("\n"));
  if (entries.length > lines.length) parts.push(`(${entries.length - lines.length} more note(s) not listed.)`);
  parts.push(`(Titles only: the memory hook adds the notes each prompt needs. To read one now, call persistent_recall with its title as the query and namespaces: ["*"].) ${namespacesFooter(ctx, found)}`);
  if (seen) writeJson(ctx.seenFile, seen);
  const hasContent = always.length > 0 || lines.length > 0 || client.unauthorized;
  return { context: hasContent ? parts.join("\n\n") : "", notes: lines.length, scope: found.scope };
}

// Rule cards (caveau-mem migration 067, on ProofMEM since 2026-11-22): a search row carries `card`, one
// or two imperative sentences a model wrote from that note alone, and `card_applies_when`, for as long
// as the note still matches the card. A line shows the card instead of the note's opening, which in a
// long incident write-up is mostly backstory. ProofBench, 2026-11-21/22: shown the opening, a Haiku
// agent used a delivered rule 3 times in 10; shown the card, 8 times in 11. A row without a card (an
// older server, a note edited since its card was written) shows its opening as before.
export const CARD_CHARS = 600;
export function noteBody(row, noteChars) {
  const card = typeof row?.card === "string" ? oneLine(row.card) : "";
  if (!card) return clip(oneLine(row?.content), noteChars);
  const when = typeof row.card_applies_when === "string" ? oneLine(row.card_applies_when) : "";
  return `${clip(card, CARD_CHARS)}${when ? ` (applies when: ${clip(when, 160)})` : ""}`;
}

export async function promptContext(ctx, client) {
  if (String(ctx.env.HARNESS_MEM_MODE ?? "").toLowerCase() === "off") return { context: "", notes: 0 };
  const clean = cleanPrompt(ctx.input.prompt, intEnv(ctx.env, "HARNESS_PROMPT_QUERY_CHARS", PROMPT_QUERY_CHARS));
  if (!clean) return { context: "", notes: 0 };
  const { query, source } = effectiveQuery(clean, ctx.stateDir, ctx.env);
  const seenFile = ctx.seenFile;
  const seen = seenFile ? readJson(seenFile, { turn_count: 0, blocks: {} }) : { turn_count: 0, blocks: {} };
  if (!seen.blocks || typeof seen.blocks !== "object") seen.blocks = {};
  if (typeof seen.started_at !== "number") seen.started_at = Date.now(); // a session older than this field
  const turn = Number(seen.turn_count ?? 0) + 1;
  seen.turn_count = turn;
  const dedupTurns = intEnv(ctx.env, "HARNESS_DEDUP_TURNS", 3);
  const topK = Math.max(1, intEnv(ctx.env, "HARNESS_MEM_TOP_K", 5));

  // Notes injected in the dedup window (session-start's included) are skipped below, so a tenant-wide
  // list must be long enough to still hold top K after them.
  const recent = Object.entries(seen.blocks).filter(([k, v]) => k.startsWith("pm:") && typeof v === "number" && turn - v <= dedupTurns).length;
  // Rules lane: a task rarely shares words with the rule that governs it ("add a hosting note" vs a
  // brand rule about EU wording), so rules lose to topical notes in the general list. A second,
  // parallel search over notes tagged as rules adds up to HARNESS_MEM_RULES_K of them (0 = off).
  const rulesK = Math.max(0, intEnv(ctx.env, "HARNESS_MEM_RULES_K", 3));
  const rulesTag = String(ctx.env.HARNESS_MEM_RULES_TAG ?? "type:rules").trim();
  const [found, rulesPayload] = await Promise.all([
    searchAll(client, ctx, query, 3, Math.min(TENANT_LIMIT_MAX, topK + recent)),
    // The lane needs tenant-wide search: a server the cache marks as without it is not asked again.
    rulesK > 0 && rulesTag && maybeTenantWide(client, ctx) ? client.searchTagged(query, rulesTag, Math.min(TENANT_LIMIT_MAX, rulesK + recent + topK)) : null,
  ]);
  const isRecent = (row) => {
    const last = seen.blocks[`pm:${row.id}`];
    return typeof last === "number" && turn - last <= dedupTurns;
  };
  const picked = [];
  for (const row of mergeResults([found.rows], ctx.slug)) {
    if (isRecent(row)) continue;
    picked.push(row);
    if (picked.length >= topK) break;
  }
  const taken = new Set(picked.map((row) => String(row.id)));
  const rules = [];
  for (const row of rowsOf(rulesPayload)) {
    if (rules.length >= rulesK) break;
    if (row?.id === undefined || row.id === null || taken.has(String(row.id)) || isRecent(row) || isOtherRepo(row, ctx.slug)) continue;
    rules.push({ ...row, lane: "rule" });
    taken.add(String(row.id));
  }
  picked.push(...rules);

  const lines = [];
  if (client.unauthorized && !seen.auth_notice) {
    lines.push(authNotice(client.api));
    seen.auth_notice = true;
  }
  let shown = 0;
  if (picked.length) {
    const scope = found.scope === "tenant" ? "tenant-wide" : `${ctx.namespaces.length} namespaces`;
    const header = (n, r) => `bnl-memory · ProofMEM (repo:${ctx.slug} · ${scope} · ${n} notes${r ? ` (${r} from the rules lane)` : ""} · query: ${source})`;
    const footer = rules.length
      ? "(Full note: persistent_recall on the proofmem MCP server with that note's namespace. A rule applies whenever its subject comes up: read it before you write that code.)"
      : "(Full note: persistent_recall on the proofmem MCP server with that note's namespace.)";
    const max = intEnv(ctx.env, "HARNESS_PROMPT_MAX_CHARS", 6000);
    // Notes without a card: ProofBench, 2026-11-21, a 950-character clip did no better than 300 (36 of
    // 50 both), so the default stays 300. With cards (any current ProofMEM) this rarely applies.
    const noteChars = Math.max(80, intEnv(ctx.env, "HARNESS_PROMPT_NOTE_CHARS", 300));
    // The rules lane goes first, and a line that does not fit is skipped, not the end of the list.
    // Before 0.2.17 the rules came last and the first line over the cap ended the list, so long
    // notes pushed the rules out: on ProofBench a 1,100-character clip cut rule delivery to 15 of 50.
    // The header and footer are reserved at their longest, so the block never exceeds max.
    let used = [...lines, header(picked.length, rules.length), footer].join("\n").length;
    const body = [];
    let shownRules = 0;
    for (const row of [...rules, ...picked.filter((r) => r.lane !== "rule")]) {
      const tag = row.lane === "rule" ? " · rule" : "";
      const line = `- [${row.id} · ${row.namespace}${tag}] ${oneLine(row.title) || "note"} — ${noteBody(row, noteChars)}`;
      if (max > 0 && used + 1 + line.length > max) continue;
      body.push(line);
      used += 1 + line.length;
      if (row.lane === "rule") shownRules += 1;
      seen.blocks[`pm:${row.id}`] = turn;
    }
    shown = body.length;
    if (shown) lines.push(header(shown, shownRules), ...body, footer);
  }
  if (seenFile) writeJson(seenFile, seen);
  return { context: lines.join("\n"), notes: shown, scope: found.scope };
}

// The text this session added in the working tree: `git diff HEAD` added lines plus untracked files
// (new files are most of a coding task's change), counting only files whose content changed at or
// after `sinceMs`. A working tree often carries old edits and thousands of untracked files that are
// not this session's change (the ProofBench clones were clean; real checkouts are not). Bounded; an
// unreadable repo gives nothing.
export function changedText(cwd, maxChars = 18000, sinceMs = 0) {
  const git = (dir, args) => {
    const r = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8", maxBuffer: 8 * 1024 * 1024, windowsHide: true, timeout: 5000 });
    return r.status === 0 ? r.stdout : "";
  };
  const fresh = (full) => {
    try {
      const st = statSync(full);
      return st.isFile() && st.mtimeMs >= sinceMs && st.size <= 200000;
    } catch {
      return false; // deleted or unreadable
    }
  };
  // `git diff` names paths from the repository root, `ls-files` from the working directory.
  const top = git(cwd, ["rev-parse", "--show-toplevel"]).trim();
  if (!top) return { files: [], added: "" };
  const tracked = git(top, ["diff", "HEAD", "--name-only", "-z"]).split("\0").filter(Boolean)
    .filter((rel) => fresh(path.join(top, rel))).slice(0, 200);
  const files = [];
  let added = "";
  if (tracked.length) {
    for (const line of git(top, ["diff", "HEAD", "--no-color", "--unified=0", "--", ...tracked]).split("\n")) {
      const file = /^\+\+\+ b\/(.+)$/.exec(line);
      if (file) files.push(file[1]);
      else if (line.startsWith("+") && !line.startsWith("+++")) added += `${line.slice(1)}\n`;
    }
  }
  for (const rel of git(cwd, ["ls-files", "--others", "--exclude-standard", "-z"]).split("\0").filter(Boolean)) {
    if (added.length >= maxChars) break;
    const full = path.join(cwd, rel);
    if (!fresh(full)) continue;
    try {
      files.push(rel);
      added += `${readFileSync(full, "utf8").slice(0, 6000)}\n`;
    } catch {
      // unreadable: skip it
    }
  }
  return { files, added: added.slice(0, maxChars) };
}

// Stop review (ProofBench, 2026-11-22: with rule cards, 41 of 50 tasks against 38 without it and 31
// with no memory). A rule the task text does not hint at often shows in the code the agent wrote (a
// function_exists() guard, a hand-rolled gate). When the agent tries to stop, search ProofMEM with what
// this session changed, window by window (general list + rules lane), and if notes rank in the top
// HARNESS_STOP_REVIEW_MAX_RANK, block that stop once and list up to HARNESS_STOP_REVIEW_K of them (as
// rule cards), asking the agent to check its change.
// Each change set is reviewed once (review_sig): a later stop reviews again only when the session's
// change is different. A stop Claude Code makes while continuing from a stop hook (stop_hook_active)
// never blocks, and what the agent changed in that continuation counts as reviewed, so fixing a
// review's finding does not trigger a second review of the same work. With no session state there is
// no review: nothing would stop it repeating.
export async function stopReview(ctx, client) {
  const none = { context: "", notes: 0, block: false };
  const mode = String(ctx.env.HARNESS_STOP_REVIEW ?? "on").trim().toLowerCase();
  if (["off", "0", "false", "no"].includes(mode)) return none;
  const seenFile = ctx.seenFile;
  if (!seenFile) return none;
  const seen = readJson(seenFile, { turn_count: 0, blocks: {} });
  if (!seen.blocks || typeof seen.blocks !== "object") seen.blocks = {};
  if (typeof seen.started_at !== "number") {
    // A session that began before this field existed: start counting changes now.
    seen.started_at = Date.now();
    writeJson(seenFile, seen);
    return none;
  }
  const { files, added } = changedText(ctx.cwd, 18000, seen.started_at - 2000);
  const sig = added.trim() ? createHash("sha256").update(`${files.join("\n")}\n${added}`).digest("hex").slice(0, 16) : "";
  if (ctx.input?.stop_hook_active) {
    if (sig && sig !== seen.review_sig) {
      seen.review_sig = sig;
      writeJson(seenFile, seen);
    }
    return none;
  }
  if (!sig || sig === seen.review_sig || !maybeTenantWide(client, ctx)) return none;

  const k = Math.max(1, intEnv(ctx.env, "HARNESS_STOP_REVIEW_K", 3));
  const maxRank = Math.max(1, intEnv(ctx.env, "HARNESS_STOP_REVIEW_MAX_RANK", 5));
  const rulesTag = String(ctx.env.HARNESS_MEM_RULES_TAG ?? "type:rules").trim();
  const best = new Map();
  let order = 0;
  for (let i = 0; i < added.length && i < 12 * 1500; i += 1500) {
    const query = `${files.join(" ")}\n${added.slice(i, i + 1500)}`.slice(0, PROMPT_QUERY_CHARS);
    const lists = await Promise.all([client.searchTenant(query, 10), rulesTag ? client.searchTagged(query, rulesTag, 10) : null]);
    for (const payload of lists) {
      rowsOf(payload).forEach((row, index) => {
        if (row?.id === undefined || row.id === null || index + 1 > maxRank || isOtherRepo(row, ctx.slug)) return;
        const key = String(row.id);
        const had = best.get(key);
        if (!had || index + 1 < had.rank) best.set(key, { rank: index + 1, order: had?.order ?? order++, row });
      });
    }
  }
  if (client.unauthorized) return none; // said once by the prompt hook; try again at the next stop
  seen.review_sig = sig; // searched: a change that matched nothing is not searched again either
  if (best.size === 0) {
    writeJson(seenFile, seen);
    return none;
  }
  const picked = [...best.values()].sort((a, b) => a.rank - b.rank || a.order - b.order).slice(0, k).map((b) => b.row);
  const noteChars = Math.max(80, intEnv(ctx.env, "HARNESS_PROMPT_NOTE_CHARS", 300));
  const lines = [
    "Before you finish: check the change you made against these team rules from ProofMEM. They matched the code you wrote.",
    "If your change breaks one, fix it now. If none applies, finish as you were.",
  ];
  for (const row of picked) {
    lines.push(`- [${row.id} · ${row.namespace}] ${oneLine(row.title) || "note"} — ${noteBody(row, noteChars)}`);
    seen.blocks[`pm:${row.id}`] = Number(seen.turn_count ?? 0);
  }
  writeJson(seenFile, seen);
  return { context: lines.join("\n"), notes: picked.length, block: true, scope: "tenant" };
}

// Stop: the one session-boundary marker session-progress.sh's bash path writes, as one request.
// Same body as _memory_http_episodic_log (caveaumem dialect); detail comes from the shell, which has
// already read the branch and head for the local breadcrumb.
export async function stopCheckpoint(ctx, client, detail) {
  const sid = typeof ctx.input?.session_id === "string" && ctx.input.session_id ? ctx.input.session_id : "unknown";
  const namespace = `harness-session-${sid}`;
  if (!NAMESPACE.test(namespace)) return { context: "", notes: 0, written: false };
  const body = {
    namespace,
    event_type: "harness session checkpoint",
    payload: { detail: String(detail ?? "") },
    tags: [`tool:${ctx.env.HARNESS_AGENT_HOST || "claude"}`, "role:orchestrator", "type:session-end"],
    data_class: String(ctx.env.HARNESS_MEMORY_DATA_CLASS || ctx.env.BUS_DATA_CLASS || "internal"),
  };
  const res = await client.call("POST", "memory_episodic", { body });
  return { context: "", notes: 0, written: res !== null };
}

// Builds the run context from the environment and the hook input; null = stay silent.
export function makeContext(event, input, env) {
  const cwd = typeof input?.cwd === "string" && input.cwd ? input.cwd : process.cwd();
  const stateKey = path.basename(path.resolve(cwd));
  if (!SLUG.test(stateKey)) return null;
  const slug = repoSlug(cwd, env);
  if (!slug) return null;
  const api = normalizeApiUrl(env.CAVEAUMEM_API_URL || env.CAVEAU_MEM_API || "");
  const authMode = String(env.HARNESS_MEMORY_AUTH ?? "auto").toLowerCase();
  const token = resolveToken(env);
  if (!api || authMode === "none" || (!token && authMode !== "proxy")) return null;
  const harnessHome = String(env.HARNESS_HOME ?? "").trim();
  const stateHome = String(env.HARNESS_STATE_HOME ?? "").trim();
  // A checkout keeps its state in $HARNESS_HOME/state. Without one, HARNESS_STATE_HOME names the
  // folder; only an absolute path counts, so a hook started in some other cwd never writes there.
  const stateRoot = harnessHome ? path.join(harnessHome, "state") : path.isAbsolute(stateHome) ? path.resolve(stateHome) : "";
  const stateDir = stateRoot ? path.join(stateRoot, stateKey) : "";
  return {
    event,
    env,
    input: input ?? {},
    cwd,
    slug,
    api,
    token,
    authMode,
    harnessHome,
    stateRoot,
    stateDir,
    seenFile: seenFileFor(stateDir, input?.session_id),
    namespaces: parseNamespaces(env, slug),
    // The stop review searches window by window (up to 24 requests), once per session.
    budgetMs: intEnv(env, "HARNESS_CAVEAUMEM_BUDGET_MS", event === "session-start" ? 2500 : event === "stop" ? 3000 : event === "stop-review" ? 20000 : 2000),
  };
}

export async function run(event, input, env = process.env, detail = "") {
  const started = Date.now();
  const ctx = makeContext(event, input, env);
  if (!ctx) return { output: "", stats: null };
  const client = new Client({ api: ctx.api, token: ctx.token, authMode: ctx.authMode, budgetMs: ctx.budgetMs });
  const result = event === "session-start" ? await sessionStart(ctx, client)
    : event === "stop" ? await stopCheckpoint(ctx, client, detail)
      : event === "stop-review" ? await stopReview(ctx, client)
        : await promptContext(ctx, client);
  const hookEventName = event === "session-start" ? "SessionStart" : "UserPromptSubmit";
  // A Stop hook continues the session with a top-level decision/reason, not additionalContext.
  const output = event === "stop-review"
    ? (result.block && result.context ? JSON.stringify({ decision: "block", reason: result.context }) : "")
    : result.context ? JSON.stringify({ hookSpecificOutput: { hookEventName, additionalContext: result.context } }) : "";
  const stats = {
    event,
    ms: Date.now() - started,
    requests: client.requests,
    notes: result.notes,
    bytes: Buffer.byteLength(result.context ?? "", "utf8"),
    scope: result.scope ?? "",
    unauthorized: client.unauthorized,
    written: result.written,
  };
  if (ctx.stateDir) {
    try {
      mkdirSync(ctx.stateDir, { recursive: true });
      appendFileSync(
        path.join(ctx.stateDir, "caveaumem-fast.log"),
        `${new Date().toISOString()} ${event} ms=${stats.ms} req=${stats.requests} notes=${stats.notes} bytes=${stats.bytes} scope=${stats.scope}${stats.written === undefined ? "" : ` written=${stats.written ? 1 : 0}`}${stats.unauthorized ? " auth=401" : ""}\n`,
      );
    } catch {
      // the log is advisory
    }
  }
  return { output, stats };
}

async function readStdin() {
  process.stdin.setEncoding("utf8");
  let raw = "";
  for await (const chunk of process.stdin) raw += chunk;
  return raw;
}

async function main() {
  const event = process.argv[2];
  if (event !== "session-start" && event !== "prompt" && event !== "stop" && event !== "stop-review") process.exit(0);
  let input = {};
  try {
    const raw = await readStdin();
    input = raw.trim() ? JSON.parse(raw) : {};
  } catch {
    input = {};
  }
  let output = "";
  try {
    ({ output } = await run(event, input, process.env, process.argv[3] ?? ""));
  } catch {
    // fail open
  }
  // End naturally (every request has closed its own connection) so stdout flushes in full. The
  // unref'd timer only fires if something unexpected still holds the event loop open.
  setTimeout(() => process.exit(0), 3000).unref();
  process.exitCode = 0;
  if (output) process.stdout.write(`${output}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main();
}
