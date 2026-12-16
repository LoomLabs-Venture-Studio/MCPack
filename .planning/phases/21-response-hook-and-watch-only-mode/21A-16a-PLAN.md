---
phase: 21-response-hook-and-watch-only-mode
plan: 16a
type: execute
wave: 3
depends_on: ["21A-07b", "21A-08b"]
files_modified:
  - src/pipeline/stages.ts
  - src/holds/admit.ts
  - src/holds/hold-store.ts
  - src/approvals/queue.ts
  - src/approvals/rule-ar.ts
  - src/approvals/run.ts
  - src/plans/plan-store.ts
  - src/journal/compaction.ts
  - src/serve.ts
  - docs/evidence-rules.md
  - test/evidence-vocabulary.test.ts
  - test/holds.test.ts
  - test/run-on-approval.test.ts
  - test/approval.test.ts
  - test/declare-intent.test.ts
  - test/compaction.test.ts
autonomous: true
board_checkpoint: "Stop if the stored hold at its largest (HS) doesn't fit with 4 alternates as the draft measured (16,384 bytes), or if a v1 record can't be read after the version bump."
requirements:
  []
must_haves:
  truths:
    - "Each holding engine's role is its `hold.approverRole`, else the tool rule's; two holders whose roles differ are refused `hold.approvers_incompatible` (a `denied` record: that rule first, then every engine's hits in firing order; the content hash as `argHash`); the same role from every holder gives one hold and one approval; a holder with no role where the rule names none is refused `hold.no_approver` for every holder, not only the first (§4)"
    - "The `held` record's `rulesFired` is the union of every holder's rule IDs in firing order without repeats; the stored hold keeps `holdRulesDigest` (one member per engine that ran, `null` when it ran and didn't hold, an array of the sorted distinct IDs of its full list when it held, `[]` for a hold with no hits) instead of the IDs; call holds, plan holds and plans written by 21A are `v: 2`"
    - "At the run's re-check (FU-13) on every engine's fresh output and full list: differing holder roles end the hold `rules.other_hold`; a union over 16 ends it before anything is compared; otherwise the fresh digest, made the same way in the method the stored digest names, must equal `holdRulesDigest` and the role the stored one; nothing runs on `rules.other_hold`; nothing holding at the run means it runs"
    - "A rule's `alsoApprovedBy` is stored and honoured only when the hold's role is the rule's own `hold.approverRole`; a `v: 1` hold read later grants its rule's alternates only under the rule's own role"
    - "A plan the caps hold and the engine holds naming role X is held once only when the caps' approver roles are exactly `[X]`; otherwise refused `plan.approvers_incompatible` with the engine's rule IDs kept; an engine hold naming no role defers to the caps' roles"
    - "Each held tool's largest stored hold (`worstHold` with 21A's fields) is checked at startup: over 16,384 bytes refuses startup with the fixed text; 4 worst-escaped alternates fit and 5 refuse (HS)"
