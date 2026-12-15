/**
 * Key-only ProofMEM servers: a self-hosted appliance whose /mcp takes pasted cmem_ keys and offers
 * no sign-in (CAVEAUMEM_MCP_AUTH=bearer, the appliance default). The bootstrap bundle says so with
 * `auth.mcp_auth: "bearer"` (caveau-mem lib/Harness/BootstrapAuth.php).
 *
 * WHY (self-host lab, 2026-12-13, runbook F32). On such a server `init` used to write Claude Code a
 * tokenless entry that could never connect ("Dynamic Client Registration rejected (HTTP 404)"), and
 * Codex connected only when the user happened to pass --mint-token. Measured on Claude Code 2.1.346:
 * an http entry with a `headersHelper` that prints `{"Authorization": "Bearer <key>"}` connects, and
 * the key then lives in neither the config file nor the environment.
 *
 * So on a key-only server: one MCP key is minted into an owner-only file in $PROOFMEM_HOME (beside
 * the hook key, ~/.proofmem/mcp-token), and Claude Code's entry runs CLAUDE_KEY_HELPER to read it.
 * The committed .mcp.json carries no key and no per-user path: every developer who runs init gets
 * their own key file, read through the same line.
 */

import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { proofmemHome } from "./hookkey.js";
import type { HarnessBundle } from "./bundle.js";

/** True when the server declares that its MCP takes keys only. */
export function keyOnlyServer(bundle: Pick<HarnessBundle, "auth">): boolean {
  return bundle.auth?.mcp_auth === "bearer";
}

/** The MCP key for Claude Code on a key-only server: owner-only, never in a repo. */
export function mcpKeyPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(proofmemHome(env), "mcp-token");
}

/**
 * The headersHelper command. It resolves $PROOFMEM_HOME exactly as proofmemHome() does (an absolute
 * PROOFMEM_HOME, else ~/.proofmem), reads mcp-token, and prints the header as JSON. One `node -e`
 * line with no &, |, $, backtick or <>, so sh, bash and cmd all pass it to node unchanged; node is
 * already there, since this CLI runs on it. A missing file makes node exit non-zero, and Claude Code
 * reports the server as failed rather than sending an empty bearer.
 */
export const CLAUDE_KEY_HELPER =
  "node -e \"const p=require('path');const h=(process.env.PROOFMEM_HOME||'').trim();" +
  "const d=p.isAbsolute(h)?h:p.join(require('os').homedir(),'.proofmem');" +
  "const k=require('fs').readFileSync(p.join(d,'mcp-token'),'utf8').trim();" +
  "if(!k)process.exit(1);" +
  "process.stdout.write(JSON.stringify({Authorization:'Bearer '+k}))\"";

/**
 * The real path of `p`, also when `p` does not exist yet: its deepest existing ancestor is resolved
 * through symlinks (macOS /tmp is /private/tmp) and the missing tail appended unchanged.
 */
function realPathOf(p: string): string {
  let head = resolve(p);
  const tail: string[] = [];
  while (!existsSync(head)) {
    const parent = dirname(head);
    if (parent === head) return resolve(p);
    tail.unshift(basename(head));
    head = parent;
  }
  try {
    return join(realpathSync.native(head), ...tail);
  } catch {
    return resolve(p);
  }
}

/**
 * True when `file` is inside `dir` (or is `dir`), compared on real paths so a symlinked or
 * differently-cased PROOFMEM_HOME cannot slip a key into the repository. Case is folded on Windows
 * and macOS, whose default filesystems ignore it. A sibling named "..foo" is inside, not outside.
 */
export function pathInside(dir: string, file: string, platform: NodeJS.Platform = process.platform): boolean {
  const fold = platform === "win32" || platform === "darwin" ? (x: string) => x.toLowerCase() : (x: string) => x;
  const rel = relative(fold(realPathOf(dir)), fold(realPathOf(file)));
  if (rel === "") return true;
  if (isAbsolute(rel)) return false;
  return rel.split(sep)[0] !== "..";
}

/** Claude Code's entry for the memory server on a key-only server: the bundle's, plus the helper. */
export function keyOnlyClaudeEntry(entry: unknown): Record<string, unknown> {
  const base = typeof entry === "object" && entry !== null && !Array.isArray(entry) ? (entry as Record<string, unknown>) : {};
  return { ...base, headersHelper: CLAUDE_KEY_HELPER };
}

/**
 * What a sign-in against a key-only server means (its protected-resource metadata is a 404), as
 * one paragraph: no sign-in exists there, and the console key that works instead.
 */
export function keyOnlySignInMessage(baseUrl: string, harnessPage: string): string {
  return (
    `${baseUrl} offers no sign-in: it has no OAuth metadata (404). First check that --url is right.\n` +
    "If it is a self-hosted ProofMEM, that is how it runs by default (its MCP takes keys only), so use\n" +
    `a key instead: open the console's Harness page, ${harnessPage}, choose Mint harness token,\n` +
    "and run this command again with --token <that key>. init then keeps every agent's key in an\n" +
    "owner-only file on this machine. Nothing was written."
  );
}
