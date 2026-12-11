---
phase: 19-sealed-policy-shared-journal-evidence
plan: FIX-duties-B
kind: fix (not a numbered plan)
status: complete (awaiting CTO review)
---

# 19-FIX-duties-B Summary: I-1, compaction's kept file is deleted only by the compaction it belongs to

Fix engineer B. Branch `fix/19-duties-b`, cut from `b9091b0`. Node 22.23.3. Not pushed, not merged.

**The issue (I-1, critical).** `journal.kept` was unlinked by its fixed name outside the journal's write lock, and nothing checked whose file it was. Three places did this:
- the settle, right after committing `kept: null`;
- the settle at the raw-data deadline, right after committing the `alarm_gap`;
- compaction's after-release step, when nothing waited for the file.

A copy could stall between its settle commit and the unlink (`SIGSTOP`, a frozen cgroup). Meanwhile another copy took the duty over and compacted, which made a new kept file. When the first copy resumed, it deleted that new file. Two things followed:
- evidence not yet sent was lost;
- with checkpoints, the next start was refused (`keptFileRefusal`).

This is the review's T3b.

**The fix** is the one the board approved, with the reviewers' corrections:
- `deleteKeptFile(expectedRestatementSeq)` takes a required argument. It runs inside `writer.exclusive`, whose catch-up runs first.
- It unlinks only while `mcpack/compaction` still names that compaction (same `restatementSeq`) with `kept: null`. Otherwise a newer compaction owns the file, and it stays.
- It has no inode check. The settle reads the journal, so a settle in another copy or after a restart still deletes the file.
- Both settle paths, normal and `alarm_gap`, pass their record's `restatementSeq`.
- In `compactLocked`, when nothing waits for the file (`!needsKept`), the kept name is unlinked after the rename, before the lock is released.
- That unlink's error is caught and logged (a new operator line). The compaction still succeeds, and `finish` (the after-release step) still brings the view and cursor to the new file. The next compaction or start deletes the file.

## Commits

| Commit | Change |
|---|---|
| `781e655` | fix(19-FIX-duties): the kept file is deleted only by the compaction it belongs to (I-1), with its in-process tests |
| `2d32910` | test(19-FIX-duties): I-1's T3b across real processes |
| (this) | docs(19-FIX-duties): this summary |

Files: `src/journal/compaction.ts`, `src/journal/file-store.ts`, `test/compaction.test.ts`, `test/multi-copy/compaction-kept.multi.ts` (new). `src/journal/writer.ts` was not needed.

## Tests: failed on b9091b0, pass with the fix

To check the base, I stashed only `src/`, rebuilt `dist/` for the multi-process test, ran the tests, then restored and rebuilt.

**In process (`test/compaction.test.ts`, describe "I-1: the kept file is deleted only by the compaction it belongs to"):**

| Test | On b9091b0 | Fixed |
|---|---|---|
| T3b: copy A stalls between its settle commit and the deletion. B compacts meanwhile, with unsent evidence and checkpoints. Then: A leaves B's kept file; the drain reads B's evidence in both copies; a restart verifies against the checkpoint store from the kept file; B's settle deletes it | fails: A's deletion returns `true` and the file is gone | passes |
| T3b at the raw-data deadline: the same race, with A stalled after its `alarm_gap` commit | fails (same) | passes |
| The deletion itself: false with no compaction, while the record still waits, or for another compaction's seq; true only for this compaction with `kept: null` | fails: deletes while the record still waits | passes |
| `!needsKept`: both of compaction's removals of the kept name happen while the write lock is held | fails: the second ran unlocked (`['exclusive', null]`) | passes |
| `!needsKept` race: A stalls at that unlink while B writes unsent evidence and compacts. B waits for the lock, and its kept file survives | fails: B's kept file deleted | passes |
| `!needsKept` unlink fails (EIO): compaction succeeds and logs the line once. The view follows the new file (`compactions: 1`, `recordsSinceSnapshot: 0`, `snapshotBytes` = file size, commits work). The next start deletes the file | fails: `compact` rejects | passes |
| The new line [DOCUMENTED] | fails (no such export) | passes |
| Guard against the inode approach: a settle in another copy, and one after a restart, delete the file | passes | passes |

**Multi-process (`test/multi-copy/compaction-kept.multi.ts`).** Bare child copies run `dist/`, with the duties at 100 ms heartbeat, 1 s liveness and 200 ms retry. The sequence:
1. A compacts with unsent evidence.
2. A's one-shot drain sends it, and A's settle commits `kept: null`.
3. A waits right before the deletion, and the test sends it `SIGSTOP`.
4. B takes the compaction duty over, writes unsent evidence and compacts.
5. The test sends A `SIGCONT`, and A runs its deletion.

On b9091b0 A's deletion returned `deleted: true` and `keptExists` was `false`. With the fix:
- A's deletion returns `false`, and B's kept file survives;
- B's drain sends the evidence: the file sink's chain verifies, every `evidenceSeq` appears once and in order, B's unsent record is in it, and there are two restatements;
- B's own settle then deletes the file.

Five runs passed, each taking 1.6 to 2.1 s.

## Focused results

