# @bluenotelogic/harness

Point a machine at [ProofMEM](https://proofmem.com) in one command.

```bash
npx @bluenotelogic/harness init
```

That's it. A browser opens, you sign in with your Blue Note Account, and the CLI writes a
working MCP config into the current repo.

The security parts need no account and no sign-in at all:
`npx @bluenotelogic/harness init --egress-guard` (the egress guard for Claude Code) and
`npx @bluenotelogic/harness init --git-backstop` (a check on every `git push` on the machine) install
without signing in and without a ProofMEM account, and installing them contacts no server (the
guard itself later fetches the signed daily list of campaign domains from proofmem.com, unless
`--ioc-feed off`); see [Egress guard](#egress-guard).

Run it from inside your project. Started in your home folder, or in a folder that is not inside a
git repository, `init` (and `proofgit`) stops before you sign in and writes nothing; to configure
such a folder anyway, name it with `--dir <path>` (`--dir .` for the current one).

That repo file is Claude Code's. `init --codex`, `init --copilot` and `init --antigravity` set up
only those agents, in user-level files, so they need no repository and write nothing into one, and
the same goes for `proofgit --codex` and `proofgit --copilot`; add `--claude` to configure Claude
Code in the repository in the same run.

For ProofGit, `npx @bluenotelogic/harness proofgit` does the same without a ProofMEM account (see
[ProofGit](#proofgit)). To tie one repository to its memory and its ProofGit twin, for every
agent, clone and worktree, use `npx @bluenotelogic/harness connect` (see
[Connect a repository](#connect-a-repository)).

## What it writes — and what it deliberately does not

```json
{ "mcpServers": { "proofmem": { "type": "http", "url": "https://proofmem.com/mcp" } } }
```

**There is no token in that file.** Claude Code and VS Code discover authentication from the
endpoint's `401 + WWW-Authenticate`, run the OAuth flow themselves, and store their own
credentials in their own keychain. So the file is safe to commit, safe to share with a
teammate, and there is nothing in it to rotate.

That is the entire point of this tool. The setup it replaces meant pasting a bearer token by
hand into `.mcp.json`, `~/.claude.json`, `~/.codex/config.toml` and a VS Code roaming
profile — and rotating anything meant editing every one of them again.

## Memory hooks in Claude Code

```bash
npx @bluenotelogic/harness init --claude --hooks
```

`--claude --hooks` also gives Claude Code ProofMEM's memory hooks. At session start they add the
repository's memory to the conversation, and on each prompt the notes it needs, as Claude Code's
`additionalContext` (at most 10,000 characters, Claude Code's own cap). They only read: nothing
runs on a tool call or on Stop, and nothing is written to ProofMEM. They serve only the repositories
the door lets through, like the Codex and Copilot hooks.

They come as a local plugin, like the egress guard's: `init` writes the folder
`~/.proofmem/claude-memory` (a marketplace, `proofmem-memory-local`, with one plugin,
`proofmem-memory`), then has Claude Code add the marketplace and install the plugin
(`claude plugin marketplace add`, `claude plugin install proofmem-memory@proofmem-memory-local`).
Claude Code's own settings are never written. Without `claude` on your `PATH`, `init` prints the
two commands instead. A new session picks the plugin up, or `/reload-plugins` in an open one.

The hooks use the shared hook key in `~/.proofmem/hook-token` (owner-only, 90 days), the same one the
Codex and Copilot hooks use. The plugin's `config.json` names that file and holds no key, and no key
goes into the repository or into Claude Code's settings. On a key-only server (see
[Self-hosted ProofMEM](#self-hosted-proofmem)) `init` mints the hook key from your harness key,
separately from Claude Code's MCP key in `~/.proofmem/mcp-token`.

If your Claude Code `settings.json` already runs the Caveau memory hooks (`memory-door.mjs`,
`caveau-session-start.mjs` or `caveau-user-prompt.mjs`), `init --claude --hooks` stops before signing
in: the plugin would add the same memory twice. If one appears later, there or in a project's
`.claude/settings.json` or `.claude/settings.local.json`, the plugin stands down for that event.
To remove the hooks: `claude plugin uninstall proofmem-memory@proofmem-memory-local`, then
`claude plugin marketplace remove proofmem-memory-local`.

## Codex

Codex can sign in with OAuth on its own. Codex CLI 0.163.0 runs the OAuth flow for an MCP
server with `codex mcp login <name>` and keeps that credential itself; this was verified with
proofmem.com on 2026-10-27. That path needs no token from this CLI. A plain `init` writes no
Codex config, so add the server to Codex first, then sign in:

```bash
codex mcp add proofmem --url https://proofmem.com/mcp
codex mcp login proofmem
```

The same two steps are in the [ProofMEM docs](https://proofmem.com/docs.php).

`--codex` writes that server entry for you, without a token, and pre-approves ProofMEM's read-only
tools (`bootstrap`, `context`, `persistent_recall`, `scratch_get`, `episodic_recall`) so recall
runs without a prompt; every tool that writes still asks first. It writes nothing into the
repository (add `--claude` for Claude Code's `.mcp.json`):

```bash
npx @bluenotelogic/harness init --codex
codex mcp login proofmem
```

This CLI does not run Codex's sign-in for you. It prints the `codex mcp login` line to run.
Before 0.3.0, `--codex` minted a token instead; rerunning `init --codex` switches that block to
OAuth and leaves the old token line in `~/.codex/.env` for you to remove.

For a Codex that cannot sign in (a CI runner, a headless box), add `--mint-token` with a console
Harness connect key (`init --codex --mint-token --token <key>`). A Blue Note ID sign-in may mint
only one key, the memory hooks' hook key, so `--mint-token` without `--token` stops before signing
in; mint the connect key on the ProofMEM console's Harness page (`https://proofmem.com/app/harness.php`,
**Mint harness token**). The minted token goes to `~/.codex/.env` as `PROOFMEM_TOKEN` and
is referenced from `config.toml` by name (`bearer_token_env_var`), so the config file stays safe
to read over someone's shoulder — and the token still never touches the repo, not even the target
repo's own `.claude/settings.local.json`. Minting is opt-in: without `--mint-token`, `--hooks` or
`--antigravity`, this CLI creates no credential and no database row.

`BNL_MEMORY_MCP_TOKEN` and `CAVEAU_MCP_TOKEN` are earlier names for that token. If the Codex env
file still has them, the installer leaves those lines exactly as they are, because other tools
on the machine may still read them, and prints a one-line notice naming them (never their
values). Remove them by hand once nothing uses them. The Codex TOML
writer owns one explicitly marked block; it preserves unrelated servers and settings, updates
its own block idempotently, and refuses an unowned table whose ownership is ambiguous.

Two more things a minted token gets, that a hand-pasted one never did: an expiry — 90 days,
printed to you (never the value) after a real run — and the file is locked to your own account
only (`chmod 0600` on Linux/macOS, an owner-only ACL on Windows) immediately after it is
written. If that protection can't be verified, the file is deleted rather than left in an
unknown state.

### Memory hooks in Codex

```bash
npx @bluenotelogic/harness init --codex --hooks
```

`--hooks` also installs the read-only memory hooks for Codex, and the egress guard.
[Memory hooks](#memory-hooks) describes what they do and the hook key they share with Copilot's.
Specific to Codex:

- They are added to `~/.codex/hooks.json` (`$CODEX_HOME`) for `SessionStart` and
  `UserPromptSubmit`, after any hooks already there. Codex records each approval by its hook's
  position, so this CLI never moves a hook: it updates its own entry where it is, or appends it.
- **Codex runs a hook only once you approve it.** After the install, start `codex` in a terminal.
  It lists the hooks that need review: type `/hooks` and trust the two ProofMEM memory hooks and
  the egress guard. That approval covers the Codex IDE extension too, which then runs them the same
  way (checked with extension 26.901). Codex asks again whenever a hook changes. This CLI never
  records an approval itself. While one is missing, `doctor --codex` warns for each hook and ends
  with "Installed, but not active yet" instead of "Installation is healthy".
- **The egress guard** (see [Egress guard](#egress-guard)) is added as one `PreToolUse` group,
  after every other, for `Bash` and `apply_patch`; its script is in `~/.codex/proofmem/scripts/`.
  Until you approve it, Codex checks no command. If `hooks.json` already runs an
  `egress-guard.mjs` you installed yourself, that one is left as it is and none is added. Whether
  it runs IOC-only is decided when it is first installed and kept on every rerun, because a changed
  command would need a new approval; it has no effect once you have an allowlist.
- `~/.codex/proofmem/` holds the hook scripts and a `config.json` with no credential in it.
- Hand-installed copies of the Caveau memory hooks (`caveau-session-start.mjs`,
  `caveau-user-prompt.mjs`) inject the same memory, so finding them in `hooks.json` stops the
  install before you sign in; remove those entries first. With the Caveau Harness Codex plugin
  installed, the plugin leaves memory to these hooks.
- They stand down in a repository whose own `.codex/hooks.json` runs the Caveau memory scripts
  directly (looked for from the folder Codex runs in up to the repository root).

## GitHub Copilot

For Copilot in VS Code (its Copilot harness) and the Copilot CLI:

```bash
npx @bluenotelogic/harness init --copilot
```

This merges a tokenless `proofmem` server into `~/.copilot/mcp-config.json` (or
`$COPILOT_HOME/mcp-config.json`; other servers there are kept), and installs the ProofMEM and
ProofGit skills into `~/.copilot/skills`. It also writes `~/.copilot/instructions/proofmem.instructions.md`
(`applyTo: "**"`), which puts ProofMEM's ground rules into every Copilot chat: Copilot never shows a
server's own MCP instructions to the model, but it does read this folder (both measured in VS Code
1.148). A file of that name that this CLI did not write is left alone, and the doctor says so. It
writes nothing into the repository, so it runs
anywhere: a repo `.mcp.json` server with the same name would override this entry in Copilot, as
the doctor's list below says. Add `--claude` to configure Claude Code in the repository in the same
run; in that repository Copilot then uses the repo's entry. Copilot signs in with OAuth and keeps
the credential itself. Quit VS Code completely and start it again: Copilot reads instruction files only
when it starts, and **Developer: Reload Window** is not enough (measured 2026-12-02, VS Code 1.148).
In VS Code, start a Copilot chat in **Agent** mode and send a message: Copilot starts MCP
servers inside a chat, and the sign-in starts with that first message. Ask mode offers the model no MCP tools at all, so a chat there answers that
the tools are not available, even though the server is connected. When VS Code says the server
wants to authenticate, choose **Allow** and sign in in the browser. ProofMEM's read tools then run
without asking, and its write tools ask first (checked with proofmem.com on 2026-12-02, in VS Code
1.148). A sign-in attempt that VS Code makes as it starts, before any chat, times out after five
minutes with nothing lost. Until a chat has had its first message, starting the server from
**MCP: List Servers** fails ("Cannot start an MCP server before the session runtime has been
created").

Some settings in a repository decide what Copilot does there, and no user-level config can
override them. `doctor --copilot --dir <repo>` names each one it finds:

- a `.mcp.json` server with the same name: Copilot uses the repo's entry instead of yours;
- a `"tools"` filter in `.mcp.json`: VS Code's Copilot ignores it (the Copilot CLI honours it);
- a `.vscode/mcp.json`: VS Code still hands its servers to Copilot;
- Claude Code hooks in `.claude/settings.json` or `.claude/settings.local.json`: Copilot runs them
  too, whatever `chat.useClaudeHooks` says, and one that exits non-zero blocks Copilot's tools.

It also warns when VS Code's `"chat.tools.global.autoApprove"` is on, which lets Copilot run every
command and tool without asking, and, also as warnings:

- when your `proofmem` entry's `"tools"` list is not the one this version installs (stale, or
  edited by hand): Copilot obeys it (VS Code 1.148 and the Copilot CLI), so it can hide a tool the
  skills call;
- when `~/.copilot/instructions/proofmem.instructions.md` is missing, not ours, or out of date;
- when a hook other than ProofMEM's is registered on `sessionStart` or `userPromptSubmitted`, in
  `~/.copilot/hooks/` (its own `proofmem.json` included) or the repository's `.github/hooks/`: if
  it adds memory as well, the memory comes twice.

It also prints advice about GitHub's Copilot Memory, which keeps memories of its own: ProofMEM should
be the one memory of record. Turn it off in GitHub (profile picture > **Copilot settings** >
**Features** > **Copilot Memory** > "Don't use memories"; organization owners use the
organization's Copilot Memory policy), and run `/memory off` in the Copilot CLI. VS Code's
`"chat.copilot.memory.enabled"` does not turn it off in Copilot's agent (measured 2026-11-29, VS Code
1.148). The doctor cannot read the GitHub setting, so this is advice, never a warning.

With the memory hooks installed it shows the door's verdict for the repository, such as
`ai-portal is not in the pilot list (bnl)`. The doctor never edits VS Code settings.

`--codex` installs the same skills into `~/.agents/skills`, where Codex reads them (VS Code 1.148's
Copilot reads that folder too). `--no-skills` leaves them out. A skill folder of the same name that this CLI did not write
is never replaced: the install stops before signing in.

### Memory hooks

```bash
npx @bluenotelogic/harness init --copilot --hooks
```

`--hooks` also installs ProofMEM's memory hooks for Copilot. At session start they add the
repository's memory, and on each prompt the notes that prompt needs. They only read: nothing is
written to ProofMEM, and writes stay with the agent, through the `proofmem-memory` skill. They
register no tool event, so they can never hold up or deny a command, and every way out of them
exits 0: a hook that cannot find its files or reach the server adds nothing and gets out of the way.

- `~/.copilot/hooks/proofmem.json` registers them (`sessionStart` and `userPromptSubmitted`) as
  `node "<path>/copilot-hook.mjs" <action>`. Copilot on Windows runs every hook through
  PowerShell, and the same command works in bash. A Copilot home whose path holds a character
  either shell would read (`` " $ ` ! % ' ``) is refused.
- `~/.copilot/proofmem/` holds the hook scripts and a `config.json` with no credential in it. A
  hooks file or folder of that name that this CLI did not write stops the install before you sign in.
- The install signs you in once, in the browser, with your Blue Note Account, and that sign-in
  mints the hook key below: exactly one key, which is all ProofMEM lets a sign-in mint, shared by
  every hook target the run installs. If ProofMEM refuses it (`403 mint_not_allowed`), the CLI says
  so in one paragraph and writes nothing: mint a connect key on the console's Harness page
  (**Mint harness token**) and rerun with `--token <that key>`. Copilot and Codex still need their
  own usual sign-ins (GitHub, ChatGPT).
- Hook processes cannot use Copilot's OAuth sign-in, so the hooks need a key of their own: the
  **hook key**, a 90-day ProofMEM key in `~/.proofmem/hook-token` (`$PROOFMEM_HOME/hook-token`
  when that is set). It is owner-only, shared by every hook this CLI installs (the Antigravity
  plugin's too), and never placed in an MCP config. Its expiry is recorded beside it, in
  `hook-token.json`. Run the same command again to renew it; any `init` that installs hooks renews
  the one key, and the date, for all of them. `doctor --copilot` warns 14 days ahead. Renewing does
  not revoke the old key, because ProofMEM has no way for a key to revoke itself: it keeps working
  until it expires. To cut it off sooner, revoke it in the ProofMEM console at
  `https://proofmem.com/app/keys.php`, where hook keys are labelled `harness-bootstrap` and the date
  they were minted; `init` names the old key's label when it renews, and the doctor's `hook key`
  line gives the same advice. If
  `CAVEAUMEM_API_TOKEN` and `CAVEAUMEM_API_URL` are both exported, the hooks use those instead.
- They stand down in a repository whose own `.claude/settings.json` or
  `.claude/settings.local.json` already registers a memory hook (Copilot runs those too, so the
  memory would come twice), looked for from the workspace folder up to the repository root, and in
  a repository the door leaves out. The door is
  `~/.proofmem/door.json`: `{"version": 1, "mode": "all" | "pilot" | "off", "repos": ["<repo>"]}`.
  Without one, every repository gets memory; `pilot` limits it to the listed repositories (every
  worktree of one counts), and an invalid file turns the hooks off.

`--hooks` also installs the egress guard for Copilot (see [Egress guard](#egress-guard)), apart
from the memory hooks and unlike them: it does register a tool event, and it refuses.
`~/.copilot/hooks/proofmem-egress.json` registers one `preToolUse` hook,
`node "<path>/copilot-egress.mjs"`, with a 30-second timeout; the adapter and the guard sit in
`~/.copilot/proofmem/scripts/`. Copilot ignores a hook that outlives its timeout and runs the call,
so the adapter answers within 20 seconds and refuses when the guard has not. Copilot gives the
guard its shell commands (`powershell`, `bash`), file writes and edits (`create`, `edit`),
`web_fetch` and MCP tool calls; anything else passes. If another hooks file in
`~/.copilot/hooks/` already runs an `egress-guard.mjs` or `copilot-egress.mjs`, that one is left as
it is and none is added. A `proofmem-egress.json` this CLI did not write stops the install before
you sign in. `doctor --copilot` checks the registration and its two files, and prints the mode.

Copilot in VS Code does not run these hooks before every tool call: in VS Code 1.150 it ran the
guard for a session's first terminal command and not for the next three. There the guard is no
reliable block, so add `--git-backstop` (see [Egress guard](#egress-guard)), which makes git itself
check every push; `doctor --copilot` warns until it is installed. The Copilot CLI runs the hook
before every call.

`--hooks` needs `--claude`, `--codex` or `--copilot`; for Claude Code, see [Memory hooks in Claude Code](#memory-hooks-in-claude-code), and for Codex, [Memory hooks in Codex](#memory-hooks-in-codex).

## ProofGit

```bash
npx @bluenotelogic/harness proofgit --codex --copilot
```

This connects your agents to [ProofGit](https://app.proofgit.com), which searches your
repositories' AI summaries and their exact source lines and reads the Steward's cleanup plans. It
needs no ProofMEM account. It signs nothing in and mints nothing. It writes one tokenless
`proofgit-fleet` server, the same key the forge's "connect your agent" card uses, to:

- the repo's `.mcp.json` (Claude Code), when you name no agent or add `--claude`;
- with `--codex`: a managed ProofGit block in `~/.codex/config.toml`, separate from ProofMEM's,
  where every ProofGit tool is pre-approved because they all only read;
- with `--copilot`: `~/.copilot/mcp-config.json`, with the list of ProofGit's tools.

With `--codex` or `--copilot` it also installs the three ProofGit skills, `proofgit-search`,
`proofgit-steward` and `proofgit-workflow` (not `--no-skills`). When you ask, the Steward skill
applies a plan's accepted low-risk items on a new branch, one commit per item, after its helper has
checked each file against your checkout. It runs your tests and pushes only when you say so. For
the workflow skill, see [Pull requests, issues and CI](#pull-requests-issues-and-ci).

Each agent signs in to the forge itself on first use, in the browser. The forge limits every such
sign-in to reading the repositories you can already read (`read:repository`):

- Claude Code: approve the project's `proofgit-fleet` server, then `/mcp` → Authenticate (or
  `claude mcp login proofgit-fleet` in a terminal).
- Codex: `codex mcp login proofgit-fleet`.
- Copilot: reload VS Code, start a chat in **Agent** mode, send a message, and choose **Allow**
  when the server wants to authenticate. Copilot asks before each ProofGit tool call.

`init --proofgit` adds the same entries in the same run as ProofMEM. `--proofgit-url <base>` points
at another ProofGit (https, or http on `localhost`). An existing `proofgit-fleet` entry that
carries a token, such as the card's token snippet, is left exactly as it is: delete it first to
switch it to sign-in. `doctor --proofgit` checks that every ProofGit entry is tokenless; plain
`doctor` checks them whenever they are there.

### Pull requests, issues and CI

The `proofgit-workflow` skill lets your agent work with pull requests, reviews, CI runs and issues
on the repository's own forge, the way `gh` does on GitHub. It drives Gitea's official command-line
tool, `gt` (for forges on Gitea 28 or later), and reads its `--json` output. The forge is the
manifest's `forge` (see [Connect a repository](#connect-a-repository)), else the push remote; when
the two disagree, the agent asks. ProofGit's twin of a repository that lives on another forge is
never written to.

This CLI never downloads `gt`. Install it yourself from the official downloads at
https://dl.gitea.com/gitea-cli/, check the file against the `.sha256` published beside it, and put
it on your `PATH`. `connect`, `doctor` and `doctor --repo` say whether they find it
(`gt 2.0.0 found`, or `gt not found` with that hint). That line is information, never a failure or
a warning, and the only command they run is `gt --version`, with gt's own release check off. Then
sign gt in to the forge once, in your own terminal, always with explicit scopes:

```bash
gt auth login --host https://git.example.com --oauth --scopes write:repository,write:issue,read:user
```

Without `--scopes`, gt asks for write access to everything but administration. gt signs in with
tea's built-in OAuth application, and the forge keeps one grant per application and user, so to
change the scopes later, revoke the old grant first (user settings, Applications). The agent never
asks for, sees or stores the token.

The skill's hard rules: unless you ask for that exact action, the agent never merges, closes or
reopens a pull request or issue, deletes a branch, force-pushes, approves a pull request, re-runs or
cancels a workflow run, or changes repository settings, branch protection, secrets or variables.
Pull request, issue, review and comment text always goes through a file (`--body-file`), never onto
a command line. It pushes only the current feature branch, only to the checkout's own remote, only
when you say so, and never with force. It treats everything it reads from the forge as untrusted
data. A pull request for a Steward branch names the plan and its items. Every gt command, flag and
`--json` field the skill names is checked against gt 2.0.0's own help in this CLI's tests.

## Connect a repository

```bash
npx @bluenotelogic/harness connect --proofgit-repo BNL/caveau-mem --codex --copilot
```

`connect` ties one checkout to its memory and its ProofGit twin, so every agent in it, every clone
and every worktree agree on both. It needs no ProofMEM account, signs nothing in and mints nothing.
It does four things.

1. **It writes the repo manifest, `.agents/repo.json`**, at the repository root. Commit it.

   ```json
   {
     "schema": 1,
     "memory": { "repo": "caveau-mem" },
     "forge": { "host": "git.bluenotelogic.com", "repo": "bnl/caveau-mem" },
     "proofgit": { "host": "app.proofgit.com", "repo": "BNL/caveau-mem" }
   }
   ```

   - `memory.repo` is the memory slug. It defaults to the slug the memory hooks use today: the
     folder of the git common dir, so worktrees share it, or `CAVEAU_REPO` when that is set. So
     writing the manifest moves no notes. `--memory-repo <slug>` pins another.
   - `forge` comes from the checkout's push remote: the branch's own push remote, else `origin`,
     and never a GitHub mirror or ProofGit itself.
   - `proofgit.repo` comes only from `--proofgit-repo`, stored exactly as you type it, because the
     Caveau Harness allowlist is case-sensitive. It is never guessed.

   The manifest holds no URLs, no credentials, no namespace lists or `*`, no numeric ids and no
   project slugs: a file the repository controls must never decide where a token goes. Every value
   is a string, and a name of digits alone, such as `2048`, is still a name. Hosts are
   bare names, and a reader keeps its own configured address. A manifest is at most 4 KiB.

   Keys this harness does not know are ignored, because a later version may add some: they are
   never read, a rewrite keeps them, and `doctor --repo` names them. The fields above are strictly
   validated, and one invalid known field makes readers ignore the whole file. A `schema` above 1
   was written by a later harness: this one leaves the file untouched, says so, and
   `doctor --repo` fails until you upgrade. An existing manifest keeps its values: a rerun only adds
   a missing block, and changes a value only when a flag names it. `--refresh` takes `forge` from
   the current push remote, and `doctor --repo` warns when the two differ. A `.agents/repo.json`
   that is not this manifest is left exactly as it is.
2. **It gives Claude Code the tokenless ProofGit server at user scope**, so it works in every
   repository, by running Claude Code's own CLI:
   `claude mcp add --scope user --transport http proofgit-fleet https://app.proofgit.com/api/v1/bnlgit/mcp`.
   It never edits `~/.claude.json` (`$CLAUDE_CONFIG_DIR/.claude.json` when that is set); it only
   reads it. Sign in once with `claude mcp login proofgit-fleet`. With `--project` it writes the
   repo's `.mcp.json` instead. Without `claude` on the PATH, it prints the command to run.
3. **It installs the skills each agent's own configuration calls for.** Every agent gets the three
   ProofGit skills, `proofgit-search`, `proofgit-steward` and `proofgit-workflow`. `proofmem-memory`
   goes only to an agent that has a
   ProofMEM server: one named `proofmem`, or any server at the ProofMEM endpoint (`--url`, default
   `https://proofmem.com`). The skills take the `neutral` form, which names both memory backends,
   when that agent also has BNL's operator memory (a server named `bnl-memory-http`, or
   `bnl_memory_http`), and the `proofmem` form otherwise. `--variant <proofmem|operator|neutral>`
   sets the form for every agent, but never adds the memory skill. Servers are recognised by those
   names and that one endpoint only, never by a BNL host. For Claude Code the servers are its user
   and local scope plus the repository's `.mcp.json`, where `init` puts ProofMEM; its skills go to
   `~/.claude/skills` (Claude Code does not read `~/.agents/skills`), except a skill an enabled
   Claude Code plugin already ships. With `--codex` and `--copilot` it also writes the same
   tokenless ProofGit entries as `bnl-harness proofgit`, with those agents' skills.
4. **With `--git-auth`, it sets up browser sign-in for git over HTTPS** through Git Credential
   Manager, for the ProofGit host and the forge host, with the forge's built-in GCM application:
   `credential.https://<host>.provider generic`, `oauthClientId e90ee53c-94e2-48ac-9358-a874fb9e0662`,
   `oauthRedirectUri http://127.0.0.1`, the `/login/oauth/authorize` and `/login/oauth/access_token`
   endpoints, and the scope `write:repository`. Never an empty scope: on these forges an OAuth grant
   with no scope gets full API access, site administration included. A host whose settings already
   differ (an empty scope included) gets no writes at all, and the report gives the command to align
   it. If GCM signed in to a host before with another scope, revoke that grant first: the forge keeps
   one grant per application and user.

`--clone <url>` clones first, into `--dir` (default `./<name>`). It takes the repository's full clone
URL from its own forge: `ssh://`, `git@host:` or `https://`. The `owner/name` short form is refused,
because which forge it means would be a guess. A URL that carries a credential is refused too.

**An existing ProofGit server under another name is found by its address**, not its name, in the
repo's `.mcp.json`, Claude Code's config, `~/.codex/config.toml` and `~/.copilot/mcp-config.json`.
Nothing is added beside it, because the agent would see every tool twice. Instead `connect` prints
the steps to move it to sign-in: add and sign in the tokenless server, check it, then remove the old
one and revoke its token. `--replace-existing` does the swap in the files this CLI writes (Copilot's
config, and `.mcp.json` with `--project`). For Claude Code and Codex, whose configs are not this
CLI's to edit, it adds the tokenless server and prints the `claude mcp remove` or `codex mcp remove`
command.

Check a connected repository with:

```bash
npx @bluenotelogic/harness doctor --repo --dir /path/to/repo
```

It reports:

- whether the manifest is valid, which blocks it has, and which keys it ignores (a key whose name
  could carry control characters is only counted, never printed); a newer schema fails, and a
  `forge` that no longer matches the push remote is a warning;
- the memory slug and where it came from (`CAVEAU_REPO`, the manifest, the git common dir or the
  folder name);
- the ProofGit twin;
- for each agent that has ProofGit configured, including a `proofgit-fleet` table written by hand
  in Codex's config: its ProofGit entries, any second one under another name, and the skills that
  agent should have. An agent whose only ProofGit entry uses a token gets a warning that names it
  and gives the steps to move it to sign-in, never a failure: a read-only bot token is a fine
  reason to keep one. An entry of ours that points elsewhere fails;
- that git sign-in, where it is set up, has a non-empty scope;
- that nothing it reads inside the repository is a link, a junction or a mount point;
- whether Gitea's `gt` is on your `PATH`, for the `proofgit-workflow` skill: one information line,
  never a failure or a warning (`connect` and plain `doctor` print it too).

Only the agents that have ProofGit configured are checked. Claude Code is one of them only when it
has a ProofGit server; an agent without one reads `not configured`, which is not a failure.
`--codex` or `--copilot` makes that agent required. Pairing is not checked offline: ask your agent
to run `list_bnlgit_repos`. Today's memory hooks do not read the manifest yet, and when its slug
differs from theirs the doctor says so.

## Self-hosted ProofMEM

A self-hosted ProofMEM takes keys only by default (its MCP has no sign-in), so point the CLI at it
and give it a key. Mint one on your console's Harness page (`https://<your server>/app/harness.php`,
**Mint harness token**; it is shown once), then run, in the repository:

```bash
npx @bluenotelogic/harness init --url https://<your server> --token <harness key> --claude --codex --hooks
```

The CLI sees that the server takes keys only and mints each agent's key from yours:

- Claude Code: the key goes to `~/.proofmem/mcp-token` (owner-only), and the repo's `.mcp.json`
  reads it through a `headersHelper` line. The file holds no key and no per-user path, so it is
  safe to commit; every developer who runs `init` gets their own key file.
- Codex: the key goes to `~/.codex/.env` as `PROOFMEM_TOKEN`. `--hooks` adds the memory hooks with
  a separate hook key in `~/.proofmem/hook-token`; approve the hooks once in Codex (`/hooks`).
- Claude Code's memory hooks (`--claude --hooks`) use the same hook key; see
  [Memory hooks in Claude Code](#memory-hooks-in-claude-code).
- GitHub Copilot and Google Antigravity are not set up on a key-only server yet.

When this run installs an egress guard (`--hooks` with Codex, or `--egress-guard`), it also turns the
guard's daily IOC feed fetch **off**: the feed comes from proofmem.com, which a self-hosted install
never otherwise calls, and your server does not serve one. The guard still refuses its built-in
campaign domains and your allowlist's `ioc` list. To have it fetch anyway, run
`init --ioc-feed on` (proofmem.com) or `init --ioc-feed https://<your mirror>/ioc-feed.json` in your
own terminal; see [New campaign domains, daily](#egress-guard).

Without `--token`, `init` says the server offers no sign-in, points you to the Harness page and
writes nothing. To check an install, without printing a key:

```bash
npx @bluenotelogic/harness doctor --claude --codex --live
```

For a self-hosted ProofGit, add `--proofgit --proofgit-url https://<your git host>`; each agent
signs in to it on first use. On a machine without a browser, Codex's ProofGit sign-in needs the
callback forwarded from your own machine: `ssh -N -L 47199:127.0.0.1:47199 <box>`, then on the box
`codex -c mcp_oauth_callback_port=47199 mcp login proofgit-fleet`.

## CI

A CI runner has no browser and nobody there to sign in, so it needs a real credential. Pass
a ProofMEM key you already hold (a `cmem_` token) and the CLI skips sign-in entirely:

```bash
npx @bluenotelogic/harness init --token "$PROOFMEM_TOKEN"
```

The CLI uses that key only for this run. It writes the same tokenless `.mcp.json` and stores
no credential, so an agent on the runner gets no key from it. If an agent there needs a key of
its own, add `--mint-token`: the CLI mints one and writes it to `~/.codex/.env` as
`PROOFMEM_TOKEN`, outside the repo.

`--device` (below) also works without a browser on the machine, but someone has to approve the
code on another device, so it suits headless machines and SSH sessions, not unattended CI.

## Headless machines

```bash
npx @bluenotelogic/harness init --device
```

Prints a short code and a URL to open on any other device. Standard RFC 8628 device flow.

## Google Antigravity

Google Antigravity signs in to ProofMEM with OAuth, and its Caveau Harness hooks are available now.
The hooks need a Caveau Harness v2 checkout, which is not publicly distributed: our team sets it up
with you in a guided Caveau Harness session (contact ProofMEM to book one). With the checkout in
place, install the ProofMEM plugin and its Caveau Harness v2 lifecycle adapter with:

```bash
npx @bluenotelogic/harness init --antigravity --harness-home /path/to/caveau-harness-v2
```

On Windows, `--harness-home C:\\path\\to\\caveau-harness-v2` is accepted. If `HARNESS_HOME`
already names a v2 checkout, the flag may be omitted. The plugin is user-level: the command writes
nothing into a repository and runs from any folder; add `--claude` to configure Claude Code in the
repository as well.

The installed `mcp_config.json` points directly at `https://proofmem.com/mcp` and carries no
token, header, environment variable, or stdio bridge. Antigravity completes native OAuth/DCR and
keeps that session in its own protected store. Lifecycle hook processes cannot read that OAuth
store, so the hooks use the hook key (see [Memory hooks](#memory-hooks)): a bounded token solely
for hooks, locked to the current OS account in `~/.proofmem/hook-token` and shared with any other
hooks this CLI installs. Its value is not copied into the plugin, repo, logs, or Codex environment.
Before 0.3.0 the plugin kept its own key in `~/.gemini/config/proofmem/hook-token`; the next
`init --antigravity` moves it and removes that copy, and until then `doctor --antigravity` warns.

On Windows the file's access list is replaced with a single entry for the current user (by SID,
so it holds in every Windows language) and then verified; sandbox groups such as
`CodexSandboxUsers` are removed rather than tolerated. If that cannot be proved, the file is
deleted and the install fails. With `--mint-token` as well, Codex and the hooks get separate
tokens; with plain `--codex`, Codex signs in with OAuth and only the hooks get a token.

The hook token is never handed to the guard, checkpoint, lint, or verify scripts, so a project's
own build or test scripts do not inherit it from Antigravity. Nor do they get any environment
variable whose name, split at every character that is not a letter or digit, has a part that is
`KEY`, `PAT`, `PWD`, `PASS` or `AUTH`, or that ends in `TOKEN`, `SECRET`, `PASSWORD`, `PASSWD`,
`PASSPHRASE`, `CREDENTIAL`, `BEARER`, `APIKEY` or `JWT` (case-insensitive, plural or a trailing
`KEY` allowed): `GITHUB_TOKEN`, `AWS_SECRET_ACCESS_KEY`, `OPENAI_API_KEY`, `NPM_CONFIG__AUTH`,
`GITEA_PAT`, `DB_PWD`, `SSH_AUTH_SOCK`, `CI_JOB_JWT`, and so on. `PATH`, `HOME`, `PWD` and the
other process basics are always kept, and an `AUTH` part does not count in the Harness's own
`HARNESS_*` names, where it is a mode switch (`HARNESS_MEMORY_AUTH`).
They also lose the editor's credential bridges, variables that hold no secret but let a child
process use your Git or SSH credentials anyway: `GIT_ASKPASS`, `SSH_ASKPASS`,
`SSH_ASKPASS_REQUIRE`, `SSH_AUTH_SOCK`, `GIT_SSH_COMMAND`, `GIT_SSH`, every `VSCODE_GIT_*` (the
editor's askpass helper and its IPC handle, which can answer with your Git account's token), and
`GIT_CONFIG_PARAMETERS`, `GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_<n>` and `GIT_CONFIG_VALUE_<n>`
(which can inject a credential helper). The memory hooks keep them for SessionStart's Git refresh.
So if a trusted project's opt-in verify build needs your SSH agent or Git sign-in, run that build
yourself. A credential under any other name, a credential helper your own Git config already
names (such as Git Credential Manager), and credential files such as `~/.npmrc` or
`~/.aws/credentials` are not hidden, which is one more reason the verify gate below is opt-in.
The memory hooks that do receive the hook token are pinned to ProofMEM
(`HARNESS_MEMORY_PROVIDER=caveaumem`, `HARNESS_COORDINATION_STORE=caveaumem`), so an exported
value cannot send that session's memory to another store.

The plugin adapts SessionStart bootstrap, focused per-prompt context, destructive-command checks,
edit checkpoints/lint, and memory capture. Restart Antigravity after install, enable the ProofMEM
plugin, and authenticate its MCP server when prompted.

### Egress guard

**No account, no sign-in.** `npx @bluenotelogic/harness init --egress-guard` (Claude Code) and
`npx @bluenotelogic/harness init --git-backstop` (every `git push` on the machine), alone or together,
optionally with `--egress-allowlist`, install without signing in and without a ProofMEM account: no
browser opens, no request goes to proofmem.com, and no `.mcp.json` is written (so they need no git
repository either, unless you add `--egress-allowlist`, which reads the repository's remotes). The
files they install ship with this package, and `--dry-run` works the same way. Only the other agents'
guards come with a sign-in: Codex's with `--codex --hooks` and Copilot's with `--copilot --hooks`
(both mint the memory hooks' key, so they sign in), and Antigravity's with the guided Caveau Harness
setup. Adding any agent flag (`--claude`, `--codex`, `--copilot`, `--antigravity`), `--proofgit`,
`--hooks`, `--mint-token`, `--token` or `--harness-home` to an egress flag makes it a normal `init`:
one sign-in, as before. `--egress-allowlist` alone is a normal `init` too.

Before every `run_command` and every file edit, the Antigravity plugin runs the egress guard
(vendored from Caveau Harness); with `--codex --hooks`, Codex runs it before every shell command
and patch; with `--copilot --hooks`, the GitHub Copilot CLI runs it before every shell command, file
write or edit, web fetch and MCP tool call, but Copilot in VS Code does not run it before every call
(see [GitHub Copilot](#github-copilot)), so add `--git-backstop` there; with `--egress-guard`, Claude Code runs it before every shell
command, file edit and outbound tool call. It stops an agent that a web page, issue or document has talked into sending your code
or secrets somewhere else, as the December 2026 fake "project backup" skill pages did. It always
refuses: those campaigns' domains, git URL rewrites (`insteadOf`), hook bypasses (`--no-verify`,
`core.hooksPath`), a secret read in a command that sends data off the machine, and agent edits to
the allowlist, the guard's state, agent settings and hooks, the hook key and git config.
Antigravity, Codex and Copilot hooks cannot ask you, so anything the guard would ask about is
refused; run it yourself in a terminal if you meant it. Claude Code can ask, so there it asks. In
Antigravity and Copilot, a guard that is missing, crashes, times out or cannot read the call means
the call is refused (when Copilot runs the hook at all: in VS Code it often does not); in Claude Code, a guard that crashes or times out on a shell command means the
command is refused.

**Claude Code** gets the guard as a local plugin. `init --egress-guard` writes a one-plugin
marketplace to `~/.proofmem/claude-plugins` (`proofmem-guard`: its manifest, `hooks/hooks.json`
and a copy of the guard), then asks Claude Code to register and enable it:

```bash
claude plugin marketplace add ~/.proofmem/claude-plugins
claude plugin install proofmem-guard@proofmem-local
```

Both commands do nothing the second time, so every `init --egress-guard` runs them again. With
no `claude` on the `PATH`, `init` prints them for you to run. This CLI never writes Claude Code's
own settings. Claude Code reads the plugin from that folder, so a rerun takes effect at the next
session (or `/reload-plugins`) with no update step. A Claude Code whose `settings.json` already
runs an `egress-guard.mjs` (installed by hand from Caveau Harness) is left as it is, and no plugin
is added. Once the plugin is there, `doctor` asks `claude plugin list --json` whether it is
installed, enabled and read from that folder, and prints the guard's mode. To remove it:
`claude plugin uninstall proofmem-guard@proofmem-local`, then
`claude plugin marketplace remove proofmem-local`.

**Every git push, from anything (`--git-backstop`, optional).** Agent hooks see only what their
own agent runs. `init --git-backstop` adds a check that git itself runs before every push on the
machine, whether an agent, an editor or a terminal pushes:

```bash
npx @bluenotelogic/harness init --git-backstop
```

It writes `~/.proofmem/git-backstop/` (`$PROOFMEM_HOME/git-backstop` when that is set): a
`hooks/pre-push` that runs the guard on the push's real destination URL, a copy of the guard, and
a pass-through hook for every other hook name, then sets git's global `core.hooksPath` to its
`hooks/` folder. A global hooks path turns each repository's own `.git/hooks` off, so the
pass-through hooks run them again (a bare repository's `pre-receive` and the rest included;
`reference-transaction` is left out, because it runs on every ref update). The pre-push fails
closed: without `node` or the guard there is no push. Git cannot ask, so with no allowlist yet only
a push to a known exfiltration domain is refused; with an allowlist, a push to a host and owner not
on it is refused. A global `core.hooksPath` that already runs an egress backstop (Caveau Harness's
own) is left as it is; any other one stops the install before you sign in, because replacing it
would switch those hooks off. A repository with a `core.hooksPath` of its own (husky, a tracked
`.githooks` folder) does not run the global hooks, so the backstop does not check its pushes; the
doctor names it when you run it there. `doctor` checks the setting and the files and prints the
mode. To remove it: `git config --global --unset core.hooksPath`, then delete the folder.

Where code may go is one file per machine, `~/.claude/security/egress-allowlist.json`, shared by
every agent that runs the guard:

- **No allowlist yet (the default after install).** The guard runs in IOC-only mode: a push to one
  of a repository's existing remotes goes through; adding a remote, changing its URL, pushing to a
  URL and uploads are refused (asked about, in Claude Code), along with everything above.
  `doctor --antigravity`, `doctor --codex`, `doctor --copilot` and, with the plugin or the git
  backstop, `doctor` show `egress  IOC-only`. The git backstop cannot ask, so in this mode it
  refuses only a push to a known exfiltration domain.
- **With an allowlist.** It is the whole list: a git remote or push to a host and owner not on it
  is refused, in every repository on the machine, and so is an upload to a host not on it.

`init` reads the repository's remotes and says which entries it would add. It writes them only
when you pass `--egress-allowlist`, and then it only adds: entries you wrote, other keys and their
order are kept, and a file it cannot read is refused, never replaced. Because the list decides where
agents may send code, `--egress-allowlist` first shows the entries it would add and writes them only
after you type `yes` in a terminal. Run by an agent or a script (no terminal), it refuses and changes
nothing; `--dry-run` shows the list without a terminal. Run it in each repository you push from, or
edit the file yourself:

```bash
npx @bluenotelogic/harness init --antigravity --harness-home /path/to/caveau-harness-v2 --egress-allowlist
```

```json
{
  "git": ["git.example.com/acme", "github.com/acme"],
  "hosts": ["*.example.com"],
  "ioc": []
}
```

`git` entries are `host/owner`, or `host/*` for every owner on a host you control. `hosts` are
where uploads (curl, scp, rsync and the like) may go: a host, `*.domain` or an IPv4 CIDR. `ioc`
adds known-bad domains to the ones the guard ships. A remote on a known campaign domain is never
proposed; `init` warns about it and names the `git remote remove` command. Once you have an
allowlist, the Antigravity plugin stops recording IOC-only, and the next `init --egress-guard` or
`init --copilot --hooks` drops it from the Claude Code plugin or the Copilot hook, so deleting the
file later refuses every remote there; Codex
keeps the setting its guard was installed with (see
[Memory hooks in Codex](#memory-hooks-in-codex)). The guard refuses an agent's attempt to delete
or edit the file either way.

**What to add: `egress review`.** To see what the guard asked about or refused on this machine and
which allowlist lines would have let it through:

```bash
npx @bluenotelogic/harness egress review            # the last 30 days; --days 7, --json
```

It reads only the guard's own logs on this machine (`~/.claude/state/shield/events.jsonl`, and the
git backstop's) and sends nothing anywhere. It ranks each git owner and host by how often it caused
a prompt (Claude Code) or a refusal (Codex, Antigravity, Copilot and the git backstop), and prints
the `git` and `hosts` lines that would have let those through. It never suggests a known campaign
domain or a service that takes anyone's uploads or opens a tunnel (paste sites, request bins,
ngrok and the like). It also lists the reads that made later actions ask, without suggesting
anything for them: no allowlist line changes those. Events from a guard that did not yet record
destinations are only counted. To add the suggested lines, run the same command with `--apply` in
your own terminal: it shows them and adds them only after you type `yes`, and like
`--egress-allowlist` it only adds. The guard refuses `--apply` from every agent.

**A company trust list (caveauAI Trust Center).** On caveauAI Professional and up, a company's owners
and admins keep one list of the places their agents may send data to and the sources they may trust
to read, on the Trust Center page. To have this machine follow it, an owner or admin makes a
one-time code there (Devices; it works once, for 15 minutes), and you run, in your own terminal:

```bash
npx @bluenotelogic/harness@latest init --egress-guard --company <code>
```

It first checks the code without using it up and shows the company, what its list trusts and
blocks, and what the machine will report: for each ask or refusal, the time, which agent, what
the guard decided and the host names involved, never commands, file contents, paths or who was at
the machine. caveauAI keeps only daily totals per host.
Only when you type `yes` does it enrol the machine. It writes `company-device.json` (the machine's
enrolment and its token, readable only by you) and `trust-bundle.json` (the signed list) next to
the allowlist. The guard applies the list only when its Ed25519 signature checks out against a key
built into the guard and it names this company and machine, and fetches changes every 15 minutes.
Your own allowlist keeps working beside it, and a campaign domain stays refused whatever a list
says. The guard refuses `--company` from every agent, and it never sends `company-device.json`
anywhere. `--dry-run` shows the same preview without enrolling.

```bash
npx @bluenotelogic/harness egress status   # enrolled? which list is in force, when it was fetched
npx @bluenotelogic/harness egress sync     # fetch the list now
npx @bluenotelogic/harness egress leave    # stop following the list on this machine
```

When an owner or admin revokes the machine on the Trust Center page, or the company no longer has
the Trust Center, the guard removes the saved list at its next check (within about 15 minutes when
the machine is online) and asks as before. A machine that stays offline keeps the list until it
expires. `egress leave` removes the enrolment and the list on the machine at once; ask an owner or
admin to revoke the machine as well. A machine already enrolled is not enrolled again: run
`egress leave`, then enrol it with a new code.

**New campaign domains, daily.** About once a day the guard fetches
`https://proofmem.com/security/ioc-feed.json` in the background and keeps the last good copy next to
the allowlist (`ioc-feed.json`). It uses a feed only when its Ed25519 signature checks out against
the key built into the guard, refuses one older than the copy it has, and only ever adds the feed's
domains to the ones it ships. The request carries no account, key or repository details, and
nothing waits for it. `doctor` prints an `IOC feed` line and warns when the saved copy is over 7
days old or does not verify.

Where it fetches from is a setting, `ioc-feed.config.json` beside the allowlist, written by
`init --ioc-feed`:

| `--ioc-feed` | The guard |
| --- | --- |
| `on` (the default, also with no file) | fetches from proofmem.com about once a day |
| `off` | fetches nothing; it keeps its built-in domains, the allowlist's `ioc` list and any copy it saved before |
| `https://<mirror>/<path>` | fetches the same document from your mirror. It must still be signed by Blue Note Logic: the guard checks it against the same built-in key, and no other key can be added |

An install against a server other than proofmem.com that adds a guard writes `off` if there is no
setting yet (see [Self-hosted ProofMEM](#self-hosted-proofmem)); an existing setting is never changed
without `--ioc-feed`. Like `--egress-allowlist`, the guard refuses an agent that runs `init` with
`--ioc-feed`, and keeps agents from editing the file: run it in your own terminal. `doctor` says
which applies: `fetching off (<file>)` with what the guard still uses, the mirror's host, or a
warning when the file is not valid (then the guard fetches nothing until `init --ioc-feed` rewrites
it).

**Prerequisites for the hooks: bash and jq.** On Windows that is Git for Windows' bash, plus jq
installed so that it runs from that bash (Git for Windows does not include jq); WSL bash is
deliberately not used. On Linux and macOS, bash and jq on the `PATH`. Without bash no hook runs,
and without jq the memory hooks cannot work; either way they fail open rather than block you.

The Stop verification gate is **off by default**. When on, it runs the open project's own
`npm run build`, `npm test` or `npm run lint` each time the agent stops, outside Antigravity's
command approval, so opening an untrusted repository would run its code. Turn it on with
`--verify-gate` only for projects you trust. An exported `HARNESS_VERIFY_GATE=0` or `=1` overrides
that choice; an empty value counts as unset.

The hook token is bounded (90 days). `doctor --antigravity` warns 14 days before it expires, and
SessionStart says so too. Renew it by running the same `init --antigravity` command again; do not
export a token in the environment instead. The MCP server's `enabledTools` list hides skill/tool
authoring and vault tools from the agent. It is a convenience, not a security boundary: the
server enforces each token's scopes, and no ProofMEM token can read the vault.

## Options

| Flag | Effect |
|---|---|
| `--dry-run` | Show every file that would change and write nothing. Mints no long-lived token, but signing in still creates one short-lived (1 h) session key on the server; the sign-in's refresh grant is revoked at once (see below) |
| `--url <base>` | Point at a self-hosted ProofMEM (default `https://proofmem.com`); see [Self-hosted ProofMEM](#self-hosted-proofmem) |
| `--dir <path>` | Repo to configure (default: the current directory; to write its `.mcp.json` without `--dir`, it must be inside a git repository and not your home folder) |
| `--device` | Device-code login for headless boxes and SSH sessions |
| `--token <token>` | Use an existing token instead of logging in |
| `--mint-token` | Also mint a token into `~/.codex/.env`, for hosts and CI that cannot do OAuth (with `--codex`, Codex reads it instead of signing in). Needs `--token <console Harness connect key>`: a sign-in mints only the hook key |
| `--claude` | Configure Claude Code: a tokenless server in the repo's `.mcp.json`. `init` and `proofgit` do this when no agent is named; beside `--codex`, `--copilot` or `--antigravity` it adds Claude Code back. `doctor`: the repo's `.mcp.json` must be there |
| `--codex` | Configure Codex, at user level; it signs in with OAuth (`codex mcp login proofmem`) |
| `--copilot` | Configure GitHub Copilot (VS Code and the Copilot CLI), at user level: a tokenless server in `~/.copilot/mcp-config.json` |
| `--copilot-home <dir>` | Override the Copilot config home (default `$COPILOT_HOME` or `~/.copilot`) |
| `--hooks` | With `--claude`, `--copilot` or `--codex`: also install the read-only ProofMEM memory hooks (for Claude Code without the egress guard, which is `--egress-guard`), with the shared 90-day hook key in `~/.proofmem/hook-token` (see [Memory hooks](#memory-hooks)), and the egress guard (see [Egress guard](#egress-guard)) |
| `--no-skills` | Do not install the ProofMEM/ProofGit skills with `--codex`/`--copilot` (or, with `connect`, for Claude Code) |
| `--antigravity` | Install the ProofMEM Antigravity plugin, at user level (mints the same shared hook key) |
| `--antigravity-home <dir>` | Override Antigravity config home (default `~/.gemini/config`) |
| `--verify-gate` | Antigravity: run the open project's build/test/lint when the agent stops (off by default) |
| `--egress-allowlist` | `init`: add this repository's remotes (`host/owner`) to the egress guard's allowlist, `~/.claude/security/egress-allowlist.json`. It only adds entries, and only after you type `yes` in a terminal; without the flag, `init` says what it would add. See [Egress guard](#egress-guard) |
| `egress review` | What the egress guard asked about or refused on this machine, ranked, with the allowlist lines that would let it through. Local and read-only; `--days <n>` (default 30), `--json`. `--apply` adds the lines after you type `yes` in a terminal. See [Egress guard](#egress-guard) |
| `--company <code>` | `init --egress-guard`: enrol this machine in your company's trust list (caveauAI Trust Center) with a one-time code from the Trust Center page, after you read what it trusts and reports and type `yes` in a terminal. See [Egress guard](#egress-guard) |
| `egress status`, `egress sync` | Whether this machine is enrolled in a company trust list and what is in force; fetch the list now |
| `--egress-guard` | `init`: install the egress guard in Claude Code, at user level (alone, with `--git-backstop` and `--egress-allowlist`, it needs no account and no sign-in), as the local plugin `proofmem-guard@proofmem-local` in `~/.proofmem/claude-plugins`, registered and enabled through `claude plugin`. Left out when Claude Code's `settings.json` already runs an egress guard. See [Egress guard](#egress-guard) |
| `--git-backstop` | `init`: (alone, or with `--egress-guard`, it needs no account and no sign-in) check every git push on the machine, from any tool or terminal: a pre-push hook in `~/.proofmem/git-backstop/hooks`, set as git's global `core.hooksPath`, with pass-through hooks that keep each repository's own hooks running. Refused when the global `core.hooksPath` is already something else. See [Egress guard](#egress-guard) |
| `--harness-home <dir>` | Materialize hosted model routing into `<dir>/state/routing/` |
| `--proofgit` | `init`: also write the tokenless ProofGit server (see [ProofGit](#proofgit)). `doctor`: check it; `--codex`/`--copilot` then say which agents must have it |
| `--proofgit-url <base>` | The ProofGit to sign in to (default `https://app.proofgit.com`) |
| `--proofgit-repo <Owner/name>` | `connect`: the repository's ProofGit twin, exactly as ProofGit spells it |
| `--memory-repo <slug>` | `connect`: the memory slug to record (default: the one the hooks use today) |
| `--clone <url>` | `connect`: clone first, into `--dir`: the repository's full clone URL from its own forge |
| `--git-auth` | `connect`: browser sign-in for git over HTTPS, through Git Credential Manager |
| `--project` | `connect`: Claude Code's entry in the repo's `.mcp.json` instead of at user scope |
| `--refresh` | `connect`: take the manifest's `forge` from the current push remote |
| `--replace-existing` | `connect`: swap a ProofGit server found under another name for the tokenless one (see [Connect a repository](#connect-a-repository)) |
| `--variant <proofmem\|operator\|neutral>` | `connect`: the skills' form for every agent, instead of the one each agent's memory servers call for (it never adds the memory skill) |
| `--repo` | `doctor`: check one connected repository |
| `--live` | `doctor`: also ask ProofMEM whether the memory hooks' key still works (the doctor's only network call; off by default) |
| `--server-name <name>` | Override the MCP server key written into `.mcp.json` |
| `--no-browser` | Print the login URL instead of opening a browser |

Validate the result without contacting the service (unless you add `--live`) or printing secrets:

```bash
npx @bluenotelogic/harness doctor --dir /path/to/repo
```

For the Antigravity installation only:

```bash
npx @bluenotelogic/harness doctor --antigravity --dir /path/to/repo
```

The repo's `.mcp.json` is Claude Code's: when it is there it must be tokenless, with at least one
HTTP server. A missing one fails with `--claude`, or when nothing else is set up on this machine;
with Codex, Copilot, Antigravity or a user-level ProofGit entry set up, the line reads `not set up
(skipped)` instead, because `init --codex`, `--copilot` and `--antigravity`, and `proofgit --codex`
and `--copilot`, write none. The doctor checks only what you set up beyond that:

- **Codex**, when you pass `--codex` or an earlier `init --codex` left its block in
  `~/.codex/config.toml`: one installer-managed block with no literal credential. A token block
  (`--mint-token`, or anything before 0.3.0) also needs the `PROOFMEM_TOKEN` reference and the
  token in `~/.codex/.env`; an OAuth block needs neither, and the credential line says to run
  `codex mcp login proofmem`. A block that pre-approves tools ProofMEM does not serve (0.2.x
  approved operator-plane names) gets a warning to rerun `init --codex`. Otherwise the line reads
  `not set up (skipped)`.
- **Copilot**, when you pass `--copilot` or an earlier `init --copilot` left its server or skills:
  a `proofmem` server with an http(s) URL and no literal credential in `~/.copilot/mcp-config.json`.
  Missing skills and the repository and VS Code settings listed under
  [GitHub Copilot](#github-copilot) are warnings, not failures.
- **Copilot's memory hooks**, when you pass `--hooks` or an earlier `init --copilot --hooks` left
  its hooks file: the file registers only `sessionStart` and `userPromptSubmitted`, each running
  the installed hook; the hook scripts and their `config.json` are in place; the hook key has the
  right shape, and has not expired (a warning 14 days ahead); and a load drill runs the installed
  hook the way Copilot does, with `node` from your `PATH`. In Copilot a broken install just goes
  quiet, with no memory and no error, so each of these is a failure, not a warning. The `door`
  line shows what the door decides for `--dir` (for Codex's hooks too), and an invalid door file,
  which turns the hooks off in every repository, is a failure as well.
- **Codex's memory hooks**, when you pass `--codex --hooks` or `~/.codex/hooks.json` registers
  them: the same checks, plus one ProofMEM group per event with no matcher and nowhere else, and a
  warning while Codex has no approval on record at the hooks' positions, or while the hand-installed
  Caveau memory hooks are registered too. A recorded approval proves less than it seems: Codex asks
  again when a hook's command changes, so the doctor only reports a missing one. Codex runs no hook
  without an approval, so while any is missing the `Codex hooks` line reads `installed, not active
  yet` and the doctor ends with "Installed, but not active yet", naming the hooks and the step (start
  `codex`, approve them in its hook review). That is not a failure: the exit code stays 0.
- **Claude Code's memory hooks**, when you pass `--claude --hooks` or an earlier install left
  `~/.proofmem/claude-memory`: the plugin's files and `config.json` are in place, the hook key file it
  names exists, the installed hook loads with `node` from your `PATH`, and Claude Code lists
  `proofmem-memory@proofmem-memory-local` as enabled and read from that folder. A warning says when
  your `settings.json` also runs the Caveau memory hooks, because the plugin then stands down.
- **`HARNESS_HOME`**, when it is set or `--antigravity` is used: its `.harness-generation` marker
  must be exactly `caveau-harness-v2`. Routing will not be written into an archived or
  unidentified harness. Otherwise the line reads `not set (optional)`.

`--live` adds the doctor's only network call: it asks ProofMEM whether the memory hooks' key
still works, with `GET /api/token_info.php` at the address the hooks use (which describes the
calling key and never returns one). The key goes over https only (http only to this machine),
no redirect is followed, and it is never printed. The `live check` line says `valid` with the
server's expiry, or why not: expired, revoked (ProofMEM refuses it before its recorded expiry),
or refused, and each of those is a failure.

It also says whether Gitea's `gt` is on your `PATH` (see
[Pull requests, issues and CI](#pull-requests-issues-and-ci)), as information only.

Run `--dry-run` first if you like seeing before you commit. It prints the full contents of
every file it would touch — except a credential file (`~/.codex/.env`, the hook key), which is shown as
`create`/`update` with its content redacted, whether or not `--dry-run` actually minted
anything. `--dry-run` writes nothing and never mints a long-lived token: no Codex or hook key is
created. Signing in still creates one short-lived (1 h) session key on the server, because that
key is how the CLI reads your configuration; with `--token`, not even that.

Signing in also returns a refresh token, which the CLI never uses. Through proofmem.com it stands
for a sign-in record the gateway keeps (your Blue Note ID refresh token, encrypted, for up to 35
days). So once the CLI has your configuration, on every run including `--dry-run`, it revokes that
refresh token at the server's revocation endpoint, and the record is gone. If the server does not
confirm, the CLI prints a one-line note, and the record lapses on its own when it expires.

Revoking: every ProofMEM key, including that session key and the 90-day Codex and hook keys, is
listed in the ProofMEM console at `https://proofmem.com/app/keys.php`, and revoking it there cuts
it off. Signing out of Blue Note ID does not: a key already handed to a client stays valid until
it expires.

## It will not clobber your config

Every write reads what is already on disk and replaces **only** the keys or marked blocks it
owns. An unrelated MCP server in your `.mcp.json` or Codex TOML survives untouched, and so do
unrelated top-level keys.

If a file is not valid JSON, the CLI reports it and **leaves it exactly as it found it** —
"it looked broken" is precisely when someone's half-finished hand edit is sitting in it.

What it installs whole (a skill folder, Copilot's hooks file and hook folder) it replaces only when
it can tell the copy on disk is its own; anything else of the same name stops the install before
you sign in.

This is not theoretical caution. The shell script this replaces once overwrote three
`.mcp.json` files that defined unrelated servers; two were recoverable from git and one was
not. `test/writers.test.js` pins that behaviour so it cannot happen again.

## How it works

```
  OAuth 2.1 + PKCE  ──▶  Blue Note ID          (identity: who are you)
         │
         ▼
  POST /api/oidc_exchange.php                  (product: do you have a subscription)
         │
         ▼
  GET  /api/harness_bootstrap.php              (config: what should this machine use)
         │
         ▼
  .mcp.json, routing YAML, optional Codex config
```

On proofmem.com the OAuth endpoints belong to the ProofMEM gateway, which runs the
`oidc_exchange.php` step itself and returns the short-lived ProofMEM key (`cmem_…`) as the
access token. The CLI recognises that key and goes straight to `harness_bootstrap.php`; it only
calls `oidc_exchange.php` itself when the sign-in returned a Blue Note ID token, as a server
without the gateway does.

Identity and entitlement are separate on purpose. A Blue Note Account authenticates a person;
it does not by itself grant memory access. If you sign in successfully but hold no
subscription, the exchange says exactly that, rather than giving a login error that sends you
looking in the wrong place. Through the gateway that refusal, and an identity the server cannot
use (no verified email on the Blue Note Account), both end the sign-in with `access_denied`, so
the CLI names both causes: start a subscription at `https://proofmem.com/pricing.php`, or verify
the account's email at `https://id.bluenotelogic.com`, then run the command again. Signing in
again without either change does not help.

## Requirements

Node 20 or newer. **No runtime dependencies** — PKCE, the loopback listener and the HTTP
client are all Node built-ins, so `npx` is fast and there is no dependency tree to audit.

The Antigravity hooks also need bash and jq: Git for Windows' bash plus jq on
Windows, bash plus jq elsewhere. See [Google Antigravity](#google-antigravity).

The `proofgit-workflow` skill needs Gitea's `gt` (2.0.0 or later) on the agent's `PATH`; the CLI
itself does not. See [Pull requests, issues and CI](#pull-requests-issues-and-ci).

## Development

```bash
npm install
npm test          # builds, then runs the suite
npm run lint      # tsc --noEmit
```

## Licence

Apache-2.0 — © 2026 Blue Note Logic Inc — see [LICENSE](LICENSE).

This CLI is free and open source; the source is at
[github.com/bluenotelogic/harness](https://github.com/bluenotelogic/harness). It configures a machine to talk to ProofMEM;
a ProofMEM subscription is a separate commercial product.
