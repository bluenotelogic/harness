/**
 * Product skills: SKILL.md playbooks that teach an agent to use ProofMEM and ProofGit well.
 *
 * ONE SOURCE, THREE VARIANTS. Each skill is a template in assets/skills/<name>/SKILL.md.tmpl.
 * Tool names are never written into a template directly; they are placeholders resolved here
 * from src/tools.ts:
 *
 *   {{mem:<capability>}}   a memory tool, e.g. {{mem:bootstrap}}
 *   {{mem:server}}         the memory MCP server's name
 *   {{mem:scope}}          the argument that scopes a call to one repository
 *   {{git:<tool>}}         a ProofGit tool that every ProofGit serves today
 *   {{#neutral}}...{{/neutral}}, {{#proofmem}}...{{/proofmem}}, {{#operator}}...{{/operator}}
 *                          text kept only in that variant ({{#single}} = proofmem or operator)
 *
 * Variants:
 *   proofmem  what a customer machine gets: names only ProofMEM's tools.
 *   operator  BNL's own operator plane (bnl-memory-http): memory_* names.
 *   neutral   for a plugin that runs against either backend (BNL dogfooding, where some repos
 *             are on ProofMEM and the rest on the operator plane): names both, and says which
 *             server each belongs to, so the agent uses whichever is connected.
 *
 * An unknown placeholder throws: a typo must fail the build, not ship a skill that tells the
 * agent to call "{{mem:bootstap}}".
 */

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { readIfExists, type FileChange } from "./writers.js";
import {
  MEMORY_CAPABILITIES,
  MEMORY_SERVER,
  proofgitToolNames,
  type Backend,
  type MemoryCapabilityName,
} from "./tools.js";

export type SkillVariant = Backend | "neutral";

export const SKILL_VARIANTS: readonly SkillVariant[] = ["proofmem", "operator", "neutral"];

/** The product skills, in install order. Every one must have assets/skills/<name>/SKILL.md.tmpl. */
export const PRODUCT_SKILLS = ["proofmem-memory", "proofgit-search", "proofgit-steward", "proofgit-workflow"] as const;

/**
 * The ProofGit skills, which always travel together: `bnl-harness proofgit` installs them alone (for
 * machines without ProofMEM), and `connect` gives them to every agent it sets up. proofgit-workflow
 * drives Gitea's own CLI, `gt`, for pull requests, issues and CI on the repository's own forge.
 */
export const PROOFGIT_SKILLS = ["proofgit-search", "proofgit-steward", "proofgit-workflow"] as const;

export type ProductSkillName = (typeof PRODUCT_SKILLS)[number];

const BACKEND_LABEL: Record<Backend, string> = {
  proofmem: "ProofMEM",
  operator: "BNL operator plane",
};

const SCOPE_ARG: Record<Backend, string> = {
  proofmem: "namespace",
  operator: "repo",
};

export function skillsAssetDir(): string {
  return fileURLToPath(new URL("../assets/skills/", import.meta.url));
}

function code(name: string): string {
  return `\`${name}\``;
}

function names(list: readonly string[]): string {
  return list.map(code).join(" or ");
}

function perBackend(variant: SkillVariant, pick: (backend: Backend) => string): string {
  if (variant !== "neutral") return pick(variant);
  return (["proofmem", "operator"] as const)
    .map((backend) => `${pick(backend)} (${BACKEND_LABEL[backend]})`)
    .join(" / ");
}

function resolvePlaceholder(kind: string, key: string, variant: SkillVariant): string {
  if (kind === "mem") {
    if (key === "server") return perBackend(variant, (b) => code(MEMORY_SERVER[b]));
    if (key === "scope") return perBackend(variant, (b) => code(SCOPE_ARG[b]));
    const capability = MEMORY_CAPABILITIES[key as MemoryCapabilityName];
    if (!capability) throw new Error(`unknown memory capability in skill template: {{mem:${key}}}`);
    return perBackend(variant, (b) => names(capability[b]));
  }
  if (kind === "git") {
    if (!proofgitToolNames().includes(key)) {
      throw new Error(`unknown ProofGit tool in skill template: {{git:${key}}}`);
    }
    return code(key);
  }
  throw new Error(`unknown placeholder in skill template: {{${kind}:${key}}}`);
}

