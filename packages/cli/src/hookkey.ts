/**
 * The hook key: the one ProofMEM credential the memory hooks use.
 *
 * Hook subprocesses cannot sign in (each agent keeps its OAuth session in its own store), so the
 * hooks need a key of their own. There is one per machine, in one owner-only file that every hook
 * target this CLI installs reads (Antigravity, Copilot and Codex):
 *
 *     $PROOFMEM_HOME/hook-token     (default ~/.proofmem/hook-token)
 *
 * Each target's config names the file (`hookTokenFile`). The key's expiry and console label are
 * recorded once, beside it, in `hook-token.json` (not secret), so every target reports the same date
 * however the key was renewed. The key itself is never copied into an MCP config, a repository, a
 * log or the environment. Rerunning any `init` that installs hooks mints a fresh key into the same
 * file, so every target renews at once; the old key stays valid until it expires, because ProofMEM
 * has no call for a key to revoke itself (keysConsoleUrl says where to revoke it).
 *
 * Before 0.3.0 the Antigravity plugin kept its own key in <antigravity config>/proofmem/hook-token.
 * The next `init --antigravity` moves it here and removes that copy.
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { oneLine } from "./writers.js";

/** A key the hooks accept: assets/shared/hook-core.mjs's HOOK_TOKEN. */
export const HOOK_KEY_SHAPE = /^(?:cmem|mcp)_[A-Za-z0-9_-]{16,256}$/;

/** The doctor warns this long before the hook key expires. */
export const HOOK_KEY_WARN_MS = 14 * 24 * 60 * 60 * 1000;

/**
 * $PROOFMEM_HOME when it is an absolute path, else ~/.proofmem. This is assets/shared/door.mjs's
 * rule, so the installer and the hooks agree on the folder.
 */
export function proofmemHome(env: NodeJS.ProcessEnv = process.env): string {
  const configured = (env["PROOFMEM_HOME"] ?? "").trim();
  return configured && isAbsolute(configured) ? resolve(configured) : join(homedir(), ".proofmem");
}

export function hookKeyPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(proofmemHome(env), "hook-token");
}

/** The record beside the key: its expiry, rewritten with the key every time. */
export function hookKeyMetaPath(keyFile: string): string {
  return `${keyFile}.json`;
}

/**
 * That record's contents, for a key with this expiry (ISO-8601) and console label, or with neither
 * reported. The label is how ProofMEM's console lists the key ("harness-bootstrap <date>"), so a
 * later renewal can say which key to revoke there.
 */
export function hookKeyMeta(expiresAt: string | undefined, label?: string): string {
  const meta = {
    ...(expiresAt ? { expiresAt } : {}),
    ...(label ? { label: label.slice(0, 120) } : {}),
    about: "The expiry and console label of the ProofMEM hook key in the file beside this one. Rewritten with the key by `bnl-harness init`; not secret.",
  };
  return `${JSON.stringify(meta, null, 2)}\n`;
}

