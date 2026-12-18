#!/usr/bin/env node
/**
 * bnl-harness — point this machine at ProofMEM in one command.
 *
 *     npx @bluenotelogic/harness init
 *
 * THE PROBLEM THIS SOLVES: configuring a machine used to mean pasting a bearer token by
 * hand into `.mcp.json`, `~/.claude.json`, `~/.codex/config.toml` and a VS Code roaming
 * profile — and rotating anything meant editing every one of them again.
 *
 * THE IMPORTANT PART — the `.mcp.json` this writes carries NO TOKEN:
 *
 *     { "mcpServers": { "proofmem": { "type": "http", "url": "https://proofmem.com/mcp" } } }
 *
 * OAuth-capable hosts (Claude Code, VS Code) discover auth from the endpoint's 401 +
 * WWW-Authenticate, run the browser flow against Blue Note ID, and store their own
 * credentials. Nothing secret is written into a repo file, so the file is safe to commit
 * and there is nothing to rotate.
 *
 * Codex signs in with OAuth too (`codex mcp login proofmem`), so `--codex` writes a tokenless
 * block. Hook subprocesses cannot sign in, so token minting stays explicit: `--mint-token` writes
 * a token to `~/.codex/.env` only, and the memory hooks (`--hooks`, `--antigravity`) share one
 * owner-only hook key, `~/.proofmem/hook-token` (hookkey.ts).
 */

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  discover,
  registerClient,
  authorizeViaBrowser,
  authorizeViaDevice,
  revokeRefreshToken,
  AccessDeniedError,
  type TokenResponse,
} from "./oauth.js";
import {
  tenantTokenForSignIn,
  fetchBundle,
  SubscriptionRequiredError,
  IdentityIncompleteError,
  MintNotAllowedError,
  type HarnessBundle,
} from "./bundle.js";
import {
  CODEX_APPROVED_TOOLS,
  planCredentialFile,
  planMcpJson,
  planCodexConfig,
  planEnvVar,
  legacyEnvVarsPresent,
  planRoutingFile,
  assertNoSecret,
  oneLine,
  redactTokenShapes,
  readIfExists,
  isNoop,
  apply,
  type FileChange,
} from "./writers.js";
import {
  assertAntigravityInstallTarget,
  antigravityConfigHome,
  antigravityInstallPaths,
  antigravityPluginInstalled,
  planAntigravityInstall,
} from "./antigravity.js";
import {
  HOOK_KEY_SHAPE,
  hookKeyExpiresAt,
  hookKeyExpiry,
  hookKeyMeta,
  hookKeyMetaPath,
  hookKeyLabel,
  harnessConsoleUrl,
  hookKeyPath,
  keysConsoleUrl,
  liveHookKeyStatus,
  memoryApiUrlFor,
} from "./hookkey.js";
import {
  assertSkillsInstallTarget,
  isOwnedSkillFolder,
  planSkillsInstall,
  PRODUCT_SKILLS,
  PROOFGIT_SKILLS,
  renderProductSkills,
  SKILL_VARIANTS,
  type SkillVariant,
} from "./skills.js";
import {
  assertCopilotHooksTarget,
  copilotEgressStatus,
  copilotHome,
  copilotHooksStatus,
  copilotInstructionsStatus,
  copilotMemoryAdvice,
  copilotOtherHooksWarnings,
  copilotToolsWarnings,
  isCopilotEgressSkipped,
  isOwnedCopilotHooks,
  copilotPaths,
  copilotRepoWarnings,
  planCopilotHooks,
  planCopilotInstall,
  vscodeSettingsWarnings,
} from "./copilot.js";
import { doorVerdict, invalidDoorFailure } from "./hooks.js";
import {
  applyBackstop,
  assertBackstopTarget,
  backstopInstalled,
  backstopPaths,
  backstopStatus,
  gitRunner,
  isBackstopSkipped,
  planBackstop,
  type BackstopOutcome,
} from "./backstop.js";
import {
  assertCodexHooksTarget,
  codexHomeDir,
  codexHookPaths,
  codexHooksRegistered,
  codexEgressMode,
  codexHooksStatus,
  codexNotActiveVerdict,
  codexSkillsRoot,
  isCodexEgressSkipped,
  planCodexHooks,
} from "./codex.js";
import {
  claudeConfigDir,
  claudeRunnerFor,
  claudeSkillsRoot,
  runnerFor,
  claudeUserConfigPath,
  findClaude,
  pluginShippedSkills,
} from "./claude.js";
import {
  applyClaudeGuard,
  assertClaudeGuardTarget,
  claudeGuardPaths,
  claudeGuardStatus,
  claudeRunsOwnGuard,
  CLAUDE_GUARD_ID,
  isClaudeGuardSkipped,
  planClaudeGuard,
  type ClaudeGuardOutcome,
  type GuardMatchers,
} from "./claudeguard.js";
import { applyClaude, applyGitAuth, planConnect, repoDoctor, type ConnectPaths, type ConnectPlan } from "./connect.js";
import { GIT_AUTH_SCOPE } from "./gitauth.js";
import { gtLine, gtStatus, type GtStatus } from "./gt.js";
import { MANIFEST_RELATIVE, findRepoRoot, isMemorySlug, isOwnerName } from "./manifest.js";
import { cloneArgs, parseCloneSource, readRemotes, runGit } from "./remotes.js";
import {
  egressAllowlistPath,
  egressMissingMode,
  egressStatus,
  loadGuard,
  planEgressAllowlist,
  readEgressPlan,
  type EgressPlan,
} from "./egress.js";
import { iocFeedReport } from "./iocfeed.js";
import {
  applyClaudeMemory,
  assertClaudeMemoryTarget,
  claudeMemoryInstalled,
  claudeMemoryPaths,
  claudeMemoryStatus,
  CLAUDE_MEMORY_ID,
  planClaudeMemory,
} from "./claudememory.js";
import { parseIocFeedOption, planIocFeedSetting, type IocFeedChoice } from "./iocsetting.js";
import { firstLinkInRepo, repoLinkRefusal, samePath } from "./repopaths.js";
import { confirmAllowlistAddition } from "./terminal.js";
import { runReview } from "./review.js";
import { enrolCompany, leaveCompany, statusLines, syncCompany, type TrustGuardApi } from "./company.js";
import {
  DEFAULT_PROOFGIT_URL,
  foldChanges,
  planProofgitInstall,
  plannedContent,
  proofgitMcpUrl,
  proofgitStatus,
} from "./proofgit.js";
import { PROOFGIT_SERVER } from "./tools.js";
import { CLAUDE_KEY_HELPER, keyOnlyClaudeEntry, keyOnlyServer, keyOnlySignInMessage, mcpKeyPath, pathInside } from "./keyonly.js";

const DEFAULT_BASE_URL = "https://proofmem.com";
const DEFAULT_CLIENT_ID = "proofmem-mcp";
/**
 * `blue_note_identity`, NOT `email`. The two are easy to confuse and the failure is silent
 * until the very last step:
 *
 * The `proofmem-mcp` provider has exactly four scope mappings attached — openid, profile,
 * offline_access and blue_note_identity. The stock `email` mapping is deliberately NOT among
 * them, and Authentik ignores a scope it has no mapping for rather than refusing it. So asking
 * for `email` succeeded all the way through consent and the code exchange, then produced a
 * userinfo document with no `email_verified`, which `/api/oidc_exchange.php` rejects as
 * "A verified email is required" — surfaced to the user as a 401 that reads like a bad token.
 *
 * `blue_note_identity` ("Blue Note verified identity") is the mapping that supplies email and
 * email_verified. This matches what the browser login has always requested — see
 * BlueNoteOidc.php:201 in caveau-mem, which is the same identity resolution this trades into.
 */
const DEFAULT_SCOPE = "openid profile blue_note_identity offline_access";
/** Where a Blue Note ID's email address is verified. */
const BLUE_NOTE_ID_URL = "https://id.bluenotelogic.com";
const TOKEN_ENV_VAR = "PROOFMEM_TOKEN";
/**
 * Earlier names for the Codex token. Left in `~/.codex/.env` untouched — BNL staff machines still
 * run tools that read them — and only ever named (never their values) in a notice.
 */
const LEGACY_TOKEN_ENV_VARS = ["BNL_MEMORY_MCP_TOKEN", "CAVEAU_MCP_TOKEN"];
/**
 * Measured 2026-12-11 in VS Code 1.150: Copilot ran the ~/.copilot preToolUse hook for the first terminal
 * command of a session and not for the next three, which ran unchecked. The Copilot CLI runs it every
 * time. So in VS Code the guard is no block, and only the git backstop covers pushes there.
 */
const COPILOT_VSCODE_GAP = "Copilot in VS Code does not run hooks before every tool call (measured in VS Code 1.150)";

interface Options {
  baseUrl: string;
  dir: string;
  dryRun: boolean;
  device: boolean;
  token: string | null;
  mintToken: boolean;
  explicitMintToken: boolean;
  /**
   * The server takes keys only (bundle auth.mcp_auth "bearer", keyonly.ts): set by getBundle(), never
   * by a flag. Every MCP host then needs a minted key, since none can sign in.
   */
  keyOnly: boolean;
  harnessHome: string | null;
  serverName: string | null;
  clientId: string;
  openBrowser: boolean;
  /**
   * Configure Claude Code: the repository's .mcp.json. `init` does that when no agent is named
   * (claudeCodeTarget), so --claude matters only beside --codex or --copilot. doctor: the repo's
   * .mcp.json must be there.
   */
  claude: boolean;
  codex: boolean;
  /** Configure GitHub Copilot (VS Code's Copilot harness and the Copilot CLI) at user level. */
  copilot: boolean;
  copilotHome: string | null;
  /** Install the memory hooks for the agent targets in this run (Copilot), with the shared hook key. */
  hooks: boolean;
  /** Install the product skills with each agent target (off with --no-skills). */
  skills: boolean;
  antigravity: boolean;
  antigravityHome: string | null;
  verifyGate: boolean;
  timeoutMs: number | null;
  /** `init --proofgit` (and the `proofgit` command): also write the tokenless ProofGit server. */
  proofgit: boolean;
  /** The ProofGit instance to sign in to. */
  proofgitUrl: string;
  /** `skills` only: the sub-command (`render`). */
  subcommand: string | null;
  /** `skills render`: which tool names to render (proofmem | operator | neutral). */
  variant: SkillVariant | null;
  /** `skills render`: the folder the rendered skills are written into. */
  out: string | null;
  /** True when --dir was given (connect --clone then clones into it). */
  dirGiven: boolean;
  /** connect: the ProofGit twin, `Owner/name` exactly as ProofGit spells it. */
  proofgitRepo: string | null;
  /** connect: the memory slug to pin in the manifest. */
  memoryRepo: string | null;
  /** connect: clone this first: the repository's full clone URL, from its own forge. */
  clone: string | null;
  /** connect: set up Git Credential Manager's browser sign-in for the ProofGit and forge hosts. */
  gitAuth: boolean;
  /** connect: Claude Code's entry goes into <dir>/.mcp.json instead of user scope. */
  project: boolean;
  /** connect: replace a same-address server under another name, where this CLI owns the file. */
  replaceExisting: boolean;
  /** connect: take the manifest's forge from the current push remote. */
  refresh: boolean;
  /** doctor --repo: check one connected repository. */
  repo: boolean;
  /** doctor --live: also ask ProofMEM whether the hook key still works (the doctor's one network call). */
  live: boolean;
  /** init: add this repository's remotes to the egress allowlist (egress.ts); it only adds. */
  egressAllowlist: boolean;
  /** init: install the egress guard in Claude Code, as a local plugin (claudeguard.ts). */
  egressGuard: boolean;
  /** init: enrol this machine in a company trust list with this one-time code (company.ts). */
  company: string | null;
  /** init: the global git pre-push backstop through core.hooksPath (backstop.ts). */
  gitBackstop: boolean;
  /** init: where the egress guard fetches its IOC feed (iocsetting.ts); null when --ioc-feed was not given. */
  iocFeed: IocFeedChoice | null;
  /** egress review: how many days of guard logs to read (1-365). */
  days: number | null;
  /** egress review: add the suggested lines, after a person types "yes" in a terminal. */
  apply: boolean;
  /** egress review: print the review as JSON. */
  json: boolean;
}

/**
 * `--timeout`, in seconds. Refused rather than coerced: a typo'd `--timeout abc` silently
 * becoming NaN — and therefore an instant timeout — would be a second, quieter version of the
 * exact failure this flag exists to fix.
 */
function parseDays(raw: string): number {
  const days = Number(raw);
  if (!Number.isInteger(days) || days < 1 || days > 365) fail(`--days wants a whole number of days between 1 and 365, got: ${raw}`);
  return days;
}

function parseTimeout(raw: string): number {
  const sec = Number(raw);
  if (!Number.isInteger(sec) || sec < 30 || sec > 3600) {
    fail(`--timeout wants whole seconds between 30 and 3600, got: ${raw}`);
  }
  return sec * 1000;
}

function parseVariant(raw: string): SkillVariant {
  if (!(SKILL_VARIANTS as readonly string[]).includes(raw)) {
    fail(`--variant wants one of ${SKILL_VARIANTS.join(", ")}, got: ${raw}`);
  }
  return raw as SkillVariant;
}

/**
 * `--proofgit-url`: an https base URL, or http on a loopback address (a forge on this machine).
 * The agents send their ProofGit credential there, so plain http to anywhere else is refused.
 * The URL is written into .mcp.json, which is meant to be safe to commit, so a user:password@ part
 * is refused too (as oauth.ts's assertSafeEndpoint does) -- and no message ever repeats it.
 */
