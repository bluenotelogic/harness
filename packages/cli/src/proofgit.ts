/**
 * ProofGit target: the forge's own MCP server, signed in with the forge's OAuth (ProofGit 0.8.0+).
 *
 * WHAT IS WRITTEN: one tokenless `proofgit-fleet` server (the fleet endpoint, every repository the
 * signed-in user can read), in the same three places as ProofMEM:
 *
 *   <dir>/.mcp.json                 Claude Code (project scope)
 *   ~/.codex/config.toml            Codex: its own managed block, every tool pre-approved
 *   $COPILOT_HOME/mcp-config.json   GitHub Copilot, with a tools list
 *
 * Each agent finds the sign-in from the server's 401 challenge, registers itself, runs PKCE in the
 * browser against the forge and keeps its own credential. The forge forces every MCP grant to
 * `read:repository` and every ProofGit tool only reads, so pre-approving them all in Codex is safe.
 *
 * NO PROOFMEM NEEDED: `bnl-harness proofgit` signs nothing in and mints nothing, so a machine that
 * uses ProofGit without ProofMEM can run it. `init --proofgit` runs the same planner after the
 * ProofMEM part (foldChanges merges the two plans for a file both touch), and leaves the repo entry
 * out when that `init` does not configure Claude Code.
 *
 * THE MERGE RULE, ONE STEP STRICTER: a ProofMEM entry under our server key is ours to replace. A
 * `proofgit-fleet` entry may be the forge card's token snippet (a header or env with a personal
 * access token), which works today; replacing it would sign that user out. So an existing entry is
 * replaced only when it is already tokenless at the same URL; anything else is left untouched with
 * a message.
 */

import { join } from "node:path";
import { planCodexConfig, planMcpJson, type CodexBlockOptions, type FileChange } from "./writers.js";
import { PROOFGIT_SERVER, PROOFGIT_TOOLS } from "./tools.js";
import { planSkillsInstall, PROOFGIT_SKILLS } from "./skills.js";

export const DEFAULT_PROOFGIT_URL = "https://app.proofgit.com";

/** The fleet MCP endpoint of a ProofGit instance (routers/api/v1/api.go). */
export function proofgitMcpUrl(base: string): string {
  return `${base.replace(/\/+$/, "")}/api/v1/bnlgit/mcp`;
}

/** Every fleet tool only reads (read:repository grant), so Codex runs them all without asking. */
export const PROOFGIT_CODEX_BLOCK: CodexBlockOptions = {
  start: "# BEGIN @bluenotelogic/harness managed ProofGit MCP",
  end: "# END @bluenotelogic/harness managed ProofGit MCP",
  approvedTools: PROOFGIT_TOOLS.fleet,
  adoptLegacy: false,
};

/** Keys that carry or point at a credential in an MCP entry; a tokenless entry has none of them. */
const CREDENTIAL_KEYS = ["headers", "env", "oauth", "bearer_token_env_var", "headersHelper"];

/** A Gitea access token is 40 hex characters; ProofMEM's own shapes are caught by assertNoSecret. */
const GITEA_TOKEN = /\b[0-9a-f]{40}\b/;

