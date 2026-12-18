/**
 * Company trust list (caveauAI Trust Center, Professional and up). A company's owners and admins keep
 * one list of the places their coding agents may send data to and the sources they may trust to read.
 * A machine gets that list once a person enrols it:
 *
 *   npx @bluenotelogic/harness init --egress-guard --company <one-time code from the Trust Center page>
 *
 * Enrolment is person-only. The egress guard refuses `--company` from every agent; this module is the
 * second lock: it needs an interactive terminal, shows the company, what its list trusts and blocks,
 * and what the machine will report, and goes ahead only when the person types "yes". The code is
 * checked first without spending it (preview), so nothing changes until then.
 *
 * What enrolment writes, beside the egress allowlist in ~/.claude/security (agents cannot edit that
 * folder, and the guard refuses to send company-device.json anywhere):
 *   company-device.json  the enrolment: server, company, device id and its token (owner-only file);
 *   trust-bundle.json    the signed list, as the server sent it.
 * The guard checks the bundle's signature against keys pinned in it, applies it, and refreshes it every
 * 15 minutes. A machine that is not enrolled is never touched; the personal allowlist keeps working.
 *
 * `egress status` says whether this machine is enrolled and what list is in force; `egress sync`
 * fetches the list now (and sends the counts the guard has queued, when the company has reporting on).
 */

import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname } from "node:path";
import { secureCredentialFile } from "./writers.js";
import { processTerminal, type Terminal } from "./terminal.js";

/** Where the Trust Center API lives. */
export const COMPANY_BASE = "https://ai.bluenotelogic.com";

export const DEVICE_FORMAT = "caveauai-trust-device/1";

export interface TrustEntry {
  kind: "host" | "git";
  pattern: string;
  as_destination: boolean;
  as_source: boolean;
}

export interface Enrollment {
  base: string;
  tenant: { id: number; name: string };
  device: string;
  token: string;
}

/** The parts of the vendored guard enrolment and status use. */
export interface TrustGuardApi {
  TRUST_BUNDLE_KEYS: Readonly<Record<string, string>>;
  trustPaths(allowlistPath: string): { device: string; bundle: string; checked: string; cursor: string };
  readEnrollment(allowlistPath: string): Enrollment | null;
  verifyTrustBundle(
    text: string,
    enrollment: Enrollment,
    opts?: { keys?: Record<string, string>; now?: number }
  ): { ok: true; seq: number; expires: string; entries: TrustEntry[]; deny: string[]; report: boolean; ignored: unknown[] } | { ok: false; error: string };
  trustBundleStatus(allowlistPath: string, opts?: { keys?: Record<string, string>; now?: number }): Record<string, unknown> & { state: string };
  refreshTrustBundle(opts: { allowlistPath: string; stateDir: string; keys?: Record<string, string>; fetchImpl?: typeof fetch; now?: number }): Promise<{ state: string; error?: string; sent?: number }>;
}

/** "abcd efgh-jklm" -> "ABCD-EFGH-JKLM"; null when it is not a code. */
export function parseCompanyCode(raw: string): string | null {
  const s = raw.toUpperCase().replace(/[\s-]/g, "");
  return /^[A-Z0-9]{12}$/.test(s) ? `${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8, 12)}` : null;
}

interface EnrolReply {
  ok?: boolean;
  error?: string;
  message?: string;
  preview?: boolean;
  tenant?: { id: number; name: string };
  device?: string;
  token?: string;
  report?: boolean;
  entries?: TrustEntry[];
  deny?: string[];
  bundle?: string;
}

async function post(fetchImpl: typeof fetch, base: string, body: Record<string, unknown>): Promise<EnrolReply> {
  let res: Response;
  try {
    res = await fetchImpl(`${base}/api/agent-guard/enroll.php`, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(20_000),
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(body),
    });
  } catch (e) {
    throw new Error(`could not reach ${base} (${(e as Error).message})`);
  }
  let reply: EnrolReply;
  try {
    reply = (await res.json()) as EnrolReply;
  } catch {
    throw new Error(`${base} answered HTTP ${res.status} without a readable reply`);
  }
  if (!res.ok || reply.ok !== true) throw new Error(reply.message || reply.error || `HTTP ${res.status}`);
  return reply;
}

function entryLines(entries: TrustEntry[]): { dest: string[]; src: string[] } {
  const dest: string[] = [];
  const src: string[] = [];
  for (const e of entries) {
    if (e.as_destination) dest.push(e.kind === "git" ? `${e.pattern} (git pushes)` : e.pattern);
    if (e.as_source) src.push(e.pattern);
  }
  return { dest, src };
}

function writePrivate(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600 });
  renameSync(tmp, path);
}

export interface EnrolOptions {
  code: string;
  allowlistPath: string;
  guard: TrustGuardApi;
  base?: string;
  name?: string;
  agents?: string[];
  dryRun?: boolean;
  term?: Terminal;
  fetchImpl?: typeof fetch;
  log?: (line: string) => void;
  /** Owner-only file permissions (Windows ACL); replaceable in tests. */
  secure?: (path: string) => void;
}

