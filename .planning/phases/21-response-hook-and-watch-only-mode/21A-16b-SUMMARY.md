---
phase: 21-response-hook-and-watch-only-mode
plan: 21A-16b
requirements: A-26, N15, B-21A-29, draft 4 (the legacy pass and its content-key-switch paragraph)
status: complete (awaiting CTO review)
---

# 21A-16b Summary: the legacy pass

Branch `plan/21a-16b-legacy-pass`, from `feat/21a-enforce-watch-meta` (`4371ddc`). Not pushed.

**Board checkpoint: did not fire.** A `v: 1` item inside a content-key switch is ended with the closing batches' own parts, built under the setting still active there (the old content key, active or retired; `runCloser`'s way). Where the parts can't be built (old key not loaded, a hold ID that doesn't open) the item closes as before and is counted and warned (section 2, decision 4).

**Two things for the CTO (section 5):** a startup content-key switch can't run over real OS locks at all (pre-existing, found here); and the plan's `approved` acceptance line contradicts the draft.

## Commits

| Commit | What |
|---|---|
| `3be979f` | feat: the pass (`src/holds/legacy.ts`, `Gate.legacyPass`, serve.ts after the clock reset), `plan.legacy` at use (plan check, reconcile), the switch's closing batches, vocabulary rows, CHANGELOG |
| `4b00485` | feat: hold-event delivery uses `alternatesOf` (CTO note) |
| `8aac297` | test: pass, use check, switch, two-process Phase 20 journal |
| `5418100` | test: `v: 1` alternates in a hold-event audience |
| `6c0a8ae` | test: a record that never settles rejects the pass |
| `a0e7829` (this file) | docs(21A-16b): summary |

## 1. What changed

