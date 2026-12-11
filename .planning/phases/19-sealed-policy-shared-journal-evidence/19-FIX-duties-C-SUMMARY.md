---
phase: 19-sealed-policy-shared-journal-evidence
plan: FIX-duties-C
kind: fix (not a numbered plan)
status: complete (awaiting CTO review)
---

# 19-FIX-duties-C Summary: the expiry sweep (I-2 and N-3)

Engineer C's part of the board-approved duty fixes (2026-12-10): the expiry sweep marks an executing hold `uncertain` once, its commits carry the sweep duty's fence, and the duty's stop waits for a sweep in flight.

Commits on `fix/19-duties-c` (from b9091b0), not pushed:
- `e2f4b4c` fix(19-FIX-duties): I-2: an execution is marked uncertain once; the sweep reads hold/ fresh and fences its commits
- `34bd361` fix(19-FIX-duties): I-2, N-3: the gate's sweep carries the sweep duty's fence; the duty's stop waits for a sweep in flight
- `e06851e` test(19-FIX-duties): I-2: T3a across real copies: two copies sweep during a duty overlap, the execution is marked uncertain once
- this summary

## 1. The fixes

**I-2, step 1: marked uncertain once** (`src/holds/hold-store.ts`, `executionParts`). When an execution is already `uncertain` and the settlement isn't a late result, it now returns `undefined` if that settlement would mark the execution `uncertain` again. No second record, no second event. This is the actual fix. It covers both paths:
- two sweeping copies;
- the run's own timeout settling after the sweep's `copy_died` (Claude's M-1). This needs no second copy: one process is enough.

A late result (`late: true`) still settles an uncertain execution, as before.

**Claude's note, confirmed and pinned.** With step 1, when a run's timeout settles after `copy_died`, `settleOperation` gets `undefined` from `extra` and commits nothing. The hold stays a dead letter marked `copy_died`, and its operation record stays `running`, as the run left it. That is exactly the state a dead copy leaves, because the sweep never touches the operation record. The dead-letter operator's settle sets the operation's status without reading it, so it settles from either state. A test pins this: the hold record and the operation record are unchanged after the refused settlement.

**I-2, step 2: the fence.** `HoldStore.sweep(opts?: SweepOptions)` takes an optional `fence` getter.
- **Every commit is fenced.** All 8 commit sites go through one local `commit()` helper. It reads the fence before each commit and puts it in the commit's `expect`, so no site can miss it.
- **A lost fence stops the sweep cleanly.** A null fence, or a commit refused on the fence's key (`version:mcpack/duty/sweep`), sets `lost`. The sweep then stops before its next item. It doesn't throw, its report counts what it did, and `errors` is unchanged.
- **The fence is optional.** `Gate.expireAtMark` still calls `sweep()` with no fence: it runs at a clock reset, before the duties start, and the reset request's version guards it.
- **Wiring.**
  - The gate's option `sweepDuty: () => boolean` is replaced by `sweepFence: () => fence | null`. Only the holder's timer sweeps, and that sweep gets the fence.
  - `serve.ts` passes `journalSlot.sweepDuty?.fence() ?? null`.

**I-2, step 3: fresh scan.** The sweep scans `hold/` with `{ fresh: true }`.

**N-3: the stop waits.** The sweep duty registered no-op work, so losing or stopping the duty released its lock while a sweep could still be committing. `createSweepDuty` (in `serve.ts`, exported for tests only) is now the duty's work:
- `start` records the duty's handle.
- `stop` makes the fence null, so the sweep in flight stops before its next commit. It then waits for that sweep through the new internal `Gate.sweepIdle()`, and only then is the duty's lock released. This mirrors how the drain's stop waits for its checkpoint appends.
- The wait is bounded by `journal.durableWaitTimeoutMs` (default 2 s), the same bound the store's close uses. Past that bound the lock is released anyway, so shutdown never hangs. A commit still in flight then carries a fence that the next holder's epoch makes stale.
- The fence is null during a clean stop and a resign as well as on a loss. So a sweep stops quickly at shutdown instead of finishing every due record while the stop waits.

## 2. Tests: failed on b9091b0, pass after

| Test | On b9091b0 | After |
|---|---|---|
| holds: two sweepers, the second scanned before the first marked | the second reported `uncertain: 1` (2 records, 2 events) | 1 record, 1 event |
| holds: M-1, the timeout settles after `copy_died` | settlement committed (`true`): a second record and event | refused; hold and operation record unchanged |
| holds: M-1, the sweep commits between the timeout's read and its commit | the retry committed uncertain again (`true`) | refused at the retry |
| holds: N-3, a served copy's `unregister('sweep')` with the sweep's commit held at fsync | resolved at once; lock released mid-commit | waits; lock released after the commit; `windows: 1, errors: 0` |
| multi (`sweep-review.multi.ts`), T3a order (new holder, then old) | 2 `uncertain` records, 2 `hold.uncertain` events, 2 distinct eventIds | 1 and 1 |
| multi, old holder first (stale fence) | 2 records, 2 events, 2 distinct eventIds | old holder refused by its fence (`uncertain: 0, errors: 0`); 1 and 1 |

Added with the fix. These use new APIs, so they couldn't run on b9091b0:
- the hold store's fence: every commit carries it; null mid-sweep stops it with no error; null from the start commits nothing; a commit refused on the fence stops it; a conflict on a record, not on the fence, skips only that record;
- the gate:
  - a copy whose fence reads null doesn't sweep;
  - the holder's sweep commits carry the fence;
  - the fence turning null mid-sweep stops the sweep with no error;
  - `sweepIdle` waits for the sweep in flight;
  - `expireAtMark` sweeps without the fence while the copy doesn't hold the duty;
- `createSweepDuty`: the fence's lifecycle (null, the duty's, null while stopping, back at the next start); `stop` waits for the sweep; `stop` gives up after `waitMs` (fake timers).

