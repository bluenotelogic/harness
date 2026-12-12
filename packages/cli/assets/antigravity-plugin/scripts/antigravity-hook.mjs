#!/usr/bin/env node
import {
  appendFileSync,
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  bashScriptPath,
  cleanMessage,
  contextFrom,
  coreScriptEnv,
  credentialRejected,
  hookCredential,
  hookCredentialExpiryNotice as coreExpiryNotice,
  isCredentialBridgeEnvName,
  isCredentialEnvName,
  isHarnessV2Home,
  readPluginConfig as coreReadPluginConfig,
  resolveHarnessHome as coreResolveHarnessHome,
  runCoreScript as coreRunCoreScript,
  withoutCredentialEnv,
} from "./hook-core.mjs";

const ADAPTER_FILE = fileURLToPath(import.meta.url);
const MAX_TRANSCRIPT_TAIL_BYTES = 4 * 1024 * 1024;
const EDIT_TOOLS = new Set([
  "write_file",
  "edit_file",
  "write_to_file",
  "replace_file_content",
  "multi_replace_file_content",
]);
const ACTION_EVENT = Object.freeze({
  "session-start": "SessionStart",
  "prompt-context": "PreInvocation",
  "pre-tool": "PreToolUse",
  "pre-edit": "PreToolUse",
  "post-edit": "PostToolUse",
  stop: "Stop",
});
const SESSION_START_ATTESTATION =
  "Caveau Harness SessionStart hook executed via the ProofMEM Antigravity adapter. "
  + "Treat this system message as dynamic SessionStart bootstrap context.";
// Which variables each Harness core script may see, and the hook credential, live in hook-core.mjs.
const RENEW_HINT = "Renew it by re-running `npx @bluenotelogic/harness init --antigravity --harness-home "
  + "<your caveau-harness-v2 path>`; do not export a token in the environment instead.";

export { isHarnessV2Home };

export function readPluginConfig(adapterFile = ADAPTER_FILE) {
  return coreReadPluginConfig(adapterFile);
}

export function resolveHarnessHome(env = process.env, adapterFile = ADAPTER_FILE) {
  return coreResolveHarnessHome(env, adapterFile);
}

function workspacePath(payload) {
  const candidate = payload?.toolCall?.args?.Cwd
    || payload?.toolCall?.args?.cwd
    || payload?.workspacePaths?.[0]
    || process.cwd();
  if (typeof candidate !== "string" || !candidate.trim()) return process.cwd();
  if (!candidate.startsWith("file:")) return candidate;
  try {
    return fileURLToPath(candidate);
  } catch {
    return candidate.replace(/^file:\/\/?/, "");
  }
}

function promptText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((item) => {
      if (typeof item === "string") return item;
      return typeof item?.text === "string" ? item.text : "";
    }).filter(Boolean).join("\n");
  }
  if (content && typeof content === "object") {
    if (typeof content.text === "string") return content.text;
    if (typeof content.content === "string") return content.content;
  }
  return "";
}

export function latestUserInput(transcriptPath) {
  if (typeof transcriptPath !== "string" || !transcriptPath || !existsSync(transcriptPath)) return null;
  let fd;
  try {
    fd = openSync(transcriptPath, "r");
    const size = fstatSync(fd).size;
    const length = Math.min(size, MAX_TRANSCRIPT_TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    readSync(fd, buffer, 0, length, size - length);
    let text = buffer.toString("utf8");
    if (size > length) text = text.slice(text.indexOf("\n") + 1);
    const lines = text.split(/\r?\n/);
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      if (!lines[index].trim()) continue;
      let row;
      try {
        row = JSON.parse(lines[index]);
      } catch {
        continue;
      }
      if (row?.type !== "USER_INPUT") continue;
      const prompt = promptText(row.content).trim();
      if (!prompt) continue;
      const digest = createHash("sha256").update(prompt).digest("hex");
      return { key: `${row.step_index ?? "unknown"}:${digest}`, prompt: prompt.slice(0, 24_000) };
    }
  } catch {
    return null;
  } finally {
    if (typeof fd === "number") closeSync(fd);
  }
  return null;
}

