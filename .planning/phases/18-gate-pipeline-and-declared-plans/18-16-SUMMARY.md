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
| 7e34582 | `docs(18-16): summary` |
| 5a45a26 | `feat(18-16): verified approver tokens in mcpack-approve` (review round 1) |
| 909e2a6 | `test(18-16): verified approver tokens, malformed bearers, the token-file cap` (review round 1) |
| 393ac9d | `docs(18-16): two ways to use mcpack-approve` (review round 1) |
| (this) | `docs(18-16): review round 1 in the summary` |

Each commit typechecks (source and tests). As in 18-13 and 18-15, the `feat` commit dips below the coverage floor until the `test` commit follows.

## What changed

### `src/approver/cli.ts` (new): `runApproveCli(argv, io) → Promise<number>`

The library part. `io` is `{ stdout, stderr, env? }`: two `{ write(text) }` sinks, and the listener's `ListenerEnvironment` (`platform`, `uid`, `tmpdir`), which tests replace. It resolves with the exit code and never rejects: one outer catch reports anything unforeseen, and a failing stderr still gets its exit code.

The steps, in order:
1. **The arguments.** `node:util` `parseArgs`, strict, with `tokens` so that a repeated or empty option is a usage error. `--help`/`-h` prints `APPROVE_USAGE` and exits 0, whatever else is given. Then the command (`list`, `show`, `approve`, `deny`), its positional count, the hold ID (`isHoldId`, the client's rule), options that don't apply to the command, `--socket` with `--url`, a missing `--token-file`, `--status` (one of `HOLD_STATUSES`) and `--limit` (1 to `HOLD_PAGE_MAX`). Nothing is read or sent before all of this passes.
2. **The platform.** On `win32`, the listener's `POSIX_ONLY_MESSAGE` (without its `MCPack: ` prefix), exit 1.
3. **The socket** (unless `--url`): `--socket`, or `defaultApproverSocketPath(env)` (the listener's own rule, imported), resolved to an absolute path. `checkSocket` (the client's own check) runs **before the token file is even read**, and the client runs it again before each request.
4. **The token**: `readPrivateTokenFile(--token-file, env.uid)` (regular file, not a symlink, own user, no group or other bits, at most 16 KiB), then the client's `isBearer` (RFC 6750 `b64token`, at most 8,192 characters). That accepts a verified approver token or the developer approver's static token (review round 1; it was `readDeveloperToken` before). Never from argv or the environment.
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
| `--token-file <path>` | all (required) | The token file: `readPrivateTokenFile`'s checks, then one bearer token (verified, or the developer approver's). |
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
2. **Resolved in review round 1: verified tokens work.** Round 0 reused `readDeveloperToken` unchanged, so only the developer approver's format (43 to 512 base64url characters) was accepted and JWTs were refused, against ADR-004 decision 10 ("with a verified token it is an ordinary approver").
   - `readDeveloperToken` is now split into `readPrivateTokenFile` (the file checks, a 16 KiB cap, `trim`) and the developer format check, which the listener applies as before.
   - The CLI reads through `readPrivateTokenFile` and checks the client's `isBearer` (at most 8,192 characters).
   - Details are in "Review round 1" below.
3. **The socket is checked before the token file is read**, not only before the token is sent.
   - This is stricter than decision 10's "before it sends a token". It needed `checkSocket` exported.
   - It is also what lets CLI-1's other-owner case test the socket check: with the `uid` stubbed, `readDeveloperToken`'s owner check would otherwise refuse first.
   - The client still checks before each request.
