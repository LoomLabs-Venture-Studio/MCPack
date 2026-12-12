---
phase: 20-adapter-conformance-and-e2e-example
plan: RV-1
status: complete, except one check that needs a change in src/ (M4's argHash comparison; see "For the CTO")
board_checkpoint: not triggered (nothing in src/ changed; no signed text, check ID, level, limit, record shape or exit code changed; no dependency added)
---
# 20-RV-1 Summary: the example's auditor fails when what it proves breaks

The independent phase review found that the end-to-end example's auditor passed runs with real defects (M2, M3, M4, m9, m10, m11), that its self-tests never ran in CI (m12), that the examples guard had routes around it (n8), and that one ledger claim was vacuous (n9). For each finding, a temporary edit or a fault switch first showed a run that still passed; then the auditor was fixed; then the same edit made the run exit 1. The demonstrations worth keeping are new `MCPACK_E2E_FAULT` values, and CI now runs every one. Everything is in `examples/`, the tests, CI and the docs; nothing in `src/` changed.

The run now has 29 checks (26 before) and takes about 1.6 s inside the driver (1.2 s before): the new evidence-before-acting check runs `mcpack journal verify` three more times.

**Commits** (`fix/20-review-example`, from `feat/20-conformance-e2e` at `134c4c8`):
- `90b0d27` fix(20-RV-1): the auditor reads the ledger again after the gate stops, and requires it unchanged (M2);
- `c6ef2c8` fix(20-RV-1): the sink's records must start at evidenceSeq 1, with none missing (M3);
- `2de1aa2` fix(20-RV-1): what the approver is shown must be what was held, and what was approved and run (M4);
- `d390b55` fix(20-RV-1): the hold's exact record sequence, every record accounted for, and no gap (m9);
- `f0e2274` fix(20-RV-1): the shutdown's last checkpoint must anchor the sink's last record (m10);
- `34f6519` fix(20-RV-1): evidence before acting, observed where the call arrives (m11);
- `ffebd26` fix(20-RV-1): the agent sends a _meta the gate must not pass on, so the ledger's _meta check means something (n9);
- `03866f5` fix(20-RV-1): the examples guard closes the routes around its checks (n8);
- `6c132c9` ci(20-RV-1): the e2e-example job runs every self-test fault and expects exit 1 (m12);
- `7817328` docs(20-RV-1): the walkthrough describes the new checks and all seven self-tests;
- this summary.

## Each finding: the hole, the fix, the same break now

| Finding | The hole, shown at `134c4c8` (exit 0) | The fix | The same break now (exit 1) |
|---|---|---|---|
| **M2** a delivery during shutdown | Temporary edit: the upstream appends the run's line again when its stdin ends. The ledger had 4 lines; "PASS all 26 checks" | After the `stopped` check, the ledger is read again and must be byte-for-byte what it was before the stop. The gate's stderr has ended by then, and the upstream inherits it, so the upstream has exited | Fault **`deliver-at-shutdown`**: `FAIL ledger read again after the gate stopped`, with `4 deliveries after the shutdown, 3 before it` and `issue_refund for inv_1002 was delivered 2 times, not once` |
| **M3** a sink missing its first records | `drop-evidence` edited to `splice(0, 1)`: "15 records, evidenceSeq 1-16", passed | `records[0].evidenceSeq === 1` and the last `evidenceSeq` equals the number of records (`verifyEvidenceChain` already makes them contiguous). The line prints the range read, no longer a hard-coded `1-` | Fault **`drop-first-evidence`**: `the sink's first record is evidenceSeq 2, not 1: it is missing the deployment's first records (15 records through evidenceSeq 16)` |
| **M4** the approver shown other arguments | Temporary edit: the view's request, display and facts show 2,500 cents; 25,000 was delivered; passed | `getHold`: `view.request` and the parsed `requestDisplay` equal `{ tool: 'issue_refund', args: LARGE_REFUND }` in canonical form, and the facts' `measure` and `target` are its amount and invoice. The approval record's and the run's `statementDigest` are the view's. The hold's held, approval, completed and refused-deny records carry one `argHash`. **Not done:** the run's `argHash` equal to the held record's (needs `src/`, see below) | Fault **`view-differs`**: `FAIL approver getHold: …, measure 2500, …`, with the held request and the view |
| **m9** records picked by phase | Temporary edit: a duplicate `uncertain` after the completion and a `gap` record added to the records audited (after the chain check, as a gate defect would write them); passed | The hold's records in order are exactly `held hold (hold.threshold)`, `approval allow (approval.approved)`, `authorized allow (hold.run)`, then `completed allow (hold.completed)` and `approval deny (approval.already_decided)`. Only the last two may swap (the run races the second decision), and not when the repeated approval answered `completed`. The direct calls' `authorized` and `completed` must be `allow`. The caller records number exactly 5 + check-backs + 6; the first record is the `first` checkpoint; no `gap` or `alarm_gap` | The same temporary edit: the duplicate fails the hold's check; the gap alone fails the other records' check (not kept as a fault: it edits records after verification) |
| **m10** the tail never anchored | Temporary edit: `checkpoints.jsonl` cut to its first line, then emptied; both passed (`no divergence (1 checkpoints)`, `(0 checkpoints)`) | The last complete line of `checkpoints.jsonl` (its documented format) must name the sink's last `evidenceSeq` and `hash` as `evidenceSeq` and `evidenceHead` | Fault **`drop-last-checkpoint`**: `the last checkpoint names evidenceSeq 1 (…), but the sink's last record is evidenceSeq 16 (…)`; an empty file fails too (temporary edit) |
| **m11** evidence before acting never observed | Fault `evidence-after-delivery` with the auditor as it was: passed | The gate passes the upstream its journal file (`--journal`, the documented `journal` in `journal.dir`); the upstream notes its size in each ledger line (`journalBytes`) before answering. The auditor copies that many bytes and runs `mcpack journal verify --json` on the copy: it must verify from seq 1 and hold evidence through the call's `authorized` record but not its `completed` one. Deliveries pair with `authorized` records in order | Fault **`evidence-after-delivery`** (the upstream notes, for the run, the size from its previous delivery): `delivery 3 (issue_refund): when it arrived the journal held evidence through evidenceSeq 6, but its authorized record is evidenceSeq 11 and its completed record 12` |
| **m12** faults not in CI | `ci.yml` ran only the passing run | One step per fault in `e2e-example` (both runners, the 10-minute timeout kept), each passing only on exit 1. `test/e2e-faults.test.ts` requires a step and a walkthrough row for every key of `FAULTS`, and no other | Each step's script run locally under `bash -e`: all seven pass. The test fails on a missing step, or one that accepts any non-zero exit |
| **n8** routes around the guard | A new self-check of 18 routes in `.mjs`, `.cjs` and `.ts`: the guard caught 1 | Refused wherever named: `node:module` and `node:vm`; `createRequire`, `getBuiltinModule`, `eval`, `Function` and CommonJS's `module`, by name or as `x['…']`; `require` other than called with a string (aliased, `require.call`, `module.require`, `x.require`); any `.constructor`; `import.meta` read whole, and `import.meta.resolve` not called. A name that only labels a property, a type or a class constructor passes | All 18 caught; every example still passes |
| **n9** the `_meta` claim | Temporary patch of the built gate (`dist/gate.js`, `dist/backend.js`) passing the caller's `_meta` on: passed, since the agent sent none | The agent sends a `_meta` with every call: a key of its own and MCPack's two keys with its own values. `checkDelivery` takes `callerMeta`: on a run on approval, neither MCPack key may carry the caller's value; a direct call must arrive without `_meta` | The same patch (passing the caller's `_meta` on, or merging it under MCPack's keys): `issue_refund for inv_1002 carried _meta keys ["e2e-agent/note","mcpack/execution-id","mcpack/idempotency-key"], …` |

Every temporary edit was reverted (`git checkout`), and the patched `dist/` files were restored and later rebuilt.

**Tests first.** `test/e2e-ledger.test.ts`'s two new cases (`journalBytes`; the caller's `_meta`) and `test/examples-guard.test.ts`'s two (the routes; names that only label) failed before their changes.

## The self-tests now

| `MCPACK_E2E_FAULT` | What it breaks | Played by | Fails at |
|---|---|---|---|
| `deliver-twice` (20-13a) | the run delivered twice | the upstream | `ledger` (exactly once) |
| `deliver-at-shutdown` | a delivery while the gate stops | the upstream, on stdin's end | `ledger` (read again after the stop) |
| `drop-evidence` (20-13a) | a record lost from the middle of the sink | the driver, before the audit | `auditor` (the chain) |
| `drop-first-evidence` | the sink's first record lost | the driver, before the audit | `auditor` (the chain, from evidenceSeq 1) |
| `view-differs` | the approver shown 2,500 cents, 25,000 runs | the driver, on the view it receives | `approver` (getHold) |
| `drop-last-checkpoint` | the shutdown's checkpoint lost | the driver, before the audit | `auditor` (the last checkpoint) |
| `evidence-after-delivery` | the run delivered before its `authorized` record was written | the upstream, in its ledger | `auditor` (evidence before acting) |

Any other value exits 2, as before. The faults are a table in `run.ts` with what each breaks; the run prints it, and the upstream's three reach it through the gate's environment.

## The guard: what a static scan can't close (n8)

Said in the test's header: a name built at run time and looked up (`globalThis[name]`, `Reflect.get(x, name)`) reaches the same routes without naming them; and what a child process or a worker runs is data (a command line or a path), and `run.ts` starts processes. The guard keeps the examples honest and catches every plain route; it is not a sandbox. A file under `examples/` that a child process runs is scanned like any other.

## Gates

Node 22.23.3, WSL 2, 2026-12-11, at `7817328` on `134c4c8` (the phase branch hadn't moved).

| Step | Result |
|---|---|
| `npm run typecheck`, `npm run typecheck:test`, `npm run build` | Exit 0 |
| `npm run example:e2e` three times in a row | Exit 0 each: all 29 checks in 1.5, 1.6 and 1.6 s (1.89, 1.90, 1.95 s wall) |
| Every fault | Exit 1 each: `deliver-twice` after 19 checks, `deliver-at-shutdown` 22, `drop-evidence` 23, `drop-first-evidence` 23, `view-differs` 13, `drop-last-checkpoint` 28, `evidence-after-delivery` 26. `bogus` exits 2. The one-byte manifest edit still exits 1 (the gate refuses the hash) |
| The CI steps' scripts, under `bash -e` | Exit 0 each (each fault's run exited 1) |
| The example's tests (`examples-guard`, `e2e-ledger`, `e2e-faults`, `e2e-manifest`, `e2e-stripe`) | Exit 0: 5 files, 46 tests |
| `npm run test:coverage` | Exit 0: 112 files, 5,085 tests; statements 99.43% (floor 99%), branches 97.95%, functions 98.75%, lines 99.74% (nothing in `src/` changed) |
| `npm run check:invisible` | Exit 0: 686 files clean |
| `cmp README.md docs/docs.md` | Identical (neither changed) |
| Secret-shape scan (`git log -p feat/20-conformance-e2e..HEAD \| grep -E …`) | Nothing printed |
| Private terms (`grep -c -i -f`) on all 11 files in the diff, this summary included | 0 hits each |

`npm run test:multi` wasn't run: nothing in `src/` (the journal, duties, evidence, holds or shutdown) changed. Latency wasn't run (engineer rules); nothing on the call path changed.

## Deviations

1. **`CHANGELOG.md`** (not named in the brief): the example's entry said "all 26 checks"; it says 29, and gains one sub-bullet for the self-tests and the stronger audit. The walkthrough sub-bullet's "three ways to make the run fail" lost its count.
2. **`test/e2e-faults.test.ts`** is new: m12's CI steps and the walkthrough's table can't drift from `FAULTS` unnoticed. It was added in two steps so every commit is green: the CI half with the CI commit, the walkthrough half with the docs commit.
3. **`examples/e2e/gate.ts`** passes the upstream `--journal` (m11). The manifest's pins are unaffected (they come from `tools/list`), and `e2e-manifest` passes.
4. **The ledger format** gains `journalBytes`, optional, a whole number from 0. `ledger.ts` stays dependency-free; an auditor copying it gets the field.
5. **m12 is a `ci(…)` commit** and the walkthrough a `docs(…)` commit, by the repository's type convention; the brief named `fix(…)` per finding.
6. **m9 and n9 are shown by temporary edits, not faults:** m9's edit adds records after the chain check, which no fault switch can do honestly, and n9's patches `dist/`.
7. **README.md and docs/docs.md** didn't need a change: the README names no count or fault.

## For the CTO

- **A change in `src/` is needed for M4's third check** (named, not made). One hold's evidence records carry two different `argHash` values for one request. The hold's `held`, `approval`, `completed` and refused-deny records use the hold's content hash, `contentHashOf(ring, tool, canonicalArgs)` (`src/holds/hold-store.ts:141`, the content label over the tool and the arguments). The run's `authorized` record is written by `quotas.reserveRun` (`src/approvals/run.ts`, `checkAndStart`), which uses `callArgHash` (`src/pipeline/reserve.ts:368`, the call-arguments label over the arguments alone), as direct calls do. In the run: held, approval and completed `hmac-sha384:c1:4331…`, the run's authorized `hmac-sha384:c1:e537…`. So an auditor can't tie the run's `authorized` record to the held request by `argHash`, though `docs/contracts.md` describes `argHash` as one thing ("Keyed hash of the canonical arguments under the content key"). Either form for all of one hold's records would do; the example then adds `run.argHash === held.argHash`. Until then the auditor ties the run to the hold by its `holdId`, its position right after the approval, the statement digest it carries, and the ledger's arguments.
- **`HoldStatement.contentHash`** equals the held record's `argHash` today. Not used by the auditor, since the src fix above may change one side.
- **CI time:** `e2e-example` runs the example 8 times per runner now (about 2 s each, plus npm's start).
