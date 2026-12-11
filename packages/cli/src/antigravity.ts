import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { HOOK_KEY_SHAPE, memoryApiUrlFor } from "./hookkey.js";
import { readIfExists, type FileChange } from "./writers.js";

export const ANTIGRAVITY_PLUGIN_NAME = "proofmem";

// Which tools Antigravity offers its agent. This is a CLIENT-SIDE allowlist, not a security
// boundary: the server enforces each token's scopes. secret_* stays unreachable because no
// ProofMEM token is minted with secret:read/secret:write; skill/tool authoring is only hidden
// here, since those tools need just memory:write. graph_entity_upsert/graph_edge_upsert are left
// out because they need graph:write, which these tokens do not carry, so they could only fail.
export const ANTIGRAVITY_ENABLED_TOOLS = [
  "persistent_save", "persistent_recall", "persistent_update", "persistent_archive",
  "preference_get", "preference_list", "preference_set", "preference_delete",
  "scratch_set", "scratch_get", "scratch_delete",
  "episodic_log", "episodic_recall",
  "session_start", "session_end", "session_recall",
  "dedup_scan", "contradiction_scan", "staleness_scan",
  "reminder_set", "reminder_list", "reminder_cancel",
  "bootstrap", "context", "harness_route",
  "feedback_file", "proposal_create",
  "graph_neighbors",
  "skills_list", "skills_get", "tools_list", "tools_get",
] as const;

// target: the path inside the installed plugin; source: the file under assets/antigravity-plugin/.
// The hook core and the bash resolver live in assets/shared/ so that every adapter installs the same
// bytes. Their target paths in the source tree hold one-line re-export stand-ins, never installed.
const ASSET_FILES: ReadonlyArray<{ target: string; source: string }> = [
  { target: "plugin.json", source: "plugin.json" },
  { target: "hooks.json", source: "hooks.json" },
  { target: "README.md", source: "README.md" },
  { target: "rules/proofmem.md", source: "rules/proofmem.md" },
  { target: "scripts/antigravity-hook.mjs", source: "scripts/antigravity-hook.mjs" },
  { target: "scripts/hook-core.mjs", source: "../shared/hook-core.mjs" },
  { target: "scripts/resolve-bash.mjs", source: "../shared/resolve-bash.mjs" },
  // Vendored from caveau-harness (VENDORED-egress-guard.json); run before every command and edit.
  { target: "scripts/egress-guard.mjs", source: "../shared/egress-guard.mjs" },
];

export interface AntigravityInstall {
  configHome: string;
  harnessHome: string;
  mcpUrl: string;
  serverName: string;
  /** The shared hook key's file (hookkey.ts). The installer writes the key itself, before this plugin. */
  hookTokenFile: string;
  /** Run the workspace's own build/test/lint on Stop. Off unless the user passed --verify-gate. */
  verifyGate: boolean;
  memoryApiUrl?: string;
  /**
   * "ioc-only" when the machine has no egress allowlist after this run (egress.ts): the guard then
   * refuses known exfiltration domains and lets pushes to existing remotes through. Anything else
   * leaves the key out, and the guard refuses every remote while the allowlist file is missing.
   */
  egressMissingAllowlist?: "ioc-only" | null;
}

/**
 * --antigravity-home, else $ANTIGRAVITY_CONFIG_HOME, else <home>/.gemini/config. An empty or blank
 * value counts as unset, as CODEX_HOME does (codex.ts): resolved as it stood, an empty
 * ANTIGRAVITY_CONFIG_HOME (or an empty USERPROFILE and HOME) put the plugin in the current folder.
 */
export function antigravityConfigHome(explicit: string | null, env: NodeJS.ProcessEnv = process.env): string {
  const configured = (env["ANTIGRAVITY_CONFIG_HOME"] ?? "").trim();
  const home = (env["USERPROFILE"] ?? "").trim() || (env["HOME"] ?? "").trim() || homedir();
  return resolve(explicit ?? (configured || join(home, ".gemini", "config")));
}

export function antigravityPluginRoot(configHome: string): string {
  return join(configHome, "plugins", ANTIGRAVITY_PLUGIN_NAME);
}

/** Where 0.2.x kept this plugin's own hook key. `init --antigravity` now moves it to the shared file. */
export function antigravityLegacyHookTokenPath(configHome: string): string {
  return join(configHome, ANTIGRAVITY_PLUGIN_NAME, "hook-token");
}

function assetRoot(): string {
  return fileURLToPath(new URL("../assets/antigravity-plugin/", import.meta.url));
}

