/**
 * The repo manifest, `.agents/repo.json`: which memory slug, forge repository and ProofGit twin a
 * checkout belongs to, committed with the code so that every clone and worktree agrees.
 *
 *   {"schema": 1,
 *    "memory":   {"repo": "caveau-harness-v2"},
 *    "forge":    {"host": "git.bluenotelogic.com", "repo": "bnl/caveau-harness"},
 *    "proofgit": {"host": "app.proofgit.com", "repo": "BNL/caveau-harness"}}
 *
 * WHAT IT NEVER HOLDS: credentials, URLs, namespace lists or `*`, numeric ids (every value is a string
 * name; a digit-only name such as `2048` is still a name), project slugs. The
 * repository controls this file, so it must never decide where a bearer token goes: it names bare
 * hosts, never addresses, and a reader keeps its own configured URL (a host that does not match is
 * ignored). Project slugs are tenant-specific (an unusable one is a hard 403 on a scoped sign-in),
 * so they stay out too.
 *
 * UNKNOWN KEYS ARE IGNORED, so a later harness can add fields: they are never read, a rewrite keeps
 * them, and `doctor --repo` names them. The known fields above are strictly validated: if any of
 * them is invalid, the whole file is ignored and `doctor --repo` fails (half a manifest is never
 * applied). A `schema` above 1 is skipped visibly, never read as v1. Every block is optional (a
 * ProofMEM-only repository carries just `memory`), but a block that is there must be complete.
 *
 * THE SLUG: `memory.repo` defaults to the slug the memory hooks compute today, so writing a manifest
 * changes nothing for a repository's existing notes. hookRepoSlug() below mirrors repoSlug() in the
 * vendored assets/shared/caveaumem-fast.mjs (byte-pinned to Caveau Harness, so it is mirrored rather
 * than edited, and test/connect.test.js checks the two agree). It is mirrored, not imported, because
 * the doctor must also say where a slug came from.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { assertNoSecret, type FileChange } from "./writers.js";

/** Where the manifest lives, relative to the repository root (the folder that holds `.git`). */
export const MANIFEST_RELATIVE = ".agents/repo.json";

export function manifestPath(root: string): string {
  return join(root, ".agents", "repo.json");
}

export const MANIFEST_SCHEMA = 1;
export const MANIFEST_MAX_BYTES = 4096;

/** A memory slug: what every slug check downstream accepts (no `/`, no upper case). */
export const MEMORY_SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;

/**
 * One `owner/name`: the pattern Caveau Harness's ProofGit provider allowlist accepts
 * (scripts/harness-proofgit-provider.sh:66 at caveau-harness 97a1989). It holds no `,` or space,
 * which is what the provider splits a list on, so a value that passes is exactly one repository.
 */
export const OWNER_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

/** A bare host name in lower case: no scheme, port, path or user part. */
const HOST = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;
/** A long hex run is a credential's shape (a Gitea token is 40 hex characters), never a name. */
const HEX_RUN = /[0-9a-f]{32,}/i;

export interface RepoManifest {
  schema: 1;
  memory?: { repo: string };
  forge?: { host: string; repo: string };
  proofgit?: { host: string; repo: string };
}

export type ManifestCheck =
  | {
      ok: true;
      /** The known fields only: what every reader uses. */
      manifest: RepoManifest;
      /** The known blocks present: memory, forge, proofgit. */
      fields: string[];
      /** Keys this harness does not read, ignored: "top" or "block.key". */
      unknown: string[];
      /** The whole parsed document, unknown keys included, so a rewrite can keep them. */
      doc: Record<string, unknown>;
    }
  | { ok: false; errors: string[]; foreign: boolean; /** Set when the file is a later schema. */ newer?: number };

/**
 * True for a memory slug a manifest may hold. A slug of digits alone (`2048`) is a name like any
 * other; what is refused is a value that is not a string at all, and a credential's shape.
 */
export function isMemorySlug(value: unknown): boolean {
  return typeof value === "string" && MEMORY_SLUG.test(value) && !HEX_RUN.test(value);
}

