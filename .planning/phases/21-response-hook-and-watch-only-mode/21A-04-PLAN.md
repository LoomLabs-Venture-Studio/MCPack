---
phase: 21-response-hook-and-watch-only-mode
plan: 04
type: execute
wave: 1
depends_on: ["21A-02"]
files_modified:
  - src/journal/file-store.ts
  - src/journal/writer.ts
  - src/journal/compaction.ts
  - src/evidence/buffer.ts
  - src/serve.ts
  - test/file-store.test.ts
  - test/journal-io.test.ts
  - test/d9.test.ts
  - test/multi-copy/generations.multi.ts
  - test/multi-copy/fence.multi.ts
  - test/catch-up.test.ts
autonomous: true
board_checkpoint: "Stop if the fence needs a change to what any journal record says (the draft changes none), or if a batch class not listed in section 1.7 part 3 turns out to need fencing."
requirements:
  []
must_haves:
  truths:
    - "A copy is superseded by a newer generation's writer record in either form: a `writer` record or the `mcpack/writers` record a compaction writes in its place; checked after every catch-up, the unlocked one and the writer's under the lock (§1.7 part 1)"
    - "Once superseded under the lock, every queued batch `isFencedBatch` says is fenced fails with the conflict `superseded`; `completed`, `uncertain`, refusal evidence and gate records are still written (part 2)"
    - "`isFencedBatch` fences: ordinary batches; batches that write state with an `approval` or `dead_letter` record; and batches that write state with a `plan` record whose outcome is `deny` (a token-taking plan refusal). A refusal that only writes evidence is not fenced (part 3, A-9 R3 and R5)"
    - "No call an older generation authorises is ordered after the newer generation's writer record, in either form"
---
<objective>
The generation fence: supersession across a compaction, queued ordinary batches refused under the lock, and approver decisions, dead-letter actions and token-taking plan refusals fenced (§1.7 parts 1 to 3; A-9 with R2, R3 and R5; N12; B-21A-20, B-21A-37).

This plan builds the fence at the store and the buffer: the conflict, the classifier and the supersession. What each committer answers the caller (`journal.superseded`, `journal_unavailable`) is part 4 of §1.7, built with the committers in 21A-08a and 21A-08b; the store-level tests here are the ones they extend.
</objective>

