# Security policy

## Reporting a vulnerability

Please report vulnerabilities privately, in either of two ways:

- through GitHub's private vulnerability reporting:
  [report a vulnerability](https://github.com/bluenotelogic/harness/security/advisories/new);
- by email to **security@bluenotelogic.com**.

Do not open a public issue for a security problem.

Include what you can of:

- the affected package and version (`npx @bluenotelogic/harness --version`);
- your operating system and Node version;
- steps to reproduce, and what an attacker could do with it.

We aim to acknowledge a report within 3 working days and to agree a disclosure date with
you. We will credit you in the release notes unless you would rather stay anonymous.

## What is in scope

This repository is the client that runs on your machine. Reports we especially want:

- a way for a repository's own files to redirect hook traffic, or the credential, to
  another host;
- a credential written anywhere other than the user-only credential file, or with
  permissions broader than the current user;
- a hook that blocks or breaks the editor instead of failing open.

Problems in the hosted memory service can go to the same address.

## Supported versions

Only the latest published release on each npm dist-tag (`latest` and `beta`) receives
security fixes.