/** True for one `owner/name` a manifest may hold. Digit-only owners and names are names too. */
export function isOwnerName(value: unknown): boolean {
  return typeof value === "string" && OWNER_NAME.test(value) && !HEX_RUN.test(value);
}

/** True for a bare host name: a dotted IPv4 address, or labels with at least one letter. */
export function isBareHost(value: unknown): boolean {
  if (typeof value !== "string" || !HOST.test(value) || HEX_RUN.test(value)) return false;
  return IPV4.test(value) || /[a-z]/.test(value);
}

const BLOCKS: Record<string, readonly string[]> = {
  memory: ["repo"],
  forge: ["host", "repo"],
  proofgit: ["host", "repo"],
};

/**
 * Credentials whose shape is unambiguous: a ProofMEM key, a literal bearer value. A manifest never
 * carries one, in any field, known or not. (A long hex run is refused only in the known fields: in
 * a field a later harness adds, 40 hex characters may well be a commit id.)
 */
const CREDENTIAL_TEXT = /\b(?:cmem|mcp)_[A-Za-z0-9_-]{16,}|\bbearer\s+[A-Za-z0-9._~+/=-]{8,}/i;

/**
 * True when any key or string value in a parsed document is credential-shaped. The raw text alone is
 * not enough: a JSON escape (writing the `_` of `cmem_` as a backslash-u005f sequence) hides a key or
 * value from a pattern on the text.
 */
function credentialInside(value: unknown): boolean {
  if (typeof value === "string") return CREDENTIAL_TEXT.test(value);
  if (Array.isArray(value)) return value.some(credentialInside);
  if (value && typeof value === "object") {
    return Object.entries(value as Record<string, unknown>).some(([key, v]) => CREDENTIAL_TEXT.test(key) || credentialInside(v));
  }
  return false;
}

/** A key name safe to print: anything else could carry newlines or terminal escapes. */
const PRINTABLE_KEY = /^[A-Za-z0-9_.-]{1,64}$/;

/**
 * Key names for a message: the printable ones by name, the rest only counted. A committed key may
 * hold a newline or an ESC sequence, which would forge lines (or links) in the doctor's output.
 */
export function formatKeyNames(keys: readonly string[]): string {
  const printable = keys.filter((key) => PRINTABLE_KEY.test(key));
  const others = keys.length - printable.length;
  return [...printable, ...(others ? [`${others} other key${others === 1 ? "" : "s"} with unsafe names`] : [])].join(", ");
}

/**
 * Validate a manifest's text. Never echoes a value: the errors name fields only, so a credential
 * someone pasted into the file is not printed back.
 *
 * Unknown keys, at the top or inside a block, are IGNORED (a later harness may add some) and listed
 * in `unknown`, so the doctor can name them. The known fields are strictly validated, and one invalid
 * known field voids the whole file. A `schema` above this harness's reports `newer`: the file is
 * skipped visibly, never read as if it were v1.
 */
