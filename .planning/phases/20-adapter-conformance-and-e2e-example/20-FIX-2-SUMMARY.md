---
phase: 20-adapter-conformance-and-e2e-example
plan: FIX-2
status: complete
board_checkpoint: not triggered (no record shape, field, rule ID, signed text or limit changed: after the fix, nothing is written after the timeout's own record; the backend interface is unchanged)
---
# 20-FIX-2 Summary: a call past its handler timeout stays uncertain in wrap and proxy mode

**The suspicion (20-15c audit), confirmed.** In wrap and proxy mode, a call that passed its handler timeout was settled at once as if the tool had answered, though it never did:
1. At the timeout, `dispatchReserved` (`src/pipeline/stages.ts`) aborts the dispatch's signal.
2. The SDK 2.4 client then cancels the request (`notifications/cancelled`), rejects at once with `SdkError(RequestTimeout, "AbortError: This operation was aborted")`, and ignores whatever the upstream sends later. An SDK server sends nothing for a cancelled request anyway.
3. The client backend (`connectClientBackend`, `src/backend.ts`) turned that rejection into `Tool "<name>" failed: …`, a resolved result.
4. `dispatchReserved` settled that result as the tool's `late` answer.

Reproduced, with the store read back:

| | Before the fix (wrap and proxy, the tool never answers or answers after its cancellation) | Build mode, a handler that never answers (the reference) |
|---|---|---|
| A direct call (an operation MCPack named) | The operation becomes `completed`. Records: `authorized` (`quota.reserved`), `uncertain` (`quota.uncertain_timeout`), then `completed`, outcome `allow` (`quota.completed_late`). A retry of the operation returns `Tool "echo" failed: AbortError: This operation was aborted` as the tool's recorded result. | The operation stays `uncertain`, with no `completed` record. A retry gets the uncertain answer and runs nothing (D-18-44). |
| A run on approval (`sideEffects: 'once'`) | The execution's `errorClass` turns from `handler_timeout` to `tool_error`. The abort text is sealed and stored as the tool's result for the operator. One more record: `<id>.late.uncertain`, with `hold.uncertain`, `hold.tool_error` and `hold.after_uncertain`. | The execution stays `uncertain` with `handler_timeout`, and nothing is stored. One `uncertain` record (`hold.uncertain`, `hold.handler_timeout`) and one `hold.uncertain` event. |

That broke the signed text:
- **ADR-003 §5.4 and §5.10.** A timeout leaves the outcome `uncertain` until reconciled, and an unknown outcome's error class is "never upstream text".
- **`20-CONTRACTS-DRAFT.md` §4.3 (a).** "A handler timeout or a lost reply after `uncertain` stays dropped (I-2)."

An operator never saw such a call as uncertain, although the upstream may still have acted.

**The fix.** The client backend marks a failure it made after the gate's signal had aborted the call:
- the mark is a private `WeakSet`, read by `isNoAnswer(result)`;
- it is kept off the result itself, so nothing of it reaches the wire;
- an invalid-result rejection is checked first and is never marked.

`dispatchReserved` drops such a result when it arrives after the timeout, as it already dropped a rejection after the timeout. Nothing is written after the timeout's own record, so no record format, rule ID or event changes. These still settle as before:
- a result the client resolved;
- a tool's own error result;
- a rejection without an abort;
- build mode as a whole.

The caller-cancellation path, which arrives on time and not after a timeout, is unchanged too (finding 2).

**Commits** (`fix/20-timeout-uncertain`, from `feat/20-conformance-e2e`, rebased on e55bfd9):
- `0aeea96` test(20-FIX-2): the harness and build mode's four reference cases; the proxy fixture's `--hang` and `--late`;
- `ab0a1c9` fix(20-FIX-2): the fix, the eight wrap and proxy cases that failed before it, the mark's own test, `docs/proxy.md` and `docs/evidence.md`;
- `ca4c4e2` docs(20-FIX-2): the CHANGELOG line under the Phase 20 notes;
- this summary.

## Tests

`test/handler-timeout.test.ts` uses a real gate over the in-memory store, with build mode's, wrap mode's (an SDK `Server`) or proxy mode's (the stdio fixture) backend. Handler timeouts are 50 ms of real time, and every test has a 30 s budget. Each mode runs two paths: a direct call of `echo` under an operation ID MCPack set, and a held `issue_refund` approved and run. Each path runs two behaviours:
- **The tool never answers.** Build: a handler that ignores its signal. Wrap: a handler that hangs. Proxy: `--hang=<tool>`.
- **The tool answers late.** Build: the handler answers when the test releases it. Wrap: the handler answers once its request is cancelled. Proxy: `--late=<tool>`, which answers once `notifications/cancelled` names the call, as an upstream that ignores cancellation does.

What the tests check:
- **The cancellation.** Every wrap and proxy case checks that it reached the tool. Proxy waits for the fixture to log it, and for `--late`, for the late answer to be written. Then a later call's answer, read in order on stdout, shows MCPack has read and dropped the late one.
- **Wrap and proxy, all eight cases.** The call stays uncertain. A direct call's operation stays `uncertain`, its records are only `authorized` and `uncertain`, a retry gets the uncertain answer, and the tool ran once. A run stays a dead letter with `handler_timeout`: nothing stored, no `completed` or `hold.after_uncertain` record, one `hold.uncertain` event.
- **Build, late answer.** It settles as signed: `quota.completed_late` and a retry returning the late answer; on the run path, the hold `completed` and the check-back returning it. These two cases also show that the harness waits long enough for a late settlement to land.
- **The mark's own test (wrap).** A request aborted mid-call is marked, and so is one aborted before it was sent. A tool's own `isError` result, a JSON-RPC error with no abort, and a success are not.

Before the fix: build mode's four cases passed and the eight wrap and proxy cases failed. After it, all 13 pass.

The memory store assigns no `evidenceSeq` (only the journal does), so the tests compare records in §3.5's order of phases, not by sequence.

## Findings for the CTO

1. **Build mode has a narrower form of the same problem.** A handler that propagates the gate's abort after the timeout, for example through `ctx.signal.throwIfAborted()` or `fetch(url, { signal: ctx.signal })`, throws `ctx.signal.reason`. The build backend turns that throw into `Tool "<name>" failed: …`, and it settles as the tool's late answer (`quota.completed_late`; on a run, `tool_error` and `hold.after_uncertain`). The brief made build mode the reference, so I left it unchanged and wrote no test that locks it in.
   - If you decide it is no answer too: the build backend can mark a failure when the thrown value is `ctx.signal.reason`, which is a few lines. It wouldn't catch handlers that wrap the reason in an error of their own.
   - **Decision needed.**
2. **Caller cancellation, on time.** When the caller cancels in wrap or proxy mode, the client's abort failure settles as the tool's on-time result. A tool with effects is recorded `completed` (`quota.completed`), and a retry of an operation MCPack named returns MCPack's text as the tool's answer. A `sideEffects: 'none'` tool is recorded `failed` and its usage released.
   - This is outside the timeout path, so I didn't change it. The result is already marked, so settling it as `error` (`uncertain`) would be one line in `dispatchReserved`.
   - **Decision needed.**
3. **In wrap and proxy mode, an upstream's real answer after the timeout never reaches MCPack.** MCP cancellation sees to that: the SDK server sends nothing, and the SDK client drops anything that comes. So the brief's "a real late answer from the upstream still settles it" can only happen in build mode.
   - The one exception: an answer the client had already received, still being validated when the timer fires, resolves as the real result and settles as late, unmarked.
   - Receiving later answers would mean not cancelling at the timeout, which changes the abort's meaning for every wrap and proxy call. Not done; this is fail-closed.

## Deviations

- **`test/support/proxy-upstream.mjs`.** It gains two opt-in options, `--hang=<tool>` and `--late=<tool>`. With either, it also logs `cancelled` and `late-answer` events. Existing users pass neither, and `test/proxy.test.ts` passes unchanged.
- **`docs/proxy.md` and `docs/evidence.md`.** One line each on what a handler timeout does in proxy and wrap mode. README is untouched, so `docs/docs.md` needs no copy.
- **Commit split.** Every commit stays green. The test commit holds build mode's reference cases. The eight wrap and proxy cases went in with the fix; their failure before it is recorded above.
- **Rebase.** On 7e513e7, then e55bfd9. The only conflict was `CHANGELOG.md`: both sides added a bullet at the end of the Phase 20 notes, and both are kept. No new rule ID, so `docs/evidence-rules.md` is unchanged.

## Gates

On the rebased branch (Node 22.23.3):
- `npm run typecheck`, `npm run typecheck:test`, `npm run build`: clean.
- `npm run test:coverage`: 111 files, 5,014 tests, all passed. Statements 99.43% (floor 99%), branches 97.94%, functions 98.75%, lines 99.74%. The branches still uncovered in `src/backend.ts` and `src/pipeline/stages.ts` predate this change.
- `npm run check:invisible`: 657 files clean.
- `npm run test:multi` (after the build): 19 files, 67 passed, 1 skipped. The skip is gated on the environment (Docker or the `fsync` EIO shim), which CI's `journal-multi` job provides.
- `npx tsx test/harness/ph2-timing.ts`: PASS (1,000 calls per class per repeat, 3 repeats).
- `npm run example:e2e`: all 26 checks passed in 1.2 s; the auditor verified 16 records, and `mcpack journal verify` found no damage and no divergence.
- The secret-shape scan over `git log -p feat/20-conformance-e2e..HEAD` printed nothing. The private-terms check finds 0 hits in every file of the diff.
- Latency harness: not run (the rules); CI's `latency` job is the gate.
