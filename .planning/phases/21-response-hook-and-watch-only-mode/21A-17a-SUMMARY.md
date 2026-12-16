# 21A-17a SUMMARY: watch mode's pipeline

Branch `plan/21a-17a-watch-pipeline`, from phase-branch commit `94dc41e`. Not pushed.

## Commits

| Commit | What |
|---|---|
| `938d46e` | `feat`: `WouldBeStage`, `CallerEvidenceRecord.wouldBe` and `.cumulativeSkipped` in `src/contracts.ts` and `docs/contracts.md` (same text), exported from `src/index.ts`; `test/contracts.test.ts` lists the moved type |
| `e78b629` | `feat`: the watch path of stage 5 to 9, the forward as sent, the unreserved `authorized` record with `wouldBe`, CHANGELOG line |
| `6e24871` | `test`: `test/watch-verdicts.test.ts`, `test/watch-bytes-ordered.test.ts`, the across-a-compaction MODE case with a real watch copy in `test/multi-copy/fence.multi.ts` |
| `3e14860` | `test`: tests that were labelled watch but judged as enforce now enforce through the seam; rc18 and rc19 servers enforce with a separate approver |

## Board checkpoint

No trigger fired. Every call enforce would refuse on risk is forwarded unchanged; every row marked Refused still refuses (and dispatches nothing). No new dependency, no change to a signed format or a D-NN decision (the two public fields are the ones §2.2 signs).

## §2.1 rows, as built

| Row | Watch's outcome as built | Test (`test/watch-verdicts.test.ts` unless noted) |
|---|---|---|
| Closing or superseded copy | Refused, same answer | `gate.closing` and superseded check-backs/searches: existing gate and `test/multi-copy/fence.multi.ts` (new watch case); D9 rows below for the commit refusal |
| 1 Raw scan, identity, transport limits | Refused | unchanged code path; existing transport and identity suites; `watch-bytes-ordered` N11(a) (no principal) |
| 2 Role visibility | `Unknown tool`, nothing dispatched | "rows marked Refused": row 2 |
| 3 `hold_id` check-back | Answered read-only, nothing runs, no record | "row 3: a hold_id check-back is answered read-only" |
| 4 `forbiddenFor` | Refused (`rules.forbidden`) | "row 4: forbiddenFor" |
| 5 Always-on argument checks | Refused before the strict parse, same IDs as enforce | "row 5" cases and "each always-on rule ID refuses ... same answer in enforce" |
| 5 Strict parse, `target.*`, `measure.*` | Forwarded; `wouldBe` deny `arguments`; stages 6 and 7 skipped; `argHash` over the forwarded copy's canonical form | the script cases (`args.missing_required`, `target.variant`, `target.pattern`, `measure.missing`, `measure.invalid`), "argHash is the hash of the canonical form", "skips stages 6 and 7" |
| 6 Clock alarm | Forwarded; deny `clock`; plan-gated tools only; no refusal counted | "a clock alarm is forwarded ..." |
| 6 Plan checks | Forwarded; deny `plan` (`plan.required`, `plan.handle_not_string`, `plan.unknown`, `plan.expired`). Plan dispositions (would-be held plan) are 21A-19's | script cases, "a plan-less call to a plan-required tool" |
| 6 or 9 Rolling caps | Not built here (21A-17b) | none |
| 7 Rule engine, then configured engine | Forwarded; deny or hold, stage `rules` or `engine`, strictest wins; engine is told `mode: 'watch'` | script (deny, hold), "an engine that denies, and one that holds", "the strictest outcome wins", "first stage that would refuse decides", "an engine is told mode watch" |
| 8 Hold admission | Not run: nothing is held. Predictions are 21A-17b's | "there is one decision record per call"; `test/approver-api.test.ts` AP-12 (no hold made in watch) |
| 9 Reservation, dispatch | Unreserved path for every tool: no reservation, operation ID, idempotency key, reconcile, per-person turn, handler timeout or MCPack `_meta`; `authorized` durable before dispatch, `completed` after | `test/watch-bytes-ordered.test.ts` "row 9" (no operation record, no key in a build `ctx`, a retry with an operation ID runs again), wrap and proxy timeout stays 2147483647; "the hooks of a watch call" |
| The record (`'record'` prediction) | Not built here (21A-17b). The watch `authorized` record is fitted with the `denied` fitting (steps 1 to 7); `rulesFired` cut is reported in `cut` | "the records of a watch call are fitted by steps 1 to 7" |
| D9 | Refused, same rule IDs (`evidence.buffer_full`, `journal.disk_low`, `journal.failed`, `journal.durable_timeout`, `journal.superseded`), nothing dispatched, `refusedD9` counted | "D9 in watch": at the pipeline's question and at the commit |

Also covered: `wouldBe` and `cumulativeSkipped` never appear in an enforce record; WT-ordered (sent order in watch, canonical in enforce, as the upstream receives it); omitted `arguments` stay omitted for wrap and proxy (a build handler gets `{}`); N11(a) (neither rulebook nor engine: identity, roles and always-on checks block identically).

## New tests fail at `94dc41e`

`test/watch-verdicts.test.ts` and `test/watch-bytes-ordered.test.ts` (61 tests): 41 fail with `src/` at `94dc41e`, 20 pass (the Refused rows, which behaved the same). Counted in a detached worktree at `94dc41e` with the two files copied in. The new fence case is a multi-process test and was not run at the old commit.

