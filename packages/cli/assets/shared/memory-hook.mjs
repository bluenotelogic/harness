// memory-hook.mjs: the host-independent half of the ProofMEM memory hooks, shared by
// copilot-adapter.mjs and codex-adapter.mjs. Each adapter turns its host's payload into
// {session_id, cwd, source, prompt}, says whether the workspace already injects this memory itself,
// and wraps the result in its host's output shape. This module does the rest, in this order: the door
// (is this repository on ProofMEM?), the adapter's stand-down check, the hook key, a once-only
// marker, and the memory core. The core runs in-process with an environment built from scratch, so
// the only credential that can reach it is the one hook-core's hookCredential picks.
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { hookCredential, hookCredentialExpiryNotice } from "./hook-core.mjs";
import { decide, loadDoor, proofmemHome } from "./door.mjs";
import { run } from "./caveaumem-fast.mjs";

/** The installed folder: <root>/scripts/<this file>, with <root>/config.json beside scripts/. */
export const INSTALL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MARKER_TTL_MS = Object.freeze({ "session-start": 24 * 60 * 60 * 1000, prompt: 10 * 60 * 1000 });
const MARKER_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const STDIN_LIMIT_MS = 5000;

const str = (value) => (typeof value === "string" ? value : "");

/**
 * The memory core's tuning settings a user may set in the editor's environment, passed on by name.
 * None is a credential: the only key that reaches the core is the one hookCredential picks. Before
 * 0.4.2 only CAVEAU_REPO and HARNESS_MEM_MODE were passed, so HARNESS_SESSION_START and the rest never
 * reached the core.
 */
export const CORE_SETTINGS = Object.freeze([
  "CAVEAU_REPO", "HARNESS_MEM_MODE", "HARNESS_CAVEAUMEM_NAMESPACES", "HARNESS_CAVEAUMEM_BUDGET_MS",
  "HARNESS_SESSION_START", "HARNESS_SESSION_INDEX_MAX", "HARNESS_SESSION_INDEX_SNIPPET",
  "HARNESS_BOOTSTRAP_MAX_CHARS", "HARNESS_BOOTSTRAP_NOTE_MAX_CHARS",
  "HARNESS_PROMPT_MAX_CHARS", "HARNESS_PROMPT_NOTE_CHARS", "HARNESS_PROMPT_QUERY_CHARS", "HARNESS_PROMPT_MIN_WORDS",
  "HARNESS_MEM_TOP_K", "HARNESS_MEM_RULES_K", "HARNESS_MEM_RULES_TAG", "HARNESS_DEDUP_TURNS",
]);

// The line the vendored core puts before a bootstrap's secret key names (caveaumem-fast.mjs). It
// points at "the memory secret tool", which an agent signed in to ProofMEM does not have: no sign-in
// can read a secret, and Copilot's tools list leaves the secret tools out. So the names stay and the
// pointer is replaced. test/copilot-hook.test.js runs the real core, so a re-vendored wording fails it.
const SECRET_KEYS_LINE = /^## Secret keys \(fetch by exact name via the memory secret tool\): /m;
const SECRET_KEYS_NAMES_ONLY = "## Secret keys (names only: a ProofMEM sign-in cannot read secret values, so ask the user for one a task needs): ";

// The core's own caps on a block (caveaumem-fast.mjs), and room kept for the key-expiry notice this
// module appends to a session start.
const CORE_DEFAULT_MAX = Object.freeze({ "session-start": 9000, prompt: 6000 });
const CAP_SETTING = Object.freeze({ "session-start": "HARNESS_BOOTSTRAP_MAX_CHARS", prompt: "HARNESS_PROMPT_MAX_CHARS" });
const NOTICE_ROOM = Object.freeze({ "session-start": 300, prompt: 0 });

/**
 * The cap the core gets for one action: the user's setting (else the core's default), never more than
 * the adapter's own limit. The adapter cuts the hook's context at its host's limit; asked for a block
 * that fits, the core drops whole lines instead, so the cut never lands mid-note or takes the footer.
 * (The 0.2.17 core defaults to 6,000 characters for a prompt, past Copilot's 4,500.)
 */
export function coreCap(action, setting, maxChars) {
  const room = maxChars > 0 ? Math.max(0, maxChars - NOTICE_ROOM[action]) : 0;
  const raw = str(setting).trim();
  const asked = /^[0-9]+$/.test(raw) ? Number(raw) : CORE_DEFAULT_MAX[action];
  if (!room) return asked;
  return asked > 0 ? Math.min(asked, room) : room;
}

/** The installer-written, credential-free config: {memoryApiUrl, hookTokenFile}. */
export function readConfig(root = INSTALL_ROOT) {
  try {
    const config = JSON.parse(readFileSync(path.join(root, "config.json"), "utf8"));
    return config && typeof config === "object" && !Array.isArray(config) ? config : {};
  } catch {
    return {};
  }
}

/**
 * The first answer `find(dir)` gives, from `start` up to the repository root (the first folder
 * holding a .git), or "" when none gives one. Both adapters' stand-down checks walk up this way, so
 * a workspace opened in a subfolder still sees the repository's own hooks, and a folder above the
 * repository (another project's) is never read. Outside a repository only `start` is read. The home
 * folder is read only as `start` itself: its .claude and .codex folders hold the user's own config,
 * which no workspace hook comes from (a home that is a repository, dotfiles, is still home).
 */