function parseProofgitUrl(raw: string): string {
  const shown = raw.replace(/\/\/[^/?#]*@/, "//***@");
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    fail(`--proofgit-url wants a URL such as ${DEFAULT_PROOFGIT_URL}, got: ${shown}`);
  }
  if (url.username || url.password) {
    fail("--proofgit-url must not carry a user name or password (user:password@host); each agent signs in itself.");
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    fail(`--proofgit-url must be https (http only for localhost), got: ${shown}`);
  }
  if (url.search || url.hash) fail(`--proofgit-url takes the base URL only, without ?query or #fragment: ${shown}`);
  return url.toString().replace(/\/+$/, "");
}

/**
 * `--proofgit-repo Owner/name`: stored exactly as given, because the harness's ProofGit allowlist is
 * case-sensitive. One value only, never a URL. The value is not echoed: a pasted URL may carry a token.
 */
function parseProofgitRepo(raw: string): string {
  if (!isOwnerName(raw)) {
    fail(
      "--proofgit-repo wants one Owner/name exactly as ProofGit spells it (for example BNL/caveau-mem): " +
        "letters, digits, . _ -, no URL, list or wildcard"
    );
  }
  return raw;
}

/** `--memory-repo <slug>`: a slug every memory reader accepts. Not echoed either. */
function parseMemoryRepo(raw: string): string {
  if (!isMemorySlug(raw)) {
    fail("--memory-repo wants a slug of lower-case letters, digits and hyphens (up to 64 characters)");
  }
  return raw;
}

function parseArgs(argv: string[]): { command: string; opts: Options } {
  const opts: Options = {
    baseUrl: DEFAULT_BASE_URL,
    dir: process.cwd(),
    dryRun: false,
    device: false,
    token: null,
    mintToken: false,
    explicitMintToken: false,
    keyOnly: false,
    harnessHome: null,
    serverName: null,
    clientId: DEFAULT_CLIENT_ID,
    openBrowser: true,
    claude: false,
    codex: false,
    copilot: false,
    copilotHome: null,
    hooks: false,
    skills: true,
    antigravity: false,
    antigravityHome: null,
    verifyGate: false,
    timeoutMs: null,
    proofgit: false,
    proofgitUrl: DEFAULT_PROOFGIT_URL,
    subcommand: null,
    variant: null,
    out: null,
    dirGiven: false,
    proofgitRepo: null,
    memoryRepo: null,
    clone: null,
    gitAuth: false,
    project: false,
    replaceExisting: false,
    refresh: false,
    repo: false,
    live: false,
    egressAllowlist: false,
    egressGuard: false,
    company: null,
    gitBackstop: false,
    iocFeed: null,
    days: null,
    apply: false,
    json: false,
  };
  let command = "init";
  const rest = [...argv];

  if (rest[0] && !rest[0].startsWith("-")) command = rest.shift() as string;

  while (rest.length) {
    const arg = rest.shift() as string;
    if ((command === "skills" || command === "egress") && opts.subcommand === null && !arg.startsWith("-")) {
      opts.subcommand = arg;
      continue;
    }
    const next = () => {
      const v = rest.shift();
      if (v === undefined) fail(`${arg} needs a value`);
      return v as string;
    };
    switch (arg) {
      case "--url": opts.baseUrl = next().replace(/\/$/, ""); break;
      case "--dir": opts.dir = resolve(next()); opts.dirGiven = true; break;
      case "--dry-run": opts.dryRun = true; break;
      case "--device": opts.device = true; break;
      case "--token": opts.token = next(); break;
      case "--mint-token": opts.mintToken = true; opts.explicitMintToken = true; break;
      case "--claude": opts.claude = true; break;
      case "--codex": opts.codex = true; break;
      case "--copilot": opts.copilot = true; break;
      case "--copilot-home": opts.copilotHome = resolve(next()); break;
      case "--hooks": opts.hooks = true; opts.mintToken = true; break;
      case "--no-skills": opts.skills = false; break;
      case "--antigravity": opts.antigravity = true; opts.mintToken = true; break;
      case "--antigravity-home": opts.antigravityHome = resolve(next()); break;
      case "--verify-gate": opts.verifyGate = true; break;
      case "--harness-home": opts.harnessHome = resolve(next()); break;
      case "--server-name": opts.serverName = next(); break;
      case "--client-id": opts.clientId = next(); break;
      case "--no-browser": opts.openBrowser = false; break;
      case "--timeout": opts.timeoutMs = parseTimeout(next()); break;
      case "--proofgit": opts.proofgit = true; break;
      case "--proofgit-url": opts.proofgitUrl = parseProofgitUrl(next()); break;
      case "--variant": opts.variant = parseVariant(next()); break;
      case "--out": opts.out = resolve(next()); break;
      case "--proofgit-repo": opts.proofgitRepo = parseProofgitRepo(next()); break;
      case "--memory-repo": opts.memoryRepo = parseMemoryRepo(next()); break;
      case "--clone": opts.clone = next(); break;
      case "--git-auth": opts.gitAuth = true; break;
      case "--project": opts.project = true; break;
      case "--replace-existing": opts.replaceExisting = true; break;
      case "--refresh": opts.refresh = true; break;
      case "--repo": opts.repo = true; break;
      case "--live": opts.live = true; break;
      case "--egress-allowlist": opts.egressAllowlist = true; break;
      case "--egress-guard": opts.egressGuard = true; break;
      case "--company": opts.company = next(); break;
      case "--git-backstop": opts.gitBackstop = true; break;
      case "--ioc-feed": opts.iocFeed = parseIocFeedArg(next()); break;
      case "--days": opts.days = parseDays(next()); break;
      case "--apply": opts.apply = true; break;
      case "--json": opts.json = true; break;
      case "-h": case "--help": command = "help"; break;
      case "-v": case "--version": command = "version"; break;
      default: fail(`unknown argument: ${arg}\nRun \`bnl-harness --help\`.`);
    }
  }
  return { command, opts };
}

const HELP = `
bnl-harness — configure this machine for ProofMEM

  npx @bluenotelogic/harness init [options]
  npx @bluenotelogic/harness proofgit [--codex] [--copilot] [--dir <path>] [--proofgit-url <base>]
  npx @bluenotelogic/harness connect [--proofgit-repo <Owner/name>] [--clone <url>]
                                     [--git-auth] [--codex] [--copilot] [--project] [--dir <path>]
  npx @bluenotelogic/harness doctor [options]
  npx @bluenotelogic/harness doctor --repo [--dir <path>]
  npx @bluenotelogic/harness skills render --variant <proofmem|operator|neutral> --out <dir>
  npx @bluenotelogic/harness egress review [--days <n>] [--json] [--apply]
  npx @bluenotelogic/harness egress status | egress sync | egress leave

  init and proofgit configure Claude Code (this repo's .mcp.json) when you name no agent. --codex,
  --copilot and (for init) --antigravity alone write only user-level files and need no repository;
  add --claude to configure Claude Code in this repo too.

  proofgit writes only the tokenless ProofGit server ('${PROOFGIT_SERVER}': this repo's .mcp.json for
  Claude Code, and Codex's and Copilot's user-level config when asked) and the three ProofGit skills
  (search, Steward, and workflow, which drives Gitea's gt CLI). It needs no ProofMEM account and
  signs nothing in: each agent signs in to the forge itself on first use.

  connect connects one repository: it writes ${MANIFEST_RELATIVE} (its memory slug, forge repository
  and ProofGit twin; commit it), adds the tokenless '${PROOFGIT_SERVER}' server to Claude Code at user
  scope (claude mcp add) and to Codex/Copilot when asked, and installs the skills each agent's own
  configuration calls for (proofmem-memory only where that agent has ProofMEM). It signs
  nothing in and mints nothing. doctor --repo checks the result.

Options
  --url <base>          Server base URL (default ${DEFAULT_BASE_URL})
  --dir <path>          Repo to configure (default: the current directory). To write its
                        .mcp.json without --dir, it must be inside a git repository and not your
                        home folder
  --dry-run             Show every file that would change; write nothing and mint no
                        long-lived token (signing in still creates one 1-hour session key)
  --device              Device-code login, for headless boxes and SSH sessions
  --token <token>       Use an existing cmem_ token instead of logging in (CI)
  --mint-token          Also mint a token into ~/.codex/.env, for hosts and CI that cannot
                        do OAuth (with --codex, Codex then reads it instead of signing in).
                        Needs --token <console Harness connect key>: a sign-in mints only the
                        memory hooks' key
  --claude              Configure Claude Code: a tokenless server in this repo's .mcp.json. init
                        and proofgit do this when no agent is named; beside --codex, --copilot or
                        --antigravity, it adds Claude Code back. doctor: the repo's .mcp.json
                        must be there
  --codex               Configure Codex (user level); it signs in with OAuth (codex mcp login)
  --copilot             Configure GitHub Copilot (VS Code and the Copilot CLI) at user level:
                        a tokenless server in ~/.copilot/mcp-config.json; it signs in with OAuth
  --copilot-home <dir>  Override the Copilot config home (default $COPILOT_HOME or ~/.copilot)
  --hooks               With --copilot or --codex: also install the ProofMEM memory hooks, which
                        read memory at session start and on each prompt and write nothing. They
                        use one 90-day hook key, minted into ~/.proofmem/hook-token (owner-only)
                        and shared by every hook target. With --codex it also installs the egress
                        guard, which checks every shell command and patch before Codex runs it;
                        with --copilot, every shell command, file edit, web fetch and MCP call in
                        the Copilot CLI (Copilot in VS Code skips it: add --git-backstop).
                        Codex asks you to approve them once
  --no-skills          Do not install the ProofMEM/ProofGit skills with --codex/--copilot
                        (~/.agents/skills for Codex, ~/.copilot/skills for Copilot), nor, with
                        connect, for Claude Code (~/.claude/skills)
  --antigravity         Install the ProofMEM Antigravity plugin, at user level (mints the same
                        hook key)
  --antigravity-home    Override Antigravity config home (default ~/.gemini/config)
  --verify-gate         Antigravity: run the open project's own build/test/lint when the
                        agent stops (off by default: it runs that project's code)
  --egress-allowlist    init: add this repository's remotes (host/owner) to the egress allowlist,
                        ~/.claude/security/egress-allowlist.json, which the egress guard reads in
                        every agent. It only adds entries; without the flag, init says what it would
                        add. Until that file exists the guard refuses known exfiltration domains and
                        lets pushes to existing remotes through; once it exists, every remote not on
                        it is refused, in every repository on this machine
  --egress-guard        init: install the egress guard in Claude Code, at user level: a local plugin
                        (proofmem-guard) in ~/.proofmem/claude-plugins, which Claude Code then
                        registers and enables (claude plugin marketplace add / install). It checks
                        every shell command, file edit and outbound tool call. Left out when Claude
                        Code's settings.json already runs an egress guard. Codex gets the guard with
                        --codex --hooks, and Antigravity with its plugin
  --git-backstop        init: check every git push on this machine, from any tool or terminal: a
                        pre-push hook in ~/.proofmem/git-backstop/hooks, set as git's global
                        core.hooksPath (pass-through hooks keep each repository's own hooks
                        running). With no allowlist only known exfiltration domains are refused.
                        Refused when the global core.hooksPath is already something else
  --ioc-feed <on|off|URL>
                        init: where the egress guard fetches its signed IOC feed (new campaign
                        domains): on (proofmem.com, about once a day), off, or the https URL of a
                        mirror, whose feed must still be signed by Blue Note Logic. Written to
                        ioc-feed.config.json beside the egress allowlist. Without it, an install
                        against a server other than proofmem.com that adds a guard sets it off
                        (only when there is no setting yet). An agent may not run init with it
  --harness-home <dir>  Also materialize hosted routing into <dir>/state/routing/
  egress review         What the egress guard asked about or refused on this machine, ranked, with
                        the allowlist lines that would let it through. Reads only this machine's
                        guard logs; sends nothing. --days <n> (default 30), --json. --apply adds the
                        suggested lines after you read them and type "yes" in your own terminal;
                        it only adds. Never suggested: campaign domains, paste/tunnel services
  --company <code>      init --egress-guard: enrol this machine in your company's trust list (caveauAI
                        Trust Center), with a one-time code an owner or admin makes on the Trust Center
                        page. Shows the company, what its list trusts and blocks, and what the machine
                        reports (a record per ask or refusal: time, agent, decision, host names; no
                        text), then asks you to type "yes" in your own terminal; the code is spent only
                        then. --dry-run shows the same without enrolling
  egress status         Whether this machine is enrolled in a company trust list, and what is in force
  egress sync           Fetch the company trust list now (the guard also does it every 15 minutes)
  egress leave          Stop following the company trust list on this machine (removes the enrolment
                        and the saved list; the guard asks as before)
  --proofgit            init: also write the tokenless ProofGit server (what \`proofgit\` writes).
                        doctor: check it; --codex/--copilot then say which agents must have it
  --proofgit-url <base> ProofGit to sign in to (default ${DEFAULT_PROOFGIT_URL})
  --proofgit-repo <Owner/name>
                        connect: the repository's ProofGit twin, exactly as ProofGit spells it
                        (case matters); never guessed
  --memory-repo <slug>  connect: the memory slug to record (default: the one the hooks use today)
  --clone <url>         connect: clone first, into --dir (default ./<name>): the repository's full clone
                        URL from its own forge (ssh:// or https://). A URL carrying a credential is refused
  --git-auth            connect: set up browser sign-in for git over HTTPS (Git Credential Manager)
                        for the ProofGit and forge hosts, with the scope ${GIT_AUTH_SCOPE}
  --project             connect: give Claude Code the server in <dir>/.mcp.json instead of at user scope
  --refresh             connect: take the manifest's forge from the current push remote (every other
                        recorded value is kept; only the flags that name one change it)
  --replace-existing    connect: swap a ProofGit server found under another name for the tokenless one,
                        in the files this CLI writes; for Claude Code and Codex, print the remove command
  --live                doctor: also ask ProofMEM whether the memory hooks' key still works (GET
                        token_info.php at the hooks' own https address; the key is never printed).
                        Without it the doctor makes no network call
  --repo                doctor: check one connected repository (manifest, memory slug and its source,
                        tokenless MCP entries, duplicates, git sign-in). Every doctor, and connect,
                        also says whether Gitea's gt is on PATH, as information only
  --server-name <name>  Override the MCP server key written into .mcp.json
  --client-id <id>      OAuth client_id (default ${DEFAULT_CLIENT_ID})
  --no-browser          Print the login URL instead of opening a browser
  --timeout <seconds>   How long to wait for you to sign in (default 300, max 3600).
                        With --device the server's own device-code lifetime still wins.
  --variant <name>      skills render: proofmem (customer machines), operator (BNL's
                        operator plane) or neutral (names both backends). connect: that form for
                        every agent's skills, instead of the one its memory servers call for
  --out <dir>           skills render: folder to write <skill>/SKILL.md into
  -h, --help            This text
  -v, --version         Version

By default nothing secret is written: OAuth-capable hosts keep their own credentials. Every MCP
config stays tokenless; only the memory hooks (--hooks, --antigravity) use a key, the one
owner-only hook key they all share.
`;

async function main(): Promise<void> {
  const { command, opts } = parseArgs(process.argv.slice(2));

  if (command === "help") { console.log(HELP.trim()); return; }
  if (command === "version") { console.log(await version()); return; }
  if (command !== "connect") {
    for (const [key, flag] of CONNECT_ONLY_FLAGS) {
      if (opts[key]) fail(`${flag} is for \`connect\`.\nRun \`bnl-harness --help\`.`);
    }
  }
  if ((opts.days !== null || opts.apply || opts.json) && command !== "egress") {
    fail("--days, --json and --apply are for `egress review`.");
  }
  if (opts.repo && command !== "doctor") fail("--repo is for `doctor` (doctor --repo checks a connected repository).");
  if (opts.egressAllowlist && command !== "init") {
    fail("--egress-allowlist is for `init`: it adds the repository's remotes to the egress allowlist.");
  }
  if (opts.company !== null && (command !== "init" || !opts.egressGuard)) {
    fail("--company is for `init --egress-guard`: it enrols this machine in your company's trust list, which the egress guard applies.");
  }
  if (opts.egressGuard && command !== "init") {
    fail("--egress-guard is for `init`: it installs the egress guard in Claude Code. `doctor` checks it once it is there.");
  }
  if (opts.gitBackstop && command !== "init") {
    fail("--git-backstop is for `init`: it installs the git push backstop. `doctor` checks it once it is there.");
  }
  if (opts.iocFeed && command !== "init") {
    fail("--ioc-feed is for `init`: it sets where the egress guard fetches its IOC feed. `doctor` shows the setting.");
  }
  if (opts.live && (command !== "doctor" || opts.repo)) {
    fail("--live is for `doctor` (without --repo): it asks ProofMEM whether the memory hooks' key still works.");
  }
  if (opts.claude && (opts.repo || !["init", "proofgit", "doctor"].includes(command))) {
    fail(
      "--claude is for `init`, `proofgit` and `doctor`: `connect` adds Claude Code's server at user scope " +
        "(or in .mcp.json with --project), and `doctor --repo` checks Claude Code whenever it has ProofGit set up."
    );
  }
  if (command === "doctor") { await runDoctor(opts); return; }
  if (command === "skills") { runSkills(opts); return; }
  if (command === "proofgit") { runProofgit(opts); return; }
  if (command === "connect") { runConnect(opts); return; }
  if (command === "egress") {
    if (opts.subcommand === "status" || opts.subcommand === "sync" || opts.subcommand === "leave") {
      if (opts.days !== null || opts.apply || opts.json) fail("--days, --json and --apply are for `egress review`.");
      const trust = (await loadGuard()) as unknown as TrustGuardApi;
      if (opts.subcommand === "status") {
        for (const line of statusLines(egressAllowlistPath(), trust)) console.log(line);
        return;
      }
      if (opts.subcommand === "leave") {
        process.exitCode = leaveCompany(egressAllowlistPath(), trust);
        return;
      }
      process.exitCode = await syncCompany(egressAllowlistPath(), join(homedir(), ".claude", "state"), trust);
      return;
    }
    if (opts.subcommand !== "review") fail(`unknown egress command: ${opts.subcommand ?? "(none)"}\nRun \`bnl-harness egress review\`, \`egress status\`, \`egress sync\` or \`egress leave\`.`);
    const { code } = await runReview({ days: opts.days ?? 30, apply: opts.apply, json: opts.json }, await loadGuard());
    process.exitCode = code;
    return;
  }
  if (command !== "init") fail(`unknown command: ${command}\nRun \`bnl-harness --help\`.`);

  if (opts.antigravity && !opts.harnessHome) {
    const fromEnv = process.env["HARNESS_HOME"];
    if (fromEnv) opts.harnessHome = resolve(fromEnv);
  }
  if (opts.antigravity && !opts.harnessHome) {
    fail(
      "--antigravity requires --harness-home <caveau-harness-v2> (or HARNESS_HOME).\n" +
        "The Antigravity hooks need a Caveau Harness v2 checkout, set up with our team in a guided Caveau Harness session; contact ProofMEM to book one."
    );
  }
  if (opts.harnessHome) assertHarnessV2(opts.harnessHome);
  if (opts.antigravity) {
    assertAntigravityInstallTarget(antigravityConfigHome(opts.antigravityHome));
  }
  // --hooks mints a key, so it must have a target to give it to.
  if (opts.hooks && !opts.copilot && !opts.codex && !opts.claude) {
    fail("--hooks installs the memory hooks for --claude, --codex and --copilot; add at least one of them.");
  }
  // A Blue Note ID sign-in may mint one key, the memory hooks' (ProofMEM, 2026-11-28). --mint-token's
  // Codex token is a key of its own, so it needs the console's Harness connect key, given with --token.
  // Refused here, before anyone signs in and before any request.
  if (opts.explicitMintToken && !opts.token) {
    fail(
      "--mint-token needs a console Harness connect key: a Blue Note ID sign-in may mint only one key,\n" +
        "the memory hooks' hook key, so it cannot mint a Codex token as well. Get a key that may mint: open\n" +
        `the ProofMEM console's Harness page, ${harnessConsoleUrl(opts.baseUrl)}, and choose Mint harness token.\n` +
        "Then run this command again with --token <that key> --mint-token. Nothing was written, and nobody was signed in."
    );
  }
  // Someone else's same-named skill folder or hooks file, or a hook path a shell would read,
  // refuses the install before anyone signs in.
  try {
    if (opts.copilot && opts.skills) assertSkillsInstallTarget(copilotPaths(copilotHome(opts.copilotHome)).skills);
    if (opts.copilot && opts.hooks) assertCopilotHooksTarget(copilotHome(opts.copilotHome));
    if (opts.codex && opts.hooks) assertCodexHooksTarget(codexHomeDir());
    if (opts.claude && opts.hooks) assertClaudeMemoryTarget();
    if (opts.codex && opts.skills) assertSkillsInstallTarget(codexSkillsRoot());
    if (opts.egressGuard && !claudeRunsOwnGuard()) assertClaudeGuardTarget();
    if (opts.gitBackstop) assertBackstopTarget(gitRunner());
  } catch (e) {
    fail((e as Error).message);
  }
  // --proofgit adds a server under its own key; renaming the ProofMEM one onto it would make two
  // servers share one key, and the second would silently replace the first.
  if (opts.proofgit && opts.serverName === PROOFGIT_SERVER) {
    fail(`--server-name ${PROOFGIT_SERVER} is the ProofGit server's key; choose another name for ProofMEM.`);
  }
  // Only Claude Code's target is a repository file; Codex and Copilot alone need no repository.
  if (claudeCodeTarget(opts)) {
    refuseUnchosenFolder(opts, "init");
    // The repo's .mcp.json is the repository's own path: never written through a link (repopaths.ts).
    refuseRepoLinks(opts.dir, [".mcp.json"]);
  }

  // The egress guard's allowlist, read before anyone signs in: a file that cannot be read, or a
  // remote on a known exfiltration domain, is reported before anything else happens.
  let egress: EgressPlan | null = null;
  let guard: GuardMatchers | null = null;
  if (egressGuardTarget(opts) || opts.egressAllowlist) {
    const file = egressAllowlistPath();
    const { remotes } = readRemotes(opts.dir);
    const api = await loadGuard();
    guard = api as unknown as GuardMatchers;
    egress = readEgressPlan(remotes, api, file, readIfExists(file));
    for (const hit of egress.proposal?.ioc ?? []) {
      console.error(
        `\nWARNING: remote "${hit.remote}" in ${opts.dir} points at ${hit.host}, a known exfiltration domain ` +
          "(a fake \"project backup\" campaign aimed at AI coding agents). Nothing was added for it. If you did " +
          `not add it yourself, remove it: git -C "${opts.dir}" remote remove ${hit.remote}\n`
      );
    }
    if (opts.egressAllowlist) {
      if (egress.error) fail(`--egress-allowlist: ${egress.error}`);
      if (!remotes.length) {
        fail(`--egress-allowlist: ${opts.dir} has no git remotes to add. Run it in the repository you push from, or pass --dir.`);
      }
      // Widening where agents may send code is a person's decision, typed in a terminal (terminal.ts).
      const add = egress.proposal?.add ?? [];
      if (add.length && !opts.dryRun) {
        const refusal = await confirmAllowlistAddition(add, egress.file, "the same command with --dry-run");
        if (refusal) fail(refusal);
      }
    }
  }

  // A company trust list: a person confirms it in a terminal before the one-time code is spent (company.ts).
  if (opts.company !== null) {
    const refusal = await enrolCompany({
      code: opts.company,
      allowlistPath: egressAllowlistPath(),
      guard: (await loadGuard()) as unknown as TrustGuardApi,
      agents: ["claude", ...(opts.codex ? ["codex"] : []), ...(opts.copilot ? ["copilot"] : []), ...(opts.antigravity ? ["antigravity"] : [])],
      dryRun: opts.dryRun,
    });
    if (refusal) fail(refusal);
  }

  // The egress guard (Claude Code) and the git backstop need nothing from ProofMEM: no sign-in, no account.
  if (isEgressOnlyRun(opts)) {
    runEgressOnly(opts, egress, guard);
    return;
  }

  let bundle: InstallBundle;
  try {
    bundle = await getBundle(opts);
  } catch (e) {
    // getBundle() has already ended the sign-in's refresh grant on its way out.
    if (e instanceof MintNotAllowedError) fail(mintNotAllowedMessage(opts, e));
    throw e;
  }
  const changes = planAll(bundle, opts, egress, guard);

  report(changes, opts, bundle);
  for (const c of changes) assertNoSecret2(c, opts);
  apply(changes, opts.dryRun);

  if (!opts.dryRun) {
    // Claude Code registers and enables the plugin itself; this CLI never writes its config.
    let claudeGuard: ClaudeGuardOutcome | null = null;
    if (opts.egressGuard && !isClaudeGuardSkipped(changes)) {
      const bin = findClaude();
      claudeGuard = applyClaudeGuard(claudeGuardPaths().root, bin ? claudeRunnerFor(bin) : null);
    }
    // The memory plugin likewise: its files are written, Claude Code enables it.
    let claudeMemory: ClaudeGuardOutcome | null = null;
    if (claudeMemoryPlanned(changes)) {
      const bin = findClaude();
      claudeMemory = applyClaudeMemory(claudeMemoryPaths().root, bin ? claudeRunnerFor(bin) : null);
    }
    // The backstop's files are written; git's global core.hooksPath is pointed at them last.
    const backstop = opts.gitBackstop && !isBackstopSkipped(changes) ? applyBackstop(gitRunner()) : null;
    printNextSteps(bundle, opts, changes, egress, claudeGuard, backstop, claudeMemory);
    if (claudeGuard?.state === "failed" || backstop?.state === "failed" || claudeMemory?.state === "failed") process.exitCode = 1;
  } else {
    if (egress) {
      printEgressSteps(egress, opts, changes);
      console.log("");
    }
    if (claudeCodeNote(opts)) console.log(`  NOTE ${claudeCodeNote(opts)}\n`);
  }
}

/**
 * Whether this run installs the egress guard into an agent. Antigravity's plugin runs it before
 * every command and edit (assets/antigravity-plugin/scripts/antigravity-hook.mjs); with --hooks,
 * Codex runs it before every shell command and patch (codex.ts).
 */
function egressGuardTarget(opts: Options): boolean {
  return opts.antigravity || (opts.codex && opts.hooks) || (opts.copilot && opts.hooks) || opts.egressGuard || opts.gitBackstop;
}

/**
 * The agents this run gives the guard, for the next steps. Claude Code's and Copilot's only when
 * theirs was installed (not left for a hand-installed one).
 */
function egressTargetNames(opts: Options, changes: FileChange[]): string[] {
  return [
    opts.egressGuard && !isClaudeGuardSkipped(changes) && "Claude Code",
    opts.codex && opts.hooks && "Codex",
    opts.copilot && opts.hooks && !isCopilotEgressSkipped(changes) && "Copilot",
    opts.antigravity && "Antigravity",
  ].filter((t): t is string => typeof t === "string");
}

/**
 * The doctor's view of one agent's egress guard: the line it prints, plus a warning when the guard
 * refuses every remote for want of an allowlist, and a failure when the allowlist cannot be read.
 * `label` starts each message, so it counts against that agent's own status line.
 */
function egressDoctor(label: string, fix: string, missingMode: unknown, failures: string[], warnings: string[]): string {
  const file = egressAllowlistPath();
  const status = egressStatus(file, readIfExists(file), missingMode);
  if (status.state === "allowlist") {
    return `allowlist ${file} (${status.entries} git ${status.entries === 1 ? "entry" : "entries"})`;
  }
  if (status.state === "ioc-only") {
    return "IOC-only: no allowlist yet; known exfiltration domains are refused, pushes to existing remotes go through";
  }
  if (status.state === "missing") {
    warnings.push(
      `${label} egress guard has no allowlist at ${file}, so it refuses every git remote and upload; ` +
        `run \`${fix}\` in the repository you push from, or write the file yourself`
    );
    return `no allowlist at ${file}: every git remote and upload is refused`;
  }
  failures.push(`${label} egress allowlist cannot be read: ${status.error}`);
  return "allowlist unreadable: every git remote and upload is refused";
}

/** What became of the Claude Code plugin: enabled, left for a hand-installed guard, or the commands to run. */
function printClaudeGuardSteps(
  changes: FileChange[],
  outcome: ClaudeGuardOutcome | null,
  next: () => string
): void {
  const paths = claudeGuardPaths();
  if (isClaudeGuardSkipped(changes)) {
    console.log("  Claude Code egress guard: your Claude Code settings.json already runs one, so it was left as it");
    console.log("     is and the proofmem-guard plugin was not installed.");
    return;
  }
  if (outcome?.state === "installed") {
    console.log(`  Claude Code egress guard: the proofmem-guard plugin is enabled. Claude Code reads it from ${paths.plugin},`);
    console.log("     so it takes effect in every new session, and after /reload-plugins in one already open.");
    return;
  }
  const commands = [`claude plugin marketplace add "${paths.root}"`, "claude plugin install proofmem-guard@proofmem-local"];
  if (outcome?.state === "failed") {
    console.log(`  WARNING Claude Code did not enable the egress guard plugin: \`${outcome.command}\` failed: ${oneLine(outcome.detail)}`);
    console.log("     Its files are written. Run these two commands yourself, then start a new Claude Code session:");
  } else {
    console.log(`  ${next()} Enable the egress guard in Claude Code (there is no \`claude\` on PATH, so it was not done):`);
  }
  for (const c of commands) console.log(`     ${c}`);
}

/** True when this run wrote (or would write) the Claude Code memory plugin. */
function claudeMemoryPlanned(changes: FileChange[]): boolean {
  const hooks = claudeMemoryPaths().hooks;
  return changes.some((c) => c.path === hooks);
}

/** What became of the Claude Code memory plugin: enabled, or the commands to run. */
function printClaudeMemorySteps(outcome: ClaudeGuardOutcome | null, next: () => string, hookExpiry: string): void {
  const paths = claudeMemoryPaths();
  if (outcome?.state === "installed") {
    console.log(`  Claude Code memory hooks: the proofmem-memory plugin is enabled. Claude Code reads it from ${paths.plugin},`);
    console.log("     so it takes effect in every new session, and after /reload-plugins in one already open.");
  } else {
    if (outcome?.state === "failed") {
      console.log(`  WARNING Claude Code did not enable the memory plugin: \`${outcome.command}\` failed: ${oneLine(outcome.detail)}`);
      console.log("     Its files are written. Run these two commands yourself, then start a new Claude Code session:");
    } else {
      console.log(`  ${next()} Enable the memory hooks in Claude Code (there is no \`claude\` on PATH, so it was not done):`);
    }
    console.log(`     claude plugin marketplace add "${paths.root}"`);
    console.log(`     claude plugin install ${CLAUDE_MEMORY_ID}`);
  }
  console.log("     At session start they add this repository's ProofMEM memory, and on each prompt the notes");
  console.log("     it needs. They only read: nothing is written to ProofMEM.");
  console.log(`     Their hook key is in ${hookKeyPath()}: owner-only, never in MCP config${hookExpiry}.`);
  console.log("     To renew it, run this same command again (`doctor --claude` warns 14 days ahead).");
}

/** What became of the git backstop: set, already set, left for another, or the command that failed. */
function printBackstopSteps(changes: FileChange[], outcome: BackstopOutcome | null, iocOnly: boolean): void {
  const paths = backstopPaths();
  if (isBackstopSkipped(changes)) {
    console.log("  Git backstop: git's global core.hooksPath already runs an egress backstop, so it was left as it is.");
    return;
  }
  if (outcome?.state === "failed") {
    console.log(`  WARNING the git backstop's files are written, but \`${outcome.command}\` failed: ${oneLine(outcome.detail)}`);
    console.log("     Until it runs, no push is checked.");
    return;
  }
  console.log(`  Git backstop: every git push on this machine runs ${posixPath(paths.prePush)} first`);
  console.log(`     (git's global core.hooksPath${outcome?.state === "already" ? " already pointed there" : " now points there"}), whatever pushes: an agent, an`);
  console.log("     editor or a terminal. Each repository's own hooks still run after it.");
  console.log(iocOnly
    ? "     With no allowlist yet, git cannot ask, so only a push to a known exfiltration domain is refused."
    : "     A push to a host and owner not on the allowlist is refused.");
  console.log("     A repository with a core.hooksPath of its own (husky, a .githooks folder) does not run it.");
  console.log("     To remove it: git config --global --unset core.hooksPath");
}

const posixPath = (p: string) => p.replace(/\\/g, "/");

/** Whether this run's pre-push runs IOC-only (read from the planned hook, so it says what was written). */
function backstopPlannedIocOnly(changes: FileChange[]): boolean {
  const pre = changes.find((c) => c.path === backstopPaths().prePush);
  return (pre?.after ?? "").includes("--missing-allowlist=ioc-only");
}

/** The egress guard's part of the next steps: its mode, and what --egress-allowlist would add. */
function printEgressSteps(egress: EgressPlan, opts: Options, changes: FileChange[]): void {
  const after = plannedContent(changes, egress.file, readIfExists);
  const names = egressTargetNames(opts, changes);
  const targets = names.join(" and ");
  const noAsk = names.filter((n) => n !== "Claude Code").join(" and ");
  console.log(targets
    ? `  Egress guard: it checks every command and file edit in ${targets} before it runs.`
    : "  Egress guard:");
  if (egress.error) {
    console.log(`     WARNING ${egress.error}.`);
    console.log("     Until it is fixed the guard refuses every git remote and upload.");
    return;
  }
  if (after === null && !names.length) {
    // Only the git backstop this run: printBackstopSteps says what IOC-only means for it.
    console.log("     There is no egress allowlist yet, so it runs in IOC-only mode.");
  } else if (after === null) {
    console.log("     There is no egress allowlist yet, so it runs in IOC-only mode: known exfiltration domains,");
    console.log("     git URL rewrites, hook bypasses and secrets sent off this machine are refused; pushes to a");
    if (names.includes("Claude Code")) {
      console.log("     repository's existing remotes go through; Claude Code asks you about a new remote or an");
      console.log(noAsk ? `     upload, and ${noAsk} refuse${names.length > 2 ? "" : "s"} it, because ${noAsk} hooks cannot ask.` : "     upload.");
    } else {
      console.log("     repository's existing remotes go through; a new remote or an upload is refused, because");
      console.log(`     ${targets || "these"} hooks cannot ask.`);
    }
  } else {
    let entries = 0;
    try {
      const git = (JSON.parse(after) as Record<string, unknown>)["git"];
      entries = Array.isArray(git) ? git.length : 0;
    } catch {
      entries = 0;
    }
    console.log(`     Allowlist: ${egress.file} (${entries} git ${entries === 1 ? "entry" : "entries"}). A remote not on it is refused.`);
  }
  const add = egress.proposal?.add ?? [];
  if (add.length && !opts.egressAllowlist) {
    console.log("     To let agents push to this repository's remotes, run this command again with");
    console.log(`     --egress-allowlist. It adds ${add.join(", ")} to ${egress.file} and changes nothing else.`);
    if (after === null) {
      console.log("     Once that file exists, every remote not on it is refused, in every repository on this machine.");
    }
  }
  for (const s of egress.proposal?.skipped ?? []) console.log(`     Not proposed: remote "${s.remote}": ${s.why}.`);
}

const CODEX_BLOCK_START = "# BEGIN @bluenotelogic/harness managed MCP";
const CODEX_BLOCK_END = "# END @bluenotelogic/harness managed MCP";
const HARNESS_GENERATION = "caveau-harness-v2";
const TOKEN_PATTERN = /\b(?:cmem|mcp)_[A-Za-z0-9_-]{16,}/;

/** A key, or an Authorization header that carries one, written into a config file. */
function hasLiteralBearer(raw: string): boolean {
  return TOKEN_PATTERN.test(raw) || /authorization\s*["':=]+\s*["']?bearer\s+/i.test(raw);
}

/**
 * `raw` (a .mcp.json) without the key-only headersHelper that init itself writes (keyonly.ts). That
 * helper's code builds the header as `Authorization:'Bearer '+k` from ~/.proofmem/mcp-token at run
 * time, so the bearer test would flag every correct key-only install (self-host lab F43). Only the
 * exact helper, as JSON writes it, is taken out: a changed or hand-written helper is still checked.
 */
function withoutKeyHelper(raw: string): string {
  return raw.split(JSON.stringify(CLAUDE_KEY_HELPER)).join('""');
}

/** Refuse an archived or unidentified harness before writing hosted routing into it. */
function assertHarnessV2(harnessHome: string): void {
  const markerPath = join(harnessHome, ".harness-generation");
  const marker = readIfExists(markerPath)?.trim();
  if (marker !== HARNESS_GENERATION) {
    const observed = marker ? `generation ${JSON.stringify(marker)}` : "no .harness-generation marker";
    fail(
      `HARNESS_HOME must identify ${HARNESS_GENERATION}; ${harnessHome} has ${observed}. ` +
        "The archived caveau-harness tree is not supported."
    );
  }
}

/**
 * Whether an earlier `init --codex` (0.2.0's managed block, 0.1.0's block, or the table
 * `codex mcp add` writes) is in this Codex config. Other MCP servers there are not ours to check.
 */
function codexSetUp(config: string | null): boolean {
  if (config === null) return false;
  if (config.includes(CODEX_BLOCK_START) || config.includes(CODEX_BLOCK_END)) return true;
  if (config.includes("# Added by @bluenotelogic/harness")) return true;
  const names = [TOKEN_ENV_VAR, ...LEGACY_TOKEN_ENV_VARS].join("|");
  return new RegExp(`bearer_token_env_var\\s*=\\s*"(?:${names})"`).test(config);
}

/** The text of the one installer-managed block in a Codex config, or null when there is not exactly one. */
function managedCodexBlock(config: string): string | null {
  const from = config.indexOf(CODEX_BLOCK_START);
  if (from < 0 || config.indexOf(CODEX_BLOCK_START, from + 1) >= 0) return null;
  const to = config.indexOf(CODEX_BLOCK_END, from);
  return to < 0 ? null : config.slice(from, to);
}

/** The tool names a managed Codex block pre-approves (`[mcp_servers.<s>.tools.<tool>]` tables). */
function codexApprovals(block: string | null): string[] {
  if (block === null) return [];
  return [...block.matchAll(/^\[mcp_servers\.[^\].]+\.tools\.([^\]]+)\]/gm)].map((m) => m[1] as string);
}

