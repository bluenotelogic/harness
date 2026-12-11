/**
 * The global git backstop (`init --git-backstop`, opt-in): a pre-push check for every repository on
 * the machine, whatever pushes (an agent, an IDE, a terminal).
 *
 * WHAT IS WRITTEN: one folder, <PROOFMEM_HOME>/git-backstop, holding
 *   hooks/pre-push        the egress check (`egress-guard.mjs --check-push`), failing closed: without
 *                         node or the guard there is no push. Then the repository's own pre-push.
 *   hooks/<name>          pass-through stubs: a global core.hooksPath turns every repository's
 *                         .git/hooks off, so each stub runs the repository's own hook of that name.
 *   egress-guard.mjs      a copy of the vendored guard (assets/shared/egress-guard.mjs)
 *   state/                where the guard records a refused push
 * then `git config --global core.hooksPath <folder>/hooks`.
 *
 * THE MODE: with no allowlist (~/.claude/security/egress-allowlist.json) the hook runs IOC-only:
 * git cannot ask, and a normal push must never break, so only a push to a known exfiltration domain
 * is refused. With an allowlist, a push to a host and owner not on it is refused. Git has no approval
 * step for hooks, so the mode is recomputed on every run.
 *
 * LEFT ALONE: a global core.hooksPath that already runs an egress backstop (Caveau Harness's own,
 * installed by hand). REFUSED, before anyone signs in: any other global core.hooksPath, because
 * replacing it would silently turn that tool's hooks off.
 *
 * LIMIT: a repository with a core.hooksPath of its own (husky, a tracked .githooks folder) does not
 * run the global hooks at all. The doctor names it for the repository it checks.
 */

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { egressAllowlistPath } from "./egress.js";
import { proofmemHome } from "./hookkey.js";
import { isOwnedSkillFolder, SKILL_MARKER } from "./skills.js";
import { readIfExists, type FileChange } from "./writers.js";

const IOC_ONLY = "--missing-allowlist=ioc-only";
const FOREIGN_BACKSTOP = "This machine already runs a git egress backstop";
const PRE_PUSH_TAG = "ProofMEM git egress backstop";

/**
 * Hooks a repository may keep in its own hooks folder; each gets a pass-through stub. Kept in step with
 * Caveau Harness's scripts/install-egress-guard.mjs STUB_HOOKS: the server-side ones are there because a
 * global core.hooksPath replaces a BARE repository's hooks too. reference-transaction is left out on
 * purpose: a stub there would start a shell on every ref update.
 */
export const BACKSTOP_STUB_HOOKS: readonly string[] = Object.freeze([
  "pre-receive",
  "update",
  "post-receive",
  "post-update",
  "push-to-checkout",
  "sendemail-validate",
  "applypatch-msg",
  "pre-applypatch",
  "post-applypatch",
  "pre-commit",
  "pre-merge-commit",
  "prepare-commit-msg",
  "commit-msg",
  "post-commit",
  "pre-rebase",
  "post-checkout",
  "post-merge",
  "post-rewrite",
  "pre-auto-gc",
]);

export interface GitResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}
export type GitRunner = (args: string[], cwd?: string) => GitResult;

/** Runs `git` from PATH with this environment (tests isolate GIT_CONFIG_GLOBAL). */
export function gitRunner(env: NodeJS.ProcessEnv = process.env): GitRunner {
  return (args, cwd) => {
    const r = spawnSync("git", args, { cwd, env, encoding: "utf8", windowsHide: true, timeout: 15_000 });
    return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "", ...(r.error ? { error: r.error } : {}) };
  };
}

export interface BackstopPaths {
  root: string;
  hooks: string;
  prePush: string;
  guard: string;
  state: string;
  marker: string;
}

export function backstopPaths(env: NodeJS.ProcessEnv = process.env): BackstopPaths {
  const root = join(proofmemHome(env), "git-backstop");
  const hooks = join(root, "hooks");
  return {
    root,
    hooks,
    prePush: join(hooks, "pre-push"),
    guard: join(root, "egress-guard.mjs"),
    state: join(root, "state"),
    marker: join(root, SKILL_MARKER),
  };
}

