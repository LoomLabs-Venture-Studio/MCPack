---
phase: 18-gate-pipeline-and-declared-plans
plan: 16
status: complete
requirements: [REQ-v2-dev-approver, R-27]
decisions: [D-18-11, D-18-14, D-18-21, D-18-22]
---

# 18-16 Summary: `mcpack-approve`, the developer command-line approver

Branch `feature/18-16-mcpack-approve`, from `feat/18-gate-pipeline` at 92256c6 (not moved since). Node 22.23.3.

| Commit | What |
|---|---|
| f7963e2 | `feat(18-16): mcpack-approve, the developer command-line approver` |
| 7d662f9 | `test(18-16): mcpack-approve (AP-12, CLI-1 to CLI-4)` |
| e018f9a | `docs(18-16): mcpack-approve in the approvals page` |
| (this) | `docs(18-16): summary` |

Each commit typechecks (source and tests). As in 18-13 and 18-15, the `feat` commit dips below the coverage floor until the `test` commit follows.

## What changed

### `src/approver/cli.ts` (new): `runApproveCli(argv, io) → Promise<number>`

The library part. `io` is `{ stdout, stderr, env? }`: two `{ write(text) }` sinks, and the listener's `ListenerEnvironment` (`platform`, `uid`, `tmpdir`), which tests replace. It resolves with the exit code and never rejects: one outer catch reports anything unforeseen, and a failing stderr still gets its exit code.

