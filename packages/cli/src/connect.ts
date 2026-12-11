/**
 * `bnl-harness connect`: connect one checkout to ProofGit and give it a memory scope that follows
 * the code, the way a GitHub repository is simply "there" in GitHub's own tools.
 *
 * WHAT IT DOES, all of it planned as data first (so --dry-run shows exactly this and does nothing):
 *
 *   <root>/.agents/repo.json        the repo manifest (manifest.ts), to commit with the code
 *   Claude Code                     `claude mcp add --scope user` (never an edit of ~/.claude.json),
 *                                   or with --project the repo's .mcp.json; its skills in
 *                                   ~/.claude/skills unless an enabled plugin already ships them
 *   Codex, Copilot (when asked)     the same tokenless ProofGit entries `bnl-harness proofgit` writes,
 *                                   and their skills
 *   skills, per agent               the three ProofGit skills always; proofmem-memory only where
 *                                   that agent has ProofMEM; `neutral` with the operator plane too
 *                                   (agentSkills)
 *   git (with --git-auth)           Git Credential Manager's browser sign-in (gitauth.ts)
 *
 * It signs nothing in and mints nothing: each agent signs in to the forge itself on first use. It
 * also says whether Gitea's `gt` is on PATH, for the proofgit-workflow skill (gt.ts): information
 * only, never a download.
 *
 * DUPLICATES ARE FOUND BY ADDRESS, NOT BY NAME. An existing ProofGit server under another name (a
 * token-based `proofgit` with a headersHelper, say) would otherwise get a second, tokenless twin, and
 * the agent would see every tool twice. So every config is searched for the fleet URL. Where one is
 * found, nothing is added there; the report gives the steps to move to sign-in (add and sign in the
 * tokenless one, then remove the old). --replace-existing does the replacing, but only in the JSON
 * files this CLI already writes (Copilot's, and .mcp.json with --project); for Claude Code and Codex
 * it prints the remove command instead, because their configs are not ours to edit.
 */

import { join, resolve } from "node:path";
import { claudeMcpAddArgs, claudeServers, pluginShippedSkills, type ClaudeRunner } from "./claude.js";
import { gitAuthStatus, planGitAuth, globalReader, type GitAuthHost, type GitAuthHostPlan } from "./gitauth.js";
import { gtLine, type GtStatus } from "./gt.js";
import {
  MANIFEST_RELATIVE,
  findRepoRoot,
  formatKeyNames,
  freshCloneSlug,
  hookRepoSlug,
  manifestPath,
  planRepoManifest,
  readManifest,
  resolveMemorySlug,
  slugSourceLabel,
  type ManifestPlan,
  type RepoManifest,
  type ResolvedSlug,
} from "./manifest.js";
import { PROOFGIT_CODEX_BLOCK, foldChanges, isTokenlessEntry, planProofgitEntry, proofgitMcpUrl } from "./proofgit.js";
import { pickForgeRemote, readRemotes, type ForgeRemote, type GitRunner } from "./remotes.js";
import { firstLinkInRepo, linkInRepo, repoLinkRefusal } from "./repopaths.js";
import { isOwnedSkillFolder, planSkillsInstall, PRODUCT_SKILLS, PROOFGIT_SKILLS, type SkillVariant } from "./skills.js";
import { MEMORY_SERVER, PROOFGIT_SERVER, PROOFGIT_TOOLS } from "./tools.js";
import { hasTokenShape, planCodexConfig, type FileChange } from "./writers.js";

/** The same MCP endpoint: scheme, host, port and path (a trailing slash and any ?query aside). */
export function sameMcpUrl(candidate: unknown, url: string): boolean {
  if (typeof candidate !== "string") return false;
  try {
    const a = new URL(candidate);
    const b = new URL(url);
    const path = (u: URL) => u.pathname.replace(/\/+$/, "");
    return a.protocol === b.protocol && a.hostname === b.hostname && a.port === b.port && path(a) === path(b);
  } catch {
    return false;
  }
}

/** True when an MCP entry carries, or points at, a credential: a credential key, a token shape, or a ?query. */
export function entryCarriesCredential(entry: unknown): boolean {
  if (!isTokenlessEntry(entry)) return true;
  const text = JSON.stringify(entry);
  if (hasTokenShape(text)) return true;
  try {
    return new URL(String((entry as Record<string, unknown>)["url"])).search !== "";
  } catch {
    return true;
  }
}

export interface SameUrlEntry {
  name: string;
  credential: boolean;
  /** Codex only: the name (never the value) of the variable bearer_token_env_var reads. */
  envVar?: string;
}

