# Contributing

Thanks for helping. A few rules keep this client trustworthy, because it runs inside
people's editors with access to their code.

## Sign off your commits (DCO)

Every commit must carry a `Signed-off-by` line, certifying the
[Developer Certificate of Origin](https://developercertificate.org/):

```sh
git commit -s -m "fix(cli): ..."
```

## Before you open a pull request

1. `npm ci && npm test` passes on your machine.
2. New behaviour has a `node --test` test next to the code it covers.
3. It works on Windows, macOS and Linux. Use Node APIs, never shell out to bash, jq or
   other tools that are missing on a stock Windows machine.
4. Hooks fail open. A hook that cannot reach the server must exit 0 quickly and leave
   the editor working.
5. No credential is ever written to a file inside a repository, and no repository file
   may change which host the client sends a credential to.

## Commit messages

Use [Conventional Commits](https://www.conventionalcommits.org/): `feat(cli): ...`,
`fix(hooks): ...`, `docs: ...`, scoped to the package you changed.

## How pull requests are handled

This GitHub repository is the public copy of the source, updated at each npm release. We
review your pull request here; when we accept it, we apply it in our own repository, keep
your authorship and sign-off, and credit you in the release notes. The next release then
brings it back to this repository.

The egress guard (`packages/cli/assets/shared/egress-guard.mjs`) is copied from another of
our projects; `VENDORED-egress-guard.json` next to it records the commit it came from.
Propose guard changes here all the same, and we carry them over.

## Licence

By contributing you agree that your contribution is licensed under the Apache License
2.0, the licence of this repository.
