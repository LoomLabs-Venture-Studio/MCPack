---
phase: 20-adapter-conformance-and-e2e-example
plan: FIX-1
status: complete
board_checkpoint: not triggered (no record shape, field, signed text or limit changed: the record is an existing `uncertain` caller record, and `hold.switch` was already in the vocabulary through `hold.<errorClass>`; the new operator line is [DOCUMENTED] wording the CTO decided)
---
# 20-FIX-1 Summary: a key switch records the runs it closes (`hold.switch`)

**The finding (20-15c).** The rule ID `hold.switch` was in the evidence vocabulary but never written. At a content-key or hash-method switch, `src/journal/switch.ts` marked an executing hold `uncertain` with no error class, no evidence record and no event, and kept it 7 days whatever its tool's retention. The execution itself stayed `running`. An operator reading the evidence saw a hold become a dead letter with nothing saying why.

**Now.** A switch closes such a hold through the same code the sweep's `copy_died` uses: the hold store's `executionParts`, with error class `switch`. In the closing batch that changes the hold:
- the latest execution becomes `uncertain`, `errorClass: 'switch'`, with no `finishedAt` (as `copy_died`);
- the hold becomes `uncertain`, a dead letter kept for its tool's `deadLetter.retentionDays` (default 7 days), its sealed request kept;
- one `uncertain` caller record, `rulesFired: ['hold.uncertain', 'hold.switch']`, decision ID `swt_<22 chars>.uncertain`;
- one `hold.uncertain` event.

The operation record stays `running`, as after `copy_died`. The hold is carried across the switch as before.

**Commits** (`fix/20-switch-evidence`, from `feat/20-conformance-e2e`, rebased on 7e513e7):
- `d2089df` test(20-FIX-1): the failing tests;
- `e128c09` fix(20-FIX-1): the fix, the serve.ts and journal-gate wiring, the catalogue row and the journal page;
- `6cbefd7` docs(20-FIX-1): the CHANGELOG line under the Phase 20 notes;
- `8399bcf` docs(20-FIX-1): this summary;
- after the CTO's decisions (below):
  - `ec225e3` fix(20-FIX-1): the operator line for runs closed without their record, its tests, `docs/journal.md`;
  - `85a7700` docs(20-FIX-1): the CHANGELOG known limit for the switch's other closings;
  - `da394c2` test(20-FIX-1): the journal-gate helper's sweep keeps the tool's retention;
  - this summary's update.

## How the record is written under the old setting

The closing batches run before the switch's checkpoint, so the journal still checks every evidence tag against the old setting (`evidenceTagMismatch` in the file store's commit). The switch therefore builds a hold store whose content key is the **old** one: the configured ring when its active key is the journal's, otherwise the retired key from the ring (`retiredRing`). That store finds the hold by its old key and tags the record as a `copy_died` record written before the switch would be: `argHash` is the hold's own content hash under the old key, and the pseudonym is the hold's. `verifyEvidenceChain` and `mcpack journal verify` pass over the result.

## The evidence profile and the upstream stamp