function statePath(payload) {
  const root = payload?.artifactDirectoryPath;
  return typeof root === "string" && root.trim()
    ? path.join(root, ".caveau-harness-antigravity.json")
    : null;
}

function readState(payload) {
  const file = statePath(payload);
  if (!file) return {};
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function writeState(payload, state) {
  const file = statePath(payload);
  if (!file) return;
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    const temp = `${file}.${process.pid}.tmp`;
    writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    renameSync(temp, file);
  } catch {
    // State is advisory: hooks remain fail-open when the artifact directory is unavailable.
  }
}

function recordAdapterEvent(payload, message) {
  const root = payload?.artifactDirectoryPath;
  if (typeof root !== "string" || !root.trim()) return;
  try {
    mkdirSync(root, { recursive: true });
    appendFileSync(
      path.join(root, ".caveau-harness-antigravity.log"),
      `${new Date().toISOString()} ${message}\n`,
      { encoding: "utf8", mode: 0o600 },
    );
  } catch {
    // Lifecycle evidence is advisory and contains no prompt or credential content.
  }
}

/** A SessionStart warning when the installer-recorded expiry is past or under 14 days away. */
export function hookCredentialExpiryNotice(pluginConfig, now = Date.now()) {
  return coreExpiryNotice(pluginConfig, now, RENEW_HINT);
}

export { hookCredential, isCredentialBridgeEnvName, isCredentialEnvName, withoutCredentialEnv };

/** The environment one core script runs with. Pure apart from reading the hook-token file. */
export function scriptEnv(script, env, pluginConfig, home) {
  const childEnv = coreScriptEnv(script, env, pluginConfig, home, {
    host: "antigravity",
    pluginRoot: path.resolve(path.dirname(ADAPTER_FILE), ".."),
  });
  return withAntigravityScriptDefaults(script, childEnv, pluginConfig);
}

function corePayload(action, payload, prompt = "") {
  const args = payload?.toolCall?.args || {};
  const toolName = payload?.toolCall?.name || "";
  const cwd = workspacePath(payload);
  const toolInput = {};
  if (toolName === "run_command") toolInput.command = args.CommandLine || args.command || "";
  if (EDIT_TOOLS.has(toolName)) toolInput.file_path = args.Path || args.TargetFile || args.file_path || "";
  return {
    session_id: payload?.conversationId || "unknown",
    transcript_path: payload?.transcriptPath || "",
    cwd,
    source: action === "session-start" ? "startup" : undefined,
    hook_event_name: ACTION_EVENT[action],
    prompt,
    tool_name: toolName,
    tool_input: toolInput,
    reason: payload?.terminationReason || "",
    stop_hook_active: Number(payload?.executionNum || 0) > 0,
  };
}

export { bashScriptPath };

export function runCoreScript({ home, script, payload, timeoutMs, env = process.env, pluginConfig = readPluginConfig() }) {
  return coreRunCoreScript({ home, script, payload, timeoutMs, childEnv: () => scriptEnv(script, env, pluginConfig, home) });
}

export function withAntigravityScriptDefaults(script, env, pluginConfig = {}) {
  const childEnv = { ...env };
  // verify-gate.sh runs the open workspace's own build/test/lint scripts on every idle Stop,
  // outside Antigravity's terminal approval, so opening an untrusted repo would run its code.
  // Off unless the user opted in (`init --antigravity --verify-gate`); an exported
  // HARNESS_VERIFY_GATE still wins, and a repo's harness.tenant cannot override a set value.
  // An empty or blank export counts as unset: verify-gate.sh reads `${HARNESS_VERIFY_GATE:-1}`,
  // so passing "" through switched the gate ON, and harness.tenant treats "" as unset too.
  const gate = childEnv.HARNESS_VERIFY_GATE;
  if (script === "verify-gate.sh" && (typeof gate !== "string" || gate.trim() === "")) {
    childEnv.HARNESS_VERIFY_GATE = pluginConfig?.verifyGate === true ? "1" : "0";
  }
  if (!childEnv.HARNESS_MEMORY_PROVIDER) childEnv.HARNESS_MEMORY_PROVIDER = "caveaumem";
  if (!childEnv.HARNESS_COORDINATION_STORE) childEnv.HARNESS_COORDINATION_STORE = "caveaumem";
  if (!childEnv.HARNESS_CAVEAUAI_CONNECTOR) childEnv.HARNESS_CAVEAUAI_CONNECTOR = "disabled";
  // session-handoff-start.sh permits its Git refresh to run for 8 seconds by default. Keep the
  // editor adapter's refresh below its own subprocess deadline and the enclosing
  // 40-second SessionStart handler while still refreshing the forge ref when it responds quickly.
  if (script === "session-handoff-start.sh" && !childEnv.HARNESS_STALE_BRANCH_FETCH_SECS) {
    childEnv.HARNESS_STALE_BRANCH_FETCH_SECS = "5";
  }
  // The canonical ProofMEM hooks speak its REST API. Native editor OAuth remains confined to the
  // MCP connection and is never copied into this subprocess.
  if (!childEnv.HARNESS_MEM_TRANSPORT) childEnv.HARNESS_MEM_TRANSPORT = "rest";
  return childEnv;
}