/**
 * Enrol this machine. Returns null when it is enrolled (or, with dryRun, after showing the preview), else why
 * nothing was changed. Never writes
 * anything before the person typed "yes", and refuses a machine that is already enrolled.
 */
export async function enrolCompany(o: EnrolOptions): Promise<string | null> {
  const log = o.log ?? ((l: string) => console.log(l));
  const term = o.term ?? processTerminal();
  const fetchImpl = o.fetchImpl ?? globalThis.fetch;
  const base = (o.base ?? COMPANY_BASE).replace(/\/+$/, "");
  const code = parseCompanyCode(o.code);
  if (!code) return "--company needs the one-time code from your company's Trust Center page (like ABCD-EFGH-JKLM).";
  if (!/^https:\/\/[a-z0-9.-]+(?::\d+)?$/i.test(base)) return `the Trust Center address must be https: ${base}`;
  const paths = o.guard.trustPaths(o.allowlistPath);
  const current = o.guard.readEnrollment(o.allowlistPath);
  if (current || existsSync(paths.device)) {
    return (
      `This machine is already enrolled${current ? ` in ${current.tenant.name || `company ${current.tenant.id}`}` : ""} (${paths.device}). ` +
      "To enrol it again, run `bnl-harness egress leave`, ask an owner or admin to revoke it on the Trust Center page (Devices), and run this again with a new code."
    );
  }
  if (!term.interactive) {
    return (
      "--company decides what your coding agents trust on this machine, so a person confirms it in a terminal. " +
      "This run has no terminal to ask in (an agent or a script started it), so nothing was changed and the code was not used. " +
      "Run it yourself in a terminal."
    );
  }

  let preview: EnrolReply;
  try {
    preview = await post(fetchImpl, base, { code, preview: true });
  } catch (e) {
    return `--company: ${(e as Error).message}`;
  }
  const company = preview.tenant?.name || `company ${preview.tenant?.id ?? "?"}`;
  const { dest, src } = entryLines(preview.entries ?? []);
  log("");
  log(`  --company enrols this machine in ${company}'s trust list (caveauAI Trust Center).`);
  if (dest.length) {
    log("  Coding agents on this machine could then send data to these without asking:");
    for (const l of dest) log(`    ${l}`);
  }
  if (src.length) {
    log("  and treat what they read from these as trusted:");
    for (const l of src) log(`    ${l}`);
  }
  if (!dest.length && !src.length) log("  The list trusts nothing yet; your company's admins can add to it later.");
  if (preview.deny?.length) log(`  It also blocks: ${preview.deny.join(", ")}`);
  log("  Your company's admins can change the list; changes arrive within 15 minutes. Your own allowlist still counts.");
  if (preview.report) {
    log("  For each ask or refusal, this machine will report the time, which agent, what the guard decided and the host");
    log("  names involved. Never commands, file contents, paths or who was at the machine. caveauAI keeps daily totals.");
  }
  if (o.dryRun) {
    log("  --dry-run: this machine was not enrolled and the code was not used.");
    return null;
  }
  const answer = (await term.ask('  Type "yes" to enrol this machine: ')).trim().toLowerCase();
  if (answer !== "yes") return '--company was not confirmed (the answer was not "yes"), so nothing was changed and the code was not used.';

  let reply: EnrolReply;
  try {
    reply = await post(fetchImpl, base, { code, name: (o.name ?? hostname()).slice(0, 120), agents: o.agents ?? [] });
  } catch (e) {
    return `--company: ${(e as Error).message}`;
  }
  if (!reply.tenant || reply.tenant.id !== preview.tenant?.id || typeof reply.device !== "string" || typeof reply.token !== "string" || typeof reply.bundle !== "string") {
    return "--company: the enrolment reply was not what the preview showed, so nothing was written. Revoke the new machine on the Trust Center page.";
  }
  const enrollment: Enrollment = { base, tenant: { id: reply.tenant.id, name: reply.tenant.name ?? "" }, device: reply.device, token: reply.token };
  const pinned = Object.keys(o.guard.TRUST_BUNDLE_KEYS).length > 0;
  if (pinned) {
    const v = o.guard.verifyTrustBundle(reply.bundle, enrollment);
    if (!v.ok) return `--company: the list from ${base} did not verify (${v.error}), so nothing was written. Revoke the new machine on the Trust Center page.`;
  }
  writePrivate(paths.device, `${JSON.stringify({ format: DEVICE_FORMAT, ...enrollment }, null, 2)}\n`);
  try {
    (o.secure ?? secureCredentialFile)(paths.device);
  } catch (e) {
    rmSync(paths.device, { force: true });
    return `--company: could not make ${paths.device} private to you (${(e as Error).message}), so it was removed. Revoke the new machine on the Trust Center page.`;
  }
  writePrivate(paths.bundle, reply.bundle);
  if (o.guard.readEnrollment(o.allowlistPath)?.device !== reply.device) {
    return `--company: ${paths.device} was written but the guard cannot read it back. Run \`bnl-harness egress status\`.`;
  }
  log(`  Enrolled in ${company} as ${reply.device}.`);
  if (!pinned) log("  This guard version has no Trust Center key pinned yet, so the list applies after you update the harness.");
  return null;
}

