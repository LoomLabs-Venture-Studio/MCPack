---
phase: 20-adapter-conformance-and-e2e-example
plan: RV-11
status: complete
board_checkpoint: not triggered (no check ID, level, record shape, limit or exit code changed; §14.4's C1 and R4 rows say what the two checks now do)
---
# 20-RV-11 Summary: the second review's round-2 store-check gaps

The second reviewer's round 2 found three gaps in `checkCheckpointStore`. A store got `ok` while refusing a successor with an equal `evidenceSeq`, or while recognising a duplicate only by `JSON.stringify`. R4 never checked that a refused wrong-credentials append left the storage unchanged.

Each gap is now a test in this repository's style, committed failing first, then fixed in the existing check: C1 or R4. No check ID was added. The review's repro store now gets `ok: false`. MCPack's references still get `ok` with an empty `notChecked` (SC1), and the plain-node scripts behave as before. `src/conformance/sink.ts` is untouched; its items belong to 20-RV-8.

**Commits** (`fix/20-review3-store`, from `dca5997`, rebased on `feat/20-conformance-e2e` at `d67e845`):
- `4b648b4` test, `073fe86` fix: C1, a successor with an equal `evidenceSeq`
- `27d8814` test, `735773a` fix: C1, the latest again with its keys in another order
- `69bffba` test, `f1f3257` fix: R4, the history unchanged after a refused append
- this summary

## C1: a successor whose `evidenceSeq` is equal

§9.5 rule 2 appends a successor when its `prev` is the latest's digest, its `seq` is greater and its `evidenceSeq` is no smaller. So an equal `evidenceSeq` must be accepted. It is what a checkpoint after state records only, with no new evidence record, carries.

- **The test.** A store that needs a greater `evidenceSeq` gets `ok`. So does the review's round-2 store, which also compares duplicates by `JSON.stringify`. That store runs on a new harness, `objectStores`, which keeps each checkpoint as the object it was given. The same harness with core's `appendVerdict` gets `ok`, so the harness itself is sound.
- **The fix.** C1's table ends with a successor of the second checkpoint whose `evidenceSeq` equals the second's, which must be ok. C1's final `latest` is now the last checkpoint appended.
- **C2** walks the table only through its last case that must conflict. The new last case can't change what C2 judges, and C1 judges its answer.

## C1: the latest again with its keys in another order

Rule 2 acknowledges again a checkpoint canonically equal (RFC 8785) to the latest. C1 resent each duplicate as the same object, keys in the same order, so a store that compared by `JSON.stringify` got `ok`.

- **The fix.** The table now resends the second checkpoint with its keys, and its setting's, in reverse order, right after the plain duplicate.
- **Who now fails:** a store that compares only by `JSON.stringify` answers conflict there and fails C1. So does the review's store: the reordered duplicate isn't JSON-equal to its latest, and it has the same `evidenceSeq`.
- **The references** compare canonically and pass.
- **The table:** C1's messages now count 14 cases. §14.4's C1 row names both new cases.

## R4: the history unchanged after a refused append

R4 checked that wrong credentials make both calls reject, not that the refused append left the storage unchanged. A store that wrote the checkpoint, then rejected, got `ok`.

- **The fix.** R4 reads `latest` with the right credentials before the wrong-credentials calls and again after the refused append, and fails when the two differ.
- **No new cost for a store that never answers:** both of its reads are "no answer", so R4 judges it as before.
- **The references:** the remote one passes; R4 doesn't apply to the local one.

## R3, a local store isolating by `place.deployment`

No change. §9.5 rule 6 says a local store holds one deployment, so one that keeps a chain per `place.deployment` fails R3 rightly.

## Deviations

- **Test support:** `test/support/broken-stores.ts` gains five stores (`evidenceSeqStrictStores`, `reviewRound2Stores`, `jsonEqualityStores`, `wrongCredentialsWritingStores`, and `objectStores`, the object-keeping harness), all within the task's test files.
- **No other file** outside `src/conformance/store.ts`, its tests and `docs/contracts.md` §14.4 changed.

## Gates

On this machine (Node 22.23.3, WSL 2, 2026-12-11), after the rebase on `d67e845`:

| Step | Result |
|---|---|
| `npm run typecheck`, `npm run typecheck:test`, `npm run build` | Exit 0 |
| `npm run test:coverage` | Exit 0: 112 files, 5,224 tests passed; statements 99.41% (floor 99%), branches 97.88%, functions 98.7%, lines 99.75%. `src/conformance/` 99.63% statements, 100% lines |
| The conformance files and the plain-node scripts (`test/conformance*.test.ts`, after the build) | 4 files, 180 tests passed. The four references get `ok` with an empty `notChecked`. `check-engine.mjs` exits 0 (good) and 1 (broken). `check-sink.mjs` exits 1 with S3 alone not checked, as before |
| `npx vitest run test/contracts.test.ts` | 1 file, 149 tests passed |
| `npm run check:invisible` | Exit 0, 693 files clean |
| Secret-shape scan, `git log -p d67e845..HEAD` | Nothing found |
| Private terms, every file in the diff | 0 hits in each of the 5 files |
| The review's repro 3a, run from a scratch copy (not committed) | Passes: the review's store gets `ok: false` |
| `npm run test:multi`, latency | Not run: nothing in the journal, duties, evidence, holds or shutdown paths changed, and nothing here is on the call path |
