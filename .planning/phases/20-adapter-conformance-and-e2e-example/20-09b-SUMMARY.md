---
phase: 20-adapter-conformance-and-e2e-example
plan: 09b
status: complete
board_checkpoint: not triggered (no signed text, check, level or meaning of ok changed; checkpoints.jsonl's format and the Checkpoint shape are unchanged; no runtime dependency)
---
# 20-09b Summary: the checkpoint-store checks

The conformance suite now checks checkpoint stores. `checkCheckpointStore(open, options?)` runs §3.4's C1–C6, R1–R4, X1–X4 and V1–V2, and is exported from `@llvs/mcpack/conformance` with `CheckpointStoreCheckOptions`, `StoreOpener` and `StorePlace`. The reference file store now refuses a malformed checkpoint and another deployment's (B-20-7, §2.3 rule 5). `checkpointProblem`'s answers are fixed texts, and startup names a later checkpoint version (§2.4). With 20-05b and 20-09a, SC1 holds. `test/conformance.test.ts` runs the built-in rule engine, the file sink, the file sink's store and the tests' remote store, each with its hooks, and each reports `ok: true` with an empty `notChecked`. As the CTO asked, the CHANGELOG has one entry for the new subpath, and `test/conformance.test.ts` also runs §3.5's plain-node scripts.

**Commits** (`plan/20-09-sink-store-checks`, after 20-09a's):
- `ac7cbac` feat(20-09b): the reference store refuses a malformed checkpoint and another deployment's (B-20-7)
- `1ab4140` feat(20-09b): checkCheckpointStore, the store checks (Task 2)
- `0d4b6b7` test(20-09b): the references pass the suite together (Task 3, SC1)
- `c8490ff` docs(20-09b): CHANGELOG: the @llvs/mcpack/conformance subpath
- `a0f811f` this summary (updated after the CTO's review)
- `68b1971` fix(20-09b): the file store hands startup a later checkpoint version (§2.4)
- `011f96f` docs(20-09b): a store that never answers takes about 2.5 minutes to report

## Task 1: the reference store's refusals (B-20-7)

- **`checkpointProblem`** (`src/evidence/checkpoint.ts`) answers only fixed texts. The three that quoted their input are now `it is not an object`, `its fields are not exactly the ten Checkpoint fields` and `v is not 0`. A test passes sentinel values and checks the exact texts.
- **§2.4: a later version is named.** `readLatestCheckpoint` checks for a whole-number `v` of 1 or more before `checkpointProblem`. When it finds one, startup refuses with `checkpointVersionUnknown(v)`. **The message as built:**

  `MCPack: the checkpoint store's latest checkpoint has version 1, which this gate can't read (it reads version 0); the gate won't start without comparing the journal with it.`

  Other values of `v` (-1, 1.5, `'1'`, 2^53, null) still get `checkpointStoreInvalid('v is not 0')`. Through `anchoredSink` over a store holding a `v: 1` checkpoint, startup rejects with this message and appends nothing.
- **The file store passes a later version on (`68b1971`, after the CTO's review).** Its `latest()` used to check its last line's whole shape, so a `v: 1` line written by a newer MCPack failed as `the last line of checkpoints.jsonl isn't a checkpoint: …` and startup never named the version. Now `latest()` returns a last line whose `v` is a whole number from 1 as it is, whatever its other fields, and startup refuses with the message above.
  - The test for a later version is the one startup uses (`laterCheckpointVersion`, now exported from `checkpoint.ts`, `@internal`), so the store passes on exactly what startup names.
  - A line that isn't a JSON object, or whose `v` isn't a whole number from 1, fails as before.
  - `append` is unchanged: it still refuses after such a line, and B-20-7 still refuses a malformed checkpoint.
  - Fail-first tests: a served deployment's `checkpoints.jsonl` with a `v: 1` line appended makes the restart refuse with this message, and leaves the file as it was. The store returns later lines, refuses to append after them, and rejects the other bad lines.
- **The file store's `append`** (`src/evidence/file-sink.ts`) runs `checkpointProblem` first, before any read, lock or file creation, and refuses a malformed checkpoint with `MCPack: the checkpoint store refused a checkpoint that isn't valid: <fixed text>.` A counted I/O seam shows zero I/O calls and no file created. After reading its tail, and before `appendVerdict`, it refuses a checkpoint for a deployment other than its chain's with `MCPack: the checkpoint store holds another deployment's chain, so it refused this checkpoint.` Nothing is written. An empty store still takes any deployment's first checkpoint.
- **CHANGELOG:** a B-20-7 entry (fixed texts, the named version and the file store's part in it, and who must change). **docs/evidence.md:** a Messages-table row for the version message, and a `checkpoints.jsonl` bullet for a later version's line.

## Task 2: the store checks

`src/conformance/store.ts` judges with core's own code (D-20-05). Sample checkpoints are chained with `checkpointDigest`. Each append's expected answer is `appendVerdict` over the suite's own view of the chain. `latest` is judged by `checkpointProblem` and canonical JSON. Append answers are read as core's `appendWithin` reads them.

- Each check opens fresh storage, `<check>-<8 random hex>`, for `conformance-a`; `conformance-b` is used where a check needs two deployments.
- Every call gets a signal that aborts at core's 10 s deadline (`CHECKPOINT_READ_TIMEOUT_MS`) and is judged as core judges it. No answer by then fails a check that needs an answer. Where the check needs a rejection (down, aborted, wrong credentials, a refused checkpoint), it counts as one, because core fails closed on it.
- Messages are fixed texts with case names and counts. A sentinel test covers every broken store, odd answers and failing hooks.

| Check | What it does |
|---|---|
| C1 | CK-4's ten cases, each answer matched to `appendVerdict`; `latest` is null on fresh storage and the second checkpoint at the end. Runs once with a sha384 setting, then on new storage with sha512 |
| C2 | Before and after every conflict case, `latest` is canonically the same |
| C3 | A chain of three, then forks from checkpoints 1 and 2 (above the latest in seq): both conflict |
| C4 | A successor with a lower `ts` is accepted |
| C5 / C6 | 32 rounds of two concurrent same-seq appends, in alternating order, on one instance (C5) or two (C6, remote only): exactly one ok per round, and the winner is the latest |
| R1 | After two appends, `latest` passes `checkpointProblem` and is canonically the second checkpoint |
| R2 | A fresh instance's `latest` is canonically the first instance's |
| R3 | Remote: A and B on one storage each see only their own chain. Local: B's append on A's storage rejects, and `latest` stays A's |
| R4 | Remote: with wrong credentials, both calls reject, never null |
| X1 / X2 | While down, `latest` rejects and `append` rejects; after `up()` the history is unchanged |
| X3 | Under an already-aborted signal, both calls reject; the history is unchanged |
| X4 | Local: the torn append rejects, `latest` is the last whole checkpoint, and the next append (same seq, another head) is ok and becomes the latest |
| V1 | Five malformed cases (a missing field, an extra field, `v: 1`, a bad digest, evidenceSeq above seq) reject. No rejection quotes the sentinel or a digest's first 16 hex digits; the history is unchanged |
| V2 | The instance serving A rejects two well-formed checkpoints for B. A's chain is unchanged, and, remote, so is B's (its `latest` before and after) |

**References:**
- The tests' remote store, `memoryCheckpointStores()` with every hook: `ok`, with X4 alone skipped.
- The file sink's store, `fileStores(root)`: `createFileEvidenceSink(..., io).checkpoints` with fault and `tearNextAppend` through the I/O seam. Result: `ok`, with C6 and R4 skipped.
- Without `fault`, X1, X2 and (local) X4 are in `notChecked`; a remote store without `wrongCredentials` has R4 there.

**Broken stores**, each failing exactly these checks:

| Store | Fails |
|---|---|
| accepts a fork | C3 |
| refuses a lower `ts` | C4 |
| no lock (local) | C5 |
| a lock per instance (remote) | C6 |
| adds a field on read | R1 |
| caches its chain per instance | R2 |
| keys by storage alone | R3 |
| null for wrong credentials | R4 |
| null while down | X1 |
| write-back while down | X2 |
| ignores an aborted signal | X3 |
| keeps a torn line | X4 |
| accepts, conflicts on or quotes a malformed checkpoint | V1 |
| blind to the deployment | V2 |
| judges by the chain rule alone (the file store before B-20-7) | R3, V1, V2 |

Other tests cover:
- options;
- answers that are neither ok nor conflict, or have a throwing getter;
- values that aren't checkpoints or have no canonical JSON;
- openers that throw, reject, hang or return no store;
- fault, `tearNextAppend` and `wrongCredentials` hooks that throw, reject, hang or return the wrong thing;
- a store that never answers.

`store.ts`: 100% statements, functions and lines; 98.3% branches.

## Task 3: the references together

`test/conformance.test.ts` runs in process from `src/`. It requires `ok`, no failures and an empty `notChecked` for the reference engine, the reference file sink, the reference store and the tests' remote store. Each `formatReport` goes to the test log as a Vitest annotation; no `console`.

The CTO's override of plan check n1: §3.5's plain-node runs live here.
- 20-05b's two `check-engine.mjs` tests moved from `test/conformance-engine.test.ts` unchanged.
- `check-sink.mjs` is an `it.todo` with a `TODO(20-12b)`, because 20-12b adds the script.

## Where the plan or draft and the build differ

- **R4 without `wrongCredentials`** (remote) is `notChecked`; the CTO confirmed this reading. §3.2's hook list names only `fault` and `tearNextAppend`, but R4's row says it applies to remote stores unless `wrongCredentials` is null, and `ok` needs every required check that applies.
- **X4 runs on the same instance.** The torn append itself must reject (§2.3 rule 4), and the next append must be ok.
- **V2, remote:** "both chains are unchanged" is judged by comparing B's `latest` before and after the refused appends.
- **A store that never answers** costs about one deadline per check: about 2.5 minutes at core's 10 s. There is no stall shortcut like the sink's. The CTO decided to keep judging every call. This is stated in `checkCheckpointStore`'s doc comment and the CHANGELOG entry (`011f96f`). The suite's docs page is 20-15b's `docs/contracts.md`, which doesn't exist yet; it should carry the sentence too.
- **`checkCheckpointStoreWithin(deadlineMs, …)`**, a test seam, is exported from `src/conformance/store.ts` (`@internal`) but not from the entry, so the tests run in milliseconds.
- **The file store and later versions:** fixed in `68b1971` (Task 1 above). The CTO's instruction said "an integer `v` other than 0". I used startup's own test (a whole number from 1), so the store never passes on a line that startup wouldn't name. A `v: -1` line fails in the store, as before, instead of in startup's shape check; both refuse startup.

## Files outside `files_modified`, and why

- `docs/evidence.md`: the new startup message in the Messages table, and the `checkpoints.jsonl` bullet.
- `test/conformance-engine.test.ts`: its export-list test now names `checkCheckpointStore`. Its plain-node tests moved to `test/conformance.test.ts`, and its reference-engine setup to the new `test/support/conformance-references.ts`, which both files import.

## Gates

On this machine (Node 22.23.3, WSL 2, 2026-12-11), on `feat/20-conformance-e2e` at `74788ef` (unmoved since 20-09a's rebase):

| Step | Result |
|---|---|
| `npm run typecheck`, `npm run typecheck:test`, `npm run build` | Exit 0 |
| Task 2's verify: `npx vitest run test/conformance-store.test.ts test/checkpoints.test.ts` | 2 files, 90 tests passed |
| Task 3's verify: `npx vitest run test/conformance.test.ts test/conformance-engine.test.ts test/conformance-sink.test.ts test/conformance-store.test.ts` | 4 files, 142 passed, 1 todo |
| `npm run test:coverage` | Exit 0: 103 files, 4,769 passed, 1 todo; statements 99.54% (floor 99%), branches 98.10%, functions 98.97%, lines 99.80% |
| `npm run check:invisible` | Exit 0, 623 files clean |
| `npm run test:multi` (after the build) | Exit 0: 18 files, 66 passed, 1 skipped (T-D1 full volume, which needs CI's loop-mounted 32 MiB ext4) |
| `cmp README.md docs/docs.md` | Identical |
| Latency | Not run locally (CTO's instruction); nothing here is on the call path |
| Private terms, every file in the diff | 0 hits |

After the fix and the docs sentence (`68b1971`, `011f96f`), as the CTO asked (no full coverage run):

| Step | Result |
|---|---|
| `npm run typecheck`, `npm run typecheck:test`, `npm run build` | Exit 0 |
| `npx vitest run test/checkpoints.test.ts test/conformance-store.test.ts test/conformance.test.ts test/evidence-sink.test.ts test/cli-mcpack.test.ts` | 5 files, 318 passed, 1 todo; the reference store's conformance checks still pass |
| `npm run check:invisible` | Exit 0, 626 files clean |
| `cmp README.md docs/docs.md` | Identical |
