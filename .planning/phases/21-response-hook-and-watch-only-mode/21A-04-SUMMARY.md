---
phase: 21-response-hook-and-watch-only-mode
plan: 21A-04
requirements: B-21A-20, B-21A-37, A-9 (with R2, R3, R5), N12; draft 1.7 parts 1 to 3
status: complete (awaiting CTO review)
---

# 21A-04 Summary: the generation fence

Branch `plan/21a-04-generation-fence`, from `feat/21a-enforce-watch-meta` (`e2bd4a0`). Not pushed.

## Commits

| Commit | What |
|---|---|
| `1dbecaf` | feat(21A-04): supersession on either writer record form; `isFencedBatch`; fenced batches fail `superseded` under the lock; tests; changelog line (Tasks 1 and 2, one commit, see deviations) |
| (this file) | docs(21A-04): summary |

## 1. What changed and why

- **Supersession (part 1), `src/journal/file-store.ts`.** New `noteTally()` runs at the end of `settle()`, which every catch-up goes through (the unlocked one a read makes and the writer's `beforeWrite` under the lock). It compares `writers.generation` (the tally the startup check reads) with this copy's and, for a higher one not yet reported, sets `supersededBy` and calls `onSuperseded`. The `writer`-record path (`noteWriterRecord`) is unchanged and still fires first for that form; the tally covers `mcpack/writers`, which a compaction writes in place of every earlier `writer` record. `compaction.ts` needed no change.
- **The classifier (part 3), `src/evidence/buffer.ts`.** `isFencedBatch(batch)`: ordinary, or writes state (any `put` outside `evidence/` and `outbox/`, a deletion included) together with an `approval` or `dead_letter` record (any outcome), or with a `plan` record whose outcome is `deny`. `isOrdinaryBatch` and D9's use of it are untouched.
- **The fence (part 2), `src/journal/writer.ts` and `file-store.ts`.** `WriterEntry.fenced` (optional, so existing entry literals still typecheck) is set from `isFencedBatch` when the batch is queued. `JournalWriterOptions.superseded` is asked in `#write`, right after the catch-up under the lock; every fenced entry then fails the new conflict `superseded` (added to `ConflictCode`) and its keys cascade to dependent batches, as `notAfter` does. Nothing of it is written.
- **The draining check, `src/serve.ts`.** Uses `isFencedBatch` and answers `superseded` (it was `evidence_unavailable` for an ordinary batch only). `EVIDENCE_UNAVAILABLE` stays for D9.

## 2. Decisions

- **No new metric.** `conflicts` in `metrics().journal` gets no `superseded` count (a public shape; not in the draft).
- **Classification judged at queue time**, as the draft says; supersession is read at the flush from `supersededBy`, so a copy superseded earlier fences later batches too (tested).
- **Interim answers (part 4 is 21A-08).** A fenced decision on a superseded copy surfaces as the queue's old exception ("the decision could not be recorded"), and a fenced call or plan commit as `quota.store_refused` / `plan.store_refused` (an unknown conflict maps to the generic rule today). The tests assert exactly that exception for the decisions; 08a and 08b replace those assertions with `journal_unavailable` and `journal.superseded`. A fenced token-taking plan refusal already answers the fixed `Plan denied.` text with its decision ID (`deny` ignores a failed commit); tested.

## 3. Tests

Each new test below that is marked fails with `src/` at `e2bd4a0`; **16 fail** in the in-process files (shown with `git stash push -- src`), and **1 of the 2** multi cases fails (rebuilt at the base).
- `test/d9.test.ts`: `isFencedBatch`'s table (2 tests, both fail at base).
- `test/catch-up.test.ts`: supersession through the unlocked and the locked catch-up, each for `writer` and `mcpack/writers` (the `mcpack/writers` ones fail at base; the `writer` ones are the unchanged ordinary case and pass, as the acceptance criteria ask); two copies of one generation and a copy with no generation untouched; queued ordinary batch fenced in both forms with `completed`, `denied` and plain state still written (fail); state-writing approval, dead-letter and token-taking plan refusal fenced, evidence-only ones written, and a later batch fenced too (fail); the cascade (fails). The draining forwarding-store test now expects `superseded` and covers the state-writing and evidence-only approval cases (fails at base). `lockTable` in this file counts a paused copy's write-lock tries (`pausedTries`), so a test can wait until a flush has passed its unlocked catch-up.
- `test/generation-fence.test.ts` (new; the gate over a real journal beside a second store of generation 2): a denial of a call hold and of a plan hold refused in both forms with the hold, its pending plan and the sealed request unchanged (fail at base); a refused decision's evidence-only record still written; `completed` still written by a superseded copy; a token-taking plan refusal refused with admission records unchanged and no `plan` record, caller answered `Plan denied.`, in both forms (fail at base); a refusal with an empty bucket (no token) still written; the unsuperseded case unchanged.
- `test/multi-copy/fence.multi.ts` (new): a copy `SIGSTOP`ped while generation 2 starts, in one case also after the journal compacts; resumed, its call is refused, the counting upstream sees none, it exits 75, and generation 2 serves on. The compaction case fails at base (the call runs).

## 4. Gates (Node 22.23.3)

1. `npm run build`: clean.
2. `npm run typecheck`: clean.
3. `npm run typecheck:test`: clean.
4. `npm run check:invisible`: 755 files clean.
5. `npm run test:coverage`: 117 files, 5306 tests passed; statements 99.44%, branches 97.83%, functions 98.68%, lines 99.8%.
6. `npm run test:multi` (built first): 21 files, 75 passed, 1 skipped (T-D1's full-volume case, no `/mnt/mcpack-d9`).
7. `npm run example:e2e`: PASS, all 30 checks in 2.0 s.
8. Latency, quick, not judged, busy machine. Gated: Gp' - B1' N=1 HL 0.125 ms, N=32 HL 35.947 ms; ungated G0' - B1' N=1 -0.162 ms, N=32 0.985 ms. Durable (limits include 2 x fsync_p99 10.98 ms): G0'd N=1 10.871 ms, N=32 15.268 ms; Gp'd N=1 11.492 ms, N=32 21.06 ms.
9. `journal-soak --quick`: PASS; 100,000 calls, 1 compaction, largest journal 101.4 MiB (bound 132.0), resident growth 79.1 MiB (bound 256.0).

No flakes seen. Private-terms grep: 0 on every changed file.

## 5. Deviations and notes for the CTO

- **One feat commit for both tasks.** The code of Task 1 (`noteTally`) and Task 2 (the fence) share `file-store.ts` and `catch-up.test.ts`'s harness and were built and tested together; splitting would not have kept each commit green with its tests.
- **Files outside `files_modified`:** `src/state/store.ts` (the `superseded` conflict code), `test/generation-fence.test.ts` (new), `CHANGELOG.md` (one line under "Upgrade notes (2.0.0 in progress)"). Plan-listed files not touched: `compaction.ts`, `test/file-store.test.ts`, `test/journal-io.test.ts`, `test/multi-copy/generations.multi.ts` (their cases live in `catch-up.test.ts`, which has the pausable two-copy harness).
- **No board checkpoint fired:** no journal record changed; no batch class beyond 1.7 part 3.
- **The `writer`-record multi case passes at base**: the gate's own flow already drains before writing in that timing; the store-level tests cover the queued-batch case for both forms.
- 08a and 08b: replace the interim assertions above; `superseded` is the conflict they map. Nothing in docs/evidence-rules.md changed (no new rule ID).
