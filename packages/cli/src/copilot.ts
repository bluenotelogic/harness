/**
 * GitHub Copilot target: VS Code's Copilot harness and the Copilot CLI, at user level.
 *
 * WHERE COPILOT READS ITS USER CONFIG (measured in P0, 2026-11-12/14, VS Code 1.146 with engine
 * copilot-cli 1.0.108, and the Copilot CLI 1.0.87 headless):
 *
 *   $COPILOT_HOME (default ~/.copilot)
 *     mcp-config.json   top-level "mcpServers", the same shape as a repo .mcp.json
 *     instructions/*.instructions.md
 *                       files whose frontmatter has applyTo: "**" go into the model's system prompt in
 *                       full (measured 2026-12-02, VS Code 1.148). Copilot reads them only when its
 *                       agent host starts: Developer: Reload Window does not pick up a new or changed
 *                       file, quitting VS Code and starting it again does. An MCP server's own
 *                       "instructions" never reach the model, so this folder is how ProofMEM's usage
 *                       guidance gets to Copilot.
 *     skills/<name>/    SKILL.md folders. VS Code 1.148's Copilot harness also reads Codex's
 *                       ~/.agents/skills (verified 2026-11-28 in a live session, source
 *                       "personal-agents"); the older headless Copilot CLI engine (1.0.87) did not.
 *                       Which copy wins when a skill is in both is not measured yet, so the
 *                       installer still gives Copilot its own copy here.
 *     hooks/*.json      {"version": 1, "hooks": {"<event>": [entries]}}. On Windows every hook runs
 *                       through powershell.exe, using an entry's "powershell" field when it has one.
 *
 * Two things this file cannot fix, so the doctor says them out loud instead:
 *   - A workspace .mcp.json server with the same name OVERRIDES this user entry. VS Code 1.148's
 *     Copilot honours the "tools" allowlist of THIS user-level entry, as the Copilot CLI does: only
 *     the allowlisted tools are offered (measured 2026-11-29). Whether it honours one in a
 *     workspace .mcp.json is not measured (VS Code 1.146 did not). So the entry below is the
 *     default for repos that do not mount their own memory server, not a guarantee.
 *   - VS Code still forwards a legacy .vscode/mcp.json into the Copilot harness.
 *
 * The entry is tokenless: Copilot signs in with OAuth itself and keeps the credential. Only the
 * memory hooks (`--hooks`) use a key: the shared hook key, which hookkey.ts describes.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { HOOK_KEY_SHAPE, hookKeyExpiresAt, hookKeyExpiry } from "./hookkey.js";
import { hookCommand, probeAnsweredOk, probeShim } from "./hooks.js";
import { oneLine, planMcpJson, readIfExists, type FileChange } from "./writers.js";
import { isOwnedSkillFolder, planSkillsInstall, renderSkill, SKILL_MARKER } from "./skills.js";
import { memoryToolNames } from "./tools.js";

/** The memory tools the product skills use, by their ProofMEM names: what Copilot is offered. */
export const COPILOT_MCP_TOOLS: readonly string[] = memoryToolNames("proofmem");

/**
 * --copilot-home, else $COPILOT_HOME, else ~/.copilot. An empty or blank COPILOT_HOME counts as
 * unset, as CODEX_HOME does (codex.ts): resolved as it stood, it made every Copilot path relative
 * to the current folder, so an install wrote its hooks and skills there.
 */
export function copilotHome(explicit: string | null, env: NodeJS.ProcessEnv = process.env): string {
  const configured = (env["COPILOT_HOME"] ?? "").trim();
  return resolve(explicit ?? (configured || join(homedir(), ".copilot")));
}

export interface CopilotPaths {
  mcpConfig: string;
  skills: string;
  /** ProofMEM's usage guidance for Copilot's system prompt (planCopilotInstructions). */
  instructions: string;
  /** The memory hooks' registration, the one file Copilot reads to run them. */
  hooks: string;
  /** The egress guard's registration (preToolUse only), kept apart from the memory hooks'. */
  egressHooks: string;
  /** The hooks' own folder: scripts/, config.json and our ownership marker. */
  runtime: string;
  scripts: string;
  config: string;
}

export function copilotPaths(home: string): CopilotPaths {
  const runtime = join(home, "proofmem");
  return {
    mcpConfig: join(home, "mcp-config.json"),
    skills: join(home, "skills"),
    instructions: join(home, "instructions", "proofmem.instructions.md"),
    hooks: join(home, "hooks", "proofmem.json"),
    egressHooks: join(home, "hooks", "proofmem-egress.json"),
    runtime,
    scripts: join(runtime, "scripts"),
    config: join(runtime, "config.json"),
  };
}

