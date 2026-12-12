---
phase: 20-adapter-conformance-and-e2e-example
plan: RV-3
status: partial (M1 not committed: the reference file sink fails it)
board_checkpoint: triggered by M1 alone, which tightens §9.4 rule 3; M1 is not committed (see "M1"). The other changes extend existing checks; no check ID, level, record shape, limit or exit code changed. docs/contracts.md §14.2 and §14.4 changed where a check now does more (see "Signed text")
---
# 20-RV-3 Summary: conformance holes found by the phase review

The phase review built a broken adapter for each hole in the conformance suite, and each got `ok: true`. Each hole is now a test in this repository's style, committed failing first, then fixed in the check that covers it. No check ID was added. MCPack's references still get `ok` with an empty `notChecked` (SC1), and the plain-node scripts behave as before. M1 was built and run but not committed: the reference file sink fails it.

**Commits** (`fix/20-review-conformance`, from `feat/20-conformance-e2e` at `134c4c8`, which hasn't moved):
- `ac2cb0f` test, `b094ec8` fix: m3, the first checkpoint again after the second (C1, C2)
- `9805ea1` test, `a4a8b92` fix: m4, a successor with a lower `seq` (C1, C2)
- `2b614a8` test, `f3148f4` fix: m5, one V1 case for each of `checkpointProblem`'s refusals
- `a40e2bf` test, `dd14141` fix: n4, V1 finds any field value of the checkpoint in a refusal
- `3548fbe` test, `3748674` fix: m6, PF3 given `mustNotAllowPlans` runs for an engine without `evaluatePlan`
- `9b5f3a0` test, `c506edb` fix, `e029256` fix: m7, sample records with non-ASCII text and near the 16 KiB record limit (the second fix, found by the full run: the evidence vocabulary test and IE-6)
- `b87810e` test, `285c0a7` fix: n3, a store check waits for an append it gave up on before reading `latest`
- `6b6fbf8` test, `42a8742` fix: n5, B1 checks the sink's `name`; §14.5 points to `checkCheckpointStore`
- `2eb0c5a` test, `4bd97bd` fix: n6, D4's stand-in `Date` can be called without `new`
- `7c6b9bd` docs: CHANGELOG
- this summary

## The holes, the tests and the fixes

| Finding | Broken adapter that got `ok` (now a test) | Now fails | Fix |
|---|---|---|---|
| m3 | A store that acknowledges again any checkpoint it holds, not only the latest (`historyAckingStores`) | C1 | C1's case table gains "the first checkpoint again, after the second", which must conflict |
| m4 | A store that checks `seq !== latest.seq`, not `>` (`seqDiffersStores`) | C1 | The table gains "a successor whose `seq` is lower", next to the equal one |
| m5 | A store that checks only V1's five old malformations, and takes a fractional `seq`, a sha512 `policyHash` or a negative `ts` (`fiveCaseStores`) | V1 | V1 sends 13 cases, one per refusal of `checkpointProblem` in its order (the ten fields twice: one missing, one extra). Each is the next checkpoint with one thing broken, so a store that skips the check answers `ok`, or for the array and the malformed `prev`, `conflict`. A test proves V1 reaches all 12 refusal texts |
| n4 | Stores whose refusal quotes the end of a digest, the `seq`, the deployment, a key ID or the `ts` | V1 | Per case, V1 looks for every field value of the checkpoint it sent, at any depth, and every 12 hex digits in a row of one. A hash method's name and numbers below 100,000 (`v`) are left out, since a fixed text may hold them. V1's checkpoints carry key IDs of their own and seqs from 100,000, so every other value is looked for. A refusal whose fixed text holds `0`, `96`, `64` and `sha384` still passes |
| m6 | An engine without `evaluatePlan`, given `mustNotAllowPlans` (CF-E-16) | PF3 | Given its input, PF3 runs through `runEngine` for every engine, and `runEngine` allows every plan for an engine without `evaluatePlan`. Without the input, PF3 still doesn't apply; PD1–PD3, PF1 and PF2 still don't apply to such an engine |
| m7 | Sinks that store through an ASCII-only encoding, store nothing outside the BMP (utf8mb3), or cut text fields at 4,096 characters | O1, O2, O3, S2 | Caller records pick rule IDs, roles and tool names from lists with ASCII, non-ASCII in the BMP and outside it, and one at each limit in UTF-8 bytes (a rule ID or role of 64, a tool of 128). Some carry raw-profile `args` that bring them to 64 bytes under the 16 KiB record limit, as the journal measures a committed record. The second record (held; outside the BMP; near the limit) and the third (denied; in the BMP; at the limits) always are, so every sample of three or more has them, for any seed |
| n3 | A store that refuses late, having committed the checkpoint just after its deadline (`lateCommittingStores`) | X2, X3 (and V1, V2) | See "n3" |
| n5 | Sinks named `''`, 129 characters, 65 non-BMP characters, or `42` | B1 | B1 passes the sink's `name` to core's own startup check (`readEvidenceConfig`) and fails when core would refuse it as `config.evidence.sink`. 1 and 128 characters (UTF-16 units, as core counts them) pass |
| n6 | An engine that calls `Date()` without `new` failed D4 for that alone (the stand-in threw, process-wide) | (D4 passes) | The stand-in is a function: `Date()` gives the moved time as text, `new Date()` makes a real `Date`. A second test shows `Date()` reads the moved clock |

**C2 changed with m3 and m4.** C2 used a list of case numbers. It now walks C1's whole table, appending the cases that extend the chain, so every conflict case is checked for an unchanged `latest`, the two new ones included. Once a case that must conflict answers `ok`, C2 stops judging: the store's chain may then differ from the one C2 builds, and C1 reports the answer. Other answers (a rejection, no answer) leave the chain alone, so C2 goes on. A store that never answers still fails C2.

**n3: real for X2 and X3.** The test store refuses an append 100 ms after the suite's 300 ms deadline, having committed the checkpoint just before. Before the fix it passed X2 and X3: each reads `latest` right after the late append. V1 and V2 failed it only because an earlier case's late write lands before their last read; a store late only on the last case would have passed them too. Now an append the suite gives up on is kept, and before the next `latest` the check waits up to one more deadline for it to settle (core's 10 s; the tests' shorter one). This covers every check that reads the history after a late append: X2, X3, X4, R3 (local), V1 and V2.
- A store that answers in time costs nothing more. One that answers late costs up to one more deadline per check. The never-answering store's run is unchanged, since each of its checks stops at its first call.
- Out of reach, now as before: an append that settles more than a deadline after it was given up on, and one that commits in the background after it rejected.

**n7: no change.** B1's batch tally (`sink.ts`, "every batch is at most 1 MiB and contiguous") counts the batches core's drain hands to the sink, in the suite's own wrapper, before the sink sees them. No adapter can make it fail, as the review says. It stays:
- the signed B1 row lists it among B1's assertions, so removing it changes signed text;
- it costs nothing;
- it would catch a regression in core's drain or the suite's stand-in. Without it, a sink's author would see that regression as their own sink failing B1's other assertions.

## M1: built, not committed

The extended I4 opens a new instance over I4's storage after the sequential part, then a second one before either writes. Six writes then alternate between them, overlapping and replaying (9–14, 9–18, 13–20, 1–20, 17–24, 21–24), each answered with the highest evidenceSeq held, and neither is closed until the end. `readBack` must hold 1–24 once each. §9.4 rule 3 would say idempotence holds against what the storage holds now, across instances open at the same time.

- A sink that reads what it holds once per instance (the review's case) fails I4 alone. The in-memory reference sink passes.
- **The reference file sink fails it:** `FAIL I4 idempotent_ack, required: 10 records are held more than once; first: evidenceSeq 15`. That happens in process (SC1, and both file-sink tests in `test/conformance-sink.test.ts`) and from `check-sink.mjs`. A probe of the same interleave stored 15–18, 19–20 and 21–24 twice.
- The file sink reads its newest file's tail once, when an instance first writes, and keeps the highest evidenceSeq it holds in memory (`createFileEvidenceSink`, `held`). A second instance appending to the same directory is invisible to the first.
- **Production, as far as I read, is protected.** The drain sends to a reference file sink only while the copy holds the drain duty and the duty's lock (`src/evidence/drain.ts:377`, `writeNeedsLock`). It calls the sink's reopen before it sends again after a pause (`drain.ts:490`, `beforeSending`, wired at `src/serve.ts:2018-2046`). So two copies never interleave writes without a reopen. The suite, and any sink other than MCPack's own, get no reopen and no lock.
- As the brief says, I stopped there. The change (the extended I4, the caching sink, two adjusted expectations, and the rule 3 and I4 wording) is kept as a patch with my report. Applied, it fails exactly those four file-sink tests. To land it, either the file sink re-reads what it holds before each write (for example, when the newest file's size changed since its own last write), or the board keeps rule 3 as signed. That is a file-sink change in `src/evidence/`, outside this task.

## Signed text

These edits follow the CTO's decision for each finding. Each says what a check now does:
- **§14.2, m6:**
  - `checkRiskEngine`'s comment, which docs/contracts.md §14.2 copies word for word (the contracts test checks it), now says PF3 also applies to an engine without `evaluatePlan` when `mustNotAllowPlans` is given.
  - §14.2's "What `ok` means" says the same.
- **§14.4:**
  - the PD/PF row (m6);
  - the V1 row: its cases (m5), and no field value quoted (n4);
  - the B1 row: the sink's `name` (n5);
  - the sink intro: what the samples hold (m7);
  - the paragraph on stores that don't answer: the wait (n3).
- **§14.5, n5:** one bullet: a sink that keeps checkpoints is checked twice, its `checkpoints` with `checkCheckpointStore`.
- **Not touched:** §9.4 rule 3 (M1, not committed) and `sampleEvidenceRecords`' comment.

## Deviations

- **V1's case names.** "a bad digest" is now "a head that is not a digest", one of 13 named cases. Messages name V1's cases out of 13, C1's and C2's out of 12. The tests that matched "of 5" and "of 10" now match the new counts.
- **Test support.**
  - `test/support/broken-stores.ts` gains four stores: `historyAckingStores`, `seqDiffersStores`, `fiveCaseStores`, `lateCommittingStores`.
  - `test/support/broken-sinks.ts` gains three sinks: `asciiSinks`, `bmpOnlySinks`, `fieldCuttingSinks`.
  - Characters an editing tool wrote raw instead of as `\u` escapes are escapes again: U+FFFD in a test sink (`9b5f3a0`, fixed in `c506edb`), and the sample's BMP names (`c506edb`, fixed in `e029256`).
- **`records.ts`** imports `evidenceKey` and `UNCHAINED` from `src/state/records.ts`. A near-limit record is then sized as the journal measures a committed one; the conformance entry still imports only `node:` modules and the package's own files.
- **`records.ts`' ASCII rule IDs stay `sample.deny` and `sample.hold`.** They are written where the evidence vocabulary test's flow analysis sees them. That test pins the names `records.ts` writes (its one synthetic source).
- **A file outside the task's list:** `test/evidence-vocabulary.test.ts`. Its one pinned list of the sample's synthetic names gains the two new literal rule IDs (`e029256`). The 64-byte ID is built with `repeat`, so it isn't a literal.
- **The 128-byte sample tool name ends in `xy`.** IE-6 (`test/guards.test.ts`) refuses a `_`-prefixed string under `src/`, and `_x` was one.

## Gates

On this machine (Node 22.23.3, WSL 2, 2026-12-11), at `e029256` on `134c4c8` (the phase branch hasn't moved, so there was no rebase):

| Step | Result |
|---|---|
| `npm run typecheck`, `npm run typecheck:test`, `npm run build` | Exit 0 |
| `npm run test:coverage` | Exit 0: 111 files, 5,091 tests passed; statements 99.42% (floor 99%), branches 97.96%, functions 98.68%, lines 99.74%. `src/conformance/` 99.8% statements, 100% lines. Its uncovered statements are untouched B1 and B2 code (n7's tally, a timing branch) |
| `npx vitest run test/conformance.test.ts test/conformance-engine.test.ts test/conformance-sink.test.ts test/conformance-store.test.ts` (after the build; SC1 and the plain-node scripts) | 4 files, 156 tests passed. The four references get `ok` with an empty `notChecked`. `check-engine.mjs` exits 0 (good) and 1 (broken). `check-sink.mjs` exits 1 with S3 alone not checked, as before |
| `npx vitest run test/contracts.test.ts` | 1 file, 143 tests passed (the changed comment matches §14.2 word for word) |
| `npm run check:invisible` | Exit 0, 685 files clean |
| An earlier full run, at `7c6b9bd` | 3 failures: the two m7 fixed in `e029256`, and `test/file-store.test.ts`'s D9 durable-wait retry. That one passed three runs alone, and in the full run above; it ran while I loaded the machine with a parallel run. Nothing under `src/journal`, `src/evidence` or `src/state` changed |
| Secret-shape scan, `git log -p 134c4c8..HEAD` | Nothing found |
| Private terms, every file in the diff | 0 hits in each of the 13 files |
| `npm run test:multi` | Not run: nothing in the journal, duties, evidence, holds or shutdown paths changed |
| Latency | Not run locally (CTO's instruction); nothing here is on the call path |
