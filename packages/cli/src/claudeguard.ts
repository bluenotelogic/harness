/**
 * The egress guard in Claude Code, as a local plugin (`init --egress-guard`).
 *
 * WHAT IS WRITTEN: one folder, <PROOFMEM_HOME>/claude-plugins, which is a directory marketplace
 * ("proofmem-local") holding one plugin ("proofmem-guard"): its manifest, hooks/hooks.json and a copy
 * of the guard (assets/shared/egress-guard.mjs). Claude Code's own config is never written here:
 * Claude Code registers the marketplace and enables the plugin itself, through
 *   claude plugin marketplace add <folder>
 *   claude plugin install proofmem-guard@proofmem-local
 * Both do nothing when there is nothing to do, so every init runs them again.
 *
 * WHY A FOLDER MARKETPLACE: Claude Code reads such a plugin in place from its folder (measured on
 * Claude Code 2.1.337: `plugin list --json` reports `readFromFolder`, and `plugin update` says edits
 * there take effect at the next session or /reload-plugins). So a rerun that switches the guard out of
 * IOC-only mode, or brings a newer guard, needs no update step.
 *
 * THE HOOKS: the guard's own matchers (BASH_MATCHER, PRE_MATCHER_EXTRA, POST_MATCHER), so this plugin
 * checks what the hand-installed guard checks. The shell group has onFailure "block": a guard that
 * crashes or times out stops the command instead of letting it through.
 *
 * LEFT ALONE: a Claude Code whose settings.json already runs an egress-guard.mjs (installed by hand
 * from Caveau Harness). Two guards would check every command twice, and theirs has its own paths.
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { claudeConfigDir, type CommandRunner } from "./claude.js";
import { proofmemHome } from "./hookkey.js";
import { hookCommand } from "./hooks.js";
import { isOwnedSkillFolder, SKILL_MARKER } from "./skills.js";
import { hasTokenShape, readIfExists, type FileChange } from "./writers.js";

export const CLAUDE_GUARD_MARKETPLACE = "proofmem-local";
export const CLAUDE_GUARD_PLUGIN = "proofmem-guard";
export const CLAUDE_GUARD_ID = `${CLAUDE_GUARD_PLUGIN}@${CLAUDE_GUARD_MARKETPLACE}`;
const IOC_ONLY = "--missing-allowlist=ioc-only";
const FOREIGN = "Claude Code already runs an egress guard";

/** The three matchers the guard exports; the plugin registers exactly these. */
export interface GuardMatchers {
  BASH_MATCHER: string;
  PRE_MATCHER_EXTRA: string;
  POST_MATCHER: string;
}

export interface ClaudeGuardPaths {
  /** The marketplace folder given to `claude plugin marketplace add`. */
  root: string;
  marketplace: string;
  plugin: string;
  manifest: string;
  hooks: string;
  guard: string;
  readme: string;
  marker: string;
}

export function claudeGuardPaths(env: NodeJS.ProcessEnv = process.env): ClaudeGuardPaths {
  const root = join(proofmemHome(env), "claude-plugins");
  const plugin = join(root, CLAUDE_GUARD_PLUGIN);
  return {
    root,
    marketplace: join(root, ".claude-plugin", "marketplace.json"),
    plugin,
    manifest: join(plugin, ".claude-plugin", "plugin.json"),
    hooks: join(plugin, "hooks", "hooks.json"),
    guard: join(plugin, "scripts", "egress-guard.mjs"),
    readme: join(plugin, "README.md"),
    marker: join(root, SKILL_MARKER),
  };
}

/** The guard command: our copy, by absolute path. `iocOnly` while the machine has no allowlist. */
export function claudeGuardCommand(guard: string, iocOnly: boolean): string {
  return hookCommand(guard, iocOnly ? `--host=claude ${IOC_ONLY}` : "--host=claude", "Claude Code", "PROOFMEM_HOME");
}

/** hooks/hooks.json for the plugin. */
export function claudeGuardHooks(guard: string, iocOnly: boolean, m: GuardMatchers): string {
  const command = claudeGuardCommand(guard, iocOnly);
  const hook = (timeout: number, block = false) => ({ type: "command", command, timeout, ...(block ? { onFailure: "block" } : {}) });
  return `${JSON.stringify(
    {
      description: "ProofMEM egress guard: refuses git pushes, remotes and uploads to destinations off the egress allowlist",
      hooks: {
        PreToolUse: [
          { matcher: m.BASH_MATCHER, hooks: [hook(30, true)] },
          { matcher: m.PRE_MATCHER_EXTRA, hooks: [hook(15)] },
        ],
        PostToolUse: [{ matcher: m.POST_MATCHER, hooks: [hook(15)] }],
      },
    },
    null,
    2
  )}\n`;
}