export interface CopilotInstall {
  home: string;
  serverName: string;
  mcpUrl: string;
  /** Also install the product skills into <home>/skills (off with --no-skills). */
  skills: boolean;
}

/** Plan the Copilot user config: a merged, tokenless MCP entry, the instructions file and, by default, the skills. */
export function planCopilotInstall(opts: CopilotInstall): FileChange[] {
  const paths = copilotPaths(opts.home);
  const entry = { type: "http", url: opts.mcpUrl, tools: [...COPILOT_MCP_TOOLS] };
  const changes = [planMcpJson(paths.mcpConfig, readIfExists(paths.mcpConfig), { [opts.serverName]: entry })];
  changes.push(planCopilotInstructions(opts.home));
  if (opts.skills) changes.push(...planSkillsInstall(paths.skills, "proofmem", "copilot"));
  return changes;
}

// --- The instructions file -----------------------------------------------------------------------

/** The line that marks proofmem.instructions.md as ours; the file's own comment, so Copilot sees it too. */
export const COPILOT_INSTRUCTIONS_MARKER = /^<!-- bnl-harness managed:/m;

function instructionsAssetPath(): string {
  return fileURLToPath(new URL("../assets/copilot/instructions/proofmem.instructions.md.tmpl", import.meta.url));
}

/**
 * The instructions file as this version writes it: the template, rendered with the ProofMEM variant
 * the installed skills use, so the tool names in both agree.
 */
export function copilotInstructionsContent(): string {
  return renderSkill(readFileSync(instructionsAssetPath(), "utf8"), "proofmem");
}

/** Ours: the file carries our managed marker. A file without it is the user's own. */
export function isOwnedCopilotInstructions(raw: string): boolean {
  return COPILOT_INSTRUCTIONS_MARKER.test(raw);
}

/**
 * Plan <home>/instructions/proofmem.instructions.md: written when absent, or when the file there is
 * ours (it carries the marker), so a rerun replaces it and an unchanged one is a no-op. A file of
 * that name without the marker is never replaced: the change is skipped, with the reason init prints.
 */
export function planCopilotInstructions(home: string): FileChange {
  const path = copilotPaths(home).instructions;
  const before = readIfExists(path);
  if (before !== null && !isOwnedCopilotInstructions(before)) {
    return {
      path,
      before,
      after: null,
      skipped:
        "a file of this name exists that @bluenotelogic/harness did not write (no managed marker), so it was left " +
        "untouched and Copilot gets no ProofMEM instructions. Rename or remove it and rerun `init --copilot`.",
    };
  }
  return { path, before, after: copilotInstructionsContent() };
}

/**
 * The doctor's read-only check of the instructions file: its state, and a warning line unless it is
 * "ok". "stale" means the content differs from what this version writes (an older install, or a hand
 * edit of a file that carries our marker: the next init rewrites it). Line endings do not count: a
 * CRLF copy (a package packed from a checkout that converts them) says the same thing to Copilot.
 */
export function copilotInstructionsStatus(home: string): { state: "ok" | "missing" | "foreign" | "stale"; warning: string | null } {
  const path = copilotPaths(home).instructions;
  const raw = readIfExists(path);
  if (raw === null) {
    return { state: "missing", warning: `Copilot instructions ${path} is missing, so Copilot gets no ProofMEM usage guidance; rerun \`init --copilot\`` };
  }
  if (!isOwnedCopilotInstructions(raw)) {
    return { state: "foreign", warning: `Copilot instructions ${path} is not ours (no managed marker): left alone, so Copilot gets no ProofMEM usage guidance from it` };
  }
  const lf = (text: string): string => text.replace(/\r\n/g, "\n");
  if (lf(raw) !== lf(copilotInstructionsContent())) {
    return { state: "stale", warning: `Copilot instructions ${path} is out of date (it differs from this version's); rerun \`init --copilot\`, then quit and restart VS Code` };
  }
  return { state: "ok", warning: null };
}

// --- The memory hooks (`init --copilot --hooks`) -----------------------------------------------

/** The hooks' runtime, installed byte for byte from assets/shared/ into <home>/proofmem/scripts/. */
export const COPILOT_HOOK_FILES: readonly string[] = Object.freeze([
  "copilot-hook.mjs",
  "copilot-adapter.mjs",
  "memory-hook.mjs",
  "hook-core.mjs",
  "resolve-bash.mjs",
  "door.mjs",
  "caveaumem-fast.mjs",
]);