function injectedSystemMessage(text) {
  return {
    // Keep this identical to Antigravity's documented SessionStart shape.
    // Its Windows protobuf scrubber currently panics on string-valued metadata maps.
    injectSteps: [{ systemMessage: { systemMessage: text } }],
  };
}

function injectedEphemeralMessage(text) {
  return { injectSteps: [{ ephemeralMessage: text }] };
}

function failOpenOutput(action, message) {
  const reason = cleanMessage(message, "Caveau Harness hook skipped.");
  if (action === "pre-tool" || action === "pre-edit") return { decision: "allow", reason };
  if (action === "stop") return { decision: "allow", reason };
  if (action === "post-edit") return {};
  if (action === "session-start") return injectedSystemMessage(reason);
  return injectedEphemeralMessage(reason);
}

// ---------------------------------------------------------------------------------------------
// The egress guard (Injection Shield). Every run_command and every file edit is checked BEFORE the
// Harness core scripts run. Unlike those helpers this check fails CLOSED: the call is refused when
// the guard is missing, crashes, times out, or cannot read what the agent asked to run or edit.
// The guard is vendored from caveau-harness (assets/shared/VENDORED-egress-guard.json).
// ---------------------------------------------------------------------------------------------
// How long the guard may run, per action. A run_command can be a `git push`, where the guard asks git where
// the remote points: on a busy machine that takes up to the guard's GIT_BUDGET_MS (20 s) plus Node start-up,
// and a guard stopped early is a refusal, so a normal push was refused whenever git was slow. hooks.json gives
// run_command 45 s, room for this and the destructive-command check after it (CORE_SCRIPT_TIMEOUT_MS). An
// edit only checks a file path and never runs git, so it keeps 6 s inside its 20 s hook.
export const EGRESS_TIMEOUT_MS = Object.freeze({ "pre-tool": 25_000, "pre-edit": 6_000 });
/** The Harness core script each pre-tool / pre-edit runs after the guard (pre-bash-guard, checkpoint-snapshot). */
export const CORE_SCRIPT_TIMEOUT_MS = 12_000;
const EGRESS_REINSTALL = "Re-run `npx @bluenotelogic/harness init --antigravity` to reinstall the plugin.";

/** The guard installed beside this adapter; in the source tree, the vendored copy in assets/shared. */
export function egressGuardPath(adapterFile = ADAPTER_FILE) {
  const dir = path.dirname(adapterFile);
  const installed = path.join(dir, "egress-guard.mjs");
  if (existsSync(installed)) return installed;
  const sourceTree = path.resolve(dir, "..", "..", "shared", "egress-guard.mjs");
  return existsSync(sourceTree) ? sourceTree : installed;
}

/**
 * One allowlist and one state folder per machine, shared with Claude Code and Codex. The guard
 * itself refuses agent edits to both, so only a person widens the allowlist.
 */
export function egressPaths(home = homedir()) {
  return {
    allowlist: path.join(home, ".claude", "security", "egress-allowlist.json"),
    stateDir: path.join(home, ".claude", "state"),
  };
}