/** The key's console label, from the record beside it (`raw`: that record's text, else read it). */
export function hookKeyLabel(keyFile: string, raw?: string | null): string | undefined {
  try {
    const meta = JSON.parse(raw ?? readFileSync(hookKeyMetaPath(keyFile), "utf8")) as unknown;
    const label = meta && typeof meta === "object" ? (meta as Record<string, unknown>)["label"] : undefined;
    return typeof label === "string" && label ? oneLine(label).slice(0, 120) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Where a person revokes a key: the ProofMEM console's API keys page, on the memory API's origin
 * (https://proofmem.com/api gives https://proofmem.com/app/keys.php, as the memory core's own
 * 401 notice says). ProofMEM has no call for a key to revoke itself (caveau-mem 6943fa9: keys are
 * revoked on that page, signed in, or by an operator), so renewing a hook key leaves the old one
 * valid until it expires.
 */
export function keysConsoleUrl(memoryUrl: string): string {
  try {
    return `${new URL(memoryUrl).origin}/app/keys.php`;
  } catch {
    return "the ProofMEM console's API keys page";
  }
}

/**
 * The console's Harness page, where "Mint harness token" gives a person the connect key that may
 * mint further keys (memory:read, memory:write, harness:write; caveau-mem public/app/harness.php).
 */
export function harnessConsoleUrl(memoryUrl: string): string {
  try {
    return `${new URL(memoryUrl).origin}/app/harness.php`;
  } catch {
    return "the ProofMEM console's Harness page";
  }
}

/**
 * The key's recorded expiry, as assets/shared/hook-core.mjs reads it: the record beside the key
 * when there is one (an expiry, or none known), else `fallback`, a 0.2.x config's own value.
 */
export function hookKeyExpiresAt(keyFile: string, fallback: unknown): string | undefined {
  try {
    const meta = JSON.parse(readFileSync(hookKeyMetaPath(keyFile), "utf8")) as unknown;
    if (meta && typeof meta === "object" && !Array.isArray(meta)) {
      const at = (meta as Record<string, unknown>)["expiresAt"];
      return typeof at === "string" ? at : undefined;
    }
  } catch {
    /* no record beside the key */
  }
  return typeof fallback === "string" ? fallback : undefined;
}

/** The memory REST base the hooks call, from the MCP URL: https://proofmem.com/mcp gives https://proofmem.com/api. */
export function memoryApiUrlFor(mcpUrl: string): string {
  return new URL("/api", new URL(mcpUrl).origin).toString().replace(/\/$/, "");
}

/**
 * Where a key with this `hookTokenExpiresAt` stands: "expired", "soon" (within HOOK_KEY_WARN_MS),
 * or null (fine, or no parseable expiry recorded).
 */
export function hookKeyExpiry(expiresAt: unknown, now: number = Date.now()): "expired" | "soon" | null {
  const at = typeof expiresAt === "string" ? Date.parse(expiresAt) : NaN;
  if (Number.isNaN(at)) return null;
  if (at <= now) return "expired";
  return at - now <= HOOK_KEY_WARN_MS ? "soon" : null;
}

/** What ProofMEM says about the hook key, for `doctor --live`. */
export type LiveKeyState =
  | "valid"
  | "expired"
  | "revoked"
  | "rejected"
  | "refused"
  | "unknown"
  | "unreachable"
  | "no-key"
  | "unsafe";

export interface LiveKeyResult {
  state: LiveKeyState;
  /** A valid key's expires_at as the server reports it (null: none). */
  expiresAt?: string | null;
  /** One line for the doctor. It never holds the key. */
  detail: string;
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * `doctor --live`: ask ProofMEM about the hook key with GET <memoryApiUrl>/token_info.php, which
 * describes the calling key (tenant, scopes, expires_at) and never returns any key. A key ProofMEM no
 * longer accepts gets 401 "Invalid or expired token" whether it expired or was revoked, so the two
 * are told apart by the expiry recorded beside the key. The key goes only to an https URL (or http
 * on this machine), and a redirect is not followed, so it cannot be carried anywhere else.
 */
export async function liveHookKeyStatus(opts: {
  memoryApiUrl: string;
  keyFile: string;
  now?: number;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<LiveKeyResult> {
  const now = opts.now ?? Date.now();
  let key = "";
  try {
    key = readFileSync(opts.keyFile, "utf8").trim();
  } catch {
    /* no key file */
  }
  if (!HOOK_KEY_SHAPE.test(key)) return { state: "no-key", detail: `no hook key in ${opts.keyFile} to check` };
  let url: URL;
  try {
    url = new URL(`${opts.memoryApiUrl.replace(/\/+$/, "")}/token_info.php`);
  } catch {
    return { state: "unsafe", detail: `the hooks' memoryApiUrl is not a URL, so the key was not sent` };
  }
  const local = url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname);
  if (url.username || url.password || (url.protocol !== "https:" && !local)) {
    return { state: "unsafe", detail: `the key was not sent to ${url.origin}: only https (or http on this machine) carries it` };
  }
  let res: Response;
  try {
    res = await (opts.fetchImpl ?? fetch)(url, {
      headers: { authorization: `Bearer ${key}`, accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(opts.timeoutMs ?? 10_000),
    });
  } catch (error) {
    const cause = (error as { cause?: { code?: unknown; message?: unknown } }).cause;
    if (typeof cause?.message === "string" && /redirect/i.test(cause.message)) {
      return { state: "unknown", detail: `${url.origin} answered with a redirect, which is not followed, so the key went nowhere else` };
    }
    return { state: "unreachable", detail: `${url.origin} did not answer (${typeof cause?.code === "string" ? cause.code : (error as Error).name})` };
  }
  let body: Record<string, unknown> = {};
  try {
    const parsed = (await res.json()) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
  } catch {
    /* not JSON */
  }
  if (res.ok) {
    const expiresAt = typeof body["expires_at"] === "string" ? (body["expires_at"] as string) : null;
    return { state: "valid", expiresAt, detail: `valid, ${expiresAt ? `expires ${expiresAt}` : "no expiry"} (${url.origin})` };
  }
  if (res.status === 401) {
    const recorded = hookKeyExpiresAt(opts.keyFile, undefined);
    if (recorded === undefined || Number.isNaN(Date.parse(recorded))) {
      return { state: "rejected", detail: "ProofMEM no longer accepts it: it expired or was revoked (no expiry is recorded beside it)" };
    }
    return hookKeyExpiry(recorded, now) === "expired"
      ? { state: "expired", detail: `ProofMEM no longer accepts it: it expired at ${recorded}` }
      : { state: "revoked", detail: `ProofMEM no longer accepts it before its recorded expiry (${recorded}), so it was revoked` };
  }
  const said = typeof body["error"] === "string" ? `: ${oneLine(body["error"] as string).slice(0, 200)}` : "";
  if (res.status === 403) return { state: "refused", detail: `ProofMEM refused it (403${said})` };
  if (res.status === 404) return { state: "unknown", detail: `${url.origin} has no token_info endpoint (404), so it cannot say` };
  return { state: "unknown", detail: `ProofMEM answered ${res.status}${said}` };
}
