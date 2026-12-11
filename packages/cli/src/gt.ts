/**
 * Gitea's official CLI, `gt`: what the proofgit-workflow skill drives for pull requests, issues,
 * reviews and CI on the repository's own forge (Gitea 28 or later).
 *
 * DETECTED, NEVER REQUIRED, NEVER FETCHED. `connect` and both doctors print one information line:
 * whether a `gt` is on PATH, and which version. A missing or unusable gt is never a failure, nor a
 * warning, and nothing here downloads, installs, upgrades or signs in anything. The one command run
 * is `gt --version`, with gt's release check and its extensions turned off (GITEA_CLI_NO_UPDATE_NOTIFIER
 * and GITEA_CLI_NO_EXTENSIONS, `gt help environment`), so it asks no server anything; gt skips that
 * check anyway when its output is not a terminal (`gt upgrade --help`).
 */

import { findOnPath, runnerFor, type CommandRunner } from "./claude.js";

/** Where Gitea publishes gt's releases, each file with its .sha256 beside it. */
export const GT_DOWNLOADS = "https://dl.gitea.com/gitea-cli/";

/** The gt release whose own help the proofgit-workflow skill is checked against (test/fixtures/gt-2.0.0-help). */
export const GT_CHECKED_VERSION = "2.0.0";

/** How long `gt --version` may take before it counts as not answering. */
const VERSION_TIMEOUT_MS = 10_000;

export type GtStatus =
  /** Gitea's CLI, at this version. */
  | { state: "found"; path: string; version: string }
  /** A `gt` that did not answer `gt --version` as Gitea's CLI does (another program of that name, or a broken one). */
  | { state: "other"; path: string }
  /** No `gt` on PATH. */
  | { state: "missing" };

/** The first line of Gitea's `gt --version`: "gt version 2.0.0 (2026-11-18)". */
const VERSION_LINE = /^gt version v?(\d+)\.(\d+)\.(\d+)([0-9A-Za-z.+-]*)/;

/** The environment `gt --version` runs with: the caller's, with gt's release check and extensions off. */
export function gtEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return { ...env, GITEA_CLI_NO_UPDATE_NOTIFIER: "1", GITEA_CLI_NO_EXTENSIONS: "1" };
}

/**
 * Whether Gitea's `gt` is on PATH, and its version. Runs nothing but `gt --version`; `runner`
 * replaces how it is run (the tests pass a fake).
 */
export function gtStatus(
  env: NodeJS.ProcessEnv = process.env,
  runner: (bin: string) => CommandRunner = (bin) => runnerFor(bin, gtEnv(env), VERSION_TIMEOUT_MS)
): GtStatus {
  const bin = findOnPath("gt", env);
  if (bin === null) return { state: "missing" };
  const r = runner(bin)(["--version"]);
  const m = r.status === 0 ? VERSION_LINE.exec(r.stdout.trim()) : null;
  if (!m) return { state: "other", path: bin };
  return { state: "found", path: bin, version: `${m[1]}.${m[2]}.${m[3]}${m[4]}` };
}

/** The information line connect and the doctors print. Only the parsed version is shown, never gt's own output. */
export function gtLine(status: GtStatus): string {
  const install =
    `install Gitea's CLI from ${GT_DOWNLOADS} and check the file against the .sha256 beside it ` +
    "(the proofgit-workflow skill uses it; this CLI never downloads it)";
  if (status.state === "missing") return `gt not found: ${install}`;
  if (status.state === "other") return `the gt at ${status.path} did not answer \`gt --version\` as Gitea's CLI does: ${install}`;
  if (Number(status.version.split(".")[0]) < Number(GT_CHECKED_VERSION.split(".")[0])) {
    return `gt ${status.version} found; the proofgit-workflow skill uses gt ${GT_CHECKED_VERSION}'s commands, so get a newer release from ${GT_DOWNLOADS}`;
  }
  return `gt ${status.version} found`;
}