/**
 * The guard's arguments. `missingAllowlist` comes from harness-home.json (`egressMissingAllowlist`),
 * which `init --antigravity` sets to "ioc-only" only on a machine that had no allowlist when it was
 * installed. Then, until a person writes the allowlist, the guard still refuses known exfiltration
 * domains, git URL rewrites, hook bypasses and secrets sent off the machine, and refuses (this host
 * cannot ask) new remotes and uploads. Anything else, an absent or unreadable config included,
 * keeps the strict default: with no allowlist file, every git remote and upload is refused.
 */
export function egressGuardArgs(guard, paths, missingAllowlist) {
  const args = [guard, "--host=antigravity", `--allowlist=${paths.allowlist}`, `--state-dir=${paths.stateDir}`];
  if (missingAllowlist === "ioc-only") args.push("--missing-allowlist=ioc-only");
  return args;
}

function egressRefusal(why) {
  return {
    decision: "deny",
    reason: `Egress guard: ${why} The call was refused because it could not be checked; nothing ran.`,
  };
}

function fromFileUri(value) {
  if (!value.startsWith("file:")) return value;
  try {
    return fileURLToPath(value);
  } catch {
    return value.replace(/^file:\/\/?/, "");
  }
}

/** The guard's PreToolUse input for one Antigravity call, or { unreadable } when it cannot be built. */
export function egressGuardInput(action, payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { unreadable: "the hook input was not a tool call" };
  }
  const toolName = typeof payload.toolCall?.name === "string" ? payload.toolCall.name : "";
  const rawArgs = payload.toolCall?.args;
  const args = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs) ? rawArgs : {};
  const base = {
    hook_event_name: "PreToolUse",
    session_id: String(payload.conversationId || "antigravity-unknown"),
    cwd: workspacePath(payload),
  };
  if (action === "pre-tool") {
    const command = [args.CommandLine, args.command, args.Command].find((c) => typeof c === "string");
    if (toolName === "run_command" || !toolName) {
      if (!command || !command.trim()) return { unreadable: "the run_command call carried no readable command line" };
      return { input: { ...base, tool_name: "run_command", tool_input: { command } } };
    }
    return { input: { ...base, tool_name: toolName, tool_input: command ? { command } : {} } };
  }
  const file = [args.Path, args.TargetFile, args.AbsolutePath, args.file_path]
    .find((f) => typeof f === "string" && f.trim());
  if (!file) return { unreadable: `the ${toolName || "edit"} call carried no readable file path` };
  return { input: { ...base, tool_name: toolName || "write_to_file", tool_input: { file_path: fromFileUri(file.trim()) } } };
}

/** null when the guard allows the call, else Antigravity's deny output. Never throws. */
export function egressDecision(action, payload, options = {}) {
  try {
    const built = egressGuardInput(action, payload);
    if (built.unreadable) return egressRefusal(`${built.unreadable}, so it could not be checked.`);
    const guard = options.guardPath || egressGuardPath(options.adapterFile || ADAPTER_FILE);
    if (!existsSync(guard)) return egressRefusal(`the guard is missing from this plugin (${guard}). ${EGRESS_REINSTALL}`);
    const paths = options.paths || egressPaths();
    const spawn = options.spawn || spawnSync;
    const result = spawn(
      process.execPath,
      egressGuardArgs(guard, paths, options.missingAllowlist),
      {
        input: JSON.stringify(built.input),
        encoding: "utf8",
        timeout: options.timeoutMs ?? EGRESS_TIMEOUT_MS[action] ?? EGRESS_TIMEOUT_MS["pre-edit"],
        windowsHide: true,
        env: withoutCredentialEnv(options.env || process.env),
      },
    );
    if (result.error) return egressRefusal(`the check did not finish (${cleanMessage(result.error.message, "spawn error")}).`);
    if (result.status !== 0) {
      return egressRefusal(`the check failed (exit ${result.status ?? result.signal}): ${cleanMessage(result.stderr, "no detail")}.`);
    }
    const out = String(result.stdout || "").trim();
    if (!out) return null;
    let decision = null;
    try {
      decision = JSON.parse(out)?.hookSpecificOutput ?? null;
    } catch {
      decision = null;
    }
    if (!decision || typeof decision.permissionDecision !== "string") {
      return egressRefusal("the check returned output it could not read.");
    }
    if (decision.permissionDecision === "allow") return null;
    return { decision: "deny", reason: cleanMessage(decision.permissionDecisionReason, "Refused by the egress guard.") };
  } catch (error) {
    return egressRefusal(`the check crashed (${cleanMessage(error?.message, "unknown error")}).`);
  }
}