/**
 * The events the hooks answer, each with its action and time limit. They only read memory, so
 * there is nothing on agentStop or sessionEnd, and never a tool event (preToolUse and the like):
 * these hooks can never hold up or deny a tool.
 */
export const COPILOT_HOOK_EVENTS: Readonly<Record<string, { action: string; timeoutSec: number }>> = Object.freeze({
  sessionStart: Object.freeze({ action: "session-start", timeoutSec: 30 }),
  userPromptSubmitted: Object.freeze({ action: "prompt", timeoutSec: 20 }),
});

export interface CopilotHookEntry {
  type: "command";
  command: string;
  powershell: string;
  bash: string;
  timeoutSec: number;
}

/**
 * The command Copilot runs for one hook (hooks.ts). The same string goes in the entry's command,
 * powershell and bash fields: P0 measured that Copilot on Windows runs every hook through PowerShell
 * with the powershell field, and the string is valid in bash too (test/copilot-hook.test.js runs it
 * through both shells).
 */
export function copilotHookCommand(shim: string, action: string): string {
  return hookCommand(shim, action, "Copilot", "--copilot-home (or COPILOT_HOME)");
}

/** The whole hooks file the installer writes into <home>/hooks/proofmem.json. */
export function copilotHooksDocument(home: string): { version: 1; hooks: Record<string, CopilotHookEntry[]> } {
  const shim = join(copilotPaths(home).scripts, "copilot-hook.mjs");
  const hooks: Record<string, CopilotHookEntry[]> = {};
  for (const [event, { action, timeoutSec }] of Object.entries(COPILOT_HOOK_EVENTS)) {
    const command = copilotHookCommand(shim, action);
    hooks[event] = [{ type: "command", command, powershell: command, bash: command, timeoutSec }];
  }
  return { version: 1, hooks };
}

const OUR_SHIM = /\/proofmem\/scripts\/copilot-hook\.mjs" /;

/**
 * Ours: a hooks file in which every command runs our copilot-hook.mjs. The installer writes nothing
 * else there, so a file with any other command belongs to someone else.
 */
export function isOwnedCopilotHooks(raw: string): boolean {
  let doc: unknown;
  try {
    doc = JSON.parse(raw);
  } catch {
    return false;
  }
  const events = (doc as { hooks?: unknown } | null)?.hooks;
  if (!events || typeof events !== "object" || Array.isArray(events)) return false;
  const commands: unknown[] = [];
  for (const entries of Object.values(events as Record<string, unknown>)) {
    if (!Array.isArray(entries)) return false;
    for (const entry of entries) {
      if (!entry || typeof entry !== "object") return false;
      for (const field of ["command", "powershell", "bash"]) {
        const value = (entry as Record<string, unknown>)[field];
        if (value !== undefined) commands.push(value);
      }
    }
  }
  return commands.length > 0 && commands.every((command) => typeof command === "string" && OUR_SHIM.test(command));
}

/**
 * Throws when `--hooks` could not install cleanly: a hook path a shell would read, a hooks file or
 * a runtime folder someone else owns. Run before sign-in, and again when planning.
 */
export function assertCopilotHooksTarget(home: string): void {
  const paths = copilotPaths(home);
  copilotHooksDocument(home);
  const raw = readIfExists(paths.hooks);
  if (raw !== null && !isOwnedCopilotHooks(raw)) {
    throw new Error(
      `refusing to replace ${paths.hooks}: it holds hooks that @bluenotelogic/harness did not write. ` +
        "Rename or remove it, or rerun without --hooks."
    );
  }
  if (existsSync(paths.runtime) && !isOwnedSkillFolder(paths.runtime)) {
    throw new Error(
      `refusing to replace ${paths.runtime}: it exists but @bluenotelogic/harness did not install it ` +
        `(no ${SKILL_MARKER}). Rename or remove it, or rerun without --hooks.`
    );
  }
  const egress = readIfExists(paths.egressHooks);
  if (egress !== null && !isOwnedCopilotEgress(egress)) {
    throw new Error(
      `refusing to replace ${paths.egressHooks}: it holds hooks that @bluenotelogic/harness did not write. ` +
        "Rename or remove it, or rerun without --hooks."
    );
  }
  copilotEgressCommand(home, true);
}

function sharedAssetDir(): string {
  return fileURLToPath(new URL("../assets/shared/", import.meta.url));
}

// --- The egress guard (`init --copilot --hooks`) --------------------------------------------------
// Measured 2026-12-10 on the Copilot CLI engine (bnl 1500003438): a preToolUse hook can refuse a call
// and a crashed one refuses, but one that outlives its timeoutSec is ignored and the call runs. The
// adapter (assets/shared/copilot-egress.mjs) therefore answers within 20 s, well inside the 30 s here.
// Copilot has no approval step for hooks, so the IOC-only flag is recomputed on every run.

