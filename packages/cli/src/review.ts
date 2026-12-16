/**
 * `bnl-harness egress review`: what the egress guard asked about or refused on this machine, ranked
 * by how often, with the allowlist lines that would have let it through. Free, local and read-only:
 * it reads this machine's guard logs and sends nothing anywhere.
 *
 * The logs are the guard's own (egress-guard.mjs logEvent): ~/.claude/state/shield/events.jsonl for
 * Claude Code, Codex, Antigravity and Copilot, and the git backstop's state folder for refused pushes.
 * Since the guard records structured fields (agent, final decision, reason codes, destinations), an
 * event says where the agent tried to send something. Older events carry only free text; they are
 * counted, never guessed at.
 *
 * It suggests only what the allowlist can express and a person might reasonably trust: a git
 * host/owner for a refused push or remote, and a host for an upload, ssh or network connection.
 * Never a campaign (IOC) domain, never a service that hosts anyone's uploads (paste sites, tunnels,
 * request bins), and never anything about refusals the allowlist cannot lift (secrets leaving the
 * machine, guard files, git hook bypasses).
 *
 * `--apply` adds the suggested lines, after a person at an interactive terminal reads them and types
 * "yes" (terminal.ts). The guard refuses `egress review --apply` from every agent; this is the second
 * lock. Like `init --egress-allowlist`, it only adds: nothing in the file is changed or removed.
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { egressAllowlistPath, mergeAllowlist, parseAllowlistFile, type GuardApi } from "./egress.js";
import { proofmemHome } from "./hookkey.js";
import { confirmTrustAddition, processTerminal, type Terminal } from "./terminal.js";
import { apply, readIfExists } from "./writers.js";

/** Reason codes the allowlist can lift, and the kind of entry that does. */
const LIFTABLE: Readonly<Record<string, "git" | "host">> = {
  "git-dest": "git",
  "upload-host": "host",
  "network-host": "host",
  "ssh-host": "host",
};

/**
 * Services that take anyone's uploads or open a tunnel to anywhere: a line for one of them would let
 * an agent hand your code to whoever reads it next. Never suggested (a person can still add one by
 * hand). Matched as the domain or any subdomain of it.
 */
export const NEVER_SUGGEST: readonly string[] = [
  "webhook.site", "requestbin.com", "requestcatcher.com", "pipedream.net", "beeceptor.com", "hookbin.com",
  "ngrok.io", "ngrok.app", "ngrok-free.app", "ngrok.dev", "trycloudflare.com", "loca.lt", "localtunnel.me",
  "serveo.net", "localhost.run", "pastebin.com", "paste.ee", "hastebin.com", "dpaste.com", "dpaste.org",
  "ix.io", "termbin.com", "0x0.st", "transfer.sh", "file.io", "temp.sh", "bashupload.com", "catbox.moe",
  "gofile.io", "anonfiles.com", "oshi.at", "interact.sh", "oast.fun", "burpcollaborator.net",
];

export interface Dest {
  kind: "git" | "host";
  host: string;
  owner?: string;
}

interface GuardEvent {
  at?: string;
  event?: string;
  agent?: string;
  final?: string;
  codes?: unknown;
  dests?: unknown;
  taint_hosts?: unknown;
}

export interface ReviewRow {
  /** The allowlist line that would lift these prompts, or null when none may be suggested. */
  entry: string | null;
  kind: "git" | "host";
  dest: string;
  prompts: number;
  refusals: number;
  last7: number;
  agents: string[];
  lastSeen: string;
  /** Why no line is suggested, or that the allowlist already has one. */
  note: string | null;
}

export interface Review {
  days: number;
  files: string[];
  events: number;
  rows: ReviewRow[];
  /** Hosts whose content tainted a session, with the number of later asks they were behind. */
  taint: Array<{ host: string; asks: number }>;
  /** Asks and refusals with no destination: taint, campaign domains, secrets, guard files. */
  other: Array<{ code: string; count: number }>;
  /** Events from a guard too old to record where they went. */
  unstructured: number;
  /** The lines --apply would add. */
  add: { git: string[]; hosts: string[] };
}

/** The guard logs on this machine (each with its rotated copy). Missing files are left out. */
export function guardLogFiles(home: string = homedir(), env: NodeJS.ProcessEnv = process.env): string[] {
  const dirs = [join(home, ".claude", "state"), join(proofmemHome(env), "git-backstop", "state")];
  const out: string[] = [];
  for (const dir of dirs) {
    for (const name of ["events.jsonl.1", "events.jsonl"]) {
      const f = join(dir, "shield", name);
      if (existsSync(f)) out.push(f);
    }
  }
  return out;
}

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