function assertOwnedPlugin(pluginRoot: string): void {
  if (!existsSync(pluginRoot)) return;
  const manifestPath = join(pluginRoot, "plugin.json");
  const raw = readIfExists(manifestPath);
  if (raw === null) {
    throw new Error(
      `refusing to replace ${pluginRoot}: it exists but has no ProofMEM plugin manifest`
    );
  }
  try {
    const manifest = JSON.parse(raw) as Record<string, unknown>;
    if (manifest["name"] !== ANTIGRAVITY_PLUGIN_NAME) throw new Error("name is not proofmem");
  } catch (error) {
    throw new Error(
      `refusing to replace ${pluginRoot}: plugin ownership is ambiguous (${(error as Error).message})`
    );
  }
}

export function assertAntigravityInstallTarget(configHome: string): void {
  assertOwnedPlugin(antigravityPluginRoot(configHome));
}

/**
 * True when the ProofMEM plugin this CLI installs is in `configHome` (its manifest is named
 * proofmem). The doctor reads it, never writes: `init --antigravity` writes no repo .mcp.json
 * (0.4.3), so an installed plugin means the machine is set up without one.
 */
export function antigravityPluginInstalled(configHome: string): boolean {
  try {
    const manifest = JSON.parse(readIfExists(join(antigravityPluginRoot(configHome), "plugin.json")) ?? "null") as unknown;
    return (manifest as Record<string, unknown> | null)?.["name"] === ANTIGRAVITY_PLUGIN_NAME;
  } catch {
    return false;
  }
}

/**
 * Plan the complete Antigravity plugin without putting a credential in its MCP config. The hooks
 * read the shared hook key from `hookTokenFile`; a 0.2.x key in the plugin's own store is removed.
 */
export function planAntigravityInstall(opts: AntigravityInstall): FileChange[] {
  const pluginRoot = antigravityPluginRoot(opts.configHome);
  assertOwnedPlugin(pluginRoot);

  const changes: FileChange[] = ASSET_FILES.map((asset) => {
    const target = join(pluginRoot, asset.target);
    const source = join(assetRoot(), asset.source);
    return { path: target, before: readIfExists(target), after: readFileSync(source, "utf8") };
  });

  const mcpPath = join(pluginRoot, "mcp_config.json");
  const mcp = {
    mcpServers: {
      [opts.serverName]: {
        serverUrl: opts.mcpUrl,
        timeoutSeconds: 60,
        enabledTools: [...ANTIGRAVITY_ENABLED_TOOLS],
      },
    },
  };
  changes.push({
    path: mcpPath,
    before: readIfExists(mcpPath),
    after: `${JSON.stringify(mcp, null, 2)}\n`,
  });

  const hookTokenFile = resolve(opts.hookTokenFile);
  const localConfigPath = join(pluginRoot, "harness-home.json");
  const localConfig: Record<string, unknown> = {
    harnessHome: resolve(opts.harnessHome),
    hookTokenFile,
    memoryApiUrl: opts.memoryApiUrl ?? memoryApiUrlFor(opts.mcpUrl),
    verifyGate: opts.verifyGate,
  };
  if (opts.egressMissingAllowlist === "ioc-only") localConfig["egressMissingAllowlist"] = "ioc-only";
  changes.push({
    path: localConfigPath,
    before: readIfExists(localConfigPath),
    after: `${JSON.stringify(localConfig, null, 2)}\n`,
  });
  // Only a file that holds a key is removed: anything else at that path is not ours. The removal
  // comes after harness-home.json, so the plugin already points at the shared key when it runs.
  const legacy = antigravityLegacyHookTokenPath(opts.configHome);
  const legacyRaw = readIfExists(legacy);
  if (legacyRaw !== null && resolve(legacy) !== hookTokenFile && HOOK_KEY_SHAPE.test(legacyRaw.trim())) {
    changes.push({
      path: legacy,
      before: legacyRaw,
      after: null,
      remove: true,
      sensitive: true,
      notice: `the hook key now lives in ${hookTokenFile}, shared by every hook target; this 0.2.x copy is removed`,
    });
  }
  return changes;
}

/** Paths are exported for the CLI doctor and for black-box installer tests. */
export function antigravityInstallPaths(configHome: string): {
  pluginRoot: string;
  legacyTokenFile: string;
} {
  return {
    pluginRoot: antigravityPluginRoot(configHome),
    legacyTokenFile: antigravityLegacyHookTokenPath(configHome),
  };
}
