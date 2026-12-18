/**
 * The ProofMEM memory hooks in Claude Code, as a local plugin (`init --claude --hooks`).
 *
 * WHAT IS WRITTEN: one folder, <PROOFMEM_HOME>/claude-memory, a directory marketplace
 * ("proofmem-memory-local") holding one plugin ("proofmem-memory"): its manifest, hooks/hooks.json,
 * the hooks' runtime (assets/shared/, byte for byte, as Codex and Copilot get it) and a credential-free
 * config.json ({memoryApiUrl, hookTokenFile}). Claude Code's own config is never written: Claude
 * Code registers the marketplace and enables the plugin itself, as it does the egress guard's
 * (claudeguard.ts), through
 *   claude plugin marketplace add <folder>
 *   claude plugin install proofmem-memory@proofmem-memory-local
 * It is a marketplace of its own, not a second plugin in the guard's, so either one installs,
 * updates and uninstalls without the other.
 *
 * THE HOOKS: SessionStart and UserPromptSubmit only, which read memory and add it as
 * additionalContext (claude-adapter.mjs). Nothing runs on a tool event or on Stop, and nothing is
 * written to ProofMEM. The key is the one shared hook key (hookkey.ts, ~/.proofmem/hook-token), which
 * init mints like Codex's and Copilot's, on a key-only appliance from the harness key given with
 * --token: no key is written into the plugin, the repository or Claude Code's settings.
 *
 * REFUSED: a Claude Code whose settings.json already runs the Caveau memory hooks (memory-door.mjs,
 * caveau-session-start.mjs, caveau-user-prompt.mjs, or the core scripts directly). They inject the
 * same memory, so the plugin would inject it twice. The hooks also stand down at run time when such a
 * hook appears later, there or in the project's .claude settings (claude-adapter.mjs).
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { claudeConfigDir, type CommandRunner } from "./claude.js";
import { applyClaudePluginCommands, claudePluginState, type ClaudeGuardOutcome, type ClaudePluginState } from "./claudeguard.js";
import { proofmemHome } from "./hookkey.js";
import { hookCommand, probeAnsweredOk, probeShim } from "./hooks.js";
import { isOwnedSkillFolder, SKILL_MARKER } from "./skills.js";
import { readIfExists, type FileChange } from "./writers.js";

export const CLAUDE_MEMORY_MARKETPLACE = "proofmem-memory-local";
export const CLAUDE_MEMORY_PLUGIN = "proofmem-memory";
export const CLAUDE_MEMORY_ID = `${CLAUDE_MEMORY_PLUGIN}@${CLAUDE_MEMORY_MARKETPLACE}`;

/** The hooks' runtime, installed byte for byte from assets/shared/ into the plugin's scripts/. */
export const CLAUDE_MEMORY_FILES: readonly string[] = Object.freeze([
  "claude-memory-hook.mjs",
  "claude-adapter.mjs",
  "memory-hook.mjs",
  "hook-core.mjs",
  "resolve-bash.mjs",
  "door.mjs",
  "caveaumem-fast.mjs",
]);

/** The events, each one's action and timeout in seconds (the Codex hooks' values). Only reads. */
export const CLAUDE_MEMORY_EVENTS: Readonly<Record<string, { action: string; timeoutSec: number }>> = Object.freeze({
  SessionStart: Object.freeze({ action: "session-start", timeoutSec: 30 }),
  UserPromptSubmit: Object.freeze({ action: "prompt", timeoutSec: 20 }),
});

