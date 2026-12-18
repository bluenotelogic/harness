# Changelog

Notable changes to `@bluenotelogic/harness`. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/). While the version is 0.x, a minor
release may contain breaking changes; they are listed first.

## [Unreleased]

## [0.7.0] - 2026-12-18

### Added
- **`egress leave`: stop following a company trust list on this machine.** It removes the enrolment,
  the saved list and their bookkeeping files, and the guard asks as before. It only removes trust,
  so agents may run it. Ask an owner or admin to revoke the machine on the Trust Center page as
  well. A machine that is already enrolled now tells you to run it before enrolling again.

- **Memory hooks for Claude Code: `init --claude --hooks`.** SessionStart and UserPromptSubmit hooks
  add the repository's ProofMEM memory and each prompt's notes as `additionalContext`, read-only and
  within Claude Code's 10,000-character cap. They come as a local plugin (`proofmem-memory` in its own
  `proofmem-memory-local` marketplace under `~/.proofmem/claude-memory`), which Claude Code installs
  itself, as it does the egress guard's. They use the shared hook key in `~/.proofmem/hook-token`, also
  on a key-only server; no key is written into the plugin, the repository or Claude Code's settings.
  `init` refuses them over hand-installed Caveau memory hooks in Claude Code's `settings.json`, and
  they stand down when such a hook appears later there or in the project's `.claude` settings.
  `doctor` checks the files, the key file, the hook's load and the plugin's state in Claude Code.
- **`init --ioc-feed on|off|<https URL>`: where the egress guard fetches its IOC feed.** The choice
  goes to `~/.claude/security/ioc-feed.config.json`, which the guard reads (re-vendored from
  bnl/caveau-harness 3a85a90, PR #55). `off` fetches nothing and keeps the built-in domains, the
  allowlist's `ioc` list and the last good copy; a mirror's feed must still verify against the key
  built into the guard. `--ioc-feed` alone needs no sign-in, and the guard refuses it from agents, as
  it does `--egress-allowlist`.

### Changed
- **A revoked machine drops its company list at once** (egress guard re-vendored from
  bnl/caveau-harness).
  - When the Trust Center says an admin took the machine off, or the company no longer has the Trust
    Center, the guard removes the saved list at its next check (within about 15 minutes when online),
    not when the list expires.
  - `egress status` and `egress sync` say which of the two happened.
  - Any other failure, such as an outage, keeps the list until it expires.
- **What a machine reports is now described accurately.** The enrolment preview, `egress status`, the
  help and this README said "daily counts". In fact the guard sends a record for each ask or refusal
  (time, agent, decision, host names), and caveauAI keeps daily totals. It never sent commands, text
  or paths, and it still does not.
- `--hooks` with `--claude` now installs the Claude Code memory hooks too: a run such as
  `init --claude --codex --hooks` adds them beside the Codex hooks.
- **A self-hosted install no longer fetches the IOC feed from proofmem.com unless asked.** An `init`
  against a server other than proofmem.com that installs an egress guard writes `off` when there is
  no setting yet. Hosted installs are unchanged, and an existing setting is never changed without
  `--ioc-feed`. `doctor`'s `IOC feed` line says when fetching is off and what the guard still uses,
  names a mirror's host, and warns when the setting file is not valid.

### Fixed
- **`doctor` no longer says "Installation is healthy" while Codex runs none of the hooks.** Codex runs a
  hook only after a person approves it in its hook review. While the ProofMEM memory hooks or the egress
  guard have no approval on record, the `Codex hooks` line reads `installed, not active yet: <n> waiting
  for approval in Codex`, and the doctor ends with "Installed, but not active yet", naming those hooks,
  what stays off (memory, the guard) and the step: start `codex`, approve them, run `doctor` again. The
  exit code stays 0: nothing needs a rerun.

## [0.6.0] - 2026-12-18

### Added
- **A company trust list: `init --egress-guard --company <code>`.** On caveauAI Professional and up, a
  company keeps one list of where its agents may send data and which sources they may trust, on the
  Trust Center page. An owner or admin makes a one-time code there; a person runs the command in their
  own terminal. It checks the code without spending it, shows the company, what the list trusts and
  blocks and what the machine reports (daily counts, no text), and enrols only after they type `yes`.
  It writes `company-device.json` (owner-only) and the signed `trust-bundle.json` beside the egress
  allowlist; the guard applies the list only when its signature checks out. It refuses a machine that is
  already enrolled. `egress status` says what is in force; `egress sync` fetches the list now.

### Changed
- **The egress guard applies an enrolled machine's company trust list** (re-vendored from
  bnl/caveau-harness): it merges the signed list, stops a clean read from a company source from making
  later actions ask, refreshes the list every 15 minutes, and, when the company has reporting on, sends
  daily-count events (structured fields only). The guard trusts only bundles signed with the caveauAI
  Trust Center key `caveauai-trust-0897ba566f1ed460`.

## [0.5.8] - 2026-12-16

### Added
- **`egress review`: what to add to the egress allowlist.** `npx @bluenotelogic/harness egress review`
  reads the egress guard's logs on this machine (the agents' and the git backstop's), ranks each git
  owner and host by the prompts and refusals it caused in the last 30 days (`--days`, `--json`), and
  prints the allowlist lines that would have let them through. Local and read-only: it sends nothing.
  It never suggests a known campaign domain or a paste, request-bin or tunnel service, and it lists the
  reads behind taint prompts without suggesting anything for them. `--apply` adds the lines after a
  person types `yes` in an interactive terminal, and only adds; the guard refuses it from every agent.
  Events logged by an older guard carry no destination and are only counted.

### Changed
- **The egress guard's event log says where an agent tried to send something** (re-vendored from
  bnl/caveau-harness 0c8dc6b). Each prompt, refusal and auto-mode deferral in
  `~/.claude/state/shield/events.jsonl`, and each push the git backstop refuses, also records the agent,
  the final decision (a prompt is a refusal in Codex, Antigravity and Copilot), reason codes, the git
  host/owner or host it was going to, the hosts whose reads tainted the session, and the repository's
  origin host/owner. None of these fields holds command text, a URL path or a query; nothing new leaves
  the machine. `egress review` reads them.

## [0.5.7] - 2026-12-16