The profile is applied by a store wrapper (`withEvidenceProfile`, 19-05's one enforcement point), and the upstream stamp by another (`withUpstreamEvidence`). The switch used to commit straight to the file store, which applies neither, so a record written there would carry the hold's facts under `minimal`. `runStartupSwitch` gains an option, `records`: the store the closing batches commit through. `serve.ts` passes the gate's store (the upstream stamp and D9, through `journalSlotStore`, whose `slot.store` is already the switching file store) wrapped with the manifest's profile. D9 can't refuse the closing batches: an `uncertain` record is written after dispatch, so the batch isn't ordinary. `test/support/journal-gate.ts` mirrors `serve.ts` (the profile, the retention).

## Retention

`runStartupSwitch` gains `deadLetterMs(tool)`. `serve.ts` passes the rulebook's `deadLetterRetentionMs`, as `src/gate.ts` gives the hold store. A switch used to keep every such dead letter 7 days.

## The batch bound (RT-22)

A recorded run writes two records of up to 16 KiB (the hold and its evidence record), plus a small event. With 128 such items a batch could reach about 4 MiB, the batch limit. Each closing now has a weight: 2 for a recorded run, 1 otherwise. Batches fill by weight up to `CLOSE_BATCH_ITEMS` (128), so a batch keeps the margin the module comment states. Batches of pending holds and plans are as before.

## When the record can't be made

`runCloser` returns nothing, and the hold is closed as before (the switch must close it), in these cases:
- no keys given (tests only; `serve.ts` always gives them);
- the old content key not loaded;
- a hold ID that doesn't open, or names another hold;
- an execution that isn't running;
- a record that wouldn't fit the old setting.

The fallback still marks a running latest execution `uncertain` with `errorClass: 'switch'` and uses the tool's retention. It is counted in the new optional `SwitchReport.unrecorded`. It never blocks startup: refusing would leave a deployment unable to start until a lost key came back. When `unrecorded > 0`, the start logs one line to stderr (the CTO's decision 2), before the switch's anchoring warning:

`MCPack: warning: the hash or key switch closed 2 running holds without an evidence record (the old content key "c1" isn't loaded, or the record couldn't be built).`

"Couldn't be built" covers the other cases above. `serve.ts` exports it as `unrecordedSwitchWarning(report)`, beside `unanchoredSwitchWarning`. `docs/journal.md` names it in the switch's step 2 and in its Messages table.

## Tests

`test/switch.test.ts`:
- **Gate level** (journal-gate): a run on approval still going when its copy stops, then a content-key switch. It asserts:
  - the hold `uncertain`, kept for the tool's 3 days, and the execution `uncertain` / `switch`;
  - in the operator's dead-letter view too;
  - one record and one event, in the batch that writes the hold, before the switch's checkpoint;
  - the record has the same fields as the sweep's `copy_died` record for another run in the same test, only `rulesFired` and the decision differing;
  - `closingBatches: 2` with `batchItems: 2` (the run weighs 2);
  - `verifyEvidenceChain` and `mcpack journal verify` pass.
- **Through `serve.ts`:** the `minimal` profile gives `facts: null` on the record while the hold keeps its facts; there is no `upstream` in build mode; the dead letter is kept the rulebook's 2 days from the record's `ts`.
- **Fallback edges:** a hold ID that doesn't open (old key retired) and the old content key not loaded. Each is closed with its tool's retention, a running execution is marked, one that isn't is left, nothing is recorded, and `unrecorded: 2`. The existing edge test (no keys) now asserts `unrecorded: 1`.
- **The operator line, through `serve.ts`:** a switch to content key c2 with c1 not loaded closes the run without its record (`unrecorded: 1`, the hold still a dead letter, kept about the tool's 2 days, not 7), and `h.logs` holds exactly the line, word for word; the recorded case logs no such line; the plural form is checked too. The two serve-level cases share a setup helper, `aRunAtSwitch`.
- **Retention parity:** the gate-level test now also checks that the sweep's `copy_died` dead letter keeps the same 3 days as the switch's.

The first two new tests failed before the fix: the retention was 7 days and the execution `running`. The operator-line test failed before `ec225e3` (no line), and the parity check failed with the old helper (7 days instead of 3).

## Findings and the CTO's decisions

1. **The switch's other closings write no evidence either.** A pending call hold becomes `closed` and a pending plan hold `expired` with no record and no event, where the sweep's expiry writes an `expired` record (`hold.expired`) and a `hold.expired` event. Also, `closed` has no evidence phase. **Decided:** deferred to Phase 22 (a closing record needs a new evidence phase, a signed-format change; nothing ran, and the `held` record stays). CHANGELOG known limit added under Phase 20 (`85a7700`): pending holds, and approved ones not yet running, are closed without a closing record.
2. **An unrecorded closing was visible only in `SwitchReport.unrecorded`.** **Decided:** log it. Done in `ec225e3` (above).
3. **The sweep in `test/support/journal-gate.ts` passed no `deadLetterMs`,** so its `copy_died` dead letters were kept 7 days whatever the rulebook said. **Decided:** fix the helper. Done in `da394c2`: it passes the rulebook's `deadLetterRetentionMs`, as `gate.ts` does. No test relied on the 7 days: every suite using the helper passed unchanged.
4. **`swt_`:** accepted as is.

## Deviations

- **Files outside `switch.ts`, each needed by the fix:**
  - `src/serve.ts`: the two new options;
  - `test/support/journal-gate.ts`: mirrors `serve.ts`;
  - `docs/evidence-rules.md`: the `hold.switch` row said no record carries it; `hold.uncertain`'s causes;
  - `docs/journal.md`: the switch's step 2.
- **The decision-ID prefix `swt_`** is new, like the sweep's `swp_`. The format draft's list of prefixes is open ("…"), and nothing parses them.
- **`SwitchReport.unrecorded`** is optional, as `recomputed` is, because tests build reports by hand.
- **The operator line's wording**, from the CTO's example, with three changes: `warning:` after `MCPack:`, as the switch's other non-fatal line (`unanchoredSwitchWarning`) has; "the hash or key switch", because a hash-method switch alone closes runs too (the switch's refusal says "a hash or key switch"); and the old content key's ID, as the other switch lines name key IDs. Real plurals ("1 running hold", "2 running holds").
- **A row in `docs/journal.md`'s Messages table** for the line, besides the sentence in step 2: the table lists every operator line.

