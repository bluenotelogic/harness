/**
 * Claude Code target for `connect`: the ProofGit server at USER scope, and the product skills.
 *
 * NEVER WRITES CLAUDE'S OWN CONFIG. The server is added by Claude Code itself
 * (`claude mcp add --scope user ...`), so its config keeps whatever shape Claude Code wants. This
 * file only READS that config, to see what is there already (a same-named or same-address server).
 *
 * WHERE CLAUDE CODE KEEPS THINGS (code.claude.com/docs, claude-directory and mcp pages):
 *   ~/.claude.json            user-scope servers in top-level "mcpServers"; local-scope servers in
 *                             projects["<absolute path>"].mcpServers
 *   ~/.claude/settings.json   "enabledPlugins": {"<plugin>@<marketplace>": true}
 *   ~/.claude/skills/<name>/  personal skills. Claude Code does not read ~/.agents/skills.
 * With CLAUDE_CONFIG_DIR set, every ~/.claude path lives under it, and so does .claude.json.
 *
 * Where an installed plugin lives on disk is not documented; Claude Code records it in
 * plugins/installed_plugins.json ("plugins": {"<key>": [{"installPath": ...}]}, or one object per
 * key in older files). pluginShippedSkills() reads that, falls back to plugins/cache/<marketplace>/
 * <plugin>/<version>/, and only ever answers "this enabled plugin has skills/<name>/SKILL.md".
 */

import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, extname, isAbsolute, join, resolve } from "node:path";
import { readIfExists } from "./writers.js";
import type { RunResult } from "./remotes.js";

/** $CLAUDE_CONFIG_DIR when set (empty counts as unset), else ~/.claude. */
export function claudeConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  const configured = (env["CLAUDE_CONFIG_DIR"] ?? "").trim();
  return configured ? resolve(configured) : join(homedir(), ".claude");
}

/** The file holding user- and local-scope MCP servers: $CLAUDE_CONFIG_DIR/.claude.json, else ~/.claude.json. */
export function claudeUserConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  const configured = (env["CLAUDE_CONFIG_DIR"] ?? "").trim();
  return configured ? join(resolve(configured), ".claude.json") : join(homedir(), ".claude.json");
}

/** Personal skills: <config dir>/skills. */
export function claudeSkillsRoot(env: NodeJS.ProcessEnv = process.env): string {
  return join(claudeConfigDir(env), "skills");
}

export interface ClaudeServers {
  /** False when the file exists but is not JSON; nothing is read from it then. */
  valid: boolean;
  /** Top-level mcpServers: user scope. */
  user: Record<string, unknown>;
  /** projects[<project dir>].mcpServers: local scope for that one directory. */
  local: Record<string, unknown>;
}

const asServers = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

/** The same directory on this platform: forward slashes, no trailing slash, case-blind on Windows. */
function sameDir(a: string, b: string): boolean {
  const norm = (p: string) => {
    const s = resolve(p).replace(/\\/g, "/").replace(/\/+$/, "");
    return process.platform === "win32" ? s.toLowerCase() : s;
  };
  return norm(a) === norm(b);
}

/** User- and local-scope servers from Claude Code's config text. Read-only; values are never printed. */
export function claudeServers(raw: string | null, projectDir: string): ClaudeServers {
  if (raw === null) return { valid: true, user: {}, local: {} };
  let doc: unknown;
  try {
    doc = JSON.parse(raw);
  } catch {
    return { valid: false, user: {}, local: {} };
  }
  const obj = asServers(doc);
  const projects = asServers(obj["projects"]);
  let local: Record<string, unknown> = {};
  for (const [path, project] of Object.entries(projects)) {
    if (isAbsolute(path) && sameDir(path, projectDir)) local = { ...local, ...asServers(asServers(project)["mcpServers"]) };
  }
  return { valid: true, user: asServers(obj["mcpServers"]), local };
}

/** The `claude` arguments that add the tokenless server at user scope. */
export function claudeMcpAddArgs(name: string, url: string): string[] {
  return ["mcp", "add", "--scope", "user", "--transport", "http", name, url];
}

// --- Skills an enabled plugin already ships ---------------------------------------------------------

