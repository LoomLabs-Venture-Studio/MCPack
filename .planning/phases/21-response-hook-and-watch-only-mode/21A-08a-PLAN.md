---
phase: 21-response-hook-and-watch-only-mode
plan: 08a
type: execute
wave: 2
depends_on: ["21A-04", "21A-05", "21A-07a"]
files_modified:
  - src/evidence/buffer.ts
  - src/pipeline/stages.ts
  - src/pipeline/reserve.ts
  - src/serve.ts
  - src/contracts.ts
  - src/journal/format.ts
  - src/metrics.ts
  - test/d9.test.ts
  - test/no-evidence.test.ts
  - test/metrics.test.ts
  - test/journal-format.test.ts
  - test/multi-copy/d9-faults.multi.ts
  - docs/evidence-rules.md
  - test/evidence-vocabulary.test.ts
  - docs/contracts.md
autonomous: true
board_checkpoint: "None expected. Stop if removing D9's watch branch leaves a caller of the `evidenceIo.watch` seam outside tests, or if a call column answer in section 2.7's table can't be reached from the code."
requirements:
  - REQ-v2-watch-mode
must_haves:
  truths:
    - "D9 refuses in every mode: the buffer's `watch` option, its go-ahead and `gap` writer, the pipeline's unrecorded dispatches, the `evidenceIo.watch` seam, the draining hook's `watch: false`, the `gap` cause `'unrecorded'`, `metrics().evidence.unrecorded` and `d9AlertLine`'s watch wording are deleted (S2, §2.7 'Deleted')"
    - "The buffer's refusal names its cause in its conflict, `evidence_unavailable:<cause>` with cause `buffer`, `disk` or `failed`; a call's `authorized` commit maps it to `evidence.buffer_full`, `journal.disk_low` or `journal.failed`, counted in `refusedD9` (today `quota.store_refused`)"
    - "A call's `authorized` commit answers `journal.failed` for `journal_failed`, `journal.durable_timeout` for `durable_timeout`, `journal.superseded` for `superseded` (the draining check and the fence), and `record_too_large` as today"
    - "A late `authorized` after a timeout means zero deliveries, the `authorized` and `denied` records share one `decisionId`, and no `completed` record follows (§2.7)"
---
<objective>
D9 in both modes at a call's commit (§2.7's first column, S2; B-21A-12's call half, B-21A-17).

The other committers (plans, call holds, runs on approval, decisions) are 21A-08b's. Both plans together are §1.7 part 4 and §2.7's table.
</objective>