### Changed (breaking)
- **`--egress-allowlist` now asks a person before it adds anything.** The allowlist decides where coding
  agents on the machine may push code, and an agent could clone a repository from a host it chose, run
  `init --egress-allowlist` in it, and so allow that host. `init` now shows the entries it would add and
  the file, and writes them only after someone types `yes` in an interactive terminal. With no terminal
  (an agent or a script ran it) or any other answer, it refuses before anything is installed or anyone
  signs in, and changes nothing. No flag or environment variable skips the question. `--dry-run` still
  shows the list without a terminal, and a re-run with nothing new to add asks nothing. A script that ran
  `init --egress-allowlist` unattended now fails: edit the allowlist file instead (see
  [Egress guard](README.md#egress-guard)).

### Security
- **The egress guard refuses an agent that runs the installer to widen the allowlist.** However it is
  started (`bnl-harness`, `npx`, `pnpx`, `bunx`, `npm exec`, `pnpm dlx`, `yarn dlx` or `node` with the
  CLI script), `--egress-allowlist`, `--company` and the `egress` commands that add trust are refused
  from every agent: only a person runs them, in their own terminal. `--dry-run`, `doctor` and
  `init --egress-guard` are still allowed. The guard also now judges the command strings in
  `npx -c` / `--call` and `npm exec -c`, and the command after `npx -p <package>`, which it used to
  miss. (Vendored from bnl/caveau-harness cc1b490.)

### Changed
- **Claude Code in auto mode: clean session-taint asks go to Claude Code's own checker.** In auto mode
  a hook "ask" always opened a dialog, so a session that had read clean third-party content asked
  about every `ssh` as root or push to main. When every read that tainted the session scanned clean,
  the guard now leaves the decision to Claude Code's auto mode checker and logs it as "deferred".
  Suspect reads still ask, shield hits still refuse, and Codex, Antigravity, Copilot and other Claude
  Code modes are unchanged. `EGRESS_TAINT_IN_AUTO=ask` restores the old behaviour.

## [0.5.6] - 2026-12-15

### Fixed
- **`doctor` no longer fails a correct install on a self-hosted ProofMEM that takes keys only.** There,
  `init` gives Claude Code a `headersHelper` that reads `~/.proofmem/mcp-token` when Claude Code starts,
  and doctor read the helper's own code as a key pasted into `.mcp.json` ("contains a literal bearer
  credential"). Doctor now leaves out only that exact helper; a changed helper, a pasted key and a plain
  bearer header are still flagged (self-host F43, #15). 0.5.5 was not published; this release replaces it.

## [0.5.5] - 2026-12-13

### Fixed
- **Claude Code and Codex now connect to a self-hosted ProofMEM that takes keys only.** A default
  self-hosted ProofMEM (`CAVEAUMEM_MCP_AUTH=bearer`) offers no sign-in, but `init` wrote Claude Code a
  tokenless entry that failed on every start ("Dynamic Client Registration rejected (HTTP 404)"),
  and Codex connected only if you happened to pass `--mint-token`. When the server says so in its
  bundle (`auth.mcp_auth: "bearer"`, ProofMEM with the matching change), `init --token <console
  Harness key>` now mints one MCP key into `~/.proofmem/mcp-token` (owner-only) and gives Claude
  Code's entry a `headersHelper` that reads it. `.mcp.json` still carries no key and no path of
  yours, so it stays safe to commit; each developer runs `init` for their own key. Codex gets the
  same key in `~/.codex/.env`, as `--mint-token` would. `--dry-run` still mints nothing. Copilot and
  Antigravity MCP are not given a key yet; `init` says so. Servers that offer sign-in are unchanged.
- **Signing in to such a server now says what to do.** `init` without `--token` (and `--device`)
  stopped at "protected-resource metadata: 404". It now says the server offers no sign-in and
  points to the console's Harness page and `--token`, after asking you to check `--url` first (a
  mistyped address gives the same 404).
- **The MCP key never lands in a repository, even through a symlink.** The in-repo check compares real
  paths (a `PROOFMEM_HOME` reached through a symlink or a differently-cased path is caught), and it
  runs before the key is minted, so a refusal no longer leaves a live, unsaved key on the server.
- **Next steps say what Claude Code needs to read the key:** `node` on the PATH it starts with, and the
  same `PROOFMEM_HOME` when one is set.

## [0.5.4] - 2026-12-12

### Fixed
- **A slow machine no longer turns a normal `git push` into a refusal.** The egress guard asks git
  where a push goes. It gave git one 4 s try, and a timeout looked exactly like an unknown remote:
  Claude Code asked about a push to an allowed remote and Antigravity refused it. The guard now
  retries a timed-out git call once (4 s, then 10 s), keeps every git call of one check inside 20 s,
  and when git still does not answer it says so ("git did not answer in time"), never allows. A
  remote that does not exist still fails at once. (Vendored from caveau-harness 35b4493.)
- **Antigravity: the guard has time to use that budget.** The plugin stopped the guard after 6 s,
  and a stopped guard is a refusal. A `run_command` check now gives the guard 25 s, and hooks.json
  gives the whole check 45 s (was 20 s), leaving room for the destructive-command check after it.
  Git normally answers in milliseconds, so this only adds waiting when the machine is busy. File
  edits run no git and keep their 6 s limit. Tests pin the guard budget, the plugin limit and the
  hooks.json limit against each other.

## [0.5.3] - 2026-12-12

### Fixed
- The Egress guard section said GitHub Copilot runs the guard before every shell command, file
  write or edit, web fetch and MCP tool call. That holds only for the GitHub Copilot CLI: in VS Code
  1.150, Copilot ran the hook for a session's first terminal command and not for the next three
  (measured 2026-12-11), as the GitHub Copilot section already said. The section and `--help` now
  say the Copilot CLI runs it before every call and that VS Code needs `--git-backstop`. A README
  test pins both.

## [0.5.2] - 2026-12-11

### Changed
- **The source is public on GitHub: <https://github.com/bluenotelogic/harness>.** The package's `repository`, `homepage`
  and `bugs` links now point there; the old repository link led to a sign-in page.
- Report a vulnerability through GitHub's private vulnerability reporting or to
  security@bluenotelogic.com (was security@bnlgit.com).
- The copyright line reads "Blue Note Logic Inc".
- `LICENSE` is the verbatim Apache License 2.0 text again, so tools such as GitHub recognise it: a
  notice block had been added above the terms, and one sentence of the licence had been reworded.
  The copyright notice is in `NOTICE`.
- Test fixtures and one source comment use neutral machine, user and folder names.

## [0.5.1] - 2026-12-11

### Changed
- **`init --egress-guard` and `init --git-backstop` need no sign-in and no ProofMEM account.** Alone or
  together, optionally with `--egress-allowlist`, they install the Claude Code egress guard plugin and
  the git push backstop without opening a browser, calling proofmem.com or fetching a bundle, so
  anyone can use them: no Blue Note ID, no ProofMEM subscription. (The guard still fetches the signed
  daily IOC feed, a plain GET with no account, key or repository details.) They also write no `.mcp.json` and
  need no git repository (`--egress-allowlist` still reads the repository's remotes). `--dry-run`
  works the same. A run that adds any agent flag (`--claude`, `--codex`, `--copilot`,
  `--antigravity`), `--proofgit`, `--hooks`, `--mint-token`, `--token` or `--harness-home` is
  unchanged and signs in once. `--egress-allowlist` alone is unchanged too.
- **Copilot in VS Code is not guarded per tool call.** Measured in VS Code 1.150: Copilot ran the
  `~/.copilot` `preToolUse` hook for a session's first terminal command and not for the next three,
  which ran unchecked. `init --copilot --hooks` now says so and points to `--git-backstop`, and
  `doctor` warns while the git backstop is not installed. The Copilot CLI is unaffected.

## [0.5.0] - 2026-12-10

### Added
- **Egress guard for Antigravity (Injection Shield).** The Antigravity plugin now runs the egress
  guard, vendored from Caveau Harness (`assets/shared/egress-guard.mjs`, pinned in
  `VENDORED-egress-guard.json`), before every `run_command` and every file edit, ahead of the
  Harness core scripts. It refuses a git remote or push to a host and owner not on
  `~/.claude/security/egress-allowlist.json`, the domains of the December 2026 Unit 42 fake
  "project backup" campaign, git redirect and hook-bypass tricks, uploads to unlisted hosts, a
  secret read in a command that talks to an unlisted host, and agent edits to the allowlist, the
  guard's state, Claude Code / Codex / Antigravity settings and hooks, the ProofMEM hook key and
  git config. Antigravity hooks cannot ask, so anything the guard would ask about is refused.
  Unlike the other hooks this one fails closed: a missing, crashing, hanging or unreadable guard,
  or a call whose command or file cannot be read, is refused.
- **IOC-only until there is an allowlist.** `init --antigravity` on a machine with no
  `~/.claude/security/egress-allowlist.json` records `egressMissingAllowlist: "ioc-only"` in the
  plugin's `harness-home.json`, and the adapter passes the guard `--missing-allowlist=ioc-only`. A
  push to a repository's existing remotes then goes through, and the campaign domains, URL rewrites,
  hook bypasses, secrets sent off the machine, new remotes, pushes to a URL and uploads are refused.
  A machine that already has an allowlist, or a plugin config without the key, keeps the strict
  default: no allowlist file means every remote is refused. The guard is re-vendored from Caveau
  Harness f2809bf, which adds the mode.
- **`init --egress-allowlist`.** `init` reads the repository's remotes and says which `host/owner`
  entries would let an agent push there; with `--egress-allowlist` it adds them to the allowlist.
  It only adds (entries, other keys and their order are kept), refuses a file it cannot read before
  anyone signs in, never proposes a remote on a campaign domain, and warns about such a remote with
  the `git remote remove` command. A remote URL is never printed, only its host and owner.
- **Egress guard for Codex.** `init --codex --hooks` installs the guard in
  `~/.codex/proofmem/scripts/` and adds one `PreToolUse` group (`^Bash$|^apply_patch$`,
  `--host=codex`) after every other, so it checks each shell command and patch before Codex runs
  it. Codex runs it only once you approve it in its hook review, like the memory hooks. Its
  IOC-only choice is made when it is first installed and kept on reruns, because a changed command
  would need a new approval. A `hooks.json` that already runs an `egress-guard.mjs` installed by
  someone else is left as it is, and no group is added. `doctor --codex` checks the group, its
  script and its approval, and prints the guard's mode.
- **Egress guard for Claude Code: `init --egress-guard`.** It writes a one-plugin directory
  marketplace, `~/.proofmem/claude-plugins` (`proofmem-guard`: manifest, `hooks/hooks.json` with
  the guard's own `PreToolUse` and `PostToolUse` matchers, and a copy of the guard), then runs
  `claude plugin marketplace add` and `claude plugin install proofmem-guard@proofmem-local`, which
  do nothing when there is nothing to do. This CLI never writes Claude Code's settings. Claude Code
  reads the plugin in place, so a rerun (for example after `--egress-allowlist`, which drops
  IOC-only) takes effect at the next session. The shell-command group has `onFailure: "block"`.
  Claude Code can ask, so a new remote or an upload is asked about rather than refused. With no
  `claude` on the `PATH` the two commands are printed; a failing one is named, and `init` exits 1.
  A `settings.json` that already runs an `egress-guard.mjs` is left as it is, and a
  `claude-plugins` folder this CLI did not make is refused before anyone signs in. Once the
  plugin is there, `doctor` reads `claude plugin list --json`: it fails when the plugin is not
  installed, disabled or its files are missing, warns when Claude Code reads it from somewhere
  else or a hand-installed guard runs as well, and prints the guard's mode.
- **Egress guard for GitHub Copilot.** `init --copilot --hooks` also registers
  `~/.copilot/hooks/proofmem-egress.json`: one `preToolUse` hook (timeout 30 s) running a new
  adapter, `copilot-egress.mjs`, which hands Copilot's shell commands, file writes and edits,
  `web_fetch` and MCP tool calls to the guard (`--host=copilot`) and passes everything else. Copilot
  ignores a hook that outlives its timeout and runs the call, so the adapter answers within 20 s;
  unreadable input, a guard that is missing, crashes, hangs or answers garbage all refuse. Copilot
  cannot ask, so anything the guard would ask about is refused. Copilot has no approval step for
  hooks, so the IOC-only choice is recomputed on every run. Another hooks file that already runs an
  egress guard is left as it is and none is added; a `proofmem-egress.json` this CLI did not write
  is refused before anyone signs in. `doctor --copilot` checks the registration and both files and
  prints the guard's mode. The guard is re-vendored from Caveau Harness, which adds
  `--host=copilot` and protects Copilot's own settings and hooks (`~/.copilot/`, `.github/hooks/`)
  from agent edits.
- **`init --git-backstop` (optional): every git push on the machine is checked.** It writes
  `~/.proofmem/git-backstop/` (a `hooks/pre-push` running the guard's `--check-push` on the push's
  real URL, a copy of the guard, and pass-through hooks that run each repository's own hooks,
  server-side ones included) and sets git's global `core.hooksPath` to it. The pre-push fails
  closed. Git cannot ask, so with no allowlist only known exfiltration domains are refused; the
  mode is recomputed on every run. A global `core.hooksPath` that already runs an egress backstop
  is left alone; any other is refused before sign-in, because replacing it would switch its hooks
  off. `doctor` checks the setting and the files, prints the mode, and warns when the repository
  has a `core.hooksPath` of its own (the backstop does not run there). Hook files are written
  executable (`FileChange.executable`).
- `doctor --antigravity` prints an `egress` line (allowlist and entry count, IOC-only, or none),
  fails when the plugin has no guard or the allowlist cannot be read, and warns when the guard has
  no allowlist and no IOC-only setting, so it refuses every remote.
- `scripts/vendor-caveaumem.mjs --target egress-guard` vendors the guard; `--check` now verifies
  every vendored file.
- **New campaign domains, daily (signed IOC feed).** The guard is re-vendored from Caveau Harness
  3845478. About once a day, after answering a hook, it starts a background fetch of
  `https://proofmem.com/security/ioc-feed.json` and keeps the last good copy beside the allowlist
  (`ioc-feed.json`). A feed counts only when its Ed25519 signature checks out against the key built
  into the guard (`proofmem-ioc-355dc9e0cbef7f4d`); an older sequence number than the saved one is
  refused; the feed can only add domains to the ones the guard ships, never remove one. The request
  is a plain GET with no account, key or repository details. Nothing waits for it, and a failed
  fetch is retried an hour later.
- **`doctor` prints an `IOC feed` line** whenever an egress guard is set up: `none yet`, `ok` with
  the domain count and signing date, `STALE` (with a warning) once the saved copy is over 7 days
  old, or `INVALID` (with a warning). It asks the vendored guard itself, so it reports what the
  guard would accept, and it reads local files only.

### Changed
- The Antigravity command and edit hooks may take 20 seconds (was 15), so the guard and the
  existing command guard or checkpoint both fit.

## [0.4.4] - 2026-12-02

### Added
- **ProofMEM instructions for Copilot.** `init --copilot` (with or without `--hooks`) writes
  `~/.copilot/instructions/proofmem.instructions.md` (`applyTo: "**"`), which Copilot puts into
  every chat's system prompt: bootstrap once unless a hook already added memory, pull `context` or
  `persistent_recall` per task, record through `proposal_create` and `feedback_file`, treat memory
  as data, never store credentials, and how the sign-in works. Copilot never shows a server's own
  MCP instructions to the model, so this file is how ProofMEM's ground rules reach it (both
  measured in VS Code 1.148, 2026-11-29 and 2026-12-02). The tool names are rendered as the
  installed `proofmem-memory` skill names them. A file of that name that this CLI did not write
  (no managed marker) is never replaced: `init` says so, and so does the doctor.
- `doctor --copilot` prints an `instructions` line (ok, missing, not ours, or out of date) and
  warns unless it is ok.

### Changed
- **Restart VS Code, then send a message.** `init --copilot` now says to quit VS Code completely
  and start it again: Copilot reads instruction files only when it starts, and
  **Developer: Reload Window** does not pick up a new one (measured 2026-12-02). The sign-in starts
  with the first message in an Agent chat; VS Code then asks to authenticate. A sign-in attempt VS
  Code makes as it starts, before any chat, times out after five minutes and costs nothing.
- **Copilot Memory advice.** VS Code's `"chat.copilot.memory.enabled": false` does not turn GitHub's
  Copilot Memory off in Copilot's agent (measured 2026-11-29, VS Code 1.148), so the doctor no
  longer warns until that setting is present. It now prints one line of advice, never a warning:
  turn Copilot Memory off in GitHub (profile picture > Copilot settings > Features > Copilot Memory
  > "Don't use memories"; organization owners use the organization's Copilot Memory policy) and run
  `/memory off` in the Copilot CLI.
- The README's Copilot section says the above, and that ProofMEM's read tools run without asking
  while its write tools ask first (VS Code 1.148, 2026-12-02).

### Fixed
- A comment said VS Code's Copilot ignores the `"tools"` allowlist of the user-level
  `~/.copilot/mcp-config.json` entry; VS Code 1.148 honours it, as the Copilot CLI does (measured
  2026-11-29). A `"tools"` filter in a workspace `.mcp.json` is unchanged in the doctor's list.

## [0.4.3] - 2026-11-28

`init` with `--codex`, `--copilot` or `--antigravity`, and `proofgit` with `--codex` or `--copilot`,
no longer write the repository's `.mcp.json` (see Changed): add `--claude` where a script relied on
that. `--mint-token` now needs `--token <console Harness connect key>`.

### Changed
- **One mint per sign-in, and it is the hook key.** ProofMEM now lets a fresh Blue Note ID sign-in
  key mint exactly one key, the memory hooks' (`memory:read` + `memory:write`, up to 90 days);
  every other mint by it is `403 mint_not_allowed`, and the console's Harness connect key mints as
  before. So:
  - a run's first mint is always the hook key, shared by every hook target (`--copilot`, `--codex`,
    `--antigravity`); `--mint-token`'s Codex token, a separate key, is now minted second;
  - `--mint-token` without `--token` stops before anyone signs in and says to mint a connect key on
    the console's Harness page (**Mint harness token**) and rerun with `--token <that key>`;
    `--token` with `--mint-token` works as before;
  - any `403 mint_not_allowed` is one paragraph: what happened, the console path, `--token`, and,
    when the refusal came after a first key was minted, that key's label and where to revoke it
    (it is never saved). Before, it was a raw `bootstrap fetch failed: 403 {...}`. No key is printed,
    nothing is written, and a sign-in's refresh grant is still ended first.
- **`init` and `proofgit` write the repository's `.mcp.json` only for Claude Code.** That file is
  Claude Code's, and `init` wrote its `proofmem` entry on every run. In Copilot a workspace server
  with the same name overrides the user-level one, so in that repository `init --copilot` replaced
  its own entry (and its tools list) with one that has none, and `doctor --copilot` then warned
  about the file `init` had just written. Now `init` writes the repo file only when Claude Code is
  a target: when no agent is named (a plain `init`, unchanged) or with the new `--claude`.
  `--codex`, `--copilot`, `--antigravity` or any mix of them write only user-level files, so they no
  longer need a git repository or refuse the home folder, and they print a one-line note that
  Claude Code was left out. `init --proofgit` follows the same rule for its repo entry, and so does
  the `proofgit` command: `proofgit --codex` / `--copilot` write only Codex's and Copilot's config
  and skills, and `proofgit` with no agent named still writes the repo entry. To keep the old
  behaviour, add `--claude`.
- `doctor`: the repo's `.mcp.json` is required with `--claude`, or when nothing else is set up on
  the machine; with Codex, Copilot, an installed Antigravity plugin or a user-level ProofGit entry
  set up, a missing one reads `not set up (skipped)`. `doctor --proofgit --copilot` (or `--codex`)
  no longer requires the repo's ProofGit entry unless `--claude` is given too. `--claude` is
  refused by `connect`, `skills` and `doctor --repo`.
- **The `proofmem-memory` skill's "do not bootstrap again" cue matches what the hooks print.** It
  named a "memory loaded" or "bootstrap" section, but the Copilot and Codex hooks open their
  session-start block with "bnl-memory index" by default (since 0.4.1), so an agent could bootstrap
  a second time. It now names "bnl-memory index", "bnl-memory bootstrap" and "memory loaded"; a test
  runs the vendored core in both modes and checks every form of the skill quotes what it printed.
- **One memory of record.** Every form of the skill says durable facts go to ProofMEM, not to the
  agent's own built-in memory (for example GitHub Copilot Memory). The `neutral` form, which runs
  against either backend, now says what to use by what the session has connected: with both
  ProofMEM and BNL's operator plane, read memory through ProofMEM's tools; with only the operator
  plane, use its tools (that session has no ProofMEM tools, and the skill says not to call them);
  with only ProofMEM, ProofMEM's. In every case the operator plane's other tools are for operator
  work only, and writes stay governed (propose, file feedback). It no longer leaves the choice to
  the repository's AGENTS.md or CLAUDE.md.

### Added
- **`doctor --copilot` checks more of what decides Copilot's memory**, read only (it never edits a
  setting):
  - the user-level `proofmem` entry's `tools` list against the one this version installs: a
    warning names what is missing or extra (stale, or edited by hand), because the Copilot CLI
    obeys the list;
  - with the memory hooks installed (Copilot's or Codex's), a `door` line with the door's verdict
    for `--dir`, from the hooks' own `door.mjs`, such as `ai-portal is not in the pilot list (bnl)`.
    An invalid door file, which turns the hooks off in every repository, is now a failure, as
    `door.mjs` always said it would be;
  - hooks other than ProofMEM's on `sessionStart` or `userPromptSubmitted`, in any
    `$COPILOT_HOME/hooks/*.json` (our own `proofmem.json` included, where nothing else would notice
    an added entry) and the repository's `.github/hooks/*.json`: a warning, since memory would come
    twice if they inject it too;
  - GitHub's Copilot Memory, which is on by default and keeps memories of its own: a warning,
    with the line to add to VS Code's user settings (`"chat.copilot.memory.enabled": false`) and the
    Copilot CLI's `/memory off`, unless the settings already turn it off.
- **Renewing the hook key says that the old key is not revoked, and where to revoke it.** ProofMEM
  has no call for a key to revoke itself (a key is revoked on the console's API keys page, signed
  in, or by an operator), so a renewal leaves the previous key working until it expires. When `init`
  replaces a hook key it now says so, with the old key's recorded expiry, its console label and the
  console's address (`https://proofmem.com/app/keys.php`); `hook-token.json` records the label for
  that. The doctor's new `hook key` line shows the key's expiry and label, with the same advice.
- **`doctor --live`** asks ProofMEM whether the memory hooks' key still works, with
  `GET /api/token_info.php` at the address the hooks use. It is opt-in: without it the doctor
  still makes no network call. The key goes over https only (http only to this machine), no
  redirect is followed, and it is never printed. The `live check` line reports `valid` with the
  server's expiry, or expired, revoked (refused before its recorded expiry; ProofMEM answers both
  with the same 401), or refused, and each of those fails.

### Fixed
- **Secret key names no longer point at a tool the agent cannot call.** A session-start block lists
  a bootstrap's secret key names "to fetch via the memory secret tool", which no ProofMEM sign-in can
  use (none can read a secret, and Copilot's tools list leaves the secret tools out). The hooks now
  keep the names and say they are names only, to ask the user for; the `proofmem` form of the skill
  says the same. The vendored memory core is unchanged: the line is rewritten in
  `assets/shared/memory-hook.mjs`, and a test runs the real core so a re-vendored wording fails it.
- **An empty `COPILOT_HOME` no longer installs into the current folder.** An empty value resolved
  to the folder the CLI was started in, so `init --copilot` wrote its config, skills and hooks
  there. An empty or blank value now counts as unset (`~/.copilot`), as `CODEX_HOME` already did.
  The same goes for `ANTIGRAVITY_CONFIG_HOME` (and for an empty `USERPROFILE` and `HOME`, which put
  the Antigravity plugin under `./.gemini/config`), and for the `APPDATA` / `XDG_CONFIG_HOME` the
  doctor reads VS Code's settings from.
- **The Copilot memory hooks stand down from a subfolder too.** They stand down when the
  repository's own `.claude/settings*.json` already registers a memory hook, but they looked only in
  the workspace folder, so a workspace opened in a subfolder of the repository got memory twice.
  They now look from the workspace folder up to the repository root, as the Codex hooks do; both
  share that walk (`findUpToRepoRoot` in `assets/shared/memory-hook.mjs`). Outside a repository both
  look only in the workspace folder (Codex's used to walk on to the drive's root), and neither reads
  the home folder's `.claude` or `.codex`, which hold the user's own settings, unless the home folder
  is the workspace.

## [0.4.2] - 2026-11-24

### Changed
- **The Copilot and Codex memory hooks show each note's rule card instead of its opening.** ProofMEM
  serves a card on each search row: one or two imperative sentences a model wrote from that note
  alone, for as long as the note still matches it. A note without one shows its opening as before.
  Rules-lane notes now come first, and a note that does not fit is left out whole rather than cut.
  This is the vendored memory core, `assets/shared/caveaumem-fast.mjs`, re-vendored from
  bnl/caveau-harness 0f8f81d (0.2.17).
  - On ProofBench (a Haiku agent, 50 tasks that each hinge on a BNL rule), an agent shown the note's
    opening used a delivered rule 3 times in 10; shown the card, 8 times in 11.
  - Caveau Harness 0.2.17 also adds a stop review (a Stop hook that checks the change against
    matching rules). This package has no Stop hook, so it does not get one.
- **`init` and `proofgit` no longer configure the home folder, or a folder outside git, by
  accident.** Both write `.mcp.json` into the folder they run in. A bare
  `npx @bluenotelogic/harness` started in a home folder wrote `~/.mcp.json`, which every Claude Code
  session started there then offered. Without `--dir`, both now stop before signing in, write
  nothing and say what to run, when the current folder is the home folder (even one that is a git
  repository) or is not inside a git repository. `--dir <path>` still configures any folder;
  `--dir .` keeps the old behaviour for the current one.

### Fixed
- **Memory settings in the editor's environment now reach the hooks.** The hooks build the memory
  core's environment from scratch and passed on only `CAVEAU_REPO` and `HARNESS_MEM_MODE`, so
  `HARNESS_SESSION_START` (see 0.4.1) and every other setting had no effect. The core's tuning
  settings now pass by name (`CORE_SETTINGS` in `assets/shared/memory-hook.mjs`); no credential is
  among them, and the only key the core gets is still the hook key.
- **A prompt block fits Copilot's limit whole.** Copilot's hook passes on at most 4,500 characters and
  the 0.2.17 core allows 6,000, so the end of the block, its footer included, would have been cut off
  mid-note. Each hook now asks the core for a block within its own limit (less room for the key-expiry
  notice at session start), and the core leaves out whole notes instead.

## [0.4.1] - 2026-11-21

### Changed
- **The Copilot and Codex memory hooks' session start lists notes instead of injecting their
  bodies.** It shows one line per note (its id, title and the opening of its body), at most 12, and
  leaves those notes to the per-prompt hook, which brings in the ones each prompt needs in full.
  `HARNESS_SESSION_START=full` restores note bodies, and `off` injects nothing at session start
  (correction: in 0.4.1 that setting never reached these hooks; fixed in 0.4.2). This is the vendored
  memory core, `assets/shared/caveaumem-fast.mjs`, re-vendored from bnl/caveau-harness
  c98c6b5 (0.2.16).
  - In real ProofBench runs on 20 knowledge tasks, ProofMEM's fixed overhead fell from about 6,000
    to 3,900 tokens per request. With the same or better pass rates, a Sonnet 5 run cost about as
    much as one with no memory.

### Fixed
- A full session start no longer marks notes it never showed as already seen, which kept the
  per-prompt hook from showing them for the next few prompts.

## [0.4.0] - 2026-11-20

Coming from 0.3.0, the last version on npm: this release also carries [0.3.1] below, which was
tagged but never published. Read "Changed (breaking)" first.

### Changed (breaking)
- `init` and `proofgit` refuse a `<dir>/.mcp.json` that is a symbolic link or a junction, before
  anything is written (`init` before it signs in). Replace the link with a regular file. See
  Security below.

### Added
- **`bnl-harness connect`** connects one repository to ProofGit and gives it a memory scope that
  follows the code. It signs nothing in and mints nothing.
  - It writes the repo manifest, `.agents/repo.json`, at the repository root, to commit:
    `{"schema":1,"memory":{"repo":…},"forge":{"host":…,"repo":…},"proofgit":{"host":…,"repo":…}}`.
    `memory.repo` defaults to the slug the memory hooks use today (the git common dir's folder, or
    `CAVEAU_REPO`), so no note moves; `--memory-repo` pins another. `forge` comes from the push
    remote, never GitHub or ProofGit. `proofgit.repo` comes only from `--proofgit-repo`, stored
    exactly as given, because the Caveau Harness allowlist is case-sensitive.
  - The manifest holds no URLs, credentials, namespace lists or `*`, numeric ids or project slugs.
    Every value is a string, and a digit-only name such as `2048` is still a name. A manifest is at
    most 4 KiB. Keys this harness does not know are ignored, kept on a rewrite and named by
    `doctor --repo`, so a later version can add fields; the known fields are strictly validated, and
    one invalid known field makes readers ignore the whole file. A `schema` above 1 is left
    untouched with a visible warning, and `doctor --repo` fails until an upgrade. An existing
    manifest keeps its values (a rerun only adds a missing block, or changes a value a flag names;
    `--refresh` takes `forge` from the current push remote), and a foreign or invalid
    `.agents/repo.json` is left untouched with a message.
  - Claude Code gets the tokenless `proofgit-fleet` server at user scope, through
    `claude mcp add --scope user --transport http`; `~/.claude.json` is only ever read. `--project`
    writes the repo's `.mcp.json` instead. Its skills go to `~/.claude/skills`, except any an
    enabled Claude Code plugin already ships.
  - `--codex` and `--copilot` write the same tokenless entries as `bnl-harness proofgit`.
  - The skills match what each agent has: the three ProofGit skills (`proofgit-search`,
    `proofgit-steward`, `proofgit-workflow`) always, and `proofmem-memory` only for an agent with a
    ProofMEM server (named `proofmem`, or at the `--url` endpoint). The form is `neutral` when that
    agent also has BNL's operator memory (a server named `bnl-memory-http`), `proofmem` otherwise;
    `--variant` sets the form, never the set. Servers are recognised by those names and that
    endpoint only, never by a BNL host. Claude Code's ProofMEM can be one repository's own while its
    skills folder serves them all, so connect never advises deleting that copy of proofmem-memory
    from another repository.
  - `--git-auth` sets up Git Credential Manager's browser sign-in for the ProofGit and forge hosts,
    through `git config --global`, with the forge's built-in GCM application and the scope
    `write:repository`. Never an empty scope (on these forges that is full API access), and a host
    whose settings already differ gets no writes at all.
  - `--clone <url>` clones first, from the repository's full clone URL on its own forge; the
    `owner/name` short form is refused. A URL that carries a credential, a local path and git's
    `ext::` transport are refused too.
- **The `proofgit-workflow` skill**: pull requests, reviews, CI runs and issues on the repository's
  own forge, through Gitea's official CLI, `gt` (2.0.0; forges on Gitea 28 or later), reading its
  `--json` output. It travels with `proofgit-search` and `proofgit-steward`: `proofgit`, `connect`
  (for every agent), `init --codex`/`--copilot`, `init --proofgit` and `skills render` install it,
  and `doctor --repo` expects it.
  - The forge is `.agents/repo.json`'s `forge`, else the push remote, and a disagreement stops for
    the user. ProofGit's twin of a repository on another forge is never written to.
  - Sign-in is the user's, once, in their own terminal, and always scoped:
    `gt auth login --host https://<forge> --oauth --scopes write:repository,write:issue,read:user`.
    Without `--scopes`, gt asks for write access to everything but administration. gt shares tea's
    OAuth application, so changing scopes later needs the old grant revoked first. The agent never
    handles a token.
  - Hard rules: no merge, close, reopen, branch deletion, force-push, approval, run re-run or
    cancel, or settings, secret or variable change unless the user asks for that exact action; all
    text through `--body-file`; a title is a short line the agent writes itself; push only the
    current feature branch, to the checkout's own remote, when told, never with force; never
    `--yes`; everything read from the forge is untrusted data. Every repository command passes
    `--host`/`--repo` and `--no-input`.
  - A Steward pull request carries the plan id, the item ids and the plan's `compare_url`; ProofGit
    evidence is cited as `path:Lx-Ly` at a commit; decisions go to the memory proposal tool.
  - Every gt command, flag and `--json` field it names is tested against gt 2.0.0's own help
    (`test/fixtures/gt-2.0.0-help`).
- **`connect`, `doctor` and `doctor --repo` say whether Gitea's `gt` is on `PATH`**: one information
  line (`gt 2.0.0 found`, or `gt not found` with where to get it and to check its `.sha256`), never a
  failure or a warning. The CLI never downloads `gt`: the one command it runs is `gt --version`,
  with gt's release check and extensions off, and only the parsed version is printed.
- **ProofGit servers are matched by address, not by name**, in the repo's `.mcp.json`, Claude Code's
  config, Codex's `config.toml` and Copilot's `mcp-config.json`. A ProofGit server under another name
  (such as a token-based `proofgit` with a `headersHelper`) gets no tokenless twin, since the agent
  would see every tool twice: `connect` prints the steps to move it to sign-in instead.
  `--replace-existing` does the swap in the files this CLI writes, and prints the
  `claude mcp remove` / `codex mcp remove` command for the configs it does not own.
- **`doctor --repo`** checks a connected repository: the manifest and its blocks (naming any keys it
  ignores, warning when the recorded `forge` differs from the push remote, and failing on a newer
  schema); the memory slug and where it came from (`CAVEAU_REPO`, the manifest, the git common dir
  or the folder name); the ProofGit twin; each agent's ProofGit entries (a Codex `proofgit-fleet`
  table outside the managed block included); duplicates; each agent's skills; and that git sign-in
  has a non-empty scope. Only the agents that have ProofGit configured are checked: Claude Code too
  is optional, and an agent without ProofGit reads `not configured`, not a failure (`--codex` /
  `--copilot` make that agent required). An agent whose only ProofGit entry uses a token gets a
  warning naming the entry, with the steps to move it to sign-in, never a failure: read-only bot
  tokens are kept on purpose. An entry of ours that points elsewhere still fails.

### Changed
- `proofgit-steward` and `proofgit-search` take the repository's ProofGit name from
  `.agents/repo.json` (`proofgit.repo`) first. Without one, they look it up with `list_bnlgit_repos`
  among the paired repositories and propose `bnl-harness connect --proofgit-repo <Owner/name>` to the
  user, never running it themselves. `proofmem-memory` scopes its bootstrap with the manifest's
  `memory.repo` when there is one; the folder name is the fallback.
- `proofgit-steward` still opens no pull request on its own, but when the user asks for one it hands
  over to `proofgit-workflow`, which puts the plan's id and items in its body.

### Security
- **A link inside the repository is never read or written through.** A repository can commit
  `.agents/repo.json`, `.agents/` or `.mcp.json` as a symbolic link (a junction on Windows), and the
  writer followed it: a dangling `.agents/repo.json` link had `connect`, right after `--clone` say,
  create a file wherever it pointed, outside the checkout. Every component of those paths below the
  repository root is now checked without following links, and its real path is compared with the
  one it must have, which catches a Windows volume mount point (a user without elevation can make
  one with `mklink /J`, and lstat calls it a plain folder). For `proofgit` and `init` the walk starts
  at the repository root, not at `--dir`, so `--dir repo/tools` with `tools` a committed link is
  refused too; outside git it starts at `--dir`, as before. A link anywhere refuses `connect`,
  `proofgit` and `init` before anything is written (and `init` before it signs in), and
  `doctor --repo` fails without reading it. Home config files are not checked: a symlinked dotfile
  is a legitimate setup there, and no repository controls those paths.
- **No name from a repository's files is printed raw.** A committed manifest key holding a newline
  or an ESC sequence made `doctor --repo` print a forged "manifest ok" line, a fake link and a raw
  ESC byte, and `connect --dry-run` printed the same. Key names are printed only when they match
  `[A-Za-z0-9_.-]{1,64}`; the rest are counted ("2 other keys with unsafe names"). Every line
  `connect` and `doctor --repo` print is reduced to one line with control characters and
  bidirectional overrides shown as `?`, which covers server names from the repository's
  `.mcp.json` too.
- A manifest credential hidden by a JSON escape (the `_` of `cmem_` written as a backslash-u005f
  sequence, in a key or a value) passed the check on the raw text. The parsed keys and values are
  checked as well now, so such a file is ignored whole.

### Fixed
- `--dry-run` previews (of `init`, `proofgit` and `connect`) mask anything credential-shaped in the
  files they show whole: a ProofMEM key, a 40-hex Gitea token or a `Bearer` value. A merged config
  keeps the user's other servers, and one of those may carry a token. `connect` also runs its token
  guard before it shows anything, so a plan the guard refuses is never previewed.
- The test suite's throwaway home now sets `CODEX_HOME`, `CLAUDE_CONFIG_DIR` and the global git
  config too. With `CODEX_HOME` exported, two `proofgit` tests wrote their Codex config into it.
- **The Copilot and Codex memory hooks recall on the whole prompt opening, and add a rules lane.**
  This is the vendored memory core, `assets/shared/caveaumem-fast.mjs`, re-vendored from
  bnl/caveau-harness 4400d62.
  - The per-prompt query is now the first 600 characters (`HARNESS_PROMPT_QUERY_CHARS`), not just
    the first sentence. A prompt that opens with context sent that same sentence as the query every
    time.
  - Up to 3 notes tagged `type:rules` that the general search missed are added on each prompt
    (`HARNESS_MEM_RULES_K`, `HARNESS_MEM_RULES_TAG`).
  - On a copy of BNL's ProofMEM, the right note was injected for 13 of 19 held-out tasks instead of
    0.

## [0.3.1] - 2026-11-18

Tagged on the forge but never published to npm; these changes first reach npm in 0.4.0.

### Fixed
- This changelog lost its `## [0.3.0] - 2026-11-17` heading when the Steward entries below were
  added, so 0.3.0's notes read as unreleased. The heading is back.

### Added
- **The `proofgit-steward` skill can apply a cleanup plan, when the user asks.** Section 4 of the
  skill: accepted, low-risk items only, on a new branch from HEAD (never the default branch), one
  commit per item with `Steward-Plan`, `Steward-Item` and `Rollback` trailers. Each commit uses
  `git add -- <files>` and `git commit -F <message file>`: the agent never types plan text into a
  command line. It runs the repository's real tests, never weakens one, and pushes only when the
  user says so, only the new branch, only to the checkout's own remote. It opens no pull request.
- **`scripts/steward-verify.mjs`**, a helper that ships inside the skill and never changes the
  repository. With `--write-messages` it writes each applicable item's commit message to a new
  folder in the system temp folder. It takes the plan as `get_bnlgit_cleanup_plan` returns it and
  sorts the items into three groups:
  - `ready`;
  - `needs_review`: migrations, configuration, lockfiles, generated files, possible secrets, and
    security hotspots;
  - `skipped`, each with its reason: not accepted, not low risk, ProofGit's own summary work, drift
    since the plan, or an unsafe path.

  It labels each file against the plan's base commit with the `proofgit-search` labels; when git
  cannot read the working tree's state, every file is `unchecked`, never `base_match`. Plan text is
  treated as data:
  - a path must be a plain relative path of letters, digits, spaces and `. _ + @ -`, and goes to
    git as a literal pathspec; any other file is left for a person;
  - the branch name must be a plain name;
  - the trailers are single-line and capped.

  It uses git only, has no dependencies and never talks to ProofGit.

## [0.3.0] - 2026-11-17

The final 0.3.0, on npm's `latest` tag: everything in [0.3.0-beta.0] below, plus the changes in
this section. Coming from 0.2.x, read 0.3.0-beta.0's "Changed (breaking)" first: `--codex` signs in
with OAuth and no longer mints a token. 0.2.1's Codex `config.toml` fix (a rerun no longer deletes
the tables Codex wrote inside the managed block) reaches `latest` users with this release.

