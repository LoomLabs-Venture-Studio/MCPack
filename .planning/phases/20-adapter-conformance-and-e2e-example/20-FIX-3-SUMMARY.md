---
phase: 20-adapter-conformance-and-e2e-example
plan: FIX-3
status: complete
board_checkpoint: not triggered (no record shape, field, rule ID, errorClass, signed text or limit changed: a lost connection uses the existing lost_reply, quota.uncertain_error and quota.failed_error)
---
# 20-FIX-3 Summary: a lost connection is no answer (`lost_reply`)

**The finding (20-08, `20-08-SUMMARY.md`: "`lost_reply` never comes through the gate").** In wrap and proxy mode, the client backend turned every rejection into `Tool "<name>" failed: …`, so a transport failure was recorded as the tool's answer. Transport failures include the wrapped server closing, the proxy upstream exiting, a send failing, and a call made once the connection is gone. Reproduced, with the store read back:

| | Before | Now |
|---|---|---|
| A run on approval, before its timeout | `uncertain`, `tool_error`; the transport text stored as the tool's error; records `hold.uncertain`, `hold.tool_error` | `uncertain`, `lost_reply`; nothing stored; one record, `hold.uncertain` and `hold.lost_reply`; one `hold.uncertain` event |
| A run after the sweep marked it `copy_died` | §4.3 (a)'s path: `copy_died` became `tool_error`, the text was stored, and a `<id>.late.uncertain` record with `hold.after_uncertain` was added | A lost reply after `uncertain` is dropped (§4.3): `copy_died` stays, nothing stored, no extra record |
| A run of a `sideEffects: 'none'` tool | `failed`, released; the check-back returned `Tool "issue_refund" failed: Connection closed` | `failed`, released; the check-back returns MCPack's fixed `RUN_FAILED_TEXT` |
| A direct call (side effects) | `completed` (`quota.completed`); the caller got `Tool "echo" failed: Connection closed`, and a retry returned it | `uncertain` (`quota.uncertain_error`), usage reserved; the caller and a retry get the uncertain answer |
| A direct call (`sideEffects: 'none'`) | `failed` with `quota.failed` | `failed` with `quota.failed_error`, released; the caller gets `QUOTA_TEXTS.failed` |
| A later call once the connection is gone | `completed`, with `Tool "echo" failed: …` | `uncertain` (`quota.uncertain_error`) |

**The fix.** FIX-2's mark (`isNoAnswer`), applied to every failure the client backend makes itself, not only to one after the gate's abort.
- **The upstream's own answers stay answers:**
  - an error result (`isError`);
  - a JSON-RPC error response it sent: the SDK's `ProtocolError`. The SDK brands it with a registered symbol, so `ProtocolError.isInstance` from `@modelcontextprotocol/server` also knows the client package's copy;
  - a result it sent that isn't valid: `SdkError` `INVALID_RESULT`, and the server SDK's `-32602` refusal, which `isInvalidResultRejection` already handled.
- **Everything else is no answer:** a closed or missing connection, a failed send, the SDK's own timeout, and a rejection that can't be read. After the gate's abort, any rejection is no answer, as in FIX-2.
- **Where the mark is read:**
  - **A run on approval** (`src/approvals/run.ts`): a marked result is no answer, with the class the code already has, `lost_reply`. It sets `noAnswer`. A `sideEffects: 'none'` tool is `failed` and released, with `RUN_FAILED_TEXT`.
  - **A direct call:** FIX-2's settler already settles a marked result as `quota.uncertain_error` / `quota.failed_error`, unchanged.

No new `errorClass`, rule ID or record field.

**Unchanged:**
- **Build mode:** a handler's own throw is its answer. Tested: a direct call is `quota.completed` and a retry returns the error; a run is `tool_error` with the error stored.
- **A tool without a rulebook entry:** nothing is reserved for it, so it answers `Tool "<name>" failed: …` as before.
- **A wrapped server's low-level handler that throws:** it sends a JSON-RPC error, which is its answer (`tool_error`). This is consistent with build mode.

