---
phase: 21-response-hook-and-watch-only-mode
plan: 06
type: execute
wave: 1
depends_on: ["21A-03"]
files_modified:
  - src/engine/rule-engine.ts
  - src/engine/risk-engine.ts
  - src/pipeline/stages.ts
  - src/holds/admit.ts
  - src/state/records.ts
  - src/serve.ts
  - src/contracts.ts
  - test/risk-engine.test.ts
  - test/pipeline.test.ts
  - test/evidence-records.test.ts
  - test/holds.test.ts
  - test/conformance-engine.test.ts
  - docs/contracts.md
  - src/manifest/fingerprint.ts
autonomous: true
board_checkpoint: "None expected. Stop if an engine's full hit list can't be had without changing `RiskEngine`'s public contract (the draft says it is an internal addition beside the capped Decision)."
requirements:
  []
must_haves:
  truths:
    - "Stage 7 keeps each engine's scores merged by maximum per name, the first 16 names in sorted order, and writes them on `authorized` (a direct call), `held` and a `denied` record refused at stage 7; absent when empty; never on a refusal before stage 7, a run's records or settlement records (§5.2)"
    - "Each engine run gives the pipeline, beside its capped Decision, the distinct IDs of every hit it returned: the built-in engine's before its slice (the threshold comes seventeenth), a configured engine's as `readEngineOutput` read them (§4 'counted before any cap')"
    - "`config.riskEngine.name` and `version` are 1-64 UTF-8 bytes without a lone surrogate, read once at startup and frozen; decisions, records and the fingerprint use the frozen copy (§5.3 'Bounded at their source')"
---
<objective>
Stage 7's outputs: scores in records (§5.2), the full hit lists the hold limits and the per-holder digest need (§4, A-29), and the engine's frozen identity (§5.3). B-21A-23's engine half.

The full lists are internal plumbing: 21A-07b counts the union against 16 with them and 21A-16a digests them. This plan makes them available and tested, and writes the scores; it does not fit records (21A-07a) or limit holds (21A-07b).
</objective>