### Added

- `bnl-harness proofgit [--codex] [--copilot]` connects the agents to ProofGit with the forge's own
  sign-in (ProofGit 0.8.0 and later). It needs no ProofMEM account, signs nothing in and mints
  nothing. It writes one tokenless `proofgit-fleet` server, the key the forge's connect card uses:
  - the repo's `.mcp.json`;
  - a managed ProofGit block in `~/.codex/config.toml`, separate from ProofMEM's, with every
    ProofGit tool pre-approved, since they all only read;
  - `~/.copilot/mcp-config.json` with ProofGit's tool list.

  It also installs the two ProofGit skills. `init --proofgit` adds the same entries in a ProofMEM
  run, one change per file. `--proofgit-url` points at another ProofGit. `doctor --proofgit` checks
  the entries are tokenless, and plain `doctor` checks them whenever they are there.
  The same tokenless entry, written from the card, signed in Claude Code and Codex on ProofGit
  0.8.0, and signed Copilot in to list 47 repositories on 0.8.1 (2026-11-16).
- An existing `proofgit-fleet` entry that carries a token, such as the card's token snippet, is
  left untouched with a message, because replacing it would sign that user out.

### Changed

- `proofgit-steward` now calls `list_bnlgit_cleanup_plans` and `get_bnlgit_cleanup_plan`, which
  ProofGit serves since 0.8.0 on both its fleet and repository servers. On the fleet server it
  passes `repository: "owner/name"`. The `{{steward:…}}` placeholder for not-yet-served tools is
  gone. The ProofGit tool snapshot is refreshed from forge 948eae1.

