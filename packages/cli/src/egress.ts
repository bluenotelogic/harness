/**
 * The egress allowlist the egress guard reads (Injection Shield): one file per machine,
 * ~/.claude/security/egress-allowlist.json, shared by every agent this CLI installs the guard into.
 *
 * The installer never widens it on its own. `init` reads the repository's remotes and PROPOSES the
 * host/owner entries an agent needs to push there; it writes them only with --egress-allowlist, and
 * then it only adds: entries already there, every other key and their order stay as they were. A
 * file it cannot read is refused, never replaced.
 *
 * Until the file exists, the guard on a machine this CLI set up runs in IOC-only mode (the plugin
 * config's egressMissingAllowlist): known exfiltration domains, git URL rewrites, hook bypasses and
 * secrets sent off the machine are refused; pushes to a repository's existing remotes go through.
 * Once the file exists it is the whole list: a remote that is not on it is refused, in every
 * repository on the machine.
 *
 * Remote URLs are parsed by the guard's own parseDestination (assets/shared/egress-guard.mjs,
 * vendored from caveau-harness), so the entries proposed here are exactly the ones the guard
 * matches. A remote URL is never printed or stored: only its host and owner.
 */

import { homedir } from "node:os";
import { join } from "node:path";
import type { Remote } from "./remotes.js";
import type { FileChange } from "./writers.js";

interface Destination {
  kind: string;
  host?: string;
  owner?: string;
}

interface Allowlist {
  git: Array<{ host: string; owner: string }>;
  hosts: string[];
  ioc: string[];
}

/** The parts of the vendored guard the installer uses. */
export interface GuardApi {
  parseDestination(spec: string): Destination;
  normalizeAllowlist(raw: unknown, file?: string): Allowlist;
  gitDestinationAllowed(dest: Destination, allow: Allowlist): boolean;
  hostAllowed(host: string, allow: Allowlist): boolean;
}

/** The vendored guard, the same file every guard target installs. */
export async function loadGuard(): Promise<GuardApi> {
  return (await import(new URL("../assets/shared/egress-guard.mjs", import.meta.url).href)) as GuardApi;
}

/** The same path the Antigravity adapter passes the guard (antigravity-hook.mjs egressPaths). */
export function egressAllowlistPath(home: string = homedir()): string {
  return join(home, ".claude", "security", "egress-allowlist.json");
}

/** The header of a file this CLI creates. */
export const EGRESS_ALLOWLIST_README: readonly string[] = [
  "Egress allowlist for the egress guard (Injection Shield). It refuses every git remote not listed here.",
  "git: host/owner, or host/* for every owner on a host you control.",
  "hosts: where uploads (curl, scp, rsync and the like) may go: a host, *.domain or an IPv4 CIDR.",
  "ioc: extra known-bad domains, always refused (the guard ships the published ones).",
  "Created by `bnl-harness init --egress-allowlist`, which only ever adds entries.",
  "Edit it yourself: the guard refuses agent edits to this file.",
];

export interface EgressProposal {
  /** host/owner entries to add, in remote order, without duplicates. */
  add: string[];
  /** Remote names the allowlist already covers (a local path always is). */
  covered: string[];
  /** Remotes on a known exfiltration domain: never proposed, always reported. */
  ioc: Array<{ remote: string; host: string }>;
  /** Remotes the guard cannot match by host and owner: a person adds those by hand. */
  skipped: Array<{ remote: string; why: string }>;
}

