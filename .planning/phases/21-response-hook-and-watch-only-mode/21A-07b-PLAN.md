---
phase: 21-response-hook-and-watch-only-mode
plan: 07b
type: execute
wave: 1
depends_on: ["21A-06", "21A-07a"]
files_modified:
  - src/holds/admit.ts
  - src/pipeline/stages.ts
  - src/pipeline/refusals.ts
  - src/contracts.ts
  - docs/evidence-rules.md
  - test/evidence-vocabulary.test.ts
  - test/holds.test.ts
  - test/evidence-records.test.ts
  - test/run-on-approval.test.ts
  - docs/contracts.md
autonomous: true
board_checkpoint: "Stop if a vector in section 5.3 (H1-H5, R1-R3, P) can't be reproduced through the real admission and sealing, or if H4's line moves: report the measured figure to the CTO. The board has signed 6,743 and 6,726 bytes of arguments."
requirements:
  []
must_haves:
  truths:
    - "A call hold's holders' union is at most 16 rule IDs, counted on every engine's full list before any cap; more is refused `hold.too_many_rules` (a `denied` record, that rule first, the content hash as `argHash`) before anything is sealed or stored (A-29)"
    - "A hold's principal is at most 2,048 bytes of JSON (`PERSISTED_LIMITS.heldPrincipalBytes`), else `hold.request_too_large` with its fact, before sealing"
    - "Hold admission proceeds in the draft's six steps: union, held-request bound and principal, sealed request, the `held` record fitted by steps 1-5, the run's `authorized` record at its largest, the stored hold (a guard; the startup proof is 21A-16a's); `worstAuthorized`'s budget is gone"
    - "Without `meta` (it doesn't exist yet), a `held` record of exactly 16,383 and 16,384 bytes is admitted with every later record written, and one of 16,385 is refused `record_too_large`, built with a padded fixture (tool `x`, 1,024-byte facts, worst-escaped names, `raw` arguments); H4's three boundaries (6,743 bytes of arguments with 16 `_meta` names received, 6,726 with 17 and 6,725 with 100, each admitted, one byte more refused) need `meta` names and are 21A-23's (plan check M16)"
---
<objective>
Hold admission by exact fitting and the hold limits (§5.3 "Hold limits" 1 to 3 and "At hold admission"; A-29; B-21A-21's hold half, B-21A-28's limits).