### Fixed

- Copilot's Ask mode gives the model no MCP tools. A chat there says the ProofMEM or ProofGit
  tools are "not available" although the server is connected and signed in, which was measured
  four times on 2026-11-16. `init --copilot`'s closing message and the README now say to use
  Agent mode.
- `init --copilot`'s closing message and the README said: if Copilot does not offer to sign in,
  start the server from **MCP: List Servers**. In VS Code 1.146 that fails until a chat has had a
  message ("Cannot start an MCP server before the session runtime has been created. Send a
  message first."), because Copilot starts MCP servers inside a chat. Both now give the order
  that worked with proofmem.com on 2026-11-15: open Copilot Chat, send a message, choose Allow,
  sign in in the browser.

## [0.3.0-beta.0] - 2026-11-15

### Changed (breaking)

- `--codex` no longer mints a token. It writes a tokenless Codex block and prints
  `codex mcp login proofmem`: Codex signs in with OAuth itself (it registers with proofmem.com and
  runs PKCE in the browser, measured 2026-11-14) and keeps the credential. The token flavour is
  now `--codex --mint-token`. Rerunning `init --codex` on a 0.2.x install switches its block to
  OAuth and leaves the old `PROOFMEM_TOKEN` line in `~/.codex/.env` for you to remove.
  `--codex --antigravity` now mints only the hook key.

### Fixed

- A rerun of `init --codex` no longer deletes the tables Codex writes into `config.toml`: folder
  trust, hook approvals, sandbox choices. Codex appends them before a trailing comment, so on a fresh
  install they landed inside the managed block, and the update replaced the whole block. Found by
  the beta's acceptance run, where a rerun removed both ProofMEM hook approvals. Those tables are
  now kept and moved out after the block; tables under this server's own name stay the installer's.
  0.2.x has the same flaw for anyone who reruns `init --codex` after Codex has written to the file.
- An empty `CODEX_HOME` counts as unset (`~/.codex`), as in Caveau Harness. It used to make every
  Codex path relative to the current folder.
- The Codex block pre-approved 18 operator-plane tool names (`memory_bootstrap`, `harness_run_*`,
  ...) that proofmem.com does not serve, so no approval ever matched and every read prompted. It
  now pre-approves ProofMEM's read tier from the tool catalog (`bootstrap`, `context`,
  `persistent_recall`, `scratch_get`, `episodic_recall`); tools that write still ask.