- **`src/holds/legacy.ts` (new)**: `runLegacyPass`, and the parts builders `legacyHoldParts`, `legacyPlanHoldParts`, `legacyPlanParts` the switch reuses. Scans `hold/` and `plan/` fresh; per record one compare-and-set batch built with the sweep's own `expireParts` / `planExpireParts` (new `legacy` argument picks `hold.legacy` / `plan.legacy` for the `expired` record), plus the dedupe entry's deletion while it points at the hold. A plan is closed with a `plan` record (deny, `plan.legacy`, plan ID, plan policy hash, the plan's own pseudonym and role). Ending: `v: 1` call hold `pending` or `approved`; `v: 1` plan hold `pending`; `v: 1` plan not `closed`. Executing, uncertain and final holds and every `v: 2` record are left.
- **`Gate.legacyPass()`** (internal, beside `expireAtMark`): runs it through the gate's own store (upstream stamp, D9, evidence profile). `serve.ts` calls it after `applyClockReset`, before the evidence side and the duties start; one operator line when something ended (`legacyPassLine`, counts only).
- **Use check**: `plan.legacy`, hint `expired`, in `plan-store.ts` `check` right after `plan.policy_changed` (before the tool-in-plan check), and in `reserve.ts`'s reconcile plan check (`refused('plan.legacy')`). `run.ts` goes through `check`. (`plan.watch_only` doesn't exist yet at this base; its plan puts itself beside this one.)
- **Switch** (`switch.ts`): `oldHolds` shared by `runCloser` and the new `legacyCloser`; each `v: 1` item's closing change is the pass's parts (weight 2). `SwitchReport.legacyUnrecorded`; `serve.ts` warns once (`legacyUnrecordedSwitchWarning`).
- **Delivery** (`events/delivery.ts`): option `ruleOf`; a `v: 1` hold's `alsoApprovedBy` joins its audience only under the rule's own role (`alternatesOf`); `serve.ts` passes the rulebook's rule.
- `docs/evidence-rules.md`: `hold.legacy`, `plan.legacy`; `test/evidence-vocabulary.test.ts` asserts them. CHANGELOG: one line under "Phase 21 (in progress)" (the plan said "Upgrade notes"; the file's 21A lines live in that section).

## 2. Decisions

1. **The draft wins on `approved`.** Draft 4 ends a `v: 1` call hold `pending` **or `approved`**; the plan's acceptance line "an `approved` `v: 1` call hold: the pass leaves it" contradicts the plan's own first truth. Built as the draft says; a test covers `approved`.
2. **A pass that can't end a record refuses startup** (any non-conflict refusal, e.g. D9, a failed journal, or eight conflicts in a row): a copy never serves with a pre-21A hold or plan it couldn't end. A version conflict re-reads the record and judges it as it is now (an approver's run in between leaves it alone). The plan is silent here; this is the fail-closed reading.
3. **The `denied` record of a `plan.legacy` refusal carries no plan ID**, as `plan.policy_changed`'s doesn't (a stage-6 refusal has no staged plan). The plan's "naming the plan" wording isn't met literally; same as the existing check.
4. **Fallback inside a switch**: no keys, old content key not loaded, a hold ID that doesn't open, or a tag that doesn't fit: the item closes as before, `legacyUnrecorded` counts it, a warning is logged. A plan's record needs no key, so only holds fall back when the old key is missing. (The alternative, refusing the switch, would block an operator's switch for an unreadable record.)
5. **No release of the person's pending-hold count** when the pass expires a hold: as the sweep, it keeps counting until its original end (D-18-49).
6. `rule` is passed to `expireParts` as a boolean `legacy`, not a string: the vocabulary test follows literals through to `rulesFired` and can't follow an argument through the `HoldStore` interface.

## 3. Figures

Scan cost (file store, 10,000 entries: 5,000 `hold/` and 5,000 `plan/`, nothing to end, store reopened): **2 to 9 ms** per pass (9.2, 5.6, 4.2, 2.6, 2.1; then 6.1 to 3.3 ms in a second run). Ending costs a batch and an fsync each: **300 live `v: 1` plans ended in 1,460 ms, about 4.9 ms a record** (about 49 s for 10,000 live records; development journals have a handful).

## 4. Tests

18 new tests fail with `src/` at `4371ddc` (src stashed, tests kept): 16 in process (7 in `holds`, 1 each in `reservation`, `declare-intent`, `hold-events`, `quota-key`, 5 in `switch`) and the 2 multi-process ones; plus one changed assertion (`quota-key`'s committed journal) and the docs-versus-code vocabulary test. One more test since (a record that never settles) fails there too.

- `test/quota-key.test.ts`: **the CTO's check.** The committed pre-rename journal restarts through `startGate`, which doesn't run the pass; its call holds sit on `v: 1` plans, so a decision now ends at the plan check (`plan_expired`, `plan.legacy`), before the rules check that gave `rules.other_hold` (`rules_changed`). The expectation moved to `plan_expired`. A new test runs the pass over that journal: two call holds, the plan hold and two plans end with their records (`hold.legacy` x2, `plan.legacy` x3), a decision is `already_decided`, nothing runs, the journal verifies. So the pass doesn't leave `rules.other_hold` there: it leaves `expired` holds.
- `test/multi-copy/legacy.multi.ts` (2 tests): two 21A copies starting at once over a Phase 20 build's journal (two call holds, a plan hold, two plans, a run still going) end each record once, the run is left alone, nothing runs; a Phase 20 copy paused through the pass and resumed fails, writes nothing after a format-2 batch, and no `v: 1` hold or plan is live. There is no switch scenario (section 5).
- The switch is tested in process (`switch.test.ts`): records in the closing batches before the switch checkpoint, events, v: 2 closed as before, the journal and its evidence chain verify, old key missing, a switch stopped between batches and continued; through `serve.ts` (log lines).

## 5. For the CTO

1. **A served copy can't start a content-key switch over real OS locks.** Any copy started with a new content key (c1 to c2, c1 retired) over a journal under c1 dies with `MCPack: internal: the write lock was already handed over.` Reproduced at `4371ddc` and with Phase 20's `main` (`a58cc87`, same child, a58cc87's `dist`). Cause (read, not fixed): `openJournal` opens a store, gets `SwitchNeededError`, makes a second store and opens it again, and `locks.handOver('write')` is once per lock set. In-process tests use `memoryLocks`/`lockTable`, which have no `handOver`, so no test sees it. Outside this plan; I did not touch it. It means the multi-process test of the switch form of the pass can't exist yet (`legacy.multi.ts` says so in its header), and that Phase 19's T-M5 (switch form) isn't proven with real locks.
2. **`test/multi-copy/compaction-kept.multi.ts` T3b failed in 2 of 4 full `test:multi` runs** (other engineers' work was running) and passed alone twice and in the other full runs. Not touched by this change (nothing in it reads `v: 1` state); reported as load flake.
3. The plan's acceptance wording on `approved` (decision 1).

## 6. Files outside `files_modified`

`src/events/delivery.ts` (the CTO note); `src/holds/legacy.ts` (new: the pass is shared by the start and the switch; putting it in `hold-store.ts` would have added a 1,400-line file's third concern); `src/gate.ts` (`legacyPass`); `test/reservation.test.ts` (the reconcile check); `test/quota-key.test.ts` (the CTO's check); `test/hold-events.test.ts` (delivery); `test/support/copy-runner.ts` (ops `scan` and `journal`, both test-side); `CHANGELOG.md`. `src/pipeline/stages.ts` needed no change (stage 6 reads `plans.check`).

## 7. Gates (Node 22.23.3, this worktree)

| Gate | Result |
|---|---|
| `npm run build`, `typecheck`, `typecheck:test` | clean |
| `npm run check:invisible` | 790 files clean (read) |
| `npm run test:coverage` | 122 files, 5,744 tests pass (one more since); statements **99.38%** (19,119 of 19,238), branches 97.79%; no timeouts |
| `npm run test:multi` (after build) | 22 files, 82 passed, 1 skipped (T-D1 full volume: no loop-mounted ext4); `legacy.multi.ts` and `format2.multi.ts` ran; T3b flake above |
| `npm run example:e2e` | 31 PASS, 0 FAIL |
| `rc18-self-check`, `rc19-self-check` | 90 and 83 passed, 0 failed |
| `journal-soak.ts --quick` | PASS (100,000 calls, 1 compaction, largest journal 101.4 MiB of 132.0) |
| Private-terms grep, every changed file | 0 |