const posix = (p: string) => p.replace(/\\/g, "/");
const shq = (s: string) => `'${posix(s).replace(/'/g, "'\\''")}'`;

/** A path as git and this machine would compare it: ~ expanded, forward slashes, case-folded on Windows. */
function samePath(a: string, b: string, env: NodeJS.ProcessEnv): boolean {
  const norm = (p: string) => {
    const home = env["HOME"] || env["USERPROFILE"] || homedir();
    const expanded = /^~[\\/]/.test(p) ? join(home, p.slice(2)) : p;
    const s = posix(resolve(expanded)).replace(/\/+$/, "");
    return process.platform === "win32" ? s.toLowerCase() : s;
  };
  return norm(a) === norm(b);
}

/** The global core.hooksPath, or null when it is unset. Throws when git cannot be run or read. */
export function globalHooksPath(git: GitRunner): string | null {
  const r = git(["config", "--global", "--get", "core.hooksPath"]);
  if (r.error) throw new Error(`--git-backstop needs git on the PATH: ${r.error.message}`);
  if (r.status === 1) return null;
  if (r.status !== 0) throw new Error(`--git-backstop could not read git's global config: ${(r.stderr || r.stdout).trim()}`);
  return r.stdout.trim() || null;
}

export type HooksPathKind = "unset" | "ours" | "foreign-backstop" | "foreign";

/** What the global core.hooksPath is, from this installer's point of view. */
export function classifyHooksPath(current: string | null, env: NodeJS.ProcessEnv = process.env): HooksPathKind {
  if (current === null) return "unset";
  if (samePath(current, backstopPaths(env).hooks, env)) return "ours";
  const home = env["HOME"] || env["USERPROFILE"] || homedir();
  const dir = /^~[\\/]/.test(current) ? join(home, current.slice(2)) : current;
  const prePush = readIfExists(join(dir, "pre-push")) ?? "";
  if (/egress-guard/.test(prePush) && /--check-push/.test(prePush)) return "foreign-backstop";
  return "foreign";
}

/** The global pre-push: the egress check (fail closed), then the repository's own pre-push. */
export function backstopPrePush(opts: { guard: string; allowlist: string; state: string; node: string; iocOnly: boolean }): string {
  const mode = opts.iocOnly ? ` ${IOC_ONLY}` : "";
  return `#!/bin/sh
# ${PRE_PUSH_TAG}, installed by \`bnl-harness init --git-backstop\` (@bluenotelogic/harness).
# git runs this for every push from a repository without a core.hooksPath of its own. It refuses a push
# whose destination URL ($2) is not allowed by the egress allowlist${opts.iocOnly ? " (IOC-only: there is no allowlist yet, so\n# only known exfiltration domains are refused)" : ""}, then runs the repository's own pre-push.
# It fails closed: without node or the guard there is no push.
GUARD=${shq(opts.guard)}
ALLOWLIST=${shq(opts.allowlist)}
STATE=${shq(opts.state)}
NODE=${shq(opts.node)}
[ -x "$NODE" ] || NODE=$(command -v node 2>/dev/null)
if [ -z "$NODE" ] || [ ! -f "$GUARD" ]; then
  echo "egress backstop: cannot run the egress check (node or $GUARD is missing), so this push is refused." >&2
  exit 1
fi
"$NODE" "$GUARD" --check-push "$1" "$2" "--allowlist=$ALLOWLIST" "--state-dir=$STATE"${mode} </dev/null || exit 1
[ -n "$EGRESS_GUARD_CHAINED" ] && exit 0
hook="$(git rev-parse --git-common-dir 2>/dev/null)/hooks/pre-push"
[ -x "$hook" ] || exit 0
export EGRESS_GUARD_CHAINED=1
exec "$hook" "$@"
`;
}

