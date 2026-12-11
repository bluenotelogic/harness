// codex-adapter.mjs: the ProofMEM memory hooks for Codex (the Codex CLI, and the Codex IDE extension,
// which runs the same engine), run through codex-memory-hook.mjs. Like the Copilot ones they only
// read memory: session start injects the repository's memory once, and each prompt adds the notes it
// needs. Nothing is written to ProofMEM; writes stay with the agent, through the proofmem-memory skill.
//
// Codex runs user-level hooks from $CODEX_HOME/hooks.json, and only the ones the user has approved in
// Codex's own hook review. It passes a snake_case payload on stdin ({session_id, cwd,
// hook_event_name, source, prompt, ...}) and reads {"continue": true, "hookSpecificOutput":
// {"hookEventName", "additionalContext"}} from stdout: the shapes Caveau Harness's Codex adapter
// (scripts/codex-hook.mjs) has used with real Codex runs since 0.2.10, with the same caps.
//
// Stand-down. Caveau Harness's Codex hook, from its plugin or from a harness repository's
// .codex/hooks.json, already stands its memory down when this hook is registered (its
// USER_MEMORY_HOOKS name codex-memory-hook.mjs). So the only memory hook that counts here is one
// that would not stand down: a project .codex/hooks.json running the Caveau memory scripts directly.
// The shared flow (door, hook key, marker, memory core) is memory-hook.mjs.
import { readFileSync } from "node:fs";
import path from "node:path";
import { findUpToRepoRoot, INSTALL_ROOT, memoryContext, parsePayload, readStdin } from "./memory-hook.mjs";

export const ACTIONS = Object.freeze(["session-start", "prompt"]);
const EVENT = Object.freeze({ "session-start": "SessionStart", prompt: "UserPromptSubmit" });
export const MAX_CHARS = Object.freeze({ "session-start": 24_000, prompt: 12_000 });
const DIRECT_MEMORY_HOOK = /(?:^|[\s"'/\\])(?:mem-session-start|mem-prompt-context|mem-hot-context|caveau-session-start|caveau-user-prompt|caveaumem-fast)(?:\.(?:sh|mjs))?(?=$|[\s"'])/;
const RENEW_HINT = "Renew it by re-running `npx @bluenotelogic/harness init --codex --hooks`.";
const NOTHING = JSON.stringify({ continue: true });

const str = (value) => (typeof value === "string" ? value : "");

/** Codex's snake_case payload as the memory core's input. */
export function normalize(payload) {
  const p = payload && typeof payload === "object" ? payload : {};
  return {
    session_id: str(p.session_id),
    cwd: str(p.cwd),
    source: str(p.source),
    prompt: str(p.prompt).trimEnd(),
  };
}

/**
 * A memory hook for this action that a project's own .codex/hooks.json registers and that would not
 * stand down for these hooks, looked for from `cwd` up to the repository root; "" when there is none.
 * `home` is for tests (memory-hook.mjs findUpToRepoRoot).
 */
export function projectMemoryHook(cwd, action, home) {
  const event = EVENT[action];
  if (!cwd || !event) return "";
  return findUpToRepoRoot(cwd, (dir) => {
    const file = path.join(dir, ".codex", "hooks.json");
    let catalog = null;
    try {
      catalog = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      catalog = null;
    }
    const groups = Array.isArray(catalog?.hooks?.[event]) ? catalog.hooks[event] : [];
    for (const group of groups) {
      for (const hook of Array.isArray(group?.hooks) ? group.hooks : []) {
        for (const field of ["command", "commandWindows"]) {
          const match = DIRECT_MEMORY_HOOK.exec(str(hook?.[field]));
          if (match) return `${file}: ${match[0].trim().replace(/^["'/\\]/, "")}`;
        }
      }
    }
    return "";
  }, home);
}

const emit = (context, action) => (context
  ? JSON.stringify({ continue: true, hookSpecificOutput: { hookEventName: EVENT[action], additionalContext: context.slice(0, MAX_CHARS[action]) } })
  : NOTHING);

/**
 * One hook call. Returns the JSON line to print. Options exist for tests: env, stdin (text), root,
 * config, door, now.
 */
export async function main(action, options = {}) {
  const env = options.env ?? process.env;
  const root = options.root ?? INSTALL_ROOT;
  if (action === "probe") return JSON.stringify({ ok: true, adapter: "codex", root });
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
    host: "codex",
    renewHint: RENEW_HINT,
    maxChars: MAX_CHARS[action],
    standDown: () => projectMemoryHook(input.cwd, action),
  });
  return emit(context, action);
}
