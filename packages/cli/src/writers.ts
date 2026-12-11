/**
 * Turning a bundle into files on disk.
 *
 * 🔴 THE MERGE RULE IS NOT A NICETY — IT IS A SCAR.
 * On 2026-07-17 the predecessor of this code (`bnl-provision-site-mcpjson.sh`) blindly
 * overwrote three pre-existing `.mcp.json` files that defined unrelated servers. Two were
 * recoverable from git; one (`boris-console`) had never been tracked and had to be
 * reconstructed by hand. So: every write reads what is on disk first and replaces ONLY the
 * keys it owns. A file that is not valid JSON is SKIPPED with a message — never rewritten,
 * because "it looked broken" is exactly when someone's hand edit is sitting in it.
 *
 * Everything here is planned as pure data first (`FileChange[]`) and applied second, so
 * `--dry-run` shows precisely what would happen and the merge logic is unit-testable
 * without touching a filesystem.
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync, chmodSync, statSync, unlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { execFileSync } from "node:child_process";
import { readTierToolNames } from "./tools.js";

export interface FileChange {
  path: string;
  /** Current contents, or null when the file does not exist. */
  before: string | null;
  /** Contents to write, or null when nothing should be written. */
  after: string | null;
  /** Set when we deliberately declined to write; `after` is null and this explains why. */
  skipped?: string;
  /** Advisory shown to the user after a successful apply. */
  note?: string;
  /** One value-free line report() prints under this change, in --dry-run and real runs alike. */
  notice?: string;
  /**
   * True when `after` is, or stands in for, a credential -- never printed by report(), and
   * hardened to owner-only access by apply() after writing, with the write reverted if that
   * protection cannot be proved. Set on every change that carries (or would carry) a token,
   * even in --dry-run where `after` is an inert placeholder rather than the real value: the
   * point is that a credential-shaped file is never echoed to the terminal, and a dry-run
   * preview must behave identically to a real one in that respect.
   */
  sensitive?: boolean;
  /**
   * Delete the file at `path`. `after` is null and `before` holds the current contents (null when
   * the file is already gone, which makes the change a no-op). Used for one thing: the 0.2.x copy
   * of the Antigravity hook key, once the shared key has replaced it (hookkey.ts).
   */
  remove?: boolean;
  /**
   * A program git runs (a hook): made executable (0755) after it is written, and on a rerun that
   * finds the contents unchanged. Windows has no such bit; git runs hooks through sh there.
   */
  executable?: boolean;
}

/** True when the change would actually alter the file. */
export function isNoop(c: FileChange): boolean {
  if (c.remove) return c.before === null;
  return c.after === null || c.after === c.before;
}

/**
 * Merge our server entries into an existing `.mcp.json`.
 *
 * `servers` comes straight from the bundle's `mcp_json.mcpServers`, which is TOKENLESS —
 * OAuth-capable hosts discover auth from the endpoint's 401 and keep their own credentials.
 * That is what makes the resulting file safe to commit.
 */
export function planMcpJson(
  path: string,
  existing: string | null,
  servers: Record<string, unknown>
): FileChange {
  let doc: Record<string, unknown> = {};

  if (existing !== null && existing.trim() !== "") {
    try {
      const parsed = JSON.parse(existing);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        throw new Error("not a JSON object");
      }
      doc = parsed as Record<string, unknown>;
    } catch (e) {
      return {
        path,
        before: existing,
        after: null,
        skipped:
          `existing ${basename(path)} is not valid JSON (${(e as Error).message}) — ` +
          `left untouched. Fix or remove it by hand, then re-run.`,
      };
    }
  }

  const current =
    typeof doc["mcpServers"] === "object" && doc["mcpServers"] !== null && !Array.isArray(doc["mcpServers"])
      ? (doc["mcpServers"] as Record<string, unknown>)
      : {};

  // Only our own keys are replaced. Any other server entry survives byte-for-byte through
  // the round trip, which is the whole point of parsing rather than templating.
  doc["mcpServers"] = { ...current, ...servers };

  return { path, before: existing, after: JSON.stringify(doc, null, 2) + "\n" };
}

