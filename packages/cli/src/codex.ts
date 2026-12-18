/**
 * Codex target for the memory hooks (`init --codex --hooks`): the Codex CLI, and the Codex IDE
 * extension, which runs the same engine. Both read user-level hooks from $CODEX_HOME/hooks.json
 * (default ~/.codex).
 *
 * WHAT CODEX REQUIRES (P0 2026-11-12/14, and Caveau Harness 0.2.10's real Codex runs):
 *   - It runs a hook only once the user has approved it in Codex's own hook review, and records the
 *     approval in config.toml as [hooks.state.'<hooks.json>:<event>:<group>:<index>'] with a
 *     trusted_hash this CLI cannot compute. So the installer never writes an approval: it says how
 *     to give one, and the doctor warns while none is recorded at these hooks' positions.
 *   - Approvals are keyed by position, so the installer never moves anyone's group: it updates its
 *     own group in place, or appends it at the end of the event's list.
 *   - Caveau Harness's Codex adapter stands its own memory down when this file registers
 *     codex-memory-hook.mjs by a literal absolute path that exists, in a group with no matcher
 *     (scripts/codex-hook.mjs, userMemoryHookRegistered). The entries below are written to match.
 *   - Hand-installed copies of the Caveau memory hooks (caveau-session-start.mjs,
 *     caveau-user-prompt.mjs) inject the same memory, so finding them registered stops the install.
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { HOOK_KEY_SHAPE, hookKeyExpiresAt, hookKeyExpiry } from "./hookkey.js";
import { hookCommand, probeAnsweredOk, probeShim } from "./hooks.js";
import { isOwnedSkillFolder, SKILL_MARKER } from "./skills.js";
import { readIfExists, type FileChange } from "./writers.js";

/** $CODEX_HOME when set (an empty value counts as unset), else ~/.codex: Caveau Harness's rule. */
export function codexHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  const configured = (env["CODEX_HOME"] ?? "").trim();
  return configured ? resolve(configured) : join(homedir(), ".codex");
}

/**
 * Codex reads user-level skills from here (P0: the Codex IDE and CLI do). VS Code 1.148's Copilot
 * harness reads it too (2026-11-28); the headless Copilot CLI engine 1.0.87 did not.
 */
export function codexSkillsRoot(): string {
  return join(homedir(), ".agents", "skills");
}

export interface CodexHookPaths {
  /** The registration: Codex's user-level hooks file. */
  hooks: string;
  /** Where Codex records hook approvals. */
  configToml: string;
  /** The hooks' own folder: scripts/, config.json and our ownership marker. */
  runtime: string;
  scripts: string;
  config: string;
}

export function codexHookPaths(home: string): CodexHookPaths {
  const runtime = join(home, "proofmem");
  return {
    hooks: join(home, "hooks.json"),
    configToml: join(home, "config.toml"),
    runtime,
    scripts: join(runtime, "scripts"),
    config: join(runtime, "config.json"),
  };
}

/** The hooks' runtime, installed byte for byte from assets/shared/ into <home>/proofmem/scripts/. */
export const CODEX_HOOK_FILES: readonly string[] = Object.freeze([
  "codex-memory-hook.mjs",
  "codex-adapter.mjs",
  "memory-hook.mjs",
  "hook-core.mjs",
  "resolve-bash.mjs",
  "door.mjs",
  "caveaumem-fast.mjs",
]);

/**
 * The events the hooks answer: each one's action, its timeout in seconds (Caveau Harness's
 * CODEX_TIMEOUT_S for the same memory steps), and the event's name in Codex's approval keys. Only
 * reads: nothing on Stop or SessionEnd, and never a tool event.
 */
export const CODEX_HOOK_EVENTS: Readonly<Record<string, { action: string; timeoutSec: number; approvalEvent: string }>> = Object.freeze({
  SessionStart: Object.freeze({ action: "session-start", timeoutSec: 30, approvalEvent: "session_start" }),
  UserPromptSubmit: Object.freeze({ action: "prompt", timeoutSec: 20, approvalEvent: "user_prompt_submit" }),
});