const BLOCK = /\{\{#(neutral|proofmem|operator|single)\}\}([\s\S]*?)\{\{\/\1\}\}/g;
const PLACEHOLDER = /\{\{([a-z]+):([a-z_]+)\}\}/g;

function keepBlock(block: string, variant: SkillVariant): boolean {
  if (block === "single") return variant !== "neutral";
  return block === variant;
}

/** Render one template for one variant. Throws on any placeholder it does not know. */
export function renderSkill(template: string, variant: SkillVariant): string {
  if (!SKILL_VARIANTS.includes(variant)) throw new Error(`unknown skill variant: ${variant}`);
  const withBlocks = template.replace(BLOCK, (_m, block: string, body: string) =>
    keepBlock(block, variant) ? body : ""
  );
  const rendered = withBlocks.replace(PLACEHOLDER, (_m, kind: string, key: string) =>
    resolvePlaceholder(kind, key, variant)
  );
  const leftover = rendered.match(/\{\{[^}]*\}\}/);
  if (leftover) throw new Error(`unresolved placeholder in skill template: ${leftover[0]}`);
  // A dropped block can leave a run of blank lines; keep the Markdown tidy.
  return rendered.replace(/\n{3,}/g, "\n\n");
}

export interface RenderedFile {
  /** Path relative to the skills root, always with forward slashes: "<skill>/SKILL.md". */
  relativePath: string;
  content: string;
}

function listFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...listFiles(full));
    else out.push(full);
  }
  return out.sort();
}

/**
 * Render every file of one skill. SKILL.md.tmpl becomes SKILL.md; every other file in the skill
 * folder (agents/openai.yaml, helper scripts) is copied verbatim.
 */
export function renderProductSkill(
  name: string,
  variant: SkillVariant,
  assetDir: string = skillsAssetDir()
): RenderedFile[] {
  if (!(PRODUCT_SKILLS as readonly string[]).includes(name)) throw new Error(`unknown product skill: ${name}`);
  const root = join(assetDir, name);
  const template = join(root, "SKILL.md.tmpl");
  if (!existsSync(template)) throw new Error(`missing skill template: ${template}`);
  return listFiles(root).map((file) => {
    const rel = relative(root, file).split("\\").join("/");
    const raw = readFileSync(file, "utf8");
    if (rel === "SKILL.md.tmpl") {
      return { relativePath: `${name}/SKILL.md`, content: renderSkill(raw, variant) };
    }
    return { relativePath: `${name}/${rel}`, content: raw };
  });
}

export function renderProductSkills(
  variant: SkillVariant,
  skills: readonly string[] = PRODUCT_SKILLS,
  assetDir: string = skillsAssetDir()
): RenderedFile[] {
  return skills.flatMap((name) => renderProductSkill(name, variant, assetDir));
}

/** The file that marks an installed skill folder as ours to replace. */
export const SKILL_MARKER = ".bnl-harness-managed.json";

/** Ours: our marker, naming @bluenotelogic/harness (the P1 dev copies carry it too). */
export function isOwnedSkillFolder(dir: string): boolean {
  const raw = readIfExists(join(dir, SKILL_MARKER));
  if (raw === null) return false;
  try {
    const marker = JSON.parse(raw) as Record<string, unknown>;
    return typeof marker["managed_by"] === "string" && marker["managed_by"].startsWith("@bluenotelogic/harness");
  } catch {
    return false;
  }
}

/** Throws when a same-named skill folder in `root` is not ours. Run before sign-in, and again when planning. */
export function assertSkillsInstallTarget(root: string, skills: readonly string[] = PRODUCT_SKILLS): void {
  for (const name of skills) {
    const dir = join(root, name);
    if (existsSync(dir) && !isOwnedSkillFolder(dir)) {
      throw new Error(
        `refusing to replace ${dir}: a skill with this name exists that @bluenotelogic/harness did not install ` +
          `(no ${SKILL_MARKER}). Rename or remove it, or rerun with --no-skills.`
      );
    }
  }
}

/**
 * Plan installing the product skills into one agent's own skills folder: `~/.copilot/skills` for
 * Copilot, `~/.agents/skills` for Codex. Codex never reads Copilot's folder; VS Code 1.148's Copilot
 * harness does read Codex's (2026-11-28; the headless CLI engine 1.0.87 did not), so a machine with
 * both can offer Copilot two copies until the probe settles which one wins. Each
 * skill is a folder carrying SKILL_MARKER. A same-named folder WITHOUT our marker is someone
 * else's skill, so the whole install refuses rather than overwrite it -- the .mcp.json merge
 * rule, applied to folders. The marker holds no timestamp, so a rerun with nothing new is a no-op.
 */
export function planSkillsInstall(
  root: string,
  variant: SkillVariant,
  agent: string,
  skills: readonly string[] = PRODUCT_SKILLS,
  assetDir: string = skillsAssetDir()
): FileChange[] {
  assertSkillsInstallTarget(root, skills);
  const changes: FileChange[] = renderProductSkills(variant, skills, assetDir).map((file) => {
    const path = join(root, ...file.relativePath.split("/"));
    return { path, before: readIfExists(path), after: file.content };
  });
  for (const name of skills) {
    const path = join(root, name, SKILL_MARKER);
    const marker = {
      managed_by: "@bluenotelogic/harness",
      skill: name,
      variant,
      agent,
      why: "Installed by `bnl-harness init`; rerunning it replaces this folder. Delete the folder to remove the skill.",
    };
    changes.push({ path, before: readIfExists(path), after: `${JSON.stringify(marker, null, 2)}\n` });
  }
  return changes;
}
