#!/usr/bin/env node
// GitHub Copilot preToolUse hook: the egress guard (egress-guard.mjs, beside this file) for Copilot.
//
// Installed by `bnl-harness init --copilot --hooks` into $COPILOT_HOME/proofmem/scripts/ and registered
// in $COPILOT_HOME/hooks/proofmem-egress.json. Measured on the Copilot CLI engine (2026-12-10):
//   - the payload is camelCase: sessionId, cwd, toolName, toolArgs (an object; older engines sent a
//     JSON string, so both are read);
//   - {"permissionDecision":"deny","permissionDecisionReason":...} with exit 0 refuses the call, and the
//     model sees the reason; a hook that exits non-zero also refuses ("hook errored");
//   - a hook that outlives its timeoutSec is IGNORED: the call runs. So this adapter answers within
//     WATCHDOG_MS (well under the registration's timeoutSec) and refuses when the guard has not.
// Copilot's tools are mapped to the names the guard reads: powershell -> PowerShell, bash -> Bash,
// create -> Write, edit -> Edit, web_fetch -> WebFetch, and an MCP tool "<server>-<tool>" to
// mcp__<server>__<tool> (split at the last dash). Anything else is not the guard's business and passes.
// Everything that goes wrong here refuses: unreadable input, a guard that cannot start, crashes, hangs
// or answers something unreadable.
import { spawn } from "node:child_process";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const WATCHDOG_MS = 20_000;
const HERE = dirname(fileURLToPath(import.meta.url));

const TOOLS = {
  powershell: (a) => ["PowerShell", { command: a.command }],
  bash: (a) => ["Bash", { command: a.command }],
  create: (a) => ["Write", { file_path: a.path, content: a.file_text }],
  edit: (a) => ["Edit", { file_path: a.path, old_string: a.old_str, new_string: a.new_str }],
  web_fetch: (a) => ["WebFetch", { url: a.url }],
};

/** The guard's PreToolUse payload for one Copilot call, or null when the guard has nothing to judge. */
export function toGuardPayload(p) {
  const name = String(p?.toolName ?? "");
  let args = p?.toolArgs ?? {};
  if (typeof args === "string") args = JSON.parse(args);
  if (!args || typeof args !== "object") args = {};
  let mapped = Object.hasOwn(TOOLS, name) ? TOOLS[name](args) : null;
  if (!mapped) {
    const dash = name.lastIndexOf("-");
    if (dash > 0 && dash < name.length - 1) mapped = [`mcp__${name.slice(0, dash)}__${name.slice(dash + 1)}`, args];
  }
  if (!mapped) return null;
  const [tool_name, tool_input] = mapped;
  return { hook_event_name: "PreToolUse", session_id: String(p?.sessionId ?? ""), cwd: p?.cwd ?? null, tool_name, tool_input };
}

/** The guard's arguments: always --host=copilot; IOC-only only when this hook was registered with it. */
export function guardArgs(argv) {
  return argv.includes("--missing-allowlist=ioc-only") ? ["--host=copilot", "--missing-allowlist=ioc-only"] : ["--host=copilot"];
}

const refuse = (reason) => ({ permissionDecision: "deny", permissionDecisionReason: reason });

/**
 * Copilot's answer for one raw stdin payload: null to let the call through, else a deny object.
 * `guard` and `timeoutMs` are for tests.
 */
export function decide(raw, { argv = [], guard = join(HERE, "egress-guard.mjs"), timeoutMs = WATCHDOG_MS, env = process.env } = {}) {
  let payload;
  try {
    payload = toGuardPayload(JSON.parse(raw));
  } catch {
    return Promise.resolve(refuse("egress guard: the tool call could not be read, so it is refused"));
  }
  if (payload === null) return Promise.resolve(null);
  return new Promise((done) => {
    let settled = false;
    const finish = (answer) => {
      if (settled) return;
      settled = true;
      clearTimeout(watchdog);
      done(answer);
    };
    let child;
    try {
      child = spawn(process.execPath, [guard, ...guardArgs(argv)], { env, stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
    } catch (error) {
      finish(refuse(`egress guard could not start (${error.message}), so this is refused`));
      return;
    }
    const watchdog = setTimeout(() => {
      child.kill();
      finish(refuse(`egress guard did not answer within ${Math.round(timeoutMs / 1000)} s, so this is refused`));
    }, timeoutMs);
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.on("error", (error) => finish(refuse(`egress guard could not start (${error.message}), so this is refused`)));
    child.on("close", (code) => {
      if (code !== 0) return finish(refuse(`egress guard failed (exit ${code}), so this is refused`));
      if (!out.trim()) return finish(null);
      try {
        const h = JSON.parse(out).hookSpecificOutput ?? {};
        if (h.permissionDecision === "allow") return finish(null);
        return finish(refuse(String(h.permissionDecisionReason || "refused by the egress guard")));
      } catch {
        return finish(refuse("egress guard gave no readable answer, so this is refused"));
      }
    });
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify(payload));
  });
}

async function main() {
  let raw = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) raw += chunk;
  const answer = await decide(raw, { argv: process.argv.slice(2) });
  if (answer) process.stdout.write(JSON.stringify(answer));
  process.exit(0);
}

// Run as the hook: compared by file name, because a URL comparison can miss on Windows (drive-letter
// case), and a hook that silently does nothing lets every call through.
if (process.argv[1] && basename(process.argv[1]).toLowerCase() === basename(fileURLToPath(import.meta.url)).toLowerCase()) {
  main().catch((error) => {
    process.stdout.write(JSON.stringify(refuse(`egress guard adapter failed (${error?.message ?? error}), so this is refused`)));
    process.exit(0);
  });
}