/**
 * The egress guard (Injection Shield), vendored from Caveau Harness: one PreToolUse group, after
 * every other, that checks each shell command and patch before Codex runs it. Codex hooks cannot
 * ask, so the guard answers allow or deny. It is installed beside the memory hooks' runtime.
 */
export const CODEX_EGRESS_FILE = "egress-guard.mjs";
export const CODEX_EGRESS_EVENT = "PreToolUse";
export const CODEX_EGRESS_APPROVAL_EVENT = "pre_tool_use";
export const CODEX_EGRESS_MATCHER = "^Bash$|^apply_patch$";
const CODEX_EGRESS_IOC_ONLY = "--missing-allowlist=ioc-only";
const OUR_EGRESS = /\/proofmem\/scripts\/egress-guard\.mjs" /;
const ANY_EGRESS = /egress-guard\.mjs/;

/**
 * The guard's command. `iocOnly`: with no allowlist file the guard refuses campaign domains and lets
 * pushes to existing remotes through, instead of refusing every remote (egress.ts). It has no effect
 * once the allowlist exists, and the command is never changed afterwards, because Codex would then
 * stop running the guard until it is approved again.
 */
export function codexEgressCommand(home: string, iocOnly: boolean): string {
  const guard = join(codexHookPaths(home).scripts, CODEX_EGRESS_FILE);
  return hookCommand(guard, iocOnly ? `--host=codex ${CODEX_EGRESS_IOC_ONLY}` : "--host=codex", "Codex", "CODEX_HOME");
}

export function codexEgressGroup(home: string, iocOnly: boolean): { matcher: string; hooks: CodexHookEntry[] } {
  const command = codexEgressCommand(home, iocOnly);
  return { matcher: CODEX_EGRESS_MATCHER, hooks: [{ type: "command", command, commandWindows: command, timeout: 30, statusMessage: "egress guard" }] };
}

const CODEX_EGRESS_FOREIGN = "Codex already runs an egress guard";

/** True when this plan left an egress guard someone else installed in place of adding ours. */
export function isCodexEgressSkipped(changes: ReadonlyArray<{ notice?: string }>): boolean {
  return changes.some((c) => c.notice?.startsWith(CODEX_EGRESS_FOREIGN) === true);
}

/** Ours: a group in which every hook runs our installed egress-guard.mjs, in each command field it has. */
export function isOurEgressGroup(group: unknown): boolean {
  const hooks = hooksOf(group);
  return hooks.length > 0 && hooks.every((hook) => {
    const fields = ["command", "commandWindows"].map((f) => (hook as Record<string, unknown> | null)?.[f]).filter((v) => v !== undefined);
    return fields.length > 0 && fields.every((v) => typeof v === "string" && OUR_EGRESS.test(v));
  });
}

/** The position of a PreToolUse group someone else installed that runs an egress guard, else -1. */
export function foreignEgressGroup(list: unknown[]): number {
  return list.findIndex((group) => !isOurEgressGroup(group) && hooksOf(group).some((hook) =>
    ["command", "commandWindows"].some((f) => ANY_EGRESS.test(str((hook as Record<string, unknown> | null)?.[f])))));
}

