/**
 * One catalog of the MCP tools our agent-facing skills may name, by capability.
 *
 * WHY THIS EXISTS: two memory backends serve the same capabilities under different tool names.
 *
 *   - ProofMEM (proofmem.com/mcp, the product) serves caveau-mem's registry: `bootstrap`,
 *     `context`, `persistent_*`, `proposal_create`, `feedback_file`, ... (lib/Mcp/BetaToolRegistry.php).
 *   - The BNL operator plane (caveau-mcp in front of ai-portal) serves `memory_bootstrap`,
 *     `memory_context`, `memory_propose`, `memory_feedback`, ... (src/tools/*.ts).
 *
 * A skill that names the wrong backend's tool silently teaches the agent to call something that
 * does not exist. So skills never hardcode memory tool names: they use `{{mem:<capability>}}`
 * placeholders, and src/skills.ts resolves them from this table. test/skills.test.js pins every
 * name here against snapshots of what each server really serves.
 */

export type Backend = "proofmem" | "operator";

/** read = safe to auto-approve; write = changes durable state and should ask first. */
export type Tier = "read" | "write";

export interface MemoryCapability {
  proofmem: readonly string[];
  operator: readonly string[];
  tier: Tier;
}

/** The MCP server name each backend is registered under on a configured machine. */
export const MEMORY_SERVER: Record<Backend, string> = {
  proofmem: "proofmem",
  operator: "bnl-memory-http",
};

export const MEMORY_CAPABILITIES = {
  bootstrap: { proofmem: ["bootstrap"], operator: ["memory_bootstrap"], tier: "read" },
  context: { proofmem: ["context"], operator: ["memory_context"], tier: "read" },
  recall: { proofmem: ["persistent_recall"], operator: ["memory_recall", "memory_recall_repo"], tier: "read" },
  propose: { proofmem: ["proposal_create"], operator: ["memory_propose"], tier: "write" },
  feedback: { proofmem: ["feedback_file"], operator: ["memory_feedback"], tier: "write" },
  save: { proofmem: ["persistent_save"], operator: ["memory_save"], tier: "write" },
  update: { proofmem: ["persistent_update"], operator: ["memory_update"], tier: "write" },
  archive: { proofmem: ["persistent_archive"], operator: ["memory_archive"], tier: "write" },
  scratch_set: { proofmem: ["scratch_set"], operator: ["memory_scratch_set"], tier: "write" },
  scratch_get: { proofmem: ["scratch_get"], operator: ["memory_scratch_get"], tier: "read" },
  episodic_log: { proofmem: ["episodic_log"], operator: ["memory_episodic_log"], tier: "write" },
  episodic_recall: { proofmem: ["episodic_recall"], operator: ["memory_episodic_recall"], tier: "read" },
} as const satisfies Record<string, MemoryCapability>;

export type MemoryCapabilityName = keyof typeof MEMORY_CAPABILITIES;

/**
 * ProofGit (the forge) serves the same tool names on every installation. They are wire
 * identifiers and stay "bnlgit" however the product is branded (services/bnlgit/mcp_tools.go).
 *
 * The server key is the one the forge's own "connect your agent" card writes for the fleet
 * endpoint (services/bnlgit/mcp_connect.go: brand slug + "-fleet"), so following the card and
 * running the installer leaves one entry, not two that offer every tool twice.
 */
export const PROOFGIT_SERVER = "proofgit-fleet";

export const PROOFGIT_TOOLS = {
  /** POST /api/v1/bnlgit/mcp — every repository the signed-in user can read. */
  fleet: [
    "list_bnlgit_repos",
    "search_bnlgit_hybrid",
    "search_bnlgit_code",
    "list_bnlgit_cleanup_plans",
    "get_bnlgit_cleanup_plan",
  ],
  /** POST /api/v1/repos/{owner}/{repo}/bnlgit/mcp — one repository. */
  repo: [
    "fetch_bnlgit_overview",
    "search_bnlgit_documentation",
    "search_bnlgit_code",
    "search_bnlgit_hybrid",
    "map_bnlgit_topology",
    "list_bnlgit_cleanup_plans",
    "get_bnlgit_cleanup_plan",
  ],
} as const;

export function proofgitToolNames(): string[] {
  return [...new Set([...PROOFGIT_TOOLS.fleet, ...PROOFGIT_TOOLS.repo])];
}

/** Every memory tool name the catalog uses for one backend. */
export function memoryToolNames(backend: Backend): string[] {
  const names = new Set<string>();
  for (const capability of Object.values(MEMORY_CAPABILITIES)) {
    for (const name of capability[backend]) names.add(name);
  }
  return [...names];
}

/** The read-tier tool names for one backend: the ones an installer may pre-approve. */
export function readTierToolNames(backend: Backend): string[] {
  const names = new Set<string>();
  for (const capability of Object.values(MEMORY_CAPABILITIES)) {
    if (capability.tier === "read") for (const name of capability[backend]) names.add(name);
  }
  return [...names];
}
