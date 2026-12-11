/**
 * The egress guard's signed IOC feed, as `doctor` reports it.
 *
 * The guard (assets/shared/egress-guard.mjs, vendored from Caveau Harness) fetches
 * https://proofmem.com/security/ioc-feed.json about once a day and keeps the last good copy beside the
 * egress allowlist. The feed can only ADD exfiltration domains to the ones the guard ships. This module
 * asks the vendored guard itself (iocFeedStatus), so the pinned signing key and the verification code
 * live in one place, and `doctor` says exactly what the guard would accept. It reads two local files and
 * never touches the network.
 */

import { egressAllowlistPath } from "./egress.js";

interface GuardFeedStatus {
  state: "off" | "none" | "invalid" | "ok" | "stale" | string;
  seq?: number;
  issued?: string;
  domains?: number;
  lastError?: string | null;
  error?: string;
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
  const lastTry = status.lastError ? `; last fetch failed: ${status.lastError}` : "";
  switch (status.state) {
    case "off":
      return { line: "off (this guard pins no signing key)", warning: null };
    case "none":
      return {
        line: `none yet: the guard fetches it from proofmem.com within a day of its next run${lastTry}`,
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
      return { line: `ok: ${status.domains} domains, signed ${status.issued}${lastTry}`, warning: null };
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
