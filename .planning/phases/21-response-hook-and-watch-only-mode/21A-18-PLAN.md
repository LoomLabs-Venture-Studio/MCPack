---
phase: 21-response-hook-and-watch-only-mode
plan: 18
type: execute
wave: 3
depends_on: ["21A-16b"]
files_modified:
  - src/journal/switch.ts
  - src/journal/compaction.ts
  - src/holds/admit.ts
  - src/plans/plan-store.ts
  - src/plans/admission.ts
  - test/switch.test.ts
  - test/compaction.test.ts
  - test/admission.test.ts
  - test/declare-intent.test.ts
  - test/holds.test.ts
  - test/multi-copy/compaction.multi.ts
autonomous: true
board_checkpoint: "Stop only if the measured frame limit differs from 17,408 bytes; otherwise report the entry maxima (95 `usage/`, 90 `admission/user/`, 94 and 88 with the other key IDs) as measured (plan check m29), or if Phase 19's Q5 (a) would be narrowed. The board withdrew the liveness rule and the 24-hour rate debt: today's carry rule stands."
requirements:
  []
must_haves:
  truths:
    - "Compaction drops an old-key admission record the carried list doesn't name (nothing reads it); `checkBeforeJournal` rebuilds it, and drops nothing from a pre-21A snapshot"
    - "Plan admission counts carried counters, as hold admission does; both take the key prefix (`admission/user/` or `admission/watch/user/`), where today `userAdmissionKeyOf` and `admissionKeyOfPerson` know only `admission/user/`"
    - "Each carried record is pruned at `now` with `pruneUser` before it is merged, every carried plan taken as used, so an expired carried plan is neither counted nor turned into a new unused-burst instant; then `admit()` or `admitCallHold()` judges the merged record"
    - "Every decision that takes a token writes the active record with its own lists and the merged bucket after the token (`rate: { tokens: mergedTokens - 1, at: now }`, `mergedTokens` the fewest of the active and every carried record at `now`): for an admitted plan, an admitted call hold and a token-taking refusal"
    - "A content-key switch whose carried list doesn't fit one journal record (17,408 bytes at the largest sequence number) is refused at startup before its first closing batch, with the fixed text naming the count and the bytes; the switch's own writes are none"