/** The `mcpServers` map of an MCP JSON file, or null when it is absent or not JSON. */
function jsonServers(raw: string | null): Record<string, unknown> | null {
  if (raw === null) return null;
  try {
    const servers = (JSON.parse(raw) as Record<string, unknown> | null)?.["mcpServers"];
    return servers && typeof servers === "object" && !Array.isArray(servers) ? (servers as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Entries of a server map at `url` under any name but ours. */
export function sameUrlEntries(servers: Record<string, unknown> | null, url: string): SameUrlEntry[] {
  if (!servers) return [];
  return Object.entries(servers)
    .filter(([name, entry]) => name !== PROOFGIT_SERVER && sameMcpUrl((entry as Record<string, unknown> | null)?.["url"], url))
    .map(([name, entry]) => ({ name, credential: entryCarriesCredential(entry) }));
}

/** Split a dotted TOML key, honouring "quoted" and 'literal' parts. */
function tomlKey(dotted: string): string[] {
  const parts: string[] = [];
  const re = /\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|([A-Za-z0-9_-]+))\s*(?:\.|$)/y;
  let m: RegExpExecArray | null;
  while (re.lastIndex < dotted.length && (m = re.exec(dotted))) parts.push(m[1] ?? m[2] ?? m[3] ?? "");
  return parts;
}

const CODEX_CREDENTIAL_KEYS = /^\s*(bearer_token_env_var|http_headers|env_http_headers|headers|env)\s*=/;
const CODEX_CREDENTIAL_TABLES = new Set(["http_headers", "env_http_headers", "headers", "env"]);

/** One MCP server table in a Codex config, as the line-based reader below sees it. */
export interface CodexServer {
  name: string;
  url?: string;
  /** A credential key or child table (bearer_token_env_var, http_headers, env, ...), or a token shape. */
  credential: boolean;
  /** The name (never the value) of the variable bearer_token_env_var reads. */
  envVar?: string;
}

/**
 * Every MCP server in a Codex config.toml. Line-based, as everything here reads TOML (no parser
 * dependency): `[mcp_servers.<name>]` tables with their child tables, and inline
 * `<name> = { url = ... }` entries under `[mcp_servers]`. Read-only.
 */
export function codexServers(raw: string | null): CodexServer[] {
  if (raw === null) return [];
  interface Seen { url?: string; credential: boolean; envVar?: string; text: string }
  const servers = new Map<string, Seen>();
  const seen = (name: string): Seen => {
    let s = servers.get(name);
    if (!s) servers.set(name, (s = { credential: false, text: "" }));
    return s;
  };
  let table: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (/^\s*\[\[/.test(line)) {
      table = []; // an array of tables: never an MCP server
      continue;
    }
    const header = /^\s*\[\s*([^[\]]+?)\s*\]\s*(?:#.*)?$/.exec(line);
    if (header) {
      table = tomlKey(header[1] as string);
      if (table[0] === "mcp_servers" && table.length >= 2) {
        const s = seen(table[1] as string);
        if (table.length >= 3 && CODEX_CREDENTIAL_TABLES.has(table[2] as string)) s.credential = true;
      }
      continue;
    }
    if (table[0] !== "mcp_servers") continue;
    if (table.length === 2) {
      const s = seen(table[1] as string);
      s.text += `${line}\n`;
      const u = /^\s*url\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(line);
      if (u) s.url = u[1] ?? u[2];
      if (CODEX_CREDENTIAL_KEYS.test(line)) s.credential = true;
      const env = /^\s*bearer_token_env_var\s*=\s*"([A-Za-z_][A-Za-z0-9_]*)"/.exec(line);
      if (env) s.envVar = env[1];
    } else if (table.length === 1) {
      const inline = /^\s*("[^"]+"|'[^']+'|[A-Za-z0-9_-]+)\s*=\s*\{(.*)\}\s*(?:#.*)?$/.exec(line);
      if (!inline) continue;
      const s = seen(tomlKey(inline[1] as string)[0] ?? "");
      const body = inline[2] as string;
      s.text += body;
      const u = /(?:^|[,{\s])url\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(body);
      if (u) s.url = u[1] ?? u[2];
      if (/(?:^|[,{\s])(bearer_token_env_var|http_headers|env_http_headers|headers|env)\s*=/.test(body)) s.credential = true;
      const env = /bearer_token_env_var\s*=\s*"([A-Za-z_][A-Za-z0-9_]*)"/.exec(body);
      if (env) s.envVar = env[1];
    }
  }
  return [...servers].map(([name, s]) => ({
    name,
    ...(s.url !== undefined ? { url: s.url } : {}),
    credential: s.credential || hasTokenShape(s.text),
    ...(s.envVar ? { envVar: s.envVar } : {}),
  }));
}

/** True when a Codex server table carries, or points at, a credential (a ?query on its url counts). */
export function codexCredential(s: CodexServer): boolean {
  if (s.credential) return true;
  try {
    return new URL(String(s.url)).search !== "";
  } catch {
    return true;
  }
}

/** Codex config.toml servers at `url` under any name but ours. */
export function codexSameUrlEntries(raw: string | null, url: string): SameUrlEntry[] {
  const out: SameUrlEntry[] = [];
  for (const s of codexServers(raw)) {
    if (s.name === PROOFGIT_SERVER || !sameMcpUrl(s.url, url)) continue;
    out.push({ name: s.name, credential: codexCredential(s), ...(s.envVar ? { envVar: s.envVar } : {}) });
  }
  return out;
}

// --- Which memory an agent has ------------------------------------------------------------------

/** What memory an agent's MCP config gives it, by the rule in agentMemory(). */
export interface AgentMemory {
  /** A ProofMEM server: the skill proofmem-memory is installed for this agent. */
  proofmem: boolean;
  /** BNL's operator memory as well: the skills take the form that names both backends. */
  operator: boolean;
}

/** A server name as the agents write it: case and `_`/`-` do not matter (bnl_memory_http = bnl-memory-http). */
const serverKey = (name: string): string => name.toLowerCase().replace(/_/g, "-");

/**
 * Which memory an agent has, from its MCP servers (name and url), by one documented rule:
 *
 *   - ProofMEM: a server named `proofmem` (MEMORY_SERVER.proofmem, the name `init` writes), or any
 *     server at `proofmemUrl`, the ProofMEM endpoint this CLI is pointed at (`--url`, default
 *     proofmem.com), so a `--server-name` rename still counts;
 *   - the BNL operator plane: a server named `bnl-memory-http` (MEMORY_SERVER.operator).
 *
 * Only these names and that one configured endpoint are read: no BNL host is written into this
 * logic, so the operator plane counts only where a machine registered it under its known name.
 */
export function agentMemory(servers: ReadonlyArray<{ name: string; url?: unknown }>, proofmemUrl: string): AgentMemory {
  let proofmem = false;
  let operator = false;
  for (const s of servers) {
    const key = serverKey(s.name);
    if (key === MEMORY_SERVER.proofmem || sameMcpUrl(s.url, proofmemUrl)) proofmem = true;
    if (key === MEMORY_SERVER.operator) operator = true;
  }
  return { proofmem, operator };
}

/** The servers of an MCP JSON server map, as name and url. */
export function jsonServerList(servers: Record<string, unknown> | null): Array<{ name: string; url?: unknown }> {
  return Object.entries(servers ?? {}).map(([name, entry]) => ({ name, url: (entry as Record<string, unknown> | null)?.["url"] }));
}

/**
 * The skills connect installs for an agent with this memory: always the three ProofGit skills
 * (search, Steward and workflow), and proofmem-memory only where the agent has ProofMEM. The form
 * is `neutral` when the agent has BNL's operator memory too (its tools are named for both
 * backends), `proofmem` otherwise; `--variant` overrides the form, never the set.
 */
export function agentSkills(memory: AgentMemory, variant: SkillVariant | null): { skills: string[]; variant: SkillVariant } {
  return {
    skills: [...(memory.proofmem ? ["proofmem-memory"] : []), ...PROOFGIT_SKILLS],
    variant: variant ?? (memory.operator ? "neutral" : "proofmem"),
  };
}

/** An MCP JSON file's text without the named servers, every other key kept. */
function withoutServers(raw: string, names: string[]): string {
  const doc = JSON.parse(raw) as Record<string, unknown>;
  const servers = { ...(doc["mcpServers"] as Record<string, unknown>) };
  for (const name of names) delete servers[name];
  return `${JSON.stringify({ ...doc, mcpServers: servers }, null, 2)}\n`;
}

// --- The plan -----------------------------------------------------------------------------------

/** Every path inside the repository that connect and doctor --repo read or write. */
export const REPO_PATHS: readonly string[] = [MANIFEST_RELATIVE, ".mcp.json"];

export interface ConnectPaths {
  codexConfig: string;
  codexSkills: string;
  copilotConfig: string;
  copilotSkills: string;
  claudeUserConfig: string;
  claudeConfigDir: string;
  claudeSkills: string;
}

export interface ConnectInput {
  dir: string;
  proofgitUrl: string;
  proofgitRepo: string | null;
  memoryRepo: string | null;
  codex: boolean;
  copilot: boolean;
  skills: boolean;
  project: boolean;
  gitAuth: boolean;
  replaceExisting: boolean;
  /** --refresh: take the manifest's `forge` from the current push remote. */
  refresh: boolean;
  /** The ProofMEM endpoint this CLI is pointed at (`--url` + /mcp): a server there counts as ProofMEM. */
  proofmemUrl: string;
  /** --variant: the skills' form for every agent, instead of the one each agent's memory calls for. */
  variant: SkillVariant | null;
  env: NodeJS.ProcessEnv;
  paths: ConnectPaths;
  /** --clone with --dry-run: nothing is cloned, so plan from what the clone will be. */
  pendingClone: { url: string } | null;
}

export interface ConnectDeps {
  read: (path: string) => string | null;
  git: GitRunner;
}

export interface Finding {
  /** Where: "Claude Code (user scope)", "Codex", "Copilot", "<path>". */
  where: string;
  name: string;
  credential: boolean;
}

export interface ClaudePlan {
  /** add: run `claude mcp add`; same: already there; project: --project wrote .mcp.json; leave: a server is in the way. */
  action: "add" | "same" | "project" | "leave";
  /** The `claude` arguments that add the server (printed whatever the action). */
  args: string[];
  reason?: string;
}

export type AgentName = "Claude Code" | "Codex" | "Copilot";

/** The skills one agent gets in this run, and why. */
export interface AgentSkillPlan {
  agent: AgentName;
  root: string;
  memory: AgentMemory;
  variant: SkillVariant;
  /** What this run installs into `root`. */
  install: string[];
  /** What an enabled Claude Code plugin already ships, so it is not installed again. */
  plugin: string[];
}

export interface ConnectPlan {
  root: string;
  isGit: boolean;
  mcpUrl: string;
  slug: ResolvedSlug | null;
  forge: ForgeRemote | null;
  manifest: ManifestPlan;
  /** Every file write, in order: the manifest, agent configs, skills. */
  changes: FileChange[];
  claude: ClaudePlan;
  /** Product skills an enabled Claude Code plugin ships, so they are not installed again. */
  pluginSkills: Map<string, string>;
  /** Each agent's skills in this run (none with --no-skills). */
  skills: AgentSkillPlan[];
  gitAuth: GitAuthHostPlan[];
  duplicates: Finding[];
  /** Whether this run gives Codex / Copilot the ProofGit server (false when one is in the way). */
  codexServer: boolean;
  copilotServer: boolean;
  /** What the user still has to do, as lines (commands included). */
  steps: string[];
  notices: string[];
}

function proofgitHost(base: string): { host: string; origin: string; basePath: string; https: boolean } {
  const url = new URL(base);
  return { host: url.hostname.toLowerCase(), origin: `${url.protocol}//${url.host}`, basePath: url.pathname.replace(/\/+$/, ""), https: url.protocol === "https:" };
}

/** Plan everything `connect` does. Reads through `deps` and the skills folders; writes nothing. */
export function planConnect(input: ConnectInput, deps: ConnectDeps): ConnectPlan {
  const mcpUrl = proofgitMcpUrl(input.proofgitUrl);
  const pg = proofgitHost(input.proofgitUrl);
  const notices: string[] = [];
  const steps: string[] = [];
  const duplicates: Finding[] = [];
  const changes: FileChange[] = [];

  // --- Where, and what the hooks and the remote say. ---
  let root: string;
  let isGit: boolean;
  let slug: ResolvedSlug | null;
  let forge: ForgeRemote | null;
  let existingManifest: string | null;
  if (input.pendingClone) {
    // A fresh clone's common dir is <target>/.git, so the hooks would use the target folder's name;
    // its push remote is `origin`, the URL being cloned.
    root = resolve(input.dir);
    isGit = true;
    slug = freshCloneSlug(root, input.env);
    forge = pickForgeRemote([{ name: "origin", url: input.pendingClone.url }], [], [pg.host]);
    existingManifest = null;
    notices.push(`not cloned yet (--dry-run): if the clone carries a committed ${MANIFEST_RELATIVE}, its values are kept`);
  } else {
    const found = findRepoRoot(input.dir);
    root = found ?? resolve(input.dir);
    isGit = found !== null;
    slug = hookRepoSlug(input.dir, input.env);
    const { remotes, preferred } = isGit ? readRemotes(root, deps.git) : { remotes: [], preferred: [] };
    forge = pickForgeRemote(remotes, preferred, [pg.host]);
    if (forge?.others.length) notices.push(`forge taken from remote '${forge.remote}'; ${forge.others.map((n) => `'${n}'`).join(", ")} point elsewhere`);
    if (!isGit) notices.push(`${root} is not a git checkout, so there is no forge block`);
    // Before anything inside the repository is read or written: a link there would send it elsewhere.
    const link = firstLinkInRepo(root, REPO_PATHS);
    if (link) throw new Error(repoLinkRefusal(link));
    existingManifest = deps.read(manifestPath(root));
  }

  // --- The manifest. ---
  const manifest = planRepoManifest({
    root,
    existing: existingManifest,
    computed: { memory: slug, forge: forge ? { host: forge.host, repo: forge.repo, remote: forge.remote } : null },
    explicit: {
      memoryRepo: input.memoryRepo,
      proofgit: input.proofgitRepo ? { host: pg.host, repo: input.proofgitRepo } : null,
      refreshForge: input.refresh,
    },
  });
  notices.push(...manifest.notices);
  if (manifest.change) changes.push(manifest.change);

  // --- Duplicates by address, in every config an agent reads, whether or not this run writes it. ---
  const repoMcpPath = join(root, ".mcp.json");
  const repoMcpRaw = deps.read(repoMcpPath);
  const claudeRaw = deps.read(input.paths.claudeUserConfig);
  const claude = claudeServers(claudeRaw, root);
  if (!claude.valid) notices.push(`${input.paths.claudeUserConfig} is not valid JSON, so it was not checked for ProofGit servers`);
  const codexRaw = deps.read(input.paths.codexConfig);
  const copilotRaw = deps.read(input.paths.copilotConfig);
  const dups = {
    claudeUser: sameUrlEntries(claude.user, mcpUrl),
    claudeLocal: sameUrlEntries(claude.local, mcpUrl),
    repo: sameUrlEntries(jsonServers(repoMcpRaw), mcpUrl),
    codex: codexSameUrlEntries(codexRaw, mcpUrl),
    copilot: sameUrlEntries(jsonServers(copilotRaw), mcpUrl),
  };
  // --- What memory each agent has: decides that agent's skills. Claude Code reads its user and
  // local scope and the repository's .mcp.json, which is where `init` puts ProofMEM. ---
  const memory = {
    claude: agentMemory([...jsonServerList(claude.user), ...jsonServerList(claude.local), ...jsonServerList(jsonServers(repoMcpRaw))], input.proofmemUrl),
    codex: agentMemory(codexServers(codexRaw), input.proofmemUrl),
    copilot: agentMemory(jsonServerList(jsonServers(copilotRaw)), input.proofmemUrl),
  };
  const record = (where: string, list: SameUrlEntry[]) => duplicates.push(...list.map((d) => ({ where, name: d.name, credential: d.credential })));
  record("Claude Code (user scope)", dups.claudeUser);
  record(`Claude Code (local scope, ${root})`, dups.claudeLocal);
  record(repoMcpPath, dups.repo);
  record(`Codex (${input.paths.codexConfig})`, dups.codex);
  record(`Copilot (${input.paths.copilotConfig})`, dups.copilot);
  const tokenNote = "Then delete the token the old entry used and revoke it on the forge (user settings, Applications).";

  // --- An MCP JSON file this CLI writes: Copilot's, and .mcp.json with --project. True when planned. ---
  const ownedJson = (path: string, raw: string | null, list: SameUrlEntry[], entry: Record<string, unknown>, label: string): boolean => {
    if (list.length && !input.replaceExisting) {
      const names = list.map((d) => `'${d.name}'`).join(", ");
      notices.push(`${label}: ProofGit is already there as ${names}${list.some((d) => d.credential) ? ", with a credential" : ""}; nothing was added, so its tools do not appear twice`);
      steps.push(`${label}: rerun with --replace-existing to swap ${names} for the tokenless '${PROOFGIT_SERVER}' (it signs in on first use), or delete ${names} from ${path} and rerun.`);
      return false;
    }
    let base = raw;
    if (input.replaceExisting && raw !== null) {
      const remove = list.map((d) => d.name);
      const current = jsonServers(raw)?.[PROOFGIT_SERVER];
      if (current !== undefined && (entryCarriesCredential(current) || !sameMcpUrl((current as Record<string, unknown> | null)?.["url"], mcpUrl))) {
        remove.push(PROOFGIT_SERVER);
      }
      if (remove.length && jsonServers(raw) !== null) {
        base = withoutServers(raw, remove);
        notices.push(`${label}: --replace-existing removes ${remove.map((n) => `'${n}'`).join(", ")} in favour of the tokenless '${PROOFGIT_SERVER}'`);
        if (list.some((d) => d.credential)) steps.push(`${label}: ${tokenNote}`);
      }
    }
    const change = { ...planProofgitEntry(path, base, PROOFGIT_SERVER, entry), before: raw };
    changes.push(change);
    return !change.skipped;
  };

  // --- Claude Code: user scope by default, the repo's .mcp.json with --project. ---
  const args = claudeMcpAddArgs(PROOFGIT_SERVER, mcpUrl);
  const addLine = `claude ${args.join(" ")}`;
  let claudePlan: ClaudePlan;
  if (input.project) {
    ownedJson(repoMcpPath, repoMcpRaw, dups.repo, { type: "http", url: mcpUrl }, `Claude Code (${repoMcpPath})`);
    claudePlan = { action: "project", args };
  } else {
    const ours = claude.user[PROOFGIT_SERVER];
    const others = [...dups.claudeUser, ...dups.claudeLocal];
    if (ours !== undefined && !entryCarriesCredential(ours) && sameMcpUrl((ours as Record<string, unknown>)["url"], mcpUrl)) {
      claudePlan = { action: "same", args };
    } else if (ours !== undefined) {
      claudePlan = {
        action: "leave",
        args,
        reason: `a user-scope '${PROOFGIT_SERVER}' with other settings (another address, or a credential) is already there, so it was left as it is`,
      };
      steps.push(`Claude Code: to switch it to sign-in, run claude mcp remove ${PROOFGIT_SERVER} --scope user, then rerun connect (or: ${addLine}).`);
    } else if (others.length && !input.replaceExisting) {
      const named = others.map((d) => `'${d.name}'`).join(", ");
      const withToken = others.some((d) => d.credential);
      claudePlan = {
        action: "leave",
        args,
        reason: `ProofGit is already there as ${named}${withToken ? ", with a credential" : " (tokenless)"}; nothing was added, so its tools do not appear twice`,
      };
      if (withToken) {
        steps.push(
          "Claude Code: to move to sign-in (or rerun with --replace-existing, which does step 1):",
          `   1. ${addLine}`,
          `   2. claude mcp login ${PROOFGIT_SERVER}   (a browser opens; Claude Code keeps the credential)`,
          `   3. in a session, /mcp: check that '${PROOFGIT_SERVER}' is connected and its tools answer`,
          ...others.map((d, i) => `   ${4 + i}. ${dups.claudeLocal.includes(d) ? `(in ${root}) claude mcp remove ${d.name} --scope local` : `claude mcp remove ${d.name} --scope user`}`),
          `   ${tokenNote}`
        );
      }
    } else {
      claudePlan = { action: "add", args };
      if (others.length) {
        steps.push(
          `Claude Code: once '${PROOFGIT_SERVER}' is signed in (claude mcp login ${PROOFGIT_SERVER}) and answers, remove the old entry:`,
          ...others.map((d) => `   ${dups.claudeLocal.includes(d) ? `(in ${root}) claude mcp remove ${d.name} --scope local` : `claude mcp remove ${d.name} --scope user`}`),
          ...(others.some((d) => d.credential) ? [`   ${tokenNote}`] : [])
        );
      }
    }
    if (dups.repo.length) {
      notices.push(
        `${repoMcpPath} also has ProofGit as ${dups.repo.map((d) => `'${d.name}'`).join(", ")}: Claude Code in this repository sees it beside ` +
          "the user-scope server. That file is the repository's, so connect leaves it; remove the entry there."
      );
    }
    // A local-scope entry of the same name wins over the user-scope one in this directory.
    const local = claude.local[PROOFGIT_SERVER];
    if (local !== undefined && (entryCarriesCredential(local) || !sameMcpUrl((local as Record<string, unknown>)["url"], mcpUrl))) {
      notices.push(`Claude Code has a local-scope '${PROOFGIT_SERVER}' for ${root} with other settings; in this directory it wins over the user-scope one`);
      steps.push(`Claude Code: (in ${root}) claude mcp remove ${PROOFGIT_SERVER} --scope local, so this directory uses the tokenless user-scope server.`);
    }
  }

  // --- Skills, per agent, matching what that agent has: the three ProofGit skills, and proofmem-memory
  // only where the agent has ProofMEM, in the form its memory servers call for (agentSkills()). An
  // enabled Claude Code plugin that ships one of them already gives Claude Code that skill.
  const pluginSkills = pluginShippedSkills(input.paths.claudeConfigDir, PRODUCT_SKILLS);
  const skills: AgentSkillPlan[] = [];
  const planAgentSkills = (agent: AgentName, id: string, root: string, memory: AgentMemory, shipped: Map<string, string>): void => {
    const { skills: wanted, variant } = agentSkills(memory, input.variant);
    const install = wanted.filter((s) => !shipped.has(s));
    skills.push({ agent, root, memory, variant, install, plugin: wanted.filter((s) => shipped.has(s)) });
    if (!memory.proofmem && isOwnedSkillFolder(join(root, "proofmem-memory")) && !shipped.has("proofmem-memory")) {
      // Claude Code's ProofMEM can be this repository's own (.mcp.json, local scope) while its skills
      // folder serves every repository: another one may be why the copy is there.
      notices.push(
        agent === "Claude Code"
          ? `Claude Code has no ProofMEM server in this repository, so proofmem-memory is not installed for it here; the copy in ${root} serves every repository, so it is left as it is`
          : `${join(root, "proofmem-memory")} is a copy this CLI installed, but ${agent} has no ProofMEM server: delete the folder if it no longer uses ProofMEM`
      );
    }
    if (install.length) changes.push(...planSkillsInstall(root, variant, id, install));
  };
  if (input.skills) {
    for (const [skill, plugin] of pluginSkills) {
      if (isOwnedSkillFolder(join(input.paths.claudeSkills, skill))) {
        notices.push(`${join(input.paths.claudeSkills, skill)} is a copy this CLI installed, and the plugin ${plugin} now ships '${skill}' too: delete that folder so Claude Code has one copy`);
      }
    }
    if (pluginSkills.size) notices.push(`Claude Code skills from the plugin ${[...new Set(pluginSkills.values())].join(", ")}: ${[...pluginSkills.keys()].join(", ")} (not installed again)`);
    planAgentSkills("Claude Code", "claude-code", input.paths.claudeSkills, memory.claude, pluginSkills);
  }

  // --- Codex: the managed ProofGit block, unless a same-address server is in the way. ---
  let codexServer = false;
  if (input.codex) {
    if (dups.codex.length && !input.replaceExisting) {
      const named = dups.codex.map((d) => `'${d.name}'`).join(", ");
      notices.push(`Codex: ProofGit is already there as ${named}${dups.codex.some((d) => d.credential) ? ", with a credential" : ""}; nothing was added, so its tools do not appear twice`);
      if (dups.codex.some((d) => d.credential)) {
        steps.push(
          "Codex: to move to sign-in:",
          "   1. rerun connect --codex --replace-existing (adds the tokenless block)",
          `   2. codex mcp login ${PROOFGIT_SERVER}`,
          ...dups.codex.map((d, i) => `   ${3 + i}. codex mcp remove ${d.name}${d.envVar ? `   (then unset ${d.envVar}, the variable it read the token from)` : ""}`),
          `   ${tokenNote}`
        );
      }
    } else {
      const change = planCodexConfig(input.paths.codexConfig, codexRaw, PROOFGIT_SERVER, mcpUrl, null, PROOFGIT_CODEX_BLOCK);
      changes.push(change);
      codexServer = !change.skipped;
      if (dups.codex.length) {
        steps.push(
          `Codex: once '${PROOFGIT_SERVER}' is signed in (codex mcp login ${PROOFGIT_SERVER}), remove the old entry (its table is not this CLI's to edit):`,
          ...dups.codex.map((d) => `   codex mcp remove ${d.name}${d.envVar ? `   (then unset ${d.envVar})` : ""}`),
          ...(dups.codex.some((d) => d.credential) ? [`   ${tokenNote}`] : [])
        );
      }
    }
    if (input.skills) planAgentSkills("Codex", "codex", input.paths.codexSkills, memory.codex, new Map());
  }

  // --- Copilot: the tokenless entry with ProofGit's tool list. ---
  let copilotServer = false;
  if (input.copilot) {
    copilotServer = ownedJson(input.paths.copilotConfig, copilotRaw, dups.copilot, { type: "http", url: mcpUrl, tools: [...PROOFGIT_TOOLS.fleet] }, "Copilot");
    if (input.skills) planAgentSkills("Copilot", "copilot", input.paths.copilotSkills, memory.copilot, new Map());
  }

  // --- Same-address servers in agents this run does not configure: reported, never touched. ---
  const unconfigured: Array<[boolean, string, SameUrlEntry[], string]> = [
    [!input.codex, `Codex (${input.paths.codexConfig})`, dups.codex, "--codex"],
    [!input.copilot, `Copilot (${input.paths.copilotConfig})`, dups.copilot, "--copilot"],
    [input.project, "Claude Code (user scope)", dups.claudeUser, "without --project"],
    [input.project, `Claude Code (local scope, ${root})`, dups.claudeLocal, "without --project"],
  ];
  for (const [applies, label, list, flag] of unconfigured) {
    if (!applies || !list.length) continue;
    const named = list.map((d) => `'${d.name}'`).join(", ");
    notices.push(
      `${label} has ProofGit as ${named}${list.some((d) => d.credential) ? ", with a credential" : ""}: ` +
        `rerun connect ${flag} for the steps to move it to the tokenless '${PROOFGIT_SERVER}'`
    );
  }

  // --- git sign-in through Git Credential Manager. ---
  let gitAuth: GitAuthHostPlan[] = [];
  if (input.gitAuth) {
    const hosts: GitAuthHost[] = [];
    if (pg.https) hosts.push({ origin: pg.origin, basePath: pg.basePath });
    else notices.push(`--git-auth sets up https sign-in; ${pg.origin} is not https, so it was skipped`);
    const forgeHost = manifest.manifest?.forge?.host ?? forge?.host ?? null;
    if (forgeHost && `https://${forgeHost}` !== pg.origin) hosts.push({ origin: `https://${forgeHost}`, basePath: "" });
    gitAuth = planGitAuth(hosts, globalReader(deps.git));
  }

  // One change per file, whatever overlaps the configured homes have (a shared skills folder, say).
  const folded = foldChanges([], changes);
  return {
    root, isGit, mcpUrl, slug, forge, manifest, changes: folded, claude: claudePlan, pluginSkills, skills, gitAuth, duplicates,
    codexServer, copilotServer, steps, notices,
  };
}

// --- Applying the parts that are not file writes ---------------------------------------------------

export interface ClaudeOutcome {
  /** added: `claude mcp add` succeeded; pending: no `claude` to run; failed: it ran and failed; none: nothing to run. */
  state: "added" | "pending" | "failed" | "none";
  detail?: string;
}

/**
 * Register the server with Claude Code by running its own CLI, never by editing its config. The
 * runner is injected (tests pass a fake); null means no `claude` was found to run.
 */
export function applyClaude(plan: ClaudePlan, runner: ClaudeRunner | null): ClaudeOutcome {
  if (plan.action !== "add") return { state: "none" };
  if (runner === null) return { state: "pending" };
  const r = runner(plan.args);
  if (r.status === 0) return { state: "added" };
  const why = r.error ? r.error.message : (r.stderr || r.stdout).trim().split(/\r?\n/).slice(-3).join(" ");
  return { state: "failed", detail: hasTokenShape(why) ? "(its output is not shown: it looked like it held a credential)" : why };
}

/** Run each host's `git config --global` commands. Returns the commands that failed, as text. */
export function applyGitAuth(plans: GitAuthHostPlan[], git: GitRunner): string[] {
  const failed: string[] = [];
  for (const host of plans) {
    for (const args of host.commands) {
      const r = git(args);
      if (r.status !== 0) failed.push(`git ${args.join(" ")}${r.error ? ` (${r.error.message})` : ""}`);
    }
  }
  return failed;
}

// --- doctor --repo --------------------------------------------------------------------------------

export interface RepoDoctorInput {
  dir: string;
  proofgitUrl: string;
  /** Codex / Copilot must have ProofGit (doctor --repo --codex / --copilot). */
  codex: boolean;
  copilot: boolean;
  skills: boolean;
  /** The ProofMEM endpoint (`--url` + /mcp): a server there counts as ProofMEM. */
  proofmemUrl: string;
  env: NodeJS.ProcessEnv;
  paths: ConnectPaths;
  read: (path: string) => string | null;
  git: GitRunner;
  /** Whether Gitea's `gt` is on PATH (gt.ts): one information line, never a failure or a warning. */
  gt?: GtStatus;
}

export interface RepoDoctorReport {
  /** [label, status] pairs, printed in order. */
  lines: Array<[string, string]>;
  failures: string[];
  warnings: string[];
}

/**
 * Read-only checks of one connected repository. Prints no value from any config except names,
 * hosts, the memory slug and the OAuth scope.
 */
export function repoDoctor(input: RepoDoctorInput): RepoDoctorReport {
  const lines: Array<[string, string]> = [];
  const failures: string[] = [];
  const warnings: string[] = [];
  const mcpUrl = proofgitMcpUrl(input.proofgitUrl);
  const pg = proofgitHost(input.proofgitUrl);
  const found = findRepoRoot(input.dir);
  const root = found ?? resolve(input.dir);

  // Nothing inside the repository is read through a link (repopaths.ts).
  const manifestLink = linkInRepo(root, MANIFEST_RELATIVE);
  const repoMcpLink = linkInRepo(root, ".mcp.json");
  for (const link of [manifestLink, repoMcpLink]) {
    if (link) failures.push(`repository: ${repoLinkRefusal(link)}`);
  }

  // The manifest.
  const read = manifestLink ? null : readManifest(root, input.read);
  let manifest: RepoManifest | null = null;
  if (manifestLink) {
    lines.push(["manifest", "FAIL (a link inside the repository: not read)"]);
  } else if (read === null) {
    failures.push(`manifest: ${manifestPath(root)} is missing; run \`bnl-harness connect\` in this repository`);
    lines.push(["manifest", "FAIL (missing)"]);
  } else if (!read.check.ok && read.check.newer !== undefined) {
    failures.push(
      `manifest: ${manifestPath(root)} is schema ${read.check.newer}, newer than this harness (it reads schema 1); ` +
        "upgrade @bluenotelogic/harness. Until then this harness ignores the whole file"
    );
    lines.push(["manifest", `FAIL (schema ${read.check.newer} is newer than this harness)`]);
  } else if (!read.check.ok) {
    failures.push(`manifest: ${manifestPath(root)} is ignored, because ${read.check.errors.join("; ")}`);
    lines.push(["manifest", "FAIL (invalid, so readers ignore all of it)"]);
  } else {
    manifest = read.check.manifest;
    lines.push(["manifest", `ok: ${read.check.fields.join(", ") || "no blocks"} (${MANIFEST_RELATIVE})`]);
    if (read.check.unknown.length) {
      warnings.push(`manifest: keys this harness does not read are ignored: ${formatKeyNames(read.check.unknown)}`);
    }
  }

  // The recorded forge against the checkout's push remote, as connect would read it today.
  if (manifest?.forge && found) {
    const { remotes, preferred } = readRemotes(root, input.git);
    const current = pickForgeRemote(remotes, preferred, [pg.host]);
    if (!current) {
      warnings.push(`manifest: forge is ${manifest.forge.host} ${manifest.forge.repo}, but no push remote of this checkout points at a forge`);
    } else if (current.host !== manifest.forge.host || current.repo !== manifest.forge.repo) {
      warnings.push(
        `manifest: forge is ${manifest.forge.host} ${manifest.forge.repo}, but the push remote '${current.remote}' points at ` +
          `${current.host} ${current.repo}; \`bnl-harness connect --refresh\` takes it from the remote`
      );
    }
  }

  // The memory slug, and where it came from.
  const slug = resolveMemorySlug(input.dir, manifest, input.env);
  const hook = hookRepoSlug(input.dir, input.env);
  if (slug === null) {
    failures.push("memory slug: none resolves (no CAVEAU_REPO, no manifest memory.repo, and the folder name is not a slug)");
    lines.push(["memory slug", "FAIL (none)"]);
  } else {
    lines.push(["memory slug", `${slug.slug} (from ${slugSourceLabel(slug.source)})`]);
    if (slug.source === "env" && manifest?.memory && manifest.memory.repo !== slug.slug) {
      warnings.push(`CAVEAU_REPO=${slug.slug} overrides the manifest's memory.repo ${manifest.memory.repo} in this shell`);
    }
    if (manifest?.memory && hook && hook.source !== "env" && hook.slug !== manifest.memory.repo) {
      warnings.push(
        `today's memory hooks do not read ${MANIFEST_RELATIVE}: they use ${hook.slug} (from ${slugSourceLabel(hook.source)}), ` +
          `so notes under ${manifest.memory.repo} do not reach them yet`
      );
    }
  }

  // The ProofGit twin.
  if (!manifest?.proofgit) {
    lines.push(["ProofGit twin", "none recorded (optional)"]);
    if (manifest) {
      warnings.push(
        "no ProofGit twin in the manifest: run `bnl-harness connect --proofgit-repo <Owner/name>` " +
          "(your agent finds the name with list_bnlgit_repos, among the paired repositories)"
      );
    }
  } else {
    lines.push(["ProofGit twin", `${manifest.proofgit.repo} on ${manifest.proofgit.host} (pairing is not checked offline: list_bnlgit_repos shows it)`]);
    if (manifest.proofgit.host !== pg.host) {
      warnings.push(`the manifest's ProofGit host is ${manifest.proofgit.host}, but this ProofGit is ${pg.host}: readers ignore a twin on another host`);
    }
  }

  // MCP entries, agent by agent: our tokenless server, and every ProofGit server under another name.
  const repoMcpPath = join(root, ".mcp.json");
  const repoServers = repoMcpLink ? null : jsonServers(input.read(repoMcpPath));
  const claudeRaw = input.read(input.paths.claudeUserConfig);
  const claude = claudeServers(claudeRaw, root);
  if (!claude.valid) warnings.push(`${input.paths.claudeUserConfig} is not valid JSON, so Claude Code's servers were not checked`);
  const copilotServers = jsonServers(input.read(input.paths.copilotConfig));
  const codexRaw = input.read(input.paths.codexConfig);

  /**
   * One ProofGit entry an agent has: tokenless (signs in itself), token-based (works; a read-only bot
   * token is a deliberate setup, so only a warning), or broken (ours pointing elsewhere, or our
   * managed Codex block holding a credential: a failure).
   */
  interface Entry { name: string; where: string; state: "tokenless" | "token" | "broken"; failure?: string }
  const at = (list: SameUrlEntry[], where: string): Entry[] =>
    list.map((d) => ({ name: d.name, where, state: d.credential ? "token" : "tokenless" }));
  const ourEntry = (entry: unknown, where: string, flag: string): Entry => {
    if (!sameMcpUrl((entry as Record<string, unknown> | null)?.["url"], mcpUrl)) {
      return { name: PROOFGIT_SERVER, where, state: "broken", failure: `its '${PROOFGIT_SERVER}' server points elsewhere; remove it and rerun \`bnl-harness connect${flag}\`` };
    }
    return { name: PROOFGIT_SERVER, where, state: entryCarriesCredential(entry) ? "token" : "tokenless" };
  };

  /** How to move one token-based entry to sign-in, as one line of commands. */
  const migration = (agent: AgentName, e: Entry): string => {
    if (agent === "Claude Code") {
      const remove = e.where === "user scope"
        ? `claude mcp remove ${e.name} --scope user`
        : e.where === "local scope" ? `(in ${root}) claude mcp remove ${e.name} --scope local` : `delete '${e.name}' from ${repoMcpPath}`;
      return e.name === PROOFGIT_SERVER
        ? `${remove}, then \`bnl-harness connect\` (it adds the tokenless one), then claude mcp login ${PROOFGIT_SERVER}`
        : `claude ${claudeMcpAddArgs(PROOFGIT_SERVER, mcpUrl).join(" ")}, then claude mcp login ${PROOFGIT_SERVER}, check it in /mcp, then ${remove}`;
    }
    if (agent === "Codex") {
      return e.name === PROOFGIT_SERVER
        ? `codex mcp remove ${PROOFGIT_SERVER}, then \`bnl-harness connect --codex\`, then codex mcp login ${PROOFGIT_SERVER}`
        : `\`bnl-harness connect --codex --replace-existing\`, then codex mcp login ${PROOFGIT_SERVER}, then codex mcp remove ${e.name}`;
    }
    return `\`bnl-harness connect --copilot --replace-existing\` swaps it for the tokenless '${PROOFGIT_SERVER}', which signs in from an Agent-mode chat`;
  };

  /**
   * One agent's verdict. Only an agent that has ProofGit configured is checked: one with none reads
   * "not configured", and is a failure only when it was asked for (`doctor --repo --codex` /
   * `--copilot`). A broken entry fails. An agent whose only ProofGit entry is token-based gets a
   * warning that names it and how to move it to sign-in, never a failure. Two usable entries are a
   * duplicate (the agent sees every tool twice), as before.
   */
  const verdict = (agent: AgentName, entries: Entry[], required: boolean, flag: string): { line: string; configured: boolean } => {
    const rerun = `\`bnl-harness connect${flag}\``;
    if (!entries.length) {
      if (!required) return { line: "not configured", configured: false };
      failures.push(`${agent} has no tokenless ProofGit server; run ${rerun}`);
      return { line: "FAIL (no ProofGit server)", configured: false };
    }
    const broken = entries.filter((e) => e.state === "broken");
    for (const e of broken) failures.push(`${agent} (${e.where}): ${e.failure}`);
    const usable = entries.filter((e) => e.state !== "broken");
    const primary = usable.find((e) => e.state === "tokenless") ?? usable[0];
    for (const d of usable) {
      if (d === primary || !primary) continue;
      warnings.push(
        `${agent} (${d.where}) also has ProofGit as '${d.name}'${d.state === "token" ? ", with a credential" : ""}, so ${agent} sees its tools twice; ` +
          (d.state === "token" ? `once '${primary.name}' answers, remove '${d.name}' and revoke its token (${rerun} prints the steps)` : `remove '${d.name}' or '${primary.name}'`)
      );
    }
    if (broken.length) return { line: "FAIL", configured: true };
    const p = primary as Entry;
    if (p.state === "tokenless") return { line: `ok: '${p.name}' (${p.where}), tokenless`, configured: true };
    warnings.push(
      `${agent} has ProofGit only as '${p.name}' (${p.where}), which uses a token. That works, and a read-only bot token is a ` +
        `fine reason to keep it; to move it to sign-in instead: ${migration(agent, p)}; then revoke the token on the forge`
    );
    return { line: `token-based: '${p.name}' (${p.where}); see the warning`, configured: true };
  };

  // Claude Code: one name, the scope Claude Code uses (local, then .mcp.json, then user); any of ours
  // that is broken fails, wherever it is.
  const claudeOurs = [
    { entry: claude.local[PROOFGIT_SERVER], where: "local scope" },
    { entry: repoServers?.[PROOFGIT_SERVER], where: ".mcp.json" },
    { entry: claude.user[PROOFGIT_SERVER], where: "user scope" },
  ]
    .filter((o) => o.entry !== undefined)
    .map((o) => ourEntry(o.entry, o.where, ""));
  const claudeUsed = claudeOurs.find((e) => e.state === "broken") ?? claudeOurs[0];
  const claudeVerdict = verdict(
    "Claude Code",
    [
      ...(claudeUsed ? [claudeUsed] : []),
      ...at(sameUrlEntries(claude.user, mcpUrl), "user scope"),
      ...at(sameUrlEntries(claude.local, mcpUrl), "local scope"),
      ...at(sameUrlEntries(repoServers, mcpUrl), ".mcp.json"),
    ],
    false,
    ""
  );
  lines.push(["Claude Code", claudeVerdict.line]);

  // Codex: the managed ProofGit block, or else a `proofgit-fleet` table someone wrote by hand.
  const raw = codexRaw ?? "";
  const codexEntries: Entry[] = [];
  if (raw.includes(PROOFGIT_CODEX_BLOCK.start) || raw.includes(PROOFGIT_CODEX_BLOCK.end)) {
    const starts = raw.split(PROOFGIT_CODEX_BLOCK.start).length - 1;
    const ends = raw.split(PROOFGIT_CODEX_BLOCK.end).length - 1;
    const from = raw.indexOf(PROOFGIT_CODEX_BLOCK.start);
    const block = starts === 1 && ends === 1 ? raw.slice(from, raw.indexOf(PROOFGIT_CODEX_BLOCK.end, from)) : null;
    const failure =
      block === null
        ? "its ProofGit block markers are unmatched or repeated; delete the stray lines, then rerun `bnl-harness connect --codex`"
        : /^\s*(bearer_token_env_var|http_headers|env_http_headers)\s*=/m.test(block) || hasTokenShape(block) || /authorization/i.test(block)
          ? "its managed ProofGit block carries a credential, which this CLI never writes there; rerun `bnl-harness connect --codex`"
          : null;
    codexEntries.push(failure === null
      ? { name: PROOFGIT_SERVER, where: input.paths.codexConfig, state: "tokenless" }
      : { name: PROOFGIT_SERVER, where: input.paths.codexConfig, state: "broken", failure });
  } else {
    const table = codexServers(codexRaw).find((s) => s.name === PROOFGIT_SERVER);
    if (table) {
      const where = `${input.paths.codexConfig}, outside the managed block`;
      codexEntries.push(!sameMcpUrl(table.url, mcpUrl)
        ? { name: PROOFGIT_SERVER, where, state: "broken", failure: `its '${PROOFGIT_SERVER}' table points elsewhere; remove it (codex mcp remove ${PROOFGIT_SERVER}) and rerun \`bnl-harness connect --codex\`` }
        : { name: PROOFGIT_SERVER, where, state: codexCredential(table) ? "token" : "tokenless" });
    }
  }
  codexEntries.push(...at(codexSameUrlEntries(codexRaw, mcpUrl), input.paths.codexConfig));
  const codexVerdict = verdict("Codex", codexEntries, input.codex, " --codex");
  lines.push(["Codex", codexVerdict.line]);

  // Copilot: the user-level entry.
  const copilotEntry = copilotServers?.[PROOFGIT_SERVER];
  const copilotVerdict = verdict(
    "Copilot",
    [
      ...(copilotEntry !== undefined ? [ourEntry(copilotEntry, input.paths.copilotConfig, " --copilot")] : []),
      ...at(sameUrlEntries(copilotServers, mcpUrl), input.paths.copilotConfig),
    ],
    input.copilot,
    " --copilot"
  );
  lines.push(["Copilot", copilotVerdict.line]);
  const configuredAgents = { claude: claudeVerdict.configured, codex: codexVerdict.configured, copilot: copilotVerdict.configured };
  if (manifest?.proofgit && !configuredAgents.claude && !configuredAgents.codex && !configuredAgents.copilot) {
    warnings.push("the manifest names a ProofGit twin, but no agent has ProofGit configured; run `bnl-harness connect`");
  }
  if (copilotEntry !== undefined && !entryCarriesCredential(copilotEntry) && sameMcpUrl((copilotEntry as Record<string, unknown> | null)?.["url"], mcpUrl)) {
    const tools = (copilotEntry as Record<string, unknown> | null)?.["tools"];
    const missing = Array.isArray(tools) ? PROOFGIT_TOOLS.fleet.filter((t) => !tools.includes(t)) : [];
    if (missing.length) warnings.push(`Copilot's '${PROOFGIT_SERVER}' tools list lacks ${missing.join(", ")}; rerun \`bnl-harness connect --copilot\``);
  }

  // Skills, for each agent with ProofGit configured (or asked for): what connect installs for it
  // (agentSkills: the three ProofGit skills, and proofmem-memory where that agent has ProofMEM); for
  // Claude Code an enabled plugin's copy counts.
  if (input.skills) {
    const fromPlugins = pluginShippedSkills(input.paths.claudeConfigDir, PRODUCT_SKILLS);
    const agents: Array<[AgentName, boolean, string, AgentMemory, string]> = [
      ["Claude Code", configuredAgents.claude, input.paths.claudeSkills, agentMemory([...jsonServerList(claude.user), ...jsonServerList(claude.local), ...jsonServerList(repoServers)], input.proofmemUrl), ""],
      ["Codex", configuredAgents.codex || input.codex, input.paths.codexSkills, agentMemory(codexServers(codexRaw), input.proofmemUrl), " --codex"],
      ["Copilot", configuredAgents.copilot || input.copilot, input.paths.copilotSkills, agentMemory(jsonServerList(copilotServers), input.proofmemUrl), " --copilot"],
    ];
    const summary: string[] = [];
    for (const [agent, on, dir, memory, flag] of agents) {
      if (!on) continue;
      const shipped = agent === "Claude Code" ? fromPlugins : new Map<string, string>();
      const { skills: wanted } = agentSkills(memory, null);
      const missing: string[] = [];
      for (const skill of wanted) {
        const ours = isOwnedSkillFolder(join(dir, skill));
        if (ours && shipped.has(skill)) {
          warnings.push(`${agent} has '${skill}' twice: ${join(dir, skill)} and the plugin ${shipped.get(skill)}; delete the folder`);
        } else if (!ours && !shipped.has(skill)) {
          missing.push(skill);
        }
      }
      if (missing.length) warnings.push(`${agent} skills not installed in ${dir}: ${missing.join(", ")} (rerun \`bnl-harness connect${flag}\`)`);
      summary.push(`${agent} ${wanted.length - missing.length} of ${wanted.length}`);
    }
    lines.push(["skills", summary.join("; ") || "none expected (no agent has ProofGit configured)"]);
  }

  // git sign-in: present for a host, and never with an empty scope.
  const origins = [pg.https ? pg.origin : null, manifest?.forge ? `https://${manifest.forge.host}` : null]
    .filter((o): o is string => o !== null)
    .filter((o, i, all) => all.indexOf(o) === i);
  const configured: string[] = [];
  for (const origin of origins) {
    const status = gitAuthStatus(origin, input.git, found ?? undefined);
    if (status.state === "absent") continue;
    configured.push(origin.replace(/^https:\/\//, ""));
    failures.push(...status.problems);
    warnings.push(...status.warnings);
  }
  if (!configured.length) {
    lines.push(["git sign-in", "not set up (optional: bnl-harness connect --git-auth)"]);
  } else {
    lines.push(["git sign-in", failures.some((f) => f.startsWith("git sign-in")) ? "FAIL" : `ok: ${configured.join(", ")}`]);
  }

  // Gitea's CLI, for the proofgit-workflow skill: information only, whatever it says.
  if (input.gt) lines.push(["gt", gtLine(input.gt)]);

  return { lines, failures, warnings };
}