/** The Caveau memory hooks a user may have installed by hand (the same rule as claude-adapter.mjs). */
const OTHER_MEMORY_HOOK = /(?:^|[\s"'/\\])(memory-door|caveau-session-start|caveau-user-prompt|mem-session-start|mem-prompt-context|mem-hot-context|caveaumem-fast)(?:\.(?:sh|mjs))?(?=$|[\s"'])/;

export interface ClaudeMemoryPaths {
  /** The marketplace folder given to `claude plugin marketplace add`. */
  root: string;
  marketplace: string;
  plugin: string;
  manifest: string;
  hooks: string;
  scripts: string;
  shim: string;
  config: string;
  readme: string;
  marker: string;
}

export function claudeMemoryPaths(env: NodeJS.ProcessEnv = process.env): ClaudeMemoryPaths {
  const root = join(proofmemHome(env), "claude-memory");
  const plugin = join(root, CLAUDE_MEMORY_PLUGIN);
  const scripts = join(plugin, "scripts");
  return {
    root,
    marketplace: join(root, ".claude-plugin", "marketplace.json"),
    plugin,
    manifest: join(plugin, ".claude-plugin", "plugin.json"),
    hooks: join(plugin, "hooks", "hooks.json"),
    scripts,
    shim: join(scripts, "claude-memory-hook.mjs"),
    // memory-hook.mjs reads config.json beside scripts/ (its INSTALL_ROOT).
    config: join(plugin, "config.json"),
    readme: join(plugin, "README.md"),
    marker: join(root, SKILL_MARKER),
  };
}

/** hooks/hooks.json for the plugin: one group per event, no matcher, `node "<shim>" <action>`. */
export function claudeMemoryHooks(shim: string): string {
  const hooks: Record<string, unknown[]> = {};
  for (const [event, { action, timeoutSec }] of Object.entries(CLAUDE_MEMORY_EVENTS)) {
    hooks[event] = [{ hooks: [{ type: "command", command: hookCommand(shim, action, "Claude Code", "PROOFMEM_HOME"), timeout: timeoutSec }] }];
  }
  return `${JSON.stringify({ description: "ProofMEM memory: the repository's memory at session start, and the notes each prompt needs", hooks }, null, 2)}\n`;
}

/** The Caveau memory hooks Claude Code's user settings.json registers, as "Event: script" lines. */
export function userMemoryHooks(env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = readIfExists(join(claudeConfigDir(env), "settings.json"));
  if (raw === null) return [];
  let settings: unknown;
  try {
    settings = JSON.parse(raw);
  } catch {
    return [];
  }
  const found = new Set<string>();
  const events = (settings as { hooks?: Record<string, unknown> } | null)?.hooks ?? {};
  for (const event of Object.keys(CLAUDE_MEMORY_EVENTS)) {
    const groups = (events as Record<string, unknown>)[event];
    for (const group of Array.isArray(groups) ? groups : []) {
      const list = (group as { hooks?: unknown } | null)?.hooks;
      for (const hook of Array.isArray(list) ? list : []) {
        const command = (hook as { command?: unknown } | null)?.command;
        const match = typeof command === "string" ? OTHER_MEMORY_HOOK.exec(command) : null;
        if (match) found.add(`${event}: ${match[1]}`);
      }
    }
  }
  return [...found];
}

/**
 * Throws when the plugin could not install cleanly: Caveau memory hooks already in Claude Code's
 * settings.json, a plugin folder someone else owns, or a path a shell would read. Run before sign-in,
 * and again when planning.
 */
export function assertClaudeMemoryTarget(env: NodeJS.ProcessEnv = process.env): void {
  const paths = claudeMemoryPaths(env);
  const legacy = userMemoryHooks(env);
  if (legacy.length) {
    throw new Error(
      `${join(claudeConfigDir(env), "settings.json")} already runs the Caveau memory hooks (${legacy.join(", ")}). ` +
        "They inject the same memory, so the proofmem-memory plugin would inject it twice. Remove those hooks " +
        "from settings.json by hand and rerun, or run --claude without --hooks."
    );
  }
  if (existsSync(paths.root) && !isOwnedSkillFolder(paths.root)) {
    throw new Error(
      `refusing to replace ${paths.root}: it exists but @bluenotelogic/harness did not install it ` +
        `(no ${SKILL_MARKER}). Rename or remove it, or rerun without --hooks.`
    );
  }
  claudeMemoryHooks(paths.shim);
}

function sharedAssetDir(): string {
  return fileURLToPath(new URL("../assets/shared/", import.meta.url));
}

export interface ClaudeMemoryInstall {
  /** The shared hook key's file (hookkey.ts). The installer writes the key itself, before this. */
  hookTokenFile: string;
  memoryApiUrl: string;
  env?: NodeJS.ProcessEnv;
}

/**
 * The plugin's files: the runtime and config.json first, hooks.json after them, so Claude Code never
 * runs a hook whose files are not there. The version carries a hash of everything the hooks run, so a
 * changed plugin always reads as one.
 */
export function planClaudeMemory(opts: ClaudeMemoryInstall): FileChange[] {
  const env = opts.env ?? process.env;
  assertClaudeMemoryTarget(env);
  const paths = claudeMemoryPaths(env);
  const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
  const runtime: Array<[string, string]> = CLAUDE_MEMORY_FILES.map((name) => [
    join(paths.scripts, name),
    readFileSync(join(sharedAssetDir(), name), "utf8"),
  ]);
  const config = json({ memoryApiUrl: opts.memoryApiUrl, hookTokenFile: resolve(opts.hookTokenFile) });
  const hooks = claudeMemoryHooks(paths.shim);
  const hash = createHash("sha256");
  for (const [, content] of runtime) hash.update(content);
  const version = `1.0.0-${hash.update(config).update(hooks).digest("hex").slice(0, 8)}`;
  const after: Array<[string, string]> = [
    [paths.marker, json({
      managed_by: "@bluenotelogic/harness",
      what: "ProofMEM memory hooks for Claude Code (a local plugin marketplace)",
      why: "Installed by `bnl-harness init --claude --hooks`; rerunning it replaces this folder. Remove the plugin with " +
        `\`claude plugin uninstall ${CLAUDE_MEMORY_ID}\` and \`claude plugin marketplace remove ${CLAUDE_MEMORY_MARKETPLACE}\`.`,
    })],
    ...runtime,
    [paths.config, config],
    [paths.marketplace, json({
      name: CLAUDE_MEMORY_MARKETPLACE,
      owner: { name: "ProofMEM" },
      plugins: [{ name: CLAUDE_MEMORY_PLUGIN, source: `./${CLAUDE_MEMORY_PLUGIN}`, description: "ProofMEM memory for Claude Code" }],
    })],
    [paths.manifest, json({
      name: CLAUDE_MEMORY_PLUGIN,
      version,
      description: "Adds the repository's ProofMEM memory at session start, and the notes each prompt needs. Read-only.",
      author: { name: "ProofMEM" },
    })],
    [paths.readme, [
      "# proofmem-memory",
      "",
      "The ProofMEM memory hooks for Claude Code. At session start they add the repository's memory to the",
      "conversation, and on each prompt the notes it needs. They only read: nothing is written to ProofMEM.",
      "They use the hook key in ~/.proofmem/hook-token (config.json names the file; it holds no key), and serve",
      "only the repositories the ProofMEM door lets through.",
      "",
      "Installed and kept up to date by `bnl-harness init --claude --hooks`, which replaces this folder.",
      "",
    ].join("\n")],
    [paths.hooks, hooks],
  ];
  return after.map(([path, content]) => ({ path, before: readIfExists(path), after: content }));
}

/** The two commands, in order, both idempotent (claudeguard.ts claudeGuardCommands for why the slashes). */
export function claudeMemoryCommands(root: string): string[][] {
  return [
    ["plugin", "marketplace", "add", root.replace(/\\/g, "/")],
    ["plugin", "install", CLAUDE_MEMORY_ID],
  ];
}

/** Registers and enables the plugin through Claude Code. null runner: there is no `claude` on PATH. */
export function applyClaudeMemory(root: string, runner: CommandRunner | null): ClaudeGuardOutcome {
  return applyClaudePluginCommands(claudeMemoryCommands(root), runner);
}

export interface ClaudeMemoryStatus {
  failures: string[];
  warnings: string[];
  /** What Claude Code says about the plugin; null when its files are missing. */
  plugin: ClaudePluginState | null;
}

/**
 * The doctor's view: the files, the key file config.json names, the installed shim's probe, the
 * Caveau hooks it would duplicate, and Claude Code's own verdict on the plugin. Never reads the key.
 * `probe` is for tests.
 */
export function claudeMemoryStatus(
  runner: CommandRunner | null,
  sharedKeyFile: string,
  env: NodeJS.ProcessEnv = process.env,
  probe: (shim: string) => string | null = probeShim
): ClaudeMemoryStatus {
  const paths = claudeMemoryPaths(env);
  const failures: string[] = [];
  const warnings: string[] = [];
  const missing = [paths.hooks, paths.config, ...CLAUDE_MEMORY_FILES.map((n) => join(paths.scripts, n))].filter((p) => !existsSync(p));
  if (missing.length) {
    failures.push(`Claude Code memory hooks: ${missing.length} file(s) missing under ${paths.plugin}, e.g. ${missing[0]}. Rerun \`init --claude --hooks\`.`);
    return { failures, warnings, plugin: null };
  }
  let config: { hookTokenFile?: unknown; memoryApiUrl?: unknown } = {};
  try {
    config = JSON.parse(readFileSync(paths.config, "utf8"));
  } catch {
    failures.push(`Claude Code memory hooks: ${paths.config} is not valid JSON. Rerun \`init --claude --hooks\`.`);
  }
  const keyFile = typeof config.hookTokenFile === "string" ? config.hookTokenFile : "";
  if (keyFile && resolve(keyFile) !== resolve(sharedKeyFile)) {
    warnings.push(`Claude Code memory hooks read the key from ${keyFile}, not the shared hook key ${sharedKeyFile}. Rerun \`init --claude --hooks\`.`);
  }
  if (!keyFile || !existsSync(keyFile)) {
    failures.push("Claude Code memory hooks: no hook key file, so they add nothing. Rerun `init --claude --hooks` to mint one.");
  }
  if (typeof config.memoryApiUrl !== "string" || !config.memoryApiUrl) {
    failures.push(`Claude Code memory hooks: ${paths.config} names no memory API. Rerun \`init --claude --hooks\`.`);
  }
  const answer = probe(paths.shim);
  if (answer === null) failures.push("Claude Code memory hooks: no `node` on PATH, so Claude Code cannot run them.");
  else if (!probeAnsweredOk(answer)) failures.push(`Claude Code memory hooks: ${paths.shim} did not load. Rerun \`init --claude --hooks\`.`);
  const legacy = userMemoryHooks(env);
  if (legacy.length) {
    warnings.push(
      `Claude Code's settings.json also runs the Caveau memory hooks (${legacy.join(", ")}); the plugin stands down ` +
        "while they are there, so memory arrives once, from them."
    );
  }
  const plugin = claudePluginState(runner, CLAUDE_MEMORY_ID, paths.plugin);
  switch (plugin.state) {
    case "installed":
      break;
    case "not-installed":
      failures.push(`Claude Code does not list the ${CLAUDE_MEMORY_ID} plugin. Rerun \`init --claude --hooks\`, or run \`claude plugin marketplace add ${paths.root.replace(/\\/g, "/")}\` and \`claude plugin install ${CLAUDE_MEMORY_ID}\`.`);
      break;
    case "disabled":
      failures.push(`The ${CLAUDE_MEMORY_ID} plugin is installed but disabled in Claude Code: \`claude plugin enable ${CLAUDE_MEMORY_ID}\`.`);
      break;
    case "elsewhere":
      warnings.push(`Claude Code reads ${CLAUDE_MEMORY_ID} from ${plugin.detail}, not ${paths.plugin}. Rerun \`init --claude --hooks\`.`);
      break;
    default:
      warnings.push(`Could not ask Claude Code whether ${CLAUDE_MEMORY_ID} is enabled (${plugin.detail ?? "unknown"}); the files are in place.`);
  }
  return { failures, warnings, plugin };
}

/** True when this machine has our memory plugin folder (the doctor checks it then). */
export function claudeMemoryInstalled(env: NodeJS.ProcessEnv = process.env): boolean {
  return isOwnedSkillFolder(claudeMemoryPaths(env).root);
}