/**
 * Codex `config.toml`.
 *
 * We do NOT parse TOML (that would mean a dependency, and this package has none). The active
 * writer below owns one explicit marked block, replaces only that block, and refuses ambiguous
 * unowned conflicts while preserving all unrelated TOML, including tables Codex itself wrote inside
 * the block (they move out after it).
 *
 * By default the block carries no credential at all: Codex signs in with OAuth (`codex mcp login
 * <server>`, measured against proofmem.com and a stub on 2026-11-14: it registers itself, then runs
 * PKCE in the browser) and keeps the credential itself. With `tokenEnvVar` the token goes to
 * `~/.codex/.env`, referenced by `bearer_token_env_var`, so the config file stays safe to read
 * over someone's shoulder either way.
 */
/**
 * The tools Codex may run without asking: the ProofMEM read tier, from the one tool catalog
 * (src/tools.ts). 0.2.x pre-approved 18 operator-plane names (memory_bootstrap, harness_run_*, ...)
 * that proofmem.com does not serve, so none of them ever matched and every read still prompted.
 * Write-tier tools keep prompting through `default_tools_approval_mode = "prompt"`.
 */
export const CODEX_APPROVED_TOOLS: readonly string[] = readTierToolNames("proofmem");

/**
 * One installer-managed block in a Codex config. ProofMEM's markers predate this option; another
 * server's block gets markers that neither contain nor sit inside them, so each block is found by
 * its own markers alone and the doctor's count of ProofMEM blocks never sees the other one.
 */
export interface CodexBlockOptions {
  start: string;
  end: string;
  /** The tools Codex may run without asking; every other one prompts. */
  approvedTools: readonly string[];
  /** Adopt and replace the 0.1.0 ProofMEM token block. Only ProofMEM's own block may: it is the one 0.1.0 wrote. */
  adoptLegacy: boolean;
}

export const PROOFMEM_CODEX_BLOCK: CodexBlockOptions = {
  start: "# BEGIN @bluenotelogic/harness managed MCP",
  end: "# END @bluenotelogic/harness managed MCP",
  approvedTools: CODEX_APPROVED_TOOLS,
  adoptLegacy: true,
};

/**
 * Codex config writer for one block owned by this installer (ProofMEM's unless `block` says
 * otherwise). `tokenEnvVar` null (the default install) writes an OAuth block; a name writes a block
 * that reads the token from that variable.
 */
