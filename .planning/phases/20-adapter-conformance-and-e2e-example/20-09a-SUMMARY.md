---
phase: 20-adapter-conformance-and-e2e-example
plan: 09a
status: complete
board_checkpoint: not triggered (no signed export, option, check, level or meaning of ok changed; the reference file sink passes without a change; no runtime dependency)
---
# 20-09a Summary: the evidence-sink checks

The conformance suite now checks evidence sinks: `checkEvidenceSink(open, options)` runs §3.4's I1–I5, O1–O3, S1–S3, B1 and B2, and `sampleEvidenceRecords(count, options?)` gives a sink author real, chained evidence records for their own tests. Both are exported from `@llvs/mcpack/conformance`. The reference file sink passes, `ok: true` with an empty `notChecked`, when given a fault hook through its internal I/O seam. Without the hook, S3 is listed in `notChecked` and every other check passes. Each broken sink fails exactly its checks. As a CTO-approved addition, the built-in rule engine now stops on an already-aborted signal, so its engine report's F4 passes.

**Commits** (`plan/20-09-sink-store-checks`, from `feat/20-conformance-e2e`):
- `45c27da` feat(20-09a): sampleEvidenceRecords and the journal stand-in (Task 1)
- `075c8a3` test(20-09a): broken sinks and the checkEvidenceSink tests, failing
- `e6af3cd` feat(20-09a): the reference rule engine stops on an aborted signal (F4)
- `75d7f2a` feat(20-09a): checkEvidenceSink, the sink checks (Task 2)
- this summary

## Task 1: the record generator and the journal stand-in

- **`src/conformance/records.ts`** (D-20-06). The record builders the suite needs (`SETTING`, `POLICY_HASH`, `T0`, `digestTag`, `keyedTag`, `firstCheckpoint`, `stateRecord`, `callRecord`, and the unchained-evidence helper) moved here from `test/support/journal-builder.ts`, which imports and re-exports them. Every test that imports the builder passes unchanged.
- **`sampleEvidenceRecords(count, options?)`** chains seeded records through core's own `prepareRecord` and `JournalChain.seal`, the writer's path with its shape, tag and chain checks:
  - the first record is the deployment's `first` checkpoint, which `verifyEvidenceChain` requires; the rest are caller records (`authorized`, `completed`, `denied`, `held`), every tag fitting the setting;
  - a state record is chained before about half of them, so `seq` and `evidenceSeq` part ways, as in a journal;
  - `clockStepBackMs` steps `ts` back at the middle record (header times still only rise); `probeField` adds `"conformanceProbe": 1` to every caller record, inside both chains;
  - the same seed gives the same records; every record and the result are deep-frozen; each passes `verifyEvidenceChain` with the returned setting (tested for sha384, sha512 and sha256 settings);
  - `count` is a whole number from 1 to 1,000,000; invalid input throws `MCPack: …`.
- **`src/conformance/stand-in.ts`** (internal): an in-memory `DrainStore` over a chained sample's journal records, with compare-and-set state, and a helper that starts core's `EvidenceBuffer` and `createEvidenceDrain` over it with the suite's fast timings (no pacing; backoff 5–50 ms). `drain.ts` is read, not changed.

## Task 2: the sink checks

`src/conformance/sink.ts`, judged with core's own code (D-20-05): the records come from core's chain, order and integrity are judged by `verifyEvidenceChain`, records are compared in core's canonical JSON, and B1 runs core's real drain and buffer.

How the run works:
- Each check opens fresh storage named `<check>-<8 random hex>` (`[a-z0-9-]{1,32}`); I4 opens two instances over one. Every opened sink is closed. A correct sink sees 13 opens and 13 closes.
- Raw answers are judged where §3.4 says so. Messages are fixed texts with counts, indexes and evidenceSeqs; they never quote a record, an error, or anything a sink or hook returned but a whole number. A sentinel test runs every broken sink, plus a sink answering a string and hooks that throw: no message or reason contains the sentinel, any record's `decisionId`, `hash` or `evidencePrev`.
- Each direct write's signal aborts past `sinkTimeoutMs`, as the drain's does (S1 and S2 abort theirs sooner). So a sink that waits on a down storage until the signal aborts, as a network sink does, passes S3 and B1 as core would run it (tested).
- Every call to the sink or a hook is bounded at three times `sinkTimeoutMs`. One that doesn't settle is a stall, handled as 20-05b handles a stalled engine: the check that met it is `skip` ("not run to the end: … (see B2)"), the later checks are `skip`, and B2 fails. A stalled sink costs one bound.