- `test/compaction.test.ts`: 53/53 (8 new).
- The other in-process files that touch compaction: checkpoints, duties, journal-format, catch-up, cli-mcpack, metrics, journal-locks, reservation and switch. With compaction, 10 files and 415/415 tests pass.
- `npm run test:multi -- test/multi-copy/compaction-kept.multi.ts`: 1/1, five runs.
- `npm run test:multi -- test/multi-copy/compaction.multi.ts` (T-M4, which exercises the moved `!needsKept` unlink with other copies writing): 2/2, one run.
- `npm run typecheck` and `npm run typecheck:test`: clean.
- `npm run check:invisible`: clean.
- Coverage (compaction tests only, for the changed files): every new statement and function is covered. The two uncovered branches nearby are the pre-existing `written.ok === false` paths of the settle.

## The write lock's extra hold

I measured on this machine: WSL2, ext4, Node 22.23.3, a shared machine at load average about 0.8. This was not a judged run. I used real OS locks (I-worker), a store of about 100 KB, and 40 rounds. The script was throwaway and is not committed.

| What | p50 | p90 | max |
|---|---|---|---|
| Settle: the new exclusive section of `deleteKeptFile` (catch-up, check, unlink, directory `fsync`), per settled kept file | 4.97 ms | 5.10 ms | 5.95 ms |
| Its lock wait (uncontended) | 0.05 ms | 0.09 ms | 0.23 ms |
| `!needsKept`: unlink plus directory `fsync`, now inside compaction's hold | 4.93 ms | 5.16 ms | 5.98 ms |
| For scale: compaction's whole hold, kept file waiting / nothing kept | 20.5 / 25.3 ms | 23.3 / 27.5 ms | 23.6 / 28.3 ms |

Almost all of the extra hold is the directory `fsync`. It happens once per compaction cycle, not per call. Compaction runs at most hourly with deleted sealed data, otherwise daily, or by size. A flush that queues behind it waits at most those few ms more, once per compaction. Before the fix, the settle's unlink took no lock, and the `!needsKept` unlink ran after the lock was released.

## Departures from the reviewers' recommendations

- **`!needsKept`:** I followed the decision (unlink under the lock, as Gemini proposed), not Claude's alternative of not creating the link when nothing waits. That alternative would save the 5 ms above. The measured cost is reported so the CTO can choose.
- **Where the `!needsKept` unlink sits:** after the cursor update, not inside the `try` right after `renameDurably` as in Gemini's prototype. Both are under the lock and equivalent. Placed there, the copy already follows the new file when the unlink runs, and the `try`/`catch` that closes the new descriptor only covers the snapshot write.
- **"Report":** the failure is reported as an operator log line through the store's `log`, not as a metric.
- **Unchanged:** a settle's unlink error (now under the lock) still propagates, and the duty's tick swallows it silently, as before. The file then stays until the next compaction or start. Logging the same line there would be a one-line follow-up; I left it out of scope.

## Doc text needed

**New operator line [DOCUMENTED]** (`keptFileNotDeletedLine`; on stderr through the store's `log`). Exact text, where `<error>` is the error's message:

```
MCPack: warning: compaction couldn't delete its kept file (journal.kept), which nothing waits for (<error>). The replaced journal, deleted data included, stays on disk until the next compaction or the next start deletes it.
```

**`docs/journal.md`**, in the compaction / kept file section (suggested text):

> The kept file (`journal.kept`) is deleted only while the journal's write lock is held, and only by the compaction that made it: the copy deleting it first catches up and checks that the compaction record still names that compaction and that nothing waits for the file. A copy that paused after settling a kept file (stopped, frozen) therefore never deletes a newer kept file another copy made meanwhile. When nothing waits for the kept file at all, compaction deletes it before releasing the write lock; this adds one directory sync, a few milliseconds, to compaction's hold. If that deletion fails, compaction still completes, logs the warning above, and the next compaction or start deletes the file.

**CHANGELOG** (Phase 19 fixes, suggested):

> - Compaction's kept file (`journal.kept`) is deleted only under the journal's write lock and only by the compaction it belongs to. Before, a copy that paused between settling its kept file and deleting it could, on resuming, delete a newer kept file another copy had made, losing evidence not yet sent and making the next start refuse (duty review I-1).

## Anything not settled

**A pre-existing gap, not I-1 (found while writing the deadline test; confirmed with a throwaway probe, not committed).** It needs one copy and no race:
1. A kept file passes its raw-data deadline while the checkpoint store is unreachable, so the settle writes the `alarm_gap` and deletes the file.
2. FU-08 then allows the next compaction while the store is still behind (`anchoredSeq: null`). That compaction makes a kept file waiting for checkpoints.
3. If the copy restarts before the store holds a checkpoint at or after the second restatement, `checkBeforeJournal` refuses the start: "…its journal.kept file has another record at seq 1…".

Two reasons:
- The kept file (the first snapshot onward) starts after the store's latest.
- `alarm_gap` records are consulted only when the kept file is missing, and only from the current file. This `alarm_gap` is inside the kept file.

The operator is told to restore a backup or start over with an empty checkpoint store. Possible fixes (CTO's call):
- FU-08 holds the next compaction until the store anchors past the `alarm_gap`;
- or startup accepts a kept file that starts with a snapshot and holds an `alarm_gap` naming exactly `latest + 1` to that snapshot's replaced head.

Out of my scope; not changed.