Limit 4 (each held tool's largest stored hold proven at startup) is 21A-16a's, because the vector HS is measured on the `v: 2` stored hold that plan introduces. The stored hold's check here (step 6) is the guard.
</objective>

<context>
@.planning/phases/21-response-hook-and-watch-only-mode/21A-CONTRACTS-DRAFT.md (signed 2026-12-16; it binds this plan: where this plan and the draft differ, the draft wins)
@.planning/phases/21-response-hook-and-watch-only-mode/21-CONTEXT.md (the board's answers and decisions)
@.planning/phases/21-response-hook-and-watch-only-mode/21A-PLAN-OUTLINE.md (waves, merge order for shared files, the questions the CTO answered)

**Shell rule.** Begin every command with `. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && `. Commit per task as `type(21A-07b): ...` (type: feat, fix, refactor, test, docs, chore); never `git commit -a`.

**Branch.** `plan/21a-07b-hold-limits` from `feat/21a-enforce-watch-meta`, in its own worktree. Rebase on the phase branch before merging; merge into it without asking (D-21-01). The phase PR's merge into `main` stops for the board.

**Rules every plan keeps.**
- No new npm dependency. No new environment variable (the draft adds none; any other needs the board).
- No secret-shaped literals in tests, even fake ones: build them at run time (GitHub push protection rejects them).
- Grep every changed file against `~/mcpack-local/private-terms.txt`: `git diff --name-only feat/21a-enforce-watch-meta... | xargs -r grep -n -i -f ~/mcpack-local/private-terms.txt` finds 0 hits.
- Short test timeouts only for tests whose subject is a timeout; every multi-process test gets at least 30 s. Time every interval with `performance.now()`, never `Date.now()` (the board's WSL2 wall clock steps back about 2.6 s every 32 s).
- Test first: each behaviour gets a test that fails on the phase branch's head before the change; commit on green only; the 99% statement floor holds.
- CHANGELOG: one line under "Upgrade notes (2.0.0 in progress)" for each B-21A item this plan lands (keep both sides on a conflict). A rule ID written for the first time goes into `docs/evidence-rules.md` and `test/evidence-vocabulary.test.ts` in this plan.
- Where the code can't be built as the draft says, or a signed format or decision would change, stop and report to the CTO. Don't decide.
@src/holds/admit.ts (:197-230 `worstAuthorized`, :237-262 `worstHold`, :399-402 the held-request bound, :464-478 the sealed request's principal, :528-531, :558-572, :585-590), `src/pipeline/stages.ts` (stage 8 call), `src/holds/hold-store.ts` (:346-366 `StoredRequest`)
Draft §5.3 "Hold limits" 1-3 and "At hold admission" 1-6, the vectors R1-R3, A, L, S, H1-H5, P, and the RC bullet on H4's boundaries.
</context>

<tasks>

<task type="auto">
  <name>Task 1: The union cap and the principal cap</name>
  <files>src/holds/admit.ts, src/pipeline/stages.ts, src/pipeline/refusals.ts, src/contracts.ts, docs/evidence-rules.md, test/evidence-vocabulary.test.ts, test/holds.test.ts</files>
  <read_first>
    - Draft §5.3 hold limits 1 to 3; §4's first bullet (roles; 21A-16a does the role comparison, so here only the count and the principal)
  </read_first>
  <action>
    1. At stage 8, before anything is sealed or stored, count the distinct rule IDs over every holder's full list (21A-06's `holdIds`); more than 16 is refused `hold.too_many_rules`: a `denied` record, that rule first, the content hash as `argHash`. Add the rule ID to `docs/evidence-rules.md` and the vocabulary test.
    2. Add `PERSISTED_LIMITS.heldPrincipalBytes` (2,048). A hold's principal over it is refused `hold.request_too_large` with its fact (the rule already exists for the held-request bound), before sealing.
    3. Both checks are made twice by design: here at admission and (21A-16a) at the run's re-check, on fresh output.
    - Contracts page (plan check B1): `test/contracts.test.ts` compares every `<!-- contract -->` block of `docs/contracts.md` word for word with `src/contracts.ts`. Wherever this plan adds or changes an exported declaration in `src/contracts.ts`, it updates the matching block of `docs/contracts.md` in the same commit (with its `@since v2.0 (Phase 21)` comment) and runs `npx vitest run test/contracts.test.ts`; `test:coverage` runs the comparison too, so the phase branch stays green. 21A-27b writes the prose and the doc-versus-code test, not these blocks.
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npx vitest run test/holds.test.ts test/evidence-vocabulary.test.ts && npm run typecheck && npm run typecheck:test && npm run build && npm run test:coverage && npm run check:invisible</automated>
  </verify>
  <acceptance_criteria>
    - 17 rules refused, 16 held; 17 counted before an engine's cap refused though the capped output had 16; a rulebook entry with 16 matching conditions plus a crossed threshold refused (the cap used to hide the seventeenth).
    - A principal of 2,049 bytes of JSON refused `hold.request_too_large` even with small arguments; 2,048 admitted.
    - The vocabulary test passes with the new ID.
    - `npx vitest run test/contracts.test.ts` passes: every declaration this plan added or changed in `src/contracts.ts` is in `docs/contracts.md` word for word (plan check B1).
  </acceptance_criteria>
  <done>A hold can't carry more than 16 rules or a principal past 2,048 bytes.</done>
</task>

<task type="auto">
  <name>Task 2: Admission by exact sizes</name>
  <files>src/holds/admit.ts, test/holds.test.ts, test/evidence-records.test.ts, test/run-on-approval.test.ts</files>
  <read_first>
    - Draft §5.3 "At hold admission" 1-6, the vectors table and "So a legal held call fits"
    - `worstAuthorized`'s callers; `fitRecord` from 21A-07a
  </read_first>
  <action>
    Replace `worstAuthorized`'s budget (which counts 16 rule IDs, 16 scores, an engine and delegation hops no run's record carries, and with real escaping would refuse every hold) with the six steps in order: (1) the union; (2) the held-request bound and the principal; (3) the sealed request fits (a guard: within the bounds it always does); (4) the `held` record, built with its scores and fitted by steps 1 to 5, else `record_too_large`; (5) the run's `authorized` record at its largest (the tool, the arguments under `raw`, the facts, `['hold.run']`, the hold's ID, the longest configured `upstream`, the largest `ApprovalEvidence`), a guard; (6) the stored hold at its largest (`worstHold`, today's fields; 21A-16a's v2 fields change it), a guard. Every later record of an admitted hold is pinned by a test at its attainable maximum (S, A, L), so a change that grows one fails before an admitted hold's later record becomes unwritable.
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npx vitest run test/holds.test.ts test/evidence-records.test.ts test/run-on-approval.test.ts && npm run typecheck && npm run typecheck:test && npm run build && npm run test:coverage && npm run check:invisible && npx tsx test/harness/latency-v2.ts --gated --quick</automated>
  </verify>
  <acceptance_criteria>
    - Vectors H1 (6,246), H2 (fits after step 4, `cut: ['meta', 'scores']` once `meta` exists: here `cut: ['scores']`, 4 scores kept), H3 (14,299), H5 and R1-R3, P, A, L, S rebuilt through the real admission and sealing; H4's two boundaries as the must_have says, through the real `admitHold`, all later records written. H4 and the vectors that include `meta` (H1's 6,246 included) are built without it here: the figures are recorded in the summary and not compared with the draft's, which include `meta`; 21A-23 re-asserts all of them with `meta` (plan check M15, M16).
    - A call `worstAuthorized` used to refuse is held where the draft says; one that `worstHold` admitted with escape-heavy roles is refused (B-21A-21): both pinned.
    - `npx tsx test/harness/latency-v2.ts --gated --quick` exits 0 and the summary records the with-plan and without-plan p50 and p99 against D-18-47's limits (the margins 21A-29 collects for N9; plan check m26). No hold admission test relies on `worstAuthorized`.
    - Because this plan changes what is written on the durable path, `npx tsx test/harness/latency-v2.ts --durable --quick` is also run and its figures recorded in the summary (plan check m26).
  </acceptance_criteria>
  <done>Hold admission proves every later record of the hold by its own fields.</done>
</task>

</tasks>

<threat_model>
| Threat ID | Category | Component | Disposition | Mitigation |
|---|---|---|---|---|
| T-21A-07b-01 | Repudiation | An admitted hold whose approval or run record can't be written (a dead hold nobody can settle) | mitigate | Every later record proven at admission; guards and vector tests |
| T-21A-07b-02 | Elevation | Rules hidden past an engine's cap change at the run and pass FU-13 | mitigate | The union is counted on full lists (and 21A-16a digests them) |
</threat_model>

<success_criteria>
§5.3's admission steps 1 to 6 and hold limits 1 to 3 built; limit 4 is 21A-16a's.
</success_criteria>

<output>
After completion, create `.planning/phases/21-response-hook-and-watch-only-mode/21A-07b-SUMMARY.md`: what changed, each decision the plan made (with the draft section it rests on), any deviation (none may change a signed format), the figures measured (record sizes, timings) and the CI results.
</output>
