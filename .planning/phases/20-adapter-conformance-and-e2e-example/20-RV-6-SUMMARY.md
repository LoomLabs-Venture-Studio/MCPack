---
phase: 20-adapter-conformance-and-e2e-example
plan: RV-6
status: complete
board_checkpoint: M1's rule 3 wording, approved by the board. No check ID, level, record shape, limit or exit code changed, and the file sink's format is unchanged. docs/contracts.md §14 changed where a check now does more, and §14.2 and ToolRef's comment as asked (see "Signed text")
---
# 20-RV-6 Summary: M1, and the second review's conformance and file-sink findings

**M1.** `fileEvidenceSink` is now idempotent against what its files hold now, across instances open at the same time. I4 checks this for every sink, and §9.4 rule 3 says so, as the board approved.

**The second review.** Its file-sink bugs (#8) are fixed. Its conformance holes (#6, #7) are closed by extending existing checks; no check ID was added. Its test blind spots (#13) and doc items (#14) are fixed. Each was a failing test first, then its fix.

**After the changes:**
- MCPack's references still get `ok` with an empty `notChecked` (SC1).
- The plain-node scripts behave as before.
- B1's rate with the reference sink is unchanged.

**Commits** (`fix/20-review2-conformance`, from `2fa6424`, rebased on the phase branch at `c6db85e`, with 20-RV-7 and 20-RV-5 merged): a test, then its fix, for each of:
- M1: the file sink;
- M1: I4 and rule 3;
- #8 (a);
- #8 (b);
- #6 for sinks;
- #6 for stores;
- #7 for contexts;
- #7 for determinism;
- #13 for the contracts test;
- #13 for the vocabulary;
- #14 for the section numbers;
- #14 for §14.2's hooks;
- #14 for ToolRef.

Then a test commit covering the new paths' other outcomes, the CHANGELOG, a comment reflow, and this summary: 30 commits. `git log --oneline c6db85e..HEAD` lists them.

## Part 1: M1

**The file sink.**
- **Before:** an instance read what its directory held once, at its first write, and kept `held` and its open file. Two instances open at once (two copies, no reopen between them) wrote records 5–8 twice in the fail-first test.
- **Now:** before each write, `refresh` checks whether the files changed since this instance last read or wrote them:
  - the newest file's name, from a `readdir`;
  - while that is still this instance's file, its size, from an `fstat` of the open handle against the bytes it wrote.

  Only when either changed does it read the tail again, as at open.
- **Why that is enough:** whole lines are only appended (O_APPEND) or a torn tail cut, so another instance's write always moves the size or the newest name. No file is read in the common case.
- **The hash:** you asked for at least the last `evidenceSeq` and hash. Idempotence is by `evidenceSeq`, and the size and name already show any change. So a hash comparison adds nothing; the tail read gets the `evidenceSeq` when something changed.
- **What stays:** the format is unchanged. Core's reopen and duty lock stay; the reopen is now a fresh start rather than the protection.
- **Cost:** B1 with the reference sink, three runs each on this machine:

  | | B1 | 256 MiB drain estimate |
  |---|---|---|
  | After | 149–169 ms | 3.0–3.2 s |
  | Before | 145–177 ms | 3.0–3.5 s |

**I4 and rule 3.** The patch saved by 20-RV-3, applied: I4 now opens two instances before either writes, and interleaves six overlapping writes and replays between them. The caching sink fails I4 alone. The reference file sink passes, in process (SC1) and from `check-sink.mjs`. §9.4 rule 3 and §14.4's I4 row carry the approved wording.

## Part 2: each finding against the current code

Repros 6a, 6b, 7, 8 and 9 all still failed at `2fa6424`: 20-RV-3 had closed none of them. At the end, 6a, 6b, 7 and 8 pass. Repro 9 still fails only because its engine returns no `scores` (below).

**#8, `prepare()`** (production bugs, both fixed):
- **(a)** A tail that starts with its last line end no longer wraps the search for the line before. It is refused as "has a line over 65536 bytes". A last line that isn't JSON is refused as "isn't JSON", and an `evidenceSeq` below 1 as "has no evidenceSeq". These used to be a raw `SyntaxError` or accepted.
- **(b)** Only `held + 1` continues the open file. After an emptied first file, a batch starting at 5 goes to `evidence-0000000000000005.jsonl`; a record 1 still goes to the emptied file.

**#6, sinks:**

| Hole | Now |
|---|---|
| A sink that moves a replayed record to the end (repro 7) | I4 fails. It reads back after its first two instances too, because a later in-order full replay puts moved records back in place |
| `{}` under an aborted signal (repro 7) | S1 fails: a resolved write must answer a whole number no higher than what was held |
| I4, S2, S3 and B1 skipped order and `verifyEvidenceChain` | They read back exactly: each record once, unchanged, in order, chain verified. A sink that changes an overlapping batch now fails I4 and S3 |
| I5's contiguity | I5 counts only records held with every one before, and needs whole-number answers. After a rejected write the suite's batches skip records, so contiguity is judged only while every write landed |
| The sink's `name` | Already fixed by 20-RV-3 (n5, in B1) |
| I1–I3 skip read-back | Unchanged. They judge raw answers, as their signed rows say; I4 and I5 read back |
| O3 sorts before verifying | Unchanged. O3 judges unknown fields; order is O1's and O2's |
| B2 times each call, not throughput | Unchanged. The signed B2 is "each 1 MiB batch is acknowledged within `sinkTimeoutMs`", and B1's writes are the drain's batches |
| B1 brings the storage up inside a write | Unchanged. `up()` starts as soon as the second write settles; a third write waits on it only if the hook itself is slow. The worst case is a false B2 failure for a fault hook slower than `sinkTimeoutMs`, never a pass for a broken sink |

**#6, stores:**

| Hole | Now |
|---|---|
| A clamped lower `ts` (repro 8) | C4 requires `latest` canonically as appended |
| `latest` digested with the incoming checkpoint's method (repro 8) | C1 has a third chain, switching from sha384 to sha512 at its second checkpoint |
| A call that never answers, or a non-`Error` rejection, counted as a refusal | X3, R3 (local), R4, V1 and V2 need a rejection with an `Error` within the deadline. Rule 5 says the rejection is an Error, and the store holds what it must refuse. A down storage (X1, X2) may still wait for its signal |
| X4 never opened a fresh store | X4 asks a fresh instance after the torn append, as `StoreOpener`'s comment says |
| V2 didn't check quoting | V2 fails a refusal that quotes B's checkpoint, as V1 judges quoting |
| V1 skipped the empty store's shape check | V1 starts with a malformed first checkpoint on the empty store |
| V1's bad `policyHash` | Already fixed by 20-RV-3 (m5) |
| R3 fails a local store that isolates by `place.deployment` | Unchanged: signed rule 6 says a local store holds one deployment |

The two test doubles that changed along the way are listed under "Deviations".

**#7, engines:**
- **The default contexts:** a plan exactly when the tool needs one, as core gives (`stages.ts`: none is `plan.required` before the engine runs). A verified principal's `quotaKey` is built from its own client ID. The pinned corpus digests moved, and both changes are noted.
- **Repro 9's engine returns no `scores`,** which §3.3 rule 4 requires, so it fails F1 whatever the contexts. With `scores: {}`, and stopping on an aborted signal, it gets `ok`.
- **D1–D5 and PD1–PD3** compare the engine's own answers, called directly within core's timeout, before core's caps. That covers every rule and score, and a `hold` absent against `{}`. F1–F3 still judge through core. An engine whose `name` can't be read now passes D1 and fails F1, where core stops on it.
- **`Date`:** fixed by 20-RV-3 (n6); its test stands.

**#13:**
- **`contracts.test.ts`:** collects declarations as a list, so a name twice in one block, or twice in `src/contracts.ts` (interfaces merge), fails.
- **`evidence-vocabulary.test.ts`:**
  - visits a template's spans;
  - reads a `+` chain as a form, for rule IDs and fact names;
  - names a number-typed placeholder `<n>` and keeps it apart in shapes, so `target.<n>` and `target.<path>` are two names.

  Real `src/` passes with no new stray or missing name.
- **Not done (outside your list):** checking `src/index.ts` and `package.json` exports against the docs, and a parent's optionality in `compareMembers`.

**#14:**
- **Section numbers:** the five check texts cite `docs/contracts.md` §3.3 rule 4, §14.2, §9.5 rules 4 and 6, and §14.4. A guard parses `src/conformance/` so none returns.
- **§14.2's hooks sentence** names `wrongCredentials` for R4.
- **`ToolRef`'s comment** names `gate.closing` as a producer of `tool: null`, in `src/contracts.ts` and its word-for-word copy.
- **Not done (other plans' files):** #14's `checkpoint.ts` key comparison, `pins.ts` and `serve.ts` items.

## Signed text

- **§9.4 rule 3:** the board-approved wording.
- **§14.2:** the hooks sentence and `ToolRef`'s comment, as asked.
- **§14.3:** X4 among the checks that open a storage twice.
- **§14.4:** the rows of I4, I5, S1, S2, S3, B1, D1, C1, C4, R3, R4, X3, X4, V1 and V2, each saying what its check now does, and the paragraph on stores that don't answer.

## Deviations

- **Files outside `src/conformance/`, its tests and the docs:**
  - `src/evidence/file-sink.ts` (M1, #8);
  - `src/contracts.ts` (`ToolRef`'s comment);
  - `test/evidence-sink.test.ts`, `test/contracts.test.ts` and `test/evidence-vocabulary.test.ts`;
  - `test/support/memory-checkpoint-store.ts`, which gained three variant options.
- **Messages:** "it must reject" is now "it must reject with an Error". V1's first finding is now the empty-store case.
- **Two test doubles now fail one more check:**
  - a store that adds a field to `latest` also fails C4;
  - a store whose fresh instance sees nothing also fails X4.
- **The ack-before-hold sink now fails I4 too:** its pending record is invisible to the other open instance.

## Gates

On this machine (Node 22.23.3, WSL 2, 2026-12-11), after the rebase on `c6db85e` (no conflicts):

| Step | Result |
|---|---|
| `npm run typecheck`, `npm run typecheck:test`, `npm run build` | Exit 0 |
| `npm run test:coverage` | Exit 0: 112 files, 5,212 tests passed; statements 99.41% (floor 99%), branches 97.88%, functions 98.7%, lines 99.74%. `src/conformance/` 99.63% statements, 100% lines; `src/evidence/file-sink.ts` 100% statements |
| `npm run test:multi` (after the build) | Exit 0: 19 files, 67 passed, 1 skipped (T-D1's full volume, which needs CI's loop-mounted 32 MiB ext4). It also passed before the second rebase |
| The conformance files and the plain-node scripts (`test/conformance*.test.ts`, after the build) | 4 files, 175 tests passed. The four references get `ok` with an empty `notChecked`. `check-engine.mjs` exits 0 (good) and 1 (broken). `check-sink.mjs` exits 1 with S3 alone not checked, as before |
| `npx vitest run test/contracts.test.ts` and `test/evidence-vocabulary.test.ts` | 2 files, 163 tests passed, with 20-RV-5's new contract-map test |
| `npm run example:e2e` | Exit 0: all 30 checks passed |
| `npm run check:invisible` | Exit 0, 691 files clean |
| Secret-shape scan, `git log -p c6db85e..HEAD` | Nothing found |
| Private terms, every file in the diff | 0 hits in each of the 19 files |
| Latency | Not run locally (CTO's instruction). The file sink's write path is off the call path; B1's rate is above |
