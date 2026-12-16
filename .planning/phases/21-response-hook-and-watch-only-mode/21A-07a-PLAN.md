---
phase: 21-response-hook-and-watch-only-mode
plan: 07a
type: execute
wave: 1
depends_on: ["21A-05", "21A-06"]
files_modified:
  - src/state/records.ts
  - src/evidence/profile.ts
  - src/pipeline/reserve.ts
  - src/pipeline/stages.ts
  - src/plans/plan-store.ts
  - src/contracts.ts
  - test/evidence-records.test.ts
  - test/evidence-profile.test.ts
  - test/declare-intent.test.ts
  - test/admission.test.ts
  - test/support/record-limits.ts
  - docs/contracts.md
autonomous: true
board_checkpoint: "Stop if exact fitting needs a record that can't be sized by its own fields, or if a vector in section 5.3 can't be reproduced with the real builders (report the measured figure)."
requirements:
  []
must_haves:
  truths:
    - "A record is measured as committed: UTF-8 of `JSON.stringify([key, value])`, after the `upstream` stamp and the evidence profile, with the builder's chain placeholders; the limit is 16,384 inclusive, no headroom (§5.3)"
    - "Fitting stops at the first step that fits: 1 meta.values and meta.redacted, 2 meta.wouldDrop, 3 meta.received emptied, 4 scores past 4 names, 5 the rest of scores, 6 args, 7 rulesFired past 4; each measurement counts the `cut` marker the step adds"
    - "`cut` exists on `CallerEvidenceRecord`, sorted, open union, and is set by every cut: `args` on a denied record re-committed without arguments, a refused plan's record and an unused burst's alert; `rulesFired` past 16 and an engine's own cap; `meta`; `scores`"
    - "Enforce `authorized` loses only meta details and scores (steps 1-5); an audited call keeps its arguments and deciding rules or is refused `record_too_large` at its decision; its `denied` record is written, fitted. An admitted plan's record is never cut"
    - "The deciding rule is first in `rulesFired`, then the other critical hits in firing order, then the rest; `meta.dropped`, `meta.hash`, `meta.truncated`, `wouldBe`, `cumulativeSkipped`, `toolError` and `facts` are never cut"
---
<objective>
Exact record fitting and the `cut` field (§5.3's fitting part; A-23; B-21A-21's record half; N4).

This plan builds the fitting machinery once, generically over the optional fields a record may carry, so the plans that add fields (`meta` in 21A-23, `wouldBe` and `cumulativeSkipped` in 21A-17a) only declare them. Until those exist the meta steps are no-ops and watch's vectors (W, W-raw) are tested in 21A-17b. Hold admission's own limits are 21A-07b's.
</objective>

