---
phase: 21-response-hook-and-watch-only-mode
plan: 05
type: execute
wave: 1
depends_on: []
files_modified:
  - src/pipeline/reserve.ts
  - src/holds/hold-store.ts
  - src/approvals/run.ts
  - src/approvals/dead-letter.ts
  - src/approver/routes.ts
  - src/state/records.ts
  - src/contracts.ts
  - examples/e2e/run.ts
  - test/evidence-records.test.ts
  - test/reservation.test.ts
  - test/run-on-approval.test.ts
  - test/dead-letter.test.ts
  - test/switch.test.ts
  - test/approver-api.test.ts
  - test/e2e-ledger.test.ts
  - docs/contracts.md
  - test/analytics-view.test.ts
autonomous: true
board_checkpoint: "None expected. Stop if a stored value other than evidence changes (the operation record and the sealed result keep the argument hash), or if toolError can't be set by origin on one of the five paths."
requirements:
  []
must_haves:
  truths:
    - "One argHash form per held call: a run on approval's and a dead letter's re-dispatch's `authorized` record carry the hold's content hash through `fittingArgHash`, so `HoldStatement.contentHash === held.argHash === the run's authorized.argHash === its completed.argHash` under one content key (§5.1)"
    - "`fittingArgHash` is given the active hash setting's algorithm; the prefix is `hmac-<alg>:<key ID>:`"
    - "`toolError?: true` is on `completed` records only, set by origin from the tool's own `isError` result on the five paths, never by MCPack's own no-answer failures, never `false`, never on `uncertain` (§5.4, N1)"
    - "A dead-letter action's `executionId` is 1-64 bytes of `[A-Za-z0-9_-]`, else the action's shape error (HTTP 400) before anything is read or recorded (§5.3)"