/** True when an MCP entry is tokenless: an http(s) url and no credential-bearing key. */
export function isTokenlessEntry(entry: unknown): boolean {
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return false;
  const e = entry as Record<string, unknown>;
  if (typeof e["url"] !== "string" || !/^https?:\/\//.test(e["url"])) return false;
  if (CREDENTIAL_KEYS.some((k) => Object.hasOwn(e, k))) return false;
  return !GITEA_TOKEN.test(JSON.stringify(e)) && !/bearer\s+/i.test(JSON.stringify(e));
}

/**
 * Merge our tokenless ProofGit entry into an MCP JSON file (repo .mcp.json or Copilot's
 * mcp-config.json), following the stricter merge rule above.
 */
export function planProofgitEntry(
  path: string,
  existing: string | null,
  serverName: string,
  entry: Record<string, unknown>
): FileChange {
  if (existing !== null && existing.trim() !== "") {
    let current: unknown;
    try {
      const doc = JSON.parse(existing) as Record<string, unknown> | null;
      const servers = doc && typeof doc === "object" ? doc["mcpServers"] : undefined;
      current = servers && typeof servers === "object" ? (servers as Record<string, unknown>)[serverName] : undefined;
    } catch {
      return planMcpJson(path, existing, {}); // planMcpJson reports the invalid JSON and writes nothing
    }
    if (current !== undefined) {
      const sameUrl = typeof current === "object" && current !== null && (current as Record<string, unknown>)["url"] === entry["url"];
      if (!sameUrl || !isTokenlessEntry(current)) {
        return {
          path,
          before: existing,
          after: null,
          skipped:
            `a '${serverName}' server with other settings is already here (for example the forge's ` +
            `token snippet), so it was left untouched. To switch it to sign-in, delete that entry and rerun.`,
        };
      }
    }
  }
  return planMcpJson(path, existing, { [serverName]: entry });
}

export interface ProofgitInstall {
  /** The ProofGit base URL, e.g. https://app.proofgit.com. */
  base: string;
  /** The repo whose .mcp.json gets the Claude Code entry, or null when Claude Code is not configured. */
  dir: string | null;
  /** ~/.codex/config.toml when Codex is configured, else null. */
  codexConfig: string | null;
  /** The Codex skills root (~/.agents/skills) when Codex skills are installed, else null. */
  codexSkills: string | null;
  /** $COPILOT_HOME/mcp-config.json when Copilot is configured, else null. */
  copilotConfig: string | null;
  /** $COPILOT_HOME/skills when Copilot skills are installed, else null. */
  copilotSkills: string | null;
  /** Reads a file as this run would leave it so far (init passes its planned changes). */
  read: (path: string) => string | null;
}

/** Plan every ProofGit change. Pure: nothing is read except through `read`, nothing is written. */
export function planProofgitInstall(opts: ProofgitInstall): FileChange[] {
  const url = proofgitMcpUrl(opts.base);
  const changes: FileChange[] = [];
  if (opts.dir !== null) {
    const mcpPath = join(opts.dir, ".mcp.json");
    changes.push(planProofgitEntry(mcpPath, opts.read(mcpPath), PROOFGIT_SERVER, { type: "http", url }));
  }
  if (opts.codexConfig) {
    changes.push(
      planCodexConfig(opts.codexConfig, opts.read(opts.codexConfig), PROOFGIT_SERVER, url, null, PROOFGIT_CODEX_BLOCK)
    );
  }
  if (opts.codexSkills) changes.push(...planSkillsInstall(opts.codexSkills, "proofmem", "codex", PROOFGIT_SKILLS));
  if (opts.copilotConfig) {
    changes.push(
      planProofgitEntry(opts.copilotConfig, opts.read(opts.copilotConfig), PROOFGIT_SERVER, {
        type: "http",
        url,
        tools: [...PROOFGIT_TOOLS.fleet],
      })
    );
  }
  if (opts.copilotSkills) changes.push(...planSkillsInstall(opts.copilotSkills, "proofmem", "copilot", PROOFGIT_SKILLS));
  return changes;
}

/** A file's contents as `changes` would leave it: the last planned write, else what is on disk. */
export function plannedContent(changes: readonly FileChange[], path: string, onDisk: (p: string) => string | null): string | null {
  for (let i = changes.length - 1; i >= 0; i--) {
    const c = changes[i]!;
    if (c.path === path && !c.skipped && !c.remove && c.after !== null) return c.after;
  }
  return onDisk(path);
}

/**
 * Fold `extra` into `changes`, one change per file: a file both plans write keeps the first
 * change's `before` and takes the later `after` (which was planned on top of the first), so apply()
 * writes it once and report() shows one line. A skipped extra change is added as its own line; the
 * earlier write for that file still happens.
 */
export function foldChanges(changes: FileChange[], extra: readonly FileChange[]): FileChange[] {
  const out = [...changes];
  for (const c of extra) {
    const i = out.findIndex((o) => o.path === c.path && !o.skipped && !o.remove);
    if (i < 0 || c.skipped || c.remove) {
      out.push(c);
      continue;
    }
    const prior = out[i]!;
    out[i] = {
      ...prior,
      after: c.after,
      notice: [prior.notice, c.notice].filter(Boolean).join("; ") || undefined,
      note: [prior.note, c.note].filter(Boolean).join("\n") || undefined,
    };
  }
  return out;
}

/** The ProofGit block in a Codex config, or null when there is not exactly one. */
function proofgitCodexBlock(config: string): string | null {
  const { start, end } = PROOFGIT_CODEX_BLOCK;
  const from = config.indexOf(start);
  if (from < 0 || config.indexOf(start, from + 1) >= 0) return null;
  const to = config.indexOf(end, from);
  return to < 0 ? null : config.slice(from, to);
}

function entryIn(raw: string | null, serverName: string): { valid: boolean; entry: unknown } {
  if (raw === null) return { valid: true, entry: undefined };
  try {
    const doc = JSON.parse(raw) as Record<string, unknown> | null;
    const servers = doc?.["mcpServers"] as Record<string, unknown> | undefined;
    return { valid: true, entry: servers?.[serverName] };
  } catch {
    return { valid: false, entry: undefined };
  }
}

export interface ProofgitStatusInput {
  /** `doctor --proofgit`: a missing entry is a failure, not "not set up". */
  explicit: boolean;
  /**
   * `asked` false: Claude Code is not an agent this doctor run names (--codex or --copilot without
   * --claude, as `init` reads them), so its entry is checked only when there. Absent means asked.
   */
  repoMcp: { path: string; raw: string | null; asked?: boolean };
  copilot: { path: string; raw: string | null; asked: boolean };
  codex: { path: string; raw: string | null; asked: boolean };
}

export interface ProofgitStatus {
  /** True when anything of ProofGit's is set up, or the user asked for the check. */
  checked: boolean;
  /**
   * True when a user-level ProofGit entry is set up (Copilot's config or Codex's block). Then
   * `proofgit --copilot` / `--codex` set this machine up without a repo .mcp.json (0.4.3).
   */
  userLevel: boolean;
  failures: string[];
  warnings: string[];
}

/**
 * Read-only doctor checks for the ProofGit entries. Every failure starts with "ProofGit", which is
 * how the doctor's summary line finds them. Never prints a value from the files.
 */
export function proofgitStatus(input: ProofgitStatusInput): ProofgitStatus {
  const failures: string[] = [];
  const warnings: string[] = [];
  const name = PROOFGIT_SERVER;

  const repo = entryIn(input.repoMcp.raw, name);
  const copilot = entryIn(input.copilot.raw, name);
  const codexBlock = input.codex.raw === null ? null : proofgitCodexBlock(input.codex.raw);
  const codexMarkers = input.codex.raw?.includes(PROOFGIT_CODEX_BLOCK.start) ?? false;
  const checked = input.explicit || repo.entry !== undefined || copilot.entry !== undefined || codexMarkers;
  const userLevel = copilot.entry !== undefined || codexMarkers;
  if (!checked) return { checked, userLevel, failures, warnings };

  const checkEntry = (label: string, path: string, found: { valid: boolean; entry: unknown }, required: boolean) => {
    if (!found.valid) {
      failures.push(`ProofGit: ${path} is not valid JSON`);
    } else if (found.entry === undefined) {
      if (required) failures.push(`ProofGit: ${path} has no '${name}' server; run \`bnl-harness proofgit\``);
    } else if (!isTokenlessEntry(found.entry)) {
      failures.push(
        `ProofGit: the ${label} '${name}' server carries a credential or has no http(s) url; ` +
          "delete it and run `bnl-harness proofgit` to switch it to sign-in"
      );
    }
  };
  checkEntry("repo", input.repoMcp.path, repo, input.explicit && input.repoMcp.asked !== false);
  checkEntry("Copilot", input.copilot.path, copilot, input.explicit && input.copilot.asked);
  if (copilot.entry && typeof copilot.entry === "object") {
    const tools = (copilot.entry as Record<string, unknown>)["tools"];
    const missing = Array.isArray(tools) ? PROOFGIT_TOOLS.fleet.filter((t) => !tools.includes(t)) : [];
    if (missing.length) {
      warnings.push(`ProofGit: Copilot's '${name}' tools list lacks ${missing.join(", ")}; rerun \`bnl-harness proofgit --copilot\``);
    }
  }

  if (codexMarkers && codexBlock === null) {
    failures.push(`ProofGit: ${input.codex.path} has unmatched or repeated ProofGit block markers; delete the stray lines, then rerun`);
  } else if (codexBlock !== null) {
    if (/^bearer_token_env_var\s*=/m.test(codexBlock) || GITEA_TOKEN.test(codexBlock) || /authorization/i.test(codexBlock)) {
      failures.push(`ProofGit: the Codex block in ${input.codex.path} carries a credential`);
    }
  } else if (input.explicit && input.codex.asked) {
    failures.push(`ProofGit: ${input.codex.path} has no ProofGit block; run \`bnl-harness proofgit --codex\``);
  }
  return { checked, userLevel, failures, warnings };
}