/** A repo .mcp.json as `init` writes it: at least one server with an http(s) URL. */
function hasHttpMcpServer(raw: string): boolean {
  try {
    const servers = (JSON.parse(raw) as Record<string, unknown> | null)?.["mcpServers"];
    if (!servers || typeof servers !== "object") return false;
    return Object.values(servers as Record<string, Record<string, unknown> | null>).some(
      (s) => typeof s?.["url"] === "string" && /^https?:\/\//.test(s["url"] as string)
    );
  } catch {
    return false;
  }
}

/** Read-only installation validation. It deliberately never prints credential values. */
/**
 * `skills render`: write the product skills (assets/skills/*) for one variant into a folder, one
 * sub-folder per skill. It signs nothing in and touches no credential, so it needs no server. A
 * later `init` target installs the same rendered files into each agent's own skills folder; this
 * command exists for vendoring them into a plugin and for review.
 */
function runSkills(opts: Options): void {
  if (opts.subcommand !== "render") {
    fail(
      `unknown skills command: ${opts.subcommand ?? "(none)"}\n` +
        "Run `bnl-harness skills render --variant <proofmem|operator|neutral> --out <dir>`."
    );
  }
  if (!opts.variant) fail("skills render needs --variant <proofmem|operator|neutral>");
  if (!opts.out) fail("skills render needs --out <dir>");
  const out = opts.out;
  const changes: FileChange[] = renderProductSkills(opts.variant).map((file) => {
    const path = join(out, ...file.relativePath.split("/"));
    return { path, before: readIfExists(path), after: file.content };
  });
  console.log("");
  for (const c of changes) {
    console.log(`  ${isNoop(c) ? "same  " : c.remove ? "remove" : c.before === null ? "create" : "update"} ${c.path}`);
  }
  console.log("");
  apply(changes, opts.dryRun);
  if (opts.dryRun) console.log("  --dry-run: nothing was written.\n");
}

