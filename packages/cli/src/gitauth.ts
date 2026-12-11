/**
 * `connect --git-auth`: browser sign-in for git over HTTPS, through Git Credential Manager (GCM) and
 * the forge's own built-in GCM OAuth application, so nobody makes or pastes a token for git.
 *
 * WHAT IS WRITTEN, per host, into the user's global git config (by `git config --global`, never by
 * editing the file):
 *
 *   credential.https://<host>.provider                generic
 *   credential.https://<host>.oauthClientId           e90ee53c-94e2-48ac-9358-a874fb9e0662
 *   credential.https://<host>.oauthRedirectUri        http://127.0.0.1
 *   credential.https://<host>.oauthAuthorizeEndpoint  /login/oauth/authorize
 *   credential.https://<host>.oauthTokenEndpoint      /login/oauth/access_token
 *   credential.https://<host>.oauthScopes             write:repository
 *
 * The client ID is Gitea's built-in GCM application, present on every forge (ProofGit and the BNL
 * forge both keep it in DEFAULT_APPLICATIONS).
 *
 * 🔴 NEVER AN EMPTY SCOPE. On these forges an OAuth grant with no scope gets full API access, site
 * administration included (access_token.go:94-106). And Gitea keeps one grant per application and
 * user, so a later sign-in asking a different scope fails (oauth2_provider.go:415-436). So the scope
 * is fixed, checked non-empty before anything is planned, and a host whose existing settings differ
 * from these (an empty scope included) gets no writes at all: half our settings beside someone
 * else's would be worse than none.
 */

import type { GitRunner } from "./remotes.js";

export const GCM_OAUTH_CLIENT_ID = "e90ee53c-94e2-48ac-9358-a874fb9e0662";
export const GIT_AUTH_SCOPE = "write:repository";

export interface GitAuthHost {
  /** The credential URL GCM matches: https://<host>[:port]. */
  origin: string;
  /** The forge's path prefix, "" when it is served at the root. */
  basePath: string;
}

/** The settings for one host, in the order they are written. Throws rather than plan an empty scope. */
export function gitAuthSettings(basePath = ""): Array<[string, string]> {
  if (!GIT_AUTH_SCOPE.trim()) {
    throw new Error("refusing to configure an OAuth sign-in with an empty scope: these forges grant full API access to one");
  }
  const prefix = basePath.replace(/\/+$/, "");
  return [
    ["provider", "generic"],
    ["oauthClientId", GCM_OAUTH_CLIENT_ID],
    ["oauthRedirectUri", "http://127.0.0.1"],
    ["oauthAuthorizeEndpoint", `${prefix}/login/oauth/authorize`],
    ["oauthTokenEndpoint", `${prefix}/login/oauth/access_token`],
    ["oauthScopes", GIT_AUTH_SCOPE],
  ];
}

export function credentialKey(origin: string, key: string): string {
  return `credential.${origin}.${key}`;
}

export interface GitAuthConflict {
  key: string;
  /** Value-free: "is set to another value" or "is set to an empty value ...". */
  detail: string;
  /** The `git config --global` arguments that would set it to ours. */
  fix: string[];
}

export interface GitAuthHostPlan {
  origin: string;
  /** `git config --global <key> <value>` argument lists still to run, in order. */
  commands: string[][];
  /** Keys that already hold our value. */
  same: string[];
  /** Keys that hold something else; when there is any, `commands` is empty. */
  conflicts: GitAuthConflict[];
}

/**
 * Plan the settings for each host. `readGlobal(key)` returns every value the global config holds for
 * that exact key ([] when unset). A key with several values, or one other value, is a conflict.
 */
export function planGitAuth(hosts: GitAuthHost[], readGlobal: (key: string) => string[]): GitAuthHostPlan[] {
  return hosts.map(({ origin, basePath }) => {
    const plan: GitAuthHostPlan = { origin, commands: [], same: [], conflicts: [] };
    const todo: string[][] = [];
    for (const [key, value] of gitAuthSettings(basePath)) {
      const full = credentialKey(origin, key);
      const current = readGlobal(full);
      if (current.length === 0) {
        todo.push(["config", "--global", full, value]);
      } else if (current.length === 1 && current[0] === value) {
        plan.same.push(key);
      } else {
        const empty = key === "oauthScopes" && current.every((v) => !v.trim());
        plan.conflicts.push({
          key: full,
          detail: empty
            ? "is set to an empty value, which these forges treat as full API access (site admin included)"
            : current.length > 1 ? `is set ${current.length} times` : "is set to another value",
          fix: ["config", "--global", "--replace-all", full, value],
        });
      }
    }
    if (!plan.conflicts.length) plan.commands = todo;
    return plan;
  });
}

/** Reads every global value of a key through git (respects GIT_CONFIG_GLOBAL). */
export function globalReader(git: GitRunner): (key: string) => string[] {
  return (key) => {
    const r = git(["config", "--global", "--get-all", key]);
    return r.status === 0 ? r.stdout.replace(/\r?\n$/, "").split(/\r?\n/) : [];
  };
}

export interface GitAuthStatus {
  state: "absent" | "ok" | "bad";
  problems: string[];
  warnings: string[];
}

/**
 * The doctor's read of one host: what git would actually use for an https URL there
 * (`git config --get-urlmatch`, every scope of config). Never prints a value except the scope.
 */
export function gitAuthStatus(origin: string, git: GitRunner, cwd?: string): GitAuthStatus {
  const get = (key: string): string | null => {
    const r = git(["config", "--get-urlmatch", `credential.${key}`, `${origin}/`], cwd);
    return r.status === 0 ? r.stdout.replace(/\r?\n$/, "") : null;
  };
  const clientId = get("oauthClientId");
  const scope = get("oauthScopes");
  const authorize = get("oauthAuthorizeEndpoint");
  const token = get("oauthTokenEndpoint");
  const status: GitAuthStatus = { state: "ok", problems: [], warnings: [] };
  if (clientId === null && scope === null && authorize === null && token === null) {
    return { state: "absent", problems: [], warnings: [] };
  }
  if (scope === null || !scope.trim()) {
    status.problems.push(
      `git sign-in for ${origin} has no oauthScopes (or an empty one), which these forges treat as full API access; ` +
        `run: git config --global ${credentialKey(origin, "oauthScopes")} ${GIT_AUTH_SCOPE}`
    );
  }
  if (clientId === null || authorize === null || token === null) {
    status.warnings.push(`git sign-in for ${origin} is incomplete (no client id or endpoint); rerun \`bnl-harness connect --git-auth\``);
  }
  const provider = get("provider");
  if (provider !== null && provider !== "generic") {
    status.warnings.push(`git sign-in for ${origin} uses provider '${provider}', not 'generic', so Git Credential Manager ignores the OAuth settings`);
  }
  const helper = git(["config", "--get-urlmatch", "credential.helper", `${origin}/`], cwd);
  if (helper.status !== 0 || !/manager/i.test(helper.stdout)) {
    status.warnings.push(`Git Credential Manager is not git's credential helper for ${origin}, and these settings only work with it`);
  }
  if (status.problems.length) status.state = "bad";
  return status;
}