export function planCodexConfig(
  path: string,
  existing: string | null,
  serverName: string,
  mcpUrl: string,
  tokenEnvVar: string | null,
  managed: CodexBlockOptions = PROOFMEM_CODEX_BLOCK
): FileChange {
  const { start, end } = managed;
  const table = `[mcp_servers.${serverName}]`;
  const approvals = managed.approvedTools.map(
    (tool) => `\n[mcp_servers.${serverName}.tools.${tool}]\napproval_mode = "approve"\n`
  ).join("");
  const auth = tokenEnvVar
    ? `# Credentials are environment-only; the owner-restricted value lives in ~/.codex/.env.\n` +
      `${table}\n` +
      `url = "${mcpUrl}"\n` +
      `bearer_token_env_var = "${tokenEnvVar}"\n`
    : `# Signs in with OAuth: run \`codex mcp login ${serverName}\` once; Codex keeps the credential.\n` +
      `${table}\n` +
      `url = "${mcpUrl}"\n`;
  const block =
    `${start}\n` +
    auth +
    `default_tools_approval_mode = "prompt"\n` +
    approvals +
    `${end}\n`;

  const base = existing ?? "";
  const startCount = base.split(start).length - 1;
  const endCount = base.split(end).length - 1;
  if (startCount !== endCount || startCount > 1) {
    return { path, before: existing, after: null, skipped: "ambiguous @bluenotelogic/harness managed-block markers; left untouched" };
  }
  if (startCount === 1) {
    const from = base.indexOf(start);
    const through = base.indexOf(end, from) + end.length;
    // Codex writes its own tables into this file (folder trust, hook approvals, sandbox choices)
    // and appends them at the end, before a trailing comment. When our END marker is that comment,
    // they land inside our block. Replacing the whole block deleted them: the live check on
    // 2026-11-15 saw a rerun of `init` remove the folder trust and both hook approvals, so the hooks
    // silently stopped. Only this server's tables are ours; every other one moves out, after the block.
    const kept = foreignTables(base.slice(from, through), serverName);
    const after = `${base.slice(0, from)}${block}${kept ? `\n${kept}` : ""}${base.slice(through).replace(/^\r?\n/, "")}`;
    return { path, before: existing, after };
  }

  const legacy = /\n?# Added by @bluenotelogic\/harness\. Codex cannot do OAuth yet, so it reads a token\r?\n# from the environment; the value lives in ~\/\.codex\/\.env, never in this file\.\r?\n\[mcp_servers\.([^\]\r\n]+)\]\r?\nurl = "[^"\r\n]+"\r?\nbearer_token_env_var = "[A-Za-z_][A-Za-z0-9_]*"\r?\n?/g;
  const matches = managed.adoptLegacy ? [...base.matchAll(legacy)] : [];
  if (matches.length > 1) {
    return { path, before: existing, after: null, skipped: "multiple legacy harness blocks are ambiguous; left untouched" };
  }
  if (matches.length === 1) {
    const match = matches[0]!;
    const index = match.index as number;
    const without = `${base.slice(0, index)}${base.slice(index + match[0].length)}`.trimEnd();
    return { path, before: existing, after: `${without}${without ? "\n\n" : ""}${block}` };
  }

  // `codex mcp add` writes this exact table: url plus bearer_token_env_var for a token server, url
  // alone for an OAuth one. It is safe to adopt only when its URL (and env reference) already match
  // the requested installation and the table has no child settings; any different or extended
  // table remains an ambiguous unowned conflict.
  const childTablePrefix = `[mcp_servers.${serverName}.`;
  if (base.includes(childTablePrefix)) {
    return {
      path,
      before: existing,
      after: null,
      skipped: `${table} has unowned child settings; ownership is ambiguous, so it was left untouched.`,
    };
  }
  const exactCliTable = new RegExp(
    `(?:^|\\r?\\n)${escapeRe(table)}\\r?\\n` +
    (tokenEnvVar
      ? `url = "${escapeRe(mcpUrl)}"\\r?\\n` + `bearer_token_env_var = "${escapeRe(tokenEnvVar)}"\\r?\\n?`
      : `url = "${escapeRe(mcpUrl)}"\\r?\\n?`) +
    `(?=\\r?\\n\\[|$)`
  );
  const cliMatch = base.match(exactCliTable);
  if (cliMatch?.index !== undefined) {
    const without = `${base.slice(0, cliMatch.index)}${base.slice(cliMatch.index + cliMatch[0].length)}`.trimEnd();
    return { path, before: existing, after: `${without}${without ? "\n\n" : ""}${block}` };
  }

  if (base.includes(table)) {
    return {
      path,
      before: existing,
      after: null,
      skipped: `${table} exists outside the @bluenotelogic/harness managed block; ownership is ambiguous, so it was left untouched.`,
    };
  }
  const withoutTrailing = base.trimEnd();
  return { path, before: existing, after: `${withoutTrailing}${withoutTrailing ? "\n\n" : ""}${block}` };
}

/**
 * The tables inside our managed block that are not ours, as text, each with the comment lines right
 * above it and separated by a blank line; "" when there are none. Ours are `[mcp_servers.<server>]`
 * and every table under it: approvals for this server's tools inside the block are the installer's,
 * so a rerun resets them to the read tier rather than keep a stale one for a tool that now writes.
 * Line-based (this package parses no TOML): a header is a line that is only `[name]` or `[[name]]`.
 */