---
<objective>
`argHash` (Q12 (A); v1 section 0.4 item 6), `toolError` (item 5, built here and settled in 21B) and the dead-letter `executionId` bound (§5.1, §5.4, and the executionId half of §5.3's "Bounded at their source"). B-21A-10, B-21A-23's execution-ID half.

`toolError` is here because it reads only the settlement's own result and MCPack's no-answer provenance, and because the settlement paths change once for fitting (21A-07a) anyway (§5.4).
</objective>

<context>
@.planning/phases/21-response-hook-and-watch-only-mode/21A-CONTRACTS-DRAFT.md (signed 2026-12-16; it binds this plan: where this plan and the draft differ, the draft wins)
@.planning/phases/21-response-hook-and-watch-only-mode/21-CONTEXT.md (the board's answers and decisions)
@.planning/phases/21-response-hook-and-watch-only-mode/21A-PLAN-OUTLINE.md (waves, merge order for shared files, the questions the CTO answered)

**Shell rule.** Begin every command with `. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && `. Commit per task as `type(21A-05): ...` (type: feat, fix, refactor, test, docs, chore); never `git commit -a`.

**Branch.** `plan/21a-05-arghash-toolerror` from `feat/21a-enforce-watch-meta`, in its own worktree. Rebase on the phase branch before merging; merge into it without asking (D-21-01). The phase PR's merge into `main` stops for the board.

**Rules every plan keeps.**
- No new npm dependency. No new environment variable (the draft adds none; any other needs the board).
- No secret-shaped literals in tests, even fake ones: build them at run time (GitHub push protection rejects them).
- Grep every changed file against `~/mcpack-local/private-terms.txt`: `git diff --name-only feat/21a-enforce-watch-meta... | xargs -r grep -n -i -f ~/mcpack-local/private-terms.txt` finds 0 hits.
- Short test timeouts only for tests whose subject is a timeout; every multi-process test gets at least 30 s. Time every interval with `performance.now()`, never `Date.now()` (the board's WSL2 wall clock steps back about 2.6 s every 32 s).
- Test first: each behaviour gets a test that fails on the phase branch's head before the change; commit on green only; the 99% statement floor holds.
- CHANGELOG: one line under "Upgrade notes (2.0.0 in progress)" for each B-21A item this plan lands (keep both sides on a conflict). A rule ID written for the first time goes into `docs/evidence-rules.md` and `test/evidence-vocabulary.test.ts` in this plan.
- Where the code can't be built as the draft says, or a signed format or decision would change, stop and report to the CTO. Don't decide.
@src/pipeline/reserve.ts (:368-370 `callArgHash`, :494 `argHashOf`, :518-527 the operation record and sealed result bind the argument hash, :841-855 the reserved settlement, :821-836 `quota.completed_late`, :916-918 the unreserved path, :944), `src/holds/hold-store.ts` (:141-143 `contentHashOf`, :227-229 `fittingArgHash`, :820-845 `evidenceFor`), `src/approvals/run.ts` (:318 execution IDs, :472-487 `hold.failed`), `src/approvals/dead-letter.ts` (:330 the action's shape, :589, :601-635), `src/backend.ts` (:247-273 `isNoAnswer`), `examples/e2e/run.ts` (:679 the auditor's check)
Draft §5.1 (the table and the bullets on `opArgHash` and `evidenceArgHash`) and §5.4.
</context>

<tasks>

<task type="auto">
  <name>Task 1: One argHash form for a held call</name>
  <files>src/pipeline/reserve.ts, src/holds/hold-store.ts, src/approvals/run.ts, src/approvals/dead-letter.ts, src/contracts.ts, examples/e2e/run.ts, test/evidence-records.test.ts, test/reservation.test.ts, test/run-on-approval.test.ts, test/switch.test.ts</files>
  <read_first>
    - Draft §5.1 in full; v1 section 9.1's "What `argHash` covers" table in `docs/contracts.md` (27b rewrites it; this plan only changes code and the `CallerEvidenceRecord.argHash` comment at `src/contracts.ts:416`)
  </read_first>
  <action>
    1. In `reserve`, keep two hashes named apart for a run: `opArgHash`, which the operation record stores, the reconcile compares (`reserve.ts:1096`) and the sealed result binds (`sealAd('result', opKey, argHash)`), unchanged; and `evidenceArgHash`, the hold's content hash through `fittingArgHash`, written into the run's `authorized` record only. A dead letter's re-dispatch does the same (it shares `reserveRun`). All other records keep today's value (§5.1's table: a direct call's argument hash; a hold's content hash on `held`, `approval` and the refusal at hold admission).
    2. `fittingArgHash` takes the active hash setting's algorithm and tests the prefix `hmac-<alg>:<key ID>:` (today the prefix is fixed to one algorithm).
    3. Across a content-key switch a re-dispatch's records carry `null` where the hash was made under the earlier key and link by `holdId`.
    4. `examples/e2e/run.ts`'s auditor asserts the four-way equality for the held call (today its check leaves the run out, :679). This plan owns that line: 21A-24b keeps it and doesn't re-add it, and 21A-25's enforce flow runs it for real (plan check m24). Update `CallerEvidenceRecord.argHash`'s comment to name the forms.
    - Contracts page (plan check B1): `test/contracts.test.ts` compares every `<!-- contract -->` block of `docs/contracts.md` word for word with `src/contracts.ts`. Wherever this plan adds or changes an exported declaration in `src/contracts.ts`, it updates the matching block of `docs/contracts.md` in the same commit (with its `@since v2.0 (Phase 21)` comment) and runs `npx vitest run test/contracts.test.ts`; `test:coverage` runs the comparison too, so the phase branch stays green. 21A-27b writes the prose and the doc-versus-code test, not these blocks.
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npx vitest run test/evidence-records.test.ts test/reservation.test.ts test/run-on-approval.test.ts test/switch.test.ts && npm run typecheck && npm run typecheck:test && npm run build && npm run test:coverage && npm run check:invisible && npm run example:e2e</automated>
  </verify>
  <acceptance_criteria>
    - Test (fails before): the run's `authorized.argHash` equals the hold's content hash, and equals `HoldStatement.contentHash`, `held.argHash` and the run's `completed.argHash`; a direct call's records are unchanged.
    - The reconcile and the sealed result still use the argument hash: a retry after a lost reply reconciles as before (existing tests pass unchanged).
    - A cross-key test: a re-dispatch before and after a content-key switch, and a late result after it: `null` where the earlier key made the hash, linked by `holdId`.
    - `fittingArgHash` has a test per hash setting; `npm run example:e2e` passes with the new auditor line.
    - `npx vitest run test/contracts.test.ts` passes: every declaration this plan added or changed in `src/contracts.ts` is in `docs/contracts.md` word for word (plan check B1).
  </acceptance_criteria>
  <done>A held call has one argHash form on every record.</done>
</task>

<task type="auto">
  <name>Task 2: `toolError` by origin, and the `executionId` bound</name>
  <files>src/pipeline/reserve.ts, src/holds/hold-store.ts, src/approvals/run.ts, src/approvals/dead-letter.ts, src/approver/routes.ts, src/state/records.ts, src/contracts.ts, test/evidence-records.test.ts, test/dead-letter.test.ts, test/approver-api.test.ts, test/e2e-ledger.test.ts</files>
  <read_first>
    - Draft §5.4 (the five paths and "by origin, not by text"); v1 section 9.3's shape
    - `isNoAnswer` and where `completed` records are built (`evidenceFor`, `reserve.ts:905-909`)
  </read_first>
  <action>
    1. Add `toolError?: true` to `CallerEvidenceRecord` (marked [PROVISIONAL] until 21B's freeze, as the draft says) and set it on `completed` records when the tool's own result had `isError: true`: the reserved settlement (`allow` for a tool with side effects, `deny` with `quota.failed` for one without); a direct call's late completion (`quota.completed_late`); the unreserved path (watch will use it); a run on approval of a `sideEffects: 'none'` tool that failed (`hold.failed`); and v1 section 6.3 (b)'s after-settled `completed` records of a run.
    2. By origin: read `isNoAnswer` from the original object (by identity) before anything filters it. A failure MCPack made itself never sets the flag; a build-mode handler's throw and an upstream's `isError` result do. Never `false`, never on `uncertain`.
    3. `executionId` of a dead-letter action: 1-64 bytes of `[A-Za-z0-9_-]` (MCPack mints `exe_` plus 22 base64url characters), else the action's shape error, HTTP 400 from the approver API, before anything is read or recorded.
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npx vitest run test/evidence-records.test.ts test/dead-letter.test.ts test/approver-api.test.ts && npm run typecheck && npm run typecheck:test && npm run build && npm run test:coverage && npm run check:invisible</automated>
  </verify>
  <acceptance_criteria>
    - `toolError` on each of the five paths (a test each), absent on a MCPack-made failure whatever its text, absent on `uncertain`, never `false`; a tool's text that looks like a gate failure still sets it (the tool's answer).
    - `executionId` of 64 bytes accepted, 65, an empty one, one with `.` or a space refused with 400 and no record written; minted IDs pass.
    - Analytics: a `completed` record with outcome `allow` is a `call` event whatever `toolError` says (pinned in `test/analytics-view.test.ts`'s existing case).
    - A build-mode handler that throws sets `toolError` on the reserved and on the unreserved path; a `quota.completed_late` result with `isError` sets it and counts as a `call` analytics event (new case in `test/analytics-view.test.ts`) (plan check m27).
  </acceptance_criteria>
  <done>The flag is set where the tool's own answer was an error, and nowhere else.</done>
</task>

</tasks>

<threat_model>
| Threat ID | Category | Component | Disposition | Mitigation |
|---|---|---|---|---|
| T-21A-05-01 | Repudiation | An auditor can't link a run's `authorized` record to its hold by hash | mitigate | One form on every record of a held call |
| T-21A-05-02 | Tampering | A refused dead-letter action writes an attacker-chosen string into a record | mitigate | `executionId` shape checked before anything is read or recorded |
</threat_model>

<success_criteria>
§5.1 and §5.4 built and tested on every path they name; `toolError` stays [PROVISIONAL] in the types.
</success_criteria>

<output>
After completion, create `.planning/phases/21-response-hook-and-watch-only-mode/21A-05-SUMMARY.md`: what changed, each decision the plan made (with the draft section it rests on), any deviation (none may change a signed format), the figures measured (record sizes, timings) and the CI results.
</output>