/** True when Claude Code's user settings already register an egress-guard.mjs hook. */
export function claudeRunsOwnGuard(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = readIfExists(join(claudeConfigDir(env), "settings.json"));
  if (raw === null) return false;
  try {
    const hooks = (JSON.parse(raw) as Record<string, unknown>)["hooks"];
    return /egress-guard\.mjs/.test(JSON.stringify(hooks ?? null));
  } catch {
    return false;
  }
}

/** True when this plan left a hand-installed Claude Code guard in place of adding the plugin. */
export function isClaudeGuardSkipped(changes: ReadonlyArray<{ skipped?: string }>): boolean {
  return changes.some((c) => c.skipped?.startsWith(FOREIGN) === true);
}

/** Throws when the plugin folder exists and @bluenotelogic/harness did not make it. Run before sign-in. */
export function assertClaudeGuardTarget(env: NodeJS.ProcessEnv = process.env): void {
  const paths = claudeGuardPaths(env);
  if (existsSync(paths.root) && !isOwnedSkillFolder(paths.root)) {
    throw new Error(
      `refusing to replace ${paths.root}: it exists but @bluenotelogic/harness did not install it ` +
        `(no ${SKILL_MARKER}). Rename or remove it, or rerun without --egress-guard.`
    );
  }
  claudeGuardCommand(paths.guard, true);
}

function sharedGuard(): string {
  return readFileSync(fileURLToPath(new URL("../assets/shared/egress-guard.mjs", import.meta.url)), "utf8");
}

export interface ClaudeGuardInstall {
  /** The guard's matchers (loadGuard()). */
  matchers: GuardMatchers;
  /** "ioc-only" when the machine has no allowlist after this run (egressMissingMode). */
  egressMissingAllowlist: "ioc-only" | null;
  env?: NodeJS.ProcessEnv;
}

/**
 * The plugin's files. Nothing but one skipped line when Claude Code already runs a guard of its own.
 * The version carries a hash of the hooks and the guard, so a changed plugin always reads as one.
 */
export function planClaudeGuard(opts: ClaudeGuardInstall): FileChange[] {
  const env = opts.env ?? process.env;
  const paths = claudeGuardPaths(env);
  if (claudeRunsOwnGuard(env)) {
    return [{
      path: join(claudeConfigDir(env), "settings.json"),
      before: null,
      after: null,
      skipped: `${FOREIGN} from its settings.json; it was left as it is, and the proofmem-guard plugin was not installed.`,
    }];
  }
  assertClaudeGuardTarget(env);
  const guard = sharedGuard();
  const hooks = claudeGuardHooks(paths.guard, opts.egressMissingAllowlist === "ioc-only", opts.matchers);
  const hash = createHash("sha256").update(hooks).update(guard).digest("hex").slice(0, 8);
  const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
  const after: Array<[string, string]> = [
    [paths.marker, json({
      managed_by: "@bluenotelogic/harness",
      what: "ProofMEM egress guard for Claude Code (a local plugin marketplace)",
      why: "Installed by `bnl-harness init --egress-guard`; rerunning it replaces this folder. Remove the plugin with " +
        `\`claude plugin uninstall ${CLAUDE_GUARD_ID}\` and \`claude plugin marketplace remove ${CLAUDE_GUARD_MARKETPLACE}\`.`,
    })],
    [paths.marketplace, json({
      name: CLAUDE_GUARD_MARKETPLACE,
      owner: { name: "ProofMEM" },
      plugins: [{ name: CLAUDE_GUARD_PLUGIN, source: `./${CLAUDE_GUARD_PLUGIN}`, description: "Egress guard for AI coding agents" }],
    })],
    [paths.manifest, json({
      name: CLAUDE_GUARD_PLUGIN,
      version: `1.0.0-${hash}`,
      description: "Refuses git pushes, new remotes and uploads to destinations off the egress allowlist, and known exfiltration domains",
      author: { name: "ProofMEM" },
    })],
    [paths.hooks, hooks],
    [paths.guard, guard],
    [paths.readme, [
      "# proofmem-guard",
      "",
      "The ProofMEM egress guard for Claude Code. Before every shell command, file edit and outbound tool call it",
      "checks where the data would go: git pushes, new remotes and uploads to destinations that are not on the",
      "egress allowlist (~/.claude/security/egress-allowlist.json) are refused, and so are known exfiltration domains.",
      "With no allowlist yet it runs IOC-only: known exfiltration domains are refused, pushes to existing remotes go",
      "through, and a new remote or an upload is asked about.",
      "",
      "Installed and kept up to date by `bnl-harness init --egress-guard`, which replaces this folder.",
      "",
    ].join("\n")],
  ];
  return after.map(([path, content]) => ({ path, before: readIfExists(path), after: content }));
}