function readJson(path: string): unknown {
  const raw = readIfExists(path);
  if (raw === null) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function subdirs(path: string): string[] {
  try {
    return readdirSync(path).map((n) => join(path, n)).filter((p) => statSync(p).isDirectory());
  } catch {
    return [];
  }
}

/** Where an enabled plugin's files are: what installed_plugins.json records, else its cache folders. */
function pluginRoots(configDir: string, key: string): string[] {
  const registry = asServers(readJson(join(configDir, "plugins", "installed_plugins.json")));
  const entry = asServers(registry["plugins"])[key];
  const recorded = (Array.isArray(entry) ? entry : entry ? [entry] : [])
    .map((e) => asServers(e)["installPath"])
    .filter((p): p is string => typeof p === "string" && p.length > 0);
  if (recorded.length) return recorded;
  const at = key.lastIndexOf("@");
  if (at <= 0) return [];
  return subdirs(join(configDir, "plugins", "cache", key.slice(at + 1), key.slice(0, at)));
}

/** The skills folders of one plugin root: skills/, plus any its plugin.json names. */
function skillDirs(root: string): string[] {
  const dirs = [join(root, "skills")];
  const declared = asServers(readJson(join(root, ".claude-plugin", "plugin.json")))["skills"];
  for (const p of Array.isArray(declared) ? declared : [declared]) {
    if (typeof p === "string" && p && !isAbsolute(p)) dirs.push(resolve(root, p));
  }
  return dirs;
}

/**
 * Which of `names` an ENABLED Claude Code plugin already ships, as skill -> plugin key. Installing
 * a personal skill of the same name would give the model two copies of one playbook.
 */
export function pluginShippedSkills(configDir: string, names: readonly string[]): Map<string, string> {
  const found = new Map<string, string>();
  const enabled = asServers(asServers(readJson(join(configDir, "settings.json")))["enabledPlugins"]);
  for (const [key, on] of Object.entries(enabled)) {
    if (on !== true) continue;
    for (const root of pluginRoots(configDir, key)) {
      for (const dir of skillDirs(root)) {
        for (const name of names) {
          if (!found.has(name) && existsSync(join(dir, name, "SKILL.md"))) found.set(name, key);
        }
      }
    }
  }
  return found;
}

// --- Running `claude` -------------------------------------------------------------------------------

/** Runs one program with these arguments. Injected in tests. */
export type CommandRunner = (args: string[]) => RunResult;

/** Runs `claude` with these arguments. Injected in tests; null when there is no `claude` to run. */
export type ClaudeRunner = CommandRunner;

/** The first `<name>` on PATH, trying PATHEXT's extensions on Windows, or null. */
export function findOnPath(name: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const dirs = (env["PATH"] ?? env["Path"] ?? "").split(delimiter).filter(Boolean);
  // On Windows only what CreateProcess or cmd.exe can start: an extensionless file there is npm's
  // POSIX shim, and a .js or .ps1 would need its own interpreter.
  const exts = process.platform === "win32"
    ? (env["PATHEXT"] ?? ".COM;.EXE;.BAT;.CMD").split(";").map((e) => e.toLowerCase()).filter((e) => [".com", ".exe", ".bat", ".cmd"].includes(e))
    : [""];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = join(dir, `${name}${ext}`);
      try {
        if (statSync(candidate).isFile()) return candidate;
      } catch {
        /* next */
      }
    }
  }
  return null;
}

/** The first `claude` on PATH, trying PATHEXT's extensions on Windows, or null. */
export function findClaude(env: NodeJS.ProcessEnv = process.env): string | null {
  return findOnPath("claude", env);
}

/** Arguments a Windows command shim may receive: nothing cmd.exe would read (% ^ & | < > " ( ) !). */
const CMD_SAFE = /^[A-Za-z0-9._:/@\[\]=-]+$/;

/**
 * A runner for a program found on PATH (findOnPath). An .exe (or anything on Linux/macOS) runs
 * directly, with no shell. A .cmd/.bat shim (npm's global install on Windows) can only run through
 * cmd.exe, so its arguments must be ones cmd.exe passes through unread, or nothing runs. With
 * `timeoutMs`, a run that takes longer is stopped and fails.
 */
export function runnerFor(bin: string, env: NodeJS.ProcessEnv = process.env, timeoutMs?: number): CommandRunner {
  const ext = extname(bin).toLowerCase();
  const limit = timeoutMs ? { timeout: timeoutMs } : {};
  return (args) => {
    if (process.platform === "win32" && (ext === ".cmd" || ext === ".bat")) {
      if (!args.every((a) => CMD_SAFE.test(a)) || /["%]/.test(bin)) {
        return { status: null, stdout: "", stderr: "", error: new Error("an argument is not safe to pass through cmd.exe; run the command yourself") };
      }
      const line = `"${bin}" ${args.join(" ")}`;
      const r = spawnSync(env["ComSpec"] || process.env["ComSpec"] || "cmd.exe", ["/d", "/s", "/c", `"${line}"`], {
        encoding: "utf8",
        env,
        windowsHide: true,
        windowsVerbatimArguments: true,
        ...limit,
      });
      return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "", ...(r.error ? { error: r.error } : {}) };
    }
    const r = spawnSync(bin, args, { encoding: "utf8", env, windowsHide: true, ...limit });
    return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "", ...(r.error ? { error: r.error } : {}) };
  };
}

/** A runner for the `claude` found on PATH (runnerFor, with no time limit). */
export function claudeRunnerFor(bin: string, env: NodeJS.ProcessEnv = process.env): ClaudeRunner {
  return runnerFor(bin, env);
}
