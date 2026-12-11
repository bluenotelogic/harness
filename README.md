# ProofMEM + Caveau Harness (client)

The open-source client side of ProofMEM and its coding harness: the pieces that run on a
developer's own machine. Everything here is Apache-2.0, so you can read every hook
before it runs in your editor.

| Package | npm | What it does |
|---|---|---|
| [`packages/cli`](packages/cli) | `@bluenotelogic/harness` | The egress guard for AI coding agents (no account needed), ProofMEM sign-in and setup, ProofGit, and health checks. |

To install only the egress guard for Claude Code, with no account and no sign-in:

```sh
npx @bluenotelogic/harness init --egress-guard
```

Its rules are in [`packages/cli/assets/shared/egress-guard.mjs`](packages/cli/assets/shared/egress-guard.mjs):
read them before they run. What it refuses, how to set your allowlist, and its limits:
<https://caveauai.com/security/egress-guard>.

The CLI's `--antigravity` option (available now; it needs a Caveau Harness v2 checkout, set up
with our team in a guided Caveau Harness session) installs a
tokenless native OAuth MCP connection plus Caveau Harness v2 lifecycle, memory, command-safety,
and opt-in verification hooks.

The memory server itself is a separate, closed-source service. This repo only talks to
it over HTTPS.

## Develop

Requires Node 20 or newer. The same commands work on Windows, macOS and Linux, with no
bash or jq.

```sh
npm ci
npm test        # builds each package, then runs node --test
```

## Contributing and security

This repository is the public copy of the source. We develop in our own repository and
update this one at each npm release. Issues are welcome here. A pull request is reviewed
here; when we accept it, we apply it in our repository and credit you in the release notes.

- [CONTRIBUTING.md](CONTRIBUTING.md): how to send a change (DCO sign-off required).
- [SECURITY.md](SECURITY.md): how to report a vulnerability privately.

## License

Apache License 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