I also mutation-checked the N-3 test: with `stop` not waiting, it fails.

## 3. Results (Node 22.23.3)

- `typecheck`, `typecheck:test`, `build`: pass.
- Focused suites, 501 passed: `holds`, `duties`, `clock-reset`, `run-on-approval`, `dead-letter`, `approval`, `reservation`, `check-back`, `gate`, `compaction`, `metrics`, `startup-keys`, `switch` and `journal-locks`.
- `npm run test:multi -- test/multi-copy/sweep-review.multi.ts`: 2 passed, about 1.8 s; stable over 5 repeated runs.
- Coverage: I ran the focused suites with coverage limited to `hold-store.ts`, `gate.ts` and `serve.ts`, then compared against the diff. Every changed line is covered. The only branches not taken on changed lines are the pre-existing "commit refused" ones on rewritten lines. I did not run the full `test:coverage`.
- Privacy grep (tracked files, commit messages): 0. No home-directory or nvm paths in added lines.

## 4. Where I departed from the reviewers' recommendations

1. **`gate.ts` changed beyond `expireAtMark`.** The sweep is scheduled in `gate.ts` (its `setInterval`), not in `serve.ts`, and the gate is what calls `holdStore.sweep()`. The fence and the in-flight wait need it. The changes:
   - `GateOptions.sweepDuty` is replaced by `sweepFence`;
   - a new internal `Gate.sweepIdle()`;
   - the tick passes the fence and tracks the sweep in flight.

   `expireAtMark` only gained a comment. Nothing public changed: the gate, `serve.ts`'s helpers and `HoldStore` are internal.
2. **One commit helper instead of 8 merged `expect`s.** It has the same effect as Gemini's per-site merge, and a ninth commit site can't forget the fence.
3. **A commit refused on the fence also stops the sweep.** Neither reviewer asked for this. An old holder's `fence()` stays non-null until its next retry notices the loss. Without this rule, that holder would try (and be refused on) every due record. With it, it stops at the first refusal. It is cheap: one comparison against the conflict code.
4. **No early return before the scan when the fence is null at the start** (Gemini's prototype had one). The gate's tick already checks the fence just before starting a sweep, and a null fence still commits nothing (tested).
5. **The stop makes the fence null on every stop, not only on a loss.** On a clean stop or a resign the duty stays held while its work stops, so `fence()` alone would let the sweep finish every record while the stop waits.
6. **M-1 behaviour: Claude's alternative is not taken.** Claude suggested recording such a settlement as evidence only. I kept the decided fix: return `undefined`. One consequence for the operator: suppose a tool-error result of a tool with side effects arrives in time but its commit lands after `copy_died` (the commit was delayed 5 s or more past the timeout). That result is not stored for the operator. A dead copy's result is lost the same way. Flagged in §6.
7. **Where the tests live.** In-process tests are in `test/holds.test.ts` (my scope), including a small served-copy fixture, rather than `test/duties.test.ts`.

   The multi-process test runs its own child script on the file store, the hold store and the duties. It doesn't use a full served copy, because `copy-runner` can't shorten the duty timings and isn't in my scope. It reuses `startLockHelper`'s `launch` parameter for the process plumbing. The served wiring (gate and `serve.ts`) is covered in process.

## 5. Doc text needed

No new operator log line, no metrics field, no public API change.

**CHANGELOG, "Upgrade notes (2.0.0 in progress)":**
> - With several copies, an executing hold whose run is past its deadline is marked uncertain once: one `uncertain` evidence record and one `hold.uncertain` event, even when two copies sweep during a duty handover, or when the run's own handler timeout is written after the sweep marked it (the sweep's commits carry the sweep duty's fence, 19-FIX-duties I-2). Before, each could write a second record and a second event with another `eventId`, which receivers couldn't deduplicate; this could also happen with one copy.
> - A run's handler-timeout outcome that reaches the journal after the sweep marked the execution `copy_died` (5 s or more past its deadline) changes nothing: the hold stays a dead letter marked `copy_died` and its operation stays as it was, as when the copy running it died. An operator settles it as any dead letter.
> - When the sweep duty moves to another copy, or the copy shuts down, the copy waits for a sweep in flight, at most `journal.durableWaitTimeoutMs`, before releasing the duty.

**Docs (metrics, where `holds` is described):**
> `holds.sweeps` counts a sweep that stopped because this copy lost the sweep duty to another copy (its counts are what it did before stopping); `holds.sweepErrors` does not count it.

**Process note in `PROPOSED-FIXES.md`:** Claude's correction holds. "Single-process server mode isn't affected by any issue" was wrong for I-2 (M-1); the fix covers the single-process case too.

## 6. Open points

- **The stop's bound** is `journal.durableWaitTimeoutMs` (default 2 s). A sweep in flight can also be waiting in a fresh catch-up, which reads without the write lock. The fence keeps a late commit safe either way. The CTO may prefer a fixed bound.
- **Tool-error results after `copy_died`** (see §4, item 6). Recording them as evidence only would keep the operator's information. That would be a separate change to `executionParts` (an evidence-only `uncertain` record with no event, like a late result after an operator's settlement). Not done.
- **Merge with engineer D.** My `serve.ts` changes:
  - the `sweepFence` line in `assemble`'s gate options;
  - one `JournalSlot` field;
  - a new block (`SweepDuty`, `createSweepDuty`) between `fencedCheckpoints` and `startDuties`;
  - the `startDuties` doc comment;
  - the sweep registration, right after the drain's registration in `startDuties`.

  D edits the drain section nearby: a textual conflict there would be adjacent lines only.