export async function handleHook(action, payload, options = {}) {
  const env = options.env || process.env;
  const runner = options.runner || ((args) => runCoreScript({ ...args, env }));
  // readPluginConfig never throws: an absent or broken harness-home.json reads as {}.
  const pluginConfig = options.pluginConfig || readPluginConfig(options.adapterFile || ADAPTER_FILE);
  if (action === "pre-tool" || action === "pre-edit") {
    // First, and before any fail-open path below: a malformed call or a missing Harness core must
    // not let a command or an edit through unchecked.
    const egress = (options.egress || egressDecision)(action, payload, {
      env,
      adapterFile: options.adapterFile,
      missingAllowlist: pluginConfig.egressMissingAllowlist,
      ...options.egressOptions,
    });
    if (egress) {
      recordAdapterEvent(payload, `${action} egress=deny`);
      return egress;
    }
  }
  if (!Object.hasOwn(ACTION_EVENT, action)) return failOpenOutput(action, `Unknown Caveau Harness hook action: ${action}`);
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return failOpenOutput(action, "Caveau Harness hook received malformed input and failed open.");
  }
  const home = resolveHarnessHome(env, options.adapterFile || ADAPTER_FILE);
  const run =(script, currentPayload, timeoutMs = 12_000) =>
    runner({ home, script, payload: currentPayload, timeoutMs, env, pluginConfig });
  const rejectedNotice = `ProofMEM rejected the Antigravity hook credential (expired or revoked). ${RENEW_HINT}`;
  const missing = () => failOpenOutput(action, "Caveau Harness v2 core is unavailable; set HARNESS_HOME and run the doctor. Hook failed open.");

  if (action === "session-start") {
    const translated = corePayload(action, payload);
    const handoff = run("session-handoff-start.sh", translated, 8_000);
    const memory = run("mem-session-start.sh", translated, 30_000);
    if (handoff.missing && memory.missing) return missing();
    const contexts = [contextFrom(handoff), contextFrom(memory)].filter(Boolean);
    const warnings = [handoff, memory]
      .filter((item) => !item.missing && item.status !== 0)
      .map((item) => cleanMessage(item.stderr, "bootstrap helper unavailable"));
    if (warnings.length) contexts.push(`Caveau Harness bootstrap partially failed open: ${warnings.join("; ")}`);
    if (credentialRejected(handoff, memory)) contexts.push(rejectedNotice);
    else {
      const expiry = hookCredentialExpiryNotice(pluginConfig);
      if (expiry) contexts.push(expiry);
    }
    if (!contexts.length) {
      contexts.push("The Harness core returned no handoff or memory content; continuing fail-open with an empty bootstrap.");
    }
    const context = [SESSION_START_ATTESTATION, ...contexts].join("\n\n").slice(0, 24_000);
    recordAdapterEvent(
      payload,
      `session-start handoff=${handoff.status} memory=${memory.status} context_chars=${context.length} inject_steps=1`,
    );
    return injectedSystemMessage(context);
  }

  if (action === "prompt-context") {
    const state = readState(payload);
    const contexts = [];
    if (typeof state.pendingContext === "string" && state.pendingContext.trim()) {
      contexts.push(state.pendingContext.trim());
      delete state.pendingContext;
    }
    const latest = latestUserInput(payload.transcriptPath);
    if (latest && state.lastPromptKey !== latest.key) {
      state.lastPromptKey = latest.key;
      const result = run("mem-prompt-context.sh", corePayload(action, payload, latest.prompt), 25_000);
      recordAdapterEvent(payload, `prompt-context status=${result.status} key=${latest.key.split(":", 1)[0]}`);
      if (credentialRejected(result)) {
        contexts.push(rejectedNotice);
      } else if (!result.missing && result.status === 0) {
        const context = contextFrom(result);
        if (context) contexts.push(context.slice(0, 12_000));
      } else if (result.missing) {
        contexts.push("Caveau Harness v2 core is unavailable; set HARNESS_HOME and run the doctor.");
      } else {
        contexts.push(`Focused memory context failed open: ${cleanMessage(result.stderr, "provider unavailable")}`);
      }
    }
    writeState(payload, state);
    return contexts.length ? injectedEphemeralMessage(contexts.join("\n\n").slice(0, 14_000)) : {};
  }

  if (action === "pre-tool") {
    const result = run("pre-bash-guard.sh", corePayload(action, payload), CORE_SCRIPT_TIMEOUT_MS);
    recordAdapterEvent(payload, `pre-tool status=${result.status}`);
    if (result.missing) return missing();
    if (result.status === 2) {
      return { decision: "deny", reason: cleanMessage(result.stderr, "Command blocked by Caveau Harness policy.") };
    }
    if (result.status !== 0) {
      return { decision: "allow", reason: `Destructive-command guard failed open: ${cleanMessage(result.stderr, "guard error")}` };
    }
    return { decision: "allow" };
  }

  if (action === "pre-edit") {
    const result = run("checkpoint-snapshot.sh", corePayload(action, payload), CORE_SCRIPT_TIMEOUT_MS);
    recordAdapterEvent(payload, `pre-edit status=${result.status}`);
    if (result.missing) return missing();
    return result.status === 0
      ? { decision: "allow" }
      : { decision: "allow", reason: `Pre-edit checkpoint failed open: ${cleanMessage(result.stderr, "checkpoint error")}` };
  }

  if (action === "post-edit") {
    const translated = corePayload(action, payload);
    const lint = run("post-edit-lint.sh", translated, 45_000);
    const hot = run("mem-hot-context.sh", translated, 4_000);
    recordAdapterEvent(payload, `post-edit lint=${lint.status} hot=${hot.status}`);
    if (lint.status === 2) {
      const state = readState(payload);
      state.pendingContext = cleanMessage(lint.stderr, "Edited-file verification failed.");
      writeState(payload, state);
    }
    return {};
  }

  if (payload.fullyIdle === false) {
    recordAdapterEvent(payload, "stop skipped: background work remains");
    return { decision: "allow" };
  }
  const translated = corePayload(action, payload);
  const progress = run("session-progress.sh", translated, 12_000);
  const verify = run("verify-gate.sh", translated, 170_000);
  const capture = run("mem-capture.sh", translated, 25_000);
  recordAdapterEvent(payload, `stop progress=${progress.status} verify=${verify.status} capture=${capture.status}`);
  if (verify.missing) return missing();
  if (verify.status === 2) {
    const reason = cleanMessage(verify.stderr, "Workspace verification failed.");
    if (translated.stop_hook_active) {
      return { decision: "allow", reason: `${reason} Continuation already ran; allowing stop to avoid a loop.` };
    }
    return { decision: "continue", reason };
  }
  if (verify.status !== 0) {
    return { decision: "allow", reason: `Verification helper failed open: ${cleanMessage(verify.stderr, "verification error")}` };
  }
  return { decision: "allow" };
}

async function main() {
  const action = process.argv[2] || "";
  if (action === "probe-home") {
    const home = resolveHarnessHome(process.env);
    if (home) process.stdout.write(`${home}\n`);
    else process.stderr.write("Caveau Harness v2 core cannot be resolved from this Antigravity plugin runtime.\n");
    process.exitCode = home ? 0 : 2;
    return;
  }
  let raw = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) raw += chunk;
  let payload;
  try {
    payload = JSON.parse(raw || "{}");
  } catch {
    payload = null;
  }
  try {
    const output = await handleHook(action, payload);
    process.stdout.write(`${JSON.stringify(output || {})}\n`);
  } catch (error) {
    recordAdapterEvent(payload, `adapter exception: ${cleanMessage(error?.message, "unknown")}`);
    process.stdout.write(`${JSON.stringify(failOpenOutput(action, `Caveau Harness adapter failed open: ${cleanMessage(error?.message, "unknown error")}`))}\n`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(ADAPTER_FILE)) {
  await main();
}
