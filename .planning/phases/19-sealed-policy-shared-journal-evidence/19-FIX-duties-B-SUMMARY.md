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
| `15b5727` | docs(19-FIX-duties): this summary |
| `4a0bd1d` | fix(19-FIX-duties): a settle whose kept-file deletion fails logs it (follow-up 1, below) |
| `7dfb0cf` | fix(19-FIX-duties): a restart behind two compactions accepts the alarm_gap in the kept file (follow-up 2: a pre-existing bug, outside I-1, below) |
| (last) | docs(19-FIX-duties): this summary, updated for the follow-ups |

Files: `src/journal/compaction.ts`, `src/journal/file-store.ts`, `test/compaction.test.ts`, `test/multi-copy/compaction-kept.multi.ts` (new). `src/journal/writer.ts` was not needed.

The CTO accepted I-1 as built, including the `!needsKept` choice (unlink under the lock), and asked for the two follow-ups below on the same branch.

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
- **Settle-path unlink errors:** I first left them as before (propagated, swallowed silently by the duty's tick). The CTO asked for them to be logged: follow-up 1 below.

## Doc text needed

**New operator line [DOCUMENTED]** (`keptFileNotDeletedLine`; on stderr through the store's `log`, or the compaction duty's `log` for a settle). It is logged when a kept file nothing waits for can't be deleted, either by a compaction that needed none or by a settle (follow-up 1). Exact text, where `<error>` is the error's message:

```
MCPack: warning: compaction couldn't delete its kept file (journal.kept), which nothing waits for (<error>). The replaced journal, deleted data included, stays on disk until the next compaction or the next start deletes it.
```

**`docs/journal.md`**, in the compaction / kept file section (suggested text):

> The kept file (`journal.kept`) is deleted only while the journal's write lock is held, and only by the compaction that made it: the copy deleting it first catches up and checks that the compaction record still names that compaction and that nothing waits for the file. A copy that paused after settling a kept file (stopped, frozen) therefore never deletes a newer kept file another copy made meanwhile. When nothing waits for the kept file at all, compaction deletes it before releasing the write lock; this adds one directory sync, a few milliseconds, to compaction's hold. If that deletion fails, compaction still completes, logs the warning above, and the next compaction or start deletes the file.

**CHANGELOG** (Phase 19 fixes, suggested):

> - Compaction's kept file (`journal.kept`) is deleted only under the journal's write lock and only by the compaction it belongs to. Before, a copy that paused between settling its kept file and deleting it could, on resuming, delete a newer kept file another copy had made, losing evidence not yet sent and making the next start refuse (duty review I-1).

## Follow-up 1: the settle's deletion failure is logged

`settleKept`'s two deletions (normal, and after the `alarm_gap` at the deadline) go through one helper. It logs `keptFileNotDeletedLine` when `deleteKeptFile` throws, instead of letting the duty's tick swallow the error silently. Nothing else changes: the record stays `kept: null`, and the next compaction or start deletes the file.

**Test** (`test/compaction.test.ts`): "a settle whose deletion fails, normally or at the raw-data deadline, logs the same line; the record stays cleared, and the next start deletes the file". An EIO on the settle's unlink, in both paths, logs the line exactly once. The test fails without the change (no line is logged) and on b9091b0, and passes now.

## Follow-up 2: a pre-existing bug fix, outside I-1. A restart behind two compactions was refused

**The bug** (found while testing I-1's deadline path; it needs one copy and no race):
1. A kept file passes its raw-data deadline while the checkpoint store is away. The settle writes an `alarm_gap` naming the stretch from the store's latest to that compaction's replaced head, then deletes the file (board decision 9).
2. FU-08 lets the next compaction run while the store is still behind. That compaction's kept file starts with the first snapshot, after the store's latest.
3. A restart before the store caught up was refused: "MCPack: the checkpoint store's latest checkpoint is seq 1, before the journal's first record (seq 33, a compaction snapshot), and its journal.kept file has another record at seq 1, …".

`checkBeforeJournal` looked for the store's latest inside the kept file. It consulted `alarm_gap` records only when there was no kept file, and only in the current journal; this gap is inside the kept file.

**The fix (option b, as the CTO decided).** `checkBeforeJournal` now handles the case where the store's latest predates the kept file, and the kept file starts with a snapshot at seq F, with `latest.seq < F - 1`. In that case:
- the kept file must hold **exactly one** `alarm_gap` record;
- it must name **exactly** seq `latest.seq + 1` to `F - 1`;
- it must be in the kept file's verified chain. `inspectJournal` hands `onBatch` only records the chain verified, and the chain lets a file start after seq 1 only with a restatement.

The kept file must still verify to the restatement's link and rebuild the snapshot, as always. The setting at `latest.seq` lies in the unverifiable stretch, so it isn't compared; the existing no-kept-file `alarm_gap` path doesn't compare it either. The function resolves `'kept_file_after_alarm_gap'`. File-store ignores the value.

Everything else keeps the refusal:
- no gap;
- two gaps (even naming the same stretch);
- a wider or narrower stretch at either end;
- a gap only in the current journal, after the second snapshot;
- a gap altered in the kept file, which takes it out of the chain.

Two paths are unchanged:
- the "kept file missing" path, where the journal's own `alarm_gap` must name `latest + 1` to the replaced head;
- the path where the store's latest is inside the kept file.

**Tests** (`test/compaction.test.ts`, describe "a restart while the checkpoint store is behind two compactions: the alarm_gap in the kept file (§8 decision 9)"):

| Test | On b9091b0 | Now |
|---|---|---|
| The probe's sequence. The restart is accepted; its startup checkpoints bring the store past the second snapshot; the kept file then settles and goes; a later restart verifies as usual | refused | passes |
| The store caught up before the restart (second restatement acknowledged): nothing in the kept file is needed | passes | passes (guard) |
| Each wrong shape is refused with its reason (none, two, from − 1, from + 1, through − 1, through + 1, only in the journal, altered). A crafted exact gap is accepted as the control. With the kept file deleted, the no-kept-file rule refuses as before | fails (the exact-gap control is refused) | passes |

The crafted gaps are committed the way the settle commits one, so they are in the chain. To get a kept file holding only the crafted gap, the first kept file settles normally, and the test then takes the store's checkpoint at its restatement back.

**New refusal reasons.** These are inside the [DOCUMENTED] `keptFileRefusal` sentence. F is the kept file's first seq; `seq L+1–F-1` is the missing stretch:
- `its journal.kept file starts after it too (at seq F, a snapshot) and no alarm_gap record in it names seq L+1–F-1`
- `its journal.kept file starts after it too (at seq F, a snapshot) and it holds more than one alarm_gap record`
- `its journal.kept file starts after it too (at seq F, a snapshot) and its alarm_gap record names another stretch than seq L+1–F-1`

The first one replaces today's "has another record at seq L" in this case. That reason was always the refusal there, and it was misleading: the kept file has no record at L at all. The refusal itself is unchanged. I'm flagging the wording change in case you want today's text kept.

**Doc text** (`docs/journal.md`, where the startup comparison with the checkpoint store and `alarm_gap` are described; suggested):

> If the checkpoint store stays unreachable past a kept file's raw-data deadline, the kept file is deleted after an `alarm_gap` record names the stretch that can no longer be verified. A later compaction may run while the store is still away. A restart before the store catches up then verifies the newer kept file and accepts that one `alarm_gap` in it, which must name exactly the stretch from the store's latest checkpoint to the earlier snapshot. Anything else is refused as before.

**CHANGELOG** (Phase 19 fixes, suggested):

> - A restart no longer refuses to start when the checkpoint store was unreachable past a kept file's raw-data deadline and a later compaction ran before it came back. Startup accepts the `alarm_gap` record in the kept file when it names exactly the unverifiable stretch.

**Residuals (by reading; not changed, your call):**
- **The store's latest is exactly the earlier snapshot's replaced head** (`latest.seq === F - 1`, an empty stretch). This is still refused with "has another record". Accepting it safely needs the link check of the `'linked'` case, applied to the kept file's restatement. That is not done.
- **The store was unreachable when a compaction ran.** That compaction records `anchoredSeq: null`, so if its kept file later goes at the deadline, its `alarm_gap` starts at seq 1. That is wider than `latest + 1`, so it is refused here, as it is on the existing no-kept-file path. So an outage that spans two deadlines (three compactions) still refuses a restart. Carrying the last known anchor into a compaction made while the store is away would close it.

## Focused results after the follow-ups

- `test/compaction.test.ts`: 57/57.
- With the other compaction-related in-process files: 10 files, 419/419.
- `npm run test:multi -- test/multi-copy/compaction-kept.multi.ts` (after rebuilding `dist/`): 1/1.
- typecheck, typecheck:test and `check:invisible`: clean.
- Every new statement is covered.
