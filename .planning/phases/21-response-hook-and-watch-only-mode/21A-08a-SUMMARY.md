---
phase: 21-response-hook-and-watch-only-mode
plan: 21A-08a
requirements: S2, B-21A-12 (call half), B-21A-17, draft 2.7 (first column)
status: complete (awaiting CTO review)
---

# 21A-08a Summary: D9 in both modes at a call's commit

Branch `plan/21a-08a-d9-call-commit`, from `feat/21a-enforce-watch-meta` (`e0e059f`). Not pushed. The board checkpoint did not fire: the only user of the `evidenceIo.watch` seam outside tests was `serve.ts` itself (the buffer option it set), and every answer in the call column of §2.7's table is reachable from the code.

## Commits

| Commit | What |
|---|---|
| `8090ff9` | feat(21A-08a): D9's watch branch deleted; the buffer's conflict names its cause (Task 1) |
| `58434f8` | feat(21A-08a): a call's commit answers with its cause's rule; tests, vocabulary, changelog (Task 2) |
| (this file) | docs(21A-08a): summary |

## 1. What changed and why

- **Deleted (draft 2.7 "Deleted").** The buffer's `watch` option, `watch` field, go-ahead, `#unrecorded`, `#pendingGap`, `writeGap` and the gap writer; `d9AlertLine`'s watch wording and parameter; the drain's two `writeGap` calls; the pipeline's `watch` branches (`PipelineHooks.journal` now returns `{ rule }`); `EvidenceIo.watch` and its use; the `gap` cause `'unrecorded'` (`src/contracts.ts`, `docs/contracts.md` block, `GAP_CAUSES` in `format.ts`); `metrics().evidence.unrecorded`. `BufferJournal` lost `store`, `gateNow` and `policyHash` (only the gap writer read them). `evidence.gapRecords` stays.
- **A journal holding an `unrecorded` gap record no longer opens** (shape damage, "its gap record has a missing or unknown cause"); pinned in `journal-recovery.test.ts` and `journal-format.test.ts`.
- **Causes at the commit.** `EvidenceBuffer.commit` refuses an ordinary batch with `evidence_unavailable:buffer|disk|failed`. `D9_RULES` maps those three to `D9_CAUSE_RULES`; a new `callCommitRule` (`reserve.ts`) is the one mapping for a call's `authorized` commit on both paths of stage 9: `record_too_large`, `superseded` to `journal.superseded`, `D9_RULES`, else `quota.store_refused`. `journal.superseded` is not counted in `refusedD9` (it never was: the draining hook's refusal isn't).
- **Late success.** No code change was needed: the `denied` record already carries the call's decision ID, the `authorized` record's own, and nothing dispatches before a commit resolved `ok`. Tests pin it (served deployment with a stalled `fsync`, and the unreserved path with a store that lands the batch after answering `durable_timeout`).

## 2. Decisions

- **`gapCount` removed from the `gap` record type** (and its `docs/contracts.md` block). Only the `unrecorded` cause used it; the draft's "Deleted" list names the cause, not the field. One optional field, no writer left. Easy to restore if the CTO reads the draft narrowly.
- **`D9_RULES` extended as the plan says; this also changes a run on approval's reservation** (`reserve.ts` `refused(d9)` near the claim): `evidence_unavailable:<cause>` there now gives the cause's rule instead of `quota.operation_in_flight`. `guardApprovals` answers `journal_unavailable` before the run's reservation is reached in practice, and 21A-08b owns the run column; no test changed. `superseded` is deliberately not in `D9_RULES`, so the run path is untouched by the fence mapping.
- **The "D9 began after the question" row is driven by letting the pipeline's question pass** (`vi.spyOn(EvidenceBuffer.prototype, 'verdict').mockReturnValueOnce(undefined)`) with D9 genuinely on (free space read low). There is no deterministic way to make the cause begin between the question and the commit in a served deployment. The table's other rows run at the quotas and pipeline over a store that answers each conflict, on the reserved and the unreserved path.
- `d9-faults.multi.ts` needed no change: it already asserts zero effects, the generic refusal and `refusedD9` after a failed write (the `journal_failed` row, unchanged answer), and the disk-low rule in the full-volume case (skipped locally).

## 3. Deviations and files outside `files_modified`

Needed because `BufferJournal` shrank, the gap cause went, or a test pinned old behaviour:
- `src/evidence/drain.ts` (the two `writeGap` calls), `src/conformance/stand-in.ts` (its `buffer.start` call; unused `POLICY_HASH` import).
- `test/duties.test.ts`, `test/evidence-sink.test.ts` (`buffer.start` calls), `test/evidence-records.test.ts` (a sample `gap` used `unrecorded`), `test/journal-recovery.test.ts` (new startup-refusal test), `test/generation-fence.test.ts` (the call-fence scenarios, beside the 21A-04 ones), `test/evidence-sink.test.ts` line 1516 (`unrecorded: 0` in a metrics match).
- `CHANGELOG.md`: one line under "### Phase 21 (in progress)" (the plan's own rule).
- `docs/docs.md`, `docs/evidence.md` lines 296 and 300 still describe watch mode's `unrecorded` and the `gap` record: they are 21A-27c's page-by-page checklist (plan check M23) and were left alone.

## 4. Tests

18 tests fail with `src/` and `docs/` at `e0e059f` (new or changed test files over the base): the 16 conflict-row cases that moved (`evidence_unavailable:*` and `superseded`, both paths), the call fence in both writer-record forms and with a rolling cap, the disk-low-at-commit case, the buffer's cause-named conflict and verdict, `unrecorded` refused at startup, and the metrics key list. The late-success and `completed`-never-refused tests pass at the base too: they pin behaviour that already held and that the draft requires documented. New in `d9.test.ts`: the table rows (8 conflicts times 2 paths), the cause-named conflicts, `completed`/`uncertain` through for each cause, a call in flight finishing under D9, the late success twice. The old D9-3 watch tests and the gap-writer tests are removed.

## 5. Gates (Node 22.23.3)

build, typecheck, typecheck:test pass; `check:invisible`: 771 files clean (read, not assumed). `test:coverage`: 120 files, 5,549 tests pass; statements 99.44%. `test:multi`: 21 files, 77 passed, 1 skipped (T-D1 full volume); `d9-faults.multi.ts` ran (T-D1 RLIMIT_FSIZE passed). `example:e2e`: 31 PASS lines, no FAIL. Private-terms grep: 0 on every changed file. `compaction.test.ts` and `cli-approve.test.ts` pass alone (99 tests); the multi run was green.

Latency `--gated --quick` (not judged), N=32 with a plan: run 1 HL 24.9 ms (limit 20, unjudged; base reads about the same); run 2 p50 38.7 / p99 55.3 ms, a miss with B1 also slow (p99 14.5) while the machine was loaded; rerun p50 24.9 / p99 34.7, N=1 0.762 / 2.024, without plan N=32 5.51 / 6.95. `--durable --quick`: exit 0; G0'd N=1 7.74 / 11.57, N=32 15.25 / 20.29; Gp'd N=1 7.01 / 10.54, N=32 23.74 / 31.13 (p50 / p99 ms). No change beyond noise.