function dests(v: unknown): Dest[] {
  if (!Array.isArray(v)) return [];
  const out: Dest[] = [];
  for (const d of v) {
    if (!d || typeof d !== "object") continue;
    const { kind, host, owner } = d as Record<string, unknown>;
    if ((kind !== "git" && kind !== "host") || typeof host !== "string" || !host) continue;
    out.push({ kind, host: host.toLowerCase(), ...(typeof owner === "string" && owner ? { owner } : {}) });
  }
  return out;
}

const onList = (host: string, list: readonly string[]): boolean => list.some((d) => host === d || host.endsWith(`.${d}`));

/**
 * Build the review from raw log text (one JSON event per line). `allowRaw` is the allowlist file as it
 * is now, so a line added since the prompts is reported as already there. `now` is for tests.
 */
export function buildReview(
  logs: string[],
  guard: GuardApi,
  allowRaw: string | null,
  { days = 30, now = Date.now(), file = egressAllowlistPath(), files = [] as string[] } = {}
): Review {
  const allow = guard.normalizeAllowlist(parseAllowlistFile(allowRaw, file), file);
  const ioc = allow.ioc;
  const since = now - days * 86_400_000;
  const since7 = now - 7 * 86_400_000;
  const rows = new Map<string, ReviewRow & { agentSet: Set<string> }>();
  const taint = new Map<string, number>();
  const other = new Map<string, number>();
  let events = 0;
  let unstructured = 0;

  for (const text of logs) {
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      let e: GuardEvent;
      try {
        e = JSON.parse(line) as GuardEvent;
      } catch {
        continue;
      }
      if (!e || typeof e !== "object") continue;
      const isDecision = e.event === "ask" || e.event === "deny" || e.event === "push-refused";
      if (!isDecision) continue;
      const t = Date.parse(String(e.at ?? ""));
      if (!Number.isFinite(t) || t < since || t > now + 86_400_000) continue;
      events++;
      const codes = strings(e.codes);
      if (!codes.length || typeof e.final !== "string") {
        unstructured++;
        continue;
      }
      const final = e.final === "deny" ? "deny" : "ask";
      const agent = typeof e.agent === "string" ? e.agent : "unknown";
      const liftable = dests(e.dests).filter((d) => codes.some((c) => LIFTABLE[c] === d.kind));
      for (const d of liftable) {
        const destText = d.kind === "git" ? `${d.host}/${d.owner ?? "?"}` : d.host;
        const key = `${d.kind}|${destText}`;
        let row = rows.get(key);
        if (!row) {
          row = { ...suggest(d, guard, allow, ioc), kind: d.kind, dest: destText, prompts: 0, refusals: 0, last7: 0, agents: [], agentSet: new Set(), lastSeen: "" };
          rows.set(key, row);
        }
        if (final === "deny") row.refusals++;
        else row.prompts++;
        if (t >= since7) row.last7++;
        row.agentSet.add(agent);
        const at = new Date(t).toISOString();
        if (at > row.lastSeen) row.lastSeen = at;
      }
      for (const c of codes) {
        if (c === "taint" || c === "taint-malicious") {
          for (const h of strings(e.taint_hosts)) taint.set(h.toLowerCase(), (taint.get(h.toLowerCase()) ?? 0) + 1);
        }
        if (!LIFTABLE[c] || !liftable.length) other.set(c, (other.get(c) ?? 0) + 1);
      }
    }
  }

  const ranked = [...rows.values()]
    .map(({ agentSet, ...r }) => ({ ...r, agents: [...agentSet].sort() }))
    .sort((a, b) => b.prompts + b.refusals - (a.prompts + a.refusals) || (a.dest < b.dest ? -1 : 1));
  const add = { git: [] as string[], hosts: [] as string[] };
  for (const r of ranked) {
    if (!r.entry || r.note) continue;
    (r.kind === "git" ? add.git : add.hosts).push(r.entry);
  }
  return {
    days,
    files,
    events,
    rows: ranked,
    taint: [...taint].map(([host, asks]) => ({ host, asks })).sort((a, b) => b.asks - a.asks || (a.host < b.host ? -1 : 1)),
    other: [...other].map(([code, count]) => ({ code, count })).sort((a, b) => b.count - a.count || (a.code < b.code ? -1 : 1)),
    unstructured,
    add,
  };
}

/** The line to suggest for one destination, or why there is none. */
function suggest(d: Dest, guard: GuardApi, allow: ReturnType<GuardApi["normalizeAllowlist"]>, ioc: string[]): { entry: string | null; note: string | null } {
  if (onList(d.host, ioc)) return { entry: null, note: "a known exfiltration (campaign) domain: never trust it" };
  if (onList(d.host, NEVER_SUGGEST)) return { entry: null, note: "anyone can read what is sent there: not suggested" };
  if (d.kind === "git") {
    if (!d.owner) return { entry: null, note: `no owner in the URL; add ${d.host}/* yourself only if you control every repository on ${d.host}` };
    const entry = `${d.host}/${d.owner}`;
    const back = guard.normalizeAllowlist({ git: [entry] }).git[0];
    if (!back || back.host !== d.host || back.owner !== d.owner) return { entry: null, note: "cannot be written as an allowlist line" };
    if (guard.gitDestinationAllowed({ kind: "remote", host: d.host, owner: d.owner }, allow)) return { entry, note: "already on the allowlist" };
    return { entry, note: null };
  }
  const back = guard.normalizeAllowlist({ hosts: [d.host] }).hosts[0];
  if (back !== d.host) return { entry: null, note: "cannot be written as an allowlist line" };
  if (guard.hostAllowed(d.host, allow)) return { entry: d.host, note: "already on the allowlist" };
  return { entry: d.host, note: null };
}