export function validateManifest(raw: string): ManifestCheck {
  const size = Buffer.byteLength(raw, "utf8");
  if (size > MANIFEST_MAX_BYTES) {
    return { ok: false, foreign: false, errors: [`it is ${size} bytes; a manifest holds at most ${MANIFEST_MAX_BYTES}`] };
  }
  let doc: unknown;
  try {
    doc = JSON.parse(raw);
  } catch {
    return { ok: false, foreign: false, errors: ["it is not valid JSON"] };
  }
  if (typeof doc !== "object" || doc === null || Array.isArray(doc)) {
    return { ok: false, foreign: true, errors: ["it is not a JSON object"] };
  }
  const obj = doc as Record<string, unknown>;
  if (!Object.hasOwn(obj, "schema")) {
    return { ok: false, foreign: true, errors: ['it has no "schema": 1, so it is not a bnl-harness repo manifest'] };
  }
  const schema = obj["schema"];
  if (typeof schema === "number" && Number.isInteger(schema) && schema > MANIFEST_SCHEMA) {
    return {
      ok: false,
      foreign: false,
      newer: schema,
      errors: [`its schema ${schema} is newer than this harness, which reads schema ${MANIFEST_SCHEMA}; upgrade @bluenotelogic/harness`],
    };
  }
  if (schema !== MANIFEST_SCHEMA) {
    return { ok: false, foreign: false, errors: [`"schema" must be ${MANIFEST_SCHEMA}; this version reads no other`] };
  }
  if (CREDENTIAL_TEXT.test(raw) || credentialInside(obj)) {
    return { ok: false, foreign: false, errors: ["it holds something credential-shaped, and a manifest never carries a credential"] };
  }
  const errors: string[] = [];
  const fields: string[] = [];
  const unknown = Object.keys(obj).filter((key) => key !== "schema" && !Object.hasOwn(BLOCKS, key));
  const manifest: RepoManifest = { schema: MANIFEST_SCHEMA };
  for (const [block, keys] of Object.entries(BLOCKS)) {
    if (!Object.hasOwn(obj, block)) continue;
    const value = obj[block];
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      errors.push(`"${block}" must be an object`);
      continue;
    }
    const entry = value as Record<string, unknown>;
    unknown.push(...Object.keys(entry).filter((key) => !keys.includes(key)).map((key) => `${block}.${key}`));
    const before = errors.length;
    for (const key of keys) {
      const v = entry[key];
      const name = `${block}.${key}`;
      if (!Object.hasOwn(entry, key)) {
        errors.push(`"${name}" is missing`);
      } else if (typeof v !== "string") {
        errors.push(`"${name}" must be a string${Array.isArray(v) ? " (one value, not a list)" : ""}`);
      } else if (key === "host" && !isBareHost(v)) {
        errors.push(`"${name}" must be a bare host name in lower case (no scheme, port, path or user)`);
      } else if (key === "repo" && block === "memory" && !isMemorySlug(v)) {
        errors.push(`"${name}" must be a slug of lower-case letters, digits and hyphens (up to 64)`);
      } else if (key === "repo" && block !== "memory" && !isOwnerName(v)) {
        errors.push(`"${name}" must be exactly one owner/name (letters, digits, . _ -), with no URL, list or wildcard`);
      }
    }
    if (errors.length === before) {
      fields.push(block);
      // Only the known fields leave the validator: a reader can never pick up an unknown one.
      (manifest as unknown as Record<string, unknown>)[block] = Object.fromEntries(keys.map((key) => [key, entry[key]]));
    }
  }
  if (errors.length) return { ok: false, foreign: false, errors };
  return { ok: true, manifest, fields, unknown, doc: obj };
}

/** The canonical text of a manifest: fixed key order, two-space indent, LF, one trailing newline. */
export function renderManifest(m: RepoManifest): string {
  return `${JSON.stringify(mergeManifest(null, m), null, 2)}\n`;
}

/**
 * `next`'s known fields written over an existing manifest document, every other key kept in place:
 * a key a later harness added, at the top or inside a block, survives a rewrite by this one. A new
 * block goes at the end; a fresh file gets the canonical order (schema, memory, forge, proofgit).
 */
export function mergeManifest(existing: Record<string, unknown> | null, next: RepoManifest): Record<string, unknown> {
  const out: Record<string, unknown> = existing ? { ...existing } : { schema: MANIFEST_SCHEMA };
  out["schema"] = MANIFEST_SCHEMA;
  for (const block of ["memory", "forge", "proofgit"] as const) {
    const value = next[block];
    if (!value) continue;
    const prior = existing?.[block];
    const kept = prior && typeof prior === "object" && !Array.isArray(prior) ? (prior as Record<string, unknown>) : {};
    out[block] = { ...kept, ...value };
  }
  return out;
}

// --- Where the repository is, and the slug the hooks use -----------------------------------------

/** caveaumem-fast.mjs's SLUG: what the memory hooks accept as a repository slug today. */
const HOOK_SLUG = /^[A-Za-z0-9_.-]+$/;

export type SlugSource = "env" | "manifest" | "common-dir" | "folder";

export interface ResolvedSlug {
  slug: string;
  source: SlugSource;
}

