// door.mjs: which repositories the ProofMEM memory hooks serve. It is the versioned successor, for
// the hooks that `npx @bluenotelogic/harness init --hooks` installs, of the BNL-only
// ~/.claude/hooks/memory-door.mjs.
//
//   $PROOFMEM_HOME/door.json (default ~/.proofmem/door.json):
//     { "version": 1, "mode": "all" | "pilot" | "off", "repos": ["caveauai-web"] }
//     all = every repository, pilot = only the listed repository slugs, off = none.
//
// Defaults:
// - With no door.json and the BNL door file (~/.bnl/memory-door.json) present, that file's mode and
//   repos apply, and nothing else is read from it. One pilot list then governs Claude, Copilot and
//   Codex. If that file is invalid, the result is "off": the BNL door treats a bad file as "everything
//   stays on the old store", and ProofMEM must not take those repositories over.
// - With neither file, the mode is "all": on a customer's machine every repository uses ProofMEM.
// - With an unreadable or invalid door.json, the mode is "off" (no memory hooks), and the doctor fails.
//
// The slug is the repository's, not a worktree's (caveaumem-fast's spawn-free repoSlug), so every
// worktree of a pilot repository is in the pilot too.
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { repoSlug } from "./caveaumem-fast.mjs";

export const MODES = Object.freeze(["all", "pilot", "off"]);
const SLUG = /^[A-Za-z0-9_.-]+$/;

/** $PROOFMEM_HOME when it is an absolute path, else ~/.proofmem. */
export function proofmemHome(env = process.env, home = homedir()) {
  const configured = typeof env.PROOFMEM_HOME === "string" ? env.PROOFMEM_HOME.trim() : "";
  return configured && path.isAbsolute(configured) ? path.resolve(configured) : path.join(home, ".proofmem");
}

/** {mode, repos} from a door file's text, or null when it is not a valid door. Never throws. */
export function parseDoor(text) {
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || !MODES.includes(raw.mode)) return null;
  const repos = Array.isArray(raw.repos) ? raw.repos.filter((repo) => typeof repo === "string" && SLUG.test(repo)) : [];
  return { mode: raw.mode, repos };
}

/**
 * The door in force: {mode, repos, source, file}. source is "door.json", "bnl" (the BNL door's mode
 * and repos), "default" or "invalid".
 */
export function loadDoor({ env = process.env, home = homedir(), read = (file) => readFileSync(file, "utf8"), exists = existsSync } = {}) {
  const own = path.join(proofmemHome(env, home), "door.json");
  if (exists(own)) {
    let text = null;
    try { text = read(own); } catch { /* unreadable counts as invalid */ }
    const door = text === null ? null : parseDoor(text);
    if (door && JSON.parse(text).version === 1) return { ...door, source: "door.json", file: own };
    return { mode: "off", repos: [], source: "invalid", file: own };
  }
  const bnl = path.join(home, ".bnl", "memory-door.json");
  if (exists(bnl)) {
    let text = null;
    try { text = read(bnl); } catch { /* unreadable counts as invalid */ }
    const door = text === null ? null : parseDoor(text);
    return door ? { ...door, source: "bnl", file: bnl } : { mode: "off", repos: [], source: "invalid", file: bnl };
  }
  return { mode: "all", repos: [], source: "default", file: own };
}

/** "proofmem" or "skip" for one repository slug. */
export function route(door, slug) {
  if (!door || door.mode === "off" || !slug) return "skip";
  if (door.mode === "all") return "proofmem";
  return door.repos.includes(slug) ? "proofmem" : "skip";
}

/** The routing decision for a hook started in `cwd`, with the reason a doctor or log can show. */
export function decide({ cwd, env = process.env, door = loadDoor({ env }) }) {
  const slug = cwd ? repoSlug(cwd, env) : "";
  const verdict = route(door, slug);
  const reason = !slug ? "no repository slug for this folder"
    : door.mode === "off" ? `the door is off (${door.source})`
    : verdict === "proofmem" ? `${slug} uses ProofMEM (${door.mode}, ${door.source})`
    : `${slug} is not in the pilot list (${door.source})`;
  return { route: verdict, slug, mode: door.mode, source: door.source, reason };
}