/** The hand-installed copies of the same memory hooks (Caveau Harness integrations/claude-code/hooks). */
const LEGACY_MEMORY_HOOK = /(?:^|[\s"'/\\])(caveau-session-start|caveau-user-prompt)\.mjs(?=$|[\s"'])/;
const OUR_SHIM = /\/proofmem\/scripts\/codex-memory-hook\.mjs" /;

export interface CodexHookEntry {
  type: "command";
  command: string;
  commandWindows: string;
  timeout: number;
  statusMessage: string;
}

export function codexHookCommand(shim: string, action: string): string {
  return hookCommand(shim, action, "Codex", "CODEX_HOME");
}

/** Our group for each event: one hook, no matcher, the same command on every platform. */
export function codexHookGroups(home: string): Record<string, { hooks: CodexHookEntry[] }> {
  const shim = join(codexHookPaths(home).scripts, "codex-memory-hook.mjs");
  const groups: Record<string, { hooks: CodexHookEntry[] }> = {};
  for (const [event, { action, timeoutSec }] of Object.entries(CODEX_HOOK_EVENTS)) {
    const command = codexHookCommand(shim, action);
    groups[event] = { hooks: [{ type: "command", command, commandWindows: command, timeout: timeoutSec, statusMessage: "ProofMEM memory" }] };
  }
  return groups;
}

const str = (value: unknown): string => (typeof value === "string" ? value : "");

function hooksOf(group: unknown): unknown[] {
  const hooks = (group as { hooks?: unknown } | null)?.hooks;
  return Array.isArray(hooks) ? hooks : [];
}

/** Ours: a group in which every hook runs our codex-memory-hook.mjs, in each command field it has. */
export function isOurCodexGroup(group: unknown): boolean {
  const hooks = hooksOf(group);
  return hooks.length > 0 && hooks.every((hook) => {
    const fields = ["command", "commandWindows"].map((f) => (hook as Record<string, unknown> | null)?.[f]).filter((v) => v !== undefined);
    return fields.length > 0 && fields.every((v) => typeof v === "string" && OUR_SHIM.test(v));
  });
}

/** The hand-installed Caveau memory hooks a hooks catalog registers, as "Event: file" lines. */
export function legacyCodexMemoryHooks(catalog: unknown): string[] {
  const found = new Set<string>();
  const events = (catalog as { hooks?: Record<string, unknown> } | null)?.hooks ?? {};
  for (const [event, groups] of Object.entries(events)) {
    for (const group of Array.isArray(groups) ? groups : []) {
      for (const hook of hooksOf(group)) {
        for (const field of ["command", "commandWindows"]) {
          const match = LEGACY_MEMORY_HOOK.exec(str((hook as Record<string, unknown> | null)?.[field]));
          if (match) found.add(`${event}: ${match[1]}.mjs`);
        }
      }
    }
  }
  return [...found];
}

/** The hooks catalog in `raw`, or an Error saying why it cannot be merged into. */
function parseCatalog(raw: string, path: string): Record<string, unknown> {
  let catalog: unknown;
  try {
    catalog = JSON.parse(raw);
  } catch {
    throw new Error(`${path} is not valid JSON, so the Codex hooks cannot be added to it. Fix it by hand (Codex cannot read it either), then rerun.`);
  }
  const hooks = (catalog as { hooks?: unknown } | null)?.hooks;
  if (!catalog || typeof catalog !== "object" || Array.isArray(catalog) ||
      (hooks !== undefined && (!hooks || typeof hooks !== "object" || Array.isArray(hooks)))) {
    throw new Error(`${path} is not a Codex hooks file ({"hooks": {...}}), so it was left untouched. Fix it by hand, then rerun.`);
  }
  return catalog as Record<string, unknown>;
}

/**
 * Throws when --hooks could not install cleanly: a hook path a shell would read, a hooks.json that
 * cannot be merged into or that already registers the hand-installed memory hooks, or a runtime
 * folder someone else owns. Run before sign-in, and again when planning.
 */
export function assertCodexHooksTarget(home: string): void {
  codexHookGroups(home);
  const paths = codexHookPaths(home);
  const raw = readIfExists(paths.hooks);
  if (raw !== null) {
    const legacy = legacyCodexMemoryHooks(parseCatalog(raw, paths.hooks));
    if (legacy.length) {
      throw new Error(
        `${paths.hooks} already registers the Caveau memory hooks (${legacy.join(", ")}). They inject the same ` +
          "memory, so adding these would inject it twice. Remove those entries by hand (Codex then asks you to " +
          "approve the hooks registered after them again), then rerun, or run --codex without --hooks."
      );
    }
  }
  if (existsSync(paths.runtime) && !isOwnedSkillFolder(paths.runtime)) {
    throw new Error(
      `refusing to replace ${paths.runtime}: it exists but @bluenotelogic/harness did not install it ` +
        `(no ${SKILL_MARKER}). Rename or remove it, or rerun without --hooks.`
    );
  }
}

function sharedAssetDir(): string {
  return fileURLToPath(new URL("../assets/shared/", import.meta.url));
}

export interface CodexHooksInstall {
  home: string;
  /** The shared hook key's file (hookkey.ts). The installer writes the key itself, before this. */
  hookTokenFile: string;
  memoryApiUrl: string;
  /**
   * The egress guard: "ioc-only" when the machine has no allowlist after this run, null when it
   * has one, undefined to install no guard. A group already installed keeps the command it has.
   */
  egressMissingAllowlist?: "ioc-only" | null;
}

/**
 * Plan the Codex memory hooks: the runtime, its marker and credential-free config.json, then the
 * merged hooks.json, last, so that Codex never runs a hook whose files are not there. In hooks.json
 * our group is updated where it is, or appended after every other group; nothing else moves, so
 * every approval Codex recorded stays on the hook it was given for.
 */
export function planCodexHooks(opts: CodexHooksInstall): FileChange[] {
  assertCodexHooksTarget(opts.home);
  const paths = codexHookPaths(opts.home);
  const changes: FileChange[] = CODEX_HOOK_FILES.map((name) => {
    const path = join(paths.scripts, name);
    return { path, before: readIfExists(path), after: readFileSync(join(sharedAssetDir(), name), "utf8") };
  });
  const markerPath = join(paths.runtime, SKILL_MARKER);
  const marker = {
    managed_by: "@bluenotelogic/harness",
    what: "ProofMEM memory hooks for Codex",
    why:
      "Installed by `bnl-harness init --codex --hooks`; rerunning it replaces this folder. " +
      `To remove the hooks, delete their two entries from ${paths.hooks} and this folder.`,
  };
  changes.push({ path: markerPath, before: readIfExists(markerPath), after: `${JSON.stringify(marker, null, 2)}\n` });
  const config = { memoryApiUrl: opts.memoryApiUrl, hookTokenFile: resolve(opts.hookTokenFile) };
  changes.push({ path: paths.config, before: readIfExists(paths.config), after: `${JSON.stringify(config, null, 2)}\n` });

  const raw = readIfExists(paths.hooks);
  const catalog = raw === null ? {} : parseCatalog(raw, paths.hooks);
  const hooks: Record<string, unknown> = { ...((catalog["hooks"] as Record<string, unknown> | undefined) ?? {}) };
  for (const [event, group] of Object.entries(codexHookGroups(opts.home))) {
    const list = Array.isArray(hooks[event]) ? [...(hooks[event] as unknown[])] : [];
    const at = list.findIndex(isOurCodexGroup);
    if (at >= 0) list[at] = group;
    else list.push(group);
    hooks[event] = list;
  }

  // The egress guard: updated where it is, or appended after every other PreToolUse group. Not
  // added where another egress guard already runs (a hand-installed one), which would check twice.
  let notice: string | undefined;
  if (opts.egressMissingAllowlist !== undefined) {
    const list = Array.isArray(hooks[CODEX_EGRESS_EVENT]) ? [...(hooks[CODEX_EGRESS_EVENT] as unknown[])] : [];
    const foreign = foreignEgressGroup(list);
    if (foreign >= 0) {
      notice = `${CODEX_EGRESS_FOREIGN} (${CODEX_EGRESS_EVENT} group ${foreign}), so this install adds none`;
    } else {
      const guardPath = join(paths.scripts, CODEX_EGRESS_FILE);
      // Planned before hooks.json, so Codex never runs a guard whose file is not there.
      changes.push({
        path: guardPath,
        before: readIfExists(guardPath),
        after: readFileSync(join(sharedAssetDir(), CODEX_EGRESS_FILE), "utf8"),
      });
      const at = list.findIndex(isOurEgressGroup);
      const existing = at >= 0 ? hooksOf(list[at]).map((h) => str((h as Record<string, unknown> | null)?.["command"])).join(" ") : null;
      const iocOnly = existing !== null ? existing.includes(CODEX_EGRESS_IOC_ONLY) : opts.egressMissingAllowlist === "ioc-only";
      const group = codexEgressGroup(opts.home, iocOnly);
      if (at >= 0) list[at] = group;
      else list.push(group);
      hooks[CODEX_EGRESS_EVENT] = list;
    }
  }
  changes.push({
    path: paths.hooks,
    before: raw,
    after: `${JSON.stringify({ ...catalog, hooks }, null, 2)}\n`,
    ...(notice ? { notice } : {}),
  });
  return changes;
}

/** Codex's approval key for the hook at `group`/`index` of `event` in `hooksFile`. */
export function codexApprovalKey(hooksFile: string, approvalEvent: string, group: number, index = 0): string {
  return `${hooksFile}:${approvalEvent}:${group}:${index}`;
}

/** True when config.toml has an approval table for this key (either TOML string form). */
function approvalRecorded(configToml: string, key: string): boolean {
  return configToml.includes(`[hooks.state.'${key}']`) || configToml.includes(`[hooks.state."${key.replace(/\\/g, "\\\\")}"]`);
}

/**
 * The doctor's read-only checks of installed Codex hooks: the registration (our group per event,
 * with no matcher and our command in both fields, and none elsewhere), the runtime, its config, the
 * hook key, a load drill that runs the installed shim as Codex does (`node` from PATH), and whether
 * Codex has an approval on record at our hooks' positions. A recorded approval does not prove the
 * hook will run (Codex re-asks when a command changes, and this CLI cannot compute its hash), so only
 * a missing one is reported. Every failure starts with "Codex hook"; the key's names the
 * "credential store".
 *
 * `pending` names each hook of ours that has no approval on record ("SessionStart", "UserPromptSubmit",
 * "egress guard"), each also a warning. Codex does not run such a hook at all, so the doctor's verdict
 * says "not active yet" instead of "healthy" while the list is not empty.
 */
export function codexHooksStatus(
  home: string,
  keyFile: string,
  now: number = Date.now(),
  probe: (shim: string) => string | null = probeShim
): { failures: string[]; warnings: string[]; pending: string[] } {
  const failures: string[] = [];
  const warnings: string[] = [];
  const pending: string[] = [];
  const paths = codexHookPaths(home);
  const rerun = "rerun `init --codex --hooks`";

  const raw = readIfExists(paths.hooks);
  let catalog: Record<string, unknown> | null = null;
  if (raw === null) {
    failures.push(`Codex hooks file ${paths.hooks} is missing; ${rerun}`);
  } else {
    try {
      catalog = parseCatalog(raw, paths.hooks);
    } catch (error) {
      failures.push(`Codex hooks file: ${(error as Error).message}`);
    }
  }
  const approvals = readIfExists(paths.configToml) ?? "";
  if (catalog) {
    const events = (catalog["hooks"] as Record<string, unknown> | undefined) ?? {};
    let expected: Record<string, { hooks: CodexHookEntry[] }> = {};
    try {
      expected = codexHookGroups(home);
    } catch (error) {
      failures.push(`Codex hooks cannot be registered from ${paths.scripts}: ${(error as Error).message}`);
    }
    for (const [event, group] of Object.entries(expected)) {
      const want = group.hooks[0];
      const list = Array.isArray(events[event]) ? (events[event] as unknown[]) : [];
      const ours = list.map((g, i) => ({ g, i })).filter(({ g }) => isOurCodexGroup(g));
      if (!ours.length || !want) {
        failures.push(`Codex hooks file has no ProofMEM ${event} hook; ${rerun}`);
        continue;
      }
      if (ours.length > 1) failures.push(`Codex hooks file registers the ProofMEM ${event} hook ${ours.length} times, so memory comes more than once; ${rerun}`);
      const { g, i } = ours[0] as { g: unknown; i: number };
      const matcher = str((g as Record<string, unknown>)["matcher"]).trim();
      const hook = hooksOf(g)[0] as Record<string, unknown>;
      if ((matcher && matcher !== "*") || hook["command"] !== want.command || hook["commandWindows"] !== want.commandWindows) {
        failures.push(`Codex hooks file's ProofMEM ${event} hook is not the one this install runs (${want.command}); ${rerun}`);
      }
      const approvalEvent = CODEX_HOOK_EVENTS[event]?.approvalEvent ?? event;
      if (!approvalRecorded(approvals, codexApprovalKey(paths.hooks, approvalEvent, i))) {
        pending.push(event);
        warnings.push(
          `Codex has no approval on record for the ProofMEM ${event} hook, and it runs only approved hooks: ` +
            "start `codex` in a terminal and approve it in the hook review"
        );
      }
    }
    const elsewhere = Object.entries(events)
      .filter(([event, list]) => !Object.hasOwn(CODEX_HOOK_EVENTS, event) && Array.isArray(list) && list.some(isOurCodexGroup))
      .map(([event]) => event);
    if (elsewhere.length) {
      failures.push(`Codex hooks file also runs the ProofMEM hook on ${elsewhere.join(", ")}, which it never answers; ${rerun}`);
    }
    const legacy = legacyCodexMemoryHooks(catalog);
    if (legacy.length) {
      warnings.push(`Codex hooks file also registers the hand-installed Caveau memory hooks (${legacy.join(", ")}), so memory comes twice; remove those entries`);
    }

    // The egress guard: ours, unless another egress guard already runs (then none of ours is expected).
    const pre = Array.isArray(events[CODEX_EGRESS_EVENT]) ? (events[CODEX_EGRESS_EVENT] as unknown[]) : [];
    if (foreignEgressGroup(pre) < 0) {
      const mine = pre.map((g, i) => ({ g, i })).filter(({ g }) => isOurEgressGroup(g));
      if (!mine.length) {
        failures.push(`Codex hooks file has no egress guard (${CODEX_EGRESS_EVENT}), so nothing checks where Codex sends code; ${rerun}`);
      } else {
        if (mine.length > 1) failures.push(`Codex hooks file registers the egress guard ${mine.length} times; ${rerun}`);
        const { g, i } = mine[0] as { g: unknown; i: number };
        const hook = hooksOf(g)[0] as Record<string, unknown>;
        const known = [true, false].some((ioc) => {
          const want = codexEgressCommand(home, ioc);
          return hook["command"] === want && hook["commandWindows"] === want;
        });
        if (str((g as Record<string, unknown>)["matcher"]) !== CODEX_EGRESS_MATCHER || !known) {
          failures.push(`Codex hooks file's egress guard is not the one this install runs (${codexEgressCommand(home, false)}); ${rerun}`);
        }
        if (!existsSync(join(paths.scripts, CODEX_EGRESS_FILE))) {
          failures.push(`Codex egress guard ${join(paths.scripts, CODEX_EGRESS_FILE)} is missing, so Codex cannot run it; ${rerun}`);
        }
        if (!approvalRecorded(approvals, codexApprovalKey(paths.hooks, CODEX_EGRESS_APPROVAL_EVENT, i))) {
          pending.push("egress guard");
          warnings.push(
            "Codex has no approval on record for the egress guard, and until it has one Codex checks no command: " +
              "start `codex` in a terminal and approve it in the hook review"
          );
        }
      }
    }
  }

  const missing = CODEX_HOOK_FILES.filter((name) => !existsSync(join(paths.scripts, name)));
  if (missing.length) {
    failures.push(`Codex hooks are missing ${missing.join(", ")} in ${paths.scripts}, so they run with no memory; ${rerun}`);
  }

  let config: Record<string, unknown> | null = null;
  try {
    const parsed = JSON.parse(readIfExists(paths.config) ?? "null") as unknown;
    config = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    config = null;
  }
  if (!config) {
    failures.push(`Codex hooks config ${paths.config} is missing or invalid; ${rerun}`);
  } else {
    if (typeof config["memoryApiUrl"] !== "string" || !/^https?:\/\//.test(config["memoryApiUrl"])) {
      failures.push(`Codex hooks config ${paths.config} has no http(s) memoryApiUrl; ${rerun}`);
    }
    if (typeof config["hookTokenFile"] !== "string" || resolve(config["hookTokenFile"]) !== resolve(keyFile)) {
      failures.push(`Codex hooks config ${paths.config} does not name the hook key ${keyFile}; ${rerun}`);
    }
  }

  const key = readIfExists(keyFile)?.trim() ?? "";
  if (!HOOK_KEY_SHAPE.test(key)) {
    failures.push(`Codex hook key (owner credential store ${keyFile}) is missing or invalid; ${rerun}`);
  }
  const expiresAt = hookKeyExpiresAt(keyFile, config?.["hookTokenExpiresAt"]);
  const expiry = hookKeyExpiry(expiresAt, now);
  if (expiry === "expired") {
    failures.push(`Codex hook key expired at ${String(expiresAt)}, so the hooks run with no memory; ${rerun} to renew it`);
  } else if (expiry === "soon") {
    warnings.push(`Codex hook key expires at ${String(expiresAt)}; ${rerun} to renew it`);
  }

  if (!missing.length) {
    const answer = probe(join(paths.scripts, "codex-memory-hook.mjs"));
    if (answer === null) {
      failures.push("Codex hooks run `node`, and no `node` is on this PATH, so they never start");
    } else if (!probeAnsweredOk(answer)) {
      failures.push(`Codex hooks cannot load their modules from ${paths.scripts}, so they run with no memory; ${rerun}`);
    }
  }
  return { failures, warnings, pending };
}

/**
 * The doctor's closing verdict while Codex has hooks of ours with no approval on record (`pending`
 * from codexHooksStatus), or null when there are none. The install itself is fine, so this is not a
 * failure, but it is not "healthy" either: Codex runs none of those hooks until a person approves
 * them in its own hook review, which this CLI cannot do (nor compute the hash Codex records).
 */
export function codexNotActiveVerdict(pending: readonly string[]): string | null {
  if (!pending.length) return null;
  const names = pending.map((p) => (p === "egress guard" ? "the egress guard" : `the ${p} hook`));
  const list = names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}` : names[0];
  const memory = pending.some((p) => p !== "egress guard");
  const guard = pending.includes("egress guard");
  const effect = [
    ...(memory ? ["Codex gets no ProofMEM memory from them"] : []),
    ...(guard ? ["the egress guard checks no command Codex runs"] : []),
  ].join(", and ");
  return (
    `Installed, but not active yet: Codex runs a hook only after a person approves it, and it has no approval ` +
    `on record for ${list} (${pending.length} hook${pending.length === 1 ? "" : "s"}). Until then ${effect}. ` +
    "Start `codex` in a terminal, approve them in its hook review, then run `doctor` again."
  );
}

/**
 * What the egress guard Codex runs does with no allowlist file: "ioc-only" or "refuse", read from
 * the command of our group or of an egress guard someone else installed; null when none runs.
 */
export function codexEgressMode(home: string): "ioc-only" | "refuse" | null {
  const raw = readIfExists(codexHookPaths(home).hooks);
  if (raw === null) return null;
  let list: unknown[] = [];
  try {
    const events = (JSON.parse(raw) as { hooks?: Record<string, unknown> } | null)?.hooks ?? {};
    list = Array.isArray(events[CODEX_EGRESS_EVENT]) ? (events[CODEX_EGRESS_EVENT] as unknown[]) : [];
  } catch {
    return null;
  }
  const foreign = foreignEgressGroup(list);
  const at = foreign >= 0 ? foreign : list.findIndex(isOurEgressGroup);
  if (at < 0) return null;
  const commands = hooksOf(list[at]).map((h) => str((h as Record<string, unknown> | null)?.["command"])).join(" ");
  return commands.includes(CODEX_EGRESS_IOC_ONLY) ? "ioc-only" : "refuse";
}

/** True when `home`'s hooks.json registers our hooks (the doctor checks them then, unasked). */
export function codexHooksRegistered(home: string): boolean {
  const raw = readIfExists(codexHookPaths(home).hooks);
  if (raw === null) return false;
  try {
    const events = (JSON.parse(raw) as { hooks?: Record<string, unknown> } | null)?.hooks ?? {};
    return Object.values(events).some((list) => Array.isArray(list) && list.some(isOurCodexGroup));
  } catch {
    return false;
  }
}