The checks, as built:

| Check | What it does |
|---|---|
| I1 | Writes evidenceSeq 1–8 twice: both answers 8 |
| I2 | 1–8, then 5–12: 8, then 12 |
| I3 | 1–12, then 3–6: 12 both times |
| I4 | One instance writes 1–8 and closes; a new one replays 1–8 (8), 5–12 (12) and 3–6 (12); readBack holds 1–12 once each |
| I5 | Four writes (new, overlapping, stale, new), reading back after each with the instance open: no answer above the highest evidenceSeq shown |
| O1 | 24 records in batches of 5, closed, read back: exactly 1–24 in order, then `verifyEvidenceChain` |
| O2 | The same with `ts` 60 s back at the middle record |
| O3 | The same with `probeField`: each record read back once and canonically equal, then `verifyEvidenceChain` |
| S1 | 1–4 written and read back; a write of 1–8 under an already-aborted signal rejects or answers no higher than what was held |
| S2 | All 24 written with the signal aborted on the next macrotask (`setImmediate`), then replayed: each record once, canonically equal, nothing else |
| S3 | Needs `fault` (else `notChecked`): 1–4, `down()`, a write of 5–8 must reject, `up()`, replay 1–8, readBack exactly 1–8 |
| B1 | Core's drain and buffer over the stand-in with a `backlogBytes` backlog; with `fault`, down for the first two writes and up once the second settles or is aborted. The buffer reaches 0 bytes, the acknowledgement the head, every batch is at most 1 MiB and contiguous, readBack is exactly 1..head. It stops waiting when the acknowledgement stands still for three times `sinkTimeoutMs` plus 1 s |
| B2 | Every B1 write after the storage is up settled within `sinkTimeoutMs`; one the drain aborted for time counts as late. Advisory `recordsPerSecond` and `drain256MiBSeconds`, extrapolated from B1 |

"Exactly 1..n" (I4, S2, S3, B1) means each evidenceSeq once and nothing else; order is O1's and O2's.

**The reference file sink** (`test/support/broken-sinks.ts`, `fileSinks(root)`): `createFileEvidenceSink({ dir }, io)` with an `io` that fails `mkdir`, `readdir`, `open`, and a handle's `write`, `sync`, `truncate`, `read` and `stat` under a storage that is down; `readBack` reads its evidence files and leaves out a last line without its line end, as the sink itself cuts it. Result: `ok: true`, empty `notChecked`. Without `fault`: `ok: false`, `notChecked` is `[S3]`, no check fails. **No file-sink fix was needed:** it refuses an aborted signal at once (S1), and a write aborted partway completes, so the replay leaves each record once (S2).

**B1's measured rate**, the reference file sink with its fault hook, default 3 MiB backlog, on this machine (Node 22.23.3, WSL 2, ext4): B1 took 141–175 ms over three runs. B2's advisory figures were 79,000–101,000 records per second, so the 256 MiB default buffer would drain in 2.7–3.5 s. The run includes the two failing writes and the drain's backoff (5–50 ms in the suite).

**Broken sinks** (`test/support/broken-sinks.ts`), each on a correct in-memory sink, each failing exactly these checks:

| Broken sink | Fails |
|---|---|
| Answers five above what it holds | I1, I2, I3, I4, I5 |
| Answers a batch's last record before holding it (held on the next write or close) | I5 |
| Reverses each batch | O1, O2 |
| Drops a field it doesn't know | O3 |
| Keeps records in `ts` order | O2 |
| Ignores an already-aborted signal | S1 |
| Writes record by record and leaves half a record on an abort | S2 |
| Acknowledges while down (a write-back cache) | S3 |
| Holds at most 1,000 records | B1 |
| Its first 1 MiB batch takes longer than `sinkTimeoutMs` | B2 |

