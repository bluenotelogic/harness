# ProofMEM for Google Antigravity

Installed and updated by `npx @bluenotelogic/harness init --antigravity`.

The MCP server uses Antigravity's native Streamable HTTP OAuth/DCR support. Its
`mcp_config.json` deliberately contains no bearer header, environment variable, token, or
stdio bridge. Antigravity owns and refreshes that OAuth session in its protected store.

Lifecycle hooks run through Caveau Harness v2. Because Antigravity does not expose its OAuth
credential to hook subprocesses, the installer mints a separate bounded ProofMEM token for
those hooks and protects it in the user's Antigravity config directory. `harness-home.json`
contains paths and the ProofMEM API URL only; it never contains the credential value.

If the MCP server first appears as `Unauthorized`, open Antigravity's Customizations / MCP
Servers panel and authenticate the ProofMEM server. Do not add headers or tokens to the plugin.

Before every `run_command` and every file edit, the plugin runs the egress guard
(`scripts/egress-guard.mjs`, vendored from Caveau Harness). It refuses commands that send code
or data somewhere you have not approved: a git remote or push to a host and owner that are not on
`~/.claude/security/egress-allowlist.json`, known prompt-injection campaign domains, git
redirect and hook-bypass tricks, uploads to unlisted hosts, and a secret read in a command that
talks to an unlisted host. It also refuses edits to that allowlist and to the guard's state, and
edits to Claude Code, Codex and Antigravity settings or hooks, the ProofMEM hook key and git
config. Antigravity hooks cannot ask you, so anything the guard would ask about is refused; run
it yourself in a terminal if you meant it. Unlike the other hooks, this one fails closed: if the
guard is missing, crashes, times out or cannot read the command, the call is refused. Only a
person edits the allowlist, outside the agent.

Until that allowlist exists, a machine set up by `init --antigravity` runs the guard in IOC-only
mode (`egressMissingAllowlist` in `harness-home.json`): a push to a repository's existing remotes
goes through, and new remotes, pushes to a URL and uploads are refused along with the campaign
domains and tricks above. `init --antigravity --egress-allowlist` adds the repository's remotes to
the allowlist; once the file exists, every remote not on it is refused.

The hooks need bash and jq. On Windows that means Git for Windows' bash, plus jq installed so
that it runs from that bash (Git for Windows does not include jq); WSL bash is not used.
Elsewhere, any bash with jq on its PATH.

Only the memory hooks receive the hook credential. When they do, they are also pinned to
ProofMEM (`HARNESS_MEMORY_PROVIDER` and `HARNESS_COORDINATION_STORE` = `caveaumem`), so an
exported value cannot send that session's memory to another store. The command guard, edit
checkpoint, lint and verify scripts run without the credential, and without any environment
variable whose name has a part (split at every non-letter, non-digit) that is `KEY`, `PAT`, `PWD`,
`PASS` or `AUTH`, or that ends in `TOKEN`, `SECRET`, `PASSWORD`, `PASSWD`, `PASSPHRASE`,
`CREDENTIAL`, `BEARER`, `APIKEY` or `JWT`: `GITHUB_TOKEN`, `AWS_SECRET_ACCESS_KEY`,
`NPM_CONFIG__AUTH`, `GITEA_PAT`, `SSH_AUTH_SOCK`, and so on. `PATH`, `HOME`, `PWD` and the other
process basics are always kept, and an `AUTH` part does not count in the Harness's own `HARNESS_*`
names, where it is a mode switch (`HARNESS_MEMORY_AUTH`).

Those four scripts also run without the editor's credential bridges, which hold no secret but let
a child process use your Git or SSH credentials anyway: `GIT_ASKPASS`, `SSH_ASKPASS`,
`SSH_ASKPASS_REQUIRE`, `SSH_AUTH_SOCK`, `GIT_SSH_COMMAND`, `GIT_SSH`, every `VSCODE_GIT_*` (the
askpass helper and its IPC handle back into the editor), and `GIT_CONFIG_PARAMETERS`,
`GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_<n>` and `GIT_CONFIG_VALUE_<n>` (which can inject a credential
helper). The memory hooks keep them for SessionStart's Git refresh. If a trusted project's opt-in
verify build needs your SSH agent or Git sign-in, run that build yourself. A credential under any
other name, a credential helper your own Git config already names (such as Git Credential
Manager), and files such as `~/.npmrc` or `~/.aws/credentials` are not hidden from them.

The hook credential lasts 90 days; SessionStart and `doctor --antigravity` warn 14 days ahead.
Renew it by re-running the same `npx @bluenotelogic/harness init --antigravity ...` command,
never by exporting a token. To cut it off sooner, revoke it in the ProofMEM console at
`https://proofmem.com/app/keys.php`. Signing out of Blue Note ID does not cancel a key a client
already holds: it stays valid until it expires or is revoked there.

The installer's own sign-in leaves only the keys it creates on the server (the hook key, and a
1-hour session key it reads your configuration with). Once it has your configuration it revokes
that sign-in's refresh grant, which through proofmem.com is an encrypted Blue Note ID refresh
token the gateway would otherwise keep for up to 35 days; if the server does not confirm, the
installer says so and the record lapses on its own. Antigravity's MCP sign-in is different: the
gateway keeps its refresh token, encrypted, so that Antigravity can stay signed in without asking
you again.

The Stop verification gate is off unless you installed with `--verify-gate`. When on, it runs the
open project's own build/test/lint whenever the agent stops, outside Antigravity's command
approval, so enable it only for projects you trust. An exported `HARNESS_VERIFY_GATE=0` or `=1`
overrides the install choice; an empty value counts as unset.

`enabledTools` in `mcp_config.json` controls which tools Antigravity offers. It is a convenience,
not a security boundary: ProofMEM enforces each token's scopes server-side. The hooks fail open:
a guard or memory error never blocks your work, so treat their warnings as diagnostics.

Run a read-only installation check with:

```text
npx @bluenotelogic/harness doctor --antigravity --harness-home /path/to/caveau-harness-v2
```
