---
phase: 21-response-hook-and-watch-only-mode
plan: 21A-18
requirements: A-28 (round 4), N23, B-21A-31, B-21A-34; draft 2.3's last four bullets and its Tested bullet
status: complete (awaiting CTO review)
---

# 21A-18 Summary: admission records across a content-key switch

Branch `plan/21a-18-plan-check`, from the phase branch at `c383fad`. Not pushed.

**Board checkpoint: did not fire.** The measured frame limit is 17,408 bytes (`MAX_FRAME_BYTES`), and Phase 19's Q5 (a) is not narrowed (the switch's carry rule is unchanged).

## Commits

| Commit | What |
|---|---|
| `0153941` | feat: carried counters in plan admission, merged balance, compaction drop, startup measure; CHANGELOG, `docs/journal.md` |
| `7dcad2a` | test: gate-level, store-level, unit and multi-process tests |
| (this file) | docs(21A-18): summary |

## Measured (SHA-384, key IDs `c1` and `p1`, the largest `seq`)

Entries one `mcpack/carried` frame holds: **95 `usage/`, 94 `rolling/`, 90 `admission/user/`, 88 `admission/watch/user/`**, as the draft says (a test asserts them). With 13-character key IDs (`content-key-2`): 79 `usage/`, 76 `admission/user/`. The plan's "94 and 88 with the other key IDs" are the `rolling/` and watch prefixes, not other key IDs.

## What changed

- `plans/admission.ts`: `mergeAdmission` moved here from `holds/admit.ts`; new `pruneCarried` (each carried record through `pruneUser`, every plan used), `withMergedBalance`, and the prefixes `USER_ADMISSION_PREFIX` and `WATCH_USER_ADMISSION_PREFIX`.
- `plans/plan-store.ts`: `userAdmissionKeyOf` and `admissionKeyOfPerson` take a prefix (default enforce's); `carriedAdmission` moved here (a cycle with `admit.ts` otherwise) and takes the prefix. `declare` judges the merged record (carried pruned at `now`), writes the active record's own lists with the merged bucket after the token, for an admitted plan and for an admission refusal; the generic `deny` takes its token from the merged balance too.
- `holds/admit.ts`: the same for a call hold (carried pruned, merged judged, active record written with the merged bucket).
- `journal/compaction.ts`: an `admission/` record that doesn't fit the active setting and isn't on the carried list is dropped. A pre-21A snapshot has none (its restatement was refused at sealing), so `checkBeforeJournal` rebuilds a Phase 20 snapshot unchanged (tested with the prior build).
- `journal/switch.ts`: before the first closing batch the switch computes the list it will write (the existing list, dead letters including running calls the closing batches will make so, live windows) and measures it as the writer would at the largest `seq`; over 17,408 bytes it throws the draft's text, writing nothing. `n` counts the whole list; `bytes` is thousands-grouped, as the limit.

## Decisions

1. `n` in the text is every item on the list to be written, earlier switches' items included (the frame depends on all of them).
2. Watch mode is not switched to the `admission/watch/user/` prefix here: plan-store and hold admission still use `admission/user/` (the plan that moves watch's keys passes the prefix, which the functions now take). The watch prefix is tested at the helper, compaction and measure level.
3. The refusal that takes no token (merged bucket empty) writes nothing, as before.
4. A second compaction by another copy while the first snapshot's kept file waits for the sink returns `kept_waiting` ("evidence first"); the multi-process test therefore compacts once and starts a second copy over the snapshot. Two compactions are tested at store level.

## Tests

14 new tests; **13 fail with `src/` at `c383fad`**, plus one changed assertion (the compaction edge test now expects the unlisted admission record dropped, `dropped.keys` 8). The 14th (the Phase 20 build's snapshot, via the prior build) is a guard that passes on both. New: `switch.test.ts` 7 (merged balance for a plan, a call hold and a refusal; expired carried record and a live one; the maxima; 17,409 refused and 17,408 switching, the record as measured; a running call counted), `compaction.test.ts` 4, `admission.test.ts` 3, `switch.multi.ts` 1 (real locks, a regression guard).

## Files outside `files_modified`

`CHANGELOG.md` (the line, under "Phase 21 (in progress)", where the file's 21A lines live), `docs/journal.md` (the size limit and advice the error text points to, under "Switching keys"), `test/multi-copy/switch.multi.ts` (instead of `compaction.multi.ts`, which needs no change).

## Gates (Node 22.23.3)

| Gate | Result |
|---|---|
| build, typecheck, typecheck:test | clean |
| `check:invisible` | 803 files clean (read) |
| `test:coverage` | 123 files, 6,070 tests pass; statements **99.42%** (20,219 of 20,335) |
| `test:multi` | 23 files, 87 passed, 1 skipped; `switch.multi.ts` and `compaction.multi.ts` pass |
| `example:e2e` | all 30 checks PASS |
| `rc18-self-check`, `rc19-self-check` | 90 and 83 passed, 0 failed |
| `journal-soak.ts --quick` | PASS (100,000 calls, 1 compaction, largest journal 101.5 MiB of 132.0) |
| Private-terms grep, every changed file | 0 |