- `doctor`: an OAuth Codex block needs no env file, and the credential line says to run
  `codex mcp login`. A block that still approves tools ProofMEM does not serve gets a warning to
  rerun `init --codex`.

### Changed

- The Antigravity hook adapter's host-independent half now lives in `assets/shared/hook-core.mjs`,
  with `resolve-bash.mjs` beside it. That half covers credential stripping, the hook credential and
  its expiry notice, Caveau Harness resolution, and the bash runner. The coming Copilot and Codex
  hooks share it. The installed plugin gains `scripts/hook-core.mjs`, a copy of the shared file.
  Behaviour is unchanged: the adapter's tests pass as they were.
- The Antigravity hooks read the shared hook key (below). `init --antigravity` on a 0.2.x install
  moves the key out of `~/.gemini/config/proofmem/hook-token` and removes that copy, but only when
  the file holds a key. Until then `doctor --antigravity` accepts the old place with a warning, and
  it still refuses a key path the installer did not write.

### Added

- `assets/shared/caveaumem-fast.mjs`: Caveau Harness's single-process memory core, vendored
  byte-identical from `bnl/caveau-harness` at `c9526e1` (Apache-2.0) for the coming Copilot and Codex
  memory hooks. `assets/shared/VENDORED.json` pins its commit and sha256.
  `npm run vendor:caveaumem -- --checkout <caveau-harness checkout>` re-vendors a committed file.
  `--check` and the test suite catch a hand edit or a missing licence header.
