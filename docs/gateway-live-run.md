# A live run of one gate with Stripe and Linear (v2.0)

This page is the runbook for a live run of [proxy mode](proxy.md) with several tool servers. One gate stands in front of two public stdio servers (a Node one and a Python one), a server over HTTPS that runs as its own user, [Stripe's](https://docs.stripe.com/mcp) and [Linear's](https://linear.app/docs/mcp) hosted MCP servers, and one tool of its own. It runs in a Linux container, first in watch mode and then in [enforce mode](enforce-mode.md) through the documented grant and launcher.

> **Status.** The run passed on 2027-01-01 (UTC) with real keys, for a Stripe test environment and a project in a Linear workspace: every step but `c2`, which is for the stand-ins only. Stripe and Linear, asked without MCPack afterwards, had one customer and one issue from it. It also passes against local stand-ins. It has run on one machine only, with Docker Desktop on macOS. The tool names and argument shapes are the hosted servers' own, as they listed them on 2026-12-30; the run checks each shape against the real schema before it uses it. The stand-ins' answers are made up.

## What it shows

Each step prints one line, `PASS` or `FAIL` with why. The command exits 0 only if every step passed.

| Line | What held |
|---|---|
| `setup` | Only root can read `/keys`, where the two key files are mounted: the accounts `mcpack-agent`, `mcpack-tools` and `mcpack-gate` try and are refused. The Stripe key is a test-mode key, the Linear key begins with `lin_api_`, and the two differ. The keys are in `/run/mcpack-keys`, in memory, mode 600. In the Linear workspace exactly one project has the name you gave, and it has one team; both names are printed. Every source was pinned by `mcpack manifest pins`. |
| `a` | Watch mode: the gate's startup lines, a search that lists every tool the run uses, and one harmless call to each source. |
| `b` | Enforce mode: the separate-OS-user check passed. The agent declared one plan over Stripe, Linear and the gate's own tool. |
| `c` | After reading a Stripe customer, creating a Linear issue was held, and a Stripe write was held by its own rule. One was approved and one denied with `mcpack-approve`. Linear shows the issue once; Stripe does not show the denied customer. |
| `c2` | Against the stand-ins only: an issue for another project was refused by MCPack's own rule, and never reached the server. |
| `d` | A new credential for the server over HTTPS ended what waited for it. What waited for Linear stayed. |
| `e` | With one stdio server killed, its call was never sent. The others answered. |
| `f` | A server was added with a higher generation and taken out again. |
| `g` | The agent's account can't read the keys, the mounted key files, the tokens or the manifest, or list `/keys`, the journal or the directories in memory. |
| `h` | With a wrong key for Stripe and then for Linear, the server answered HTTP 401 or 403 and the gate didn't start. With that made-up key in a file on the disk, `secrets` refused the start. The lines the operator sees are printed; they hold no key. |
| `i` | `mcpack journal verify` passed, the records name the right server, and no key, token or customer text is in the logs, the journal or the evidence. |
| `j` | No file on the container's own disk holds a key, a token or a private key of the run. |

## Where the keys go

Enforce mode refuses a key or credential that is on a disk ([keys at rest](enforce-mode.md#keys-at-rest)). So the run copies each one into memory and writes none to the container's own disk. `run.sh` mounts `/run` with `--tmpfs`; `/dev/shm` is Docker's own.

| In memory | Owner and mode | Holds |
|---|---|---|
| `/run/mcpack-keys` | mcpack-gate 0700 | `keys.json`, the gate's copies of the three credentials |
| `/run/mcpack-tool` | mcpack-tools 0700 | The HTTPS server's own copy of its credential, and `key.pem` |
| `/dev/shm/mcpack-approver` | mcpack-gate 0700 | The approver's token |

`run.sh` mounts your two key files read-only into `/keys`, which only root may enter (mode 0700). The mode of the mounted file is not enough: on Docker Desktop every account of the container can read it.

The certificates are made in `/run/mcpack-new`, and the CA's private key is deleted there. The manifest, the journal, `tokens.json` (digests only) and the certificates stay on the disk. The launcher sets `ulimit -c 0`, and the gate's `enforce` settings state `noSecretReadableFromDisk`. Your two key files stay where you put them, on your own disk.

## What it makes, and what it won't do

- At most 5 Stripe customers and 5 Linear issues in a run, all named `MCPack live run <date>`. A passing run makes 1 customer and 1 issue.
- Nothing is deleted. The run calls only reads, "create a customer" and "create an issue".
- Before anything is sent it refuses: a Stripe key that doesn't begin with `sk_test_` or `rk_test_`; a Linear key that doesn't begin with `lin_api_`; the same key in both files; and a live Stripe key in either.
- At every end it prints a `made:` line: what was made and what may have been made (sent or approved, with no answer that says so).
- **Linear: one project.** You name it with `--linear-project`; there is no default. Set-up asks Linear's GraphQL API for the organisation's name and the projects of that name (compared without case), and stops before anything is made unless there is exactly one and it has exactly one team. After that the run's own guard lets two calls through: `ListIssues` with the view of that project, and `CreateIssue` with exactly a title that begins with the run's name, a description, that project and that team. Everything else is refused, `ListTeams` included.
- **MCPack holds the limit too.** The rulebook gives `linear.CreateIssue` a [target](enforce-mode.md) at `/project/id` whose only allowed value is that project, and the agent's role has no Linear tool but `CreateIssue` and `ListIssues`. `ListIssues` has no target: only the run's own guard keeps it to the project.
- It searches what it prints and writes for both keys, and fails if it finds one.

## What you need

- Docker, and this repository with `npm ci` run.
- **A Stripe key of a test environment** (a sandbox), made for an AI agent. Stripe says that [from 11 January 2027 its MCP server no longer accepts full-access secret keys or restricted keys that aren't agent keys](https://docs.stripe.com/mcp). It needs to read the account and to read and write customers.
- **A personal API key of Linear** that may read and create issues, and a project in that workspace for the run, with one team.
- Each key alone in a file of its own, outside the repository, readable by you only (`chmod 600`).

## The command

```sh
test/harness/gateway-live/run.sh --stripe-key /path/to/stripe-key --linear-key /path/to/linear-key --linear-project <name>
```

It builds MCPack, packs it with `npm pack`, builds the container (Debian bookworm with Node 22.23.3, the image pinned by digest; the npm and Python packages pinned by hash, the Debian packages not) and runs it. The key files are mounted read-only. With `--stand-in`, `run.sh` makes two made-up key files in a temporary folder and mounts them the same way.

Without keys and without a network at run time, against stand-ins:

```sh
test/harness/gateway-live/run.sh --stand-in
```

`--no-cache` builds the container from nothing. `--stand-in --fault <name>` plants one fault, and the run must then fail: `live-key` (a live Stripe key), `swapped-keys` (each key file in the other's place), `two-projects` (two projects of the name), `other-project` (an issue for another project, which the run's guard refuses), `over-budget`, `leak-key` (a key about to be printed), `delete` (a call that deletes) and `approve-denied` (the approver approves what should be denied).

## Reading the output

- Lines that start with `gate:` are what the gate writes on stderr. MCPack warns that the journal is on a container's writable layer, and may warn that its disk is slow; both are expected here. It may also warn that keys in memory could reach this machine's disk (swap or core dumps of the Docker machine: [keys at rest](enforce-mode.md#keys-at-rest)). The warning about the size of held calls is left out.
- A `FAIL` at `a` that says the run's arguments don't fit a tool means a hosted server's schema differs from the run's guess. It prints the schema. It is not a fault in MCPack.
- After a `FAIL` of a set-up step, or of `a` or `b`, the run stops.

## Clean up

The container and everything in it, the journal included, is removed when the command ends. Then:

1. `docker rmi mcpack-gateway-live`.
2. Delete the two key files, and revoke both keys in Stripe and Linear.
3. What was made stays. In the Linear project, delete the issues named `MCPack live run <date>`. In the Stripe sandbox, delete the customers named `MCPack live run <date>`.

### After an interrupted run

Ctrl-C or `docker stop` ends the run; it prints `the run was stopped` and the `made:` line. While the run waits for one of its own commands, that can take until the command ends. `docker stop` kills the container after 10 seconds, and then there is no line. Killing the `docker` command itself leaves the container running to its end.

Whatever was made or may have been made stays. The date is the run's, in UTC. Search the Stripe sandbox's customers for the name `MCPack live run <date>` (their e-mail addresses begin with `mcpack-live-`), and the Linear project for issues of that title. A held call that was never approved made nothing: it went away with the container.
