---
phase: 21-response-hook-and-watch-only-mode
plan: 17b
type: execute
wave: 3
depends_on: ["21A-16a", "21A-17a"]
files_modified:
  - src/pipeline/stages.ts
  - src/pipeline/rolling.ts
  - src/pipeline/reserve.ts
  - src/holds/admit.ts
  - src/state/records.ts
  - src/conformance/contexts.ts
  - test/watch-verdicts.test.ts
  - test/watch-quotas.test.ts
  - test/evidence-records.test.ts
  - test/holds.test.ts
autonomous: true
board_checkpoint: "Stop if watch's quota evaluation would need to read or change a usage window, rolling cap, plan counter or operation record (the board's Q5: not charged, not reserved, in 2.0)."
requirements:
  - REQ-v2-watch-mode
must_haves:
  truths:
    - "Nothing is charged or reserved in watch: no usage window, rolling cap, plan counter or operation record is read for a decision or changed; every cumulative check is evaluated as if the stored usage were zero, so the current call alone can still trip it (§2.5's table: the approval threshold, rolling caps, a plan's limits); `cumulativeSkipped` lists the checks not evaluated (`approval_window`, `rolling_cap`, `plan_usage`), sorted, absent when none applied"
    - "An engine in watch sees `usedInWindow` 0, each `target[].usedInWindow` 0 (the keyed target hashes as in enforce), `plan.used` zeros and `remaining` from the limits alone"
    - "Stage 8 isn't run in watch; its stateless checks give `wouldBe` deny `'hold'`: `hold.no_approver`, `hold.approvers_incompatible`, `hold.too_many_rules`, `hold.request_too_large` (the held-request bound and the principal cap), `hold.facts_unshowable`, and `record_too_large` for a sealed request or a `held` record that can't be fitted, each computed without sealing or storing; otherwise `wouldBe` hold"
    - "`wouldBe` deny `'record'` is predicted only for a call no earlier stage would refuse or hold, and only on the record enforce would write (built from enforce's own fields, none of watch's), by steps 1-5; the watch record is then fitted by steps 1-7 and the call forwarded"