- `assets/shared/door.mjs`: which repositories the coming memory hooks serve, read from
  `$PROOFMEM_HOME/door.json` (`{"version":1,"mode":"all"|"pilot"|"off","repos":[...]}`, default
  `~/.proofmem`). With no `door.json` on a machine with the BNL door (`~/.bnl/memory-door.json`),
  only that file's mode and repos apply. With neither file the mode is `all`. An invalid file of
  either kind turns the hooks off rather than routing everything to ProofMEM. Slugs name the
  repository, not the worktree.
- The Copilot memory hooks' runtime: `assets/shared/copilot-hook.mjs` (what Copilot runs; it always
  prints one JSON object and exits 0, even with a missing or broken adapter) and
  `copilot-adapter.mjs`. They only read memory: session start injects the repository's memory once,
  and each prompt adds the notes it needs, as Copilot's flat `{"additionalContext": ...}`. Nothing is
  written to ProofMEM. They stand down when the door skips the repository, and when the workspace's
  own `.claude/settings*.json` already registers a memory hook (Copilot runs those too). The memory
  core runs in-process with an environment built from scratch, so the hooks send the hook key (or an
  exported `CAVEAUMEM_API_TOKEN` with `CAVEAUMEM_API_URL`, as the Antigravity hooks do) and no other
  credential from the editor's environment.
