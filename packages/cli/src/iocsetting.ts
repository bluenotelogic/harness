/**
 * Where the egress guard fetches its signed IOC feed: the person's setting, `ioc-feed.config.json`
 * beside the egress allowlist (~/.claude/security/, a folder the guard keeps agents out of). The guard
 * reads it (readIocFeedSetting in assets/shared/egress-guard.mjs, vendored from caveau-harness):
 *
 *   no file, or {"feed": "on"}      fetch from proofmem.com about once a day (the default)
 *   {"feed": "off"}                 fetch nothing: the guard keeps its built-in domains, the allowlist's
 *                                   "ioc" list and the last good copy it saved
 *   {"url": "https://<mirror>/..."} fetch the same signed document from a mirror. It must still verify
 *                                   against the key the guard pins, so a mirror only serves what Blue
 *                                   Note Logic signed: no other signer can be added here.
 *
 * `init --ioc-feed` writes it. Without the flag, an install that connects to a server other than
 * proofmem.com and puts a guard on the machine writes "off" when there is no setting yet: a
 * self-hosted ProofMEM is not where the feed comes from (an appliance does not serve it), and an
 * install that never mentioned proofmem.com should not start calling it. An existing setting is the
 * person's and is never changed without the flag. The guard refuses an agent that runs `init` with
 * --ioc-feed, as it does --egress-allowlist: an agent could turn the feed off, or point it at an
 * address of its own.
 */

import { dirname, join } from "node:path";
import { egressAllowlistPath } from "./egress.js";
import { readIfExists, type FileChange } from "./writers.js";

/** The file, beside the allowlist the guard reads. */
export function iocFeedSettingPath(allowlist: string = egressAllowlistPath()): string {
  return join(dirname(allowlist), "ioc-feed.config.json");
}

// The guard's own rule (FEED_MIRROR_RE): a plain https URL, with no credentials, query or fragment,
// so the address cannot carry data out and no shell or log reads anything into it.
const MIRROR_RE = /^https:\/\/[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?(?::\d{1,5})?(?:\/[A-Za-z0-9._~/-]*)?$/i;

/** What `--ioc-feed` asked for. */
export type IocFeedChoice = { feed: "on" } | { feed: "off" } | { url: string };

/** Parses `--ioc-feed <on|off|https URL>`; throws a message for anything else. */
export function parseIocFeedOption(value: string): IocFeedChoice {
  const v = value.trim();
  if (v.toLowerCase() === "on") return { feed: "on" };
  if (v.toLowerCase() === "off") return { feed: "off" };
  if (MIRROR_RE.test(v)) return { url: v };
  throw new Error(
    `--ioc-feed takes on, off or a plain https URL of a mirror (no credentials, query or fragment), not "${v.slice(0, 80)}"`
  );
}

/** True for the hosted service (proofmem.com and its own subdomains), where the feed comes from. */
export function isHostedProofmem(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    return host === "proofmem.com" || host.endsWith(".proofmem.com");
  } catch {
    return false;
  }
}

const HEADER =
  "Written by `@bluenotelogic/harness init`. Where the egress guard fetches its IOC feed: " +
  "\"feed\": \"on\" (proofmem.com, the default) or \"off\", or a \"url\" of a mirror (its feed must still be signed " +
  "by Blue Note Logic). Change it with `init --ioc-feed on|off|<https URL>` in your own terminal.";

function settingText(choice: IocFeedChoice): string {
  return `${JSON.stringify({ "//": HEADER, ...choice }, null, 2)}\n`;
}

/** The value-free line report() prints under the change. */
function notice(choice: IocFeedChoice, implied: boolean): string {
  if ("url" in choice) return `the egress guard fetches its IOC feed from the mirror ${new URL(choice.url).host} (it must still verify against the pinned key)`;
  if (choice.feed === "on") return "the egress guard fetches its IOC feed from proofmem.com about once a day";
  return implied
    ? "off: the egress guard fetches no IOC feed, because this install's server is not proofmem.com " +
        "(it keeps its built-in domains and the allowlist's ioc list); `init --ioc-feed on` turns it on"
    : "off: the egress guard fetches no IOC feed (it keeps its built-in domains and the allowlist's ioc list)";
}

export interface IocFeedPlanOptions {
  /** `--ioc-feed`, or null when it was not given. */
  explicit: IocFeedChoice | null;
  /** The server this run connects to, or null for a run that connects to none (init --egress-guard alone). */
  baseUrl: string | null;
  /** True when this run puts an egress guard on the machine (any agent's, or the git backstop). */
  installsGuard: boolean;
  /** The setting file (tests); defaults to the one beside the allowlist. */
  file?: string;
}

/**
 * The change `init` makes to the setting, or null for none:
 *   - with --ioc-feed: that choice, whatever is there now;
 *   - without it, a run that connects to a server other than proofmem.com and installs a guard, on a
 *     machine with no setting yet: "off";
 *   - otherwise nothing: the hosted default stays, and so does any setting a person already made.
 */
export function planIocFeedSetting(opts: IocFeedPlanOptions): FileChange | null {
  const file = opts.file ?? iocFeedSettingPath();
  const before = readIfExists(file);
  if (opts.explicit) {
    return { path: file, before, after: settingText(opts.explicit), notice: notice(opts.explicit, false) };
  }
  if (before !== null || !opts.installsGuard || opts.baseUrl === null || isHostedProofmem(opts.baseUrl)) return null;
  const off: IocFeedChoice = { feed: "off" };
  return { path: file, before, after: settingText(off), notice: notice(off, true) };
}
