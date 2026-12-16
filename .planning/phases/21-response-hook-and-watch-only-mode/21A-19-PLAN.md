---
phase: 21-response-hook-and-watch-only-mode
plan: 19
type: execute
wave: 3
depends_on: ["21A-16a", "21A-17b", "21A-18"]
files_modified:
  - src/plans/plan-store.ts
  - src/plans/declare.ts
  - src/plans/admission.ts
  - src/pipeline/stages.ts
  - src/pipeline/reserve.ts
  - src/approvals/run.ts
  - src/gate.ts
  - src/state/records.ts
  - src/contracts.ts
  - docs/evidence-rules.md
  - test/evidence-vocabulary.test.ts
  - test/declare-intent.test.ts
  - test/watch-plans.test.ts
  - test/admission.test.ts
  - test/plan-hints.test.ts
  - test/multi-copy/compaction.multi.ts
  - docs/contracts.md
  - test/multi-copy/d9-faults.multi.ts
autonomous: true
board_checkpoint: "Stop if watch's plan admission would take enforce's capacity (`admission/deployment`) or simulate enforce's admission (withdrawn), or if a plan a watch copy approved can be used by an enforce copy."
requirements:
  - REQ-v2-watch-mode
must_haves:
  truths:
    - "`declare_intent` in a watch copy creates the plan as enforce would, except that what enforce would hold or deny on risk is approved with `wouldBe`: `'plan_targets'` (deny), `'plan_caps'` (hold), `'plan_engine'` (deny or hold, an engine deny overriding a caps hold); no plan hold is made and no approver is asked (§2.3's table, rows 0-8)"
    - "The loop over every tool's refusing checks runs to the end before anything is recorded as would-be: `plan.sensitive_without_targets` no longer returns at the first failing tool in watch"
    - "Watch's admission (`plan.deployment_limit`, `plan.rate_limit`, `plan.open_limit`, `plan.above_cap_limit`, `plan.pending_hold_limit`) is judged by `admit` against `admission/watch/user/<person digest>` and `admission/watch/deployment`, where a watch plan weighs 1 and holds nothing; a refusal takes a creation-rate token as in enforce; a watch plan record carries `cumulativeSkipped: ['plan_admission']` and `watch: { wouldBe: 'deny' | 'hold' | null }`"
    - "A call in watch with a would-be held plan gets `plan.pending`, one with a would-be denied plan `plan.unknown`, and is forwarded with `wouldBe` deny `'plan'`; plan records written by 21A are `v: 2`"
    - "`plan.watch_only`, enforce mode only: the plan check refuses a plan whose record has `watch`, right after the policy check, hint `expired`; the run's re-check and the reconcile's plan check refuse it the same; a call, a run on approval and a reconcile retry dispatch nothing"
    - "A `plan` record whose engine denied keeps the engine's rule IDs, in both modes (today `plan.engine_deny` drops them)"
---
<objective>
Plans in watch mode (§2.3's table and its last two bullets; A-16; B-21A-18; WT's plans line). The admission's carried counters and key prefix are 21A-18's; the `v: 2` plan layout is 21A-16a's.

One boundary to hold: §2.3's "A call without a usable plan is still forwarded, with `wouldBe` deny `'plan'`" (stage 6's plan checks that need only the call are 21A-17a's; reading a stored would-be disposition is this plan's).
</objective>

