---
phase: 20-adapter-conformance-and-e2e-example
plan: 11a
status: complete
board_checkpoint: not triggered (every step, deadline, default, range, refusal and operator line §5.1 signs was built as signed; the startup failures and the generation drain call destroy({ timeoutMs: 0 }) as "Other callers" says; CI's latency job runs after the merge)
---
# 20-11a Summary: `handle.destroy()` returns a promise and stops a copy in order, within one bound

This plan builds draft §5.1 in full, plus open item 1 and B-20-2:

- **Open item 1:** 5,000 ms by default. Runs get until ⌊D/2⌋, the final drain until ⌊7D/8⌋, and the checkpoint and the sink's close until D.

What it does:

- `destroy(options?: { timeoutMs? })` returns one promise and never rejects. It runs the eight steps in order.
- A closing copy takes no new work, with or without a journal.
- The drain duty is kept until the final drain's last position is committed, so the next holder sends from there.

**Commits** (`plan/20-11a-destroy`, rebased on `feat/20-conformance-e2e` at `aaa69fc`):
- `e986411` test(20-11a): step 1 and the option, failing first (Task 1);
- `5f161e4` feat(20-11a): one promise; a closing copy takes no new work (Task 1);
- `4ed9af8` test(20-11a): steps 2 to 8, the other callers, `metrics()` after, failing first (Task 2);
- `bdf0338` feat(20-11a): steps 2 to 8 within one bound (Task 2);
- `070dd35` fix(20-11a): a step that fails within its bound is logged;
- `87253df` test(20-11a): two copies; docs (Task 3);
- this summary.

## Step 1: stop taking work (Task 1)

- **The closing flag** is set at once in the gate. `callTool` checks it first, before the principal check and the tool's name (CTO, at the 20-07b rebase).
  - Every new call gets `Refused. (decision dec_…)`: direct calls, `search_tools`, `call_tool` and `declare_intent`.
  - With evidence, a `denied` record with rule `gate.closing` is written before the answer.
  - From step 8 on, nothing is recorded (`gate.stopRecording()`).
- **Approvals.** `decide` and `act` answer `journal_unavailable`, with or without a journal (`guardClosing`). The approver API answers 503. `list` and `get` are unchanged.
- **Listeners.** Every listener `createApproverListener` returned is closed, so pending `whenActive()` calls reject (§5.6). A listener asked for after `destroy()` is refused (see the decisions below).
- **Duties.** The listener, events, sweep and compaction duties start stopping at once. The drain duty is kept.
- **Hold events and timers** stop, as before.
- **Dispatched calls** are counted with or without a journal, and the generation drain reads the same count.
- **The option.** Anything that isn't a whole number from 0 to 600,000 logs the signed line once and uses 5,000 ms. The tests cover:
  - a negative number, a fraction, values past 600,000, NaN and a value that isn't a number;
  - other keys, options that aren't an object, null and an array;
  - a getter or a proxy that throws.

## Steps 2 to 8 (Task 2)

All in `runShutdown` (`src/serve.ts`). Deadlines run from the call, on `performance.now()`.

- **Step 2.** The step waits until ⌊D/2⌋ for `gate.workIdle()` (calls accepted before the flag, decisions and runs in flight) and the dispatched count. Skipped when D = 0.
- **Steps 3 and 4.** They run only when step 5 will run.
  - The clock records are settled (memoized, so the store's close finds nothing more to settle).
  - Every queued batch is flushed, `durable: false` ones included, through `FileStateStore.flush()` and `JournalWriter.flushQueued()`.
  - The final drain then catches up on other copies' batches, reads what is new and fixes the target: the buffer's head `evidenceSeq`.
- **Step 5.** `EvidenceDrain.finish({ deadline, flush })`, a mode of the existing drain.
  - The running drain's timers stop, and its work is waited for until the deadline.
  - Sends go out with no pacing. Backoff starts at 100 ms and doubles, and ends when the next wait would reach the deadline.
  - Each write's timeout is min(`sinkTimeoutMs`, time left).
  - Each position is committed durably through the duty's fence before the next write.
  - It ends at the target, the deadline, a lost duty or a failed journal.
- **Step 6.** `drain.stop({ deadline })` hands the last acknowledged record to the checkpointer. `Checkpointer.close({ deadline })` then:
  - waits for an append in flight until the deadline, and aborts it then;
  - makes at most one attempt with the time left, and after a conflict reads nothing and tries nothing again.

  The drain duty is then released (`duties.stop()`).
- **Step 7.** `sink.close()` is awaited until D.
- **Step 8.** Step 1's duty stops are awaited until D, and a compaction in progress to its end (`CompactionDuty.inProgress()`). Then the journal (`closeStore`: clock records, store close, locks) and the backend close together.
- **`closeJournal` is gone.** `JournalSetup.close()` (internal) is `destroy({ timeoutMs: 0 })`, so it returns a shutdown already running.
- **Other callers.**
  - The three startup failures await `destroy({ timeoutMs: 0 })`.
  - `startDrain` keeps its waits, then awaits the same.
- **A failing step is logged.** The fix in `070dd35`: `within()` used to swallow a step's rejection, so a sink whose `close()` threw left no line. It now rejects when the work failed before its deadline, and `step()` logs the failure.

## Two copies and the docs (Task 3)

**`test/multi-copy/destroy.multi.ts`** runs two copies (Task 3):
- Copy A holds all five duties, its paced drain is behind, and each of its sink writes takes 1.5 s. Then `await A.destroy()`.
- **In the journal's order**, B's epoch records for the listener, events, sweep and compaction duties come before A's last position commit. B's drain epoch comes after it.
- **The sink writes:**
  - A's writes end at the target, and B's first write starts at target + 1;
  - every write follows the one before;
  - the sink holds every record once, from 1, with no gap, and `verifyEvidenceChain` passes;
  - A's duty metrics keep their epochs.
- After the tail check was relaxed to match T3d's (a record written after B's last read may follow it), 14 of 14 local runs passed: 12 alone, and 2 inside `npm run test:multi`.
- Before that, 2 of 27 runs failed. One was that check (17 records, where B's head read 16). The other run's output wasn't kept.

**Docs:**
- `docs/journal.md` "Stopping a copy": the steps, the 5,000 ms default, the worst-case table, `timeoutMs: 0`, and `await handle.destroy()` before exiting.
- `docs/approvals.md:55`: listeners close, with or without a journal.
- `docs/evidence.md`: the shutdown checkpoint's one attempt, and the last copy's final drain.
- `docs/proxy.md`: the upstream stops as the last step.

## Measured (`test/destroy.test.ts`, test durations on this machine)

| Case | D | Took |
|---|---|---|
| Sink up, final drain sends all | 5,000 | 158 ms |
| Sink never answers | 1,000 | 1,034 ms |
| Run past the runs deadline | 400 | 402 ms |
| D = 0, sink close held | 0 | 300 ms (setup included) |
| Proxy upstream ignoring stdin and SIGTERM | 500 | 4,034 ms |
| A duty stop that never settles | 1,000 | 1,121 ms |
| A compaction in progress (10 s checkpoint read) | 500 | 10,147 ms |

## Deviations (files outside the plan's list)

- `src/journal/duties.ts`: `unregister` keeps a retired duty's metrics, for the CTO's point that listener metrics keep their last values.
- `src/journal/writer.ts` (`flushQueued`) and `src/journal/file-store.ts` (`flush`): step 3 needs a flush that doesn't close the store.
- `src/journal/compaction.ts` (`inProgress`): step 8 waits for a running compaction past D.
- `test/hold-events-served.test.ts`: two tests made calls after `destroy()`, which are now refused.
- `test/clock-reset.test.ts`: the CL-1 shutdown with an `fsync` held uses `timeoutMs: 0`. Its flush would otherwise wait in the held `fsync` until the drain deadline.
- The `drained()` helpers in `evidence-sink` and `checkpoints` flush first, because the shutdown now sends the `completed` record.
- `CHANGELOG.md`: two older lines that said `destroy()` leaves the listener open and returns no promise.

## Where the plan or the draft differs from what was built

- **Step 2** also waits for decisions and acts in flight and for calls accepted before the flag. This is a superset of "dispatched calls".
- **The drain's write wait now ends when the write is aborted,** for the running drain too. A sink that ignores its signal no longer holds `drain.stop()`. The conformance stand-in's `drain.stop()` passes.

## Decisions needed

1. **Two unsigned operator texts:**
   - `MCPack: at shutdown, <step> failed (<message>); the shutdown went on.` §5.1 says only that a failure "is logged as an operator line".
   - `MCPack: handle.destroy() was called; this copy starts no approver listener.` §5.1 doesn't cover `createApproverListener` after `destroy()`; this build refuses it.

   Neither is in the docs. Sign them, or keep them as they are.

## Gates

On this machine (Node 22.23.3, WSL 2, 2026-12-11), after rebasing on `aaa69fc`:

| Step | Result |
|---|---|
| `npm run typecheck`, `typecheck:test`, `build` | Exit 0 |
| `npm run test:coverage` | Exit 0: 104 files, 4,816 passed, 1 todo; statements 99.47% (floor 99%), branches 98.02%, functions 98.83%, lines 99.78% |
| `npm run test:multi` (after the build) | Exit 0: 19 files, 67 passed, 1 skipped |
| `npx tsx test/harness/rc19-self-check.ts` | 83 passed, 0 failed |
| `npm run check:invisible` | Exit 0: 628 files clean |
| `cmp README.md docs/docs.md` | Same |
| Private terms, every file in the diff | 0 hits |

The latency harness wasn't run (engineer rules).