/** The file's JSON, or an error naming why it cannot be used. A missing file is an empty object. */
export function parseAllowlistFile(raw: string | null, file: string): Record<string, unknown> {
  if (raw === null) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    throw new Error(`${file} is not valid JSON (${(e as Error).message}); fix it by hand, nothing was changed`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${file} is not a JSON object; fix it by hand, nothing was changed`);
  }
  const git = (parsed as Record<string, unknown>)["git"];
  if (git !== undefined && !Array.isArray(git)) {
    throw new Error(`${file}: "git" is not a list; fix it by hand, nothing was changed`);
  }
  return parsed as Record<string, unknown>;
}

/**
 * The entries that would let an agent push to these remotes. Throws when the existing file cannot
 * be read as an allowlist (the caller refuses rather than guess).
 */
export function proposeEgress(remotes: Remote[], allowlistRaw: string | null, guard: GuardApi, file = egressAllowlistPath()): EgressProposal {
  const allow = guard.normalizeAllowlist(parseAllowlistFile(allowlistRaw, file), file);
  const proposal: EgressProposal = { add: [], covered: [], ioc: [], skipped: [] };
  for (const remote of remotes) {
    const dest = guard.parseDestination(remote.url);
    if (dest.kind === "local") {
      proposal.covered.push(remote.name);
      continue;
    }
    if (dest.kind !== "remote" || !dest.host) {
      proposal.skipped.push({ remote: remote.name, why: "its URL is not one the guard can match by host and owner" });
      continue;
    }
    const host = dest.host;
    if (allow.ioc.some((d) => host === d || host.endsWith(`.${d}`))) {
      proposal.ioc.push({ remote: remote.name, host });
      continue;
    }
    if (guard.gitDestinationAllowed(dest, allow)) {
      proposal.covered.push(remote.name);
      continue;
    }
    if (!dest.owner) {
      proposal.skipped.push({ remote: remote.name, why: `its path names no owner; add ${host}/* yourself if you trust every repository on ${host}` });
      continue;
    }
    const entry = `${host}/${dest.owner}`;
    // Only an entry the guard reads back as the same host/owner is proposed (an IPv6 host is not).
    const back = guard.normalizeAllowlist({ git: [entry] }).git[0];
    if (!back || back.host !== host || back.owner !== dest.owner) {
      proposal.skipped.push({ remote: remote.name, why: `${host} cannot be written as an allowlist entry` });
      continue;
    }
    if (!proposal.add.includes(entry)) proposal.add.push(entry);
  }
  return proposal;
}

/**
 * The file with `add` appended to its git list and `addHosts` to its hosts list. Everything else in it
 * is kept as it was.
 */
export function mergeAllowlist(before: string | null, add: string[], file = egressAllowlistPath(), addHosts: string[] = []): string {
  const current = parseAllowlistFile(before, file);
  if (addHosts.length && current["hosts"] !== undefined && !Array.isArray(current["hosts"])) {
    throw new Error(`${file}: "hosts" is not a list; fix it by hand, nothing was changed`);
  }
  const base: Record<string, unknown> =
    before === null ? { _readme: [...EGRESS_ALLOWLIST_README], git: [], hosts: [], ioc: [] } : { ...current };
  const git = Array.isArray(base["git"]) ? [...(base["git"] as unknown[])] : [];
  const have = new Set(git.filter((g): g is string => typeof g === "string").map((g) => g.trim().toLowerCase()));
  for (const entry of add) {
    if (!have.has(entry.toLowerCase())) {
      git.push(entry);
      have.add(entry.toLowerCase());
    }
  }
  base["git"] = git;
  if (addHosts.length) {
    const hosts = Array.isArray(base["hosts"]) ? [...(base["hosts"] as unknown[])] : [];
    const haveHost = new Set(hosts.filter((h): h is string => typeof h === "string").map((h) => h.trim().toLowerCase()));
    for (const entry of addHosts) {
      if (!haveHost.has(entry.toLowerCase())) {
        hosts.push(entry);
        haveHost.add(entry.toLowerCase());
      }
    }
    base["hosts"] = hosts;
  }
  return `${JSON.stringify(base, null, 2)}\n`;
}

/** The change --egress-allowlist makes, or null when every proposed entry is already there. */
export function planEgressAllowlist(file: string, before: string | null, add: string[]): FileChange | null {
  if (!add.length) return null;
  return {
    path: file,
    before,
    after: mergeAllowlist(before, add, file),
    notice:
      before === null
        ? "created: the egress guard now refuses every git remote not on this list, in every repository on this machine"
        : `added ${add.join(", ")}`,
  };
}

/** What the guard will do on this machine, for the doctor. */
export type EgressStatus =
  | { state: "allowlist"; entries: number }
  | { state: "ioc-only" }
  | { state: "missing" }
  | { state: "broken"; error: string };

/**
 * `raw` is the allowlist file (null when absent); `missingMode` is the plugin config's
 * egressMissingAllowlist. A file the installer could not merge into counts as broken.
 */
export function egressStatus(file: string, raw: string | null, missingMode: unknown): EgressStatus {
  if (raw === null) return missingMode === "ioc-only" ? { state: "ioc-only" } : { state: "missing" };
  try {
    const git = parseAllowlistFile(raw, file)["git"];
    return { state: "allowlist", entries: Array.isArray(git) ? git.length : 0 };
  } catch (e) {
    return { state: "broken", error: (e as Error).message };
  }
}

/** What `init` knows about the allowlist before it plans anything. */
export interface EgressPlan {
  file: string;
  /** The file as it is now, or null when there is none. */
  before: string | null;
  /** null when the file exists but cannot be read as an allowlist (`error` says why). */
  proposal: EgressProposal | null;
  error: string | null;
}

export function readEgressPlan(remotes: Remote[], guard: GuardApi, file: string, before: string | null): EgressPlan {
  try {
    return { file, before, proposal: proposeEgress(remotes, before, guard, file), error: null };
  } catch (e) {
    return { file, before, proposal: null, error: (e as Error).message };
  }
}

/**
 * What the plugin config records for a machine with no allowlist: "ioc-only" while there is none
 * (after this run), else nothing, so a file deleted later is refused, not quietly bypassed.
 */
export function egressMissingMode(allowlistAfterRun: string | null): "ioc-only" | null {
  return allowlistAfterRun === null ? "ioc-only" : null;
}