<context>
@.planning/phases/21-response-hook-and-watch-only-mode/21A-CONTRACTS-DRAFT.md (signed 2026-12-16; it binds this plan: where this plan and the draft differ, the draft wins)
@.planning/phases/21-response-hook-and-watch-only-mode/21-CONTEXT.md (the board's answers and decisions)
@.planning/phases/21-response-hook-and-watch-only-mode/21A-PLAN-OUTLINE.md (waves, merge order for shared files, the questions the CTO answered)

**Shell rule.** Begin every command with `. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && `. Commit per task as `type(21A-08a): ...` (type: feat, fix, refactor, test, docs, chore); never `git commit -a`.

**Branch.** `plan/21a-08a-d9-calls` from `feat/21a-enforce-watch-meta`, in its own worktree. Rebase on the phase branch before merging; merge into it without asking (D-21-01). The phase PR's merge into `main` stops for the board.

**Rules every plan keeps.**
- No new npm dependency. No new environment variable (the draft adds none; any other needs the board).
- No secret-shaped literals in tests, even fake ones: build them at run time (GitHub push protection rejects them).
- Grep every changed file against `~/mcpack-local/private-terms.txt`: `git diff --name-only feat/21a-enforce-watch-meta... | xargs -r grep -n -i -f ~/mcpack-local/private-terms.txt` finds 0 hits.
- Short test timeouts only for tests whose subject is a timeout; every multi-process test gets at least 30 s. Time every interval with `performance.now()`, never `Date.now()` (the board's WSL2 wall clock steps back about 2.6 s every 32 s).
- Test first: each behaviour gets a test that fails on the phase branch's head before the change; commit on green only; the 99% statement floor holds.
- CHANGELOG: one line under "Upgrade notes (2.0.0 in progress)" for each B-21A item this plan lands (keep both sides on a conflict). A rule ID written for the first time goes into `docs/evidence-rules.md` and `test/evidence-vocabulary.test.ts` in this plan.
- Where the code can't be built as the draft says, or a signed format or decision would change, stop and report to the CTO. Don't decide.
@src/evidence/buffer.ts (:40-44, :108-113, :148-149, :188, :220, :333-358, :375-408, :422-425 `D9_RULES`, :432-434), `src/pipeline/stages.ts` (:641-643, :793, :797), `src/pipeline/reserve.ts` (:452-459 `reserveRefusal`, :902-924 the unreserved path), `src/serve.ts` (:273-274, :615, :782, :1658), `src/contracts.ts` (:447, :452), `src/journal/format.ts` (:97), `src/metrics.ts` (:113)
Draft §2.7 in full (the table's first column, "Deleted", "Authorisation is permission, not dispatch", "One dispatch at most", "A `completed` record").
</context>

<tasks>

<task type="auto">
  <name>Task 1: Delete D9's watch branch</name>
  <files>src/evidence/buffer.ts, src/pipeline/stages.ts, src/serve.ts, src/contracts.ts, src/journal/format.ts, src/metrics.ts, test/no-evidence.test.ts, test/metrics.test.ts, test/journal-format.test.ts</files>
  <read_first>
    - Draft §2.7 "Deleted" with every file:line; `evidenceIo` and its users (`grep -rn "evidenceIo\|unrecorded" src test`)
  </read_first>
  <action>
    Remove exactly the list in the draft's "Deleted" paragraph. `evidence.gapRecords` stays (it also counts a repaired torn tail's `gap` record). A journal that holds a `gap` record with cause `unrecorded` (only the test seam wrote one) no longer opens: it is refused like any record the validator doesn't know, and a test pins that. Change no `docs/contracts.md` text here (21A-27b does).
    - Contracts page (plan check B1): `test/contracts.test.ts` compares every `<!-- contract -->` block of `docs/contracts.md` word for word with `src/contracts.ts`. Wherever this plan adds or changes an exported declaration in `src/contracts.ts`, it updates the matching block of `docs/contracts.md` in the same commit (with its `@since v2.0 (Phase 21)` comment) and runs `npx vitest run test/contracts.test.ts`; `test:coverage` runs the comparison too, so the phase branch stays green. 21A-27b writes the prose and the doc-versus-code test, not these blocks.
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npx vitest run test/no-evidence.test.ts test/metrics.test.ts test/journal-format.test.ts && npm run typecheck && npm run typecheck:test && npm run build && npm run test:coverage && npm run check:invisible && npm run test:multi</automated>
  </verify>
  <acceptance_criteria>
    - `grep -rnE "cause: 'unrecorded'|evidenceIo|evidence\.unrecorded|calls continue unrecorded|#unrecorded|watch:" src/evidence src/pipeline src/serve.ts src/contracts.ts src/journal/format.ts src/metrics.ts` finds nothing; `SwitchReport.unrecorded` and `unrecordedSwitchWarning` (`src/journal/switch.ts`, `src/serve.ts`) stay: they mean something else (a key switch's unrecorded closes). Tests that used the seam are rewritten to assert the refusal instead (plan check M13).
    - A journal with an `unrecorded` gap record is refused at startup (damage text); `metrics().evidence` has no `unrecorded`.
    - `npx vitest run test/contracts.test.ts` passes: every declaration this plan added or changed in `src/contracts.ts` is in `docs/contracts.md` word for word (plan check B1).
  </acceptance_criteria>
  <done>No code path dispatches a gated call without its evidence.</done>
</task>

<task type="auto">
  <name>Task 2: Causes at a call's commit</name>
  <files>src/evidence/buffer.ts, src/pipeline/reserve.ts, src/serve.ts, docs/evidence-rules.md, test/evidence-vocabulary.test.ts, test/d9.test.ts, test/multi-copy/d9-faults.multi.ts</files>
  <read_first>
    - Draft §2.7's table (first column, all five rows) and the two bullets after it
  </read_first>
  <action>
    1. The buffer's refusal carries its cause in the conflict (`evidence_unavailable:buffer|disk|failed` [INTERNAL]); the draining check answers `superseded` (§1.7).
    2. `reserveRefusal` and the unreserved path's commit map every conflict: the three D9 rules for `evidence_unavailable:<cause>` (extend `D9_RULES`), `journal.failed` for `journal_failed`, `journal.durable_timeout` for `durable_timeout`, `journal.superseded` for `superseded`, `record_too_large` as today. Each D9 refusal counts in `refusedD9`.
    3. Record in `docs/evidence-rules.md` and the vocabulary test that these rule IDs now also appear on a refusal at a call's commit (they exist already).
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npx vitest run test/d9.test.ts && npm run typecheck && npm run typecheck:test && npm run build && npm run test:coverage && npm run check:invisible && npm run test:multi && npx tsx test/harness/latency-v2.ts --gated --quick</automated>
  </verify>
  <acceptance_criteria>
    - `d9.test.ts`: the first column of §2.7's table row by row, in both modes' deployments (watch's mode arrives in 21A-09a; here a call through today's path): the rule, `refusedD9`, at most one dispatch (a counting upstream), none without its durable `authorized` record.
    - **A late success:** a timed-out `authorized` batch made to land after the refusal: zero deliveries, one `decisionId` on both records, no `completed`.
    - MODE (fence, caller-visible): the 21A-04 scenarios now assert the caller's answer `journal.superseded`, and the counting upstream sees none of the older copy's calls, including across a compaction.
    - `npm run test:multi` passes (the D9 fault suite included).
    - A `completed` record is never refused by D9: with each D9 cause active, a call already dispatched still writes `completed` and `uncertain`; a journal failure loses it as a crash would (§2.7; plan check m12).
  </acceptance_criteria>
  <done>A call's commit refuses with its cause's rule, and a timed-out authorisation never runs.</done>
</task>

</tasks>

<threat_model>
| Threat ID | Category | Component | Disposition | Mitigation |
|---|---|---|---|---|
| T-21A-08a-01 | Repudiation | A call runs with no durable `authorized` record | mitigate | D9 refuses in every mode; watch's unrecorded branch deleted |
| T-21A-08a-02 | Repudiation | A timed-out `authorized` lands after the refusal and reads as a run | mitigate | Authorisation is permission; `denied` pairs by `decisionId`; documented in 21A-27b |
</threat_model>

<success_criteria>
§2.7's call column holds, the watch branch is gone, and a late authorisation dispatches nothing.
</success_criteria>

<output>
After completion, create `.planning/phases/21-response-hook-and-watch-only-mode/21A-08a-SUMMARY.md`: what changed, each decision the plan made (with the draft section it rests on), any deviation (none may change a signed format), the figures measured (record sizes, timings) and the CI results.
</output>