<context>
@.planning/phases/21-response-hook-and-watch-only-mode/21A-CONTRACTS-DRAFT.md (signed 2026-12-16; it binds this plan: where this plan and the draft differ, the draft wins)
@.planning/phases/21-response-hook-and-watch-only-mode/21-CONTEXT.md (the board's answers and decisions)
@.planning/phases/21-response-hook-and-watch-only-mode/21A-PLAN-OUTLINE.md (waves, merge order for shared files, the questions the CTO answered)

**Shell rule.** Begin every command with `. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && `. Commit per task as `type(21A-04): ...` (type: feat, fix, refactor, test, docs, chore); never `git commit -a`.

**Branch.** `plan/21a-04-generation-fence` from `feat/21a-enforce-watch-meta`, in its own worktree. Rebase on the phase branch before merging; merge into it without asking (D-21-01). The phase PR's merge into `main` stops for the board.

**Rules every plan keeps.**
- No new npm dependency. No new environment variable (the draft adds none; any other needs the board).
- No secret-shaped literals in tests, even fake ones: build them at run time (GitHub push protection rejects them).
- Grep every changed file against `~/mcpack-local/private-terms.txt`: `git diff --name-only feat/21a-enforce-watch-meta... | xargs -r grep -n -i -f ~/mcpack-local/private-terms.txt` finds 0 hits.
- Short test timeouts only for tests whose subject is a timeout; every multi-process test gets at least 30 s. Time every interval with `performance.now()`, never `Date.now()` (the board's WSL2 wall clock steps back about 2.6 s every 32 s).
- Test first: each behaviour gets a test that fails on the phase branch's head before the change; commit on green only; the 99% statement floor holds.
- CHANGELOG: one line under "Upgrade notes (2.0.0 in progress)" for each B-21A item this plan lands (keep both sides on a conflict). A rule ID written for the first time goes into `docs/evidence-rules.md` and `test/evidence-vocabulary.test.ts` in this plan.
- Where the code can't be built as the draft says, or a signed format or decision would change, stop and report to the CTO. Don't decide.
@src/journal/file-store.ts (:1276-1286 `noteWriterRecord`, :1307, :937-939 `writers.restated`, :1413-1448 `beforeWrite`, :1590 the startup check, :1593 `sameGenerationRefusal`), `src/journal/compaction.ts` (:175 `WRITERS_KEY`, :269-314 `WritersTally`, :536), `src/journal/writer.ts` (:528-535 the queue is taken after catch-up, :589-592 `notAfter`), `src/evidence/buffer.ts` (:116-133 `isOrdinaryBatch`), `src/serve.ts` (:1656-1658 the draining check, :1740-1765 `startDrain`, :1751 exit 75)
Draft §1.7 "The generation fence", parts 1 to 3, in full, and §1.11 MODE (fence items).
</context>

<tasks>

<task type="auto">
  <name>Task 1: Supersession on either form of a writer record</name>
  <files>src/journal/file-store.ts, src/journal/compaction.ts, test/file-store.test.ts, test/multi-copy/generations.multi.ts</files>
  <read_first>
    - Draft §1.7 part 1; `WritersTally` and how catch-up applies `writers.restated`
  </read_first>
  <action>
    After every catch-up (the unlocked one a read makes, and the writer's under the lock in `beforeWrite`), compare the tally's highest generation (`writers.generation`, the value the startup check reads) with this copy's; a higher one supersedes it through the existing `supersededBy` and `onSuperseded` path, whichever record raised it. Today only a `writer` record calls `noteWriterRecord`; a restated `mcpack/writers` supersedes nothing.
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npx vitest run test/file-store.test.ts && npm run typecheck && npm run typecheck:test && npm run build && npm run test:coverage && npm run check:invisible && npm run test:multi</automated>
  </verify>
  <acceptance_criteria>
    - Test (fails before): a copy paused while a higher-generation copy starts and the journal compacts (its `writer` records replaced by `mcpack/writers`), resumed: it learns of the newer generation at its next catch-up, `onSuperseded` fires once, and it drains.
    - The ordinary case (a `writer` record) still supersedes as before; two copies of one generation are untouched (the fingerprint check, not the fence).
    - Supersession is detected through the unlocked read catch-up and, separately, through the writer's catch-up under the lock (`beforeWrite`), each for a `writer` record and for `mcpack/writers`; the draining check's answer becomes `superseded` and `test/catch-up.test.ts` (which asserts today's `EVIDENCE_UNAVAILABLE` at about line 1189) is updated in this plan (plan check m11).
  </acceptance_criteria>
  <done>A paused copy can't keep authorising past a compaction.</done>
</task>

<task type="auto">
  <name>Task 2: The fence under the lock and `isFencedBatch`</name>
  <files>src/journal/writer.ts, src/evidence/buffer.ts, src/serve.ts, test/d9.test.ts, test/journal-io.test.ts, test/multi-copy/fence.multi.ts</files>
  <read_first>
    - Draft §1.7 parts 2 and 3 (including the round 5 paragraph on token-taking plan refusals and what the caller is answered)
    - `isOrdinaryBatch` and every caller (`grep -rn isOrdinaryBatch src`)
  </read_first>
  <action>
    1. Add `isFencedBatch(batch)` [INTERNAL] beside `isOrdinaryBatch`: true when the batch is ordinary; or it writes state (any `put` outside `evidence/` and `outbox/`) together with an `approval` or a `dead_letter` record, whatever the outcome; or it writes state together with a `plan` record whose outcome is `deny` (the creation-rate token's admission record beside the refusal, `src/plans/plan-store.ts:708-720`). A refusal that only writes evidence (`{ put: {} }` with the record) is not fenced; neither is the sweep's expiry.
    2. The draining check in `serve.ts` (:1658) and the writer's fence use `isFencedBatch`. The classification is judged when the batch is queued. Once the catch-up under the lock has superseded the copy, every queued fenced batch fails with the conflict `superseded` (as an expired one fails with `notAfter`, `writer.ts:589-592`). The draining check answers `superseded`, not `EVIDENCE_UNAVAILABLE`.
    3. Leave D9's own use of `isOrdinaryBatch` alone.
    - Until 21A-08b maps the fence for the approver column, a draining copy's fenced decision may surface as the store's old exception on the phase branch; that interim state is accepted, and 08b finishes it (plan check m11). The caller-visible half of the token-taking plan refusal (the fixed `planDenied` text with its decision ID, still counted in `plans.refusals`) is asserted in 21A-08b.
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npx vitest run test/d9.test.ts test/journal-io.test.ts && npm run typecheck && npm run typecheck:test && npm run build && npm run test:coverage && npm run check:invisible && npm run test:multi</automated>
  </verify>
  <acceptance_criteria>
    - Store-level tests, each failing before (the caller-visible answers are 21A-08a and 21A-08b's): an older copy's `authorized` batch queued before it learned of the newer generation fails `superseded` and nothing of it is in the file after the newer writer record, in both forms of the writer record; the same across a compaction (MODE).
    - An approver's denial of a call hold and of a plan hold, queued before supersession, fails `superseded`: the hold stays pending and its sealed request is kept; the same through `mcpack/writers`; a refused decision's evidence-only record is still written.
    - A queued plan refusal that takes a token (burst 20, 60 a minute, the bucket emptied 20 seconds earlier, so the old copy queues its refusal with 19 tokens; a newer generation's writer record, refill 0, lands first): refused `superseded`; the person's admission record and bucket unchanged (0 tokens, the same version); a refusal that takes no token is still written.
    - `completed`, `uncertain`, gate records and the sweep's `expired` records are still written by a superseded copy.
    - A state-writing batch carrying a `dead_letter` record is fenced, a refused action's evidence-only `dead_letter` record is not, an `approval` with outcome `allow` that writes state is fenced, and the sweep's `expired` batch is not (plan check m11).
  </acceptance_criteria>
  <done>No ordinary batch, approver decision or token-taking refusal lands after a newer generation's writer record.</done>
</task>

</tasks>

<threat_model>
| Threat ID | Category | Component | Disposition | Mitigation |
|---|---|---|---|---|
| T-21A-04-01 | Elevation | A copy of the old mode keeps authorising calls after a change of mode | mitigate | Supersession in both record forms; queued ordinary batches refused under the lock |
| T-21A-04-02 | Elevation | An approver the new generation removed closes a hold through a queued denial | mitigate | State-writing approval and dead-letter batches fenced, a denial included |
| T-21A-04-03 | Tampering | A queued refusal spends tokens by the old rules | mitigate | Token-taking plan refusals fenced (R5) |
</threat_model>

<success_criteria>
§1.7 parts 1 to 3 hold at the store and the buffer; part 4 is 21A-08a and 21A-08b's.
</success_criteria>

<output>
After completion, create `.planning/phases/21-response-hook-and-watch-only-mode/21A-04-SUMMARY.md`: what changed, each decision the plan made (with the draft section it rests on), any deviation (none may change a signed format), the figures measured (record sizes, timings) and the CI results.
</output>
