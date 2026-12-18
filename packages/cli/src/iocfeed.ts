/**
 * The egress guard's signed IOC feed, as `doctor` reports it.
 *
 * The guard (assets/shared/egress-guard.mjs, vendored from Caveau Harness) fetches
 * https://proofmem.com/security/ioc-feed.json about once a day and keeps the last good copy beside the
 * egress allowlist. The feed can only ADD exfiltration domains to the ones the guard ships. This module
 * asks the vendored guard itself (iocFeedStatus), so the pinned signing key and the verification code
 * live in one place, and `doctor` says exactly what the guard would accept. It reads three local files and
 * never touches the network.
 *
 * Fetching follows the person's setting, ioc-feed.config.json beside the allowlist (iocsetting.ts): on
 * (proofmem.com, the default), off, or a mirror whose feed must still verify against the pinned key. With
 * fetching off the guard still uses its built-in domains, the allowlist's "ioc" list and any copy it
 * saved earlier, and the doctor says so rather than promising a fetch that will not happen.
 */

import { egressAllowlistPath } from "./egress.js";
import { iocFeedSettingPath } from "./iocsetting.js";

interface GuardFeedStatus {
  state: "off" | "none" | "invalid" | "ok" | "stale" | string;
  seq?: number;
  issued?: string;
  domains?: number;
  lastError?: string | null;
  error?: string;
  /** Older guards leave these out: then it fetches from proofmem.com, as before. */
  fetch?: "on" | "off" | "invalid" | string;
  url?: string;
  settingError?: string;
}

type IocFeedStatusFn = (allowlistPath: string, keys?: Record<string, string>, now?: number) => GuardFeedStatus;

export interface IocFeedReport {
  /** The doctor's `IOC feed` line. */
  line: string;
  /** A warning for the doctor's list, or null when there is nothing to act on. */
  warning: string | null;
}

const GUARD_URL = new URL("../assets/shared/egress-guard.mjs", import.meta.url);

/**
 * keys: only for tests (a throwaway key); the default is the key the vendored guard pins.
 * guardUrl: only for tests.
 */
export async function iocFeedReport(
  opts: { allowlist?: string; keys?: Record<string, string>; now?: number; guardUrl?: URL } = {}
): Promise<IocFeedReport> {
  const allowlist = opts.allowlist ?? egressAllowlistPath();
  let status: GuardFeedStatus;
  try {
    const guard = (await import((opts.guardUrl ?? GUARD_URL).href)) as { iocFeedStatus?: IocFeedStatusFn };
    if (typeof guard.iocFeedStatus !== "function") {
      return { line: "unknown (this guard has no IOC feed)", warning: null };
    }
    status = guard.iocFeedStatus(allowlist, opts.keys, opts.now ?? Date.now());
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { line: "unknown", warning: `IOC feed: could not check it (${detail})` };
  }
  if (status.state === "off") return { line: "off (this guard pins no signing key)", warning: null };
  const setting = iocFeedSettingPath(allowlist);
  if (status.fetch === "off") return fetchOffReport(status, setting);
  if (status.fetch === "invalid") {
    return {
      line: `NOT FETCHED: the setting ${setting} is invalid`,
      warning:
        `IOC feed: the setting ${setting} is invalid (${status.settingError ?? "unknown error"}), so the guard fetches ` +
        "no feed until it is fixed. In your own terminal, run `init --ioc-feed on` (or `off`, or a mirror's https URL)",
    };
  }
  const source = feedSource(status.url);
  const lastTry = status.lastError ? `; last fetch failed: ${status.lastError}` : "";
  switch (status.state) {
    case "none":
      return {
        line: `none yet: the guard fetches it from ${source} within a day of its next run${lastTry}`,
        warning: null,
      };
    case "invalid":
      return {
        line: "INVALID",
        warning:
          `IOC feed: the saved copy does not verify (${status.error ?? "unknown error"}), so the guard uses only ` +
          "its built-in domains until its next fetch replaces it",
      };
    case "ok":
      return { line: `ok: ${status.domains} domains, signed ${status.issued}${fromMirror(status.url)}${lastTry}`, warning: null };
    case "stale":
      return {
        line: `STALE: ${status.domains} domains, signed ${status.issued}${lastTry}`,
        warning:
          `IOC feed: the saved copy was signed ${status.issued}, over 7 days ago. The guard still uses it (it only ` +
          `adds domains), but it has not fetched a newer one${lastTry}`,
      };
    default:
      return { line: `unknown state "${status.state}"`, warning: null };
  }
}

/** "proofmem.com" for the default address (or a guard too old to say), else "the mirror <host>". */
function feedSource(url: string | undefined): string {
  const host = hostOf(url);
  return host === null || host === "proofmem.com" ? "proofmem.com" : `the mirror ${host}`;
}

function fromMirror(url: string | undefined): string {
  const source = feedSource(url);
  return source === "proofmem.com" ? "" : `, from ${source}`;
}

function hostOf(url: string | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * Fetching is off by the person's setting: no warning (it is their choice), and a line that says what
 * the guard still checks, including a copy it saved before, however old, because it only adds domains.
 */
function fetchOffReport(status: GuardFeedStatus, setting: string): IocFeedReport {
  const off = `fetching off (${setting})`;
  const still = "the guard uses its built-in domains and the allowlist's ioc list";
  switch (status.state) {
    case "none":
      return { line: `${off}: no saved copy; ${still}`, warning: null };
    case "ok":
    case "stale":
      return {
        line: `${off}: ${still}, and a saved copy of ${status.domains} domains signed ${status.issued} that it will not replace`,
        warning: null,
      };
    case "invalid":
      return {
        line: `${off}: the saved copy does not verify (${status.error ?? "unknown error"}); ${still}`,
        warning: null,
      };
    default:
      return { line: `${off}: unknown state "${status.state}"`, warning: null };
  }
}
