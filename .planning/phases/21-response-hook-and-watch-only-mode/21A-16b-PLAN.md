---
phase: 21-response-hook-and-watch-only-mode
plan: 16b
type: execute
wave: 3
depends_on: ["21A-02", "21A-10", "21A-16a"]
files_modified:
  - src/holds/hold-store.ts
  - src/plans/plan-store.ts
  - src/journal/switch.ts
  - src/serve.ts
  - src/pipeline/reserve.ts
  - src/pipeline/stages.ts
  - docs/evidence-rules.md
  - test/evidence-vocabulary.test.ts
  - test/holds.test.ts
  - test/switch.test.ts
  - test/declare-intent.test.ts
  - test/multi-copy/legacy.multi.ts
autonomous: true
board_checkpoint: "Stop if ending a `v: 1` item inside a content-key switch can't be done with the closing batches' own parts (the draft: build them under the setting still active there, as the switch already records a closed run's `uncertain` record)."
requirements:
  []
must_haves:
  truths:
    - "After its writer record is committed and before serving, a 21A copy scans `hold/` and `plan/` and, one compare-and-set batch per record: a `v: 1` call hold `pending` or `approved` expires with its `expired` record, its sealed request deleted and a `hold.expired` event, with the rule `hold.legacy`; a `v: 1` plan hold `pending` expires the same way with `plan.legacy`; a `v: 1` plan `pending` or `approved` is closed with a `plan` record (deny, rule `plan.legacy`); holds already `executing` or `uncertain` are left to settle (§4, A-26)"
    - "Every 21A copy runs the pass; the compare-and-set makes each record end once, also with two copies starting at once"
    - "A content-key switch due at that start ends `v: 1` items with the same records inside its closing batches, under the setting still active there; `v: 2` items close as today; no silent `closed`"
    - "A plan the pass missed is refused at use: `plan.legacy`, hint `expired`, in the plan check beside `plan.watch_only`, and in the reconcile's own plan check"