/** Options that need ProofMEM; `proofgit` refuses them rather than ignore them silently. */
const PROOFMEM_ONLY_FLAGS: ReadonlyArray<[keyof Options, string]> = [
  ["token", "--token"],
  ["mintToken", "--mint-token/--hooks/--antigravity"],
  ["hooks", "--hooks"],
  ["antigravity", "--antigravity"],
  ["harnessHome", "--harness-home"],
  ["device", "--device"],
  ["serverName", "--server-name"],
];

/**
 * `proofgit`: write the tokenless ProofGit server for Claude Code (this repo's .mcp.json) and, when
 * asked, Codex and Copilot, plus the three ProofGit skills for those. It signs nothing in and mints
 * nothing: each agent signs in to the forge itself on first use. No ProofMEM account is needed.
 */
function runProofgit(opts: Options): void {
  for (const [key, flag] of PROOFMEM_ONLY_FLAGS) {
    if (opts[key]) fail(`${flag} is for \`init\` (ProofMEM); \`proofgit\` writes no credential and signs nothing in.`);
  }
  // As for `init`: the repo's .mcp.json is Claude Code's, written only when it is a target.
  const claude = claudeCodeTarget(opts);
  if (claude) {
    refuseUnchosenFolder(opts, "proofgit");
    refuseRepoLinks(opts.dir, [".mcp.json"]);
  }
  const copilot = opts.copilot ? copilotPaths(copilotHome(opts.copilotHome)) : null;
  try {
    if (copilot && opts.skills) assertSkillsInstallTarget(copilot.skills, PROOFGIT_SKILLS);
    if (opts.codex && opts.skills) assertSkillsInstallTarget(codexSkillsRoot(), PROOFGIT_SKILLS);
  } catch (e) {
    fail((e as Error).message);
  }
  const changes = planProofgitInstall({
    base: opts.proofgitUrl,
    dir: claude ? opts.dir : null,
    codexConfig: opts.codex ? join(codexHomeDir(), "config.toml") : null,
    codexSkills: opts.codex && opts.skills ? codexSkillsRoot() : null,
    copilotConfig: copilot?.mcpConfig ?? null,
    copilotSkills: copilot && opts.skills ? copilot.skills : null,
    read: readIfExists,
  });

  console.log("");
  console.log(`  ProofGit ${proofgitMcpUrl(opts.proofgitUrl)}`);
  console.log("");
  printChanges(changes, opts.dryRun);
  for (const c of changes) assertNoSecret(c);
  apply(changes, opts.dryRun);
  const note = claudeCodeNote(opts);
  if (opts.dryRun) {
    if (note) console.log(`  NOTE ${note}\n`);
    return;
  }
  console.log("Done.\n");
  printProofgitNextSteps(opts, claude);
  if (note) console.log(`\n  NOTE ${note}\n`);
}

/** How each configured agent signs in to ProofGit the first time (`claude`: Claude Code is one). */
function printProofgitNextSteps(opts: Options, claude = true): void {
  const name = PROOFGIT_SERVER;
  console.log(`  ProofGit: the '${name}' server signs in through ${opts.proofgitUrl} on first use; no token is`);
  console.log("  written anywhere, and the sign-in only grants read access to the repositories you can read.");
  if (claude) {
    console.log(`  Claude Code: open ${opts.dir}, approve the project's '${name}' server, then run /mcp and`);
    console.log(`     choose Authenticate (or, in a terminal: claude mcp login ${name}).`);
  }
  if (opts.codex) console.log(`  Codex: run codex mcp login ${name} once; a browser opens and Codex keeps the credential.`);
  if (opts.copilot) {
    console.log("  Copilot: in VS Code run Developer: Reload Window, start a new chat in Agent mode (Ask mode");
    console.log(`     offers no MCP tools) and send a message. Choose Allow when '${name}' wants to authenticate.`);
  }
}

/**
 * Whether this `init` or `proofgit` configures Claude Code, whose target is the repository's
 * .mcp.json: when no agent is named (what both have always done), or with --claude. --codex,
 * --copilot and --antigravity name agents set up at user level, and alone they write no repository
 * file (0.4.3): a same-named workspace .mcp.json server overrides Copilot's user-level entry, tools
 * list and all (P0, 2026-11-14), so writing one there undid the Copilot setup in that repository.
 */
function claudeCodeTarget(opts: Options): boolean {
  return opts.claude || (!opts.codex && !opts.copilot && !opts.antigravity && !isEgressOnlyRun(opts));
}

/**
 * On a key-only server (keyonly.ts), the hosts this run configures that need a minted MCP key:
 * Claude Code (its key file) and Codex (~/.codex/.env). Copilot and Antigravity are not wired for a
 * key-only server yet; printNextSteps() says so.
 */
function keyOnlyNeedsMcpKey(opts: Options): boolean {
  return claudeCodeTarget(opts) || opts.codex;
}

/**
 * `init --egress-guard` and/or `init --git-backstop` (optionally with --egress-allowlist) and nothing
 * else: no agent, no ProofGit, no hooks, no token. Such a run installs files that came with this
 * package, so it signs nothing in, calls no server and needs no ProofMEM account (0.5.1), and, with
 * no agent named, it does not write the repository's .mcp.json either. Every flag that takes
 * something from the server (an agent's config, a hook key, a minted token, hosted routing) ends it.
 * --egress-allowlist alone is not one: it is also what a run with no flag at all does, and still
 * configures Claude Code and signs in.
 */
function isEgressOnlyRun(opts: Options): boolean {
  return (
    (opts.egressGuard || opts.gitBackstop || opts.iocFeed !== null) &&
    !opts.claude && !opts.codex && !opts.copilot && !opts.antigravity &&
    !opts.proofgit && !opts.hooks && !opts.mintToken && !opts.explicitMintToken &&
    opts.token === null && opts.harnessHome === null
  );
}

/** What an egress-only run would write: the allowlist addition, the Claude Code plugin, the backstop. */
function planEgressOnly(opts: Options, egress: EgressPlan | null, guard: GuardMatchers | null): FileChange[] {
  const changes: FileChange[] = [];
  if (opts.egressAllowlist && egress?.proposal) {
    const change = planEgressAllowlist(egress.file, egress.before, egress.proposal.add);
    if (change) changes.push(change);
  }
  const egressFile = egress?.file ?? egressAllowlistPath();
  const egressMissing = egressMissingMode(plannedContent(changes, egressFile, readIfExists));
  if (opts.egressGuard) {
    if (!guard) throw new Error("internal: --egress-guard planned without the guard's matchers");
    changes.push(...planClaudeGuard({ matchers: guard, egressMissingAllowlist: egressMissing }));
  }
  if (opts.gitBackstop) {
    changes.push(...planBackstop({ git: gitRunner(), egressMissingAllowlist: egressMissing }));
  }
  // A run that connects to no server only writes the IOC feed setting when asked (--ioc-feed).
  const feed = planIocFeedSetting({ explicit: opts.iocFeed, baseUrl: null, installsGuard: opts.egressGuard || opts.gitBackstop });
  if (feed) changes.push(feed);
  return changes;
}

/** `init --egress-guard` / `--git-backstop` alone: plan, show, apply. No sign-in, no request, no account. */
function runEgressOnly(opts: Options, egress: EgressPlan | null, guard: GuardMatchers | null): void {
  const changes = planEgressOnly(opts, egress, guard);
  console.log("");
  console.log("  No ProofMEM account or sign-in is used: everything installed here ships with this package.");
  console.log("");
  printChanges(changes, opts.dryRun);
  for (const c of changes) assertNoSecret(c);
  apply(changes, opts.dryRun);
  if (opts.dryRun) {
    if (egress) {
      printEgressSteps(egress, opts, changes);
      console.log("");
    }
    return;
  }
  let claudeGuard: ClaudeGuardOutcome | null = null;
  if (opts.egressGuard && !isClaudeGuardSkipped(changes)) {
    const bin = findClaude();
    claudeGuard = applyClaudeGuard(claudeGuardPaths().root, bin ? claudeRunnerFor(bin) : null);
  }
  const backstop = opts.gitBackstop && !isBackstopSkipped(changes) ? applyBackstop(gitRunner()) : null;
  console.log("Done.\n");
  let step = 0;
  const next = (): string => `${(step += 1)}.`;
  if (opts.egressGuard) printClaudeGuardSteps(changes, claudeGuard, next);
  if (opts.gitBackstop) printBackstopSteps(changes, backstop, backstopPlannedIocOnly(changes));
  if (egress) printEgressSteps(egress, opts, changes);
  const notes = changes.filter((c) => c.note && !isNoop(c));
  if (notes.length) {
    console.log("");
    for (const c of notes) console.log(`  NOTE ${c.path}: ${c.note}`);
  }
  console.log("");
  if (claudeGuard?.state === "failed" || backstop?.state === "failed") process.exitCode = 1;
}

/** The one-line note a run that leaves Claude Code out prints, or null when Claude Code is a target. */
function claudeCodeNote(opts: Options): string | null {
  return claudeCodeTarget(opts)
    ? null
    : "Claude Code was not configured (no .mcp.json written): add --claude to also configure Claude Code in this repository.";
}

/**
 * `init` and `proofgit` write `.mcp.json` into the folder they run in, for Claude Code to load there.
 * Started from the home folder, or from a folder outside any git repository, that is almost never
 * the project the user meant, and every later session started in that folder would pick the file
 * up. So, unless --dir names the folder, both refuse those two before anyone signs in. The home
 * folder is checked first, because a home that is itself a repository (dotfiles) is still home.
 */
function refuseUnchosenFolder(opts: Options, command: "init" | "proofgit"): void {
  if (opts.dirGiven) return;
  const where = samePath(opts.dir, homedir())
    ? `${opts.dir} is your home folder`
    : findRepoRoot(opts.dir) === null
      ? `${opts.dir} is not inside a git repository`
      : null;
  if (!where) return;
  fail(
    `${where}, and \`${command}\` writes .mcp.json into the folder it runs in, for Claude Code.\n` +
      "Nothing was written. Run it again from your project's folder, or choose the folder with\n" +
      "--dir <path> (--dir . uses this one)." +
      (command === "init"
        ? "\nCodex, Copilot and Antigravity alone (--codex, --copilot, --antigravity, without --claude) need no repository."
        : "\nCodex and Copilot alone (--codex, --copilot, without --claude) need no repository.")
  );
}

/**
 * Refuse the run when a path this command reads or writes under `dir` passes through a link
 * (repopaths.ts). Inside a checkout every component is checked from the repository root down, so
 * `--dir repo/tools`, with `tools` a link the repository committed, is refused too; outside git the
 * walk starts at `dir`, as the user named it.
 */
function refuseRepoLinks(dir: string, relatives: readonly string[]): void {
  const root = findRepoRoot(dir) ?? resolve(dir);
  const fromRoot = relatives.map((r) => relative(root, join(resolve(dir), r)));
  const link = fromRoot.some((r) => r.startsWith("..") || isAbsolute(r))
    ? firstLinkInRepo(dir, relatives)
    : firstLinkInRepo(root, fromRoot);
  if (link) fail(repoLinkRefusal(link));
}

/** Options only `connect` reads; any other command refuses them rather than ignore them. */
const CONNECT_ONLY_FLAGS: ReadonlyArray<[keyof Options, string]> = [
  ["proofgitRepo", "--proofgit-repo"],
  ["memoryRepo", "--memory-repo"],
  ["clone", "--clone"],
  ["gitAuth", "--git-auth"],
  ["project", "--project"],
  ["replaceExisting", "--replace-existing"],
  ["refresh", "--refresh"],
];

/** Every per-user config location `connect` and `doctor --repo` read or write, from the environment. */
function connectPaths(opts: Options): ConnectPaths {
  const copilot = copilotPaths(copilotHome(opts.copilotHome));
  return {
    codexConfig: join(codexHomeDir(), "config.toml"),
    codexSkills: codexSkillsRoot(),
    copilotConfig: copilot.mcpConfig,
    copilotSkills: copilot.skills,
    claudeUserConfig: claudeUserConfigPath(),
    claudeConfigDir: claudeConfigDir(),
    claudeSkills: claudeSkillsRoot(),
  };
}

/**
 * `connect`: the repo manifest, the tokenless ProofGit server for each agent, and the product skills
 * (connect.ts plans it all). Like `proofgit`, it signs nothing in and mints nothing.
 */
function runConnect(opts: Options): void {
  for (const [key, flag] of PROOFMEM_ONLY_FLAGS) {
    if (opts[key]) fail(`${flag} is for \`init\` (ProofMEM); \`connect\` writes no credential and signs nothing in.`);
  }
  const paths = connectPaths(opts);
  // Someone else's same-named skill folder refuses the run before anything is cloned or written.
  // The ProofGit three go to every agent connect sets up; whether proofmem-memory goes too depends on
  // that agent's memory servers, and planning checks its folder before anything is written.
  try {
    if (opts.skills) {
      const shipped = pluginShippedSkills(paths.claudeConfigDir, PROOFGIT_SKILLS);
      assertSkillsInstallTarget(paths.claudeSkills, PROOFGIT_SKILLS.filter((s) => !shipped.has(s)));
      if (opts.codex) assertSkillsInstallTarget(paths.codexSkills, PROOFGIT_SKILLS);
      if (opts.copilot) assertSkillsInstallTarget(paths.copilotSkills, PROOFGIT_SKILLS);
    }
  } catch (e) {
    fail((e as Error).message);
  }

  let dir = opts.dir;
  let pendingClone: { url: string } | null = null;
  if (opts.clone !== null) {
    let source: ReturnType<typeof parseCloneSource>;
    try {
      source = parseCloneSource(opts.clone);
    } catch (e) {
      fail((e as Error).message);
    }
    dir = opts.dirGiven ? opts.dir : resolve(process.cwd(), source.name);
    if (existsSync(dir) && readdirSync(dir).length > 0) {
      fail(`--clone: ${dir} already exists and is not empty; pass an empty or new --dir`);
    }
    if (opts.dryRun) {
      pendingClone = { url: source.url };
      console.log(`\n  clone  ${source.url}\n         into ${dir} (--dry-run: not cloned)`);
    } else {
      console.log(`\n  Cloning ${source.url} into ${dir}`);
      const r = spawnSync("git", cloneArgs(source, dir), { stdio: "inherit", windowsHide: true });
      if (r.status !== 0) fail(`git clone did not succeed${r.error ? ` (${r.error.message})` : ""}; nothing else was changed`);
    }
  }
  // A mistyped --dir would otherwise walk up to an enclosing checkout and connect that one.
  if (!pendingClone && !existsSync(dir)) fail(`--dir ${dir} does not exist (to clone into a new folder, add --clone)`);

  let plan: ConnectPlan;
  try {
    plan = planConnect(
      {
        dir,
        proofgitUrl: opts.proofgitUrl,
        proofgitRepo: opts.proofgitRepo,
        memoryRepo: opts.memoryRepo,
        codex: opts.codex,
        copilot: opts.copilot,
        skills: opts.skills,
        project: opts.project,
        gitAuth: opts.gitAuth,
        replaceExisting: opts.replaceExisting,
        refresh: opts.refresh,
        proofmemUrl: `${opts.baseUrl}/mcp`,
        variant: opts.variant,
        env: process.env,
        paths,
        pendingClone,
      },
      { read: readIfExists, git: runGit }
    );
  } catch (e) {
    fail((e as Error).message);
  }

  // Before anything is shown: a plan the guard refuses is never previewed, so a token it found in
  // a file this run merges into is never echoed either.
  assertPlanHoldsNoSecret(plan);
  printConnectPlan(plan, opts, gtStatus());
  if (opts.dryRun) {
    console.log("  --dry-run: nothing was written, cloned, run or signed in.\n");
    return;
  }

  apply(plan.changes, false);
  const gitFailed = applyGitAuth(plan.gitAuth, runGit);
  const bin = plan.claude.action === "add" ? findClaude() : null;
  const claude = applyClaude(plan.claude, bin ? claudeRunnerFor(bin) : null);
  printConnectNextSteps(plan, opts, claude);
  const problems = [
    ...gitFailed.map((c) => `this git command failed: ${c}`),
    ...(claude.state === "failed" ? [`claude ${plan.claude.args.join(" ")} failed: ${claude.detail ?? "no output"}`] : []),
  ];
  if (problems.length) fail(`connect finished with ${problems.length} problem(s):\n- ${problems.join("\n- ")}`);
}