---
<objective>
Two sources holding for different approver roles (§4 except the legacy pass; A-21; N6; hold limit 4 of §5.3, A-29; B-21A-11, B-21A-28's stored-hold part). Multi-step approvals are 2.1's.

**Moved here from the suggested skeleton's wave 1:** the startup proof of the stored hold (limit 4). The vector HS is measured on the `v: 2` layout this plan introduces, so it can't be built before it.
</objective>

<context>
@.planning/phases/21-response-hook-and-watch-only-mode/21A-CONTRACTS-DRAFT.md (signed 2026-12-16; it binds this plan: where this plan and the draft differ, the draft wins)
@.planning/phases/21-response-hook-and-watch-only-mode/21-CONTEXT.md (the board's answers and decisions)
@.planning/phases/21-response-hook-and-watch-only-mode/21A-PLAN-OUTLINE.md (waves, merge order for shared files, the questions the CTO answered)

**Shell rule.** Begin every command with `. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && `. Commit per task as `type(21A-16a): ...` (type: feat, fix, refactor, test, docs, chore); never `git commit -a`.

**Branch.** `plan/21a-16a-two-holders` from `feat/21a-enforce-watch-meta`, in its own worktree. Rebase on the phase branch before merging; merge into it without asking (D-21-01). The phase PR's merge into `main` stops for the board.

**Rules every plan keeps.**
- No new npm dependency. No new environment variable (the draft adds none; any other needs the board).
- No secret-shaped literals in tests, even fake ones: build them at run time (GitHub push protection rejects them).
- Grep every changed file against `~/mcpack-local/private-terms.txt`: `git diff --name-only feat/21a-enforce-watch-meta... | xargs -r grep -n -i -f ~/mcpack-local/private-terms.txt` finds 0 hits.
- Short test timeouts only for tests whose subject is a timeout; every multi-process test gets at least 30 s. Time every interval with `performance.now()`, never `Date.now()` (the board's WSL2 wall clock steps back about 2.6 s every 32 s).
- Test first: each behaviour gets a test that fails on the phase branch's head before the change; commit on green only; the 99% statement floor holds.
- CHANGELOG: one line under "Upgrade notes (2.0.0 in progress)" for each B-21A item this plan lands (keep both sides on a conflict). A rule ID written for the first time goes into `docs/evidence-rules.md` and `test/evidence-vocabulary.test.ts` in this plan.
- Where the code can't be built as the draft says, or a signed format or decision would change, stop and report to the CTO. Don't decide.
@src/pipeline/stages.ts (:743-770, :770 `held ??= decision`), `src/holds/admit.ts` (:395-397, :412-423 `holdRules`, :512 alternates, :237-262 `worstHold`), `src/holds/hold-store.ts` (:288-289 `CallHoldRecord`, :187-200 `callerKeys`), `src/approvals/queue.ts` (:257-264 roles, :261), `src/approvals/rule-ar.ts` (:18-22), `src/approvals/run.ts` (:362-394, :386-393 FU-13), `src/plans/plan-store.ts` (:114-115, :153-154, :651-653, :772-778), `src/rulebook/validate.ts` (:582-584 IDs unique per tool only), `src/journal/compaction.ts` (:338 `statementDigest` tagging)
Draft §4 (every bullet but "Holds and plans written before 21A are ended" and "Journal format 2", which are 21A-16b and 21A-02), the AP test list, §5.3 limit 4, vector HS.
</context>

<tasks>

<task type="auto">
  <name>Task 1: Holders, roles, the digest, `v: 2`</name>
  <files>src/pipeline/stages.ts, src/holds/admit.ts, src/holds/hold-store.ts, src/approvals/queue.ts, src/approvals/rule-ar.ts, src/journal/compaction.ts, test/holds.test.ts, test/approval.test.ts, test/compaction.test.ts</files>
  <read_first>
    - Draft §4's first six bullets; the paragraph "Each holder's rules, compared on their own"
  </read_first>
  <action>
    1. Stage 7 keeps every holder (its role and full list, 21A-06's), not the first only. Hold admission compares roles, refuses as the must_haves say, writes the union on `held`, stores `holdRulesDigest` in the active hash method and `v: 2` (a `v: 1` record still reads). Compaction tags the digest as it tags `statementDigest` so a later change of hash method reads it by the method it names. The count and `cut` marks use the full lists (21A-07b's `hold.too_many_rules`).
    2. Alternates: store `alsoApprovedBy` only when the hold's role is the rule's own `hold.approverRole`; rule AR's roles (`queue.ts:257-264`) include `alsoApprovedBy` only then, also for a `v: 1` hold (which can't say how many engines held it).
    3. `hold.approvers_incompatible` goes into `docs/evidence-rules.md` and the vocabulary test.
    - `plan.approvers_incompatible` and `rules.other_hold` are new rule IDs: both go into `docs/evidence-rules.md` and `test/evidence-vocabulary.test.ts` in this plan (add `docs/evidence-rules.md` and `test/evidence-vocabulary.test.ts` to this task's files) (plan check M26). Size (plan check m1): 9 source files; Task 1 (holders, roles, digest) and Task 2 (run re-check, plans, startup proof) each end green and may land as two merges.
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npx vitest run test/holds.test.ts test/approval.test.ts test/compaction.test.ts test/evidence-vocabulary.test.ts && npm run typecheck && npm run typecheck:test && npm run build && npm run test:coverage && npm run check:invisible && npm run test:multi && npx tsx test/harness/latency-v2.ts --gated --quick</automated>
  </verify>
  <acceptance_criteria>
    - AP: same role (held, `rulesFired` the union, one approval runs it); different roles (refused, the record's rules and `argHash`); no role anywhere (`hold.no_approver`, any holder); an engine-chosen role refusing the rule's alternate, the rule's own role accepting it; a `v: 1` hold's alternates refused for an engine's role; a single engine's path as today; the digest of an engine that didn't hold is `null`, a hold with no hits `[]`.
    - A compaction after a change of hash method reads `holdRulesDigest` by its method (compaction test).
    - AP, the v1 cases: an executing or uncertain `v: 1` hold is not shown to an alternate approver; a `v: 1` run that the re-check finds held by another rule ends `rules.other_hold`; an `approved` `v: 1` hold is left to run as today (plan check M26).
    - Vectors H2 and H5 with the holders split between two engines are asserted here, through the real admission (plan check M26).
  </acceptance_criteria>
  <done>A hold keeps who held it and why, compared per holder.</done>
</task>

<task type="auto">
  <name>Task 2: FU-13 at the run, plans, and the startup proof</name>
  <files>src/approvals/run.ts, src/plans/plan-store.ts, src/serve.ts, src/holds/hold-store.ts, docs/evidence-rules.md, test/evidence-vocabulary.test.ts, test/run-on-approval.test.ts, test/declare-intent.test.ts, test/holds.test.ts</files>
  <read_first>
    - Draft §4 "At the re-check" and "Plans" bullets; §5.3 limit 4 and the HS row; `worstHold`'s fields
  </read_first>
  <action>
    1. The re-check (`run.ts:362-394`) takes every engine's fresh output and full list and applies the must_have: differing roles; union over 16 before anything is compared; the digest compare in the stored method; the stored role. Nothing holding relaxes (it runs, as today).
    2. Plans: `v: 2` plan, plan hold and plan record; the engine's hold counted beside the caps' (today `!held` drops it, `plan-store.ts:772-778`); `plan.approvers_incompatible` with the engine's rule IDs kept. The caps' own roles across several tools (`:651-653`) are unchanged.
    3. Startup proof: for every tool whose rule can hold (a `hold` in its rule; every tool when a risk engine is configured) compute `worstHold` with 21A's stored fields (the tool's name; the longest configured role's JSON as `callerRole`, `approverRole` and `decided.approverRole`; the rule's alternates; `facts` at 1,024 bytes; the principal-derived fields at the identity limits: `client`, nine `alone` and eight hop digests with `subjectOnly`, a 289-byte tenant; eight executions); over 16,384 refuses startup: `MCPack: config.rulebook.tools["<tool>"]: a hold of this tool might not fit the journal's record limit (<n> bytes at its largest); shorten its role names or list fewer alsoApprovedBy roles.` At admission `worstHold` then never refuses; keep it as a guard (21A-07b's step 6).
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npx vitest run test/run-on-approval.test.ts test/declare-intent.test.ts && npm run typecheck && npm run typecheck:test && npm run build && npm run test:coverage && npm run check:invisible && npx tsx test/harness/latency-v2.ts --gated --quick && npm run example:e2e</automated>
  </verify>
  <acceptance_criteria>
    - After approval: the second engine's role changed, or its rules (`rules.other_hold`, nothing runs); the colliding IDs (the rulebook holds on `A`; the engine's reasons change from `B` to `A` and `B`: `rules.other_hold`); an engine that allowed at admission and holds at the run; the second engine moving from allow to a same-role hold with no hits; 16 matching `hold.when` conditions held and then the threshold crossed at the run (17 distinct IDs: `rules.other_hold`); the configured engine removed; nothing holding at the run (it runs).
    - A union of 17 refused `hold.too_many_rules`, 16 held; a configured engine returning 17 hits at admission refused though its capped output had 16.
    - A plan held by caps for R and by the engine for X (refused), or R (held once); no caps hold and an engine hold: today's rule.
    - HS: a tool with 4 worst-escaped alternates starts (16,384 written); 5 refuses startup with the text; vector HS rebuilt through `worstHold` and the real sealing.
    - The example passes (`npm run example:e2e`).
    - Vectors H2 and H5 with the rules split any way between two holders (§5.3 RC) are rebuilt through the real admission; 07b owns the single-holder case of 'a configured engine returning 17 hits is refused though its capped output had 16', this plan the cross-holder case (plan check n2).
  </acceptance_criteria>
  <done>No change in who holds a call goes unseen between admission and the run.</done>
</task>

</tasks>

<threat_model>
| Threat ID | Category | Component | Disposition | Mitigation |
|---|---|---|---|---|
| T-21A-16a-01 | Elevation | A second engine's new reason passes FU-13 because the union's IDs collide | mitigate | Per-holder digests, `null` versus array |
| T-21A-16a-02 | Elevation | An engine-chosen role is approved by the rule's alternates | mitigate | Alternates only under the rule's own role |
| T-21A-16a-03 | Denial of service | A stored hold that can't fit the journal | mitigate | Startup proof per held tool; vector HS |
</threat_model>

<success_criteria>
§4's holding rules and §5.3's startup proof are built with the AP and HS tests; the legacy pass is 21A-16b's.
</success_criteria>

<output>
After completion, create `.planning/phases/21-response-hook-and-watch-only-mode/21A-16a-SUMMARY.md`: what changed, each decision the plan made (with the draft section it rests on), any deviation (none may change a signed format), the figures measured (record sizes, timings) and the CI results.
</output>
