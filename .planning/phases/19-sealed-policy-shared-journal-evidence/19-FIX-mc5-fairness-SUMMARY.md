---
phase: 19-sealed-policy-shared-journal-evidence
plan: FIX-mc5-fairness
kind: fix (not a numbered plan)
status: complete (awaiting CTO review)
---

# 19-FIX-mc5-fairness Summary: MC-5's 2.8 s call was compaction's hold, not starvation

CI run 48446671052 (531520e, `journal-multi`) failed MC-5 with one idle call of 2,796.73 ms. The suspicion was starvation: I-worker's 0.2 ms fairness window too short for a starved waiter, so the saturated copy keeps re-taking the lock. The evidence refutes it. The long calls are one long hold: 19-15's compaction holds the write lock as one exclusive section, CPU-bound, and the other copy's first flush after it holds the lock again while it catches up on the replaced journal file. Overtakes never passed 2, in CI or locally.

CTO decision: A and D now; B and C carried to the 19-18 board list as a 19-15 follow-up.

Commits on `fix/19-mc5-fairness` (from 531520e), not pushed:
- `7edfc4e` test(19): MC-5 reports what held up its longest call and wait
- `6c7f088` feat(19): the writer stamps and counts compaction's exclusive holds, apart from flushes (D)
- `31fba4e` test(19): MC-5 runs with compaction off; MC-5c reports a call beside a compaction (A)
- this summary

## 1. The evidence

**CI.** MC-5's own line: longest idle wait 1,180.99 ms, overtakes p99 1 and max 2, longest idle call 2,796.73 ms. The failing assertion was the call bound; the wait bound passed. A long wait overtaken at most twice is a long hold, not repeated re-takes.

**Locally.** A diagnosis-only trace of each I-worker acquisition (when called, when posted, when the lock was seen held, how many tries), never committed, showed holds of the write lock with no flush stamp. The writer's only other lock holder is `exclusive()`, which only compaction calls. Each long wait sat inside one such hold, with the compacting copy's event loop stalled for 0.5–1 s on its own CPU work.

**Controlled, under contention** (CPUs 0–1 with two CPU hogs, 4 runs each):

| | Longest wait | Overtakes in it | Longest call | Compactions |
|---|---|---|---|---|
| compaction on | 1,253–1,268 ms in 3 runs (67 ms when the compaction missed the idle copy's calls) | 0 | 1,746–1,811 ms | 1 per run |
| compaction off | 57–361 ms | 0–1 | 241–482 ms | 0 |

With compaction off, the worst wait waited for one slow busy flush (410 ms), again with no re-takes.

## 2. The changes

**A. MC-5 with compaction off.** MC-5 measures what WB's no-starvation rules are about, so its copies run with `journalIo.compactionTimers: false` (a copy runner option) and the test asserts no compaction ran. MC-5c, new and reported only, puts a copy that compacts beside one that calls every 20 ms. It reports the compaction's hold, the other copy's calls and flushes that waited on it, and each copy's first flush after it. It asserts only that every call completes and that the hold is stamped and counted (D). A typical local line: a hold of 342 ms; one call overlapping it, 503 ms (a 330 ms wait, then a 170 ms hold while the other copy caught up on the replaced file).

**D. Exclusive holds recorded.** `JournalWriter.exclusive()` measures its lock wait and its hold. It reports them through a new optional `WriterObserver.exclusive()` and through `stamped()`, which now carries a kind (`'flush'` or `'exclusive'`). The file store counts them in `journalMetrics().exclusive` (`holds`, `maxHoldMs`, `maxLockWaitMs`). Nothing public changed: `metrics().journal` names its fields and doesn't include these, and `JournalIo.flushStamps` and the store options are internal. A unit test in `compaction.test.ts` checks one exclusive stamp per compaction and metrics equal to it.

**Reporting.** MC-5 and MC-5c map the test's times onto the copies' clock (a `now` command on the copy runner). On WSL2 a process's wall-clock origin drifts from its monotonic clock, so processes started at different times disagree, by seconds at times; copies started together agree with each other.

## 3. Gates (Node 22.23.3)

- `typecheck`, `typecheck:test`, `build`: pass.
- `test:coverage`: 4,012 tests pass; statements 99.51% (floor 99%).
- `test:multi`, three runs: 44 passed and 1 skipped each (128–148 s). MC-5, compaction off: longest idle call 567, 146 and 176 ms, overtakes at most 1. MC-5c: compaction's hold 270–283 ms; the call beside it 409–420 ms.
- `check:invisible`, privacy (tracked files, this summary and the commit messages), a code-point scan: pass.

## 4. Carry items

- **19-18 board list (19-15 follow-up, board-reviewed compaction):**
  - **B.** Build the snapshot before taking the write lock. Under the lock, only fold in what arrived since, then write, rename and fsync. Compaction's hold drops from about 1.25 s under contention to tens of ms. A lone copy's calls stop waiting out its own compaction. It needs its own latency bound, judged in MC-5c or a compaction test.
  - **C.** Reload a replaced journal file in the catch-up before the lock, not under it, so the other copy's first flush after a compaction doesn't hold the lock for its reload (about 0.5 s).
- **Nothing public from D.** `journalMetrics().exclusive` is internal. If the board wants compaction's hold in `metrics()`, that is a new public field for 19-18.