/** The review as text for a person. */
export function formatReview(r: Review, file: string): string {
  const out: string[] = [];
  out.push(`Egress guard review: the last ${r.days} days on this machine (nothing leaves it).`);
  if (!r.files.length) {
    out.push("", "No guard log yet: the guard has not asked about or refused anything here.");
    return out.join("\n");
  }
  out.push(`${r.events} prompt(s) and refusal(s) logged.`);
  if (r.rows.length) {
    out.push("", "Where agents tried to send something (prompts = you were asked; refused = Codex, Antigravity, Copilot or the push backstop said no):");
    for (const row of r.rows) {
      const counts = `${row.prompts} prompt(s), ${row.refusals} refused, ${row.last7} in the last 7 days`;
      out.push(`  ${row.kind === "git" ? "git " : "host"} ${row.dest}  ${counts}; ${row.agents.join(", ")}; last ${row.lastSeen.slice(0, 10)}`);
      if (row.note) out.push(`       ${row.note}`);
    }
  }
  if (r.add.git.length || r.add.hosts.length) {
    out.push("", `Lines that would let these through, if you trust them (${file}):`);
    if (r.add.git.length) out.push(`  "git":   ${r.add.git.map((e) => JSON.stringify(e)).join(", ")}`);
    if (r.add.hosts.length) out.push(`  "hosts": ${r.add.hosts.map((e) => JSON.stringify(e)).join(", ")}`);
    out.push("Only add places you trust with your code. To add them after reading them, run in your own terminal:");
    out.push("  npx @bluenotelogic/harness egress review --apply");
  } else if (r.rows.length) {
    out.push("", "No line to suggest.");
  }
  if (r.taint.length) {
    out.push("", "Reads that made later actions ask (a session that read untrusted content asks before a push to main, ssh as root and the like). The allowlist does not change these:");
    for (const t of r.taint.slice(0, 15)) out.push(`  ${t.host}  behind ${t.asks} ask(s)`);
  }
  if (r.other.length) {
    out.push("", "Other prompts and refusals, which no allowlist line lifts:");
    for (const o of r.other) out.push(`  ${o.code}  ${o.count}`);
  }
  if (r.unstructured) out.push("", `${r.unstructured} older event(s) were logged by a guard that did not yet record destinations.`);
  return out.join("\n");
}

export interface ReviewOptions {
  days: number;
  apply: boolean;
  json: boolean;
}

/** `egress review`: print the review; with --apply, add its lines after a person confirms. */
export async function runReview(
  opts: ReviewOptions,
  guard: GuardApi,
  { home = homedir(), env = process.env, now = Date.now(), term = processTerminal(), write = writeAllowlist } = {}
): Promise<{ code: number; review: Review }> {
  const file = egressAllowlistPath(home);
  const files = guardLogFiles(home, env);
  const allowRaw = readIfExists(file);
  let review: Review;
  try {
    review = buildReview(files.map((f) => readFileSync(f, "utf8")), guard, allowRaw, { days: opts.days, now, file, files });
  } catch (e) {
    console.error(`egress review: ${(e as Error).message}`);
    return { code: 1, review: emptyReview(opts.days, files) };
  }
  console.log(opts.json ? JSON.stringify(review, null, 2) : formatReview(review, file));
  if (!opts.apply) return { code: 0, review };
  const count = review.add.git.length + review.add.hosts.length;
  if (!count) {
    console.log("\nNothing to add.");
    return { code: 0, review };
  }
  const refusal = await confirmTrustAddition(review.add, file, "egress review --apply", "npx @bluenotelogic/harness egress review", term);
  if (refusal) {
    console.error(refusal);
    return { code: 1, review };
  }
  // Read again: the file may have changed while the person was reading.
  const before = readIfExists(file);
  write(file, before, mergeAllowlist(before, review.add.git, file, review.add.hosts));
  console.log(`Added ${count} line(s) to ${file}.`);
  return { code: 0, review };
}

function emptyReview(days: number, files: string[]): Review {
  return { days, files, events: 0, rows: [], taint: [], other: [], unstructured: 0, add: { git: [], hosts: [] } };
}

function writeAllowlist(file: string, before: string | null, after: string): void {
  apply([{ path: file, before, after }], false);
}
