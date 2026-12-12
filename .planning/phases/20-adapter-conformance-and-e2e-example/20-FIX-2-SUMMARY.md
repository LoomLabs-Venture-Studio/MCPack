---
phase: 20-adapter-conformance-and-e2e-example
plan: FIX-2
status: complete
board_checkpoint: not triggered (no record shape, field, rule ID, errorClass, signed text or limit changed: after a timeout nothing more is written, and a caller's cancellation uses the existing quota.uncertain_error and quota.failed_error; the backend interface is unchanged)
---
# 20-FIX-2 Summary: MCPack's own abort is never recorded as the tool's answer

The fix rests on one rule, the CTO's: **MCPack's own abort must never be recorded as the tool's answer.** It holds in three places:
- wrap and proxy mode after a handler timeout (the 20-15c audit's suspicion, confirmed);
- build mode, when a handler throws the gate's own abort reason;
- a caller's cancellation.

An upstream's late answer in wrap and proxy mode is a documented known limit.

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

This first fix left the caller-cancellation path, which arrives on time, unchanged. The CTO's decisions below extend the rule.

## The CTO's decisions, built

1. **Build mode: a handler that rethrows `ctx.signal.reason` is no answer.**
   - **Before.** A handler that passes the gate's abort on after the timeout (`ctx.signal.throwIfAborted()`, a `fetch` given the signal) throws the reason itself. The build backend turned that throw into `Tool "<name>" failed: …`, recorded as the tool's late answer: `quota.completed_late`, or on a run `tool_error` and `hold.after_uncertain`.
   - **Now.** The build backend marks that failure only when `error === ctx.signal.reason` and the signal is aborted. That is an identity check, not a message match. After the timeout `dispatchReserved` drops it, as it drops wrap and proxy mode's own abort.
   - **Its own error is still its answer.** A handler that throws an error of its own after the timeout still answers: `quota.completed_late`, or on a run `tool_error`, the error stored and `hold.after_uncertain` (§4.3 (a)). Tested before and after the fix.
2. **A caller's cancellation is uncertain, not `completed`.**
   - **Before.** A reserved direct call whose caller cancelled, with no answer of the tool's own, was recorded `completed` (`quota.completed`). That covers wrap and proxy mode, and a build handler throwing the abort's reason. The caller got `Tool "echo" failed: …`, and a retry of an operation MCPack named returned that text as the tool's result.
   - **Now.** The reserved settler (`src/pipeline/reserve.ts`) takes a marked result the way it takes a dispatch that failed without an answer, with values the code already has. A tool with side effects is `uncertain` (`quota.uncertain_error`: "failed without an answer, so it may have run"), its usage still reserved, and a retry gets the uncertain answer and runs nothing. A `sideEffects: 'none'` tool is `failed` (`quota.failed_error`) and released.
   - **No new value.** There is no new `errorClass`, rule ID or record field. `lost_reply` is the run path's `errorClass` for the same "no answer" settlement. A run on approval can't receive an on-time mark, because its signal is aborted only by its own handler timeout, so `run.ts` is unchanged.
   - **Build mode as reference.** Build mode checked: a handler that ignores the cancellation and never answers is still running, so its handler timeout decides (`quota.uncertain_timeout`). One that answers on its own settles with its answer (`quota.completed`). One that throws the abort's reason gave no answer of its own, and now records exactly what wrap and proxy record (`quota.uncertain_error`).
   - **Left unchanged.** A tool without a rulebook entry: nothing is reserved, so nothing can be uncertain, and its `completed` record and answer stay as they were.
   - **Fail-closed edge.** If the caller cancelled before dispatch, wrap and proxy never send the request. MCPack can't tell that from a request in flight, so such a call is also recorded uncertain, its usage still reserved for an operator to release.
3. **No late answer in wrap or proxy mode: a documented known limit.** One sentence in `docs/proxy.md` ("Not in this release") and one in the CHANGELOG's Phase 20 known limits: a wrap or proxy call past its handler timeout stays uncertain for an operator to settle, because the SDK cancels the request and drops any late answer.

**Commits** (`fix/20-timeout-uncertain`, from `feat/20-conformance-e2e`, rebased on e55bfd9):
- `0aeea96` test(20-FIX-2): the harness and build mode's four reference cases; the proxy fixture's `--hang` and `--late`;
- `ab0a1c9` fix(20-FIX-2): the fix, the eight wrap and proxy cases that failed before it, the mark's own test, `docs/proxy.md` and `docs/evidence.md`;
- `ca4c4e2` docs(20-FIX-2): the CHANGELOG line under the Phase 20 notes;
- `3939fa2` docs(20-FIX-2): the first summary;
- after the CTO's decisions:
  - `7565cbb` test(20-FIX-2): build mode's rethrow of the abort reason, and an error of its own (fails);
  - `e2c3e8a` fix(20-FIX-2): build mode marks a throw of the gate's own abort reason;
  - `b53f684` test(20-FIX-2): a caller's cancellation, with build mode's reference cases (fails);
  - `9414122` fix(20-FIX-2): the reserved settler takes MCPack's own abort as a failure without an answer;
  - `ae33091` docs(20-FIX-2): the CHANGELOG bullet covers all three; the catalogue's meanings of `hold.lost_reply`, `quota.completed_late`, `quota.failed_error` and `quota.uncertain_error`; `docs/evidence.md` and `docs/proxy.md`;
  - `fed6813` docs(20-FIX-2): the known limit;
  - this summary's update.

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

Added after the CTO's decisions (22 tests in all now):
- **After the timeout, build mode (direct call and run).** A handler that throws `ctx.signal.reason` once its signal aborts: no answer, so the case reads as wrap and proxy's do. Both cases failed before the fix. A handler that throws an error of its own: its answer. Both cases passed before and after.
- **A caller's cancellation (direct call, then a retry of the operation).** The caller cancels once the tool has the call.
  - Build mode's reference cases passed before and after: a handler that never answers (`quota.uncertain_timeout` at the handler timeout), and one that answers on its own (`quota.completed`, and the retry returns its answer).
  - Three cases failed before the fix: build with a handler that rethrows the reason, and wrap and proxy with a tool that never answers. Each was `completed`, the caller got `Tool "echo" failed: …`, and the retry returned it.
  - Now each records `authorized` and `uncertain` (`quota.uncertain_error`), the caller gets the uncertain answer, the retry gets it too and never MCPack's text, and the tool ran once.

The memory store assigns no `evidenceSeq` (only the journal does), so the tests compare records in §3.5's order of phases, not by sequence.

## Findings (decided above)

The first report raised three findings: build mode's rethrow, a caller's cancellation, and no late answer in wrap and proxy mode. The CTO decided all three (above).
- **What the identity check leaves out.** A build handler that wraps the abort reason in an error of its own still counts as answering.
- **Where a late answer can still land.** In wrap and proxy mode, an answer the client had already received, still being validated when the timer fires, resolves as the real result and settles as late, unmarked. Every other answer after the timeout is dropped by the SDK.

## Deviations

- **`test/support/proxy-upstream.mjs`.** It gains two opt-in options, `--hang=<tool>` and `--late=<tool>`. With either, it also logs `cancelled` and `late-answer` events. Existing users pass neither, and `test/proxy.test.ts` passes unchanged.
- **`docs/proxy.md`, `docs/evidence.md` and `docs/evidence-rules.md`.** What a handler timeout and a caller's cancellation do. The catalogue only changes meanings; no ID was added. README is untouched, so `docs/docs.md` needs no copy.
- **`src/pipeline/reserve.ts`** (decision 2), beyond the first fix's two files.
- **Commit split.** The first fix kept every commit green: its test commit held build mode's reference cases, and the eight wrap and proxy cases went in with the fix. After the CTO's decisions I followed this phase's convention instead: fail-first `test(…): … (fails)` commits, then the fix.
- **Rebase.** On 7e513e7, then e55bfd9. The only conflict was `CHANGELOG.md`: both sides added a bullet at the end of the Phase 20 notes, and both are kept. No new rule ID, so `docs/evidence-rules.md` is unchanged.

## Gates

After the CTO's decisions, on e55bfd9 (the phase head, unchanged; Node 22.23.3):
- `npm run typecheck`, `npm run typecheck:test`, `npm run build`: clean.
- `npm run test:coverage`: 111 files, 5,023 tests, all passed. This covers `test/handler-timeout.test.ts` (22) and every suite that touches `dispatchReserved` or a backend. Statements 99.43% (floor 99%), branches 97.94%, functions 98.75%, lines 99.74%. Every new condition is taken both ways: `reserve.ts:842`, `backend.ts:344` (build), `backend.ts:580` (client) and `stages.ts:882`. The branches still uncovered in these files predate this change.
- `npm run check:invisible`: 658 files clean.
- `npm run test:multi` (after the build): 19 files, 67 passed, 1 skipped (environment-gated, as before). The first run failed once: I-4 (T2b) in `duties-review.multi.ts`. It watches duty holders between real copies over a 15 s window, a path this change doesn't touch, and the shared machine's load average was about 2.8. That file alone then passed 12 of 12, and the full rerun passed. Not on the CTO's list; run because the settler's evidence record changed.
- `npx tsx test/harness/ph2-timing.ts`: PASS (1,000 calls per class per repeat, 3 repeats).
- `npm run example:e2e`: all 26 checks passed in 1.4 s.

The first fix's gates, on the same base: 5,014 tests at 99.43%; `test:multi` 67 passed and 1 skipped (environment-gated: Docker or the `fsync` EIO shim, which CI's `journal-multi` job provides); ph2-timing PASS; `example:e2e` 26 of 26.
- The secret-shape scan over `git log -p feat/20-conformance-e2e..HEAD` printed nothing. The private-terms check finds 0 hits in every file of the diff.
- Latency harness: not run (the rules); CI's `latency` job is the gate.
