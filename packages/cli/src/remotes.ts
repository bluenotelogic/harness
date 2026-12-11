/**
 * Git remotes, read for one purpose: which forge repository this checkout pushes to, as a bare host
 * and `owner/name` for the repo manifest. And the one place connect runs git to fetch code: `--clone`.
 *
 * Read-only toward the checkout: `git remote`, `git remote get-url --push` and `git config --get`.
 * A remote URL is never printed or stored whole (it can carry a user name or a token); only its host
 * and `owner/name` leave this file.
 */

import { spawnSync } from "node:child_process";
import { isBareHost, isOwnerName } from "./manifest.js";

export interface RunResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

/** Runs git with these arguments (in `cwd`, when given). Injected in tests. */
export type GitRunner = (args: string[], cwd?: string) => RunResult;

export const runGit: GitRunner = (args, cwd) => {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "", ...(r.error ? { error: r.error } : {}) };
};

export interface ForgeRef {
  host: string;
  repo: string;
}

const SCHEMES = new Set(["ssh", "git+ssh", "ssh+git", "https", "http", "git"]);

/** `owner/name` from a remote's path, without a leading slash, a trailing slash or `.git`. */
function ownerName(path: string): string | null {
  const trimmed = path.replace(/^\/+/, "").replace(/\/+$/, "").replace(/\.git$/i, "");
  return isOwnerName(trimmed) ? trimmed : null;
}

/**
 * The host and `owner/name` of a remote URL: ssh:// (with a port or not), scp-like
 * `[user@]host:owner/name`, https:// and git://. The owner and name keep the remote's own case; the
 * host is lower-cased. A local path, file://, a path deeper than owner/name, or a host a manifest
 * cannot hold gives null.
 */
export function parseRemoteUrl(raw: string): ForgeRef | null {
  const text = raw.trim();
  if (!text || /\s/.test(text)) return null;
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//.exec(text);
  let host: string;
  let path: string;
  if (scheme) {
    if (!SCHEMES.has((scheme[1] as string).toLowerCase())) return null;
    let url: URL;
    try {
      url = new URL(text);
    } catch {
      return null;
    }
    host = url.hostname.toLowerCase();
    path = url.pathname;
  } else {
    // scp-like syntax only when no slash comes before the first colon (git's own rule), and never a
    // Windows drive letter, which git reads as a local path.
    if (/^[A-Za-z]:[\\/]/.test(text)) return null;
    const m = /^(?:[^@/:]+@)?([^@/:]+):(.+)$/.exec(text);
    if (!m) return null;
    host = (m[1] as string).toLowerCase();
    path = m[2] as string;
  }
  const repo = ownerName(path);
  return repo && isBareHost(host) ? { host, repo } : null;
}

/** github.com and its subdomains (ssh.github.com): a mirror, never the forge of record here. */
export function isGithubHost(host: string): boolean {
  return host === "github.com" || host.endsWith(".github.com");
}

export interface Remote {
  name: string;
  /** The push URL. Never printed. */
  url: string;
}

export interface ForgeRemote extends ForgeRef {
  remote: string;
  /** Other candidate remotes that point somewhere else (names only), for a notice. */
  others: string[];
}

/**
 * The forge this checkout pushes to: among remotes whose push URL parses and whose host is neither
 * GitHub nor in `exclude` (the ProofGit host), the current branch's push remote, else `origin`, else
 * the first in git's order.
 */
export function pickForgeRemote(remotes: Remote[], preferred: string[], exclude: string[]): ForgeRemote | null {
  const candidates = remotes
    .map((r) => ({ r, ref: parseRemoteUrl(r.url) }))
    .filter((c): c is { r: Remote; ref: ForgeRef } => c.ref !== null && !isGithubHost(c.ref.host) && !exclude.includes(c.ref.host));
  if (!candidates.length) return null;
  const chosen =
    preferred.map((name) => candidates.find((c) => c.r.name === name)).find((c) => c !== undefined) ??
    candidates.find((c) => c.r.name === "origin") ??
    (candidates[0] as { r: Remote; ref: ForgeRef });
  const others = candidates
    .filter((c) => c !== chosen && (c.ref.host !== chosen.ref.host || c.ref.repo !== chosen.ref.repo))
    .map((c) => c.r.name);
  return { ...chosen.ref, remote: chosen.r.name, others };
}

