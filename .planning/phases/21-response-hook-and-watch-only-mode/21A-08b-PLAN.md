---
phase: 21-response-hook-and-watch-only-mode
plan: 08b
type: execute
wave: 2
depends_on: ["21A-07b", "21A-08a"]
files_modified:
  - src/plans/plan-store.ts
  - src/plans/declare.ts
  - src/holds/admit.ts
  - src/pipeline/refusals.ts
  - src/approvals/run.ts
  - src/approvals/queue.ts
  - src/approvals/dead-letter.ts
  - src/approver/routes.ts
  - src/evidence/buffer.ts
  - src/gate.ts
  - src/serve.ts
  - docs/evidence-rules.md
  - test/evidence-vocabulary.test.ts
  - test/d9.test.ts
  - test/declare-intent.test.ts
  - test/holds.test.ts
  - test/approval.test.ts
  - test/approver-api.test.ts
  - test/dead-letter.test.ts
  - test/multi-copy/d9-faults.multi.ts
  - test/multi-copy/approvals.multi.ts
autonomous: true
board_checkpoint: "Stop if the UNAVAILABLE text needs a record or a retry hint (the board's round-5 decision: no record, no retry advice), or if a committer not in section 2.7's table turns up."
requirements:
  - REQ-v2-watch-mode
must_haves:
  truths:
    - "A plan, a call hold, an approver's decision or action, a run on approval and a re-dispatch answer D9's causes and `journal.superseded` as §2.7's table says: the D9 rule for `evidence_unavailable:<cause>` (today `plan.store_refused`, `hold.store_refused`), `journal_unavailable` for approvals and runs (a superseded run is no longer an exception)"
    - "A call hold or plan (or plan hold) whose commit answers `durable_timeout` or rejects with `journal_failed` gets the fixed `UNAVAILABLE` text with `isError: true`, no record, no `hold_id`, no retry advice; a batch that lands is an ordinary pending hold or plan; definite answers stay refusals with their records (§2.7 round 4 and 5)"
    - "`declare_intent` asks the pipeline's journal question first, as a call does: under D9 or once superseded it is refused before anything is read and takes no creation-rate token, counted in `plans.refusals` under its rule"
    - "Every fenced approver decision or dead-letter action answers `journal_unavailable` and the approver retries against a copy of the newer generation; a refusal that only writes evidence still passes (§1.7 part 3)"
---
<objective>
D9 and the fence at every committer that isn't a call's `authorized` record, `UNAVAILABLE` for a hold or plan whose commit didn't resolve, and `declare_intent` asking first (§2.7's table, columns 2 to 4; §1.7 part 4; A-9 R2/R3, A-30 withdrawn so `UNAVAILABLE`; N12, N20; B-21A-12, B-21A-33, B-21A-37).
</objective>

