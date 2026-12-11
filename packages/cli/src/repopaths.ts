/**
 * Paths INSIDE a repository that a command reads or writes: `.agents/`, `.agents/repo.json` and
 * `.mcp.json`.
 *
 * WHY THIS EXISTS: those paths come from the repository's own content, and a repository can commit
 * a symbolic link (on Windows, a link or a junction) at any of them. Node's writeFileSync and
 * mkdirSync follow a link, so a `.agents/repo.json` committed as a link to a path outside the
 * checkout had `connect` (right after `--clone`, say) create a file wherever it pointed. A dangling
 * link is the dangerous one: existsSync() says there is nothing there.
 *
 * So every component from the repository root down to the leaf is checked before anything is read
 * or written, and a link anywhere refuses the run. Two checks per component:
 *   - lstat, which never follows a link: a symbolic link or a junction;
 *   - its real path against the one it must have (the root's real path, resolved once, joined with
 *     the components): this catches what lstat calls a plain directory but which redirects, such as
 *     a Windows volume mount point, which a user without elevation can create with `mklink /J`.
 * Any error but "not there" refuses too: fail closed.
 *
 * The root itself is not checked: where the user keeps the checkout, junction or not, is the user's
 * choice and not the repository's. Home config files (~/.codex/config.toml, ~/.claude.json and the
 * rest) are never checked here: a symlinked dotfile is a legitimate setup, and no repository controls
 * those paths.
 */

import { lstatSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";

/** The two calls the check makes, injectable so a test can stand in for a mount point. */
export interface LinkFs {
  lstatSync(path: string): { isSymbolicLink(): boolean };
  realpathSync(path: string): string;
}

const nodeFs: LinkFs = { lstatSync, realpathSync: (p) => realpathSync.native(p) };

/** Windows and macOS file systems compare names case-blind by default. */
const CASE_BLIND = process.platform === "win32" || process.platform === "darwin";

export function samePath(a: string, b: string): boolean {
  const norm = (p: string) => {
    const s = resolve(p).replace(/[\\/]+$/, "");
    return CASE_BLIND ? s.toLowerCase() : s;
  };
  return norm(a) === norm(b);
}

/**
 * The first component of `<root>/<relative>` below `root` that is a link or redirects elsewhere, or
 * null when there is none. A component that does not exist ends the walk (what gets created there
 * is a plain file or folder).
 */
export function linkInRepo(root: string, relative: string, fs: LinkFs = nodeFs): string | null {
  const base = resolve(root);
  const parts = relative.split(/[\\/]+/).filter(Boolean);
  let realRoot: string | null = null;
  let current = base;
  for (let i = 0; i < parts.length; i += 1) {
    current = join(current, parts[i] as string);
    try {
      if (fs.lstatSync(current).isSymbolicLink()) return current;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return null;
      return current;
    }
    try {
      realRoot ??= fs.realpathSync(base);
      if (!samePath(fs.realpathSync(current), join(realRoot, ...parts.slice(0, i + 1)))) return current;
    } catch {
      return current;
    }
  }
  return null;
}

/** The first link among several repository paths, or null. */
export function firstLinkInRepo(root: string, relatives: readonly string[], fs: LinkFs = nodeFs): string | null {
  for (const relative of relatives) {
    const link = linkInRepo(root, relative, fs);
    if (link) return link;
  }
  return null;
}

/** What to tell the user about a link inside the repository. Names the path, never its target. */
export function repoLinkRefusal(link: string): string {
  return (
    `${link} is a symbolic link, junction or mount point inside the repository, so nothing was read or ` +
    "written through it: a repository's own files must never send a write outside it. Replace it with " +
    "a regular file or folder, then rerun."
  );
}
