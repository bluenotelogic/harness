// claude-adapter.mjs: the ProofMEM memory hooks for Claude Code, run through claude-memory-hook.mjs
// from the proofmem-memory plugin (src/claudememory.ts). Like the Codex and Copilot ones they only
// read memory: session start injects the repository's memory once, and each prompt adds the notes it
// needs. Nothing is written to ProofMEM; writes stay with the agent, through the proofmem-memory skill.
//
// Claude Code passes {session_id, transcript_path, cwd, hook_event_name, source | prompt, ...} on
// stdin and reads {"hookSpecificOutput": {"hookEventName", "additionalContext"}} from stdout for
// SessionStart and UserPromptSubmit (Claude Code's hooks reference). It caps what a hook adds to the
// context at 10,000 characters and keeps the rest in a file the model may not read, so the adapter
// asks the memory core for a block that fits and cuts at that limit.
//
// Stand-down. Claude Code has no counterpart of Caveau Harness's Codex stand-down, so this adapter
// stands down itself when the same memory already arrives another way: a Caveau memory hook
// (memory-door.mjs, caveau-session-start.mjs, caveau-user-prompt.mjs, or the core scripts run
// directly) registered for the same event in the user's own settings.json, or in a project's
// .claude/settings.json or .claude/settings.local.json from the working folder up to the repository
// root. The installer refuses to add the plugin over the user-level ones in the first place.
// The shared flow (door, hook key, marker, memory core) is memory-hook.mjs.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { findUpToRepoRoot, INSTALL_ROOT, memoryContext, parsePayload, readStdin } from "./memory-hook.mjs";

export const ACTIONS = Object.freeze(["session-start", "prompt"]);
const EVENT = Object.freeze({ "session-start": "SessionStart", prompt: "UserPromptSubmit" });
export const MAX_CHARS = Object.freeze({ "session-start": 10_000, prompt: 10_000 });
export const OTHER_MEMORY_HOOK = /(?:^|[\s"'/\\])(?:memory-door|caveau-session-start|caveau-user-prompt|mem-session-start|mem-prompt-context|mem-hot-context|caveaumem-fast)(?:\.(?:sh|mjs))?(?=$|[\s"'])/;
const RENEW_HINT = "Renew it by re-running `npx @bluenotelogic/harness init --claude --hooks`.";
const NOTHING = "{}";

const str = (value) => (typeof value === "string" ? value : "");

/** Claude Code's payload as the memory core's input. */
export function normalize(payload) {
  const p = payload && typeof payload === "object" ? payload : {};
  return {
    session_id: str(p.session_id),
    cwd: str(p.cwd),
    source: str(p.source),
    prompt: str(p.prompt).trimEnd(),
  };
}

/** The first Caveau memory hook `file` registers for `event`, as "<file>: <script>", or "". */
export function memoryHookIn(file, event) {
  let settings = null;
  try {
    settings = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return "";
  }
  const groups = Array.isArray(settings?.hooks?.[event]) ? settings.hooks[event] : [];
  for (const group of groups) {
    for (const hook of Array.isArray(group?.hooks) ? group.hooks : []) {
      const match = OTHER_MEMORY_HOOK.exec(str(hook?.command));
      if (match) return `${file}: ${match[0].trim().replace(/^["'/\\]/, "")}`;
    }
  }
  return "";
}

/** Claude Code's user folder: $CLAUDE_CONFIG_DIR when set, else ~/.claude. */
export function claudeConfigDir(env = process.env, home = homedir()) {
  const configured = str(env.CLAUDE_CONFIG_DIR).trim();
  return configured ? path.resolve(configured) : path.join(home, ".claude");
}

/**
 * Another memory hook for this action that would inject the same memory, or "" when there is none.
 * `home` is for tests.
 */
export function otherMemoryHook(cwd, action, env = process.env, home = homedir()) {
  const event = EVENT[action];
  if (!event) return "";
  const user = memoryHookIn(path.join(claudeConfigDir(env, home), "settings.json"), event);
  if (user || !cwd) return user;
  return findUpToRepoRoot(cwd, (dir) =>
    memoryHookIn(path.join(dir, ".claude", "settings.json"), event) ||
    memoryHookIn(path.join(dir, ".claude", "settings.local.json"), event), home);
}

const emit = (context, action) => (context
  ? JSON.stringify({ hookSpecificOutput: { hookEventName: EVENT[action], additionalContext: context.slice(0, MAX_CHARS[action]) } })
  : NOTHING);

/**
 * One hook call. Returns the JSON line to print. Options exist for tests: env, stdin (text), root,
 * config, door, now, home.
 */
export async function main(action, options = {}) {
  const env = options.env ?? process.env;
  const root = options.root ?? INSTALL_ROOT;
  if (action === "probe") return JSON.stringify({ ok: true, adapter: "claude", root });
  if (!ACTIONS.includes(action)) return NOTHING;

  const payload = parsePayload(options.stdin ?? await readStdin());
  // A hook registered under the wrong event, or a payload for another one, injects nothing.
  if (payload.hook_event_name && payload.hook_event_name !== EVENT[action]) return NOTHING;
  const input = normalize(payload);
  if (!input.cwd) return NOTHING;
  const context = await memoryContext({
    action,
    input,
    env,
    root,
    config: options.config,
    door: options.door,
    now: options.now,
    host: "claude",
    renewHint: RENEW_HINT,
    maxChars: MAX_CHARS[action],
    standDown: () => otherMemoryHook(input.cwd, action, env, options.home),
  });
  return emit(context, action);
}
