// hook-core.mjs: the host-independent half of a ProofMEM hook adapter. It covers credential
// stripping, the hook credential and its expiry notice, Caveau Harness resolution, and the bash
// runner for the Harness core scripts. Each adapter binds its own file, host name and renewal hint.
// The installer copies this file beside every adapter, so it imports only Node built-ins and its
// sibling resolve-bash.mjs.
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { resolveBash } from "./resolve-bash.mjs";

const TOKEN_SHAPE = /\b(?:cmem|mcp)_[A-Za-z0-9_-]{16,}/g;
const HOOK_TOKEN = /^(?:cmem|mcp)_[A-Za-z0-9_-]{16,256}$/;
// The core scripts that talk to ProofMEM. Only these receive the hook credential.
const MEMORY_SCRIPTS = new Set([
  "session-handoff-start.sh",
  "mem-session-start.sh",
  "mem-prompt-context.sh",
  "mem-hot-context.sh",
  "mem-capture.sh",
  "session-progress.sh",
]);
// Every credential a host may have exported. Scripts outside MEMORY_SCRIPTS get none of them:
// verify-gate.sh runs the workspace's own npm scripts, and whatever those spawn inherits this
// environment.
const CREDENTIAL_ENV = [
  "CAVEAUMEM_API_TOKEN",
  "CAVEAUMEM_API_URL",
  "PROOFMEM_TOKEN",
  "BNL_MEMORY_MCP_TOKEN",
  "CAVEAU_MCP_TOKEN",
  "CAVEAU_API_TOKEN",
];
// Beyond that list, scripts outside MEMORY_SCRIPTS lose every variable whose NAME reads as a
// credential: split on anything but a letter or digit, a segment that is KEY(S), PAT, PWD or PASS,
// or ends in TOKEN, SECRET, PASSWORD, PASSWD, PASSPHRASE, CREDENTIAL, BEARER, APIKEY or JWT
// (optionally followed by KEY, plural allowed). That catches GITHUB_TOKEN, AWS_SECRET_ACCESS_KEY,
// OPENAI_API_KEY, NPM_TOKEN, PGPASSWORD, GITEA_PAT, DB_PWD, SSH_PASSPHRASE, CI_JOB_JWT and
// SECRETKEY, and leaves TOKENIZERS_PARALLELISM, MONKEY_PATCH and COMPAT_MODE alone. The README
// lists exactly these, so change both together.
const CREDENTIAL_NAME_SEGMENT =
  /^(?:[A-Z0-9]*(?:TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|CREDENTIAL|BEARER|APIKEY|JWT)(?:KEY)?S?|KEYS?|PAT|PWD|PASS)$/;
// A whole AUTH segment is a credential too (npm's NPM_CONFIG__AUTH, DOCKER_AUTH_CONFIG, an
// SSH_AUTH_SOCK agent), except in the Harness's own HARNESS_* names, where it is a mode setting
// (HARNESS_MEMORY_AUTH=auto|env|proxy|none, HARNESS_AUTH_MODE) that the core reads.
const AUTH_SEGMENT = "AUTH";
// What a script needs to run at all is never stripped, whatever the spelling (Windows says Path).
// PWD is the shell's working directory, which verify-gate.sh reads; it only looks like DB_PWD.
const PRESERVED_ENV = new Set(["PATH", "HOME", "USERPROFILE", "SYSTEMROOT", "TEMP", "TMP", "COMSPEC", "PWD"]);
// Credential BRIDGES: no secret in the value, but a child that inherits one can still use the
// user's Git or SSH credentials. GIT_ASKPASS and SSH_ASKPASS name the program Git and ssh ask for
// a password; in a VS Code-family editor such as Antigravity that program asks the editor, over
// VSCODE_GIT_IPC_HANDLE, which can answer with the signed-in account's token and show no prompt.
// SSH_AUTH_SOCK reaches the running ssh-agent's keys, GIT_SSH_COMMAND and GIT_SSH choose the ssh
// program (and with it a key file), and GIT_CONFIG_PARAMETERS or GIT_CONFIG_COUNT with
// GIT_CONFIG_KEY_<n>/GIT_CONFIG_VALUE_<n> inject Git config, a credential.helper included. Scripts
// outside MEMORY_SCRIPTS lose all of them; session-handoff-start.sh keeps them for its Git
// refresh. The README lists exactly these, so change both together.
const CREDENTIAL_BRIDGE_ENV = new Set([
  "GIT_ASKPASS",
  "SSH_ASKPASS",
  "SSH_ASKPASS_REQUIRE",
  "SSH_AUTH_SOCK",
  "GIT_SSH_COMMAND",
  "GIT_SSH",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
]);
const CREDENTIAL_BRIDGE_PREFIX = /^(?:VSCODE_GIT_|GIT_CONFIG_KEY_|GIT_CONFIG_VALUE_)/;
const EXPIRY_WARNING_MS = 14 * 24 * 60 * 60 * 1000;