---
<objective>
Watch's quotas and the predictions that need enforce's own records (§2.5; §2.1's rows `rolling_cap`, 8 and `record`; N8; A-23's watch part; WT-verdicts' second half; the vectors W and W-raw).
</objective>

<context>
@.planning/phases/21-response-hook-and-watch-only-mode/21A-CONTRACTS-DRAFT.md (signed 2026-12-16; it binds this plan: where this plan and the draft differ, the draft wins)
@.planning/phases/21-response-hook-and-watch-only-mode/21-CONTEXT.md (the board's answers and decisions)
@.planning/phases/21-response-hook-and-watch-only-mode/21A-PLAN-OUTLINE.md (waves, merge order for shared files, the questions the CTO answered)

**Shell rule.** Begin every command with `. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && `. Commit per task as `type(21A-17b): ...` (type: feat, fix, refactor, test, docs, chore); never `git commit -a`.

**Branch.** `plan/21a-17b-watch-quotas` from `feat/21a-enforce-watch-meta`, in its own worktree. Rebase on the phase branch before merging; merge into it without asking (D-21-01). The phase PR's merge into `main` stops for the board.

**Rules every plan keeps.**
- No new npm dependency. No new environment variable (the draft adds none; any other needs the board).
- No secret-shaped literals in tests, even fake ones: build them at run time (GitHub push protection rejects them).
- Grep every changed file against `~/mcpack-local/private-terms.txt`: `git diff --name-only feat/21a-enforce-watch-meta... | xargs -r grep -n -i -f ~/mcpack-local/private-terms.txt` finds 0 hits.
- Short test timeouts only for tests whose subject is a timeout; every multi-process test gets at least 30 s. Time every interval with `performance.now()`, never `Date.now()` (the board's WSL2 wall clock steps back about 2.6 s every 32 s).
- Test first: each behaviour gets a test that fails on the phase branch's head before the change; commit on green only; the 99% statement floor holds.
- CHANGELOG: one line under "Upgrade notes (2.0.0 in progress)" for each B-21A item this plan lands (keep both sides on a conflict). A rule ID written for the first time goes into `docs/evidence-rules.md` and `test/evidence-vocabulary.test.ts` in this plan.
- Where the code can't be built as the draft says, or a signed format or decision would change, stop and report to the CTO. Don't decide.
@src/pipeline/rolling.ts, `src/pipeline/stages.ts` (:732-734 `quota.rolling_cap`), `src/pipeline/reserve.ts` (:999-1016 `quota.reserved` and the plan naming), `src/holds/admit.ts` (stage 8's stateless checks: factor them into one function that stage 8 and watch share), `src/conformance/contexts.ts` (the context an engine is given)
Draft §2.5 (table and bullets), §2.1 rows `rolling_cap`, 8, `record`, §5.3 "Watch's `'record'` prediction" and the vector rows W and W-raw.
</context>

<tasks>

<task type="auto">
  <name>Task 1: Quotas evaluated alone</name>
  <files>src/pipeline/stages.ts, src/pipeline/rolling.ts, src/pipeline/reserve.ts, src/conformance/contexts.ts, test/watch-quotas.test.ts</files>
  <read_first>
    - Draft §2.5 in full
  </read_first>
  <action>
    In watch, `hold.approvalThreshold` 0 gives `wouldBe` hold (no window to skip); a threshold above 0 trips on `measure > threshold` with `cumulativeSkipped: ['approval_window']`; a rolling cap trips on the measure alone against the cap (`wouldBe` deny `'rolling_cap'`, `cumulativeSkipped: ['rolling_cap']`); a plan's limits (`max_calls`, `max_measure`, those taken from caps) on this call alone with `plan_usage`. The engine's context is built with zeros as the must_have says. No store read or write for usage, windows, counters or operations.
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npx vitest run test/watch-quotas.test.ts && npm run typecheck && npm run typecheck:test && npm run build && npm run test:coverage && npm run check:invisible && npx tsx test/harness/latency-v2.ts --gated --quick</automated>
  </verify>
  <acceptance_criteria>
    - Each row of §2.5's table: the single-call trip and the pass, `cumulativeSkipped` exactly as stated (sorted, absent when none applied); an absent `wouldBe` is never a tested cumulative pass.
    - Over a script of many calls that would exceed a cap cumulatively, none is blocked and the store's usage records are unchanged (a test reads them before and after).
    - The engine's context in watch carries the zeros (a recording engine).
    - `remaining` in an engine's context is computed from the limits alone; and a store spy asserts zero reads of the `usage/`, `rolling/`, plan-counter and `operations/` prefixes during a watch decision, beside the 'unchanged' assertion (plan check m15).
  </acceptance_criteria>
  <done>Watch evaluates what one call can show, and charges nothing.</done>
</task>

<task type="auto">
  <name>Task 2: Stage 8 and the record, predicted</name>
  <files>src/pipeline/stages.ts, src/holds/admit.ts, src/state/records.ts, test/watch-verdicts.test.ts, test/evidence-records.test.ts, test/holds.test.ts</files>
  <read_first>
    - Draft §2.1 row 8 and `record`; §5.3 "Watch's `'record'` prediction"; vector rows W and W-raw
  </read_first>
  <action>
    1. Factor hold admission's checks that need no stored state into a function used by stage 8 and by watch: `hold.no_approver`, `hold.approvers_incompatible` (21A-16a), `hold.too_many_rules` and `hold.request_too_large` (21A-07b), `hold.facts_unshowable`, the sealed request's size and the `held` record's fit (by length, without sealing or storing). The stored hold needs no check here: startup proved it fits (21A-16a). Admission limits and the store aren't evaluated: such a call is `wouldBe` hold.
    2. The `'record'` prediction as the must_have says: only for a call no earlier stage would refuse or hold, built from enforce's own fields (its rule: `quota.reserved` for a rulebook tool, whose record also names the plan; none for a tool without an entry), its arguments as enforce parses them, its `meta` as enforce judges the keys when `meta` exists (21A-23 completes this), the scores, and no watch-only field. The watch record is fitted by steps 1 to 7 with the never-cut fields (`wouldBe`, `cumulativeSkipped`, `toolError`) and `cut` exact.
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npx vitest run test/watch-verdicts.test.ts test/evidence-records.test.ts test/holds.test.ts && npm run typecheck && npm run typecheck:test && npm run build && npm run test:coverage && npm run check:invisible && npx tsx test/harness/latency-v2.ts --gated --quick</automated>
  </verify>
  <acceptance_criteria>
    - WT-verdicts, part 2: each stateless stage-8 check as `wouldBe` deny `'hold'` with its rule; a plain hold `wouldBe` hold; the vectors W (18,557 bytes before fitting; fits, `cut: ['scores']` until `meta` exists, `['meta', 'scores']` after 21A-23) and W-raw (`cut: ['args', 'scores']` here) through the real builders.
    - A watch call one byte over the fit of enforce's own record carries `wouldBe` `'record'`; one whose watch-only fields alone would push it over carries none and is forwarded; `'record'` never after an earlier would-be.
    - A hold the stateless checks pass is never sealed or stored in watch (the store's hold keys are unchanged).
  </acceptance_criteria>
  <done>Watch predicts stage 8 and the record without making either.</done>
</task>

</tasks>

<threat_model>
| Threat ID | Category | Component | Disposition | Mitigation |
|---|---|---|---|---|
| T-21A-17b-01 | Repudiation | A reader takes an absent `wouldBe` as a passed cumulative check | mitigate | `cumulativeSkipped` names every check not evaluated |
| T-21A-17b-02 | Denial of service | Watch seals or stores a hold per call | mitigate | Stage 8 is not run; its checks are computed by length |
</threat_model>

<success_criteria>
§2.5 and §2.1's last rows hold; WT-verdicts is complete but for plans (21A-19).
</success_criteria>

<output>
After completion, create `.planning/phases/21-response-hook-and-watch-only-mode/21A-17b-SUMMARY.md`: what changed, each decision the plan made (with the draft section it rests on), any deviation (none may change a signed format), the figures measured (record sizes, timings) and the CI results.
</output>
