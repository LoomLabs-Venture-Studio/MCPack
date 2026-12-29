# Security policy

## Report a vulnerability

Report it privately, through GitHub's form:
[report a vulnerability](https://github.com/LoomLabs-Venture-Studio/MCPack/security/advisories/new).
You need a GitHub account.

Don't open a public issue or pull request for it, and don't describe it anywhere else in public
before it is fixed.

Say which package and version you used, what you did, what happened and what you expected.
A small example that shows the problem helps. Leave real keys, tokens and data out of it.

This covers `@llvs/mcpack` and the two adapter packages in this repository,
`@llvs/mcpack-embeddings` and `@llvs/mcpack-oidc`.

## How a report is handled

A vulnerability in a released version is fixed before it is described in public. It is never
described first in an open issue, a plan or a state file. The
[publishing rule](CONTRIBUTING.md#publishing-rule) says what stays out of this repository.

## Supported versions

This table is for `@llvs/mcpack`. A fix ships as a new release, so update to the newest
release of your line.

| Version of `@llvs/mcpack` | Security fixes |
|---|---|
| 2.x | Yes, from the release of 2.0.0 |
| 1.1.x | Yes, for six months after the release of 2.0.0 |
| 1.0.x and older | No |