## Gates

All on Node 22.23.3, rebased on `feat/20-conformance-e2e` at 7e513e7 (20-15c merged):

| Gate | Result |
|---|---|
| `npm run typecheck`, `typecheck:test`, `build` | pass |
| `npm run check:invisible` | 655 files clean |
| `npm run test:coverage` | 110 files, 4,999 tests passed; statements 99.43% (floor 99%), branches 97.96%. `switch.ts` leaves 3 lines: the hold store's `principalKey` and `now` callbacks, which `executionParts` doesn't call (passed so it never falls back to a random key or `Date.now`), and the return for a record that wouldn't fit the old setting |
| `npx vitest run test/switch.test.ts test/evidence-vocabulary.test.ts test/guards.test.ts test/holds.test.ts test/dead-letter.test.ts test/compaction.test.ts test/evidence-profile.test.ts` | 7 files, 213 tests passed (the vocabulary test accepts `hold.switch` and its row) |
| `npm run test:multi` (after the build) | 19 files: 67 passed, 1 skipped (environment-gated: the shim, Docker or the full-volume case) |
| `npm run example:e2e` | all 26 checks pass, exit 0 |
| Secret-shape scan over `git log -p feat/20-conformance-e2e..HEAD` | nothing printed |
| `grep -c -i -f ~/mcpack-local/private-terms.txt` on every file in the diff | 0 in each |

After the CTO's decisions (`ec225e3`, `85a7700`, `da394c2`; the phase branch still at 7e513e7, so no rebase), the reruns the CTO asked for:

| Gate | Result |
|---|---|
| `npm run typecheck`, `typecheck:test`, `build` | exit 0 each |
| `npm run check:invisible` | 656 files clean |
| Every suite using `journal-gate.ts` (admission, checkpoints, compaction, dead-letter, destroy, holds, quota-key, run-on-approval, switch) plus evidence-vocabulary | 10 files, 360 tests passed (switch: 22) |
| Secret-shape scan over `git log -p 7e513e7..HEAD` | nothing printed |
| `grep -c -i -f ~/mcpack-local/private-terms.txt` on every file in the diff | 0 in each |

No latency run (ENGINEER-RULES: CI's `latency` job is the gate). The switch runs at startup only, alone, so no call path changes.