<context>
@.planning/phases/21-response-hook-and-watch-only-mode/21A-CONTRACTS-DRAFT.md (signed 2026-12-16; it binds this plan: where this plan and the draft differ, the draft wins)
@.planning/phases/21-response-hook-and-watch-only-mode/21-CONTEXT.md (the board's answers and decisions)
@.planning/phases/21-response-hook-and-watch-only-mode/21A-PLAN-OUTLINE.md (waves, merge order for shared files, the questions the CTO answered)

**Shell rule.** Begin every command with `. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && `. Commit per task as `type(21A-06): ...` (type: feat, fix, refactor, test, docs, chore); never `git commit -a`.

**Branch.** `plan/21a-06-stage7-outputs` from `feat/21a-enforce-watch-meta`, in its own worktree. Rebase on the phase branch before merging; merge into it without asking (D-21-01). The phase PR's merge into `main` stops for the board.

**Rules every plan keeps.**
- No new npm dependency. No new environment variable (the draft adds none; any other needs the board).
- No secret-shaped literals in tests, even fake ones: build them at run time (GitHub push protection rejects them).
- Grep every changed file against `~/mcpack-local/private-terms.txt`: `git diff --name-only feat/21a-enforce-watch-meta... | xargs -r grep -n -i -f ~/mcpack-local/private-terms.txt` finds 0 hits.
- Short test timeouts only for tests whose subject is a timeout; every multi-process test gets at least 30 s. Time every interval with `performance.now()`, never `Date.now()` (the board's WSL2 wall clock steps back about 2.6 s every 32 s).
- Test first: each behaviour gets a test that fails on the phase branch's head before the change; commit on green only; the 99% statement floor holds.
- CHANGELOG: one line under "Upgrade notes (2.0.0 in progress)" for each B-21A item this plan lands (keep both sides on a conflict). A rule ID written for the first time goes into `docs/evidence-rules.md` and `test/evidence-vocabulary.test.ts` in this plan.
- Where the code can't be built as the draft says, or a signed format or decision would change, stop and report to the CTO. Don't decide.
@src/pipeline/stages.ts (:743-770 stage 7, :768 keeps rule IDs only, :770 `held ??= decision`), `src/engine/rule-engine.ts` (:76 no scores, :77 the slice to 16, :109 the threshold pushed after the conditions), `src/engine/risk-engine.ts` (:141-151 `idOk`, :215-219 `readEngineOutput`, :222-226 score values, :264-269 the cap, :286 `sanitise` reads name and version again), `src/holds/admit.ts` (:558-572 the `held` record writes `engine` and no `scores`, :570), `src/serve.ts` (:1179-1195 `readRiskEngine`), `src/state/records.ts` (:99-100)
Draft §5.2, §4's "Counted before any cap" paragraph, §5.3 "Bounded at their source".
</context>

<tasks>

<task type="auto">
  <name>Task 1: The engine's identity, frozen, and the full hit lists</name>
  <files>src/serve.ts, src/engine/risk-engine.ts, src/engine/rule-engine.ts, src/manifest/fingerprint.ts, test/risk-engine.test.ts, test/conformance-engine.test.ts</files>
  <read_first>
    - Draft §5.3 "Bounded at their source" and §4 "Counted before any cap"; `readRiskEngine` and every read of `engine.name` or `engine.version` after startup (`grep -rn "\.name\b.*engine\|engine\.version" src`)
  </read_first>
  <action>
    1. `readRiskEngine` checks `name` and `version` are 1-64 UTF-8 bytes without a lone surrogate (a startup error naming the field otherwise) and returns a frozen copy. `sanitise`, the records and the fingerprint use the copy; nothing reads the engine's fields again. (21A-03 left the fingerprint reading the engine as today; switch its input to the frozen copy here.)
    2. `readEngineOutput` and the built-in engine each return, beside the capped Decision, `holdIds`: the sorted, distinct IDs of every hit the engine returned, before any cap, and whether the engine's own cap dropped any (`capped: boolean`). The built-in engine reads its hits before the slice at `rule-engine.ts:77`, the threshold included.
    3. Both are INTERNAL. `RiskEngine`'s public contract and the conformance suite don't change.
    - Contracts page (plan check B1): `test/contracts.test.ts` compares every `<!-- contract -->` block of `docs/contracts.md` word for word with `src/contracts.ts`. Wherever this plan adds or changes an exported declaration in `src/contracts.ts`, it updates the matching block of `docs/contracts.md` in the same commit (with its `@since v2.0 (Phase 21)` comment) and runs `npx vitest run test/contracts.test.ts`; `test:coverage` runs the comparison too, so the phase branch stays green. 21A-27b writes the prose and the doc-versus-code test, not these blocks.
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npx vitest run test/risk-engine.test.ts test/conformance-engine.test.ts && npm run typecheck && npm run typecheck:test && npm run build && npm run test:coverage && npm run check:invisible</automated>
  </verify>
  <acceptance_criteria>
    - A `name` getter that answers differently after startup leaves every record and the fingerprint with the frozen name; a 65-byte name, an empty one and a lone surrogate refuse startup; 64 bytes passes.
    - A rulebook entry with 16 matching `hold.when` conditions and a crossed threshold: `holdIds` has 17 IDs while the Decision's `rulesFired` has 16 and `capped` is true.
    - A configured engine returning 17 hits: `holdIds` has 17, the Decision 16.
    - `npx vitest run test/contracts.test.ts` passes: every declaration this plan added or changed in `src/contracts.ts` is in `docs/contracts.md` word for word (plan check B1).
  </acceptance_criteria>
  <done>Decisions read a frozen identity, and the pipeline can see every hit.</done>
</task>

<task type="auto">
  <name>Task 2: Scores in records</name>
  <files>src/pipeline/stages.ts, src/holds/admit.ts, src/state/records.ts, src/contracts.ts, test/pipeline.test.ts, test/evidence-records.test.ts, test/holds.test.ts</files>
  <read_first>
    - Draft §5.2 and v1 section 3.3 rule 6 (the order of one engine's hits)
  </read_first>
  <action>
    Stage 7 keeps `scores` (merge of the stage-7 engines' scores by maximum per name, the first 16 names in sorted order) beside the rule IDs, and the builders write them on `authorized` (reserved and unreserved paths), `held` (`admit.ts:558-572`) and a `denied` record refused at stage 7. Absent when empty. Values: any finite number, as v1 accepts today. The built-in engine returns none. Keep the hook point for 21B in a comment (the response hook's scores on `completed`). Do not fit or cut here: 21A-07a does.
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npx vitest run test/pipeline.test.ts test/evidence-records.test.ts test/holds.test.ts && npm run typecheck && npm run typecheck:test && npm run build && npm run test:coverage && npm run check:invisible && npx tsx test/harness/latency-v2.ts --gated --quick</automated>
  </verify>
  <acceptance_criteria>
    - Two engines scoring the same name: the record holds the maximum; 17 names: the first 16 in sorted order; none: the field is absent.
    - Scores on `authorized`, `held` and a stage-7 `denied`; none on a refusal before stage 7, a run's `authorized`, `completed`, `uncertain`, `approval`.
    - `npx tsx test/harness/latency-v2.ts --gated --quick` exits 0 and the summary records the with-plan and without-plan p50 and p99 against D-18-47's limits (the margins 21A-29 collects for N9; plan check m26).
    - A refusal at stage 8 or 9 (`hold.too_many_rules`, `record_too_large`) carries no `scores`; only `authorized`, `held` and a `denied` refused at stage 7 do (plan check m28).
  </acceptance_criteria>
  <done>Records say what the engines scored.</done>
</task>

</tasks>

<threat_model>
| Threat ID | Category | Component | Disposition | Mitigation |
|---|---|---|---|---|
| T-21A-06-01 | Tampering | An engine's getter puts a name no check saw into a record or the fingerprint | mitigate | Read once, checked, frozen |
| T-21A-06-02 | Elevation | A hit hidden past an engine's cap lets a changed hold pass FU-13 | mitigate | Full lists are the only input to the union count and the digest (21A-07b, 21A-16a) |
</threat_model>

<success_criteria>
Scores on the three record kinds; the full lists exist and are tested; the engine's identity is frozen.
</success_criteria>

<output>
After completion, create `.planning/phases/21-response-hook-and-watch-only-mode/21A-06-SUMMARY.md`: what changed, each decision the plan made (with the draft section it rests on), any deviation (none may change a signed format), the figures measured (record sizes, timings) and the CI results.
</output>