Other tests cover: invalid options; an opener that throws, hangs, or returns no sink; a name that isn't a string or can't be read; `readBack` that rejects, hangs, returns no array, or returns values that aren't records or can't be written as canonical JSON; fault hooks that throw, return no `{ down, up }`, or whose `down()`/`up()` rejects or hangs (also only in B1); writes that reject or throw synchronously; a sink that never recovers after being down; a close that hangs, and one that rejects after a stall.

## The CTO-approved addition: F4 for the reference engine

`createRuleEngine`'s engines call `signal?.throwIfAborted()` first, so under an already-aborted signal they throw, and the engine report's F4 (advisory) passes. The pipeline runs the rule engine directly without a signal (P1-6), so no decision changes; a test in `test/risk-engine.test.ts` checks both. `test/conformance-engine.test.ts`'s reference test now expects F4 `pass`, and a copy of the engine to fail F1 alone.

## Where the plan and the build differ

- **A reordering sink fails O1 and O2**, not O1 alone: the signed O2 asserts "and O1 holds", and a sink that reorders every batch reorders O2's records too.
- **A sink slower than `sinkTimeoutMs` on every batch fails B1 as well as B2**, as the draft's B2 says ("a slower sink never drains"): the drain aborts each write and never moves. The broken sink that fails B2 alone is slow on its first 1 MiB batch only; the drain's retry gets through.
- **`sampleEvidenceRecords`' `count` is capped at 1,000,000.** The draft gives no range; the cap keeps a typo from exhausting memory. It is stated in the doc comment and the `MCPack: …` refusal.
- **The first record of every sample is a `first` checkpoint**, not a caller record: `verifyEvidenceChain` requires evidenceSeq 1 to be one. The rest are caller records.

## Files outside `files_modified`, and why

- `src/engine/rule-engine.ts`, `test/risk-engine.test.ts`: the CTO-approved F4 addition.
- `test/conformance-engine.test.ts`: its test of the entry's exact export list now includes `sampleEvidenceRecords` and `checkEvidenceSink`; and the F4 expectations above.
- `src/evidence/file-sink.ts` is in the plan's list but unchanged: no fix was needed.

## Gates

On this machine (Node 22.23.3, WSL 2, 2026-12-11), after the rebase on `feat/20-conformance-e2e` at `74788ef`:

| Step | Result |
|---|---|
| `npm run typecheck`, `npm run typecheck:test`, `npm run build` | Exit 0 |
| Task 1's verify: `npx vitest run test/conformance-sink.test.ts test/journal-format.test.ts test/checkpoints.test.ts test/compaction.test.ts test/catch-up.test.ts` | 5 files, 237 tests passed |
| Task 2's targeted run: `npx vitest run test/conformance-sink.test.ts test/evidence-sink.test.ts test/d9.test.ts test/conformance-engine.test.ts test/risk-engine.test.ts` | 5 files, 182 tests passed (`test/conformance-sink.test.ts` takes about 23 s; its slow-sink and stall tests wait on real timeouts) |
| `npm run test:coverage` | Exit 0: 101 files, 4,720 tests; statements 99.53% (floor 99%), branches 98.09%, functions 98.94%, lines 99.80%. `sink.ts` 99.78% statements: the one statement left records a batch that isn't contiguous or is over 1 MiB, which core's drain never sends. `stand-in.ts` and `records.ts` 100% |
| `npm run check:invisible` | Exit 0, 618 files clean |
| `npm run test:multi` (after the build) | Exit 0: 18 files, 66 passed, 1 skipped (T-D1 full volume, which needs CI's loop-mounted 32 MiB ext4) |
| Latency | Not run locally (CTO's instruction). Nothing here is on the call path, and the rule engine's added `throwIfAborted` runs only when a signal is passed, which the pipeline never does |
| Private terms (`grep -c -i -f ~/mcpack-local/private-terms.txt`, every file in the diff) | 0 hits |