export function redactCredentials(text) {
  return String(text).replace(TOKEN_SHAPE, "[redacted credential]");
}

export function cleanMessage(value, fallback) {
  const text = redactCredentials(String(value || fallback || "").replace(/[\u0000-\u001f]+/g, " ")).trim();
  return text.slice(0, 1400) || String(fallback || "Hook failed.");
}

export function isHarnessV2Home(candidate) {
  if (!candidate) return false;
  try {
    return readFileSync(path.join(candidate, ".harness-generation"), "utf8").trim() === "caveau-harness-v2";
  } catch {
    return false;
  }
}

/** The installer-written harness-home.json one folder above the adapter's scripts/ folder. */
export function readPluginConfig(adapterFile) {
  const pluginRoot = path.resolve(path.dirname(adapterFile), "..");
  try {
    const config = JSON.parse(readFileSync(path.join(pluginRoot, "harness-home.json"), "utf8"));
    return config && typeof config === "object" && !Array.isArray(config) ? config : {};
  } catch {
    return {};
  }
}

function ancestorCandidates(adapterFile) {
  const candidates = [];
  let current = path.dirname(adapterFile);
  for (let depth = 0; depth < 6; depth += 1) {
    candidates.push(current);
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return candidates;
}

export function resolveHarnessHome(env, adapterFile) {
  if (typeof env.HARNESS_HOME === "string" && env.HARNESS_HOME.trim()) {
    const explicit = path.resolve(env.HARNESS_HOME.trim());
    return isHarnessV2Home(explicit) ? explicit : null;
  }

  const candidates = [...ancestorCandidates(adapterFile)];
  const config = readPluginConfig(adapterFile);
  if (typeof config.harnessHome === "string" && config.harnessHome.trim()) {
    candidates.unshift(path.resolve(config.harnessHome.trim()));
  }

  candidates.push(path.join(homedir(), ".caveau", "harness"), path.join(homedir(), "caveau-harness-v2"));
  return candidates.find(isHarnessV2Home) || null;
}

export function parseCoreJson(stdout) {
  try {
    const parsed = JSON.parse(stdout);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

export function contextFrom(result) {
  const parsed = parseCoreJson(result.stdout);
  const value = parsed?.hookSpecificOutput?.additionalContext;
  if (typeof value === "string" && value.trim()) return redactCredentials(value.trim());
  return redactCredentials(result.stdout.trim());
}

/** True when a memory script reported that ProofMEM refused the hook credential. */
export function credentialRejected(...results) {
  return results.some((result) => /answered 401\b/.test(`${result?.stdout || ""}\n${result?.stderr || ""}`));
}

/**
 * A SessionStart warning when the installer-recorded expiry is past or under 14 days away.
 * `renewHint` is the adapter's own "re-run init" sentence.
 */
/**
 * The hook key's recorded expiry. The installer writes it beside the key, in <hookTokenFile>.json,
 * every time it writes the key, so every hook target sharing that key reports one date however
 * the key was renewed. A config's own hookTokenExpiresAt is the 0.2.x record, read only when there
 * is no readable record beside the key.
 */
export function hookKeyExpiresAt(pluginConfig) {
  const file = typeof pluginConfig?.hookTokenFile === "string" ? pluginConfig.hookTokenFile.trim() : "";
  if (file) {
    try {
      const meta = JSON.parse(readFileSync(`${file}.json`, "utf8"));
      if (meta && typeof meta === "object" && !Array.isArray(meta)) {
        return typeof meta.expiresAt === "string" ? meta.expiresAt : "";
      }
    } catch {
      /* no record beside the key */
    }
  }
  return typeof pluginConfig?.hookTokenExpiresAt === "string" ? pluginConfig.hookTokenExpiresAt : "";
}

export function hookCredentialExpiryNotice(pluginConfig, now = Date.now(), renewHint = "") {
  const raw = hookKeyExpiresAt(pluginConfig);
  const at = Date.parse(raw);
  if (!raw || Number.isNaN(at)) return "";
  const hint = renewHint ? ` ${renewHint}` : "";
  if (at <= now) return `The ProofMEM hook credential expired at ${raw}.${hint}`;
  if (at - now <= EXPIRY_WARNING_MS) return `The ProofMEM hook credential expires at ${raw}.${hint}`;
  return "";
}

/**
 * The ProofMEM credential and API URL for memory scripts, always as a PAIR from one source. A
 * complete pair exported in the environment is a deliberate override; otherwise the protected
 * hook-token file travels with the plugin's own URL. Mixing sources could send this credential
 * to whatever CAVEAUMEM_API_URL happened to be exported, or write into another tenant.
 */
export function hookCredential(env, pluginConfig) {
  if (env.CAVEAUMEM_API_TOKEN && env.CAVEAUMEM_API_URL) {
    return { token: env.CAVEAUMEM_API_TOKEN, url: env.CAVEAUMEM_API_URL.replace(/\/$/, "") };
  }
  const file = typeof pluginConfig?.hookTokenFile === "string" ? pluginConfig.hookTokenFile.trim() : "";
  const url = typeof pluginConfig?.memoryApiUrl === "string" ? pluginConfig.memoryApiUrl.trim().replace(/\/$/, "") : "";
  if (!file || !url) return null;
  try {
    const token = readFileSync(file, "utf8").trim();
    return HOOK_TOKEN.test(token) ? { token, url } : null;
  } catch {
    return null;
  }
}

/** True when an environment variable's NAME looks like it holds a credential. */
export function isCredentialEnvName(name) {
  const upper = String(name).toUpperCase();
  if (PRESERVED_ENV.has(upper)) return false;
  const segments = upper.split(/[^A-Z0-9]+/);
  if (segments.some((segment) => CREDENTIAL_NAME_SEGMENT.test(segment))) return true;
  return !upper.startsWith("HARNESS_") && segments.includes(AUTH_SEGMENT);
}

/** True when a variable lets a child use the user's Git or SSH credentials (CREDENTIAL_BRIDGE_ENV). */
export function isCredentialBridgeEnvName(name) {
  const upper = String(name).toUpperCase();
  return CREDENTIAL_BRIDGE_ENV.has(upper) || CREDENTIAL_BRIDGE_PREFIX.test(upper);
}

/** A copy of `env` without any credential-shaped variable or credential bridge. */
export function withoutCredentialEnv(env) {
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => !isCredentialEnvName(name) && !isCredentialBridgeEnvName(name)),
  );
}

/**
 * The environment one core script runs with, before the adapter's own defaults. Pure apart from
 * reading the hook-token file. `host` becomes HARNESS_AGENT_HOST; `pluginRoot` is the adapter's
 * installed folder.
 */
export function coreScriptEnv(script, env, pluginConfig, home, { host, pluginRoot }) {
  const memoryScript = MEMORY_SCRIPTS.has(script);
  const childEnv = {
    // The guard, checkpoint, lint and verify scripts get no credential-shaped variable and no
    // credential bridge at all: verify-gate.sh runs the workspace's own npm scripts, which would
    // otherwise inherit the editor's cloud, registry and Git tokens, or its way of asking for them.
    ...(memoryScript ? env : withoutCredentialEnv(env)),
    HARNESS_HOME: home,
    HARNESS_AGENT_HOST: host,
    CAVEAU_HARNESS_PLUGIN_ROOT: pluginRoot,
  };
  for (const name of CREDENTIAL_ENV) delete childEnv[name];
  // The harness core also reads a token from whichever variable HARNESS_MEMORY_TOKEN_VAR names.
  const named = env.HARNESS_MEMORY_TOKEN_VAR;
  if (typeof named === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(named)) delete childEnv[named];
  // The editor keeps its OAuth bearer to itself, so memory scripts use the separate, bounded hook
  // credential. Only its value enters the environment; it is never logged.
  if (memoryScript) {
    const credential = hookCredential(env, pluginConfig);
    if (credential) {
      childEnv.CAVEAUMEM_API_TOKEN = credential.token;
      childEnv.CAVEAUMEM_API_URL = credential.url;
      // This is a ProofMEM credential, so the core must talk to ProofMEM. An exported
      // HARNESS_MEMORY_PROVIDER or HARNESS_COORDINATION_STORE (caveauai is the CaveauAI setting)
      // would otherwise route this session's memory to a store the credential does not belong to.
      childEnv.HARNESS_MEMORY_PROVIDER = "caveaumem";
      childEnv.HARNESS_COORDINATION_STORE = "caveaumem";
    }
  }
  return childEnv;
}

/**
 * The script path handed to bash, always with "/". On Windows path.join() gives
 * C:\...\scripts\pre-bash-guard.sh; a Harness core script that finds its own directory by
 * parameter expansion (${BASH_SOURCE[0]%/*}) sees no "/" in that, and pre-bash-guard.sh then fell
 * back to "." -- the cwd, which is the user's workspace -- and sourced
 * <workspace>/interfaces/defaults.sh on the host for every proposed command. Git Bash accepts
 * C:/... paths. Only Windows is rewritten: on POSIX a backslash is an ordinary file-name character.
 */
export function bashScriptPath(scriptPath, platform = process.platform) {
  return platform === "win32" ? String(scriptPath).replace(/\\/g, "/") : scriptPath;
}

/**
 * Run one Harness core script under bash. `childEnv()` builds its environment, and is called only
 * once the script is known to exist (building it reads the hook-token file).
 */
export function runCoreScript({ home, script, payload, timeoutMs, childEnv }) {
  if (!home) return { status: 0, stdout: "", stderr: "", missing: true };
  const scriptPath = path.join(home, "scripts", script);
  if (!existsSync(scriptPath)) return { status: 0, stdout: "", stderr: "", missing: true };
  const cwd = typeof payload.cwd === "string" && existsSync(payload.cwd) ? payload.cwd : process.cwd();
  // A missing or unreadable credential leaves memory scripts unauthenticated; the core then emits
  // its own fail-open diagnostic.
  const resolvedChildEnv = childEnv();
  let bashPath;
  try {
    bashPath = resolveBash();
  } catch (error) {
    return { status: 0, stdout: "", stderr: error.message, missing: true };
  }
  const result = spawnSync(bashPath, [bashScriptPath(scriptPath)], {
    cwd,
    env: resolvedChildEnv,
    input: JSON.stringify(payload),
    encoding: "utf8",
    timeout: timeoutMs,
    windowsHide: true,
    maxBuffer: 1024 * 1024,
  });
  return {
    status: typeof result.status === "number" ? result.status : 1,
    stdout: result.stdout || "",
    stderr: result.stderr || "",
    missing: false,
    error: result.error,
  };
}