<context>
@.planning/phases/21-response-hook-and-watch-only-mode/21A-CONTRACTS-DRAFT.md (signed 2026-12-16; it binds this plan: where this plan and the draft differ, the draft wins)
@.planning/phases/21-response-hook-and-watch-only-mode/21-CONTEXT.md (the board's answers and decisions)
@.planning/phases/21-response-hook-and-watch-only-mode/21A-PLAN-OUTLINE.md (waves, merge order for shared files, the questions the CTO answered)

**Shell rule.** Begin every command with `. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && `. Commit per task as `type(21A-07a): ...` (type: feat, fix, refactor, test, docs, chore); never `git commit -a`.

**Branch.** `plan/21a-07a-exact-fitting` from `feat/21a-enforce-watch-meta`, in its own worktree. Rebase on the phase branch before merging; merge into it without asking (D-21-01). The phase PR's merge into `main` stops for the board.

**Rules every plan keeps.**
- No new npm dependency. No new environment variable (the draft adds none; any other needs the board).
- No secret-shaped literals in tests, even fake ones: build them at run time (GitHub push protection rejects them).
- Grep every changed file against `~/mcpack-local/private-terms.txt`: `git diff --name-only feat/21a-enforce-watch-meta... | xargs -r grep -n -i -f ~/mcpack-local/private-terms.txt` finds 0 hits.
- Short test timeouts only for tests whose subject is a timeout; every multi-process test gets at least 30 s. Time every interval with `performance.now()`, never `Date.now()` (the board's WSL2 wall clock steps back about 2.6 s every 32 s).
- Test first: each behaviour gets a test that fails on the phase branch's head before the change; commit on green only; the 99% statement floor holds.
- CHANGELOG: one line under "Upgrade notes (2.0.0 in progress)" for each B-21A item this plan lands (keep both sides on a conflict). A rule ID written for the first time goes into `docs/evidence-rules.md` and `test/evidence-vocabulary.test.ts` in this plan.
- Where the code can't be built as the draft says, or a signed format or decision would change, stop and report to the CTO. Don't decide.
@src/state/records.ts (:69-77 `toolRefOf`, :79 placeholders, :92-102 `buildCallerEvidence`, :99-100 the silent 16 cut, :140-159, :157-159 `recordBytesOf`, :194-203 `commitDenied`, :215 `mapEvidence`), `src/evidence/profile.ts` (:26-31, :100-109 `withEvidenceProfile`), `src/pipeline/reserve.ts` (:999-1016 the `quota.reserved` record, :902-913 the unreserved path), `src/plans/plan-store.ts` (:711-713, :819-826, :823-826, :926)
Draft §5.3 in full: measurement, the table, "Bounded at their source" (done in 21A-05 and 21A-06), "Escaping at the fields' real bounds", "The fitting order", "Never cut", "The `cut` field", the vectors and the RC tests.
</context>

<tasks>

<task type="auto">
  <name>Task 1: The measurement and the fitting function</name>
  <files>src/state/records.ts, src/evidence/profile.ts, src/contracts.ts, test/support/record-limits.ts, test/evidence-records.test.ts, test/evidence-profile.test.ts</files>
  <read_first>
    - Draft §5.3 "Measured as committed", "The fitting order", "Never cut", "The `cut` field"
    - `recordBytesOf` and the writer's `recordBytes` (`src/journal/file-store.ts:646-648`, :1089-1090): the fitting code must agree with them byte for byte
  </read_first>
  <action>
    1. A single `fitRecord(record, options)` in `records.ts` applies the stamp and the profile itself, measures with `recordBytesOf`, and runs steps 1 to 7 in order, stopping at the first fit, counting the `cut` marker each step adds (`,"cut":["meta"]` is 15 bytes; all four values 44). Which steps apply depends on the record: enforce `authorized` and `held` only steps 1 to 5; a `denied` record and a watch `authorized` record 1 to 7; an admitted plan's record none (refused `record_too_large`).
    2. Add `cut` to `CallerEvidenceRecord` (sorted; open union of `'args' | 'meta' | 'rulesFired' | 'scores'`).
    3. `rulesFired` order: the deciding rule first (the refusing stage's rule, the winning engine's first critical hit, `hold.approvers_incompatible`, `hold.too_many_rules`), then the other critical hits in firing order, then the rest; step 7 keeps the first 4. Past 16 rules the builder keeps the first 16 and sets `cut: ['rulesFired']` (today it cuts without a mark, `records.ts:99-100`); the same mark when an engine's own cap dropped hits (21A-06's `capped`).
    4. A test support module builds legal records at the escaping bounds listed in §5.3 ("Escaping at the fields' real bounds"), so the RC tests and later plans build the vectors the same way.
    - Contracts page (plan check B1): `test/contracts.test.ts` compares every `<!-- contract -->` block of `docs/contracts.md` word for word with `src/contracts.ts`. Wherever this plan adds or changes an exported declaration in `src/contracts.ts`, it updates the matching block of `docs/contracts.md` in the same commit (with its `@since v2.0 (Phase 21)` comment) and runs `npx vitest run test/contracts.test.ts`; `test:coverage` runs the comparison too, so the phase branch stays green. 21A-27b writes the prose and the doc-versus-code test, not these blocks.
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npx vitest run test/evidence-records.test.ts test/evidence-profile.test.ts && npm run typecheck && npm run typecheck:test && npm run build && npm run test:coverage && npm run check:invisible</automated>
  </verify>
  <acceptance_criteria>
    - RC: for each record kind that can reach the limit (enforce `authorized`, `denied`, a `plan` record; watch and `held` get theirs in later plans), records at 16,383, 16,384 and 16,385 bytes as the writer measures them: 16,384 written, 16,385 refused or cut as the table says; fitting stops at the first step that fits; `cut` is exact and its marker counted.
    - Vectors E and D are rebuilt with the real builders without `meta` (it doesn't exist until 21A-23): the measured figures are recorded in the summary and are not compared with the draft's 11,206 and 4,963, which include `meta`; 21A-23 re-asserts them with `meta` (plan check M15).
    - A decisive critical hit fired fifth is kept; 17 rules on a `denied` record cut to 16 with `cut: ['rulesFired']`; an engine's 17 hits capped to 16 marked the same.
    - `npx vitest run test/contracts.test.ts` passes: every declaration this plan added or changed in `src/contracts.ts` is in `docs/contracts.md` word for word (plan check B1).
  </acceptance_criteria>
  <done>One function fits every record by its own fields, and `cut` says what was lost.</done>
</task>

<task type="auto">
  <name>Task 2: Wire the call, denial and plan paths</name>
  <files>src/pipeline/reserve.ts, src/pipeline/stages.ts, src/plans/plan-store.ts, test/evidence-records.test.ts, test/declare-intent.test.ts, test/admission.test.ts</files>
  <read_first>
    - Draft §5.3 "Enforce `authorized` and `held`" and the table rows for plans; `commitDenied` (`records.ts:194-203`)
  </read_first>
  <action>
    1. The enforce `authorized` record (reserved and unreserved paths) is fitted at its decision by steps 1 to 5; still too large it is refused `record_too_large` at its decision (as today, `profile.ts:26-31`) and its `denied` record is written, fitted (its core always fits: vector D).
    2. `commitDenied`'s re-commit without arguments sets `cut: ['args']`.
    3. A refused plan's record and an unused burst's alert are fitted without `args`, with `cut: ['args']` (`plan-store.ts:711-713`, :819-822), and so is the admission refusal's record at :926, written whole today whatever its size. An approved or held plan's record is measured and never cut: `record_too_large` in both modes (:823-826).
    4. The hold admission's own record sizing is 21A-07b's. Leave `src/holds/admit.ts` alone.
    - A `denied` record is fitted by the fitting function (steps 1 to 5, then 6 and 7 as §5.3 says) before its first commit; `commitDenied`'s re-commit without `args` stays only as the fallback when the store refuses the first commit, and it merges `'args'` into any existing `cut`, sorted. Otherwise the reactive path would drop `args` before `meta` and `scores` and break the fitting order (plan check M17).
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npx vitest run test/evidence-records.test.ts test/declare-intent.test.ts test/admission.test.ts && npm run typecheck && npm run typecheck:test && npm run build && npm run test:coverage && npm run check:invisible && npx tsx test/harness/latency-v2.ts --gated --quick</automated>
  </verify>
  <acceptance_criteria>
    - An enforce `raw` call one byte over is refused `record_too_large` with its `args` in no record; one byte under is written whole; an oversized refused plan (an admission refusal included) is still recorded with `cut: ['args']`.
    - No journal file can hold a record over 16,384 bytes produced by these paths (a property test over seeded legal records, 10,000 cases, via `seeded()`).
    - `npx tsx test/harness/latency-v2.ts --gated --quick` exits 0 and the summary records the with-plan and without-plan p50 and p99 against D-18-47's limits (the margins 21A-29 collects for N9; plan check m26).
    - Because this plan changes what is written on the durable path, `npx tsx test/harness/latency-v2.ts --durable --quick` is also run and its figures recorded in the summary (plan check m26).
    - A raw `denied` record one byte over the limit loses `meta` and `scores` first and keeps `args` when that then fits (`cut` `['meta']` or `['scores']`; `meta` only once 21A-23 exists, `scores` here); one that still doesn't fit loses `args` and is written with `cut` containing `'args'`; a store that refuses the first commit reaches the fallback and the record has `cut: ['args']`; an unused burst's alert over the limit is written without `args` and with `cut: ['args']` (plan check M17).
  </acceptance_criteria>
  <done>Calls, denials and plan refusals are fitted exactly, and nothing is cut without a mark.</done>
</task>

</tasks>

<threat_model>
| Threat ID | Category | Component | Disposition | Mitigation |
|---|---|---|---|---|
| T-21A-07a-01 | Repudiation | An audited call runs with its arguments or deciding rule silently cut | mitigate | Enforce keeps args and deciding rules, or the call is refused; `cut` marks every other loss |
| T-21A-07a-02 | Denial of service | A record the writer refuses is a call that can't be refused in evidence | mitigate | A `denied` record's core always fits (vector D) |
</threat_model>

<success_criteria>
§5.3's fitting, `cut` and never-cut rules hold for every record this plan wires, at their exact limits.
</success_criteria>

<output>
After completion, create `.planning/phases/21-response-hook-and-watch-only-mode/21A-07a-SUMMARY.md`: what changed, each decision the plan made (with the draft section it rests on), any deviation (none may change a signed format), the figures measured (record sizes, timings) and the CI results.
</output>
