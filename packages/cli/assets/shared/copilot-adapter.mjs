// copilot-adapter.mjs: the ProofMEM memory hooks for GitHub Copilot (VS Code's Copilot harness and
// the Copilot CLI), run through copilot-hook.mjs. They only read memory. Session start injects the
// repository's memory once, and each prompt adds the notes it needs. Nothing is written to ProofMEM;
// writes stay with the agent, through the proofmem-memory skill's governed tools.
//
// Copilot runs user-level hooks from $COPILOT_HOME/hooks/proofmem.json. It passes a camelCase payload
// on stdin ({sessionId, cwd, source, prompt, ...}) and reads {"additionalContext": "..."} from stdout
// (P0 probe, VS Code 1.146 and copilot-cli 1.0.108). Every path out prints one JSON object, and
// nothing here can deny a tool or stop a session.
//
// The shared flow (door, hook key, marker, memory core) is memory-hook.mjs. What is Copilot's own:
// its payload, its output shape, and the stand-down. Copilot runs the workspace's own Claude hooks
// too, so when those already inject memory these hooks stand down. The check walks from the
// workspace up to the repository root, as the Codex adapter's does, so a workspace opened in a
// subfolder of the repository still finds them.
import { readFileSync } from "node:fs";
import path from "node:path";
import { findUpToRepoRoot, INSTALL_ROOT, memoryContext, parsePayload, readStdin } from "./memory-hook.mjs";

export { claimOnce, INSTALL_ROOT, parsePayload, readConfig } from "./memory-hook.mjs";

export const ACTIONS = Object.freeze(["session-start", "prompt"]);
// The Claude Code event whose memory a workspace's own hooks would already inject under Copilot.
const CLAUDE_EVENT = Object.freeze({ "session-start": "SessionStart", prompt: "UserPromptSubmit" });
// Memory hooks a workspace may register: the Caveau Harness scripts (directly or through the
// claude-hook.mjs launcher, whose last word is the script name), the BNL door and its legacy hooks.
const MEMORY_HOOK = /(?:^|[\s"'/\\])(?:mem-session-start|mem-prompt-context|mem-hot-context|memory-door|caveau-session-start|caveau-user-prompt|caveaumem-fast)(?:\.(?:sh|mjs))?(?=$|[\s"'])/;
const RENEW_HINT = "Renew it by re-running `npx @bluenotelogic/harness init --copilot --hooks`.";
export const MAX_CHARS = Object.freeze({ "session-start": 9500, prompt: 4500 });

const str = (value) => (typeof value === "string" ? value : "");

/** Copilot's camelCase payload as the memory core's input. VS Code ends a prompt with CR LF. */
export function normalize(payload, env = {}) {
  const p = payload && typeof payload === "object" ? payload : {};
  return {
    session_id: str(p.sessionId) || str(p.session_id),
    cwd: str(p.cwd) || str(env.COPILOT_PROJECT_DIR) || str(env.CLAUDE_PROJECT_DIR),
    source: str(p.source),
    prompt: str(p.prompt).trimEnd(),
  };
}

/**
 * The workspace's own memory hook for this action, by file and script name, or "" when it registers
 * none: .claude/settings.json and settings.local.json, from `projectDir` up to the repository root.
 * `home` is for tests (memory-hook.mjs findUpToRepoRoot).
 */
export function workspaceMemoryHook(projectDir, action, home) {
  const event = CLAUDE_EVENT[action];
  if (!projectDir || !event) return "";
  return findUpToRepoRoot(projectDir, (dir) => {
    for (const name of ["settings.json", "settings.local.json"]) {
      const file = path.join(dir, ".claude", name);
      let settings;
      try {
        settings = JSON.parse(readFileSync(file, "utf8"));
      } catch {
        continue;
      }
      const groups = Array.isArray(settings?.hooks?.[event]) ? settings.hooks[event] : [];
      for (const group of groups) {
        for (const hook of Array.isArray(group?.hooks) ? group.hooks : []) {
          const match = MEMORY_HOOK.exec(str(hook?.command));
          if (match) return `${file}: ${match[0].trim().replace(/^["'/\\]/, "")}`;
        }
      }
    }
    return "";
  }, home);
}

const emit = (context, action) => (context ? JSON.stringify({ additionalContext: context.slice(0, MAX_CHARS[action]) }) : "{}");

/**
 * One hook call. Returns the JSON line to print. Options exist for tests: env, stdin (text), root,
 * config, door, now.
 */
export async function main(action, options = {}) {
  const env = options.env ?? process.env;
  const root = options.root ?? INSTALL_ROOT;
  if (action === "probe") return JSON.stringify({ ok: true, adapter: "copilot", root });
  if (!ACTIONS.includes(action)) return "{}";

  const input = normalize(parsePayload(options.stdin ?? await readStdin()), env);
  if (!input.cwd) return "{}";
  const projectDir = str(env.COPILOT_PROJECT_DIR) || str(env.CLAUDE_PROJECT_DIR) || input.cwd;
  const context = await memoryContext({
    action,
    input,
    env,
    root,
    config: options.config,
    door: options.door,
    now: options.now,
    host: "copilot",
    renewHint: RENEW_HINT,
    maxChars: MAX_CHARS[action],
    standDown: () => workspaceMemoryHook(projectDir, action),
  });
  return emit(context, action);
}