/** The remotes of the checkout at `dir` with their push URLs, and the current branch's push remote first. */
export function readRemotes(dir: string, git: GitRunner = runGit): { remotes: Remote[]; preferred: string[] } {
  const names = git(["remote"], dir);
  if (names.status !== 0) return { remotes: [], preferred: [] };
  const remotes: Remote[] = [];
  for (const name of names.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)) {
    const url = git(["remote", "get-url", "--push", name], dir);
    if (url.status === 0 && url.stdout.trim()) remotes.push({ name, url: url.stdout.trim() });
  }
  const get = (key: string): string | null => {
    const r = git(["config", "--get", key], dir);
    return r.status === 0 && r.stdout.trim() ? r.stdout.trim() : null;
  };
  const preferred: string[] = [];
  const branch = git(["symbolic-ref", "--quiet", "--short", "HEAD"], dir);
  const b = branch.status === 0 ? branch.stdout.trim() : "";
  for (const value of [b ? get(`branch.${b}.pushRemote`) : null, get("remote.pushDefault"), b ? get(`branch.${b}.remote`) : null]) {
    if (value && !preferred.includes(value)) preferred.push(value);
  }
  return { remotes, preferred };
}

// --- --clone ----------------------------------------------------------------------------------------

export interface CloneSource {
  /** What git clones from. Holds no credential: a user:password@ or token@ part is refused. */
  url: string;
  /** The folder git would create: the last path segment without `.git`. */
  name: string;
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * `--clone <url>`: the repository's full clone URL, from its own forge. Only ssh://, scp-like
 * `user@host:path` and https:// (http:// on this machine only) are accepted: never a local path,
 * file://, or git's ext:: transport, which runs a command. An https URL with any user part is
 * refused, because that part is how a token rides in a URL; an ssh user name (git@) is not a
 * credential and is kept. The `owner/name` short form is refused: which forge it means is a guess
 * (ProofGit mirrors repositories whose forge of record is elsewhere). Messages never repeat the value.
 */
export function parseCloneSource(raw: string): CloneSource {
  const text = raw.trim();
  const refuse = (why: string): never => {
    throw new Error(`--clone ${why}`);
  };
  if (!text || /\s/.test(text) || text.startsWith("-")) refuse("wants the repository's full clone URL (ssh:// or https://)");
  if (isOwnerName(text)) {
    refuse(
      "wants the repository's full clone URL from its own forge, such as ssh://git@<forge>/<owner>/<name>.git " +
        "or https://<forge>/<owner>/<name>.git; the owner/name short form is not supported"
    );
  }
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//.exec(text);
  let path: string;
  if (scheme) {
    const proto = (scheme[1] as string).toLowerCase();
    let url: URL;
    try {
      url = new URL(text);
    } catch {
      return refuse("wants the repository's full clone URL (ssh:// or https://)");
    }
    if (proto === "https" || proto === "http") {
      if (url.username || url.password) refuse("must not carry a user name, password or token (user:password@host); git signs in itself");
      if (proto === "http" && !LOOPBACK.has(url.hostname)) refuse("must be https (http only for localhost)");
      if (url.search || url.hash) refuse("takes no ?query or #fragment");
    } else if (proto === "ssh") {
      if (url.password) refuse("must not carry a password");
    } else {
      refuse("wants the repository's full clone URL (ssh:// or https://)");
    }
    if (!url.hostname) refuse("needs a host");
    path = url.pathname;
  } else {
    if (/^[A-Za-z]:[\\/]/.test(text) || text.startsWith("/") || text.startsWith(".")) refuse("clones from a forge, not a local path");
    // [user@]host:path, with a plain user name: a `user:password@` part does not match, nor does `::`.
    const m = /^(?:[A-Za-z0-9._-]+@)?([A-Za-z0-9.-]+):([^:@]+)$/.exec(text);
    if (!m) refuse("wants the repository's full clone URL (ssh:// or https://), and never a password");
    path = (m as RegExpExecArray)[2] as string;
  }
  const name = path.replace(/\/+$/, "").split("/").pop()?.replace(/\.git$/i, "") ?? "";
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) refuse("needs a repository name at the end of its path");
  return { url: text, name };
}

/** The clone command: `--` ends the options, so a URL can never be read as one. */
export function cloneArgs(source: CloneSource, target: string): string[] {
  return ["clone", "--", source.url, target];
}