---
<objective>
Admission records across a content-key switch (§2.3's last four bullets and its Tested bullet; A-28 as narrowed in round 4; N23; B-21A-31, B-21A-34). Phase 19's switch and compaction rules change here, with the board's OK in the draft.

Partitioning the carried list, restating `mcpack/carried` past 4 MiB of state and carrying rate debt alone are Phase 22's (STATE.md); don't build them. Rate debt is carried only as it rides on the carried usage and admission entries; a switch with debt and no open plan doesn't carry the debt alone (plan check m29).
</objective>

<context>
@.planning/phases/21-response-hook-and-watch-only-mode/21A-CONTRACTS-DRAFT.md (signed 2026-12-16; it binds this plan: where this plan and the draft differ, the draft wins)
@.planning/phases/21-response-hook-and-watch-only-mode/21-CONTEXT.md (the board's answers and decisions)
@.planning/phases/21-response-hook-and-watch-only-mode/21A-PLAN-OUTLINE.md (waves, merge order for shared files, the questions the CTO answered)

**Shell rule.** Begin every command with `. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && `. Commit per task as `type(21A-18): ...` (type: feat, fix, refactor, test, docs, chore); never `git commit -a`.

**Branch.** `plan/21a-18-admission-switch` from `feat/21a-enforce-watch-meta`, in its own worktree. Rebase on the phase branch before merging; merge into it without asking (D-21-01). The phase PR's merge into `main` stops for the board.

**Rules every plan keeps.**
- No new npm dependency. No new environment variable (the draft adds none; any other needs the board).
- No secret-shaped literals in tests, even fake ones: build them at run time (GitHub push protection rejects them).
- Grep every changed file against `~/mcpack-local/private-terms.txt`: `git diff --name-only feat/21a-enforce-watch-meta... | xargs -r grep -n -i -f ~/mcpack-local/private-terms.txt` finds 0 hits.
- Short test timeouts only for tests whose subject is a timeout; every multi-process test gets at least 30 s. Time every interval with `performance.now()`, never `Date.now()` (the board's WSL2 wall clock steps back about 2.6 s every 32 s).
- Test first: each behaviour gets a test that fails on the phase branch's head before the change; commit on green only; the 99% statement floor holds.
- CHANGELOG: one line under "Upgrade notes (2.0.0 in progress)" for each B-21A item this plan lands (keep both sides on a conflict). A rule ID written for the first time goes into `docs/evidence-rules.md` and `test/evidence-vocabulary.test.ts` in this plan.
- Where the code can't be built as the draft says, or a signed format or decision would change, stop and report to the CTO. Don't decide.
@src/journal/switch.ts (:170-180 `windowLive`, :296-344, :351-363 the `mcpack/carried` record), `src/journal/compaction.ts` (:341-349 restating with the old-key tag, :436-442 `windowSpent`, :512 key order, :814-946 `checkBeforeJournal`), `src/holds/admit.ts` (:276-287 `carriedAdmission`, :296-314 `mergeAdmission`, :334, :340, :443-448), `src/plans/plan-store.ts` (:365-378, :714-722, :896-902, :925), `src/plans/admission.ts` (:77-90, :231-272), `src/journal/chain.ts` (:750-757 `#settleDeferred`, :857, :888), `src/journal/format.ts` (:55 `MAX_FRAME_BYTES`, :632-635)
Draft §2.3's four bullets after the table; `test/support/prior-build.ts` (21A-02) for a Phase 20 snapshot.
</context>

<tasks>

<task type="auto">
  <name>Task 1: Compaction drops, admission counts carried, balances merge</name>
  <files>src/journal/compaction.ts, src/holds/admit.ts, src/plans/plan-store.ts, src/plans/admission.ts, test/compaction.test.ts, test/admission.test.ts, test/declare-intent.test.ts, test/holds.test.ts</files>
  <read_first>
    - Draft §2.3's bullets "Admission records across a content-key switch" (and its sub-bullets 1 to 3 and "The merged balance")
  </read_first>
  <action>
    1. `compaction.ts`: drop an old-key admission record the carried list doesn't name (`carriedAdmission`); the rule reads only the state and the snapshot's active setting so `checkBeforeJournal` rebuilds it, and finds nothing to drop in a pre-21A snapshot.
    2. Both admissions take a key prefix and merge carried counters (`mergeAdmission`); each carried record is pruned at `now` with `pruneUser` before the merge (every carried plan used).
    3. Every decision that takes a token writes the merged bucket after the token, in the same compare-and-set batch: for a plan, a call hold and a refusal that takes a token; the carried lists stay in their old-key records, read only, until they end. Plans and holds share the person's record, so one balance serves both.
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npx vitest run test/compaction.test.ts test/admission.test.ts test/declare-intent.test.ts test/holds.test.ts && npm run typecheck && npm run typecheck:test && npm run build && npm run test:coverage && npm run check:invisible && npm run test:multi</automated>
  </verify>
  <acceptance_criteria>
    - RC: a refused declaration, then a switch, compaction and reopen: the uncarried record dropped, the journal verifying; the same for a watch record (`admission/watch/user/`); a carried record with expired plans and holds and one recent above-cap instant: the next declaration is judged without them; burst 2, no refill, one token left under the old key: one admission after the switch, not two, for a call hold, a plan and a token-taking refusal, the merged balance written.
    - `checkBeforeJournal` passes on a 21A snapshot that dropped an uncarried record, on a Phase 20 build's snapshot (via the prior build), after two compactions by different copies, and after a restart under other admission limits.
  </acceptance_criteria>
  <done>A person's open plans and rate debt survive a key switch, and one balance serves plans and holds.</done>
</task>

<task type="auto">
  <name>Task 2: The switch measures its carried list first</name>
  <files>src/journal/switch.ts, test/switch.test.ts, test/multi-copy/compaction.multi.ts</files>
  <read_first>
    - Draft §2.3's bullet "A switch whose carried list doesn't fit one record is refused at startup" in full, including its known limit (the snapshot's 4 MiB, Phase 22)
  </read_first>
  <action>
    Before its first closing batch, the switch encodes its carried list as the writer would at the largest sequence number (`format.ts:632-635` throws above `MAX_FRAME_BYTES`, today at every start after the closing batches have closed the old key's holds and plans). If it doesn't fit, startup stops before the switch writes anything (recovery at the same start may already have repaired a torn tail, as at any start) with: `MCPack: the content-key switch would carry <n> items made under the current key, more than one journal record holds (<bytes> bytes; the limit is 17,408). The switch changed nothing. Keep the current content key; a later release lifts this limit. See docs/journal.md ("Switching keys or the hash method").` The advice is to keep the key, not to wait: an inactive person's lists aren't pruned, so the count may never fall.
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npx vitest run test/switch.test.ts && npm run typecheck && npm run typecheck:test && npm run build && npm run test:coverage && npm run check:invisible && npm run test:multi</automated>
  </verify>
  <acceptance_criteria>
    - A list of 17,409 bytes refused with the text before any closing batch (the file's bytes unchanged apart from recovery's); one of 17,408 switching; the measured maxima (95 `usage/` entries, 90 `admission/user/`, with key IDs `c1` and `p1`) reproduced and reported.
    - A switch with a small list is unchanged (existing switch tests pass).
  </acceptance_criteria>
  <done>A switch that can't carry its list stops before it closes anything.</done>
</task>

</tasks>

<threat_model>
| Threat ID | Category | Component | Disposition | Mitigation |
|---|---|---|---|---|
| T-21A-18-01 | Elevation | Open plans and rate debt vanish at a key switch, so a person is admitted past a limit | mitigate | Carried counters counted, the merged balance written |
| T-21A-18-02 | Denial of service | A switch fails at every start after closing holds and plans | mitigate | Measured first; refused at startup with nothing closed |
</threat_model>

<success_criteria>
A-28 as the board narrowed it is built, with the draft's RC tests.
</success_criteria>

<output>
After completion, create `.planning/phases/21-response-hook-and-watch-only-mode/21A-18-SUMMARY.md`: what changed, each decision the plan made (with the draft section it rests on), any deviation (none may change a signed format), the figures measured (record sizes, timings) and the CI results.
</output>
