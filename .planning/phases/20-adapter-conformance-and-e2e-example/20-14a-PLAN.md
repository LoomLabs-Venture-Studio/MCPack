---
phase: 20-adapter-conformance-and-e2e-example
plan: 14a
type: execute
wave: 4
depends_on: [20-07b, 20-08, 20-10, 20-11a, 20-11b, 20-12b]
files_modified:
  - src/contracts.ts
  - src/identity/principal.ts
  - src/identity/static.ts
  - src/identity/limits.ts
  - src/identity/resolver.ts
  - src/crypto/request-state.ts
  - src/holds/hold-store.ts
  - src/holds/admit.ts
  - src/gate.ts
  - src/serve.ts
  - src/journal/switch.ts
  - src/pipeline/reserve.ts
  - src/plans/plan-store.ts
  - src/approvals/run.ts
  - src/approver/hold-view.ts
  - CHANGELOG.md
  - test/contracts.test.ts
  - test/quota-key.test.ts
  - "test/**: the 29 files that name budgetKey"
autonomous: true
board_checkpoint: "Stop if the rename would change any stored digest, pseudonym, MAC or state key; if an old journal's held call or plan hold can't be read after it; or if CI's latency job fails past a ceiling after the merge."
requirements:
  - REQ-v2-adr004-v1
must_haves:
  truths:
    - "Principal.budgetKey is renamed quotaKey with the same value, JSON.stringify([issuer, tenant, subject, clientId]); no stored digest, pseudonym, MAC or state key changes (§8.1)"
    - "openStoredRequest, openPlanRequest and callerOf take a stored principal with budgetKey and no quotaKey as quotaKey; writers write quotaKey only"
    - "openStoredRequest and openPlanRequest put a stored principal through §7's check (copy, check, deep-freeze); one over the limits makes the request unreadable, which fails closed as §8.1 lists"
    - "A journal written before the rename, with a held call and a plan hold, restarts and runs the call; a principal-key switch then recomputes both (§8.1 '20-14's test')"
    - "A custom resolver returning budgetKey is refused like any malformed principal (no fallback; B-20-1)"
    - "'Budget' stays only where it means a latency budget"
---

<objective>
Q4b: `budgetKey` becomes `quotaKey` (B-20-1), with a read fallback for requests already sealed. Builds the signed draft (f011bf3) §8.1 in full.

The outline's 20-14 is split here (the rename) and 20-14b (the contract move, the duplicates and the comments): both are tree-wide, and together they would be one unreviewable diff.

**Size.** 15 source files, beyond the usual count, because a field rename can't be split without breaking the build. The logic changes are in four of them (`run.ts`, `hold-view.ts`, `switch.ts`, and the §7 check on read); the rest are the same one-word change. Reviewers should read those four and check the rest with `git diff --word-diff`.
</objective>

<context>
@.planning/phases/20-adapter-conformance-and-e2e-example/20-CONTRACTS-DRAFT.md (§7, §8.1, §10 B-20-1 and B-20-4)
@.planning/phases/20-adapter-conformance-and-e2e-example/20-07a-SUMMARY.md (`admitPrincipal` and the §7 check as built)

Line references are to `feat/20-conformance-e2e` at 576920b; rebase first.

**Shell rule.** Begin every command with `. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && `. Commit per task as `refactor(20-14a): ...` / `test(20-14a): ...`.

**Timeouts.** No timing tests here.

**Test first.** `test/quota-key.test.ts`'s old-journal test is written and passing before the rename (it reads a principal sealed with `budgetKey`). It must still pass after it, and fail when the fallback is removed (check that once by hand and say so in the summary).

**Latency.** The rename doesn't change the call path's work. After the merge, CI's `latency` job on PR #9 must pass these steps:
- "Latency, gated and ungated (fails past the CI ceilings, 150 ms with a plan, 50 ms without)";
- "Latency, durable through the file store, with the two-copy cell".

Don't run the latency harness locally.

**Merge order.** The last code plans: 20-14a, then 20-14b. `src/contracts.ts`, `src/gate.ts`, `src/serve.ts` and `src/index.ts`: after every other plan. Rebase on the phase branch after every wave-3 plan has merged.
</context>

<tasks>