The steps, in order:
1. **The arguments.** `node:util` `parseArgs`, strict, with `tokens` so that a repeated or empty option is a usage error. `--help`/`-h` prints `APPROVE_USAGE` and exits 0, whatever else is given. Then the command (`list`, `show`, `approve`, `deny`), its positional count, the hold ID (`isHoldId`, the client's rule), options that don't apply to the command, `--socket` with `--url`, a missing `--token-file`, `--status` (one of `HOLD_STATUSES`) and `--limit` (1 to `HOLD_PAGE_MAX`). Nothing is read or sent before all of this passes.
2. **The platform.** On `win32`, the listener's `POSIX_ONLY_MESSAGE` (without its `MCPack: ` prefix), exit 1.
3. **The socket** (unless `--url`): `--socket`, or `defaultApproverSocketPath(env)` (the listener's own rule, imported), resolved to an absolute path. `checkSocket` (the client's own check) runs **before the token file is even read**, and the client runs it again before each request.
4. **The token**: `readDeveloperToken(--token-file, env.uid)`, the developer approver's own checks (regular file, not a symlink, own user, no group or other bits, one token of 43 to 512 base64url characters). Never from argv or the environment.
5. **The client**: `createApproverClient({ socketPath | url, token }, env)`. A refusal here can only be about `--url` (the client's rule, unchanged), so it's a usage error (2).
6. **The command.**
   - `list`: one line per hold (ID, status, tool, kind, who asked), `No holds.` for none. When there's a next page, it prints `More: mcpack-approve list [--status …] [--limit …] --cursor …`.
   - `show`: the view's display lines and its statement digest.
   - `approve`/`deny`: fetch the view in the same run. Refuse when `--digest` is given and isn't the view's `statementDigest` (nothing decided). Otherwise print `Approving:`/`Denying:` and the view, and decide with that view's digest.

**Printing.**
- `renderView` uses the display fields only:
  - `requester` (with delegation hops), the statement's approver role(s), tenant, expiry and facts (a `TruncatedFact` as its size and keyed hash);
  - `requestDisplay`;
  - the plan's per-tool limits, usage and targets;
  - `agentStatement`, labelled as the agent's own;
  - `selfApproval`, `decided`, `refusal` and the statement digest.
- It never reads `request` or `requesterExact`.
- The answers are treated as untrusted in shape: a missing or mistyped field prints as text, and dynamic keys (tool names in `plan.limits`) are read as own properties only.

**`forTerminal`.** Every string from the API, including IDs, tool names, roles, reasons, cursors and error text, goes through it. It applies `display.ts`'s `escapeForDisplay` between backslashes, so:
- every control character (so ESC and with it every ANSI sequence), BiDi control and invisible character becomes a visible `\u{…}`, with `requestDisplay`'s character set;
- backslashes are not doubled, so the API's already-escaped display fields read the same, and a second pass changes nothing.

Numbers and booleans print as they are; anything else prints as escaped JSON. Times print as ISO when they're safe integers in range.

**Errors.** One line each on stderr, prefixed `mcpack-approve: `. An MCPack message loses its `MCPack: ` prefix; those messages are fixed text and never hold the token. Any other error is named by its kind only (`unexpected failure (Error)`), never its message. A refused decision prints its reason, with a short hint for the common ones.

### `src/bin/mcpack-approve.ts` (new)

`#!/usr/bin/env node`, then `process.exitCode = await runApproveCli(process.argv.slice(2), { stdout: process.stdout, stderr: process.stderr })`. The normal build compiles it to `dist/bin/mcpack-approve.js`, and `tsc` keeps the shebang as line 1.

### `package.json`

`"bin": { "mcpack-approve": "dist/bin/mcpack-approve.js" }`, and nothing else. No dependencies; `files` already ships `dist`.
- `npm pack --dry-run` lists `dist/bin/mcpack-approve.js` with no warnings.
- Installed from the packed tarball into a scratch project, `node_modules/.bin/mcpack-approve --help` exits 0.

### `src/approver/listener.ts` and `src/approver/client.ts`: helper exports only

- `listener.ts`:
  - `currentEnvironment` is exported;
  - `defaultApproverSocketPath(env)` is new, and `readListenerOptions` now calls it, so the rule exists once.
- `client.ts`:
  - `isHoldId(value)` is new, and `holdPath` now uses it;
  - `checkSocket` is exported (its doc says the CLI runs it before reading its token file).
- No behaviour changes. The existing listener and client tests cover both paths unchanged.

### `docs/approvals.md`

A new section, "The developer CLI: `mcpack-approve`", before "What MCPack records":
- the TM-64 warning admonition (T-18-16-01, why the static approver is local-only and off by default);
- install and run, with POSIX only;
- pairing it with `developerApprover`, a umask-077 token-file one-liner, and the default socket path (with the `TMPDIR` caveat);
- the commands and options tables (no token option, no `--reason`);
- deciding what you reviewed (`--digest`, repeat versus other decision, a refused run);
- what it prints and the escaping;
- the token file and socket rules (JWTs are refused; verified approvers use connectors);
- the exit-status table.

The `developerApprover` config subsection links to the new section. README and `docs/docs.md` are untouched.

## The CLI surface

**Commands**

| Command | What it does |
|---|---|
| `list` | The holds this approver may decide, one line each; every status unless `--status`; prints the next page's command. |
| `show <hold>` | The view's display fields and its statement digest. |
| `approve <hold>` | Fetch the view, print it, approve with its statement digest (or refuse if `--digest` differs). |
| `deny <hold>` | The same, denying. |
| `--help`, `-h` | Print the usage, exit 0. |

**Options**

| Option | Commands | Meaning |
|---|---|---|
| `--token-file <path>` | all (required) | The token file, under `readDeveloperToken`'s checks. |
| `--socket <path>` | all | The approver socket; default `<os tmpdir>/mcpack-<uid>/approver.sock` (`defaultApproverSocketPath`). |
| `--url <url>` | all | Instead of the socket: the client's URL rule (`https:`, or `http:` to a loopback host). |
| `--status <status>` | `list` | One `HoldStatus`. |
| `--limit <n>` | `list` | 1 to 100. |
| `--cursor <cursor>` | `list` | The next page. |
| `--digest <digest>` | `approve`, `deny` | The reviewed statement digest; a mismatch decides nothing. |

**Exit codes** (`APPROVE_EXIT`, frozen)

| Code | Meaning |
|---|---|
| 0 | Done: listed or shown; the decision recorded (an approval's run started, or a plan approved); a repeat of the same decision (the queue's idempotent answer). |
| 1 | Refused or failed: unknown hold, `--digest` mismatch, a refused decision (`already_decided`, `self_approval`, `expired`, …), an approval whose run was refused at its checks, an unsafe socket or token file, 401, unreachable or unexpected answers, Windows, anything unforeseen. |
| 2 | Usage error: command, positionals, hold ID, unknown/repeated/empty/inapplicable options, `--status`, `--limit`, `--socket` with `--url`, a `--url` the client refuses, no `--token-file`. Nothing is sent. |

## Tests: `test/cli-approve.test.ts` (26)

Every run goes through `cli()`, which asserts three things:
- no token any test wrote appears in stdout or stderr;
- no raw C0 (except newline), DEL, C1, soft hyphen, ALM, zero-width, separator, BiDi or BOM character appears in either;
- every stderr line starts with `mcpack-approve: `.

The deployments are served (`assemble` + `startAssembled` + `servingSurface`, enforce mode, the rulebook, a test memory store) with the real approver listener on a socket in a fresh 0700 directory. Everything runs in process, with no spawned processes. Describe blocks have 30 s timeouts. No client or deadline is shortened (the client's default is 30 s).

**AP-12 and CLI-4 (10)**
- `AP-12`: through a deployment with `developerApprover`, `list --status pending` prints the hold. `show` prints exactly the expected lines: requester, role, tenant, expiry, every fact, `requestDisplay`, the plan, the agent's words, and the digest equal to the queue's. `approve --digest` prints `Approving:` plus the same lines plus `Approved …; its status is now executing.`. After `runsIdle`, the handler ran exactly once. `show` then says completed and decided, with no requester; `list` says completed.
- `already_decided`: the other decision on an approved hold and on a denied hold is refused (exit 1, the hint). A repeat of the same approval answers `completed` (exit 0, rule AR 6). The call ran once.
- `deny`: exit 0, `denied`, the call never runs.
- `--digest`: another hold's digest is refused for `approve` and `deny` (exit 1, nothing decided); the right one decides.
- A run refused at its checks (`callerStatus` false): exit 1, `caller_inactive`, no run; `show` prints `run refused`.
- An unknown hold: exit 1 for `show`, `approve` and `deny`.
- `CLI-4`: the `approval` evidence of a CLI approval and of a CLI denial both have `approverKind: 'static'` and role `finance`; so does the `authorized` record of the run.
- `--url`: the same over the listener's loopback TCP. Four URLs the client refuses (non-loopback `http:`, `ftp:`, credentials, not a URL) exit 2.
- The default socket path: a listener at `defaultApproverSocketPath({ uid, tmpdir })`, found by the CLI without `--socket`; the `uid` undefined form.
- `--limit 1` and `--cursor` page through two holds, using the printed next-page command.

**CLI-1 (2)**
- Against a recording fake API, after one good request: a 0755 directory, a symlinked socket, a symlinked directory, another owner (`uid` stub) and a missing socket each exit 1 with the client's `no token was sent` message, for all four commands. The recorder saw only the good request's header.
- A real deployment's listener whose directory is opened to 0755 after start: refused, and the hold stays pending.

**CLI-2 (2)**
- A 0644 token file: exit 1, the listener's exact mode message, the token absent, nothing sent.
- A symlink, a directory, a missing file and a malformed token: the same.

**CLI-3 (2)**
- `identity.resources.mcp` with `developerApprover` is refused at startup.
- An HTTP deployment (verifier, `resources.mcp` and `resources.approver`, no developer approver) with ALICE's hold: the static token gets `HTTP 401 (invalid_token)` and exit 1 for all four commands. The hold stays pending for BOB, nothing runs, and there's no approval evidence.

**Terminal safety (4)**
- **A real hold.** The requester's subject carries an ANSI colour and U+202E, its client ID an OSC 8 link ending in `ESC \`, its delegation hop U+2066, and the `memo` argument ESC, U+202E and U+0085, all written as `\u` escapes in the source. `list`, `show` and `approve` print them as escapes: the server's `\u{1b}`, and JSON's `\u001b` inside `requestDisplay`. The call runs with the exact memo.
- **A hostile fake API.** Raw ESC, BiDi, C1, U+2028, U+061C, soft hyphen, BOM and NUL appear in every field, a fact key, the cursor and a refusal reason. Plan tools are `constructor` and a number. `request` and `requesterExact` carry markers. The exact expected `list` and `show` output shows every string escaped and neither marker. The refusal reason is escaped, and a `--digest` mismatch escapes the server's digest.
- **Malformed answers.** A view with no statement digest decides nothing (exit 1). A 500 with an ANSI error body gives `http_error`, and a wrong-shape list gives `bad_response`.
- **`forTerminal` itself.** It escapes ESC, BiDi, C1, zero-width, newline and tab; it keeps backslashes; it is idempotent, and leaves `escapeForDisplay`'s output unchanged.

**Usage, help, platform, exit codes (5)**
- `APPROVE_EXIT` is `{ ok: 0, refused: 1, usage: 2 }`, frozen, and the usage text states it.
- `--help`, `-h`, `list --help` and `approve nope! -h` all print the usage, exit 0. Every usage line is at most 80 columns.
- 27 usage errors, each exit 2 with its exact message and nothing on stdout:
  - commands and positionals, including an ANSI command name, escaped;
  - hold IDs;
  - unknown options, including `--token SECRETVALUE`, `--token=SECRETVALUE` (not repeated) and `deny --reason`;
  - a missing value, an ambiguous value, repeated and empty options, and options that don't apply to the command;
  - no `--token-file`, and `--socket` with `--url`;
  - bad `--status` and `--limit` values (`0`, `101`, `1e2`, `05`).
- Windows: every command exits 1 with the POSIX-only message before anything is read; `--help` still works.
- A closed stdout gives `unexpected failure (Error)` (whose message held the token: not printed), and a thrown string gives `(string)`. `--help` to a closed stdout exits 1. With stderr closed too, the exit codes are unchanged and nothing rejects.

**The bin shim (1)**
- Imported with a stubbed `process.argv` (`frobnicate`, then `vi.resetModules()` and `--help`), with stdout and stderr spied: `process.exitCode` is 2, then 0, and the output is exact. `process.argv` and `process.exitCode` are restored.
- Not excluded from coverage: 1/1 statements. `cli.ts` is at 172/172 statements and 157/157 branches.

## Deviations, and decisions for the CTO

1. **No `--reason` on `deny`.** The v0 decision route takes only `decision`, `statementDigest` and `attestation`, and refuses any other key (400; 18-13, accepted; 18-15 deviation 1). `--reason` is an unknown option (usage error), as the docs say.
2. **The token file takes the developer approver's token format only.** Reusing `readDeveloperToken` unchanged (as instructed) means 43 to 512 base64url characters, so a JWT (with dots) is refused. ADR-004 decision 10 says that with a verified token the CLI "is an ordinary approver". An opaque verified token in that format works, but a JWT does not.
   - The docs say so and point verified approvers to connectors and `createApproverClient`.
   - **CTO:** accept for Phase 18? Supporting JWTs means splitting `readDeveloperToken` into the file checks and the format check (a `listener.ts` refactor beyond "export a helper"), with the client's `b64token` rule for the CLI.
3. **The socket is checked before the token file is read**, not only before the token is sent.
   - This is stricter than decision 10's "before it sends a token". It needed `checkSocket` exported.
   - It is also what lets CLI-1's other-owner case test the socket check: with the `uid` stubbed, `readDeveloperToken`'s owner check would otherwise refuse first.
   - The client still checks before each request.
4. **Helper exports:** `currentEnvironment` and `defaultApproverSocketPath` (`listener.ts`), `isHoldId` and `checkSocket` (`client.ts`). None is on the package entry.
5. **`runApproveCli` is not on the package entry.**
   - `src/index.ts` is outside this plan's files (and 18-18 is editing it).
   - With `exports` limited to `"."`, only the bin reaches the CLI.
   - **CTO:** export it (with `APPROVE_EXIT`) for embedding, in 18-21?
6. **`list` without `--status` lists every status**, matching the v0 route's default, not only pending. The help and docs say so; `--status pending` gives the queue.
7. **A repeat of the same decision exits 0.** The queue answers it idempotently with the current status (rule AR 6). The other decision on a decided hold is `already_decided` (exit 1).
8. **An approval whose run is refused at its checks exits 1** ("the call will not run"), although the approval itself is recorded. A script then knows nothing ran. Re-running gives exit 0 (the repeat).
9. **`approve` without `--digest` decides on the hold as it is now** (as the brief says), and prints what it decided. `--digest` is the way to bind to what `show` showed. The statement can't change while a hold is pending, so a mismatch means the digest is from another hold, or is stale or mistyped.
10. **`forTerminal` doesn't double backslashes.** Doubling them would garble `requestDisplay`'s JSON escapes (`\"`, `\u001b`) and the API's own `\u{…}`.
    - The trade-off: in a field the API doesn't escape (tool names, roles, the digest: all deployment-controlled), a literal `\u{202e}` text would look like an escape.
    - Agent-controlled text can't do that: the API's display fields double backslashes before escaping.
    - No raw character reaches the terminal either way.
11. **A `--url` refusal is reported after the token file is read**, because `createApproverClient` validates the URL and needs the token. It is still exit 2, and nothing is sent.
12. **The bin loads `listener.ts`** for `POSIX_ONLY_MESSAGE`, `readDeveloperToken` and the default-path rule, as `client.ts` already does. That brings in `@modelcontextprotocol/server`, the required peer. This is no change for installs; the bin just doesn't start without the peer.

## ADR-004 change log for Phase 20 (D-18-14)

- **Decision 10, the developer command-line approver.**
  - `mcpack-approve` (a `bin` in core) with `list`, `show <hold>`, `approve <hold>`, `deny <hold>` and `--help`.
  - The token comes only from `--token-file`, under the developer approver's file checks and format: 0600 or stricter, own user, a regular file, not a symlink, 43 to 512 base64url characters. Never from argv or the environment.
  - The socket check (decision 10's rule) runs before the token file is read and before each request.
  - `approve`/`deny` decide with the statement digest of a view fetched in the same run; `--digest` pins a reviewed statement.
  - No decision reason (the v0 route has none).
  - Exit codes 0, 1 and 2.
  - POSIX only (change-log item 8).
  - Output escaped as `requestDisplay`.
- **Decision 10, "with a verified token it is an ordinary approver":** in Phase 18 the CLI reads only the developer approver's token format, so JWT-format verified tokens are refused (deviation 2). Verified approvers use connectors and `createApproverClient`.
- No contract type changes.

## Public API and package additions

- **`package.json` `bin.mcpack-approve`** (board-visible item 3, now concrete).
- Internal module exports, not on the package entry: `runApproveCli`, `ApproveCliIo`, `APPROVE_EXIT`, `APPROVE_USAGE`, `forTerminal` (`src/approver/cli.ts`), plus the helpers in deviation 4.
- No new dependencies (root `dependencies` stay empty) and no environment variables. The CLI reads none.

## Carry items

- **18-21:**
  - README and `docs/docs.md`: mention `mcpack-approve` and link to `docs/approvals.md#the-developer-cli-mcpack-approve`.
  - The 2.0 upgrade notes: the new `bin`.
  - The board-visible list: item 3 (the bin), with T-18-16-01 / TM-64.
- **CTO decisions:** deviation 2 (JWT tokens), deviation 5 (export `runApproveCli`), deviation 6 (`list` default status).
- **Later option:** `--attestation` for `approve`/`deny`, if a developer setup wants to sign decisions (the route accepts one).

## Gates (Node 22.23.3, head e018f9a)

- `npm run typecheck`, `npm run typecheck:test` and `npm run build` pass. `cmp README.md docs/docs.md` reports no difference. `npm run check:invisible`: 185 files clean.
- `npm run test:coverage`: 65 files, 2,969 tests pass (2,943 before, plus 26).
  - Statements 99.83% (7,472 / 7,484; branch baseline 99.83%), branches 98.74%, functions 99.66%, lines 100%.
  - `src/approver/cli.ts` is at 172/172 statements and 157/157 branches; `src/bin/mcpack-approve.ts` at 1/1, not excluded.
  - The 12 uncovered statements are the same 12 as before (`listener.ts`'s last-resort `catch` and 11 in files this plan doesn't touch).
- `npm --prefix packages/mcpack-oidc run test:coverage`: 416 tests, 100% statements (unchanged).
- The plan's whole verify loop exits 0:
  - `npm pack --dry-run` lists `dist/bin/mcpack-approve.js` (no warnings);
  - line 1 of `dist/bin/mcpack-approve.js` is `#!/usr/bin/env node`;
  - `node dist/bin/mcpack-approve.js --help` exits 0;
  - the `package.json` check passes (no dependencies, the `bin` entry);
  - `AP-12`, `CLI-1`, `CLI-2`, `CLI-3` and `CLI-4` are found in `test/`.
- The packed tarball installed into a scratch project: `node_modules/.bin/mcpack-approve --help` exits 0, and `list` without `--token-file` exits 2.
- The `feat` commit alone typechecks (source and tests), and the approver API and connector suites pass on it (60 tests).
- `npx tsx test/harness/ph2-timing.ts` exits 0 (PASS, 3 repeats of 1,000 calls per class).
- `npx tsx test/harness/latency-v2.ts --gated --quick`, two runs, both exit 0. Not judged.

  | Run | Gp′ − B1′ HL, N=1 | N=32 | G0′ − B1′ HL, N=1 | N=32 |
  |---|---|---|---|---|
  | 1 | 0.34 ms | 21.982 ms | 0.141 ms | 2.639 ms |
  | 2 | 0.31 ms | 24.952 ms | 0.145 ms | 0.852 ms |

  The machine was shared (load average 1.5 rising to 3.3, with 18-18 in parallel). Run 1's ungated N=32 figure is above the board's 2 ms line and run 2's isn't; earlier plans' quick runs vary the same way (0.22 to 2.96 ms). Nothing in this plan is on a call's path.
- Privacy: the grep over tracked files, the new files and every commit message prints nothing. There are no absolute local paths, and no raw invisible or BiDi characters (the tests write them all as `\u` escapes).