- **Rebuild needed.** The multi-process test needs `npm run build` first, like the others in `test/multi-copy/`.

## 7. Follow-up: CL-1 after the merge (0a5710d)

The coordinator's full `test:multi` on `feat/19-sealed-journal` (0a5710d) failed CL-1 once: the copy on time was already in the clock alarm right after the copy 10 s ahead started, before that copy's call. I merged 0a5710d into this branch (`8498f9a`).

**Cause: I-2's fresh `hold/` scan.** The copy on time holds every duty, the sweep among them. Its sweep now catches up on each run: every 200 ms in the copy runner, every 60 s by default. Catching up, it reads the ahead copy's startup batch, its `writer` record, which is stamped 10 s ahead, and the gate clock raises the alarm.

I measured how long after the ahead copy was ready the copy on time entered the alarm, with no call from the ahead copy:

| Build | When the alarm came, after the ahead copy was ready |
|---|---|
| b9091b0 | about 4.8 s (at its next duty retry) |
| from e34f7f6 (C) on, through 0a5710d | 64–85 ms |
| 0a5710d with only the sweep's `{ fresh: true }` removed | about 4.8 s again |

CL-1's "not yet in the alarm" check ran one request after the ahead copy was ready, so it raced that read.

**Judgement: correct behaviour, not a regression.** Reading batches stamped 10 s ahead must raise the alarm; that is CL-1's own claim. Before, the copy simply hadn't read them yet. In production a sweep every 60 s changes nothing beside the duties' 5 s retry.

**Fix (`e7c28ff`, test only).** CL-1 no longer assumes when a copy reads:
- Both copies start on time.
- The copy on time catches up explicitly: it has read the other copy's startup batches, which are on time, and it is not in the alarm.
- The other copy's clock steps 10 s ahead (a forward step raises nothing), and it writes a batch.
- The copy on time catches up again: it is in the alarm, more than 5 s behind. The alarm clears when its own clock catches up.
- The evidence is still `raised`, then `cleared`, and the ahead copy never alarms.

A second case keeps the original setup: a copy started 10 s ahead puts the copy on time in the alarm once its startup batches are read. Every state is asserted after an explicit catch-up.

**Runs.**
- `clock.multi.ts` 10 times under load (6 CPU hogs): 6 of 6 tests each time.
- Full `test:multi`, run 1: DU-6 failed (see below); everything else passed, CL-1 included.
- Full `test:multi`, run 2: 17 files, 61 passed and 1 skipped.

**DU-6: found while verifying. Not this branch's cause.** DU-6 bounds the listener's handover after a probe copy is killed at 7.5 s (the duties' retry interval plus 2.5 s). From 0a5710d on, the handover takes about 5.0 s in most runs and about 10.0 s in about 2 runs of 10. The traced counts:

| Build | 10 s handovers |
|---|---|
| b9091b0 | 0 of 10 |
| bb08611 | 0 of 10 |
| 04bf960 | 0 of 10 |
| 0a5710d / HEAD | 2 of 10, and 3 of 8 in an instrumented run |

The 10 s runs all have the same cause. The standby's first retry after the kill is skipped: `tick()` runs `exclusive(slot, retry)`, and the slot is busy with a beat (A's I-3 starts the beat timer before the first round; with A's I-6, a standby's beat awaits a `stat` of the heartbeat). Every fifth beat falls next to the retry. In the instrumented runs, every 10 s handover logged a skipped retry, and every 5 s handover a retry that ran. `src/journal/duties.ts` is engineer A's file, so I left it unchanged. Possible fixes:
- a retry that finds the slot busy with a beat waits for that beat, then runs;
- or a standby's heartbeat read doesn't hold the slot.