/** The guard's files, installed beside the memory hooks' runtime. */
export const COPILOT_EGRESS_FILES: readonly string[] = Object.freeze(["copilot-egress.mjs", "egress-guard.mjs"]);
const COPILOT_EGRESS_TIMEOUT_SEC = 30;
const COPILOT_EGRESS_IOC_ONLY = "--missing-allowlist=ioc-only";
const OUR_EGRESS = /\/proofmem\/scripts\/copilot-egress\.mjs"(?: |$)/;
const ANY_EGRESS = /egress-guard\.mjs|copilot-egress\.mjs/;
const COPILOT_EGRESS_FOREIGN = "Copilot already runs an egress guard";

export function copilotEgressCommand(home: string, iocOnly: boolean): string {
  const adapter = join(copilotPaths(home).scripts, "copilot-egress.mjs");
  return hookCommand(adapter, iocOnly ? COPILOT_EGRESS_IOC_ONLY : "", "Copilot", "--copilot-home (or COPILOT_HOME)").trimEnd();
}

/** proofmem-egress.json: one preToolUse entry and nothing else. */
export function copilotEgressDocument(home: string, iocOnly: boolean): { version: 1; hooks: { preToolUse: CopilotHookEntry[] } } {
  const command = copilotEgressCommand(home, iocOnly);
  return { version: 1, hooks: { preToolUse: [{ type: "command", command, powershell: command, bash: command, timeoutSec: COPILOT_EGRESS_TIMEOUT_SEC }] } };
}

/** The commands a Copilot hooks file registers, every field of every entry; null when it is not a hooks file. */
function hookCommands(raw: string): unknown[] | null {
  let doc: unknown;
  try {
    doc = JSON.parse(raw);
  } catch {
    return null;
  }
  const events = (doc as { hooks?: unknown } | null)?.hooks;
  if (!events || typeof events !== "object" || Array.isArray(events)) return null;
  const commands: unknown[] = [];
  for (const entries of Object.values(events as Record<string, unknown>)) {
    if (!Array.isArray(entries)) return null;
    for (const entry of entries) {
      if (!entry || typeof entry !== "object") return null;
      for (const field of ["command", "powershell", "bash"]) {
        const value = (entry as Record<string, unknown>)[field];
        if (value !== undefined) commands.push(value);
      }
    }
  }
  return commands;
}

/** Ours: every command in the file runs our installed copilot-egress.mjs. */
export function isOwnedCopilotEgress(raw: string): boolean {
  const commands = hookCommands(raw);
  return commands !== null && commands.length > 0 && commands.every((c) => typeof c === "string" && OUR_EGRESS.test(c));
}

/**
 * Another hooks file in <home>/hooks that already runs an egress guard (installed by hand), as its
 * path; null when there is none. Our proofmem-egress.json never counts.
 */
export function foreignCopilotEgress(home: string): string | null {
  const dir = join(home, "hooks");
  let names: string[];
  try {
    names = readdirSync(dir).filter((n) => n.toLowerCase().endsWith(".json")).sort();
  } catch {
    return null;
  }
  for (const name of names) {
    const file = join(dir, name);
    if (resolve(file) === resolve(copilotPaths(home).egressHooks)) continue;
    const commands = hookCommands(readIfExists(file) ?? "") ?? [];
    if (commands.some((c) => typeof c === "string" && ANY_EGRESS.test(c))) return file;
  }
  return null;
}

/** True when this plan left a hand-installed Copilot guard in place of adding ours. */
export function isCopilotEgressSkipped(changes: ReadonlyArray<{ notice?: string; skipped?: string }>): boolean {
  return changes.some((c) => (c.skipped ?? c.notice ?? "").startsWith(COPILOT_EGRESS_FOREIGN));
}

/** The mode our registration runs the guard in, or null when it is not there (or not ours). */
export function copilotEgressMode(home: string): "ioc-only" | "refuse" | null {
  const raw = readIfExists(copilotPaths(home).egressHooks);
  if (raw === null || !isOwnedCopilotEgress(raw)) return null;
  return raw.includes(COPILOT_EGRESS_IOC_ONLY) ? "ioc-only" : "refuse";
}

/**
 * The doctor's checks of our guard: registered exactly as this version registers it (either mode),
 * both files there. Every failure starts with "Copilot egress".
 */