/** A pass-through stub: runs the repository's own hook of the same name, if it has one. */
export function backstopStub(name: string): string {
  return `#!/bin/sh
# ${PRE_PUSH_TAG}: pass-through. A global core.hooksPath turns .git/hooks off, so this runs the
# repository's own ${name} hook, if it has one.
[ -n "$EGRESS_GUARD_CHAINED" ] && exit 0
hook="$(git rev-parse --git-common-dir 2>/dev/null)/hooks/${name}"
[ -x "$hook" ] || exit 0
export EGRESS_GUARD_CHAINED=1
exec "$hook" "$@"
`;
}

/**
 * Throws, before anyone signs in, when the backstop cannot be installed: no git, a folder of that name
 * this CLI did not make, or a global core.hooksPath belonging to something else.
 */
export function assertBackstopTarget(git: GitRunner, env: NodeJS.ProcessEnv = process.env): void {
  const paths = backstopPaths(env);
  if (existsSync(paths.root) && !isOwnedSkillFolder(paths.root)) {
    throw new Error(
      `refusing to replace ${paths.root}: it exists but @bluenotelogic/harness did not install it ` +
        `(no ${SKILL_MARKER}). Rename or remove it, or rerun without --git-backstop.`
    );
  }
  const current = globalHooksPath(git);
  if (classifyHooksPath(current, env) === "foreign") {
    throw new Error(
      `--git-backstop: git's global core.hooksPath is already ${current}. The backstop works by setting it, ` +
        "which would turn those hooks off, so nothing was changed. Unset it (`git config --global --unset " +
        "core.hooksPath`) if nothing needs it, or rerun without --git-backstop."
    );
  }
}

/** True when this plan left an existing backstop in place of adding ours. */
export function isBackstopSkipped(changes: ReadonlyArray<{ skipped?: string }>): boolean {
  return changes.some((c) => c.skipped?.startsWith(FOREIGN_BACKSTOP) === true);
}

function sharedGuard(): string {
  return readFileSync(fileURLToPath(new URL("../assets/shared/egress-guard.mjs", import.meta.url)), "utf8");
}

export interface BackstopInstall {
  git: GitRunner;
  /** "ioc-only" when the machine has no allowlist after this run (egressMissingMode). */
  egressMissingAllowlist: "ioc-only" | null;
  /** The node the hook prefers (this one); it falls back to `node` on the PATH. */
  node?: string;
  /** The allowlist the hook checks (default egressAllowlistPath(), shared by every agent's guard). */
  allowlist?: string;
  env?: NodeJS.ProcessEnv;
}

/** The folder's files, hooks marked executable. One skipped line when another backstop already runs. */
export function planBackstop(opts: BackstopInstall): FileChange[] {
  const env = opts.env ?? process.env;
  const paths = backstopPaths(env);
  const current = globalHooksPath(opts.git);
  if (classifyHooksPath(current, env) === "foreign-backstop") {
    return [{
      path: join(String(current), "pre-push"),
      before: null,
      after: null,
      skipped: `${FOREIGN_BACKSTOP} (core.hooksPath = ${current}); it was left as it is, and none was added.`,
    }];
  }
  assertBackstopTarget(opts.git, env);
  const prePush = backstopPrePush({
    guard: paths.guard,
    allowlist: opts.allowlist ?? egressAllowlistPath(),
    state: paths.state,
    node: opts.node ?? process.execPath,
    iocOnly: opts.egressMissingAllowlist === "ioc-only",
  });
  const marker = `${JSON.stringify({
    managed_by: "@bluenotelogic/harness",
    what: "ProofMEM git egress backstop: git's global core.hooksPath points at hooks/ here",
    why: "Installed by `bnl-harness init --git-backstop`; rerunning it replaces this folder. Remove it with " +
      "`git config --global --unset core.hooksPath`, then delete this folder.",
  }, null, 2)}\n`;
  const file = (path: string, after: string, executable = false): FileChange =>
    ({ path, before: readIfExists(path), after, ...(executable ? { executable: true } : {}) });
  return [
    file(paths.marker, marker),
    file(paths.guard, sharedGuard()),
    ...BACKSTOP_STUB_HOOKS.map((name) => file(join(paths.hooks, name), backstopStub(name), true)),
    file(paths.prePush, prePush, true),
  ];
}