<context>
@.planning/phases/21-response-hook-and-watch-only-mode/21A-CONTRACTS-DRAFT.md (signed 2026-12-16; it binds this plan: where this plan and the draft differ, the draft wins)
@.planning/phases/21-response-hook-and-watch-only-mode/21-CONTEXT.md (the board's answers and decisions)
@.planning/phases/21-response-hook-and-watch-only-mode/21A-PLAN-OUTLINE.md (waves, merge order for shared files, the questions the CTO answered)

**Shell rule.** Begin every command with `. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && `. Commit per task as `type(21A-19): ...` (type: feat, fix, refactor, test, docs, chore); never `git commit -a`.

**Branch.** `plan/21a-19-watch-plans` from `feat/21a-enforce-watch-meta`, in its own worktree. Rebase on the phase branch before merging; merge into it without asking (D-21-01). The phase PR's merge into `main` stops for the board.

**Rules every plan keeps.**
- No new npm dependency. No new environment variable (the draft adds none; any other needs the board).
- No secret-shaped literals in tests, even fake ones: build them at run time (GitHub push protection rejects them).
- Grep every changed file against `~/mcpack-local/private-terms.txt`: `git diff --name-only feat/21a-enforce-watch-meta... | xargs -r grep -n -i -f ~/mcpack-local/private-terms.txt` finds 0 hits.
- Short test timeouts only for tests whose subject is a timeout; every multi-process test gets at least 30 s. Time every interval with `performance.now()`, never `Date.now()` (the board's WSL2 wall clock steps back about 2.6 s every 32 s).
- Test first: each behaviour gets a test that fails on the phase branch's head before the change; commit on green only; the 99% statement floor holds.
- CHANGELOG: one line under "Upgrade notes (2.0.0 in progress)" for each B-21A item this plan lands (keep both sides on a conflict). A rule ID written for the first time goes into `docs/evidence-rules.md` and `test/evidence-vocabulary.test.ts` in this plan.
- Where the code can't be built as the draft says, or a signed format or decision would change, stop and report to the CTO. Don't decide.
@src/plans/plan-store.ts (:100 `admission/deployment`, :542-560 `check`, :554 `plan.policy_changed`, :601-628, :651-653, :708-725, :732-738, :745, :750-779, :766, :769-771 drops engine IDs, :896-902, :925, :974-984), `src/plans/declare.ts` (:239 `planDenied`), `src/plans/admission.ts` (:231-272 `admit`), `src/pipeline/stages.ts` (:711-728), `src/pipeline/reserve.ts` (:1120-1125), `src/approvals/run.ts` (:342), `src/gate.ts` (:1264-1267)
Draft §2.3 in full, §2.1's row 6 (plans), §2.9's last bullet (a live enforce plan checked as enforce checks it, its `used` read as zero: here only the plan part).
</context>

<tasks>

<task type="auto">
  <name>Task 1: `declare_intent` in watch</name>
  <files>src/plans/plan-store.ts, src/plans/declare.ts, src/plans/admission.ts, src/gate.ts, src/state/records.ts, src/contracts.ts, test/watch-plans.test.ts, test/declare-intent.test.ts, test/admission.test.ts</files>
  <read_first>
    - Draft §2.3's table row by row and the two bullets after it ("The engine's rule IDs are kept", "Watch's admission records")
  </read_first>
  <action>
    1. Rows 0 to 3 are refusals in both modes (D9 and superseded first, the clock alarm, the request, every tool's refusing checks: `plan.tool_not_visible`, `plan.tool_forbidden`, `plan.no_measure`, `plan.no_target`, `plan.target_shape`, `plan.target_pattern`); in watch the row-3 loop runs over every tool first.
    2. Rows 4 to 6 give the would-be dispositions listed in the must_haves; `plan.approvers_incompatible` (21A-16a) is `wouldBe` deny `'plan_engine'`. The engine's rule IDs are kept on a `plan` record whose engine denied, in both modes (B-21A-18).
    3. Row 7: `admit` over watch's own keys (`admission/watch/user/<person digest>`, `admission/watch/deployment`); both take the prefix 21A-18 added; they never touch enforce's `admission/deployment`. The record carries `cumulativeSkipped: ['plan_admission']` and the stored `watch: { wouldBe }` (v2).
    4. Row 8 is as enforce (21A-07a fits plan records; 21A-08b maps the commit causes).
    - Contracts page (plan check B1): `test/contracts.test.ts` compares every `<!-- contract -->` block of `docs/contracts.md` word for word with `src/contracts.ts`. Wherever this plan adds or changes an exported declaration in `src/contracts.ts`, it updates the matching block of `docs/contracts.md` in the same commit (with its `@since v2.0 (Phase 21)` comment) and runs `npx vitest run test/contracts.test.ts`; `test:coverage` runs the comparison too, so the phase branch stays green. 21A-27b writes the prose and the doc-versus-code test, not these blocks.
    - `declare_intent` in watch asks D9 and supersession first, as in enforce (row 0): each cause gives the same refusal, takes no creation-rate token and is counted in `plans.refusals` (plan check M11). Watch makes no call holds and a watch `decide` answers `watch_mode`, so the call-hold and run-on-approval cells of §2.7's table are not reachable in watch; a test asserts `watch_mode` for them, not D9. Name 21A-08b as an input (row 0 and row 8 come from it); it is already a transitive dependency through 16a.
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npx vitest run test/watch-plans.test.ts test/declare-intent.test.ts test/admission.test.ts && npm run typecheck && npm run typecheck:test && npm run build && npm run test:coverage && npm run check:invisible</automated>
  </verify>
  <acceptance_criteria>
    - WT plans, row by row: a plan enforce would hold (caps) approved with `wouldBe` hold `'plan_caps'`, no hold made, no approver asked; targets deny `'plan_targets'`; an engine deny overriding a caps hold; `plan.approvers_incompatible` `'plan_engine'`; each admission refusal under watch's own limits; a refusal taking a token; two tools where the first fails `plan.sensitive_without_targets` and the second a refusing check: the second's refusal wins.
    - The engine's rule IDs on `plan.engine_deny` in both modes.
    - Watch's admission records follow enforce's through a content-key switch, compaction and reopen (the RC test of 21A-18 repeated for the watch prefix).
    - `npx vitest run test/contracts.test.ts` passes: every declaration this plan added or changed in `src/contracts.ts` is in `docs/contracts.md` word for word (plan check B1).
    - The row-5 rules (`plan.above_cap`, `plan.no_cap`, `plan.no_measure_cap`: `wouldBe` hold `'plan_caps'`) and row-6 cases (`plan.no_approver`, an engine `hold`: `'plan_engine'`) each have a case; the stored plan record is `v: 2` and carries `watch: { wouldBe }` per case and `cumulativeSkipped: ['plan_admission']` (plan check m16).
  </acceptance_criteria>
  <done>A watch plan records what enforce would have done and costs enforce nothing.</done>
</task>

<task type="auto">
  <name>Task 2: Calls with plans in watch, and `plan.watch_only` in enforce</name>
  <files>src/pipeline/stages.ts, src/pipeline/reserve.ts, src/approvals/run.ts, src/plans/plan-store.ts, docs/evidence-rules.md, test/evidence-vocabulary.test.ts, test/watch-plans.test.ts, test/plan-hints.test.ts, test/multi-copy/compaction.multi.ts</files>
  <read_first>
    - Draft §2.3's last two bullets ("The disposition is stored" and "`plan.watch_only`, enforce mode only", G21A-6)
  </read_first>
  <action>
    1. Stage 6 in watch reads `watch.wouldBe` from the plan record: `plan.pending` for a would-be held plan, `plan.unknown` for a would-be denied one (enforce would have no plan), `wouldBe` deny `'plan'`; the call is forwarded.
    2. `check` (`plan-store.ts:542-560`, used by stage 6 and the run's re-check at `run.ts:342`) refuses, in enforce mode only, a plan whose record has `watch`, right after the policy check, `plan.watch_only` with hint `expired`; the reconcile's own plan check (`reserve.ts:1120-1125`) refuses it the same. Add `plan.watch_only` to the vocabulary.
    3. Plans outlive generations and bind only to the policy hash, which the mode doesn't change: that is why the refusal exists.
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npx vitest run test/watch-plans.test.ts test/plan-hints.test.ts && npm run typecheck && npm run typecheck:test && npm run build && npm run test:coverage && npm run check:invisible && npm run test:multi && npx tsx test/harness/latency-v2.ts --gated --quick</automated>
  </verify>
  <acceptance_criteria>
    - `plan.watch_only` dispatches nothing on a direct call, a run on approval and a reconcile retry (a counting upstream: zero deliveries each).
    - A watch plan then an enforce generation: the enforce copy refuses its use with the `expired` hint; the agent's fresh declaration works.
    - WT-verdicts' plan items complete: calls with would-be held and denied plans carry `wouldBe` deny `'plan'` with `plan.pending` and `plan.unknown`.
  </acceptance_criteria>
  <done>No plan a watch copy approved is ever used by an enforcing one.</done>
</task>

</tasks>

<threat_model>
| Threat ID | Category | Component | Disposition | Mitigation |
|---|---|---|---|---|
| T-21A-19-01 | Elevation | An enforce generation accepts a plan no person approved | mitigate | `plan.watch_only` in the plan check, the run's re-check and the reconcile |
| T-21A-19-02 | Denial of service | Watch plans use enforce's admission capacity | mitigate | Separate `admission/watch/` keys |
</threat_model>

<success_criteria>
§2.3 is built with its tests; plan admission in watch bounds what watch stores and says it doesn't predict enforce's.
</success_criteria>

<output>
After completion, create `.planning/phases/21-response-hook-and-watch-only-mode/21A-19-SUMMARY.md`: what changed, each decision the plan made (with the draft section it rests on), any deviation (none may change a signed format), the figures measured (record sizes, timings) and the CI results.
</output>

<cto_notes>
- CTO, 2026-12-16 (from 21A-18's review): 21A-18's admission helpers, compaction and the switch's carried-list measure take the key prefix as an argument and were tested with `admission/watch/user/` at helper, compaction and measure level; watch still writes `admission/user/`. When this plan moves watch to its own prefix, pass it through those helpers (don't copy them), and add one end-to-end test of a watch copy's admission record surviving a content-key switch and compaction.
</cto_notes>