/** Lines for `egress status`. */
export function statusLines(allowlistPath: string, guard: TrustGuardApi): string[] {
  const s = guard.trustBundleStatus(allowlistPath);
  const out: string[] = [];
  if (s.state === "not-enrolled") {
    out.push("Company trust list: this machine is not enrolled.");
    out.push("  An owner or admin makes a code on the caveauAI Trust Center page (Devices); then run, yourself:");
    out.push("  npx @bluenotelogic/harness@latest init --egress-guard --company <code>");
    return out;
  }
  out.push(`Company trust list: enrolled in ${String(s["company"] || `company ${s["tenantId"]}`)} as ${String(s["device"])}.`);
  const when = (v: unknown) => (typeof v === "string" && v ? v : "never");
  switch (s.state) {
    case "ok":
      out.push(`  In force: ${s["entries"]} entries, ${s["deny"]} blocked; list ${s["seq"]}, expires ${s["expires"]}.`);
      if (Array.isArray(s["ignored"]) && s["ignored"].length) out.push(`  Left out by this guard's floor: ${s["ignored"].length}.`);
      out.push(`  Reporting: ${s["report"] ? "a record per ask or refusal (time, agent, decision, host names), never commands or text" : "off"}.`);
      break;
    case "revoked":
      out.push(
        s["revoked"] === "feature_disabled"
          ? "  Not applied: your company no longer has the Trust Center, so the guard removed the list and asks as before."
          : "  Not applied: an admin took this machine off the company list, so the guard removed it and asks as before."
      );
      out.push("  To stop checking, run `bnl-harness egress leave`.");
      break;
    case "off":
      out.push("  Not applied: this guard version has no Trust Center key pinned. Update the harness.");
      break;
    case "none":
      out.push("  Not applied yet: no list saved. Run `bnl-harness egress sync`.");
      break;
    default:
      out.push(`  Not applied: ${String(s["error"] ?? s.state)}. The guard keeps asking as if not enrolled until a good list arrives.`);
  }
  out.push(`  Last fetched: ${when(s["lastSuccess"])}${s["lastError"] ? `; last error: ${String(s["lastError"])}` : ""}.`);
  return out;
}

/**
 * `egress leave`: stop following the company list on this machine. Removes the enrolment, the saved list and
 * their bookkeeping files. It only removes trust, so agents may run it too; the machine then asks as before. The
 * Trust Center still lists the machine until an owner or admin revokes it there. Returns the exit code.
 */
export function leaveCompany(allowlistPath: string, guard: TrustGuardApi, log: (l: string) => void = console.log): number {
  const paths = guard.trustPaths(allowlistPath);
  const enrollment = guard.readEnrollment(allowlistPath);
  const files = [paths.device, paths.bundle, paths.checked, paths.cursor].filter((f) => existsSync(f));
  if (!files.length) {
    log("This machine is not enrolled in a company trust list; nothing to remove.");
    return 0;
  }
  const failed: string[] = [];
  for (const f of files) {
    try {
      rmSync(f, { force: true });
    } catch (e) {
      failed.push(`${f} (${(e as Error).message})`);
    }
  }
  if (failed.length) {
    log(`Could not remove: ${failed.join(", ")}. Delete them yourself; until then the guard may still apply the list.`);
    return 1;
  }
  const who = enrollment ? `${enrollment.tenant.name || `company ${enrollment.tenant.id}`} (${enrollment.device})` : "the company";
  log(`Left ${who}'s trust list: the guard asks as before, and your own allowlist still counts.`);
  if (enrollment) log("Ask an owner or admin to revoke this machine on the Trust Center page (Devices) as well.");
  return 0;
}

/** `egress sync`: fetch the list now. Returns the exit code. */
export async function syncCompany(allowlistPath: string, stateDir: string, guard: TrustGuardApi, log: (l: string) => void = console.log): Promise<number> {
  if (!guard.readEnrollment(allowlistPath)) {
    log("This machine is not enrolled in a company trust list; nothing to fetch.");
    return 1;
  }
  const r = await guard.refreshTrustBundle({ allowlistPath, stateDir });
  if (r.state === "revoked") {
    for (const l of statusLines(allowlistPath, guard)) log(l);
    return 1;
  }
  if (r.state === "failed") {
    log(`Could not fetch the company trust list: ${r.error ?? "unknown error"}`);
    return 1;
  }
  log(r.state === "updated" ? "Fetched a new company trust list." : "The company trust list is up to date.");
  if (typeof r.sent === "number" && r.sent > 0) log(`Sent ${r.sent} queued guard counts.`);
  for (const l of statusLines(allowlistPath, guard)) log(l);
  return 0;
}