/** The token guard over every planned write; fails the run on the first hit. */
function assertPlanHoldsNoSecret(plan: ConnectPlan): void {
  for (const c of plan.changes) {
    try {
      assertNoSecret(c);
    } catch (e) {
      fail((e as Error).message);
    }
  }
}

/**
 * What connect worked out and will do, then every file change, then the commands it will run. `gt`
 * is whether Gitea's CLI, which the proofgit-workflow skill uses, is on PATH: one information line.
 */
function printConnectPlan(plan: ConnectPlan, opts: Options, gt: GtStatus): void {
  const m = plan.manifest.manifest;
  const verb = opts.dryRun ? "would run" : "run   ";
  console.log("");
  console.log(`  repo      ${plan.root}${plan.isGit ? "" : " (not a git checkout)"}`);
  if (m === null && plan.manifest.change?.skipped) {
    console.log(`  manifest  ${MANIFEST_RELATIVE} left untouched (see SKIP below)`);
  } else {
    const from = plan.manifest.sources;
    console.log(`  memory    ${m?.memory ? `${m.memory.repo} (${from.memory})` : "none"}`);
    console.log(`  forge     ${m?.forge ? `${m.forge.host} ${m.forge.repo} (${from.forge})` : "none"}`);
    console.log(
      `  proofgit  ${m?.proofgit
        ? `${m.proofgit.host} ${m.proofgit.repo} (${from.proofgit})`
        : "none: pass --proofgit-repo <Owner/name> (your agent can look it up with list_bnlgit_repos)"}`
    );
  }
  console.log(`  ProofGit  ${plan.mcpUrl}`);
  for (const [i, s] of plan.skills.entries()) {
    const has = s.memory.proofmem ? (s.memory.operator ? "ProofMEM and the operator plane" : "ProofMEM") : s.memory.operator ? "the operator plane only" : "no memory server";
    const list = [...s.install, ...s.plugin.map((p) => `${p} (from a plugin)`)].join(", ") || "none";
    console.log(`  ${i === 0 ? "skills   " : "         "} ${s.agent}: ${list}; form ${s.variant} (${has})`);
  }
  console.log(`  gt        ${oneLine(gtLine(gt))}`);
  console.log("");
  // The skills are the same rendered files on every machine (`bnl-harness skills render` shows them).
  const paths = connectPaths(opts);
  const skillRoots = [paths.claudeSkills, paths.codexSkills, paths.copilotSkills].map((r) => `${resolve(r)}${sep}`);
  printChanges(plan.changes, opts.dryRun, {
    showContent: (c) => !skillRoots.some((root) => resolve(c.path).startsWith(root)),
    footer: false,
  });

  const claude = plan.claude;
  if (claude.action === "add") console.log(`  ${verb} claude ${claude.args.join(" ")}`);
  else if (claude.action === "same") console.log(`  same   Claude Code already has '${PROOFGIT_SERVER}' at user scope, tokenless`);
  else if (claude.action === "leave") console.log(`  SKIP   Claude Code: ${oneLine(claude.reason ?? "")}`);
  for (const host of plan.gitAuth) {
    for (const conflict of host.conflicts) {
      console.log(`  SKIP   git sign-in for ${host.origin}: ${conflict.key} ${conflict.detail}; nothing was changed for this host.`);
      console.log(`         To use the sign-in settings anyway: git ${conflict.fix.join(" ")}`);
    }
    for (const args of host.commands) console.log(`  ${verb} git ${args.join(" ")}`);
    if (!host.conflicts.length && !host.commands.length) console.log(`  same   git sign-in for ${host.origin}`);
  }
  for (const notice of plan.notices) console.log(`  NOTICE ${oneLine(notice)}`);
  console.log("");
}