## Decisions

- Watch takes `authorizeUnreserved` for every tool; its `authorized` record is fitted with the `denied` fitting, and `wouldBe` stage `arguments` writes null facts.
- Watch's `clockRefuses` is a non-counting variant: the alarm gives `wouldBe` deny `clock`, no refusal counted.
- Usage is read in watch only for target hashes. Caps are not predicted and `usedInWindow` is not zeroed (21A-17b). `cumulativeSkipped` is typed but not populated.
- The forwarded copy is `parseSent(schema, raw, true)` with reserved arguments removed, keys in sent order; one call site, shared with enforce's no-rulebook path. Duplicating the call site (or many forward sites) overflowed `test/evidence-vocabulary.test.ts`'s data-flow analyzer (`RangeError`, spread arguments), so `watched()` has one forward site and one `parseSent`.
- `ToolBackend.call` takes `Record | undefined`; the build backend passes `args ?? {}`, the client backend sends no `arguments` key for undefined.
- `call_tool`'s inner omitted `arguments` stays omitted in both modes (enforce used to substitute `{}`).
- The plan's N11(a) says "enforce: canonical" for a deployment with neither rulebook nor engine. Enforce's P1-5 path already forwards as sent there, so the two modes differ in omitted arguments (and `_meta`, which is 21A-21's). The test asserts that.

## Consequence to flag: the developer approver approves nothing in 2.0

A watch copy makes no holds and enforce refuses `config.developerApprover`. `test/approver-api.test.ts` AP-12's "enabled developer approver" test now checks the token authentication and an empty hold list only.

## Files changed outside `files_modified`

- `src/serve.ts` (backend wrapper's `args` type), `src/backend.ts`, `src/gate.ts`, `src/index.ts`: needed for omitted arguments and the export.
- `test/contracts.test.ts`: `WouldBeStage` added to its moved-types list.
- Tests that approved in watch, moved to enforce through the seam: `test/duties.test.ts`, `test/proxy.test.ts`, `test/cli-approve.test.ts` (its developer-approver deployment is now an enforcing deployment with a separate verified approver in tenant `a/tenant-1`; CLI-4 expects `approverKind: 'verified'`), `test/approver-api.test.ts`.
- Multi-copy children: `test/multi-copy/d9-faults.multi.ts` (child enforces through the seam), `test/multi-copy/generations.multi.ts` (the watch-older MODE case keeps its older copy busy with an in-flight direct call, since watch holds nothing).
- `test/support/separate-approver.ts`: `tokenApprover()` for the real-client servers.
- `test/harness/rc18-server.ts`, `rc19-server.ts`, `rc18-self-check.ts`, `rc19-self-check.ts`: servers enforce through the seam with a separate approver (a verifier that knows only the token file's token); rc18 names the default approver socket path explicitly because enforce refuses an unnamed default under the temp directory; the approval-evidence checks read `(verified)` in place of `(static)`.
- `test/compaction.test.ts`, `destroy.multi.ts`, `evidence-review.multi.ts` needed no change (they pass).

## Gates

| Gate | Result |
|---|---|
| `npm run build` | pass |
| `npm run typecheck`, `typecheck:test` | pass |
| `npm run check:invisible` | **fails on files this plan did not touch**: `test/cli-enforce.test.ts` (8 sites) and `.planning/phases/21-response-hook-and-watch-only-mode/21A-15-SUMMARY.md` (1), present on the phase branch. None of my files is flagged. |
| `npm run test:coverage` | 132 files, 6515 tests pass; statements 99.4 % (floor 99) |
| `npm run test:multi` | 24 files, 90 passed, 1 skipped (the full-volume ext4 case, needs CI's mount). One earlier run under load failed `sweep-review.multi.ts` T3a (a 600 ms duty-liveness timing test); it passes alone and in the full rerun. |
| `npm run example:e2e` | **fails, as the plan expected** (see below) |
| `rc18-self-check` | 90 passed, 0 failed |
| `rc19-self-check` | 83 passed, 0 failed |
| `ph2-timing` | PASS (3 repeats) |
| `latency-v2 --gated --quick` | not judged (CI unbounded at n=1): gated N=1 HL 0.297 ms, N=32 HL 24.081 ms (limit 20, not judged); ungated N=1 0.191 ms, N=32 2.591 ms |
| Private-terms grep | 0 on every changed file |

## Example (`npm run example:e2e`)

The example runs a proxy deployment with the developer approver and no `config.enforce`, so it runs in watch. It passes its first 6 checks and fails at "issue_refund inv_1001 ... without a plan: PLAN_REQUIRED, nothing delivered": watch forwards it (delivery 2 at the upstream). Everything after that moves, about 21 of its 27 checks (the plan refusal, declare, the held refund, the approver's view, approve, the one run, the reversal, evidence and chain verification, and the 11 `MCPACK_E2E_FAULT` self-test faults that depend on them). Per the plan: the enforce flow moves to the `separate-user` CI job (21A-24b), and plan 20 makes the watch run report watch. The example is left as it is; CI's `e2e-example` job stays red on this branch until then.

## CI results

Not pushed; no CI run.
