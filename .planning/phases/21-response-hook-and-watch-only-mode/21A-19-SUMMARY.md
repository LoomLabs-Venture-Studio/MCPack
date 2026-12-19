# 21A-19 Summary: plans in watch mode

Branch `plan/21a-19-watch-plans`, from phase-branch commit `1fd5d0e`. Not pushed.

**Board checkpoint: did not fire.** Watch's plan admission reads and writes `admission/watch/user/<person>` and `admission/watch/deployment` only (a test asserts `admission/deployment` and `admission/user/` are never written by a watch copy, and that filling either side's capacity leaves the other's untouched); it does not simulate enforce's admission (a watch plan weighs 1 and holds nothing, so `plan.above_cap_limit` and `plan.pending_hold_limit` never arise, tested against enforce on the same store); and an enforce copy refuses every plan a watch copy approved (`plan.watch_only`) at a call, a run on approval and a reconcile retry, each with a test that nothing is delivered.

## Commits

| Commit | What |
|---|---|
| `513f8d4` | feat: watch's `declare_intent`, its own admission keys, `plan.watch_only`, the engine's rule IDs kept; CHANGELOG line, `docs/evidence-rules.md`, the one changed existing assertion (EC-10) |
| `ebfd13c` | test: `test/watch-plans.test.ts` (43) and the cases added to existing files |
| (this file) | docs(21A-19): summary |

## §2.3's table as built

| Row | Rules | Watch's outcome as built | Test (`test/watch-plans.test.ts` unless noted) |
|---|---|---|---|
| 0 | D9 causes, superseded | Refused before anything is read, no token, counted in `plans.refusals`, its record written (as 21A-08b, both modes) | "rows 0, 1 and 8": each of four causes, an unparseable request refused for the journal's reason |
| 1 | `clock.unavailable` | Refused, record written, nothing taken | "row 1: the clock alarm" |
| 2 | `plan.invalid_request` | Refused | "row 2 and 3" (parametrized, watch and enforce give the same record) |
| 3 | `plan.tool_not_visible`, `tool_forbidden`, `no_measure`, `no_target`, `target_shape`, `target_pattern` | Refused, as in enforce; the loop runs over every tool first | "row 2 and 3" (six rules, both modes); "row 4 does not end the loop" (a sensitive tool then a forbidden one: the later refusal wins, nothing stored; enforce stops at the first) |
| 4 | `plan.sensitive_without_targets` | Approved, `wouldBe` deny `'plan_targets'`; the engine is not asked (first refusing stage decides) | "row 4", "the first refusing stage decides" |
| 5 | `plan.above_cap`, `plan.no_cap`, `plan.no_measure_cap` | Approved, `wouldBe` hold `'plan_caps'`; no hold, no event, no approver | "row 5" (two cases), "above a cap" (no `hold/`, `plansHeld` 0) |
| 6 | `plan.engine_deny`, `plan.no_approver`, `plan.approvers_incompatible`, engine `hold` | Deny or hold `'plan_engine'`; an engine deny overrides a caps hold; an engine hold beside a same-role caps hold stays `'plan_caps'`; the engine's IDs follow `plan.engine_deny` and `plan.approvers_incompatible` | six "row 6" cases; `declare-intent.test.ts` for enforce's IDs |
| 7 | the five admission rules | `admit` over watch's keys, weight 1, no holds; a refusal takes a token | "a watch copy's own admission": own keys, `open_limit`, `deployment_limit` (enforce's capacity untouched both ways), `rate_limit` (a refusal takes a token, enforce's bucket full), above-cap and pending-hold limits never fire; `admission.test.ts` (`auto`); `compaction.test.ts` end-to-end case; the clock-reset case |
| 8 | `record_too_large`, `plan.seal_limit`, `plan.store_contention`, `plan.store_refused`, D9 at commit, `UNAVAILABLE` | As enforce (same code) | "row 8": four commit conflicts and a timed-out commit in watch |
| stored | `watch: { wouldBe }`, `v: 2` | Every watch plan record; evidence record carries `wouldBe` (when not null) and `cumulativeSkipped: ['plan_admission']` | rows 4 to 6 cases assert both |
| stage 6 | would-be held / denied plan | `plan.pending` / `plan.unknown`, forwarded, `wouldBe` deny `'plan'` | "calls with watch plans" (4 cases, incl. expired); an enforce plan is checked as enforce checks it |
| `plan.watch_only` | enforce only | Refused right after the policy check, hint `expired`; the run's re-check and the reconcile's refuse it | "plan.watch_only" (call, ordering of checks, a fresh declaration works); `run-on-approval.test.ts` (run: nothing runs, evidence rule); `reservation.test.ts` (retry: nothing delivered again) |

