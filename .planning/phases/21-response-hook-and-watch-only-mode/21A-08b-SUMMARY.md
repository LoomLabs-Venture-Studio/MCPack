---
phase: 21-response-hook-and-watch-only-mode
plan: 21A-08b
requirements: S2, B-21A-12 (other half), B-21A-33, B-21A-37, draft 2.7 (columns 2 to 4), 1.7 part 3
status: complete (awaiting CTO review)
---

# 21A-08b Summary: D9 and the fence at every other committer

Branch `plan/21a-08b-d9-fence-committers`, from `feat/21a-enforce-watch-meta` (`8863f26`). Not pushed. The board checkpoint did not fire: the `UNAVAILABLE` text needs no record and no retry hint, and no committer outside §2.7's table turned up (the other committers, `hold-store.ts`'s seal counter, a run's result and the sweep, and the checkpoint and drain commits, write no `approval`, `dead_letter` or ordinary record and are not decisions).

## Commits

| Commit | What |
|---|---|
| `c8e1d1f` | test(21A-08b): T-D1 full volume starts its zero-reserve copies at generation 2 (the coordinator's CI fix) |
| `5ed4b84` | feat(21A-08b): plans and call holds under D9 and the fence; `UNAVAILABLE`; `declare_intent` asks first (Task 1) |
| `a90ed85` | feat(21A-08b): decisions, actions, runs and re-dispatches answer `journal_unavailable` (Task 2) |
| `f39af07` | docs(21A-08b): changelog line |
| (this file) | docs(21A-08b): summary |

## 1. What changed

- **`UNAVAILABLE`** (`refusals.ts`: `UNAVAILABLE_TEXT`, `unavailable(id)`, `isUnavailable`): the draft's text word for word, `isError: true`, one text for a call hold, a plan and a plan hold. No record, no token, no `hold_id`, no advice. The gate counts it in `decisions.denied` (not `held`) so the counters still add up.
- **`evidence/buffer.ts`** holds the shared mapping: `neverWrittenRule` (`evidence_unavailable:<cause>` to the cause's rule, `superseded` to `journal.superseded`), `commitUnresolved` (`durable_timeout`, `journal_failed`), `decisionUnavailable` (both) and `rejectionConflict`.
- **Plans and plan holds** (`plan-store.ts`): the main commit maps an unresolved batch to `UNAVAILABLE`, a never-written one to a refusal under its rule (with its record), anything else as before (`plan.store_refused`, `record_too_large`). A `JournalFailedError` rejection is now told apart from other errors.
- **`declare_intent` asks first**: new `PlanStoreOptions.journalRefuses`, passed by the gate from `PipelineHooks.journal`. Refused before anything is read, no token, counted in `plans.refusals` under its rule, its record written (as the clock path does).
- **Call holds** (`admit.ts`): same mapping; `notAfter` and other conflicts stay `hold.store_refused`.
- **Approvals**: `commitDecision` (queue) returns `journal_unavailable` for every such conflict, and for a `JournalFailedError` rejection; a run's reservation refused under a journal rule (`run.ts`, `JOURNAL_RULES` built from `D9_RULES` plus `journal.superseded`) is `journal_unavailable` instead of a throw; the dead-letter settlement and re-dispatch do the same. `Quotas.settleOperation` now returns `boolean | 'unavailable'` (`reserve.ts`) so an operator's settlement can tell a journal refusal from a moved hold. `journal_unavailable` writes no record (as the D9 guard never did); refusals that only write evidence are untouched.
- The approver API needed no change: `routes.ts` already maps `journal_unavailable` to 503 `{"error":"journal_unavailable"}`.

## 2. Table: every committer and its answer per conflict

| Conflict | Call `authorized` (08a) | Plan, plan hold | Call hold | Decision, action, run, re-dispatch |
|---|---|---|---|---|
| `evidence_unavailable:<cause>` | cause's rule | cause's rule, record | cause's rule, record | `journal_unavailable`, 503 |
| `journal_failed` | `journal.failed` | `UNAVAILABLE`, no record | `UNAVAILABLE`, no record | `journal_unavailable`, 503 |
| `durable_timeout` | `journal.durable_timeout` | `UNAVAILABLE`, no record | `UNAVAILABLE`, no record | `journal_unavailable`, 503 (late start batch: executing, nothing runs; the sweep marks it `uncertain`) |
| `superseded` | `journal.superseded` | `journal.superseded`, record | `journal.superseded`, record | `journal_unavailable`, 503 (a denial and a run no longer throw) |
| `record_too_large` | as is | as is | as is | as is |
| `notAfter`, other | as is | `plan.store_refused` | `hold.store_refused` | as is |

## 3. Decisions and judgment calls

- **`journal_unavailable` writes no record**, including for a run's reservation refusal (rule IDs reused would have been fine, but D9's guard writes none, so all cells agree). No new rule ID, so `docs/evidence-rules.md` and `evidence-vocabulary.test.ts` are unchanged.
- **The expiry at a decision** (`queue.ts` `expire`) still answers `expired` for any commit failure, a fenced one included. It is the approver's attempt after the hold's deadline, the answer is true whatever the journal says, and the sweep expires the hold in any generation. Left as it is.
- **`UNAVAILABLE` for an operator-less plan** counts nothing in `plans.refusals` (no rule, no record).
- 21A-04's two tests that asserted the exception (`generation-fence.test.ts`) now assert `journal_unavailable`.

## 4. Files outside `files_modified`

`src/pipeline/reserve.ts` (`settleOperation`'s answer, the refusal trace in `attempts`), `test/generation-fence.test.ts` (the two 21A-04 assertions), `test/multi-copy/d9-faults.multi.ts` (the coordinator's generation fix). `CHANGELOG.md`, one line. Not changed: `routes.ts`, `docs/evidence-rules.md`, `test/approver-api.test.ts` (the 503 body is asserted through `runRoute` in the approval and dead-letter tests), `test/d9.test.ts`, `approvals.multi.ts` (the fence over a real journal is `generation-fence.test.ts`; both multi files pass).

## 5. Tests

59 tests fail with `src/` at `8863f26` (new or changed): 12 in `declare-intent`, 8 in `holds`, 21 in `approval`, 14 in `dead-letter`, 4 in `generation-fence`. Coverage: `declare_intent` under each D9 cause and superseded (no token, counted, record), sixteen refusals leaving the tokens, plan, plan hold and call hold under `durable_timeout`, a `JournalFailedError` rejection, late landing (ordinary pending hold, one `hold.created`, run once on approval, a retry after the approval a fresh hold), a retry before and after landing, a dedupe hit on a batch that never lands, every definite conflict, a fenced token-taking plan refusal; for approve, deny of a call hold, deny of a plan hold, settle and re-dispatch, one test per cause (`journal_unavailable` through `handle.approvals` and 503 with the fixed body through `runRoute`); a late start batch left executing and marked `uncertain` by the sweep; evidence-only refusals still written when superseded.

## 6. Gates (Node 22.23.3)

build, typecheck, typecheck:test pass; `check:invisible`: 773 files clean. `test:coverage` (run with `--testTimeout=30000`, see below): 120 files, 5,628 tests pass; statements 99.42%. `test:multi`: 21 files, 76 passed, 1 skipped (T-D1 full volume); `d9-faults` and `approvals` ran. `example:e2e`: 31 PASS, 0 FAIL. Private-terms grep: 0 on every changed file.

Load-sensitive failures (machine load average about 20 from other worktrees): at the default 5 s timeout `raw-scan` P1-8, `roles` L-1 and `meta-classify` property tests timed out in two full runs (different ones each run) and pass alone; `format2.multi.ts` ("paused while a 21A copy writes/compacts", not touched here) failed once in the full run and once alone, then passed 3 of 3 alone.

Latency `--gated --quick`, unjudged, machine loaded: run 1 with a plan N=1 HL 2.35 ms, N=32 138 ms (overloaded); rerun N=1 3.54 ms, N=32 37.7 ms; without a plan N=1 0.59 / 0.98 ms, N=32 4.1 / 0.15 ms. 08a's figures were taken on a quieter machine; no code on the call path changed (the added work is in the plan and hold commits and `declare_intent`'s one hook call).
