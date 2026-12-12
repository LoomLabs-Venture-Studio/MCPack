---
phase: 20-adapter-conformance-and-e2e-example
plan: RV-4
status: complete
board_checkpoint: not triggered (no record shape, field, rule ID, limit, exit code, order or bound changed; one sentence added to v1 §15.1 at the CTO's request, which the CTO lists for the board with v1's other wording additions)
---
# 20-RV-4 Summary: the shutdown path from the second independent phase review (findings 1, 2 and 14's `workIdle`)

**The findings and the fixes:**

| ID | Finding | Fix |
|---|---|---|
| 1 | The drain's `settlesBy` gave `setTimeout` an infinite delay, which Node clamps to 1 ms (`TimeoutOverflowWarning`). `drain.stop()` without a deadline, and the final drain's wait after its abort, ended after 1 ms. The stop also counted a write as over once it aborted it, so the checkpointer closed, and the drain duty's lock could be released, while a sink write that ignores its abort still ran | An infinite deadline sets no timer and waits, as the checkpointer already did; a finite delay is capped at 2^31 − 1 ms. The drain follows every sink write it started until it settles. `stop()` waits for them with its work, until its deadline (none: until they settle). `dutyStopped()` waits for them before the duty's lock goes. Nothing is sent once the drain stopped |
| 1 (audit) | `createApproverClient`'s public `timeoutMs` takes any positive safe integer: past 2^31 − 1 a request timed out after 1 ms | Its timer is capped at 2^31 − 1 ms |
| 2 (a) | Steps 6, 7 and 8 shared one `within(endBy, …)`. With `timeoutMs: 0`, or once start + D passed, step 7 closed the sink while step 6's drain still wrote to it, and step 8 closed the store and released the locks under the drain duty's release | A step past start + D is no longer waited for, but the next doesn't run under it (details below). The promise's bound is unchanged |
| 2 (b) | `drain.finish` was waited for until the drain deadline, its own deadline: a write acknowledged just before it lost its position commit (step 6's stop set `stopped`), and step 6 anchored nothing | The final drain owns its deadline. The shutdown waits for it until start + D. The stop sets `stopped` only once the final drain ended (until the stop's deadline). An acknowledgement the final drain got is recorded even if the stop came meanwhile |
| 2 (c) | `startDrain` didn't await `duties.resign()` before `destroy({ timeoutMs: 0 })` and exit 75 | Awaited, within the journal's bound (`durableWaitTimeoutMs`) |
| 14 (`workIdle`) | `dispatched.leave()` fired before the late `reserved.settle(...)` was registered | Already fixed by 20-RV-2 (below) |