export function findUpToRepoRoot(start, find, home = homedir()) {
  if (!start) return "";
  const first = path.resolve(start);
  const same = (a, b) => (process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);
  const dirs = [];
  let dir = first;
  let root = false;
  for (let depth = 0; depth < 64; depth += 1) {
    dirs.push(dir);
    if (existsSync(path.join(dir, ".git"))) {
      root = true;
      break;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  for (const candidate of root ? dirs : [first]) {
    if (candidate !== first && same(candidate, path.resolve(home))) continue;
    const found = find(candidate);
    if (found) return found;
  }
  return "";
}

export function parsePayload(text) {
  try {
    const value = JSON.parse(String(text ?? "").replace(/^﻿/, ""));
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

/**
 * True the first time `key` is claimed within `ttlMs`. The marker is an exclusive file create, so
 * two copies of a hook firing together inject once. Markers older than a day are pruned.
 */
export function claimOnce(dir, key, ttlMs, now = Date.now()) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, createHash("sha256").update(key).digest("hex"));
  for (const name of readdirSync(dir)) {
    try {
      if (now - statSync(path.join(dir, name)).mtimeMs > MARKER_MAX_AGE_MS) rmSync(path.join(dir, name), { force: true });
    } catch { /* raced with another hook */ }
  }
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      closeSync(openSync(file, "wx", 0o600));
      return true;
    } catch (error) {
      if (error?.code !== "EEXIST") return false;
      try {
        if (now - statSync(file).mtimeMs <= ttlMs) return false;
        rmSync(file, { force: true });
      } catch {
        return false;
      }
    }
  }
  return false;
}

function contextOf(output) {
  try {
    const value = JSON.parse(output)?.hookSpecificOutput?.additionalContext;
    return typeof value === "string" ? value.trim() : "";
  } catch {
    return "";
  }
}

export async function readStdin(stream = process.stdin, limitMs = STDIN_LIMIT_MS) {
  if (stream.isTTY) return "";
  return new Promise((resolve) => {
    let data = "";
    const finish = () => {
      clearTimeout(timer);
      stream.removeAllListeners("data");
      stream.destroy();
      resolve(data);
    };
    const timer = setTimeout(finish, limitMs);
    stream.setEncoding("utf8");
    stream.on("data", (chunk) => { data += chunk; });
    stream.on("end", finish);
    stream.on("error", finish);
  });
}

/**
 * The memory context for one hook call, or "" for none.
 * - input: {session_id, cwd, source, prompt}, already normalized by the adapter.
 * - host: the agent ("copilot", "codex"), for HARNESS_AGENT_HOST and the marker folder.
 * - standDown(): a reason when the workspace already injects this memory itself, else "".
 * - renewHint: the adapter's own "run this to renew the key" sentence.
 * - maxChars: the most context the adapter passes on for this action (0 = no limit).
 * - config, door, now: injectable for tests.
 */
export async function memoryContext({
  action,
  input,
  env,
  root = INSTALL_ROOT,
  config,
  door,
  now = Date.now(),
  host,
  renewHint = "",
  standDown = () => "",
  maxChars = 0,
}) {
  if (!input?.cwd) return "";
  if (decide({ cwd: input.cwd, env, door: door ?? loadDoor({ env }) }).route !== "proofmem") return "";
  if (standDown()) return "";

  const settings = config ?? readConfig(root);
  const credential = hookCredential(env, settings);
  if (!credential) {
    return action === "session-start"
      ? `ProofMEM memory hooks are installed, but they found no hook key. ${renewHint}`.trim()
      : "";
  }

  const stateHome = path.join(proofmemHome(env), "state");
  mkdirSync(stateHome, { recursive: true, mode: 0o700 });
  // Without a session id there is nothing safe to key a marker on: every session would share it.
  const key = `${action}|${input.session_id}|${action === "prompt" ? input.prompt : ""}`;
  if (input.session_id && !claimOnce(path.join(stateHome, `${host}-markers`), key, MARKER_TTL_MS[action], now)) return "";

  const coreEnv = {
    CAVEAUMEM_API_URL: credential.url,
    CAVEAUMEM_API_TOKEN: credential.token,
    HARNESS_STATE_HOME: stateHome,
    HARNESS_AGENT_HOST: host,
  };
  for (const name of CORE_SETTINGS) {
    if (str(env[name])) coreEnv[name] = env[name];
  }
  if (CAP_SETTING[action]) coreEnv[CAP_SETTING[action]] = String(coreCap(action, coreEnv[CAP_SETTING[action]], maxChars));
  const { output } = await run(action, {
    cwd: input.cwd,
    session_id: input.session_id,
    source: input.source,
    prompt: input.prompt,
  }, coreEnv);

  let context = contextOf(output).replace(SECRET_KEYS_LINE, SECRET_KEYS_NAMES_ONLY);
  if (action === "session-start") {
    const notice = hookCredentialExpiryNotice(settings, now, renewHint);
    if (notice) context = [context, notice].filter(Boolean).join("\n\n");
  }
  return context;
}