export type BackstopOutcome =
  | { state: "set" | "already" }
  | { state: "failed"; command: string; detail: string };

/** Points git's global core.hooksPath at our hooks, after the files are written. */
export function applyBackstop(git: GitRunner, env: NodeJS.ProcessEnv = process.env): BackstopOutcome {
  const hooks = posix(backstopPaths(env).hooks);
  const command = `git config --global core.hooksPath "${hooks}"`;
  let current: string | null;
  try {
    current = globalHooksPath(git);
  } catch (e) {
    return { state: "failed", command, detail: (e as Error).message };
  }
  const kind = classifyHooksPath(current, env);
  if (kind === "ours") return { state: "already" };
  if (kind !== "unset") return { state: "failed", command, detail: `core.hooksPath is now ${current}; it was left as it is` };
  const r = git(["config", "--global", "core.hooksPath", hooks]);
  if (r.status === 0) return { state: "set" };
  return { state: "failed", command, detail: r.error ? r.error.message : (r.stderr || r.stdout).trim() };
}

/** The mode our pre-push runs the check in, or null when it is not there. */
export function backstopMode(env: NodeJS.ProcessEnv = process.env): "ioc-only" | "refuse" | null {
  const raw = readIfExists(backstopPaths(env).prePush);
  if (raw === null || !raw.includes(PRE_PUSH_TAG)) return null;
  return raw.includes(IOC_ONLY) ? "ioc-only" : "refuse";
}

/** True once `init --git-backstop` has written the folder: the doctor checks it from then on. */
export function backstopInstalled(env: NodeJS.ProcessEnv = process.env): boolean {
  return isOwnedSkillFolder(backstopPaths(env).root);
}

/**
 * The doctor's checks: git's global core.hooksPath is ours, every file is there, and (for `dir`) the
 * repository does not route around it with a core.hooksPath of its own. Failures start "git backstop".
 */
export function backstopStatus(
  git: GitRunner,
  dir: string,
  env: NodeJS.ProcessEnv = process.env
): { failures: string[]; warnings: string[]; mode: "ioc-only" | "refuse" | null } {
  const paths = backstopPaths(env);
  const failures: string[] = [];
  const warnings: string[] = [];
  const rerun = "rerun `init --git-backstop`";
  let current: string | null = null;
  try {
    current = globalHooksPath(git);
  } catch (e) {
    failures.push(`git backstop: ${(e as Error).message}`);
    return { failures, warnings, mode: null };
  }
  const kind = classifyHooksPath(current, env);
  if (kind === "unset") failures.push(`git backstop: git's global core.hooksPath is not set, so no push is checked; ${rerun}`);
  else if (kind !== "ours") failures.push(`git backstop: git's global core.hooksPath is ${current}, not ${posix(paths.hooks)}, so our hooks do not run`);
  const mode = backstopMode(env);
  const missing = [paths.guard, paths.prePush, ...BACKSTOP_STUB_HOOKS.map((n) => join(paths.hooks, n))].filter((p) => !existsSync(p));
  if (mode === null || missing.length) {
    failures.push(`git backstop: ${missing.length ? `missing ${missing.length} file(s) in ${paths.root}` : "its pre-push is not the one this install writes"}, so every push is refused; ${rerun}`);
  }
  // The effective value in this repository: one of its own replaces the global one entirely.
  const local = git(["config", "--get", "core.hooksPath"], dir);
  if (local.status === 0 && kind === "ours" && !samePath(local.stdout.trim(), paths.hooks, env)) {
    warnings.push(
      `git backstop: ${dir} sets its own core.hooksPath (${local.stdout.trim()}), so pushes from it are not checked by the backstop`
    );
  }
  return { failures, warnings, mode };
}