/** The folder holding `.git`, walking up from `dir` as the hooks do (64 levels), or null outside git. */
export function findRepoRoot(dir: string): string | null {
  let current = resolve(dir);
  for (let depth = 0; depth < 64; depth += 1) {
    if (existsSync(join(current, ".git"))) return current;
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
  return null;
}

/**
 * The slug the memory hooks compute today, and where it came from: CAVEAU_REPO when it is a valid
 * slug, else the folder that holds the git COMMON dir (so every worktree of a repository shares it),
 * else the folder name. Mirrors repoSlug() in assets/shared/caveaumem-fast.mjs line for line,
 * including its fallbacks; it reads no manifest, because today's hooks do not.
 */
export function hookRepoSlug(dir: string, env: NodeJS.ProcessEnv = process.env): ResolvedSlug | null {
  const override = String(env["CAVEAU_REPO"] ?? "");
  if (override && HOOK_SLUG.test(override)) return { slug: override, source: "env" };
  const start = resolve(dir);
  let current = start;
  for (let depth = 0; depth < 64; depth += 1) {
    const dotGit = join(current, ".git");
    if (existsSync(dotGit)) {
      try {
        let common = dotGit;
        if (!statSync(dotGit).isDirectory()) {
          const match = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dotGit, "utf8"));
          if (!match) break;
          const gitdir = resolve(current, match[1] as string);
          common = gitdir;
          const commondirFile = join(gitdir, "commondir");
          if (existsSync(commondirFile)) common = resolve(gitdir, readFileSync(commondirFile, "utf8").trim());
        }
        const base = basename(common);
        const slug = base === ".git" ? basename(dirname(common)) : base.replace(/\.git$/, "");
        if (slug && HOOK_SLUG.test(slug)) return { slug, source: "common-dir" };
      } catch {
        // fall through to the folder name, as the hooks do
      }
      break;
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  const base = basename(start);
  return HOOK_SLUG.test(base) ? { slug: base, source: "folder" } : null;
}

/**
 * What hookRepoSlug() will say inside a clone that does not exist yet: a fresh clone's common dir is
 * <target>/.git, so the slug is the target folder's name (CAVEAU_REPO still wins). It never walks up:
 * a parent folder's `.git` is not the clone's.
 */
export function freshCloneSlug(target: string, env: NodeJS.ProcessEnv = process.env): ResolvedSlug | null {
  const override = String(env["CAVEAU_REPO"] ?? "");
  if (override && HOOK_SLUG.test(override)) return { slug: override, source: "env" };
  const base = basename(resolve(target));
  return HOOK_SLUG.test(base) ? { slug: base, source: "common-dir" } : null;
}

/**
 * The slug a manifest-aware reader resolves: CAVEAU_REPO, then the manifest's memory.repo, then the
 * git common dir's folder, then the folder name. No `owner/name` fallback: a `/` fails every slug
 * check downstream and would silently end memory.
 */
export function resolveMemorySlug(
  dir: string,
  manifest: RepoManifest | null,
  env: NodeJS.ProcessEnv = process.env
): ResolvedSlug | null {
  const hook = hookRepoSlug(dir, env);
  if (hook?.source === "env") return hook;
  if (manifest?.memory) return { slug: manifest.memory.repo, source: "manifest" };
  return hook;
}

/** Read and validate the manifest at a repository root: null when there is none. */
export function readManifest(root: string, read: (p: string) => string | null): { raw: string; check: ManifestCheck } | null {
  const raw = read(manifestPath(root));
  return raw === null ? null : { raw, check: validateManifest(raw) };
}

// --- Planning the write ---------------------------------------------------------------------------

export interface ManifestInputs {
  /** The repository root: the manifest goes in <root>/.agents/repo.json. */
  root: string;
  /** The file's current text, or null when there is none. */
  existing: string | null;
  /** What connect worked out: the hooks' slug, and the forge from the push remote. */
  computed: {
    memory: ResolvedSlug | null;
    forge: { host: string; repo: string; remote: string } | null;
  };
  /** What the user named on the command line; it wins over the file and over what was computed. */
  explicit: {
    memoryRepo: string | null;
    proofgit: { host: string; repo: string } | null;
    /** --refresh: take `forge` from the current push remote even when the file has one. */
    refreshForge?: boolean;
  };
}

export interface ManifestPlan {
  /** The write, or null when there is nothing to record. A skipped change leaves the file alone. */
  change: FileChange | null;
  /** The manifest as it will be after this run, or null when the file is left alone or absent. */
  manifest: RepoManifest | null;
  /** Where each block's value came from, for the report ("--proofgit-repo", "remote 'origin'", ...). */
  sources: { memory?: string; forge?: string; proofgit?: string };
  /** Value-free lines for the report: what was kept, what was not written and why. */
  notices: string[];
}

const SOURCE_LABEL: Record<SlugSource, string> = {
  env: "CAVEAU_REPO",
  manifest: MANIFEST_RELATIVE,
  "common-dir": "the git common dir",
  folder: "the folder name",
};

export function slugSourceLabel(source: SlugSource): string {
  return SOURCE_LABEL[source];
}

/**
 * Plan `.agents/repo.json` with the merge rule this package uses everywhere, applied to one file:
 *
 *   - a file that is not a valid v1 manifest (someone else's `.agents/repo.json`, ours with a bad
 *     known field, or a later schema) is left exactly as it is, and the report says why;
 *   - in a valid manifest, every value is kept; connect only adds a block that is missing, and
 *     changes a value only when a flag names it (--memory-repo, --proofgit-repo, and --refresh for
 *     `forge`). So a slug pinned by hand (C6a pins each BNL repository's existing slug) survives
 *     every rerun;
 *   - keys this harness does not read are kept where they are, so a later harness's fields survive;
 *   - a rerun with nothing new writes nothing, even over a CRLF checkout of the same content.
 */
export function planRepoManifest(input: ManifestInputs): ManifestPlan {
  const path = manifestPath(input.root);
  const notices: string[] = [];
  const { explicit, computed } = input;
  if (explicit.memoryRepo !== null && !isMemorySlug(explicit.memoryRepo)) {
    throw new Error("--memory-repo wants a slug of lower-case letters, digits and hyphens (up to 64)");
  }
  if (explicit.proofgit !== null && (!isOwnerName(explicit.proofgit.repo) || !isBareHost(explicit.proofgit.host))) {
    throw new Error("--proofgit-repo wants exactly one Owner/name on a ProofGit with a plain host name");
  }

  const sources: ManifestPlan["sources"] = {};
  const skip = (reason: string): ManifestPlan => ({
    change: { path, before: input.existing, after: null, skipped: reason },
    manifest: null,
    sources,
    notices,
  });
  let base: RepoManifest = { schema: MANIFEST_SCHEMA };
  let baseDoc: Record<string, unknown> | null = null;
  if (input.existing !== null) {
    const check = validateManifest(input.existing);
    if (!check.ok) {
      if (check.newer !== undefined) {
        return skip(
          `${MANIFEST_RELATIVE} is schema ${check.newer}, newer than this harness (it reads schema ${MANIFEST_SCHEMA}), so it was ` +
            "left untouched and this harness ignores it. Upgrade @bluenotelogic/harness to read or change it."
        );
      }
      const what = check.foreign ? "is not a bnl-harness repo manifest" : "is not a valid repo manifest";
      return skip(`${MANIFEST_RELATIVE} ${what} (${check.errors.join("; ")}), so it was left untouched. Fix or remove it by hand, then rerun.`);
    }
    base = check.manifest;
    baseDoc = check.doc;
    if (check.unknown.length) notices.push(`${MANIFEST_RELATIVE}: keys this harness does not read are kept as they are: ${formatKeyNames(check.unknown)}`);
  }
  const next: RepoManifest = { schema: MANIFEST_SCHEMA };

  // memory: the flag, else what the file pins, else the slug the hooks use today.
  if (explicit.memoryRepo !== null) {
    next.memory = { repo: explicit.memoryRepo };
    sources.memory = "--memory-repo";
    if (base.memory && base.memory.repo !== explicit.memoryRepo) notices.push(`memory.repo changed by --memory-repo (it was ${base.memory.repo})`);
  } else if (base.memory) {
    next.memory = base.memory;
    sources.memory = `kept from ${MANIFEST_RELATIVE}`;
    if (computed.memory && computed.memory.slug !== base.memory.repo) {
      notices.push(`memory.repo kept as the manifest has it; the hooks compute ${computed.memory.slug} from ${slugSourceLabel(computed.memory.source)}`);
    }
  } else if (computed.memory && isMemorySlug(computed.memory.slug)) {
    next.memory = { repo: computed.memory.slug };
    sources.memory = `the hooks' slug, from ${slugSourceLabel(computed.memory.source)}`;
  } else if (computed.memory) {
    notices.push(
      `no memory block: the hooks use ${computed.memory.slug} (from ${slugSourceLabel(computed.memory.source)}), which a manifest cannot ` +
        "hold (lower-case letters, digits and hyphens only); they keep using it. Pass --memory-repo <slug> to pin one."
    );
  }

  // forge: what the file has (or, with --refresh, the push remote), else the push remote.
  const forgeDiffers = !!(computed.forge && base.forge && (computed.forge.host !== base.forge.host || computed.forge.repo !== base.forge.repo));
  if (explicit.refreshForge && computed.forge) {
    next.forge = { host: computed.forge.host, repo: computed.forge.repo };
    sources.forge = `remote '${computed.forge.remote}' (--refresh)`;
    if (base.forge && forgeDiffers) notices.push(`forge refreshed from remote '${computed.forge.remote}' (it was ${base.forge.host} ${base.forge.repo})`);
  } else if (base.forge) {
    next.forge = base.forge;
    sources.forge = `kept from ${MANIFEST_RELATIVE}`;
    if (explicit.refreshForge) {
      notices.push("--refresh: no push remote points at a forge, so forge was kept as the manifest has it");
    } else if (forgeDiffers && computed.forge) {
      notices.push(
        `forge kept as the manifest has it; remote '${computed.forge.remote}' points at ${computed.forge.host} ${computed.forge.repo} ` +
          "(rerun with --refresh to take it from the remote)"
      );
    }
  } else if (computed.forge) {
    next.forge = { host: computed.forge.host, repo: computed.forge.repo };
    sources.forge = `remote '${computed.forge.remote}'`;
  } else if (explicit.refreshForge) {
    notices.push("--refresh: no push remote points at a forge, so there is no forge block");
  }

  // proofgit: only ever from --proofgit-repo, never guessed; else what the file has.
  if (explicit.proofgit !== null) {
    next.proofgit = { host: explicit.proofgit.host, repo: explicit.proofgit.repo };
    sources.proofgit = "--proofgit-repo";
    if (base.proofgit && (base.proofgit.host !== next.proofgit.host || base.proofgit.repo !== next.proofgit.repo)) {
      notices.push(`proofgit changed by --proofgit-repo (it was ${base.proofgit.host} ${base.proofgit.repo})`);
    }
  } else if (base.proofgit) {
    next.proofgit = base.proofgit;
    sources.proofgit = `kept from ${MANIFEST_RELATIVE}`;
  }

  if (!next.memory && !next.forge && !next.proofgit) {
    notices.push(`nothing to record, so no ${MANIFEST_RELATIVE} was written`);
    return { change: null, manifest: null, sources, notices };
  }

  const merged = mergeManifest(baseDoc, next);
  const after = `${JSON.stringify(merged, null, 2)}\n`;
  // The writer never produces a file its own reader refuses (an existing file's unknown keys could
  // take it past the size limit), nor anything token-shaped.
  const check = validateManifest(after);
  if (!check.ok) return skip(`${MANIFEST_RELATIVE} was left untouched: the update would not be a valid manifest (${check.errors.join("; ")})`);
  const change: FileChange = { path, before: input.existing, after };
  assertNoSecret(change);
  if (baseDoc !== null && JSON.stringify(baseDoc) === JSON.stringify(merged)) change.after = input.existing; // same content: no write
  return { change, manifest: next, sources, notices };
}