export function copilotEgressStatus(home: string): { failures: string[]; warnings: string[]; mode: "ioc-only" | "refuse" | null } {
  const paths = copilotPaths(home);
  const rerun = "rerun `init --copilot --hooks`";
  const failures: string[] = [];
  const warnings: string[] = [];
  const foreign = foreignCopilotEgress(home);
  const raw = readIfExists(paths.egressHooks);
  if (raw === null) {
    if (foreign === null) failures.push(`Copilot egress guard is not registered (${paths.egressHooks} is missing), so Copilot checks no command; ${rerun}`);
    return { failures, warnings, mode: null };
  }
  const mode = copilotEgressMode(home);
  const fits = [true, false].some((ioc) => raw.replace(/\r\n/g, "\n") === `${JSON.stringify(copilotEgressDocument(home, ioc), null, 2)}\n`);
  if (mode === null || !fits) {
    failures.push(`Copilot egress guard registration ${paths.egressHooks} is not the one this install writes; ${rerun}`);
  }
  const missing = COPILOT_EGRESS_FILES.filter((name) => !existsSync(join(paths.scripts, name)));
  if (missing.length) {
    failures.push(`Copilot egress guard is missing ${missing.join(", ")} in ${paths.scripts}, so Copilot refuses every tool call; ${rerun}`);
  }
  if (foreign !== null) warnings.push(`Copilot egress guard: ${foreign} runs an egress guard as well, so every call is checked twice`);
  return { failures, warnings, mode };
}

export interface CopilotHooksInstall {
  home: string;
  /** The shared hook key's file (hookkey.ts). The installer writes the key itself, before this. */
  hookTokenFile: string;
  memoryApiUrl: string;
  /**
   * The egress guard: "ioc-only" when the machine has no allowlist after this run, null when it has
   * one (egressMissingMode). Left out, no guard is planned.
   */
  egressMissingAllowlist?: "ioc-only" | null;
}

/**
 * Plan the memory hooks: the runtime, its marker and its credential-free config.json, then the
 * registration. The registration comes last, so Copilot never runs a hook whose files are not there.
 */
export function planCopilotHooks(opts: CopilotHooksInstall): FileChange[] {
  assertCopilotHooksTarget(opts.home);
  const paths = copilotPaths(opts.home);
  const changes: FileChange[] = COPILOT_HOOK_FILES.map((name) => {
    const path = join(paths.scripts, name);
    return { path, before: readIfExists(path), after: readFileSync(join(sharedAssetDir(), name), "utf8") };
  });
  const markerPath = join(paths.runtime, SKILL_MARKER);
  const marker = {
    managed_by: "@bluenotelogic/harness",
    what: "ProofMEM memory hooks and egress guard for GitHub Copilot",
    why:
      "Installed by `bnl-harness init --copilot --hooks`; rerunning it replaces this folder. " +
      `To remove the hooks, delete ${paths.hooks}, ${paths.egressHooks} and this folder.`,
  };
  changes.push({ path: markerPath, before: readIfExists(markerPath), after: `${JSON.stringify(marker, null, 2)}\n` });
  const config = {
    memoryApiUrl: opts.memoryApiUrl,
    hookTokenFile: resolve(opts.hookTokenFile),
  };
  changes.push({ path: paths.config, before: readIfExists(paths.config), after: `${JSON.stringify(config, null, 2)}\n` });
  changes.push({
    path: paths.hooks,
    before: readIfExists(paths.hooks),
    after: `${JSON.stringify(copilotHooksDocument(opts.home), null, 2)}\n`,
  });
  if (opts.egressMissingAllowlist !== undefined) changes.push(...planCopilotEgress(opts.home, opts.egressMissingAllowlist === "ioc-only"));
  return changes;
}

/**
 * The guard's files, then its registration last, so Copilot never runs a hook whose files are not
 * there. A hooks file of someone else's that already runs an egress guard is left alone: nothing is
 * added, and the plan says so.
 */
function planCopilotEgress(home: string, iocOnly: boolean): FileChange[] {
  const paths = copilotPaths(home);
  const foreign = foreignCopilotEgress(home);
  if (foreign !== null) {
    return [{
      path: paths.egressHooks,
      before: null,
      after: null,
      skipped: `${COPILOT_EGRESS_FOREIGN} (${foreign}), so this install adds none.`,
    }];
  }
  const changes: FileChange[] = COPILOT_EGRESS_FILES.map((name) => {
    const path = join(paths.scripts, name);
    return { path, before: readIfExists(path), after: readFileSync(join(sharedAssetDir(), name), "utf8") };
  });
  changes.push({
    path: paths.egressHooks,
    before: readIfExists(paths.egressHooks),
    after: `${JSON.stringify(copilotEgressDocument(home, iocOnly), null, 2)}\n`,
  });
  return changes;
}