---
<objective>
The legacy pass (§4's "Holds and plans written before 21A are ended at the first 21A start", with its content-key-switch paragraph; A-26; N15; B-21A-29). Journal format 2, the other half of A-26, is 21A-02's.
</objective>

<context>
@.planning/phases/21-response-hook-and-watch-only-mode/21A-CONTRACTS-DRAFT.md (signed 2026-12-16; it binds this plan: where this plan and the draft differ, the draft wins)
@.planning/phases/21-response-hook-and-watch-only-mode/21-CONTEXT.md (the board's answers and decisions)
@.planning/phases/21-response-hook-and-watch-only-mode/21A-PLAN-OUTLINE.md (waves, merge order for shared files, the questions the CTO answered)

**Shell rule.** Begin every command with `. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && `. Commit per task as `type(21A-16b): ...` (type: feat, fix, refactor, test, docs, chore); never `git commit -a`.

**Branch.** `plan/21a-16b-legacy-pass` from `feat/21a-enforce-watch-meta`, in its own worktree. Rebase on the phase branch before merging; merge into it without asking (D-21-01). The phase PR's merge into `main` stops for the board.

**Rules every plan keeps.**
- No new npm dependency. No new environment variable (the draft adds none; any other needs the board).
- No secret-shaped literals in tests, even fake ones: build them at run time (GitHub push protection rejects them).
- Grep every changed file against `~/mcpack-local/private-terms.txt`: `git diff --name-only feat/21a-enforce-watch-meta... | xargs -r grep -n -i -f ~/mcpack-local/private-terms.txt` finds 0 hits.
- Short test timeouts only for tests whose subject is a timeout; every multi-process test gets at least 30 s. Time every interval with `performance.now()`, never `Date.now()` (the board's WSL2 wall clock steps back about 2.6 s every 32 s).
- Test first: each behaviour gets a test that fails on the phase branch's head before the change; commit on green only; the 99% statement floor holds.
- CHANGELOG: one line under "Upgrade notes (2.0.0 in progress)" for each B-21A item this plan lands (keep both sides on a conflict). A rule ID written for the first time goes into `docs/evidence-rules.md` and `test/evidence-vocabulary.test.ts` in this plan.
- Where the code can't be built as the draft says, or a signed format or decision would change, stop and report to the CTO. Don't decide.
@src/holds/hold-store.ts (:1028-1045 `expireParts`, :1176-1191 sweeping an executing hold), `src/plans/plan-store.ts` (:542-560 `check`, :554 `plan.policy_changed`, :114-115, :153-154), `src/journal/switch.ts` (:294 `runCloser`, :296-344 closing batches, :170-180), `src/journal/file-store.ts` (:1676 the writer record after a switch), `src/pipeline/reserve.ts` (:1120-1125 the reconcile's plan check), `src/pipeline/stages.ts` (:720)
Draft §4's two last long bullets (legacy pass; "Inside a content-key switch") and the "Any `v: 1` call hold read after the pass" bullet; the AP legacy tests; `test/support/prior-build.ts` from 21A-02 to produce a `v: 1` journal with a Phase 20 build.
</context>

<tasks>

<task type="auto">
  <name>Task 1: The pass after the writer record</name>
  <files>src/holds/hold-store.ts, src/plans/plan-store.ts, src/serve.ts, docs/evidence-rules.md, test/evidence-vocabulary.test.ts, test/holds.test.ts, test/declare-intent.test.ts</files>
  <read_first>
    - Draft §4's legacy-pass bullet; `expireParts`
  </read_first>
  <action>
    1. A pass run in `startAssembled` after the writer record (§1.5 step 4), before serving, scanning `hold/` and `plan/` (cost recorded in the summary: the draft didn't measure the scan). One compare-and-set batch per record, with the parts the sweep's `expireParts` builds but the rules `hold.legacy` and `plan.legacy` (a `v: 1` plan: a `plan` record, outcome deny, rule `plan.legacy`, its plan ID). Executing and uncertain holds and every final status are left alone.
    2. The plan check (`check`, used by stage 6, the run's re-check and the reconcile's) refuses a `v: 1` plan the pass missed, `plan.legacy`, hint `expired`, as `plan.policy_changed` does (a `denied` record naming the plan).
    3. Add `hold.legacy` and `plan.legacy` to the evidence vocabulary.
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npx vitest run test/holds.test.ts test/declare-intent.test.ts test/evidence-vocabulary.test.ts && npm run typecheck && npm run typecheck:test && npm run build && npm run test:coverage && npm run check:invisible && npm run test:multi</automated>
  </verify>
  <acceptance_criteria>
    - A `v: 1` pending hold expires with `hold.legacy`, its event and record; a `v: 1` plan closes and a plan hold expires with `plan.legacy`; an executing `v: 1` hold is left alone; a `v: 2` hold untouched.
    - Two copies starting at once end each record once (multi-copy, `legacy.multi.ts`, using a Phase 20 build to write the `v: 1` state through `prior-build.ts`).
    - A `v: 1` plan used before the pass: `plan.legacy` with hint `expired`.
    - An `approved` `v: 1` call hold: the pass leaves it, it runs as today when approved and executes under the legacy rules (the draft's 'any `v: 1` call hold read after the pass' bullet); the scan's duration over a journal with 10,000 `hold/` and `plan/` entries is measured and written in the summary (plan check M25).
  </acceptance_criteria>
  <done>No pre-21A hold or plan outlives the first 21A start without a record saying so.</done>
</task>

<task type="auto">
  <name>Task 2: Inside a content-key switch</name>
  <files>src/journal/switch.ts, src/holds/hold-store.ts, src/plans/plan-store.ts, test/switch.test.ts, test/multi-copy/legacy.multi.ts</files>
  <read_first>
    - Draft §4 "Inside a content-key switch"; `runCloser` and how the switch records a closed run's `uncertain` record through the gate's store (20-FIX-1)
  </read_first>
  <action>
    The switch's closing batches (`switch.ts:296-344`) set every pending or approved call hold `closed`, every pending plan hold `expired`, and close every plan, with no evidence record. For each `v: 1` item they now write the legacy pass's own parts (the `expired` record with `hold.legacy` or `plan.legacy` and its `hold.expired` event; the `plan` record with `plan.legacy`), built under the setting still active there. `v: 2` items close as today. The pass after the writer record then finds only what the switch left. Add the second half of the format-2 interplay: a Phase 20 copy resumed after the pass writes nothing after a format-2 batch and no `v: 1` hold or plan exists after the pass (the 21A-02 helper's second scenario).
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npx vitest run test/switch.test.ts && npm run typecheck && npm run typecheck:test && npm run build && npm run test:coverage && npm run check:invisible && npm run test:multi</automated>
  </verify>
  <acceptance_criteria>
    - The first 21A start with a content-key switch ends the same `v: 1` items with the same records inside the switch's closing batches (no silent `closed`), and the journal verifies through the switch.
    - `v: 2` items close as before (existing switch tests unchanged).
    - The paused Phase 20 copy's first write after the pass fails; `mcpack journal verify` passes on the final file.
  </acceptance_criteria>
  <done>A switch can't end a pre-21A item without the record the pass would have written.</done>
</task>

</tasks>

<threat_model>
| Threat ID | Category | Component | Disposition | Mitigation |
|---|---|---|---|---|
| T-21A-16b-01 | Elevation | A pre-21A hold, whose alternates or engine obligations can't be judged, is approved and run | mitigate | Ended at the first 21A start; a `v: 1` plan refused at use |
| T-21A-16b-02 | Repudiation | A switch closes an item with no evidence | mitigate | The closing batches write the pass's own records |
</threat_model>

<success_criteria>
No `v: 1` hold or plan can be approved or used after the first 21A start, and each ends with its record.
</success_criteria>

<output>
After completion, create `.planning/phases/21-response-hook-and-watch-only-mode/21A-16b-SUMMARY.md`: what changed, each decision the plan made (with the draft section it rests on), any deviation (none may change a signed format), the figures measured (record sizes, timings) and the CI results.
</output>

<cto_notes>
- CTO, 2026-12-16 (from 21A-16a's review): `src/events/delivery.ts` still adds a `v: 1` hold's alternates to its subscriber audience whatever the role; 16a made alternates count only under the rule's own role at approval (`alternatesOf`). Align delivery with it here, with a test.
- 16a changed `test/quota-key.test.ts`: its committed pre-rename journal's `v: 1` call hold now ends `rules.other_hold` at its run. Check that this is what the legacy pass leaves, and keep the test's expectation in step.
</cto_notes>