<context>
@.planning/phases/21-response-hook-and-watch-only-mode/21A-CONTRACTS-DRAFT.md (signed 2026-12-16; it binds this plan: where this plan and the draft differ, the draft wins)
@.planning/phases/21-response-hook-and-watch-only-mode/21-CONTEXT.md (the board's answers and decisions)
@.planning/phases/21-response-hook-and-watch-only-mode/21A-PLAN-OUTLINE.md (waves, merge order for shared files, the questions the CTO answered)

**Shell rule.** Begin every command with `. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && `. Commit per task as `type(21A-08b): ...` (type: feat, fix, refactor, test, docs, chore); never `git commit -a`.

**Branch.** `plan/21a-08b-d9-committers` from `feat/21a-enforce-watch-meta`, in its own worktree. Rebase on the phase branch before merging; merge into it without asking (D-21-01). The phase PR's merge into `main` stops for the board.

**Rules every plan keeps.**
- No new npm dependency. No new environment variable (the draft adds none; any other needs the board).
- No secret-shaped literals in tests, even fake ones: build them at run time (GitHub push protection rejects them).
- Grep every changed file against `~/mcpack-local/private-terms.txt`: `git diff --name-only feat/21a-enforce-watch-meta... | xargs -r grep -n -i -f ~/mcpack-local/private-terms.txt` finds 0 hits.
- Short test timeouts only for tests whose subject is a timeout; every multi-process test gets at least 30 s. Time every interval with `performance.now()`, never `Date.now()` (the board's WSL2 wall clock steps back about 2.6 s every 32 s).
- Test first: each behaviour gets a test that fails on the phase branch's head before the change; commit on green only; the 99% statement floor holds.
- CHANGELOG: one line under "Upgrade notes (2.0.0 in progress)" for each B-21A item this plan lands (keep both sides on a conflict). A rule ID written for the first time goes into `docs/evidence-rules.md` and `test/evidence-vocabulary.test.ts` in this plan.
- Where the code can't be built as the draft says, or a signed format or decision would change, stop and report to the CTO. Don't decide.
@src/plans/plan-store.ts (:714-725, :732-738, :974-984, :948-976), `src/holds/admit.ts` (:574-590, :427-434), `src/approvals/run.ts` (:428-442, :441 throws today), `src/approvals/queue.ts` (:339-344, :356-359, :369-373, :415-427, :526-532), `src/approvals/dead-letter.ts` (:621-632), `src/evidence/buffer.ts` (:452-465 `guardApprovals`), `src/approver/routes.ts` (:214-216), `src/gate.ts` (:1254, :1264-1267), `src/pipeline/refusals.ts`, `src/serve.ts` (:779-782 `PipelineHooks.journal`)
Draft §2.7 from "At every commit" to the end, §1.7 part 3's last sentences, §2.3 row 0.
</context>

<tasks>

<task type="auto">
  <name>Task 1: Plans, call holds and the `UNAVAILABLE` answer</name>
  <files>src/plans/plan-store.ts, src/plans/declare.ts, src/holds/admit.ts, src/pipeline/refusals.ts, src/gate.ts, src/serve.ts, docs/evidence-rules.md, test/evidence-vocabulary.test.ts, test/d9.test.ts, test/declare-intent.test.ts, test/holds.test.ts</files>
  <read_first>
    - Draft §2.7 "A call hold or plan whose commit didn't resolve" in full, including the known limits (i)-(iii) and the Tested paragraph
  </read_first>
  <action>
    1. Map each commit conflict as the table's plan and call-hold columns say. `UNAVAILABLE` is a new fixed text in `refusals.ts`: `UNAVAILABLE: The server couldn't confirm whether this call was recorded. If it was, it may still be held for approval and run. (decision <id>)`, `isError: true`, one text for a call hold, a plan and a plan hold. No record is written and no token is taken or kept. `metrics().journal.durableTimeouts` still counts timeouts.
    2. `declare_intent` calls `PipelineHooks.journal` first (today it doesn't, `gate.ts:1264-1267`): D9 or `journal.superseded` refuse before anything is read, with no token taken (today a refused declaration takes one, `plan-store.ts:714-722`), counted in `plans.refusals`.
    3. Definite answers stay refusals with their records: a version conflict decides again; `evidence_unavailable:<cause>`, `superseded`, `notAfter` and `record_too_large` mean the batch was never written.
    - Size (plan check m1): 11 source files in two tasks. Each task ends green alone, so the engineer may land Task 1 (plans, call holds, `UNAVAILABLE`, `declare_intent` first) and Task 2 (approvals, runs, re-dispatches) as two merges.
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npx vitest run test/d9.test.ts test/declare-intent.test.ts test/holds.test.ts && npm run typecheck && npm run typecheck:test && npm run build && npm run test:coverage && npm run check:invisible && npm run test:multi && npx tsx test/harness/latency-v2.ts --gated --quick && npm run example:e2e</automated>
  </verify>
  <acceptance_criteria>
    - For a call hold, a plan and a plan hold: a timed-out commit answers `UNAVAILABLE`, no record, no token; the batch landing late or only at the next start is an ordinary pending hold or plan, one `hold.created`, a call hold run once on approval, its only record the batch's own; never landing, nothing exists; a retry after the landing gets its `hold_id`; one before it gets the queued hold's `hold_id` or a version conflict, never a second pending hold; a retry after the original was approved and run makes a fresh hold (the documented known limit); the text carries no retry advice and no `hold_id`; a dedupe hit that read a batch that never lands checks back as for an unknown hold and nothing runs; `journal_failed` the same; `notAfter`, each D9 cause and `superseded` refused with their records.
    - `declare_intent` under each D9 cause and once superseded: refused before reading, token count unchanged.
    - Tests count deliveries; at most one, none without the durable `authorized` record.
    - A queued plan refusal that takes a creation-rate token, fenced as `superseded` (21A-04), still answers `planDenied`'s fixed text with its decision ID and is still counted in `plans.refusals` (§1.7 part 3; plan check m11).
  </acceptance_criteria>
  <done>A hold or plan whose commit is unknown says so, and nothing is promised either way.</done>
</task>

<task type="auto">
  <name>Task 2: Decisions, actions, runs on approval and re-dispatches</name>
  <files>src/approvals/run.ts, src/approvals/queue.ts, src/approvals/dead-letter.ts, src/evidence/buffer.ts, src/approver/routes.ts, test/approval.test.ts, test/approver-api.test.ts, test/dead-letter.test.ts, test/multi-copy/d9-faults.multi.ts, test/multi-copy/approvals.multi.ts</files>
  <read_first>
    - Draft §2.7's table (fourth column) and §1.7 part 3; `commitDecision` (`queue.ts:356-359`: today it throws on any conflict but a version or `notAfter`)
  </read_first>
  <action>
    1. A run on approval's and a re-dispatch's reservation (`run.ts:428-442`) maps `superseded` to `journal_unavailable` (today `run.ts:441` throws and `guardApprovals` rethrows, and the approver API answers 503 `{"error":"unavailable"}`): now the API's ordinary `journal_unavailable` refusal, 503 with its fixed body, and `handle.approvals` resolves with it instead of rejecting.
    2. Every fenced decision (an approval, a denial) and dead-letter action (21A-04's `isFencedBatch`) answers `journal_unavailable` through `commitDecision` and the dead-letter commit: a denial no longer throws; the hold stays pending and its sealed request is kept.
    3. A `durable_timeout` for a run: `journal_unavailable`; a start batch that lands late leaves an executing hold with nothing running, which the sweep marks `uncertain` at its deadline as it does a dead copy's (existing behaviour, pinned by a test).
    4. `record_too_large` stays as today for all of them.
    - The decision and action column covers every cause (plan check M12): `decide` and `act` whose commit answers `evidence_unavailable:<cause>`, `journal_failed`, `durable_timeout` or `superseded` answer `journal_unavailable` (HTTP 503, the fixed body); `commitDecision` (`src/approvals/queue.ts:356-359`) today throws on any conflict but a version or `notAfter`, and `guardApprovals`' comment that a timed-out decision 'keeps the queue's own answer' (`src/evidence/buffer.ts` about line 447) is corrected. A late start batch leaves an executing hold with nothing running, which the sweep marks `uncertain` at its deadline.
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npx vitest run test/approval.test.ts test/approver-api.test.ts test/dead-letter.test.ts && npm run typecheck && npm run typecheck:test && npm run build && npm run test:coverage && npm run check:invisible && npm run test:multi && npm run example:e2e</automated>
  </verify>
  <acceptance_criteria>
    - Each cell of the fourth column has a test: the cause, `journal_unavailable` and the HTTP 503 body, nothing running.
    - A superseded copy's queued denial of a call hold and of a plan hold, also through a compaction's `mcpack/writers`: `journal_unavailable`, the hold still pending, its sealed request kept; a refused decision's evidence-only record is still written (MODE).
    - A fenced run on approval doesn't throw out of `handle.approvals`.
    - `npm run test:multi` and `npm run example:e2e` pass.
    - For each of approve, deny, a dead-letter action and a re-dispatch, one test per cause (`evidence_unavailable:<cause>` for each of the three causes, `journal_failed`, `durable_timeout`, `superseded`) gives `journal_unavailable` through `handle.approvals` and 503 with the fixed body through the approver API (plan check M12).
  </acceptance_criteria>
  <done>No committer lets D9 or a newer generation be read as success or as an exception.</done>
</task>

</tasks>

<threat_model>
| Threat ID | Category | Component | Disposition | Mitigation |
|---|---|---|---|---|
| T-21A-08b-01 | Elevation | A hold lands after the agent was told "refused", is approved and runs a second time on retry | mitigate | `UNAVAILABLE` says the call may still run and gives no retry advice (round 5); documented in `docs/approvals.md` (21A-27c) |
| T-21A-08b-02 | Elevation | A removed approver closes a hold through a draining copy | mitigate | Fenced decisions answer `journal_unavailable` |
| T-21A-08b-03 | Denial of service | Sixteen refused declarations use a principal's creation-rate tokens | mitigate | `declare_intent` asks D9 first and takes no token |
</threat_model>

<success_criteria>
§2.7's table is built for every committer, with the draft's tests.
</success_criteria>

<output>
After completion, create `.planning/phases/21-response-hook-and-watch-only-mode/21A-08b-SUMMARY.md`: what changed, each decision the plan made (with the draft section it rests on), any deviation (none may change a signed format), the figures measured (record sizes, timings) and the CI results.
</output>

<cto_notes>
- CTO, 2026-12-16 (from 21A-08a's review): 08a extended `D9_RULES` with `evidence_unavailable:<cause>`, so a run on approval whose reservation meets D9 now records the cause's rule (`evidence.buffer_full`, `journal.disk_low`, `journal.failed`) instead of `quota.operation_in_flight`. `superseded` stays out of `D9_RULES`, so the run path is untouched by the fence. This plan owns the approver column: confirm that every such case still answers the approver `journal_unavailable` (HTTP 503, its fixed body), as §2.7's table says, and assert it.
- 21A-04's tests assert the queue's old "could not be recorded" exception for a fenced decision; replace them with `journal_unavailable` here.
</cto_notes>