export type ClaudeGuardOutcome =
  | { state: "installed" }
  | { state: "pending"; commands: string[] }
  | { state: "failed"; command: string; detail: string };

/**
 * The two commands, in order. Both are idempotent. The folder goes with forward slashes: an npm-installed
 * `claude` on Windows is a .cmd shim, and runnerFor passes nothing cmd.exe might read, backslashes
 * included. Claude Code takes either form and reports the folder back with backslashes.
 */
export function claudeGuardCommands(root: string): string[][] {
  return [
    ["plugin", "marketplace", "add", root.replace(/\\/g, "/")],
    ["plugin", "install", CLAUDE_GUARD_ID],
  ];
}

/** Registers and enables the plugin through Claude Code. null runner: there is no `claude` on PATH. */
export function applyClaudeGuard(root: string, runner: CommandRunner | null): ClaudeGuardOutcome {
  return applyClaudePluginCommands(claudeGuardCommands(root), runner);
}

/**
 * Runs `claude` commands in order, stopping at the first that fails; any local plugin of ours
 * (claudememory.ts too). null runner: there is no `claude` on PATH, so they are only shown.
 */
export function applyClaudePluginCommands(commands: string[][], runner: CommandRunner | null): ClaudeGuardOutcome {
  const shown = (args: string[]) => `claude ${args.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(" ")}`;
  if (runner === null) return { state: "pending", commands: commands.map(shown) };
  for (const args of commands) {
    const r = runner(args);
    if (r.status === 0) continue;
    const why = r.error ? r.error.message : (r.stderr || r.stdout).trim().split(/\r?\n/).slice(-3).join(" ");
    return {
      state: "failed",
      command: shown(args),
      detail: hasTokenShape(why) ? "(its output is not shown: it looked like it held a credential)" : why,
    };
  }
  return { state: "installed" };
}

export interface ClaudeGuardStatus {
  /** "installed": enabled and read from our folder; otherwise what is wrong. */
  state: "installed" | "not-installed" | "disabled" | "elsewhere" | "files-missing" | "unknown";
  detail?: string;
  /** "ioc-only" | "refuse", from our hooks.json, when it is there. */
  mode: "ioc-only" | "refuse" | null;
}

/** The mode the plugin's hooks.json runs the guard in, or null when it is not there. */
export function claudeGuardMode(env: NodeJS.ProcessEnv = process.env): "ioc-only" | "refuse" | null {
  const raw = readIfExists(claudeGuardPaths(env).hooks);
  if (raw === null) return null;
  return raw.includes(IOC_ONLY) ? "ioc-only" : "refuse";
}

/** The doctor's view, from `claude plugin list --json` (null runner: no `claude` on PATH). */
export function claudeGuardStatus(runner: CommandRunner | null, env: NodeJS.ProcessEnv = process.env): ClaudeGuardStatus {
  const paths = claudeGuardPaths(env);
  const mode = claudeGuardMode(env);
  if (!existsSync(paths.guard) || mode === null) return { state: "files-missing", mode };
  return { ...claudePluginState(runner, CLAUDE_GUARD_ID, paths.plugin), mode };
}

export type ClaudePluginState = { state: "installed" | "not-installed" | "disabled" | "elsewhere" | "unknown"; detail?: string };

/**
 * What `claude plugin list --json` says about one of our local plugins: enabled and read from
 * `folder`, or what is wrong. null runner: no `claude` on PATH to ask.
 */
export function claudePluginState(runner: CommandRunner | null, id: string, folder: string): ClaudePluginState {
  if (runner === null) return { state: "unknown", detail: "no claude on PATH to ask" };
  const r = runner(["plugin", "list", "--json"]);
  let list: unknown;
  try {
    list = JSON.parse(r.stdout);
  } catch {
    return { state: "unknown", detail: "claude plugin list --json gave no JSON" };
  }
  const entry = Array.isArray(list)
    ? (list as Array<Record<string, unknown>>).find((p) => p && p["id"] === id)
    : undefined;
  if (!entry) return { state: "not-installed" };
  if (entry["enabled"] !== true) return { state: "disabled" };
  const from = typeof entry["readFromFolder"] === "string" ? entry["readFromFolder"] : "";
  const norm = (p: string) => {
    const s = p.replace(/\\/g, "/").replace(/\/+$/, "");
    return process.platform === "win32" ? s.toLowerCase() : s;
  };
  if (norm(from) !== norm(folder)) return { state: "elsewhere", detail: from || "a cached copy" };
  return { state: "installed" };
}