4. **Helper exports:** `currentEnvironment` and `defaultApproverSocketPath` (`listener.ts`), `isHoldId` and `checkSocket` (`client.ts`). None is on the package entry.
5. **`runApproveCli` is not on the package entry.** With `exports` limited to `"."`, only the bin reaches the CLI. **Settled in review round 1:** it stays unexported. The bin is the interface, and library users have `createApproverClient`.
6. **`list` without `--status` lists every status**, matching the v0 route's default, not only pending. The help and docs say so; `--status pending` gives the queue. **Settled in review round 1:** kept.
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
  - The token comes only from `--token-file`, under the developer approver's file checks (0600 or stricter, own user, a regular file, not a symlink, at most 16 KiB). It is one RFC 6750 bearer token of at most 8,192 characters: a verified approver token, or the developer approver's static token. Never from argv or the environment.
  - The socket check (decision 10's rule) runs before the token file is read and before each request.
  - `approve`/`deny` decide with the statement digest of a view fetched in the same run; `--digest` pins a reviewed statement.
  - No decision reason (the v0 route has none).
  - Exit codes 0, 1 and 2.
  - POSIX only (change-log item 8).
  - Output escaped as `requestDisplay`.
- **Decision 10, "with a verified token it is an ordinary approver":** met. A verified approver token (a JWT included) in the token file makes the CLI an ordinary approver (`approverKind: 'verified'`), against any deployment serving the approver API with a verifier (review round 1).
- **The developer approver's token file** is read under a 16 KiB cap (`TOKEN_FILE_MAX_BYTES`). A larger file is refused at listener start with its own message (review round 1).
- No contract type changes.

## Public API and package additions

- **`package.json` `bin.mcpack-approve`** (board-visible item 3, now concrete).
- Internal module exports, not on the package entry: `runApproveCli`, `ApproveCliIo`, `APPROVE_EXIT`, `APPROVE_USAGE`, `forTerminal` (`src/approver/cli.ts`), the helpers in deviation 4, and from review round 1 `readPrivateTokenFile` and `TOKEN_FILE_MAX_BYTES` (`listener.ts`), `isBearer` and `MAX_TOKEN_CHARS` (`client.ts`).
- No new dependencies (root `dependencies` stay empty) and no environment variables. The CLI reads none.

## Carry items

- **18-21:**
  - README and `docs/docs.md`: mention `mcpack-approve` and link to `docs/approvals.md#the-developer-cli-mcpack-approve`.
  - The 2.0 upgrade notes: the new `bin`.
  - The board-visible list: item 3 (the bin), with T-18-16-01 / TM-64.
- **CTO decisions:** all three were taken in review round 1 (deviations 2, 5 and 6).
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

## Review round 1 (CTO review)

Approved apart from one required fix. The CTO's decisions:

1. **Verified-token support (deviation 2): required.** ADR-004 decision 10 was accepted as written: "With a verified token it is an ordinary approver."
2. **Deviation 5:** `runApproveCli` stays unexported. The bin is the interface; library users have `createApproverClient`.
3. **Deviation 6:** `list` keeps showing every status, as the API does.

### What changed

**`src/approver/listener.ts` (5a45a26).** `readDeveloperToken` is split in two:
- **(a) `readPrivateTokenFile(path, uid?)`, exported.**
  - The file checks, unchanged: `lstat`, then `O_NOFOLLOW` and the same checks on the descriptor (regular file, not a symlink, own user, no group or other bits).
  - A size cap: `TOKEN_FILE_MAX_BYTES`, 16 KiB, exported. It is enforced by a bounded read of at most one byte past the cap, so a file that grows after the checks is still bounded.
  - The same `.trim()`, which covers the trailing newline.
  - The error texts are unchanged and never contain the contents. The one new text is `MCPack: the developer approver's token file is larger than 16384 bytes; it must hold one token.`
- **(b) `readDeveloperToken`** is (a) plus the developer format check, `/^[A-Za-z0-9_-]{43,512}$/`, with the same message as before.
- **The listener** still calls `readDeveloperToken` at start, so its behaviour is unchanged. The one difference is a token file over 16 KiB, which now gets the size message instead of the format message; it couldn't have held a valid developer token unless it was whitespace-padded.
- `test/approver-api.test.ts` is untouched, and AP-12's server side passes (the three approver suites: 94 tests).

**`src/approver/client.ts`.** `isBearer` (the RFC 6750 `b64token` rule, `BEARER`) and its bound `MAX_TOKEN_CHARS` are exported.

**`src/approver/cli.ts`.** The token is `readPrivateTokenFile(--token-file, env.uid)`, then `isBearer`. Otherwise the CLI refuses with exit 1 and `the approver token file must hold one bearer token: RFC 6750 characters, at most 8192` (never the token). The usage text and module doc name both token kinds.

**The bearer bound: 8,192 characters (8 KiB), the fallback.**
- Neither the approver API nor the HTTP edge has a token-length bound of its own:
  - the listener passes the `Authorization` header to the identity hook or the developer-token comparison;
  - the SDK's `verifyBearerToken` only splits it;
  - Node's default limit is 16 KiB for all headers together;
  - `@llvs/mcpack-oidc`'s `maxTokenBytes` (default 16,384, configurable from 1,024 to 65,536) is a verifier setting, not the API's.
- 8,192 is also the bound of `createApproverClient`, which the CLI sends through, so no larger token could be sent anyway.
- `b64token` characters are ASCII, so 8,192 characters is 8,192 bytes.

**`docs/approvals.md` (393ac9d).**
- The section's opening now gives the two ways:
  - **a verified approver token:** an ordinary approver, `roleMapping` and rule AR, `approverKind: 'verified'`, works with any deployment serving the approver API with a verifier, HTTP included;
  - **the developer approver's static token:** local only, `developerApprover` required, never with HTTP serving, `approverKind: 'static'`, TM-64.
- There are two new subsections, "With a verified approver token" (a token file, the bearer rule, MCP tokens refused, refreshing after a 401) and "With the developer approver" (the former "Pairing it with a deployment").
- The TM-64 warning now also covers any approver credential kept on the machine.
- The token-file bullet replaces "JWTs are refused" with the bearer rule and the 16 KiB cap, and notes that the error texts name "the developer approver's token file" for both kinds.

### Tests (909e2a6): `test/cli-approve.test.ts`, 29 (26 before, plus 3)

- **New: a verified approver token, end to end over the socket.**
  - The deployment has no `developerApprover` (the test issuer and verifier, `resources.mcp` and `resources.approver`).
  - ALICE's held refund is listed, shown (`requested by person-a via person-a-app (issuer …, verified)`) and approved with `--digest`, by BOB's JWT for the approver audience in a 0600 file.
  - The call runs once, and the only `approval` evidence record has `approverKind: 'verified'` and role `finance`.
  - ALICE's own MCP-audience JWT in a 0600 file gets 401 (exit 1) and runs nothing.
- **CLI-2, changed:** 0644 is refused for a developer token and for a JWT, neither repeated, nothing sent. The symlink, directory and missing-file cases stay. The old `tooShortQ7` case moved: it is a valid bearer now.
- **New: malformed bearers.** A space, a quote, two lines, an empty file, 8,193 characters, and a file exactly at the 16 KiB cap (so read, but too long a token): each exits 1 with the bearer message, never repeating it, and nothing is sent.
  - A file over 16 KiB gets the size message.
  - 8,192 characters is accepted and sent (the bound is inclusive).
- **New: the split reader.**
  - `readPrivateTokenFile` returns a JWT, which `readDeveloperToken` still refuses with its unchanged format message; a developer token passes.
  - A file exactly at the cap is read, and one byte over is refused by both functions. Another owner is refused.
- `tokenFile()` no longer records an empty value as a secret.

### Deviations in this round

1. **The round-1 `feat` commit (5a45a26) fails one round-0 test on its own:** CLI-2's `tooShortQ7` case, which the CLI now rightly sends as a bearer token. 909e2a6 replaces the case. The commit typechecks (source and tests). No amending, as instructed.
2. **The reader's messages keep "the developer approver's token file"** for both kinds, as instructed ("the error texts stay as they are"). The docs say so.
   - Nit, for later: an optional label argument, defaulting to today's text, would let the CLI say "the approver token file".

### ADR-004 change log (D-18-14), this round

- Decision 10's verified-token sentence is met (see the change-log section above).
- The 16 KiB cap on the developer approver's token file.
- No contract type changes.

### Gates (Node 22.23.3, head 393ac9d)

- `npm run typecheck`, `npm run typecheck:test` and `npm run build` pass. `cmp README.md docs/docs.md` reports no difference. `npm run check:invisible`: 185 files clean.
- `npm run test:coverage`: 65 files, 2,972 tests pass (plus 3).
  - Statements 99.83% (7,485 / 7,497), branches 98.74%, functions 99.66%, lines 100%.
  - `cli.ts` is at 174/174 statements and 159/159 branches; the shim at 1/1; `client.ts` at 172/172 statements.
  - The 12 uncovered statements are the same 12 as before, with `listener.ts`'s last-resort `catch` the only one in a file this plan touches.
- `npm --prefix packages/mcpack-oidc run test:coverage`: 416 tests, 100% statements (unchanged).
- The plan's whole verify loop exits 0 (pack listing, shebang, `--help`, the `package.json` check, AP-12 and CLI-1 to CLI-4 present).
- `npx tsx test/harness/ph2-timing.ts` exits 0 (PASS, 3 repeats).
- `npx tsx test/harness/latency-v2.ts --gated --quick` exits 0 (not judged; load average about 2.3):
  - Gp′ − B1′ HL: 0.259 ms (N=1), 23.928 ms (N=32);
  - G0′ − B1′ HL: 0.087 ms (N=1), 1.324 ms (N=32).

  Nothing in this round is on a call's path: the token file is read once, at listener start or by the CLI.
- Privacy: the grep over tracked files and every commit message prints nothing. There are no absolute local paths and no raw invisible or BiDi characters.