/**
 * The doctor's read-only checks of an installed `--hooks`: the registration, the runtime, its
 * config, the hook key, and a load drill that runs the installed shim as Copilot does (`node` from
 * PATH). A broken install fails open in Copilot, with no memory and no error, which is why each of
 * these is a failure here. Every failure starts with "Copilot"; the hook key's names the
 * "credential store".
 */
export function copilotHooksStatus(
  home: string,
  keyFile: string,
  now: number = Date.now(),
  probe: (shim: string) => string | null = probeShim
): { failures: string[]; warnings: string[] } {
  const failures: string[] = [];
  const warnings: string[] = [];
  const paths = copilotPaths(home);
  const rerun = "rerun `init --copilot --hooks`";

  const raw = readIfExists(paths.hooks);
  let doc: { version?: unknown; hooks?: unknown } | null = null;
  try {
    doc = JSON.parse(raw ?? "null") as { version?: unknown; hooks?: unknown } | null;
  } catch {
    doc = null;
  }
  const events = doc?.hooks;
  if (raw === null) {
    failures.push(`Copilot hooks file ${paths.hooks} is missing; ${rerun}`);
  } else if (doc?.version !== 1 || !events || typeof events !== "object" || Array.isArray(events)) {
    failures.push(`Copilot hooks file ${paths.hooks} is not a version 1 hooks file; ${rerun}`);
  } else {
    const registered = events as Record<string, unknown>;
    let expected: Record<string, CopilotHookEntry[]> = {};
    try {
      expected = copilotHooksDocument(home).hooks;
    } catch (error) {
      failures.push(`Copilot hooks cannot be registered from ${paths.scripts}: ${(error as Error).message}`);
    }
    for (const [event, wanted] of Object.entries(expected)) {
      const want = wanted[0];
      if (!want) continue;
      const entries = Array.isArray(registered[event]) ? (registered[event] as Array<Record<string, unknown>>) : [];
      const found = entries.some((entry) =>
        entry?.["command"] === want.command && entry?.["powershell"] === want.powershell && entry?.["bash"] === want.bash);
      if (!found) failures.push(`Copilot hooks file has no ${event} hook running ${want.command}; ${rerun}`);
    }
    const extra = Object.keys(registered).filter((event) => !Object.hasOwn(COPILOT_HOOK_EVENTS, event));
    if (extra.length) {
      failures.push(
        `Copilot hooks file also registers ${extra.join(", ")}: the memory hooks use none of these, and a tool ` +
          `event there can hold up or deny Copilot's tools; ${rerun}`
      );
    }
  }

  const missing = COPILOT_HOOK_FILES.filter((name) => !existsSync(join(paths.scripts, name)));
  if (missing.length) {
    failures.push(`Copilot hooks are missing ${missing.join(", ")} in ${paths.scripts}, so they run with no memory; ${rerun}`);
  }

  let config: Record<string, unknown> | null = null;
  try {
    const parsed = JSON.parse(readIfExists(paths.config) ?? "null") as unknown;
    config = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    config = null;
  }
  if (!config) {
    failures.push(`Copilot hooks config ${paths.config} is missing or invalid; ${rerun}`);
  } else {
    if (typeof config["memoryApiUrl"] !== "string" || !/^https?:\/\//.test(config["memoryApiUrl"])) {
      failures.push(`Copilot hooks config ${paths.config} has no http(s) memoryApiUrl; ${rerun}`);
    }
    if (typeof config["hookTokenFile"] !== "string" || resolve(config["hookTokenFile"]) !== resolve(keyFile)) {
      failures.push(`Copilot hooks config ${paths.config} does not name the hook key ${keyFile}; ${rerun}`);
    }
  }

  const key = readIfExists(keyFile)?.trim() ?? "";
  if (!HOOK_KEY_SHAPE.test(key)) {
    failures.push(`Copilot hook key (owner credential store ${keyFile}) is missing or invalid; ${rerun}`);
  }
  const expiresAt = hookKeyExpiresAt(keyFile, config?.["hookTokenExpiresAt"]);
  const expiry = hookKeyExpiry(expiresAt, now);
  if (expiry === "expired") {
    failures.push(`Copilot hook key expired at ${String(expiresAt)}, so the hooks run with no memory; ${rerun} to renew it`);
  } else if (expiry === "soon") {
    warnings.push(`Copilot hook key expires at ${String(expiresAt)}; ${rerun} to renew it`);
  }

  if (!missing.length) {
    const answer = probe(join(paths.scripts, "copilot-hook.mjs"));
    const ok = probeAnsweredOk(answer);
    if (answer === null) {
      failures.push("Copilot hooks run `node`, and no `node` is on this PATH, so they never start");
    } else if (!ok) {
      failures.push(`Copilot hooks cannot load their modules from ${paths.scripts}, so they run with no memory; ${rerun}`);
    }
  }
  return { failures, warnings };
}