**Commits** (`fix/20-review2-shutdown`, rebased on `feat/20-conformance-e2e` at 9a8025f, after 20-RV-5 and 20-RV-6):
- `36f1d41` test(20-RV-4): finding 1, fails;
- `e91a757` test(20-RV-4): finding 1's audit (the approver client), fails;
- `94316bb` fix(20-RV-4): finding 1;
- `463de70` test(20-RV-4): finding 2, fails;
- `14c323e` fix(20-RV-4): finding 2;
- `ee13ba6` docs(20-RV-4): the CHANGELOG line;
- `0a3e451` docs(20-RV-4): `docs/journal.md`, the order past a deadline;
- `1ac6c95` docs(20-RV-4): this summary;
- `2ad6b84` docs(20-RV-4): v1 §15.1 step 8, a sink write that never settles (the CTO's request);
- this summary's update for the rebase and the CTO's decision.

Each `test` commit was seen to fail before its `fix`:
- finding 1: the stop resolved before the write settled, and a `TimeoutOverflowWarning` was emitted;
- the audit: "did not answer within 2147483648 ms" after 6 ms;
- finding 2: 5 of 5. (a) the sink closed, and the lock was free, before the write settled. (b) no position commit and no anchor, in `destroy()` and at the drain's level. (c) both generation-drain tests: exit 75 at once (14 ms in the bound test).

The review's own reproductions #1 and #2, run from a scratch directory against this branch, pass.

## Finding 1: a timer it can't keep, and writes past their abort

**Cause.** `settlesBy(work, Infinity)` called `setTimeout(…, Infinity)`. Separately, `withTimeout` rejects as soon as the drain aborts a write (20-11a: "a sink that ignores its signal holds no send"). So the drain's own work settled at once, while the sink's write could go on.

**Fix** (`src/evidence/drain.ts`):
- `settlesBy`: `deadline === Infinity` returns the work's settlement with no timer. A finite delay is capped at 2^31 − 1.
- `writes`: every `sink.write` promise, followed until it settles. `stop()` waits for `running` and them, until its deadline. `dutyStopped()` waits for them after `running`.
- `send` returns before writing once `stopped` (a refill or a reopen may span the stop).

**The audit.** Every `setTimeout` and `setInterval` in `src/`:
- the drain's `settlesBy` was the one infinite delay;
- `createApproverClient` (public `timeoutMs`, no upper limit) was the one that could exceed 2^31 − 1;
- every other timer gets a constant, a validated range within 2^31 − 1 (`handlerTimeoutMs`, `sinkTimeoutMs`, `checkpointIntervalMs`, `durableWaitTimeoutMs`, the handle sweep), or a test seam. `createHoldEventDelivery` and `loadDeploymentKeys` accept larger values but aren't public, and MCPack passes only their defaults;
- `src/conformance/` (20-RV-6's): constants or the validated `sinkTimeoutMs` range. Nothing to fix.

**A test changed its meaning.** The 20-11a test "a running drain's write still out at the deadline is aborted, and the stop never waits on a sink that ignores the abort" called `stop()` without a deadline on a write that never settles. It now gives the stop a deadline (as `runShutdown` does) and checks that it waits until then. The drain tests' cleanup stop has a 1 s deadline.

## Finding 2: the order under a spent bound

**(a)** (`src/serve.ts`, `src/evidence/drain.ts`):
- `drain.quiet()` (new, internal): resolves once no sink write the drain started is running and, after `stop()`, its work and the stop have ended. It has no deadline.
- **The drain duty's release** (its work's stop) awaits `quiet()` before the checkpoint appends and the lock release.
- **Step 7** calls `sink.close()` only after that release (`Promise.allSettled([duties.stop(), drain.quiet()])`), still waited for until start + D.
- **Step 8**: `closeStore` closes the store first. Its close writes every batch it took, so a fenced commit already handed to it isn't cut, and one not yet handed is refused, never torn. Then it waits for that release before it releases the locks, within the journal's own bound, measured from the start of the close. So the journal's close stays within `durableWaitTimeoutMs`, and §15.1's worst case (D + the larger of the journal's and the backend's bounds) holds.

**The trade-off, decided by the CTO: keep the signed bound.** A sink write that ignores its abort and never settles can't both keep the drain duty's lock and let the journal release its locks within its bound. §15.1 signs the latter, and so does the existing test "a sink that never answers: … the journal opens again". I kept the signed bound:
- **Within the journal's bound**, the lock waits for the write.
- **Past it**, the locks are released all the same, and the sink isn't closed (no close under a write).
- **Where the lock matters:** only the reference file sink's appends depend on it (`writeNeedsLock`). Its writes always settle (disk I/O; it checks its signal only before it starts), so in practice the case is a third-party sink's write that hangs past D + `durableWaitTimeoutMs`. Other copies don't need the lock to write to such a sink.
- **The strict alternative** was to release the locks only once the write settles, without the shutdown waiting, which changes §15.1 step 8 and that test. The CTO kept the signed bound: the board has tightened sink rule 3 (§9.4; 20-RV-6), so idempotence holds against what the storage holds now, across instances open at the same time, and a conforming sink is safe when another copy takes the drain while this copy's hung write runs.
- **v1 §15.1 says so** (step 8, the journal's close; added at the CTO's request): "A sink write that never settles, even past its abort, holds the locks back for this bound only, and the sink's `close()` (step 7) is never called under it: another copy may then take the drain and write while it still runs, which is safe because a conforming sink is idempotent against what its storage holds now, across instances open at the same time (rule 3, §9.4)."
- **What it costs now:** with a sink write that never settles, `destroy()` now takes D + `durableWaitTimeoutMs` (the signed worst case) where it took about D.

**(b)**:
- `runShutdown` waits for `drain.finish({ deadline: drainBy })` until start + D, not until `drainBy`. The final drain still stops sending at `drainBy`: its write timeouts, its backoff and its loop all end there.
- `stop()` first waits for the final drain (`finishing`), until its deadline, then sets `stopped`.
- `send` records an acknowledgement the final drain got even when `stopped` was set meanwhile. The running drain's is still dropped once stopped.

**(c)** `startDrain` keeps `resign()`'s promise and awaits it after the calls and runs, within `durableWaitTimeoutMs`, before `destroy({ timeoutMs: 0 })`. §15.1 "Other callers" already says a superseded copy has given up every duty; this makes it so.

**Tests:**
- `test/evidence-sink.test.ts`: the stop without a deadline waits for a write that ignores its abort, then closes the checkpointer, with no overflow warning. A stop that comes while the final drain records an acknowledgement waits for it: position 3 committed, then `acked 3`, then the checkpointer's close.
- `test/destroy.test.ts`:
  - D = 0 with a 300 ms write that ignores its abort: the write settles with the lock held, then the sink closes, then `destroy()` resolves with the lock free, within D + the journal's bound;
  - D = 10 s, the final drain's write acknowledged 750 ms before the drain deadline and recorded 200 ms after it: the position on disk is the target, and step 6's checkpoint anchors it;
  - the generation drain: no exit while a duty's stop runs, exit 75 once it ends; a stop that never ends holds the exit for the journal's bound (500 ms here) and no longer.
- `test/approval-connector.test.ts`: `timeoutMs: 2 ** 31` waits for a 50 ms answer.

## Finding 14's `workIdle`: already fixed by 20-RV-2

20-RV-2 hands `dispatchReserved`'s answer, at dispatch, to the gate's work count, for reserved direct calls (the pipeline's `track`) and for runs (the runner's). So `gate.workIdle()` waits for the late settlement. Proved by the 20-RV-2 tests in `test/destroy.test.ts`:
- "a direct call past its handler timeout whose tool answers in step 2: its late completed record is written before the target, and the final drain sends it";
- "a run past its handler timeout whose tool answers in step 2: …".

With the `track` call disabled, both fail (the sink holds 1 to 3 of 4, and 1 to 5 of 6). Restored, both pass. No new test.

## Deviations

- **The 20-11a drain test above** was changed: the finding reverses its rule for a stop without a deadline.
- **`src/approver/client.ts`**, outside the shutdown path: the audit's one other overflow.
- **`docs/journal.md`**: one paragraph saying the order holds past a deadline.
- **`docs/contracts.md` §15.1**: the one sentence above, at the CTO's request.
- **Liveness, for the CTO:** a copy whose drain duty is lost while its sink holds a write that never settles keeps that duty's slot busy until the write settles. It doesn't retake the drain meanwhile; another copy holds it. Before, it would have sent again beside the hung write.
- **The conformance suite** (20-RV-6's): its stand-in drain's `stop()` now waits for a write that ignores its abort, within the suite's patience. That matches the suite's existing rule: any write that doesn't settle within 3 × `sinkTimeoutMs` is a stall, B2. A scratch run with a sink whose first write hangs 2 s gave the same report before and after. The conformance tests pass.

## Gates

**The final run**, on the branch rebased at 9a8025f (after 20-RV-5 and 20-RV-6), Node 22.23.3:
- `npm run typecheck`, `npm run typecheck:test`, `npm run build`: clean.
- `npm run test:coverage`: 112 files, 5,219 tests passed; statements 99.41% (branches 97.86, functions 98.67, lines 99.74). No `TimeoutOverflowWarning` in its output.
- `npm run test:multi` (after the build): 19 files, 67 passed, 1 skipped (environment-gated: Docker, the `fsync` shim or a full volume). `destroy.multi.ts` passes.
- The contracts test (`test/contracts.test.ts`): 149 passed.
- `npm run check:invisible`, the secret-shape scan over `git log -p feat/20-conformance-e2e..HEAD` and the private-terms grep on every file in the diff: below, run with this update.

**The earlier run**, rebased at c6db85e (20-RV-5 merged):
- `NODE_OPTIONS=--trace-warnings npm run test:coverage`: 112 files, 5,193 tests, 99.42%; no `TimeoutOverflowWarning` anywhere in its output.
- `npx tsx test/harness/rc19-self-check.ts`: 83 passed, 0 failed.
- `npm run example:e2e`: all 30 checks pass; `handle.destroy()` finished in 33 ms.
- A full run before that rebase had one failure: `test/cli-approve.test.ts`, "18-20 finding 1: with a fractional system clock …", answered `CLOCK_UNAVAILABLE`. That test puts the gate's time 4 s ahead of `performance.timeOrigin + performance.now()` using `Date.now()`, and this WSL2 machine's wall clock drifts from it, crossing the 5 s tolerance. It passed 3 of 3 alone and in every later full run; it isn't on the shutdown path.