## Decisions

1. **`auto` on a watch open-plan entry is "enforce would have approved it".** `admit` gets an optional `auto`; watch passes `wouldBe === null`. Otherwise a plan enforce would have held or denied, which can never be used (`plan.pending`, `plan.unknown`), would count as an unused auto-approved plan and raise `plan.unused_burst` alerts for plans enforce would never have issued. Draft is silent; tell me if you want the entries always auto.
2. **The prefix goes through 21A-18's helpers** (`userAdmissionKeyOf`, `carriedAdmission`, `pruneCarried`, `mergeAdmission`, `withMergedBalance`); nothing is copied. New constant `WATCH_DEPLOYMENT_ADMISSION_KEY`.
3. **`expirePlansAtReset` also scans `admission/watch/user/`**, so a clock reset moves a watch person's open-plan instants as it moves enforce's (not in the plan; a gap the new keys would otherwise leave).
4. **`plan.no_approver` keeps no engine IDs** (as before); only `plan.engine_deny` and `plan.approvers_incompatible` carry them. The draft names `plan.engine_deny`.
5. **`watch_mode` for `decide` and `act` is not asserted here.** The plan says a test asserts it; `watch_mode` doesn't exist in `src/` yet (it is plan 20's `ApprovalRefusal` member). Watch makes no holds, so there is nothing to decide in this plan's cells. 21A-20 owns the test.
6. **The engine is not asked once a sensitive target without targets has decided `'plan_targets'`** (enforce never reaches it either; the first refusing stage decides, as for calls).

## Evidence rule IDs

`plan.watch_only` added to `docs/evidence-rules.md` (vocabulary test passes); `plan.engine_deny`'s row now says the engine's IDs are kept. No change to `src/contracts.ts` or `docs/contracts.md`: `WouldBeStage` already has the three plan stages, and `cumulativeSkipped` already allows `plan_admission`.

## New tests fail at `1fd5d0e`

Counted in a detached worktree at `1fd5d0e` with the changed test files and `docs/evidence-rules.md` copied in: **29 fail**, of which **26 are new tests** and 3 are changed assertions (EC-10's `rulesFired`, the same in `declare-intent.test.ts`, and the vocabulary page). New tests that pass on both: the Refused rows (rows 0 to 3, 8), which behave the same in watch.

## Files changed outside `files_modified`

- `CHANGELOG.md` (one line under "Phase 21 (in progress)", as told).
- `test/run-on-approval.test.ts`, `test/reservation.test.ts`: the run-on-approval and reconcile cases need their fixtures (changed: EC-10's expected `rulesFired`, now `['plan.engine_deny', 'engine.error']`).
- `test/support/journal-gate.ts`: a `mode` option for `startGate`.
- `test/compaction.test.ts`: the end-to-end watch case (CTO note), over the real file store through the startup switch, compaction and a reopen; `test/multi-copy/compaction.multi.ts` and `d9-faults.multi.ts` need no change (not touched).
- `src/gate.ts`, `src/pipeline/stages.ts`, `src/approvals/run.ts`, `src/state/records.ts`, `src/plans/declare.ts`, `src/contracts.ts`, `docs/contracts.md`, `test/plan-hints.test.ts` needed no change: stage 6 already passes `alone: true` to the store's `check`, which now reads the disposition; the run's re-check uses the same `check`.

## Gates (Node 22.23.3)

| Gate | Result |
|---|---|
| `npm run build`, `typecheck`, `typecheck:test` | clean |
| `npm run check:invisible` (after staging) | 845 files clean (read) |
| `npm run test:coverage` | 134 files, 6,600 tests pass; statements **99.4%** (21,786 of 21,917) |
| `npm run test:multi` | 24 files, 90 passed, 1 skipped (the ext4 case, CI's mount) |
| `rc18-self-check`, `rc19-self-check` | 90 and 83 passed, 0 failed |
| `ph2-timing` | PASS (3 repeats) |
| `journal-soak.ts --quick` | PASS (100,000 calls, 1 compaction, largest journal 101.5 MiB of 132.0) |
| `npm run example:e2e` | fails as before, at the same check (`issue_refund ... without a plan`, 6 passing): result unchanged; it moves to 21A-24b |
| Private-terms grep, every changed file | 0 |