**Commits** (`fix/20-run-transport-lost-reply`, from fd0c6cf):
- `227afc8` test(20-FIX-3): the failing tests (fails);
- `c85b4a5` fix(20-FIX-3): the mark, the run's lost reply, `docs/proxy.md`'s "No restart", and a later call once the connection is gone;
- `7345a91` docs(20-FIX-3): the CHANGELOG line under the Phase 20 notes; the catalogue's meanings of `hold.lost_reply`, `hold.tool_error`, `quota.failed_error` and `quota.uncertain_error` (no ID added or changed);
- `79bb7d2` test(20-FIX-3): a rejection that can't be read is no answer (covers `isUpstreamAnswer`'s catch);
- this summary.

## Tests (`test/handler-timeout.test.ts`)

**The harness.** FIX-2's fixture, with three additions:
- each upstream gains `exit()`: wrap closes the wrapped server's connection, and proxy kills the upstream by PID (SIGKILL);
- the fixture takes rule overrides; these tests use a 20 s handler timeout, so only the lost connection or the sweep decides;
- a gate clock the test moves, and a sweep pass, for `copy_died`.

**Wrap and proxy, each (10 cases):**
- a direct call, with a retry and a later call once the connection is gone;
- a `sideEffects: 'none'` direct call;
- a run before its timeout;
- a run after `copy_died`;
- a `sideEffects: 'none'` run.

All 10 failed before the fix, for the reasons in the table.

**The mark's own test** (wrap) adds a connection lost mid-call, and a call once it is gone: both are marked (failed before the fix). A JSON-RPC error and the tool's error result are still not marked. A further test covers a rejection that can't be read (a revoked Proxy), which is marked.

**Build mode's two reference cases** pass before and after.

The file has 35 tests in all.

## Findings for the CTO

1. **A call after a proxy upstream exits is recorded as uncertain, where it was `completed`.** A tool with side effects now gets `quota.uncertain_error`: its usage stays reserved for an operator to release, and the caller sees the uncertain text where it used to see `failed: Connection closed` or `Not connected`.
   - Proxy mode doesn't restart an upstream, so until a restart every such call adds one uncertain operation. The charge was kept before too, as `completed`.
   - A request the client never sent (`Not connected`) is known not to have run. The only existing value for no answer from a tool with side effects is `uncertain`, so it fails closed. `docs/proxy.md` and the CHANGELOG say so.
2. **JSON-RPC errors are answers.** I counted a JSON-RPC error response from the upstream as its answer, not a transport failure. That covers a wrapped low-level server whose handler throws, and an upstream that refuses with `-32602`. It keeps the upstream's message for the operator, and it matches build mode, where a handler's own throw is its answer. If you'd rather count these as no answer, it is one condition in `isUpstreamAnswer` (`src/backend.ts`).

## Deviations

- **`docs/proxy.md`** ("No restart") changed: the old sentence said every call after an exit fails as `Tool "<name>" failed: …`, which is now true only for a tool without a rulebook entry.
- **`docs/evidence-rules.md`:** meanings only, no ID added or changed.
- **The extra test commit** (`79bb7d2`), after the fix, covers the one new statement the first full run left uncovered.

## Gates

On fd0c6cf, the phase head (Node 22.23.3):
- `npm run typecheck`, `npm run typecheck:test`, `npm run build`: clean.
- `npm run test:coverage`: 111 files, 5,036 tests, all passed. Statements 99.43% (floor 99%), branches 97.95%, functions 98.75%, lines 99.74%. Every new branch is taken both ways (`backend.ts:603`, `run.ts:465`–`469`); `backend.ts` lacks only lines 85 and 471, which predate this change. One run before this one failed once: `cli-approve.test.ts`'s 18-20 finding 1 got `CLOCK_UNAVAILABLE`. That test sets the gate's time 4 s ahead of a `performance`-based wall clock, 1 s inside the clock alarm, on this WSL2 machine whose wall clock steps back. It never reaches a backend. It passed 3 of 3 alone, and the full rerun above passed.
- `npm run test:multi` (after the build): 19 files, 67 passed, 1 skipped (environment-gated: Docker or the `fsync` EIO shim, which CI's `journal-multi` job provides).
- `npx tsx test/harness/ph2-timing.ts`: PASS (1,000 calls per class per repeat, 3 repeats).
- `npm run example:e2e`: all 26 checks passed in 1.3 s.
- `npm run check:invisible`: 658 files clean.
- The secret-shape scan over `git log -p fd0c6cf..HEAD` printed nothing. The private-terms grep finds 0 hits in every file of the diff.
- Latency harness: not run (the rules).