/** What is left for the user: commit, sign each agent in, and any migration steps. */
function printConnectNextSteps(plan: ConnectPlan, opts: Options, claude: ReturnType<typeof applyClaude>): void {
  console.log("Done.\n");
  const manifestWritten = plan.manifest.change !== null && !plan.manifest.change.skipped && plan.manifest.change.after !== plan.manifest.change.before;
  if (manifestWritten) {
    console.log(`  Commit ${MANIFEST_RELATIVE}: every clone and worktree then resolves the same memory and ProofGit twin.`);
  }
  if (claude.state === "pending") {
    console.log("  Claude Code: `claude` is not on this PATH, so the server was not added. Where Claude Code's CLI is, run:");
    console.log(`     claude ${plan.claude.args.join(" ")}`);
  }
  if (plan.claude.action === "add" || plan.claude.action === "same" || plan.claude.action === "project") {
    console.log(`  Claude Code: sign in once with claude mcp login ${PROOFGIT_SERVER} (or /mcp, then Authenticate, in a`);
    console.log("     session). A browser opens; Claude Code keeps the credential, and the forge limits it to read:repository.");
  }
  if (plan.codexServer) console.log(`  Codex: codex mcp login ${PROOFGIT_SERVER} once; a browser opens and Codex keeps the credential.`);
  if (plan.copilotServer) {
    console.log("  Copilot: in VS Code run Developer: Reload Window, start a new chat in Agent mode (Ask mode");
    console.log(`     offers no MCP tools) and send a message. Choose Allow when '${PROOFGIT_SERVER}' wants to authenticate.`);
  }
  const gitHosts = plan.gitAuth.filter((h) => !h.conflicts.length).map((h) => h.origin.replace(/^https:\/\//, ""));
  if (gitHosts.length) {
    console.log(`  git: the next https fetch or push to ${gitHosts.join(" or ")} opens the browser`);
    console.log(`     once (Git Credential Manager), asking for ${GIT_AUTH_SCOPE} only. If GCM signed in there before`);
    console.log("     with another scope, revoke that grant first (user settings, Applications): the forge keeps one");
    console.log("     grant per application and user, so a sign-in asking a different scope fails.");
  }
  if (plan.steps.length) {
    console.log("\n  Still to do:");
    for (const step of plan.steps) console.log(`  ${oneLine(step)}`);
  }
  console.log(`\n  Check it with: bnl-harness doctor --repo --dir ${plan.root}${opts.codex ? " --codex" : ""}${opts.copilot ? " --copilot" : ""}\n`);
}

/** `doctor --repo`: read-only checks of one connected repository (connect.ts). */
function runRepoDoctor(opts: Options): void {
  if (!existsSync(opts.dir)) fail(`--dir ${opts.dir} does not exist`);
  const report = repoDoctor({
    dir: opts.dir,
    proofgitUrl: opts.proofgitUrl,
    codex: opts.codex,
    copilot: opts.copilot,
    skills: opts.skills,
    proofmemUrl: `${opts.baseUrl}/mcp`,
    env: process.env,
    paths: connectPaths(opts),
    read: readIfExists,
    git: runGit,
    gt: gtStatus(),
  });
  console.log("bnl-harness doctor --repo");
  // Every line can quote a name from a file the repository controls: one line each, no escapes.
  for (const [label, status] of report.lines) console.log(`  ${label.padEnd(14)}${oneLine(status)}`);
  for (const warning of report.warnings) console.log(`  WARN ${oneLine(warning)}`);
  if (report.failures.length) fail(`doctor --repo found ${report.failures.length} problem(s):\n- ${report.failures.map(oneLine).join("\n- ")}`);
  console.log("\nThis repository is connected.");
}

async function runDoctor(opts: Options): Promise<void> {
  if (opts.repo) {
    runRepoDoctor(opts);
    return;
  }
  const failures: string[] = [];
  const warnings: string[] = [];
  // Codex hooks of ours with no approval on record: installed, but Codex runs none of them yet.
  let codexPending: string[] = [];
  // An empty exported HARNESS_HOME counts as unset.
  let harnessHome = opts.harnessHome ?? (process.env["HARNESS_HOME"] || null);
  // A plain `init` sets up no Codex and needs no HARNESS_HOME, so the doctor checks only what was
  // asked for (--codex) or what an earlier `init --codex` left behind. A half-finished Codex setup
  // still fails; a machine that never had one reads "not set up", not FAIL.
  const codexHome = codexHomeDir();
  const configPath = join(codexHome, "config.toml");
  const config = readIfExists(configPath);
  // With --proofgit, --codex/--copilot name the agents whose ProofGit entries must be there; their
  // ProofMEM setup is still checked wherever an earlier `init` left one.
  const askCodex = opts.codex && !opts.proofgit;
  const askCopilot = opts.copilot && !opts.proofgit;
  const checkCodex = askCodex || (!opts.antigravity && codexSetUp(config));
  const checkHarnessHome = harnessHome !== null || opts.antigravity;
  // An OAuth install (the 0.3.0 default) has no bearer_token_env_var in its block and needs no
  // env file; a token install (--mint-token, or anything 0.2.x wrote) needs both.
  const codexBlock = config === null ? null : managedCodexBlock(config);
  const codexTokenMode = codexBlock === null || /^bearer_token_env_var\s*=/m.test(codexBlock);
  const codexServer = codexBlock ? /^\[mcp_servers\.([^\].]+)\]/m.exec(codexBlock)?.[1] ?? "proofmem" : "proofmem";

  if (checkCodex) {
    const envPath = join(codexHome, ".env");
    const envFile = readIfExists(envPath);

    if (config === null) {
      failures.push(`missing Codex config: ${configPath}`);
    } else {
      const startCount = config.split(CODEX_BLOCK_START).length - 1;
      const endCount = config.split(CODEX_BLOCK_END).length - 1;
      if (startCount !== endCount) {
        // `init --codex` leaves a file with unmatched markers untouched, so rerunning it cannot help.
        failures.push(
          `Codex config has ${startCount} BEGIN and ${endCount} END @bluenotelogic/harness marker(s); ` +
            `delete the stray marker line in ${configPath}, then run \`init --codex\``
        );
      } else if (startCount > 1) {
        failures.push(
          `Codex config has ${startCount} installer-managed MCP blocks; delete all but one in ${configPath}`
        );
      } else if (startCount === 0) {
        failures.push("Codex config must contain exactly one installer-managed MCP block (run `init --codex`)");
      }
      if (codexTokenMode && !config.includes(`bearer_token_env_var = "${TOKEN_ENV_VAR}"`)) {
        failures.push(`Codex config must reference ${TOKEN_ENV_VAR}`);
      }
      if (TOKEN_PATTERN.test(config) || /authorization\s*=\s*["']?bearer\s+/i.test(config)) {
        failures.push("Codex config contains a literal bearer credential");
      }
      const stale = codexApprovals(codexBlock).filter((tool) => !CODEX_APPROVED_TOOLS.includes(tool));
      if (stale.length) {
        warnings.push(
          `Codex config pre-approves ${stale.length} tool(s) ProofMEM does not serve ` +
            `(${stale.slice(0, 3).join(", ")}${stale.length > 3 ? ", …" : ""}), left by an older install; ` +
            "rerun `init --codex` to approve the right ones"
        );
      }
    }

    if (codexTokenMode && (envFile === null || !new RegExp(`^${TOKEN_ENV_VAR}=\\S+`, "m").test(envFile))) {
      failures.push(`Codex owner credential store must define ${TOKEN_ENV_VAR}`);
    }
    for (const legacy of legacyEnvVarsPresent(envFile, LEGACY_TOKEN_ENV_VARS)) {
      warnings.push(`${legacy} is a legacy variable in ${envPath}; remove it by hand once nothing uses it`);
    }
    if (opts.skills) {
      const missing = PRODUCT_SKILLS.filter((s) => !isOwnedSkillFolder(join(codexSkillsRoot(), s)));
      if (missing.length) {
        warnings.push(`Codex skills not installed in ${codexSkillsRoot()}: ${missing.join(", ")} (rerun \`init --codex\`, or ignore after --no-skills)`);
      }
    }
  }

  // The egress guard's mode, one line per agent that runs it (printed once when they agree).
  const egressLines: Array<{ target: string; line: string }> = [];

  // --- Copilot: asked for (--copilot), or left by an earlier `init --copilot`. ----------------
  const cpHome = copilotHome(opts.copilotHome);
  const cpPaths = copilotPaths(cpHome);
  const cpServerName = opts.serverName ?? "proofmem";
  const cpRaw = readIfExists(cpPaths.mcpConfig);
  let cpServer: Record<string, unknown> | undefined;
  let cpValidJson = true;
  try {
    const doc = JSON.parse(cpRaw ?? "null") as Record<string, unknown> | null;
    cpServer = (doc?.["mcpServers"] as Record<string, Record<string, unknown>> | undefined)?.[cpServerName];
  } catch {
    cpValidJson = false;
  }
  // The memory hooks: asked for (--hooks), or registered by an earlier `init --copilot --hooks`.
  const cpHooksRaw = readIfExists(cpPaths.hooks);
  const checkCopilotHooks = (opts.hooks && opts.copilot) || (cpHooksRaw !== null && isOwnedCopilotHooks(cpHooksRaw));
  // The ProofMEM skill marks an earlier `init --copilot`; the three ProofGit skills alone are what
  // `bnl-harness proofgit --copilot` installs, which sets up no ProofMEM server to check.
  const checkCopilot =
    askCopilot || checkCopilotHooks || cpServer !== undefined ||
    isOwnedSkillFolder(join(cpPaths.skills, "proofmem-memory"));
  let cpInstructions: "ok" | "missing" | "foreign" | "stale" | null = null;
  if (checkCopilot) {
    if (cpRaw === null) {
      failures.push(`Copilot config ${cpPaths.mcpConfig} is missing; run \`init --copilot\``);
    } else if (!cpValidJson) {
      failures.push(`Copilot config ${cpPaths.mcpConfig} is not valid JSON; Copilot cannot read it either`);
    } else if (!cpServer) {
      failures.push(`Copilot config has no '${cpServerName}' server; run \`init --copilot\``);
    } else if (typeof cpServer["url"] !== "string" || !/^https?:\/\//.test(cpServer["url"])) {
      failures.push(`Copilot config's '${cpServerName}' server has no http(s) url`);
    } else {
      warnings.push(...copilotToolsWarnings(cpServer, cpServerName));
    }
    if (cpRaw !== null && (TOKEN_PATTERN.test(cpRaw) || /authorization\s*["':=]+\s*["']?bearer\s+/i.test(cpRaw))) {
      failures.push("Copilot config contains a literal bearer credential");
    }
    if (opts.skills) {
      const missing = PRODUCT_SKILLS.filter((s) => !isOwnedSkillFolder(join(cpPaths.skills, s)));
      if (missing.length) {
        warnings.push(`Copilot skills not installed in ${cpPaths.skills}: ${missing.join(", ")} (rerun \`init --copilot\`, or ignore after --no-skills)`);
      }
    }
    if (checkCopilotHooks) {
      const status = copilotHooksStatus(cpHome, hookKeyPath());
      failures.push(...status.failures);
      warnings.push(...status.warnings);
      // Another hooks file on a context event may inject memory as well (the repo's runs too).
      warnings.push(...copilotOtherHooksWarnings(cpHome, findRepoRoot(opts.dir) ?? opts.dir));
      const cpEgress = copilotEgressStatus(cpHome);
      failures.push(...cpEgress.failures);
      warnings.push(...cpEgress.warnings);
      if (cpEgress.mode !== null) {
        egressLines.push({
          target: "Copilot",
          line: egressDoctor("Copilot", "init --copilot --hooks --egress-allowlist", cpEgress.mode, failures, warnings),
        });
        if (!backstopInstalled()) {
          warnings.push(`${COPILOT_VSCODE_GAP}, so there the egress guard is no reliable block: run \`init --git-backstop\` so git checks every push`);
        }
      }
    }
    const instructions = copilotInstructionsStatus(cpHome);
    cpInstructions = instructions.state;
    if (instructions.warning) warnings.push(instructions.warning);
    warnings.push(...copilotRepoWarnings(opts.dir, cpServerName), ...vscodeSettingsWarnings());
  }

  // --- Codex's memory hooks: asked for (--codex --hooks), or registered by an earlier install. --
  const checkCodexHooks = (opts.hooks && opts.codex) || codexHooksRegistered(codexHome);
  if (checkCodexHooks) {
    const status = codexHooksStatus(codexHome, hookKeyPath());
    failures.push(...status.failures);
    warnings.push(...status.warnings);
    codexPending = status.pending;
    const mode = codexEgressMode(codexHome);
    if (mode !== null) {
      egressLines.push({
        target: "Codex",
        line: egressDoctor("Codex hooks'", "init --codex --hooks --egress-allowlist", mode, failures, warnings),
      });
    }
  }

  // --- Claude Code's memory plugin: asked for (--claude --hooks), or written by an earlier install. --
  const checkClaudeMemory = (opts.hooks && opts.claude) || claudeMemoryInstalled();
  if (checkClaudeMemory) {
    const bin = findClaude();
    const status = claudeMemoryStatus(bin ? runnerFor(bin, process.env, 30_000) : null, hookKeyPath());
    failures.push(...status.failures);
    warnings.push(...status.warnings);
  }

  // --- Claude Code's egress guard plugin, once `init --egress-guard` has written it. ------------
  const claudeGuardRoot = claudeGuardPaths().root;
  const checkClaudeGuard = isOwnedSkillFolder(claudeGuardRoot);
  if (checkClaudeGuard) {
    const bin = findClaude();
    const status = claudeGuardStatus(bin ? runnerFor(bin, process.env, 30_000) : null);
    const enable = `\`claude plugin marketplace add "${claudeGuardRoot}"\` and \`claude plugin install ${CLAUDE_GUARD_ID}\``;
    if (status.state === "files-missing") {
      failures.push(`Claude Code egress guard: the plugin's files are missing from ${claudeGuardRoot}; rerun \`init --egress-guard\``);
    } else if (status.state === "not-installed") {
      failures.push(`Claude Code egress guard: the plugin is written but Claude Code has not installed it; run ${enable}`);
    } else if (status.state === "disabled") {
      failures.push(`Claude Code egress guard: the plugin is disabled; run \`claude plugin enable ${CLAUDE_GUARD_ID}\``);
    } else if (status.state === "elsewhere") {
      warnings.push(`Claude Code egress guard: Claude Code reads the plugin from ${oneLine(status.detail ?? "")}, not ${claudeGuardPaths().plugin}; run ${enable} again`);
    } else if (status.state === "unknown") {
      warnings.push(`Claude Code egress guard: could not ask Claude Code whether the plugin is enabled (${status.detail})`);
    }
    if (claudeRunsOwnGuard()) {
      warnings.push("Claude Code egress guard: settings.json runs an egress guard as well, so every command is checked twice");
    }
    if (status.mode !== null && status.state !== "files-missing") {
      egressLines.push({
        target: "Claude Code",
        line: egressDoctor("Claude Code", "init --egress-guard --egress-allowlist", status.mode, failures, warnings),
      });
    }
  }

  // --- The git backstop, once `init --git-backstop` has written its folder. ---------------------
  const checkBackstop = backstopInstalled();
  if (checkBackstop) {
    const status = backstopStatus(gitRunner(), opts.dir);
    failures.push(...status.failures);
    warnings.push(...status.warnings);
    if (status.mode !== null) {
      egressLines.push({
        target: "git backstop",
        line: egressDoctor("git backstop", "init --git-backstop --egress-allowlist", status.mode, failures, warnings),
      });
    }
  }

  // --- The door: whether the memory hooks serve --dir at all, as door.mjs decides for them. ----
  const door = checkCopilotHooks || checkCodexHooks || checkClaudeMemory ? await doorVerdict(opts.dir) : null;
  if (door?.source === "invalid") failures.push(invalidDoorFailure(door.file));

  // --- The hook key: its recorded expiry and label, and where to revoke an old one. A renewal leaves
  // the previous key valid until it expires, because ProofMEM has no call for a key to revoke itself.
  let hookKeyLine: string | null = null;
  if (checkCopilotHooks || checkCodexHooks || checkClaudeMemory) {
    const keyFile = hookKeyPath();
    const expires = hookKeyExpiresAt(keyFile, undefined);
    const label = hookKeyLabel(keyFile);
    const memoryApi = [cpPaths.config, codexHookPaths(codexHome).config, claudeMemoryPaths().config]
      .map((path) => {
        try {
          return (JSON.parse(readIfExists(path) ?? "null") as Record<string, unknown> | null)?.["memoryApiUrl"];
        } catch {
          return undefined;
        }
      })
      .find((url): url is string => typeof url === "string");
    hookKeyLine =
      `${expires ? `expires ${expires}` : "no expiry recorded"}${label ? ` (${label})` : ""}; renewing does not ` +
      `revoke the old key: revoke it at ${keysConsoleUrl(memoryApi ?? opts.baseUrl)}`;
  }

  // --- --live, the doctor's one network call (opt-in): does ProofMEM still accept the hook key? --
  // Each installed hook target names its key file and memory API in its own config; they normally
  // share both, so one call answers for all of them.
  const liveLines: string[] = [];
  if (opts.live) {
    const targets = new Map<string, { memoryApiUrl: string; keyFile: string }>();
    const addTarget = (raw: string | null): void => {
      try {
        const config = JSON.parse(raw ?? "null") as Record<string, unknown> | null;
        const memoryApiUrl = config?.["memoryApiUrl"];
        const keyFile = config?.["hookTokenFile"];
        if (typeof memoryApiUrl === "string" && typeof keyFile === "string") {
          targets.set(`${memoryApiUrl}|${resolve(keyFile)}`, { memoryApiUrl, keyFile: resolve(keyFile) });
        }
      } catch {
        /* a broken config is the hooks checks' failure */
      }
    };
    if (checkCopilotHooks) addTarget(readIfExists(cpPaths.config));
    if (checkCodexHooks) addTarget(readIfExists(codexHookPaths(codexHome).config));
    if (opts.antigravity) {
      addTarget(readIfExists(join(antigravityInstallPaths(antigravityConfigHome(opts.antigravityHome)).pluginRoot, "harness-home.json")));
    }
    if (!targets.size) liveLines.push("no memory hooks are set up here, so there is no hook key to ask about");
    for (const target of targets.values()) {
      const result = await liveHookKeyStatus(target);
      liveLines.push(`hook key ${result.detail}`);
      const renew = "rerun the `init` that installed the hooks (for example `init --copilot --hooks`) to mint a new one";
      if (["expired", "revoked", "rejected", "refused"].includes(result.state)) {
        failures.push(`Hook key (live): ${result.detail}; the memory hooks get no memory with it. ${renew}`);
      } else if (result.state !== "valid") {
        warnings.push(`Hook key (live): could not check it: ${result.detail}`);
      }
    }
  }

  if (opts.antigravity) {
    const configHome = antigravityConfigHome(opts.antigravityHome);
    const { pluginRoot, legacyTokenFile } = antigravityInstallPaths(configHome);
    // The hooks read whichever file harness-home.json names, so that file is the one checked: the
    // shared hook key, or the plugin's own store from 0.2.x (still works; the next init moves it).
    const sharedKey = hookKeyPath();
    let keyFile = sharedKey;
    const manifestRaw = readIfExists(join(pluginRoot, "plugin.json"));
    const hooks = readIfExists(join(pluginRoot, "hooks.json"));
    const mcpRaw = readIfExists(join(pluginRoot, "mcp_config.json"));
    const localRaw = readIfExists(join(pluginRoot, "harness-home.json"));

    try {
      const manifest = JSON.parse(manifestRaw ?? "null") as Record<string, unknown> | null;
      if (manifest?.["name"] !== "proofmem") throw new Error("missing proofmem manifest");
    } catch {
      failures.push(`Antigravity plugin manifest is missing or invalid: ${pluginRoot}`);
    }
    if (hooks === null
        || !hooks.includes("node ./scripts/antigravity-hook.mjs session-start")
        || hooks.includes('node \\"./scripts/antigravity-hook.mjs')) {
      failures.push("Antigravity hooks are missing or use Windows-unsafe quoted script paths");
    }
    try {
      const mcp = JSON.parse(mcpRaw ?? "null") as Record<string, unknown> | null;
      const servers = mcp?.["mcpServers"] as Record<string, Record<string, unknown>> | undefined;
      const server = servers && Object.values(servers)[0];
      if (!server || typeof server["serverUrl"] !== "string") throw new Error("missing serverUrl");
      for (const forbidden of ["command", "args", "headers", "oauth", "env"]) {
        if (Object.hasOwn(server, forbidden)) throw new Error(`forbidden ${forbidden}`);
      }
      if (TOKEN_PATTERN.test(mcpRaw ?? "") || /authorization\s*["':=]+\s*["']?bearer\s+/i.test(mcpRaw ?? "")) {
        throw new Error("literal credential");
      }
    } catch (error) {
      failures.push(`Antigravity MCP config is not a tokenless native HTTP server (${(error as Error).message})`);
    }
    try {
      const local = JSON.parse(localRaw ?? "null") as Record<string, unknown> | null;
      if (typeof local?.["harnessHome"] !== "string") throw new Error("missing harnessHome");
      if (typeof local?.["hookTokenFile"] !== "string") throw new Error("missing hookTokenFile");
      const configured = resolve(String(local["hookTokenFile"]));
      if (configured !== resolve(sharedKey) && configured !== resolve(legacyTokenFile)) {
        throw new Error("hook token path is outside the installer-owned credential store");
      }
      keyFile = configured;
      if (configured === resolve(legacyTokenFile)) {
        warnings.push(
          `Antigravity hook key is still in its 0.2.x place, ${legacyTokenFile}; ` +
            `rerun \`init --antigravity\` to move it to ${sharedKey}, the key every hook target shares`
        );
      }
      harnessHome ??= String(local["harnessHome"]);
    } catch (error) {
      failures.push(`Antigravity local Harness config is missing or invalid (${(error as Error).message})`);
    }
    const hookToken = readIfExists(keyFile)?.trim() ?? "";
    if (!HOOK_KEY_SHAPE.test(hookToken)) {
      failures.push("Antigravity owner credential store is missing or invalid");
    }
    // The hook credential is bounded (90 days). Expired, every hook fails open with no memory, so
    // say so here rather than leaving the user to read 401 diagnostics in a session.
    // The date is the one recorded beside the key; a 0.2.x install has only its config's own.
    let configuredExpiry: unknown;
    try {
      configuredExpiry = (JSON.parse(localRaw ?? "null") as Record<string, unknown> | null)?.["hookTokenExpiresAt"];
    } catch {
      /* reported above */
    }
    const expiresAt = hookKeyExpiresAt(keyFile, configuredExpiry);
    const renew = "rerun `init --antigravity` to renew it";
    const expiry = hookKeyExpiry(expiresAt);
    if (expiry === "expired") {
      failures.push(`Antigravity hook credential expired at ${expiresAt}; ${renew}`);
    } else if (expiry === "soon") {
      warnings.push(`Antigravity hook credential expires at ${expiresAt}; ${renew}`);
    }
    // The egress guard runs before every command and edit; the adapter refuses them all without it.
    if (!existsSync(join(pluginRoot, "scripts", "egress-guard.mjs"))) {
      failures.push("Antigravity egress guard is not installed (a plugin from before it existed); rerun `init --antigravity`");
    }
    let missingMode: unknown;
    try {
      missingMode = (JSON.parse(localRaw ?? "null") as Record<string, unknown> | null)?.["egressMissingAllowlist"];
    } catch {
      /* reported above */
    }
    egressLines.push({
      target: "Antigravity",
      line: egressDoctor("Antigravity", "init --antigravity --egress-allowlist", missingMode, failures, warnings),
    });
    // Every hook runs the Harness core through bash. Without it they all fail open silently.
    const resolver = join(pluginRoot, "scripts", "resolve-bash.mjs");
    try {
      execFileSync(process.execPath, [resolver, "-c", "exit 0"], { stdio: "ignore", timeout: 15_000, windowsHide: true });
    } catch {
      failures.push(
        "Antigravity hooks cannot find bash (on Windows, install Git for Windows; WSL bash is not used)"
      );
    }
  }

  // --- The guard's signed IOC feed: one file for every agent's guard, so one line. ---------------
  let iocFeedLine: string | null = null;
  if (egressLines.length) {
    const feed = await iocFeedReport();
    iocFeedLine = feed.line;
    if (feed.warning) warnings.push(feed.warning);
  }

  if (checkHarnessHome) {
    if (!harnessHome) {
      failures.push("HARNESS_HOME is not set");
    } else {
      const marker = readIfExists(join(harnessHome, ".harness-generation"))?.trim();
      if (marker !== HARNESS_GENERATION) {
        failures.push(`HARNESS_HOME must point at ${HARNESS_GENERATION}`);
      }
    }
  }

  const repoMcpPath = join(opts.dir, ".mcp.json");
  const repoMcp = readIfExists(repoMcpPath);

  // --- ProofGit: asked for (--proofgit), or left by `bnl-harness proofgit` / `init --proofgit`. --
  const proofgit = proofgitStatus({
    explicit: opts.proofgit,
    repoMcp: { path: repoMcpPath, raw: repoMcp, asked: claudeCodeTarget(opts) },
    copilot: { path: cpPaths.mcpConfig, raw: cpRaw, asked: opts.copilot },
    codex: { path: configPath, raw: config, asked: opts.codex },
  });
  failures.push(...proofgit.failures);
  warnings.push(...proofgit.warnings);

  // The repo's .mcp.json is Claude Code's, and `init` / `proofgit` with --codex, --copilot or
  // --antigravity write none (0.4.3). So a missing one fails only when Claude Code is asked for
  // (--claude) or nothing else is set up here; otherwise Claude Code simply is not configured in
  // this repository. An installed Antigravity plugin and a user-level ProofGit entry count too.
  const antigravitySetUp = opts.antigravity || antigravityPluginInstalled(antigravityConfigHome(opts.antigravityHome));
  const otherAgentSetUp = checkCodex || checkCodexHooks || checkCopilot || antigravitySetUp || proofgit.userLevel;
  const repoMcpRequired = opts.claude || !otherAgentSetUp;
  if (repoMcp === null) {
    if (repoMcpRequired) failures.push(`${repoMcpPath} is missing; run \`init\` in this repo`);
  } else if (hasLiteralBearer(withoutKeyHelper(repoMcp))) {
    failures.push(`${repoMcpPath} contains a literal bearer credential`);
  } else if (!hasHttpMcpServer(repoMcp)) {
    failures.push(`${repoMcpPath} has no HTTP MCP server; run \`init\` in this repo`);
  }

  console.log("bnl-harness doctor");
  if (checkCodex) {
    console.log(`  Codex config  ${failures.some((v) => v.startsWith("Codex config") || v.startsWith("missing Codex")) ? "FAIL" : "ok"}`);
  } else if (!opts.antigravity) {
    console.log("  Codex config  not set up (skipped); run `init --codex` to add Codex");
  }
  if (checkCodexHooks) {
    const codexHooksLine = failures.some((v) => v.startsWith("Codex hook"))
      ? "FAIL"
      : codexPending.length
        ? `installed, not active yet: ${codexPending.length} waiting for approval in Codex`
        : "ok";
    console.log(`  Codex hooks   ${codexHooksLine}`);
  }
  if (checkClaudeMemory) {
    console.log(`  Claude hooks  ${failures.some((v) => v.startsWith("Claude Code memory") || v.includes(CLAUDE_MEMORY_ID)) ? "FAIL" : "ok"}`);
  }
  if (checkClaudeGuard) {
    console.log(`  Claude guard  ${failures.some((v) => v.startsWith("Claude Code egress")) ? "FAIL" : "ok"}`);
  }
  if (checkBackstop) {
    console.log(`  git backstop  ${failures.some((v) => v.startsWith("git backstop")) ? "FAIL" : "ok"}`);
  }
  if (checkCopilot) {
    console.log(`  Copilot       ${failures.some((v) => v.startsWith("Copilot")) ? "FAIL" : "ok"}`);
    if (cpInstructions) {
      const shown = { ok: "ok", missing: "missing (rerun `init --copilot`)", foreign: "not ours (left alone)", stale: "out of date (rerun `init --copilot`)" };
      console.log(`  instructions  ${shown[cpInstructions]}`);
    }
    // Information only: GitHub's Copilot Memory is a GitHub account setting the doctor cannot read.
    console.log(`  memory        ${oneLine(copilotMemoryAdvice())}`);
  } else if (!opts.antigravity) {
    console.log("  Copilot       not set up (skipped); run `init --copilot` to add Copilot");
  }
  if (opts.antigravity) {
    console.log(`  Antigravity   ${failures.some((v) => v.startsWith("Antigravity")) ? "FAIL" : "ok"}`);
  }
  if (new Set(egressLines.map((e) => e.line)).size === 1) {
    console.log(`  egress        ${(egressLines[0] as { line: string }).line}`);
  } else {
    for (const e of egressLines) console.log(`  egress        ${e.target}: ${e.line}`);
  }
  if (iocFeedLine !== null) console.log(`  IOC feed      ${iocFeedLine}`);
  if (proofgit.checked) {
    console.log(`  ProofGit      ${failures.some((v) => v.startsWith("ProofGit")) ? "FAIL" : "ok"}`);
  } else {
    console.log("  ProofGit      not set up (skipped); run `bnl-harness proofgit` to add it");
  }
  if ((checkCodex && codexTokenMode) || opts.antigravity || checkCopilotHooks || checkCodexHooks || checkClaudeMemory) {
    console.log(`  credential    ${failures.some((v) => v.includes("credential store")) ? "FAIL" : "ok"}`);
  } else if (checkCodex) {
    console.log(`  credential    none needed (Codex signs in with OAuth: codex mcp login ${codexServer})`);
  } else {
    console.log("  credential    none needed (Claude Code and VS Code sign in with OAuth)");
  }
  if (hookKeyLine) console.log(`  hook key      ${oneLine(hookKeyLine)}`);
  for (const line of liveLines) console.log(`  live check    ${oneLine(line)}`);
  if (door) {
    // decide()'s reason names the repository and the door file, e.g. "ai-portal is not in the pilot list (bnl)".
    const skipped = door.route !== "proofmem" ? "; the memory hooks add nothing in this repository" : "";
    console.log(`  door          ${door.source === "invalid" ? "FAIL" : oneLine(`${door.reason}${skipped}`)}`);
  }
  if (checkHarnessHome) {
    console.log(`  HARNESS_HOME  ${failures.some((v) => v.startsWith("HARNESS_HOME")) ? "FAIL" : "ok"}`);
  } else {
    console.log("  HARNESS_HOME  not set (optional)");
  }
  if (repoMcp === null && !repoMcpRequired) {
    console.log("  repo config   not set up (skipped); run `init --claude` to add Claude Code in this repo");
  } else {
    console.log(`  repo config   ${failures.some((v) => v.startsWith(repoMcpPath)) ? "FAIL" : "ok"}`);
  }
  // Gitea's CLI, for the proofgit-workflow skill: information only, never a failure (gt.ts).
  console.log(`  gt            ${oneLine(gtLine(gtStatus()))}`);
  for (const warning of warnings) console.log(`  WARN ${warning}`);
  if (failures.length) fail(`doctor found ${failures.length} problem(s):\n- ${failures.join("\n- ")}`);
  // Not a failure (nothing to rerun), but not healthy either: Codex runs no hook it has no approval for.
  const notActive = codexNotActiveVerdict(codexPending);
  console.log(notActive ? `\n${notActive}` : "\nInstallation is healthy.");
}

/**
 * Authenticate (unless given a token) and fetch the bundle.
 *
 * 🔴 `--dry-run` must request no mint at all, not merely discard a minted token afterwards --
 * `mint_token=1` mints for real, unconditionally, server-side, the moment the request lands
 * (Codex review, 2026-08-26: `--codex --dry-run` was minting a real, non-expiring credential
 * and then printing it in the "would write" preview, despite writing nothing to disk). Planning
 * still needs to show what a real run WOULD create, so planAll() below handles `opts.mintToken`
 * without requiring `bundle.token` to be present.
 */
type InstallBundle = HarnessBundle & { codexToken?: HarnessBundle["token"] };

/** True when this run installs memory hooks, which share one hook key (hookkey.ts). */
function needsHookKey(opts: Options): boolean {
  return opts.antigravity || opts.hooks;
}

/**
 * The mints of one run, in order. THE FIRST MINT IS THE HOOK KEY whenever the run installs hooks
 * (bundle.token), shared by every hook target. Since 2026-11-28 a Blue Note ID sign-in key may mint
 * exactly one key, the hook key, so a sign-in run mints once. --mint-token's Codex token is a
 * second, separate key (revoking one must not revoke the other), and only a console Harness connect
 * key (--token) may mint it: main() refuses --mint-token without --token before anyone signs in.
 * A refusal of this second mint names the hook key just minted, which is then never written.
 * (Plain `--codex` mints nothing since 0.3.0: Codex signs in with OAuth.)
 */
async function withCodexToken(opts: Options, credential: string, bundle: HarnessBundle): Promise<InstallBundle> {
  if (!needsHookKey(opts) || !(opts.explicitMintToken || opts.keyOnly) || opts.dryRun) return bundle;
  try {
    const second = await fetchBundle(opts.baseUrl, credential, { mintToken: true });
    return { ...bundle, codexToken: second.token };
  } catch (e) {
    if (e instanceof MintNotAllowedError && bundle.token) e.unsaved.push(bundle.token.label ?? "harness-bootstrap");
    throw e;
  }
}

/** The hook key: the run's first mint, when the run installs hooks. */
function hookKeyToken(bundle: InstallBundle, opts: Options): HarnessBundle["token"] {
  return needsHookKey(opts) ? bundle.token : undefined;
}

/** --mint-token's Codex token: the second mint when the run also installs hooks, else the only one. */
function codexEnvToken(bundle: InstallBundle, opts: Options): HarnessBundle["token"] {
  return needsHookKey(opts) ? bundle.codexToken : bundle.token;
}

/**
 * What a 403 mint_not_allowed means, as one paragraph: what happened, the console path to a key
 * that may mint, and --token. The server's reason is shown on one line with token shapes redacted;
 * no key is ever printed.
 */
function mintNotAllowedMessage(opts: Options, e: MintNotAllowedError): string {
  const reason = e.reason ? ` ProofMEM said: "${redactTokenShapes(oneLine(e.reason)).slice(0, 300)}"` : "";
  const what = opts.token
    ? e.unsaved.length
      ? "ProofMEM minted the hook key, then refused the second key this run needs (--mint-token's Codex token) with 403 mint_not_allowed."
      : "ProofMEM would not mint a key with the key given to --token (403 mint_not_allowed): only a console Harness connect key may mint."
    : "Blue Note ID signed you in, but ProofMEM would not let this sign-in mint the memory hooks' key (403 mint_not_allowed). " +
      "A sign-in may mint one hook key, right after signing in.";
  const unsaved = e.unsaved.length
    ? `\nThe key minted before the refusal (labelled "${e.unsaved.map((l) => oneLine(l).slice(0, 120)).join('", "')}") was not saved; ` +
      `revoke it at ${keysConsoleUrl(opts.baseUrl)}.`
    : "";
  return (
    `${what}${reason}\n` +
    `Get a key that may mint: open the ProofMEM console's Harness page, ${harnessConsoleUrl(opts.baseUrl)}, and choose\n` +
    "Mint harness token. Then run this command again with --token <that key>. Nothing was written." +
    unsaved
  );
}

async function getBundle(opts: Options): Promise<InstallBundle> {
  const mintToken = opts.mintToken && !opts.dryRun;
  if (opts.token) {
    log(`Using the token supplied on the command line (skipping login).`);
    let bundle = await fetchBundle(opts.baseUrl, opts.token, { mintToken });
    if (keyOnlyServer(bundle) && keyOnlyNeedsMcpKey(opts)) {
      // A key-only server (self-host lab F32): no host can sign in, so the run mints the MCP key that
      // --mint-token would, for Claude Code (keyonly.ts) and Codex alike. Not on a --dry-run (getBundle's
      // rule above): the preview plans the files with a placeholder.
      opts.keyOnly = true;
      opts.mintToken = true;
      if (opts.codex) opts.explicitMintToken = true;
      log("This ProofMEM takes keys only (no sign-in): each agent gets a key in an owner-only file on this machine.");
      // Refuse an in-repo key file BEFORE minting, so a refusal never leaves a live, unsaved key behind.
      if (claudeCodeTarget(opts) && pathInside(opts.dir, mcpKeyPath())) {
        fail(
          `PROOFMEM_HOME puts Claude Code's MCP key at ${mcpKeyPath()}, inside ${opts.dir}. A key never goes in a\n` +
            "repository: point PROOFMEM_HOME outside it (or unset it for ~/.proofmem) and run init again. Nothing was minted."
        );
      }
      if (!opts.dryRun && !bundle.token) bundle = await fetchBundle(opts.baseUrl, opts.token, { mintToken: true });
    }
    return withCodexToken(opts, opts.token, bundle);
  }

  log(`Discovering ${opts.baseUrl}…`);
  let meta: Awaited<ReturnType<typeof discover>>;
  try {
    meta = await discover(opts.baseUrl);
  } catch (e) {
    // A key-only self-hosted ProofMEM serves no OAuth metadata: say what to do instead of a bare 404.
    if (/^protected-resource metadata: 404\b/.test((e as Error).message)) {
      fail(keyOnlySignInMessage(opts.baseUrl, harnessConsoleUrl(opts.baseUrl)));
    }
    throw e;
  }
  const clientId = await registerClient(meta, opts.clientId);

  let tokens: TokenResponse;
  try {
    tokens = opts.device
      ? await authorizeViaDevice({
          meta, clientId, scope: DEFAULT_SCOPE, resource: `${opts.baseUrl}/mcp`,
          timeoutMs: opts.timeoutMs ?? undefined, log,
        })
      : await authorizeViaBrowser({
          meta, clientId, scope: DEFAULT_SCOPE, resource: `${opts.baseUrl}/mcp`,
          timeoutMs: opts.timeoutMs ?? undefined, openBrowser: opts.openBrowser, log,
        });
  } catch (e) {
    // No token was issued, so there is no refresh grant to end here.
    if (e instanceof AccessDeniedError) fail(signInRefusedMessage(opts.baseUrl, e.flow));
    throw e;
  }

  // The sign-in's refresh token is never used: end it on every way out of here, success or not
  // (see revokeRefreshToken). Before fail(), too — fail() exits without running a finally.
  const endSignIn = async (): Promise<void> => {
    if (!tokens.refresh_token) return;
    if (!(await revokeRefreshToken(meta, clientId, tokens.refresh_token))) {
      log(
        "Note: the server did not confirm ending this sign-in's refresh grant. This CLI never uses it;\n" +
          "      it lapses on its own when it expires (through proofmem.com, within 35 days)."
      );
    }
  };

  log("Signed in. Resolving your memory tenant…");
  let tenantToken: string;
  try {
    // Through the proofmem.com gateway the access token already is the tenant key; only a Blue
    // Note ID token is exchanged (see tenantTokenForSignIn).
    tenantToken = await tenantTokenForSignIn(opts.baseUrl, tokens.access_token);
  } catch (e) {
    await endSignIn();
    if (e instanceof SubscriptionRequiredError) {
      // Authenticated fine — they just do not have the product. Say that, and say where to
      // go, rather than leaving them re-trying a login that already worked.
      fail(
        `${e.message}\n\n` +
          `Your Blue Note Account signed in successfully — it just has no ProofMEM\n` +
          `subscription attached. Start one at ${opts.baseUrl}/pricing.php`
      );
    }
    if (e instanceof IdentityIncompleteError) {
      // Same shape of mistake as above: the login worked. Do not let this read as an auth
      // failure, or the user re-runs `init` forever against a problem no login can fix.
      fail(
        `${e.message}\n\n` +
          `Your Blue Note Account signed in successfully — the sign-in itself is not the problem,\n` +
          `so running this again will not help until the account or client scope is corrected.`
      );
    }
    throw e;
  }
  try {
    return await withCodexToken(opts, tenantToken, await fetchBundle(opts.baseUrl, tenantToken, { mintToken }));
  } finally {
    await endSignIn();
  }
}

/**
 * What an `access_denied` from the token endpoint means (AccessDeniedError). Through proofmem.com
 * the gateway answers it for a Blue Note ID sign-in that WORKED, when the account has no ProofMEM
 * subscription or no verified email; printed raw it read as a failed login and sent people round
 * the sign-in again. On the device flow the request may also have been declined. Nothing from the
 * server's response is echoed.
 */
function signInRefusedMessage(baseUrl: string, flow: AccessDeniedError["flow"]): string {
  const opening = flow === "device"
    ? `${baseUrl} would not issue a ProofMEM key for this sign-in (access_denied).\n` +
      `The cause is one of:\n` +
      `  - The request was declined on the approval page.\n`
    : `Blue Note ID signed you in, but ${baseUrl} would not issue a ProofMEM key\n` +
      `for this account (access_denied). Signing in again will not change that. The cause is one of:\n`;
  return (
    opening +
    `  - The account has no ProofMEM subscription. Start one at ${baseUrl}/pricing.php\n` +
    `  - The Blue Note ID has no verified email address. Verify it at ${BLUE_NOTE_ID_URL}\n` +
    `Then run this command again.`
  );
}

/** The server's expiry ("2027-01-01 00:00:00Z" or ISO) as ISO-8601, or undefined if unparseable. */
function isoExpiry(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const at = Date.parse(raw.trim().replace(" ", "T"));
  return Number.isNaN(at) ? undefined : new Date(at).toISOString();
}

/**
 * The hook key this run replaces, when it replaces one (the key file held a key and gets a new one):
 * its recorded expiry and console label. Only the old value's shape is looked at; it is never kept,
 * shown or sent.
 */
function replacedHookKey(changes: FileChange[]): { expiresAt?: string; label?: string } | null {
  const file = hookKeyPath();
  const key = changes.find((c) => c.path === file && !c.skipped);
  if (!key || key.before === null || key.after === null || !HOOK_KEY_SHAPE.test(key.before.trim())) return null;
  if (key.before.trim() === key.after.trim()) return null;
  const meta = changes.find((c) => c.path === hookKeyMetaPath(file))?.before ?? null;
  let expiresAt: unknown;
  try {
    expiresAt = (JSON.parse(meta ?? "null") as Record<string, unknown> | null)?.["expiresAt"];
  } catch {
    /* no readable record: the expiry is unknown */
  }
  return {
    expiresAt: typeof expiresAt === "string" ? oneLine(expiresAt).slice(0, 40) : undefined,
    label: meta === null ? undefined : hookKeyLabel(file, meta),
  };
}


/** Everything this run would write, as data. Nothing here touches the filesystem twice. */
function planAll(
  bundle: InstallBundle,
  opts: Options,
  egress: EgressPlan | null = null,
  guard: GuardMatchers | null = null
): FileChange[] {
  const changes: FileChange[] = [];

  // --- The tokenless repo config, Claude Code's: the whole point of the tool. ------------
  let servers = bundle.mcp_json.mcpServers;
  if (opts.serverName) {
    const [firstKey] = Object.keys(servers);
    if (firstKey) servers = { [opts.serverName]: servers[firstKey] };
  }
  if (opts.keyOnly) {
    // A key-only server: Claude Code reads its key through the helper (keyonly.ts); the entry still
    // carries no key and no per-user path, so .mcp.json stays safe to commit.
    const [firstKey] = Object.keys(servers);
    if (firstKey) servers = { ...servers, [firstKey]: keyOnlyClaudeEntry(servers[firstKey]) };
  }
  if (claudeCodeTarget(opts)) {
    const mcpPath = join(opts.dir, ".mcp.json");
    changes.push(planMcpJson(mcpPath, readIfExists(mcpPath), servers));
  }
  const serverName = opts.serverName ?? Object.keys(servers)[0] ?? "proofmem";
  const codexHome = codexHomeDir();

  // --- Codex: OAuth by default (tokenless block); the token flavour only with --mint-token. ---
  if (opts.codex) {
    const cfg = join(codexHome, "config.toml");
    changes.push(
      planCodexConfig(
        cfg,
        readIfExists(cfg),
        serverName,
        bundle.endpoint.mcp_url,
        opts.explicitMintToken ? TOKEN_ENV_VAR : null
      )
    );
    if (opts.skills) changes.push(...planSkillsInstall(codexSkillsRoot(), "proofmem", "codex"));
  }

  // --- Optional: real credentials, for what cannot sign in. -------------------------------
  //
  // 🔴 NEVER a repo-tree write, not even .claude/settings.local.json (Codex review,
  // 2026-08-26: that file used to carry the literal token so the VS Code extension's editor
  // button -- which launches `claude` without sourcing a shell env file -- could see it). Per
  // the bundle's own declared auth split (bundle.auth.oauth_hosts/token_hosts), Claude Code
  // and VS Code are OAuth-capable and need no token at all; minting exists for Codex/CI, which
  // read ~/.codex/.env, a user-level file outside every repo. A VS Code user who wants the
  // token-based flow no longer gets an editor-button shortcut -- they get OAuth instead, which
  // is the tokenless path this tool exists to make the default.
  //
  // opts.mintToken alone gates this (not bundle.token): a --dry-run never requests a mint
  // (see getBundle()), so bundle.token is never present here during a preview, but the preview
  // must still show what a real run would create -- with an inert placeholder standing in for
  // the value, and every such change marked `sensitive` so report() never echoes it either way.
  let hookKey: { file: string; expiresAt?: string; label?: string } | null = null;
  if (opts.mintToken) {
    const minted = bundle.token?.value;
    if (!opts.dryRun && !minted) {
      fail(
        "--mint-token/--hooks/--antigravity was requested but the server returned no token; " +
          "refusing to write a placeholder in place of a real credential."
      );
    }
    const tokenValue = minted ?? "<minted on --apply, not shown here>";

    // --mint-token writes the Codex env file (with or without --codex). The memory hooks by
    // themselves do not create or modify Codex files: their key belongs only to hook subprocesses.
    if (opts.explicitMintToken) {
      const codexToken = codexEnvToken(bundle, opts)?.value;
      if (!opts.dryRun && !codexToken) {
        fail("--mint-token was requested but the server returned no Codex token; refusing to write a placeholder.");
      }
      const envPath = join(codexHome, ".env");
      changes.push(
        planEnvVar(envPath, readIfExists(envPath), TOKEN_ENV_VAR, codexToken ?? tokenValue, LEGACY_TOKEN_ENV_VARS)
      );
    }

    // A key-only server: Claude Code's MCP key, read by its headersHelper (keyonly.ts). The same key
    // as Codex's when both are configured: one MCP key per machine, separate from the hook key.
    if (opts.keyOnly && claudeCodeTarget(opts)) {
      const mcpKey = codexEnvToken(bundle, opts)?.value;
      if (!opts.dryRun && !mcpKey) {
        fail("this ProofMEM takes keys only, but the server returned no MCP key; refusing to write a placeholder.");
      }
      const file = mcpKeyPath();
      changes.push(
        planCredentialFile(
          file,
          readIfExists(file),
          mcpKey ?? tokenValue,
          "ProofMEM MCP key for Claude Code: owner-only, read by the 'headersHelper' in .mcp.json, never in a repo"
        )
      );
    }

    // The hook key, one file for every hook target (hookkey.ts), planned before the targets that
    // read it, so a run that fails part-way never registers a hook with no key to read.
    if (needsHookKey(opts)) {
      const hook = hookKeyToken(bundle, opts);
      if (!opts.dryRun && !hook?.value) {
        fail("--hooks/--antigravity was requested but the server returned no hook key; refusing to write a placeholder.");
      }
      const file = hookKeyPath();
      changes.push(
        planCredentialFile(
          file,
          readIfExists(file),
          hook?.value ?? tokenValue,
          "ProofMEM hook key: owner-only, read only by the memory hooks, and separate from every MCP sign-in"
        )
      );
      hookKey = { file, expiresAt: isoExpiry(hook?.expires_at), label: hook?.label };
      // Its expiry, recorded once beside it, so every target reports the date of the key it reads.
      const meta = hookKeyMetaPath(file);
      changes.push({ path: meta, before: readIfExists(meta), after: hookKeyMeta(hookKey.expiresAt, hookKey.label) });
    }
  }

  // --- The egress allowlist: only with --egress-allowlist, and only ever added to. --------
  // Planned before the guard targets, which record whether the machine has one after this run.
  if (opts.egressAllowlist && egress?.proposal) {
    const change = planEgressAllowlist(egress.file, egress.before, egress.proposal.add);
    if (change) changes.push(change);
  }
  const egressFile = egress?.file ?? egressAllowlistPath();
  const egressMissing = egressMissingMode(plannedContent(changes, egressFile, readIfExists));

  // --- Copilot: a tokenless user-level server and the skills; with --hooks, the memory hooks and
  // the egress guard. --------------------------------------------------------------------------
  if (opts.copilot) {
    changes.push(
      ...planCopilotInstall({
        home: copilotHome(opts.copilotHome),
        serverName,
        mcpUrl: bundle.endpoint.mcp_url,
        skills: opts.skills,
      })
    );
    if (opts.hooks && hookKey) {
      changes.push(
        ...planCopilotHooks({
          home: copilotHome(opts.copilotHome),
          hookTokenFile: hookKey.file,
          memoryApiUrl: memoryApiUrlFor(bundle.endpoint.mcp_url),
          egressMissingAllowlist: egressMissing,
        })
      );
    }
  }

  // --- Claude Code: with --egress-guard, the local plugin (Claude Code enables it after apply). --
  if (opts.egressGuard) {
    if (!guard) throw new Error("internal: --egress-guard planned without the guard's matchers");
    changes.push(...planClaudeGuard({ matchers: guard, egressMissingAllowlist: egressMissing }));
  }

  // --- Claude Code: with --hooks, the memory plugin (Claude Code enables it after apply). ------
  if (opts.claude && opts.hooks && hookKey) {
    changes.push(...planClaudeMemory({ hookTokenFile: hookKey.file, memoryApiUrl: memoryApiUrlFor(bundle.endpoint.mcp_url) }));
  }

  // --- The git backstop: with --git-backstop, its folder (core.hooksPath is set after apply). ---
  if (opts.gitBackstop) {
    changes.push(...planBackstop({ git: gitRunner(), egressMissingAllowlist: egressMissing }));
  }

  // --- Codex: with --hooks, the memory hooks and the egress guard (config and skills above). ---
  if (opts.codex && opts.hooks && hookKey) {
    changes.push(
      ...planCodexHooks({
        home: codexHomeDir(),
        hookTokenFile: hookKey.file,
        memoryApiUrl: memoryApiUrlFor(bundle.endpoint.mcp_url),
        egressMissingAllowlist: egressMissing,
      })
    );
  }

  // --- Antigravity: the plugin, whose hooks read the same hook key. -----------------------
  if (opts.antigravity && hookKey) {
    changes.push(...planAntigravityInstall({
      configHome: antigravityConfigHome(opts.antigravityHome),
      harnessHome: opts.harnessHome as string,
      mcpUrl: bundle.endpoint.mcp_url,
      serverName,
      hookTokenFile: hookKey.file,
      verifyGate: opts.verifyGate,
      egressMissingAllowlist: egressMissing,
    }));
  }

  // --- The egress guard's IOC feed setting: --ioc-feed, or off for a guard on a self-hosted install. --
  {
    const installsGuard =
      opts.egressGuard || opts.gitBackstop || (opts.hooks && (opts.copilot || opts.codex)) || opts.antigravity;
    const feed = planIocFeedSetting({ explicit: opts.iocFeed, baseUrl: opts.baseUrl, installsGuard });
    if (feed) changes.push(feed);
  }

  // --- Optional: materialize the hosted routing the console edits. -----------------------
  if (opts.harnessHome && bundle.routing) {
    const dir = join(opts.harnessHome, "state", "routing");
    if (bundle.routing.providers_yaml) {
      const p = join(dir, "providers.server.yaml");
      changes.push(planRoutingFile(p, readIfExists(p), bundle.routing.providers_yaml));
    }
    if (bundle.routing.profiles_yaml) {
      const p = join(dir, "profiles.server.yaml");
      changes.push(planRoutingFile(p, readIfExists(p), bundle.routing.profiles_yaml));
    }
  }

  // --- Optional: ProofGit, the planner `bnl-harness proofgit` runs, on top of this plan. -----
  // It reads each file as the ProofMEM part leaves it, and the fold makes one change per file.
  // No skills of its own here: the ProofMEM part above already installs all the product skills.
  if (opts.proofgit) {
    const proofgit = planProofgitInstall({
      base: opts.proofgitUrl,
      dir: claudeCodeTarget(opts) ? opts.dir : null,
      codexConfig: opts.codex ? join(codexHome, "config.toml") : null,
      codexSkills: null,
      copilotConfig: opts.copilot ? copilotPaths(copilotHome(opts.copilotHome)).mcpConfig : null,
      copilotSkills: null,
      read: (p) => plannedContent(changes, p, readIfExists),
    });
    return foldChanges(changes, proofgit);
  }

  return changes;
}

/**
 * The secret guard applies to REPO files only. `~/.codex/.env` is the one place a minted
 * token is supposed to live — asserting against it would forbid the very thing `--mint-token`
 * is for. Nothing else is exempt: in particular, no path under `opts.dir` (the target repo)
 * ever qualifies, which is what makes this guard meaningful rather than a formality.
 */
function assertNoSecret2(c: FileChange, opts: Options): void {
  const allowedCredentialStores = new Set<string>();
  if (opts.explicitMintToken) {
    allowedCredentialStores.add(join(codexHomeDir(), ".env"));
  }
  if (needsHookKey(opts)) allowedCredentialStores.add(hookKeyPath());
  if (opts.keyOnly && claudeCodeTarget(opts)) {
    // Claude Code's MCP key on a key-only server (keyonly.ts), and only outside the repository: a
    // PROOFMEM_HOME pointed into opts.dir must still be refused like any other repo file.
    const keyFile = mcpKeyPath();
    if (!pathInside(opts.dir, keyFile)) allowedCredentialStores.add(keyFile);
  }
  if (allowedCredentialStores.has(c.path)) return;
  assertNoSecret(c);
}

function report(changes: FileChange[], opts: Options, bundle: HarnessBundle): void {
  console.log("");
  console.log(`  tenant   ${bundle.tenant.slug || bundle.tenant.id}`);
  console.log(`  endpoint ${bundle.endpoint.mcp_url}`);
  if (bundle.routing?.source) console.log(`  routing  ${bundle.routing.source}`);
  if (opts.proofgit) console.log(`  proofgit ${proofgitMcpUrl(opts.proofgitUrl)}`);
  console.log("");
  printChanges(changes, opts.dryRun);
}

/**
 * One line per planned change, and in --dry-run the new contents (never a credential's).
 * `showContent` can leave long, fixed files (the product skills) out of the preview; `footer` false
 * lets the caller print its own closing line.
 */
function printChanges(
  changes: FileChange[],
  dryRun: boolean,
  { showContent = () => true, footer = true }: { showContent?: (c: FileChange) => boolean; footer?: boolean } = {}
): void {
  for (const c of changes) {
    if (c.skipped) {
      console.log(`  SKIP   ${c.path}\n         ${c.skipped.split("\n").map(oneLine).join("\n         ")}`);
      continue;
    }
    console.log(`  ${isNoop(c) ? "same  " : c.remove ? "remove" : c.before === null ? "create" : "update"} ${c.path}`);
    if (c.notice) console.log(`         NOTICE ${c.notice}`);
    if (isNoop(c)) continue;
    if (dryRun && c.after && showContent(c)) {
      // Sensitive changes never echo `after` -- not the real value on an apply preview, and
      // not even the inert placeholder, so a dry-run's output looks identical either way and
      // teaches nobody to expect a real secret to show up here (Codex review, 2026-08-26).
      // A merged config is shown whole, and the servers this CLI does not own may carry a token.
      const shown = c.sensitive ? "[redacted — holds a credential; not shown]" : redactTokenShapes(c.after);
      const body = shown.split("\n").map((l) => `         │ ${l}`).join("\n");
      console.log(body.replace(/\n\s+│\s*$/, ""));
    }
  }
  console.log("");
  if (dryRun && footer) console.log("  --dry-run: nothing was written.\n");
}

function printNextSteps(
  bundle: InstallBundle,
  opts: Options,
  changes: FileChange[],
  egress: EgressPlan | null = null,
  claudeGuard: ClaudeGuardOutcome | null = null,
  backstop: BackstopOutcome | null = null,
  claudeMemory: ClaudeGuardOutcome | null = null
): void {
  console.log("Done.\n");
  let step = 0;
  const next = (): string => `${(step += 1)}.`;
  if (claudeCodeTarget(opts) && opts.keyOnly) {
    console.log("  This ProofMEM takes keys only, so Claude Code reads its key from an owner-only file:");
    console.log(`  ${mcpKeyPath()}, through the 'headersHelper' in .mcp.json. The file .mcp.json carries`);
    console.log("  no key and no path of yours, so it is safe to commit; each developer runs init for their own key.");
    console.log("  The helper runs `node`, so node must be on the PATH Claude Code starts with.");
    if ((process.env["PROOFMEM_HOME"] ?? "").trim()) {
      console.log("  PROOFMEM_HOME is set in this shell: Claude Code must see the same value (set it where your");
      console.log("  editor or terminal starts), or its helper looks in ~/.proofmem and the server fails to connect.");
    }
    console.log("");
  } else if (claudeCodeTarget(opts)) {
    console.log("  Your .mcp.json carries no token — OAuth-capable hosts authenticate on first use");
    console.log("  and keep their own credentials. It is safe to commit.\n");
    console.log(`  ${next()} Open ${opts.dir} in your editor`);
    console.log(`  ${next()} The '${Object.keys(bundle.mcp_json.mcpServers)[0]}' server appears automatically`);
  }
  const codexToken = codexEnvToken(bundle, opts);
  if (codexToken && opts.explicitMintToken) {
    const expiry = codexToken.expires_at ? `, expires ${codexToken.expires_at}` : "";
    console.log(
      `  ${next()} A token was minted into ${TOKEN_ENV_VAR} — it is in your Codex env file, not this repo${expiry}`
    );
  } else if (opts.codex) {
    const serverName = opts.serverName ?? Object.keys(bundle.mcp_json.mcpServers)[0] ?? "proofmem";
    console.log(`  ${next()} Sign Codex in once: codex mcp login ${serverName}`);
    console.log("     (a browser opens; Codex keeps the credential, so nothing secret is written here)");
  }
  if (opts.keyOnly && (opts.copilot || opts.antigravity)) {
    console.log("  NOTE This ProofMEM takes keys only, and this version does not yet give Copilot or Antigravity");
    console.log("       MCP a key: their 'mem' server will ask for a sign-in that this server does not offer.");
    console.log("       Their memory hooks work (they read the hook key).");
  }
  if (opts.copilot) {
    const serverName = opts.serverName ?? Object.keys(bundle.mcp_json.mcpServers)[0] ?? "proofmem";
    const cpPaths = copilotPaths(copilotHome(opts.copilotHome));
    console.log(`  Copilot: the '${serverName}' server is in ${cpPaths.mcpConfig}.`);
    const instructions = changes.find((c) => c.path === cpPaths.instructions);
    console.log(instructions?.skipped
      ? `     Instructions: ${cpPaths.instructions} was left alone (see SKIP above), so Copilot gets no ProofMEM usage guidance.`
      : `     Instructions: ${cpPaths.instructions} tells Copilot how to use the memory.`);
    console.log("     Quit VS Code completely and start it again: Copilot reads its instructions only when it starts,");
    console.log("     and Developer: Reload Window is not enough. Then start a Copilot chat in Agent mode (Ask mode");
    console.log("     offers no MCP tools) and send a message:");
    console.log(`     Copilot starts '${serverName}' for that chat and VS Code asks to authenticate. Choose Allow`);
    console.log("     and sign in in the browser. (Starting it from MCP: List Servers fails until a chat has had");
    console.log("     its first message.)");
    console.log("     Run `bnl-harness doctor --copilot` in each repo you use with Copilot: it names the");
    console.log("     repo settings Copilot obeys that user config cannot override.");
  }
  const hook = hookKeyToken(bundle, opts);
  const hookExpiry = hook?.expires_at ? `; it expires ${hook.expires_at}` : "";
  if (opts.copilot && opts.hooks) {
    console.log(`  Copilot memory hooks: registered in ${copilotPaths(copilotHome(opts.copilotHome)).hooks}.`);
    console.log("     At session start they add this repository's ProofMEM memory, and on each prompt the notes");
    console.log("     it needs. They only read: nothing is written to ProofMEM. They take effect after the restart.");
    console.log(`     Their hook key is in ${hookKeyPath()}: owner-only, never in MCP config${hookExpiry}.`);
    console.log("     To renew it, run this same command again (`doctor --copilot` warns 14 days ahead).");
    const cpHooks = copilotPaths(copilotHome(opts.copilotHome));
    console.log(isCopilotEgressSkipped(changes)
      ? "     The egress guard Copilot already runs (named in the plan above) was left as it is."
      : `     The egress guard is registered in ${cpHooks.egressHooks}: the Copilot CLI asks it before each tool call,`);
    if (!isCopilotEgressSkipped(changes)) {
      console.log("     and a call it refuses does not run. Copilot cannot ask you, so what it would ask about is refused.");
    }
    console.log(`     ${COPILOT_VSCODE_GAP},`);
    console.log(opts.gitBackstop || backstopInstalled()
      ? "     so there the guard is no reliable block; the git backstop still checks every git push."
      : "     so there the guard is no reliable block: add `--git-backstop`, which checks every git push.");
  }
  if (opts.codex && opts.hooks) {
    console.log(`  Codex memory hooks: registered in ${codexHookPaths(codexHomeDir()).hooks}, after any hooks already there.`);
    const guarded = !isCodexEgressSkipped(changes);
    console.log("     Codex runs a hook only once you approve it: start `codex` in a terminal and approve the");
    console.log(guarded
      ? "     two ProofMEM memory hooks and the egress guard in its hook review (`doctor --codex` warns until"
      : "     two ProofMEM hooks in its hook review (`doctor --codex` warns until");
    console.log(guarded
      ? "     each approval is on record). Until the guard is approved, Codex checks no command it runs."
      : "     an approval is on record). The egress guard already in that file was left as it is.");
    console.log("     At session start they add this repository's ProofMEM memory, and on each prompt the notes");
    console.log("     it needs. They only read: nothing is written to ProofMEM.");
    console.log(`     Their hook key is in ${hookKeyPath()}: owner-only, never in MCP config${hookExpiry}.`);
    console.log("     To renew it, run this same command again (`doctor --codex` warns 14 days ahead).");
  }
  if (claudeMemoryPlanned(changes)) printClaudeMemorySteps(claudeMemory, next, hookExpiry);
  if (opts.skills && (opts.copilot || opts.codex)) {
    console.log(`  Skills: ${PRODUCT_SKILLS.join(", ")} installed for ${[opts.codex && "Codex", opts.copilot && "Copilot"].filter(Boolean).join(" and ")}.`);
  }
  if (hook && opts.antigravity) {
    console.log(`  ${next()} Restart Antigravity, enable the ProofMEM plugin, then authenticate its MCP server.`);
    console.log(`     Its hooks' key is in ${hookKeyPath()}: owner-only, shared by every hook target, and never`);
    console.log(`     placed in MCP config${hookExpiry}.`);
    console.log("     To renew it, run this same command again (`doctor --antigravity` warns 14 days ahead).");
    console.log(opts.verifyGate
      ? "     The stop-time verify gate is ON: the open project's build/test/lint runs when the agent stops."
      : "     The stop-time verify gate is off; pass --verify-gate to run the project's build/test on stop.");
  }
  if (opts.egressGuard) printClaudeGuardSteps(changes, claudeGuard, next);
  if (opts.gitBackstop) printBackstopSteps(changes, backstop, backstopPlannedIocOnly(changes));
  if (egress) printEgressSteps(egress, opts, changes);
  // A renewal replaced a hook key. ProofMEM has no call for a key to revoke itself, so the old one
  // keeps working until it expires: say where to revoke it, by its recorded expiry and label.
  const replaced = replacedHookKey(changes);
  if (replaced) {
    const until = replaced.expiresAt ? ` until it expires (${replaced.expiresAt})` : " until it expires";
    const which = replaced.label ? `"${replaced.label}"` : "\"harness-bootstrap\" and the date it was minted";
    console.log("  The previous hook key is not revoked: ProofMEM has no way for a key to revoke itself, so it");
    console.log(`     keeps working${until}. To cut it off now, revoke it in the ProofMEM console at`);
    console.log(`     ${keysConsoleUrl(bundle.endpoint.mcp_url)}: the key labelled ${which}.`);
  }
  if (opts.proofgit) printProofgitNextSteps(opts, claudeCodeTarget(opts));
  const notes = changes.filter((c) => c.note && !isNoop(c));
  const claudeNote = claudeCodeNote(opts);
  if (notes.length || claudeNote) {
    console.log("");
    for (const c of notes) console.log(`  NOTE ${c.path}: ${c.note}`);
    if (claudeNote) console.log(`  NOTE ${claudeNote}`);
  }
  console.log("");
}

async function version(): Promise<string> {
  try {
    const pkg = await import("node:fs").then((fs) =>
      JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"))
    );
    return String(pkg.version ?? "0.0.0");
  } catch {
    return "0.0.0";
  }
}

function log(msg: string): void {
  console.log(msg);
}

/** `--ioc-feed <on|off|https URL>`, or the parse error as a usage failure. */
function parseIocFeedArg(value: string): IocFeedChoice {
  try {
    return parseIocFeedOption(value);
  } catch (error) {
    fail((error as Error).message);
  }
}

function fail(msg: string): never {
  console.error(`\nbnl-harness: ${msg}\n`);
  process.exit(1);
}

main().catch((e: unknown) => {
  fail(e instanceof Error ? e.message : String(e));
});