function foreignTables(span: string, serverName: string): string {
  const eol = span.includes("\r\n") ? "\r\n" : "\n";
  const own = `mcp_servers.${serverName}`;
  const chunks: string[][] = [];
  let current: string[] | null = null;
  let comments: string[] = [];
  for (const line of span.split(/\r?\n/)) {
    const header = /^\s*\[\[?\s*([^\][]+?)\s*\]\]?\s*(?:#.*)?$/.exec(line);
    if (header) {
      const name = header[1] ?? "";
      if (name === own || name.startsWith(`${own}.`)) {
        current = null;
      } else {
        current = [...comments, line];
        chunks.push(current);
      }
      comments = [];
    } else if (/^\s*#/.test(line)) {
      // Held until we know whose they are: a foreign header takes them, ours and the END marker drop them.
      comments.push(line);
    } else if (current) {
      current.push(...comments, line);
      comments = [];
    }
  }
  return chunks
    .map((chunk) => {
      while (chunk.length && chunk[chunk.length - 1]!.trim() === "") chunk.pop();
      return chunk.join(eol) + eol;
    })
    .join(eol);
}

/** The names (never the values) of `names` that a dotenv file defines, in the order given. */
export function legacyEnvVarsPresent(existing: string | null, names: string[]): string[] {
  if (existing === null) return [];
  return names.filter((name) => new RegExp(`^${escapeRe(name)}=`, "m").test(existing));
}

/**
 * Set `key` in a dotenv file, leaving every other line as it was.
 *
 * `legacyAliases` are earlier names for the same credential. They are NOT removed: this used to
 * delete them, but BNL staff machines still run tools that read BNL_MEMORY_MCP_TOKEN /
 * CAVEAU_MCP_TOKEN, so a re-install would have broken those tools. The ones present are named
 * in a notice instead, so the user can remove them once nothing uses them.
 */
export function planEnvVar(
  path: string,
  existing: string | null,
  key: string,
  value: string,
  legacyAliases: string[] = []
): FileChange {
  const line = `${key}=${value}`;
  const base = existing ?? "";
  const re = new RegExp(`^${escapeRe(key)}=.*$`, "m");
  const after = re.test(base)
    ? base.replace(re, line)
    : base + (base === "" || base.endsWith("\n") ? "" : "\n") + line + "\n";
  const legacy = legacyEnvVarsPresent(existing, legacyAliases.filter((alias) => alias !== key));
  const them = legacy.length > 1 ? "them" : "it";
  return {
    path,
    before: existing,
    after,
    note: "holds a plaintext token — never commit it",
    ...(legacy.length
      ? { notice: `legacy ${legacy.join(", ")} left in place; ${key} is now used, so remove ${them} once nothing uses ${them}` }
      : {}),
    sensitive: true,
  };
}

/** Plan one owner-only credential file whose entire contents are the supplied value. */
export function planCredentialFile(
  path: string,
  existing: string | null,
  value: string,
  note = "holds a plaintext token — never commit or share it"
): FileChange {
  return {
    path,
    before: existing,
    after: `${value.replace(/[\r\n]+$/g, "")}\n`,
    note,
    sensitive: true,
  };
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * `state/routing/{providers,profiles}.server.yaml` — materialized from the console's hosted
 * routing. These are plain overwrites, and that is correct: the files live in a CLI-owned
 * directory and their own banner says "Do not edit by hand". A local `providers.yaml` still
 * takes precedence in the resolver, so nobody's hand-tuned routing is affected.
 */
export function planRoutingFile(path: string, existing: string | null, body: string): FileChange {
  return { path, before: existing, after: body.endsWith("\n") ? body : body + "\n" };
}

/**
 * Guard: refuse to write anything that looks like a credential into a repo-visible file.
 *
 * The default path must never mint or persist a secret, so this is a hard assertion rather
 * than a warning — if it ever fires, a change has reintroduced exactly the problem this
 * tool exists to remove.
 */
export function assertNoSecret(c: FileChange): void {
  if (c.after === null) return;
  const found = c.after.match(/\b(cmem|mcp)_[A-Za-z0-9_-]{16,}/);
  if (found) {
    throw new Error(
      `refusing to write what looks like a live token into ${c.path} ` +
        `(matched ${found[0].slice(0, 8)}…). Tokens belong only in ~/.codex/.env, never in a ` +
        `repository file.`
    );
  }
}

/** Token shapes: a ProofMEM key, a Gitea access token (40 hex), a literal bearer value. */
const PROOFMEM_KEY = /\b(?:cmem|mcp)_[A-Za-z0-9_-]{16,}/g;
const GITEA_TOKEN = /\b[0-9a-f]{40}\b/g;
const BEARER = /\b(bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi;

/** True when `text` holds something credential-shaped. */
export function hasTokenShape(text: string): boolean {
  return [PROOFMEM_KEY, GITEA_TOKEN, BEARER].some((re) => text.search(re) >= 0);
}

/**
 * `text` with every credential-shaped value replaced by <redacted>. For previews only: a merged
 * config is shown whole in --dry-run, and the servers this CLI does not own may carry a token.
 */
export function redactTokenShapes(text: string): string {
  return text.replace(PROOFMEM_KEY, "<redacted>").replace(GITEA_TOKEN, "<redacted>").replace(BEARER, "$1<redacted>");
}

/**
 * One line, safe to print: control characters (newline, carriage return and ESC included) and the
 * bidirectional overrides become `?`. Messages can quote names from files a repository controls (a
 * server name in its .mcp.json), and such a name must not forge lines or escape sequences.
 */
export function oneLine(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "?");
}

export function readIfExists(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

const UNSAFE_WINDOWS_PRINCIPALS = ["Everyone", "BUILTIN\\Users", "Authenticated Users", "Users"];

/**
 * Confirms `icacls <path>` output grants access to nobody broader than the given owner.
 * Exported (rather than folded into secureCredentialFileWindows) so this has real unit
 * coverage without shelling out to icacls in a test -- icacls output is the only part of
 * Windows ACL handling that is pure and deterministic; the actual system calls are not.
 *
 * Match a complete principal immediately before `:(`. A plain substring check is unsafe here:
 * the sandbox-local `CodexSandboxUsers` principal ends in `Users`, so searching for `Users:(`
 * incorrectly treats that narrow execution group as the broad built-in Users group. The left
 * boundary deliberately excludes every character valid inside the account names we encounter,
 * including backslash and hyphen; this also keeps `WORK-PC\dev` intact.
 */
export function assertWindowsAclIsOwnerOnly(icaclsOutput: string, owner: string, path: string): void {
  const hasPrincipal = (principal: string): boolean => {
    const escaped = escapeRe(principal);
    return new RegExp(`(?:^|[^A-Za-z0-9_.\\\\-])${escaped}:\\(`, "im").test(icaclsOutput);
  };
  const unsafe = UNSAFE_WINDOWS_PRINCIPALS.filter(hasPrincipal);
  if (unsafe.length > 0) {
    throw new Error(`${path} still grants access to ${unsafe.join(", ")} after tightening its ACL`);
  }
  // An ACL that granted nothing to anyone would pass the check above while leaving the file
  // unreadable by its own owner -- a different bug this must not let through silently.
  if (!hasPrincipal(owner)) {
    throw new Error(`${path}'s ACL does not grant the current user (${owner}) after tightening it`);
  }
}

/**
 * Proves a DACL (SDDL form, from Get-Acl) is OWNER-ONLY: protected from inheritance, and every
 * allow ACE names the current user's SID. This is the authoritative check; the icacls one above
 * is a denylist of English group names, so it waved through a German `VORDEFINIERT\Benutzer`,
 * a stray explicit grant to another account, and sandbox groups. SIDs read the same in every
 * language.
 */
export function assertWindowsSddlIsOwnerOnly(sddl: string, userSid: string, path: string): void {
  const dacl = /D:([A-Z]*)((?:\([^)]*\))*)/.exec(sddl);
  if (!dacl) throw new Error(`could not read the access control list of ${path}`);
  if (!(dacl[1] ?? "").includes("P")) {
    throw new Error(`${path} still inherits permissions from its folder after tightening its ACL`);
  }
  const allows = [...(dacl[2] ?? "").matchAll(/\(([^)]*)\)/g)]
    .map((m) => (m[1] ?? "").split(";"))
    .filter((fields) => fields[0] === "A" || fields[0] === "OA");
  const others = allows
    .map((fields) => fields[5] ?? "")
    .filter((sid) => sid.toUpperCase() !== userSid.toUpperCase());
  if (others.length > 0) {
    throw new Error(
      `${path} still grants access to ${others.join(", ")} besides the current user after tightening ` +
        `its ACL (if this runs inside a sandbox, run the installer from a normal terminal)`
    );
  }
  if (allows.length === 0) {
    throw new Error(`${path}'s ACL does not grant the current user after tightening it`);
  }
}

function currentWindowsUserSid(): string {
  // By absolute path: from Git Bash, a bare `whoami` resolves to MSYS coreutils, which has no /user.
  const whoami = join(process.env["SystemRoot"] || "C:\\Windows", "System32", "whoami.exe");
  const out = execFileSync(whoami, ["/user", "/fo", "csv", "/nh"], { encoding: "utf8", windowsHide: true });
  const sid = /S-1-\d+(?:-\d+)+/.exec(out)?.[0];
  if (!sid) throw new Error("cannot determine the current Windows user's SID (whoami /user)");
  return sid;
}

function powershell(command: string, extraEnv: Record<string, string>): string {
  // Values travel in the environment, never interpolated into the command text.
  return execFileSync(
    join(process.env["SystemRoot"] || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-Command", command],
    { encoding: "utf8", env: { ...process.env, ...extraEnv }, windowsHide: true }
  ).trim();
}

function windowsSddl(path: string): string {
  return powershell("(Get-Acl -LiteralPath $env:BNL_HARNESS_ACL_PATH).Sddl", { BNL_HARNESS_ACL_PATH: path });
}

/**
 * Replace the DACL with exactly one entry, the current user. `icacls /grant:r` cannot do this: it
 * replaces only the NAMED user's entry. Measured on a machine with Codex's Windows sandbox: every
 * new file there arrives with an explicit `CodexSandboxUsers:(RX)` entry, which survived
 * `/inheritance:r /grant:r` and left the credential readable by the sandbox group that runs
 * agent commands.
 */
function setOwnerOnlyDacl(path: string, userSid: string): void {
  // GetAccessControl/SetAccessControl on the Access section only. Set-Acl rewrites the audit
  // section too and fails without SeSecurityPrivilege.
  powershell(
    "$s = [System.Security.AccessControl.AccessControlSections]::Access; " +
      "$i = Get-Item -LiteralPath $env:BNL_HARNESS_ACL_PATH; $a = $i.GetAccessControl($s); " +
      "$a.SetSecurityDescriptorSddlForm('D:PAI(A;;FA;;;' + $env:BNL_HARNESS_ACL_SID + ')', $s); " +
      "$i.SetAccessControl($a)",
    { BNL_HARNESS_ACL_PATH: path, BNL_HARNESS_ACL_SID: userSid }
  );
}

function currentWindowsUser(): string {
  const user = process.env["USERNAME"];
  if (!user) throw new Error("cannot determine the current Windows user (USERNAME is unset)");
  const domain = process.env["USERDOMAIN"];
  return domain ? `${domain}\\${user}` : user;
}

function secureCredentialFileWindows(path: string): void {
  const owner = currentWindowsUser();
  // /inheritance:r drops whatever ACEs the file inherited from its parent directory;
  // /grant:r REPLACES any existing explicit grants with exactly this one, rather than adding
  // to them -- so re-running this on an already-tightened file converges instead of piling up.
  execFileSync("icacls", [path, "/inheritance:r", "/grant:r", `${owner}:F`], { stdio: "ignore" });
  const userSid = currentWindowsUserSid();
  setOwnerOnlyDacl(path, userSid);
  const verify = execFileSync("icacls", [path], { encoding: "utf8" });
  assertWindowsAclIsOwnerOnly(verify, owner, path);
  assertWindowsSddlIsOwnerOnly(windowsSddl(path), userSid, path);
}

/**
 * Restrict a just-written credential file to the current user only, and PROVE it before
 * returning -- a credential file whose protection could not be verified is worse than none,
 * and the caller (apply()) deletes what it just wrote when this throws.
 */
export function secureCredentialFile(path: string): void {
  if (process.platform === "win32") {
    secureCredentialFileWindows(path);
    return;
  }
  chmodSync(path, 0o600);
  const mode = statSync(path).mode & 0o777;
  if (mode !== 0o600) {
    throw new Error(`chmod 0600 did not take effect on ${path} (mode is 0${mode.toString(8)})`);
  }
  // Best-effort: the file's own 0600 is the load-bearing protection. A parent directory this
  // process does not own (so chmod fails) is still reported by the outer try/catch in apply(),
  // just not treated as fatal on its own -- only the file's own mode is asserted above.
  try {
    chmodSync(dirname(path), 0o700);
  } catch {
    /* best-effort */
  }
}

/** 0755 where the platform has the bit; a no-op on Windows. */
function makeExecutable(path: string): void {
  if (process.platform !== "win32") chmodSync(path, 0o755);
}

export function apply(changes: FileChange[], dryRun: boolean): void {
  for (const c of changes) {
    if (c.remove) {
      if (!dryRun && c.before !== null && existsSync(c.path)) unlinkSync(c.path);
      continue;
    }
    if (c.after === null) continue;
    if (isNoop(c)) {
      if (c.executable && !dryRun && existsSync(c.path)) makeExecutable(c.path);
      continue;
    }
    if (dryRun) continue;
    const dir = dirname(c.path);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    // A credential file is recreated, not rewritten in place: overwriting keeps the old file's
    // ACL, and `icacls /grant:r` replaces only the named user's entry, so an explicit grant some
    // earlier tool left on it would survive the tightening.
    if (c.sensitive && existsSync(c.path)) unlinkSync(c.path);
    writeFileSync(c.path, c.after, c.sensitive ? { encoding: "utf8", mode: 0o600 } : "utf8");
    if (c.executable) makeExecutable(c.path);
    if (c.sensitive) {
      try {
        secureCredentialFile(c.path);
      } catch (e) {
        try {
          unlinkSync(c.path);
        } catch {
          /* best-effort -- the thrown error below is what the user sees regardless */
        }
        throw new Error(
          `wrote ${c.path} but could not verify it is protected, so it was removed: ` +
            `${(e as Error).message}`
        );
      }
    }
  }
}
