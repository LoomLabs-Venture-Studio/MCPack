---
phase: 20-adapter-conformance-and-e2e-example
plan: RV-8
status: complete
board_checkpoint: none triggered. No check ID, record format, shutdown bound or cross-process lock was added or changed. The file sink's format is unchanged.
---
# 20-RV-8 Summary: the evidence file sink and the sink checks, third review

Fixes for the third review's findings on the reference file sink and the conformance suite's sink checks. Each was a failing test first, then its fix. MCPack's references still get `ok` with an empty `notChecked` (`test/conformance.test.ts`).

## What changed

**R2-1 and the second reviewer #1: two instances writing the same batch at the same moment.**
- **The suite.** I4 gains a step: after its sequential writes (held 20), the two open instances write 17..24 and 19..24 with `Promise.all`. A sink that reads what it holds and then appends in two steps stores 21..24 twice, and fails I4. No check ID was added. I4's last two writes are now replays after that step.
- **The file sink.** Refresh, check and append are one turn per directory, taken by every instance in the process (`takeTurn`, `src/evidence/file-sink.ts`). The key is the directory's real path, found once per instance (a symlink shares the turn). A write waiting for its turn stops waiting when its signal aborts and gives its place up, so the writes behind it wait only for the one ahead. Cost: one `realpath` at an instance's first write, then a map lookup and two promises per write; the common path reads no file.
- **Across processes.** §15.1 step 8 now says: safe for a sink that conforms to rule 3; MCPack's file sink is protected across processes by the drain's lock, not by itself, so it is not safe for a local write that hangs past the journal's bound while another copy appends. §9.4 rule 3 and the I4 row say that overlapping writes count. The CHANGELOG's Phase 20 known limits carry the same. No cross-process lock was built.
- **Nothing else found.** The evidence files are written only through `write`, and only under the drain duty's lock (`writeNeedsLock`). See "For the CTO" for the checkpoint store.

**R2-3: a short write.** `writeAll` writes the string once, as before; if `bytesWritten` is short it continues from that byte with the rest as a buffer, and a call that takes no bytes throws, so the drain retries and nothing short is acknowledged. The partial bytes are a torn tail, cut by the next open. It covers the file's final write before a rotation and the checkpoint store's append too.

**the second reviewer #3, the sink part.**
- O3 now judges `exactly(back, records)`: once each, unchanged, in order, passing `verifyEvidenceChain`. It no longer sorts first. A sink that reverses records carrying an unknown field fails O3 alone. A sink that reorders every batch now also fails O3 (its row in `conformance-sink.test.ts` lists it).
- B1 no longer charges the fault hook's `up()` to a write. The stand-in starts `up()` when the second failing write settles; until it has settled, the drain's retries are refused at once, inside the stand-in, without reaching the sink (they back off 5 to 50 ms). Before, the third write waited for `up()` under the drain's `sinkTimeoutMs` clock and reached the sink under an aborted signal.
- B2 stays per batch, as its signed row says.

**the second reviewer #7.**
- `prepare()` reads the tail again after cutting a torn tail, and judges the last line in that window. A short valid line followed by 65,535 torn bytes no longer falsely throws "a line over 65536 bytes". A valid line over the window, and a torn tail with no line end in the window, are still refused.
- **`viaCore` is not dead,** and was not removed: `src/conformance/engine.ts` still calls it from `settles` (F2, line 346 at `dca5997`). The review was wrong on this point.

**R2-6, R2-9 (docs).** §14.6 says a sink whose idempotence rests on a cache shared in its process can pass the suite and still duplicate across processes: keep the check in the storage. The "about 2.5 minutes" estimate (§14.4, `checkCheckpointStore`'s doc comment, the CHANGELOG) now says a correct store that never answers while it is down costs one more 10 s deadline in each check that gives up on an append. `test/contracts-sink-notes.test.ts` keeps these sentences.

## Tests and fixtures

- New: `test/evidence-sink-overlap.test.ts` (6), `test/evidence-sink-short-write.test.ts` (4), `test/evidence-sink-torn-tail.test.ts` (2), `test/contracts-sink-notes.test.ts` (4).
- `test/support/broken-sinks.ts`: `racingSinks` (check-then-append in two steps: fails I4 alone) and `probeReorderingSinks` (fails O3 alone). `tearingSinks` now takes a turn per storage, so it is atomic across instances and still fails S2 alone (it wrote record by record a macrotask apart, which the new I4 step caught; it is a fixture about tearing, not about races).
- `conformance-sink.test.ts`: `hangingSinks(18)` (I4 now writes twelve times, so I5's first write is the nineteenth); the "reorders each batch" row gains O3; a B1 test with a slow `up()`.
- `evidence-sink.test.ts` "#8 (a)": its first case expected the refusal that the second reviewer #7 reports as the bug (a valid line then 65,535 torn bytes refused as "a line over 65536 bytes"). It now expects the write to succeed and the files to hold 1, 2.

## Gates (Node 22.23.3, rebased on `feat/20-conformance-e2e` at `e39208c`)

| Gate | Result |
|---|---|
| `npm run typecheck`, `typecheck:test`, `build` | clean |
| `npm run test:coverage` | 116 files, 5,251 tests pass; statements 99.40% (floor 99%) |
| `npm run test:multi` (after the build) | 19 files, 67 passed, 1 skipped |
| `npx vitest run test/conformance*.test.ts` (with `contracts*.test.ts`) | 6 files, 336 tests pass |
| `npm run example:e2e` | PASS, all 30 checks |
| `npx vitest run test/contracts.test.ts` | pass |
| `npm run check:invisible`, `cmp README.md docs/docs.md` | clean |
| Secret-shape scan, private-terms grep | no hits (see the report) |

The conformance, overlap and short-write suites were run three more times in a row under load: no flake.

## Deviations

- **`src/conformance/store.ts`** (on the stay-out list) changed by three comment lines: R2-9 asks for `checkCheckpointStore`'s doc comment, which lives there. No code changed.
- The torn-tail test file (the second reviewer #7) landed in the the second reviewer #3 test commit (`git add test`), so the #7 fix commit has no test of its own beside it. The fix commit for `takeTurn`'s abort branch is folded into the #7 commit.

## For the CTO

- **The checkpoint store has the same residual.** `checkpoints.jsonl` appends go through the duty's fence (an epoch), not the OS lock, and the check-then-append in `append` isn't atomic across processes (the module comment says so). The same hung-write case at shutdown applies. Two instances in one process are not covered by the new turn, since the task named evidence writes. I left both alone and did not stop; say if you want the turn extended to checkpoint appends (a small change).