- `--hooks`, with `--copilot` and/or `--codex`: installs those hooks. `~/.copilot/hooks/proofmem.json` registers
  `sessionStart` and `userPromptSubmitted` only (no stop, end or tool event), as
  `node "<path>/copilot-hook.mjs" <action>` in the `command`, `powershell` and `bash` fields.
  `~/.copilot/proofmem/` holds the seven runtime files (copied from `assets/shared/`), an ownership
  marker and a credential-free `config.json`; the registration is written last. A hooks file or
  folder this CLI did not write, or a Copilot home whose path a shell would read (`` " $ ` ! % ' ``),
  stops the install before sign-in.
- The Codex memory hooks: `assets/shared/codex-memory-hook.mjs` (the shim; its file name is what makes
  Caveau Harness's Codex plugin stand its own memory down) and `codex-adapter.mjs` (Codex's
  snake_case payload, `{"continue": true, "hookSpecificOutput": ...}` out, capped at 24,000 /
  12,000 characters). `--codex --hooks` adds one group each for `SessionStart` (30 s) and
  `UserPromptSubmit` (20 s) to `$CODEX_HOME/hooks.json`, with no matcher and the same
  `node "<path>"` command in `command` and `commandWindows`. Codex keys its approvals by position,
  so an existing group of ours is updated in place and a new one goes after every other group;
  nothing else moves. The installer never writes an approval: it says to approve the two hooks in
  Codex's hook review, and `doctor --codex` warns while none is on record at their positions.
  Hand-installed `caveau-session-start.mjs` / `caveau-user-prompt.mjs` hooks, or a `hooks.json`
  that is not valid JSON, stop the install before sign-in. The hooks stand down where a project's
  own `.codex/hooks.json` runs the Caveau memory scripts directly.
- `assets/shared/memory-hook.mjs`: the flow both adapters share (door, stand-down, hook key,
  once-only marker, memory core in-process), moved out of `copilot-adapter.mjs` unchanged.
- One hook key for every hook target: a 90-day key in `$PROOFMEM_HOME/hook-token` (default
  `~/.proofmem/hook-token`), owner-only, minted once per run (twice with `--mint-token`, so the
  Codex token stays separate), with its expiry beside it in `hook-token.json`. Rerunning any
  `init` that installs hooks renews it for all of them.
- `doctor` checks installed Copilot hooks (with `--hooks`, `--copilot`, or whenever their hooks
  file is present): the registration and no other event, the runtime files, the config, the hook
  key's shape and expiry, and a load drill that runs the installed hook with `node` from `PATH`.
  A broken install goes quiet in Copilot, so each is a failure.
- `--copilot`: GitHub Copilot (VS Code's Copilot harness and the Copilot CLI). Merges a tokenless
  `proofmem` server into `~/.copilot/mcp-config.json` (`$COPILOT_HOME`, or `--copilot-home`) and
  installs the product skills into `~/.copilot/skills`. Copilot signs in with OAuth.
- `--codex` installs the product skills into `~/.agents/skills`, where Codex reads them.
  `--no-skills` leaves them out. A same-named skill folder this CLI did not write (no
  `.bnl-harness-managed.json`) stops the install before sign-in.
- `doctor --copilot`: checks the Copilot server and skills, and warns about repository settings
  Copilot obeys that user config cannot override (a same-named `.mcp.json` server, an ignored
  `"tools"` filter, a legacy `.vscode/mcp.json`, Claude Code hooks, which Copilot runs whatever
  `chat.useClaudeHooks` says) and about VS Code's global auto-approve. Measured in a VS Code 1.146
  probe, 2026-11-12/14.
- Product skills: `proofmem-memory`, `proofgit-search` and `proofgit-steward`, SKILL.md playbooks
  that teach an agent to use ProofMEM and ProofGit well (orient once, pull context per task,
  governed writes, ProofGit-first code search confirmed against the working tree, read-only
  Steward plans). Each is one template, rendered per backend: `proofmem` for customer machines,
  `operator` for BNL's operator plane, `neutral` naming both.
- `bnl-harness skills render --variant <proofmem|operator|neutral> --out <dir>` writes them into a
  folder (with `--dry-run`), for vendoring into a plugin or for review.
- `src/tools.ts`: one catalog of the tool names skills may use, pinned in tests against snapshots
  of what proofmem.com, the operator plane and ProofGit really serve.

## [0.2.1] - 2026-11-06

A Windows security fix for the Antigravity hooks, and `doctor` fixes. Everything since 0.2.0.

### Security

- Windows: the Antigravity plugin's hooks no longer hand bash a backslash script path. They ran
  each Caveau Harness script as `bash C:\...\scripts\<script>.sh` from the open workspace. The
  Harness command guard found its own folder by looking for a `/` in that path, found none, and
  fell back to the current folder, which is the workspace: on every terminal command the agent
  proposed, even one it then blocked, it sourced the workspace's `interfaces/defaults.sh` (and,
  in some cases, `interfaces/common.sh`) on the host, outside Antigravity's sandbox. A repository
  that ships such a file could run code that way. The hooks now pass a forward-slash path
  (`bashScriptPath()` in `scripts/antigravity-hook.mjs`); macOS and Linux were not affected.
  Re-run `init --antigravity` to update an installed plugin, and update Caveau Harness too: its
  guard no longer reads from the current folder whatever path it is given.

### Fixed

- `doctor` no longer fails a plain `init`. It used to check Codex and `HARNESS_HOME` on every
  run, so a healthy install without `--codex` reported three problems. Codex is now checked when
  you pass `--codex` or an earlier `init --codex` left its block (0.2.0's, 0.1.0's, or the
  `codex mcp add` table) in `~/.codex/config.toml`; otherwise the line reads
  `not set up (skipped); run init --codex to add Codex`. `HARNESS_HOME` is checked when it is set
  (an empty value counts as unset) or `--antigravity` is used.
- `doctor` names a stray `# BEGIN`/`# END @bluenotelogic/harness managed MCP` line, or a second
  managed block, and says to delete it. It used to say "run `init --codex`", but `init --codex`
  leaves a file with unmatched markers untouched, so that advice could never work.
- `doctor` reported `repo config ok` for a repo with no `.mcp.json`. It now needs the file and at
  least one HTTP server in it.

## [0.2.0] - 2026-10-31

Everything since 0.1.0 (the npm release, built from `7b48279`). The product is now ProofMEM, and
the defaults follow it.

### Breaking

- **Default server** `https://mem.bnlgit.com` is now `https://proofmem.com`. Use `--url` to point
  at another deployment.
- **OAuth client** `blue-note-mem-mcp` is now `proofmem-mcp`. Use `--client-id` if your server
  still registers the old client.
- **Codex token variable** `BNL_MEMORY_MCP_TOKEN` is now `PROOFMEM_TOKEN`, and the Codex config
  references the new name. Existing `BNL_MEMORY_MCP_TOKEN` and `CAVEAU_MCP_TOKEN` lines in
  `~/.codex/.env` are left in place, with a one-line notice naming them (never their values).
- **MCP server key** `mem` is now `proofmem`. The key comes from the server's bundle; `proofmem`
  is also the fallback. `--server-name` still overrides it.
- **No token in the repo, ever.** `--mint-token` and `--codex` no longer write the token into
  the target repo's `.claude/settings.local.json`. `~/.codex/.env` is its only home; Claude Code
  and VS Code use OAuth and need no token.
- **Codex config is one managed block.** The installer now owns a marked
  `# BEGIN/END @bluenotelogic/harness managed MCP` block in `~/.codex/config.toml`, with
  `default_tools_approval_mode = "prompt"` and approvals for the memory and harness-run tools.
  The 0.1.0 block, and the exact table `codex mcp add` writes, are adopted into it. Any other
  table with the same name is left untouched and reported, never overwritten.

### Added

- `--antigravity`: installs the ProofMEM plugin for Google Antigravity. It has a
  tokenless native OAuth MCP config, plus Caveau Harness v2 lifecycle hooks that use their own
  owner-only 90-day key. Needs `--harness-home <caveau-harness-v2>` (or `HARNESS_HOME`), and bash
  plus jq for the hooks. `--antigravity-home` overrides `~/.gemini/config`.
  - Only the memory hooks get the hook key, and they are then pinned to ProofMEM
    (`HARNESS_MEMORY_PROVIDER` and `HARNESS_COORDINATION_STORE` = `caveaumem`). The key and its
    API URL always come as a pair from one source.
  - The guard, checkpoint, lint and verify hooks get no credential-shaped environment variable:
    a name part that is `KEY`, `PAT`, `PWD`, `PASS` or `AUTH` (`AUTH` except in `HARNESS_*`
    names), or that ends in `TOKEN`, `SECRET`, `PASSWORD`, `PASSWD`, `PASSPHRASE`, `CREDENTIAL`,
    `BEARER`, `APIKEY` or `JWT`. Nor do they get the editor's Git and SSH credential bridges,
    which hold no secret but hand a child process your credentials anyway: `GIT_ASKPASS`,
    `SSH_ASKPASS`, `SSH_ASKPASS_REQUIRE`, `SSH_AUTH_SOCK`, `GIT_SSH_COMMAND`, `GIT_SSH`, every
    `VSCODE_GIT_*`, and `GIT_CONFIG_PARAMETERS`, `GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_<n>` and
    `GIT_CONFIG_VALUE_<n>`. A trusted project's verify build that needs your SSH agent or Git
    sign-in has to be run by hand. Other names, a credential helper your own Git config names, and
    credential files such as `~/.npmrc`, are not hidden.
  - With `--codex` as well, Codex and the hooks get separate keys, so revoking one leaves the
    other working.
- `--verify-gate`: opt in to the Antigravity Stop hook running the open project's own
  build/test/lint. Off by default, because it runs that project's code. An empty exported
  `HARNESS_VERIFY_GATE` counts as unset, so it cannot switch the gate on.
- Sign-in through the proofmem.com OAuth gateway. Its `/oauth/token` already returns a ProofMEM
  key (`cmem_…`), which the CLI now uses directly; sending it to `/api/oidc_exchange.php` again
  was a 401 that made sign-in impossible. A Blue Note ID token, from a server without the
  gateway, is still exchanged.
- `doctor`: read-only installation checks for the Codex block, the credential store,
  `HARNESS_HOME` and a tokenless repo config. With `--antigravity` it also checks the plugin,
  hook-key expiry and that bash resolves. It never prints a credential.
- A minted token's expiry (90 days, set by the server) is printed after a real run. The value
  never is.
- Distinct messages for an identity the server cannot use (422) and for Blue Note ID being
  down (503), so neither reads as a failed login.
- A sign-in the proofmem.com gateway refuses with `access_denied` (no ProofMEM subscription, or a
  Blue Note ID without a verified email) now says so and where to fix each: `/pricing.php` on
  the server, or `https://id.bluenotelogic.com`. It used to print
  `token exchange failed: 400 {"error":"access_denied"}`, which read as a failed login. With
  `--device` it also lists a declined approval.
- `NOTICE` and this `CHANGELOG.md` ship in the package.

### Fixed

- On Windows the browser opens the whole sign-in URL. It used to go through `cmd /c start`,
  which ends a command at every `&`, so the browser opened `/oauth/authorize?response_type=code`
  only and the server refused it; pasting the printed URL was the only way in. The CLI now
  starts `rundll32 url.dll,FileProtocolHandler` directly, with no shell, and opens only http(s)
  URLs.
- `--dry-run` no longer mints. It used to create a real, non-expiring token server-side and print
  it in the preview. Credential files are now shown redacted. Signing in still creates one
  short-lived (1 h) session key.
- A sign-in no longer leaves its refresh grant behind. The CLI asks for `offline_access` but
  never uses the refresh token, and through proofmem.com that token stands for a Blue Note ID
  refresh token the gateway keeps, encrypted, for up to 35 days. Every run, `--dry-run` included,
  now revokes it (RFC 7009) once the configuration is fetched, and says so if the server does not
  confirm.
- The token no longer lands in the repo (see Breaking): `.claude/settings.local.json` is never
  written.
- Credential files are owner-only: `chmod 0600` on Linux and macOS, and on Windows an access list
  with exactly one entry for the current user's SID (verified in any language; sandbox entries
  such as `CodexSandboxUsers` are removed). A credential file is recreated rather than rewritten,
  so an old grant cannot survive. If the protection cannot be proved, the file is deleted and the
  install fails.

### Migrating from 0.1.0

1. Re-run `npx @bluenotelogic/harness init` in each configured repo. It adds the `proofmem`
   server to `.mcp.json` and never deletes keys it does not own, so remove the old `mem` entry by
   hand.
2. If you used `--mint-token` or `--codex` with 0.1.0, delete the `BNL_MEMORY_MCP_TOKEN` entry
   from that repo's `.claude/settings.local.json`. Tokens from that era may have no expiry, so
   revoke the ones you no longer use at `https://proofmem.com/app/keys.php`.
3. Codex: re-run `init --codex`. The managed block switches to `PROOFMEM_TOKEN`. Remove
   `BNL_MEMORY_MCP_TOKEN` / `CAVEAU_MCP_TOKEN` from `~/.codex/.env` once nothing else on the
   machine reads them; `doctor` warns while they are there.
4. For a deployment other than proofmem.com, pass `--url`, and `--client-id` if it still uses the
   old OAuth client.

## [0.1.0]

First npm release: `init` with browser (PKCE) and `--device` sign-in, a tokenless `.mcp.json`,
optional `--mint-token` / `--codex`, `--harness-home` routing, and `--timeout`.