<task type="auto">
  <name>Task 1: The old-journal test</name>
  <files>test/quota-key.test.ts</files>
  <read_first>
    - Draft §8.1 ("Read fallback", "The check on read", "A sealed principal over the new limits", "20-14's test")
    - `src/approvals/run.ts:232-250` (`openStoredRequest`), `src/approver/hold-view.ts:320-334` (`openPlanRequest`), `src/journal/switch.ts:288-296` (`callerOf`)
    - `test/support/journal-builder.ts` and `test/switch.test.ts` (how journals and switches are built in tests)
  </read_first>
  <action>
    1. Build a journal as `main` writes it before the rename: a held call and a plan hold whose sealed requests carry a principal object with `budgetKey` and no `quotaKey`, written through the real seal functions (not hand-made bytes). Generate it in the test; don't check in a binary journal.
    2. Restart a deployment on it; approve the held call; it runs once and completes. Read the plan hold's request through `HoldView`.
    3. Run a principal-key switch; both stored requests' pseudonyms are recomputed (today `callerOf` would skip them silently after a rename without fallback).
    4. A sealed principal over §7's limits (for example 129 scopes): approving the hold ends it `hold.request_unreadable` and nothing runs; a dead letter's re-dispatch records the same refusal and the dead letter stays; `HoldView` shows the hold without its request.
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npm run typecheck:test && npx vitest run test/quota-key.test.ts</automated>
  </verify>
  <acceptance_criteria>
    - The test passes before the rename (step 4's over-limit part may already pass after 20-07; say which parts were new).
  </acceptance_criteria>
  <done>The rename has a safety net.</done>
</task>

<task type="auto">
  <name>Task 2: The rename</name>
  <files>src/contracts.ts, src/identity/principal.ts, src/identity/static.ts, src/identity/limits.ts, src/identity/resolver.ts, src/crypto/request-state.ts, src/holds/hold-store.ts, src/holds/admit.ts, src/gate.ts, src/serve.ts, src/journal/switch.ts, src/pipeline/reserve.ts, src/plans/plan-store.ts, src/approvals/run.ts, src/approver/hold-view.ts, CHANGELOG.md, test/contracts.test.ts, the test files that name budgetKey</files>
  <read_first>
    - Draft §8.1 (the type, "Same value", the readers)
    - `src/contracts.ts:18-42` (`Principal`), `src/identity/principal.ts:108`, `src/identity/static.ts:42`
    - `test/contracts.test.ts` and 20-05a's `PHASE_20_PENDING` map
  </read_first>
  <action>
    1. Rename the field everywhere in `src/`, including `src/identity/limits.ts` (20-07a) and the uses 20-07a and 20-07b added; afterwards `grep -rn budgetKey src` finds only the read fallback. Rename the CHANGELOG line (`CHANGELOG.md:64`), with the draft's comment on `Principal.quotaKey`. Keep "budget" only for latency budgets (`fsyncBudgetCeilingMs`, `fsyncProbe.budgetMs`).
    2. **The readers.** In `openStoredRequest`, `openPlanRequest` and `callerOf`: a stored principal with a string `budgetKey` and no `quotaKey` is read with `quotaKey` set to it. Writers write `quotaKey` only.
    3. **The check on read.** `openStoredRequest` and `openPlanRequest` then put the stored principal through §7's check (20-07a's function: copy, check, deep-freeze). Failing it is `unreadable`, which the existing paths already turn into `hold.request_unreadable`, a dead letter left for an operator, or a view without the request. `callerOf` reads the key only and applies no check.
    4. **Resolvers.** A custom resolver returning `budgetKey` is refused by 20-07a's check (unknown fields are dropped, and a missing `quotaKey` fails it). No fallback.
    5. `Principal` joins `PHASE_20_PENDING` in `test/contracts.test.ts` (§8.1): its test asserts the v0 fields with `quotaKey` in place of `budgetKey`. 20-15b removes the map.
    6. Rename in the 29 test files. CHANGELOG: B-20-1 as §10 words it.
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npm run typecheck && npm run typecheck:test && npm run build && npm run test:coverage && npm run test:multi && npm run check:invisible && grep -rn budgetKey src</automated>
  </verify>
  <acceptance_criteria>
    - `grep -rn budgetKey src` shows only the three readers' fallback lines (with a comment saying why).
    - `test/quota-key.test.ts` passes unchanged; the full suite and `test:multi` pass; coverage ≥ 99% statements.
    - The journal frames, `policyHash` and manifest hash of every existing fixture are unchanged.
  </acceptance_criteria>
  <done>B-20-1 is built; old journals still run their held calls.</done>
</task>

</tasks>

<threat_model>
| Threat ID | Category | Component | Disposition | Mitigation |
|---|---|---|---|---|
| T-20-14a-01 | Elevation | A stored principal read back without §7's check grants a run to an over-limit or altered principal | mitigate | The check on read; fails closed (`hold.request_unreadable`) |
| T-20-14a-02 | Tampering | A key switch silently skips old requests, leaving pseudonyms under a retired key | mitigate | `callerOf`'s fallback; the switch test |
| T-20-14a-03 | Denial of service | Pending holds across the upgrade become unrunnable | mitigate | The fallback for `budgetKey`; only principals over the new limits fail, as B-20-4 says |
</threat_model>

<success_criteria>
§8.1 and B-20-1 are built.
</success_criteria>

<output>
After completion, create `.planning/phases/20-adapter-conformance-and-e2e-example/20-14a-SUMMARY.md`.
</output>
