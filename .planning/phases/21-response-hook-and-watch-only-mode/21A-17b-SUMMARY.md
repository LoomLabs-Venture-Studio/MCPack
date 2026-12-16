# 21A-17b SUMMARY: watch's quotas, and the predictions that need enforce's own records

Branch `plan/21a-17b-watch-quotas`, from phase-branch commit `fc339d3`. Not pushed.

## Commits

| Commit | What |
|---|---|
| `9233a3f` | `feat`: watch's quotas. `usageAlone` (reserve.ts) reads no usage window, rolling cap or operation record, returns the keyed target hashes with zero usage and judges each rolling cap on this call's measure alone; the plan check takes `alone` (the plan's stored `used` is taken as zero, view `used` zeros); the pipeline lists `cumulativeSkipped` and gives `wouldBe` deny `'rolling_cap'`; the engine's context gets `remaining.plan` from the plan's limits |
| `4b71889` | `test`: `test/watch-quotas.test.ts` (12 tests), and two 17a assertions in `test/watch-verdicts.test.ts` that said `cumulativeSkipped` was absent now say what 17b gives |
| `ce1cb4d` | `feat`: stage 8's checks that need no stored state factored into `createHoldChecks` (admit.ts), used by hold admission and by `createHoldPrediction`; `sealedRequestBytesOf` computes the sealed request's record size from its plaintext; `predictHold` and `predictRecord` hooks; `wouldBe` deny `'hold'` and `'record'`; CHANGELOG line |
| `783597d` | `test`: part 2 of WT-verdicts, vectors W and W-raw, the record one byte over, gate-level cases, prediction against admission in `test/holds.test.ts` |

## Board checkpoint

Did not fire. Watch reads and changes no usage window, rolling cap, plan counter or operation record: a store spy asserts zero reads or writes of `usage/`, `rolling/` and `op/` over a mixed script, and the state under `usage/`, `rolling/`, `op/` and `plan/` is byte-identical before and after a script of calls that enforce would refuse. One reading to confirm: the plan check (draft 2.1 row 6, kept in watch) still reads the plan *record* (status, tools, limits, expiry), as it must to say `plan.unknown` or `plan.expired`; its stored `used` is ignored, not read for a decision. The plan record is not changed.

## Decisions

- **`cumulativeSkipped` is "the checks reached".** `plan_usage` when the plan check passed or tripped on a limit (`plan.over_limits`, `plan.over_cap_limit`); not for `plan.required`, `plan.unknown`, `plan.expired` and the other non-usage refusals. `rolling_cap` when a cap applies to the tool and role and the call got past the plan check (including when it trips). `approval_window` when the threshold is above 0 and the rule engine got past its deny rules (a deny rule ends the rule engine before its threshold). None for a failed strict parse or clock alarm. Sorted, absent when empty.
- **`remaining` in watch only.** The pipeline never sets `CallContext.remaining` in enforce. The draft says an engine in watch sees it "from the limits alone", so watch gives `remaining.plan = { calls, measure }` of the plan's limits for the tool. This makes watch's context differ from enforce's for an engine that reads it. Left as the draft says; flagging for the CTO.
- **`record_too_large` is the rule** on a `'record'` prediction (as enforce's refusal), with `wouldBe` deny `'record'`.
- **Stage 8's `rulesFired`** in watch is `[rule, ...also]` as enforce's `denied` record writes it (so `hold.too_many_rules` first, then the holders' rules; the builder cuts at 16 and sets `cut: ['rulesFired']`).
- **The sealed request is predicted by length** (nonce, plaintext, tag, base64url, the key ID, the record key); a test compares it with the record real admission stores (equal). The admission limits, the store and the stored hold's guard are not evaluated (startup proved the stored hold fits).
- **Vector W.** Without `meta` the record built with the real builders is 16,063 bytes and fits as built (no `cut`); the plan's "cut: ['scores'] until meta exists" does not hold, since nothing needs cutting. W-raw gives `cut: ['args', 'scores']` as the plan says. 21A-23 re-asserts both with `meta`. These two assertions pass on `fc339d3` too (they test the existing fitting code).
- **`src/conformance/contexts.ts` unchanged.** The plan names it but says no change; `SUITE_VERSION` is as it was.

## Files changed outside `files_modified`

- `src/plans/plan-store.ts`: the plan check's `alone` query flag and `viewOf`'s zero `used`.
- `src/gate.ts`: wires `predictHold` from `createHoldPrediction` over the same options hold admission uses.
- `src/crypto/seal.ts`: exports `TAG_BYTES` (for the sealed length).
- `CHANGELOG.md`: the line is under "### Phase 21 (in progress)".
- Not touched though listed: `src/pipeline/rolling.ts` (`capHasRoom` is reused as it is), `src/state/records.ts` (the existing fitting serves), `src/conformance/contexts.ts`.

## New tests fail at `fc339d3`

38 new tests (`watch-quotas` 12, `watch-verdicts` 12, `holds` 11, `evidence-records` 3). Counted in a detached worktree at `fc339d3` with the four files copied in: 34 fail, 4 pass (two in `watch-quotas`: the always-hold row and a would-refuse-before-stage-6 case; one in `watch-verdicts`: "never after an earlier would-be"; vector W/W-raw). Also changed: two 17a assertions in `watch-verdicts` that fail at `fc339d3` with the new expectations. The other 21 `holds.test.ts` failures at that commit are only the shared harness importing `createHoldPrediction`.

## Figures

- Record sizes: vector W without `meta` 16,063 bytes (fits, no cut); a watch `metered` record is 19 bytes larger than enforce's (36 for `cumulativeSkipped`, 17 fewer for no `quota.reserved`), so at enforce's exact fit (16,384) the watch record is cut (`cut: ['args']`) and carries no `wouldBe`.
- Latency `--gated --quick` (not judged): gated N=1 HL 0.322 ms, N=32 HL 26.356 ms (limit 20, unbounded at n=1); ungated N=1 0.37 ms, N=32 2.657 ms. 17a recorded 0.297 / 24.081 / 0.191 / 2.591; the run is noisy at one repetition (WSL2).

## Gates (Node 22.23.3)

| Gate | Result |
|---|---|
| `npm run build`, `typecheck`, `typecheck:test` | pass |
| `npm run check:invisible` (after staging) | pass, 844 files clean |
| `npm run test:coverage` | 133 files, 6553 tests pass; statements 99.4 % (floor 99) |
| `npm run test:multi` | 24 files, 90 passed, 1 skipped (the ext4 case, CI's mount) |
| `rc18-self-check`, `rc19-self-check` | 90 / 83 passed, 0 failed |
| `ph2-timing` | PASS |
| `latency-v2 --gated --quick` | not judged; figures above |
| `npm run example:e2e` | fails as before at the same check (`issue_refund ... without a plan`, 6 passing checks): result unchanged; it moves to 21A-24b |
| Private-terms grep | 0 on every changed file |

Uncovered in `stages.ts`: lines 794-795 (`usageAlone` refusing a target at stage 5); unreachable after the strict parse, kept as a guard like enforce's.