/**
 * VS Code's user settings.json, for the doctor's read-only checks. Never written: the doctor
 * prints the lines to change instead.
 */
export function vscodeUserSettingsPath(env: NodeJS.ProcessEnv = process.env): string {
  // An empty APPDATA or XDG_CONFIG_HOME counts as unset, as COPILOT_HOME does: joined as it stood,
  // it named a settings.json under the current folder, which a repository could supply.
  if (process.platform === "win32") {
    return join((env["APPDATA"] ?? "").trim() || join(homedir(), "AppData", "Roaming"), "Code", "User", "settings.json");
  }
  if (process.platform === "darwin") {
    return join(homedir(), "Library", "Application Support", "Code", "User", "settings.json");
  }
  return join((env["XDG_CONFIG_HOME"] ?? "").trim() || join(homedir(), ".config"), "Code", "User", "settings.json");
}

/**
 * Repo-level things that change what Copilot does in `dir`, each as one warning line. All of them
 * were measured in P0; none can be fixed from user config.
 */
export function copilotRepoWarnings(dir: string, serverName: string): string[] {
  const warnings: string[] = [];
  if (readIfExists(join(dir, ".vscode", "mcp.json")) !== null) {
    warnings.push(
      `${join(dir, ".vscode", "mcp.json")}: VS Code still hands this legacy file's servers to Copilot; ` +
        "move them to .mcp.json (or ~/.copilot/mcp-config.json) and delete it"
    );
  }
  const repoMcp = readIfExists(join(dir, ".mcp.json"));
  if (repoMcp !== null) {
    try {
      const servers = (JSON.parse(repoMcp) as Record<string, unknown>)["mcpServers"] as Record<string, Record<string, unknown>> | undefined;
      if (servers && Object.hasOwn(servers, serverName)) {
        warnings.push(
          `${join(dir, ".mcp.json")} defines '${serverName}' too: in this repo Copilot uses that entry, not your user-level one`
        );
      }
      const filtered = Object.entries(servers ?? {}).filter(([, s]) => Array.isArray(s?.["tools"]) && !(s["tools"] as unknown[]).includes("*"));
      if (filtered.length) {
        warnings.push(
          `${join(dir, ".mcp.json")}: VS Code's Copilot ignores the "tools" filter on ${filtered.map(([n]) => n).join(", ")} ` +
            "(the Copilot CLI honours it), so every tool those servers serve is offered"
        );
      }
    } catch {
      /* a broken .mcp.json is the repo-config check's business */
    }
  }
  for (const name of ["settings.json", "settings.local.json"]) {
    const raw = readIfExists(join(dir, ".claude", name));
    if (raw !== null && /"hooks"\s*:/.test(raw)) {
      warnings.push(
        `${join(dir, ".claude", name)} has Claude Code hooks: Copilot runs them too (through PowerShell on Windows, ` +
          "with PowerShell reported as Bash), chat.useClaudeHooks does not stop it, and one that exits non-zero blocks Copilot's tools"
      );
    }
  }
  return warnings;
}

/**
 * The user-level ProofMEM entry's "tools" list against the one this version installs
 * (COPILOT_MCP_TOOLS), as warning lines, like ProofGit's tools check (proofgit.ts). The Copilot CLI
 * obeys the list (VS Code ignores it), so a stale or hand-edited one hides a tool the skills call,
 * or offers tools they never name. Read only: rerunning `init --copilot` writes the list again.
 */
export function copilotToolsWarnings(entry: unknown, serverName: string): string[] {
  const tools = entry && typeof entry === "object" ? (entry as Record<string, unknown>)["tools"] : undefined;
  const rerun = "rerun `init --copilot` to restore it";
  if (!Array.isArray(tools)) {
    return [
      `Copilot config's '${serverName}' server has no "tools" list, so the Copilot CLI offers every tool ProofMEM ` +
        `serves, not the ${COPILOT_MCP_TOOLS.length} the skills use; ${rerun}`,
    ];
  }
  const listed = tools.map((tool) => (typeof tool === "string" ? tool : JSON.stringify(tool) ?? String(tool)));
  const missing = COPILOT_MCP_TOOLS.filter((tool) => !listed.includes(tool));
  const extra = listed.filter((tool) => !COPILOT_MCP_TOOLS.includes(tool));
  if (!missing.length && !extra.length) return [];
  const names = (list: readonly string[]) => list.map((tool) => oneLine(tool).slice(0, 64)).join(", ");
  const parts = [missing.length ? `lacks ${names(missing)}` : "", extra.length ? `also lists ${names(extra)}` : ""];
  return [
    `Copilot config's '${serverName}' tools list ${parts.filter(Boolean).join(" and ")}: it is stale or was edited by ` +
      `hand, and the Copilot CLI obeys it; ${rerun}`,
  ];
}

/** The Copilot events whose hooks add context to a session: a second hook on one can add memory twice. */
const CONTEXT_EVENTS: readonly string[] = ["sessionStart", "userPromptSubmitted"];

/** True when every command an entry carries runs our copilot-hook.mjs (isOwnedCopilotHooks, per entry). */
function isOurHookEntry(entry: unknown): boolean {
  if (!entry || typeof entry !== "object") return false;
  const commands = ["command", "powershell", "bash"]
    .map((field) => (entry as Record<string, unknown>)[field])
    .filter((value) => value !== undefined);
  return commands.length > 0 && commands.every((command) => typeof command === "string" && OUR_SHIM.test(command));
}

/**
 * Hooks other than ours on a session-start or per-prompt event, as warning lines, one per file:
 * `$COPILOT_HOME/hooks/*.json` and the repository's `.github/hooks/*.json`, which Copilot runs too.
 * If one of them injects memory as well, Copilot gets it twice. An entry that runs our hook (ours,
 * or a copy of it) never counts: the hooks' once-only marker keeps those to one. Our own
 * proofmem.json is read the same way, so an entry someone added to it is named too; nothing else
 * checks for that. Only file and event names are printed, never a command.
 */
export function copilotOtherHooksWarnings(home: string, repoRoot: string): string[] {
  const warnings: string[] = [];
  for (const dir of [join(home, "hooks"), join(repoRoot, ".github", "hooks")]) {
    let names: string[];
    try {
      names = readdirSync(dir).filter((name) => name.toLowerCase().endsWith(".json")).sort();
    } catch {
      continue;
    }
    for (const name of names) {
      const file = join(dir, name);
      const raw = readIfExists(file);
      if (raw === null) continue;
      let events: unknown;
      try {
        events = (JSON.parse(raw) as { hooks?: unknown } | null)?.hooks;
      } catch {
        continue;
      }
      if (!events || typeof events !== "object" || Array.isArray(events)) continue;
      const found = CONTEXT_EVENTS.filter((event) => {
        const entries = (events as Record<string, unknown>)[event];
        return Array.isArray(entries) && entries.some((entry) => !isOurHookEntry(entry));
      });
      if (found.length) {
        warnings.push(
          `${oneLine(file)} also registers ${found.join(" and ")} hooks: if they add memory too, Copilot gets it ` +
            "twice. Keep one memory hook per event"
        );
      }
    }
  }
  return warnings;
}

/**
 * GitHub's Copilot Memory, as one advisory line for the doctor (information, never a warning or a
 * failure: nothing on this machine says whether it is on, so a warning could never be cleared). It
 * keeps memories of its own beside ProofMEM's, so the agent would have two memories that can
 * disagree (decision 2026-11-28: ProofMEM is the one memory of record where it runs).
 *
 * VS Code's "chat.copilot.memory.enabled": false does NOT turn it off in Copilot's agent
 * (measured 2026-11-29, VS Code 1.148), so the advice never depends on settings.json. The real
 * switch is the GitHub account setting; organization owners use the organization's Copilot Memory
 * policy; the Copilot CLI has /memory off.
 */
export function copilotMemoryAdvice(): string {
  return (
    "Copilot Memory is GitHub's own memory, and ProofMEM should be the one memory of record. Turn it off in GitHub " +
    "(profile picture > Copilot settings > Features > Copilot Memory > \"Don't use memories\"; organization owners: " +
    "the organization's Copilot Memory policy) and in the Copilot CLI with /memory off. VS Code's " +
    "\"chat.copilot.memory.enabled\" does not turn it off in Copilot's agent"
  );
}

/** User-level VS Code settings that undercut Copilot's safety, as warning lines. */
export function vscodeSettingsWarnings(settingsPath: string = vscodeUserSettingsPath()): string[] {
  const raw = readIfExists(settingsPath);
  if (raw === null) return [];
  const warnings: string[] = [];
  if (/"chat\.tools\.global\.autoApprove"\s*:\s*true/.test(raw)) {
    warnings.push(
      `${settingsPath}: "chat.tools.global.autoApprove": true lets Copilot run every terminal command and MCP tool ` +
        'without asking; set it to false'
    );
  }
  return warnings;
}
