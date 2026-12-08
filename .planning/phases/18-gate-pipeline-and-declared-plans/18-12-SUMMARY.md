---
phase: 18-gate-pipeline-and-declared-plans
plan: 12
status: complete
requirements: [R-23, R-24, R-28]
decisions: [D-18-14, D-18-29, D-18-41, D-18-44, D-18-46, D-18-49]
---

# 18-12 Summary: dead letters (settle done / not done, re-dispatch, the override role, ProofVerifier)

Branch `feature/18-12-dead-letters`, from `feat/18-gate-pipeline` at 4fc0518. Node 22.23.3.

| Commit | What |
|---|---|
| defc23b | `feat(18-12): dead letters: settle, re-dispatch, the override role, ProofVerifier` |
| 7c9c7aa | `test(18-12): dead letters RD-1 to RD-16 and the carry items` |
| 23f0d14 | `docs(18-12): summary` |
| 9999f0d | `merge(18-12): feat/18-gate-pipeline (18-14 hold events) into the dead-letter branch` (review round 1) |
| 7e8df0e | `fix(18-12): an override role must not be the tool's dead-letter role` (review round 1) |
| a115767 | `fix(18-12): dead-letter events reach the override role too` (review round 1) |
| 4792768 | `test(18-12): review round 1: the override role's startup check and deadLetterRolesOf` |
| (this) | `docs(18-12): review round 1 in the summary` |

One `feat` commit: the carry items share hunks of `run.ts` and `hold-store.ts` with the dead-letter wiring. Checked out alone, `defc23b` typechecks (source and tests) and passes the suite (57 files, 2,720 tests).

## What changed

- **`src/approvals/dead-letter.ts` (new): `createDeadLetters`, the ADR-004 types, and the three queue methods.**
  - **Who may see and act.** Rule AR's rules 1 to 4 (`actorRules`), with the tool's dead-letter roles in place of the approver role:
    - a verified operator; a static one only with `developerApprover`;
    - the caller's tenant;
    - the tool's `deadLetter.role` or `deadLetter.overrideRole`, with no inheritance;
    - for an action, no overlap with the caller (`self_approval`), unless `selfApprovalRoles` allows it for the role.

    Anyone else reads `not_found`. A tool without `deadLetter` has no operator, so its dead letters can only expire (fail closed). Viewing has no self-action check, as `HoldView` has none.
  - **`deadLetters(operator, { cursor, limit })`.** Uncertain holds in the operator's tenant that the operator's role may act on. Pages default to 50 and hold at most 100; the cursor is the last hold key's digest.
  - **`deadLetter(operator, holdId)`.** Any hold that is or was a dead letter (it has `deadLetterUntil`), until its tombstone ends.
  - **The view.** It carries:
    - the hold ID and tool;
    - the statement, rebuilt with `holdStatement()` and shown only when its digest equals the persisted one;
    - `statementDigest`, the status and `deadLetterUntil`;
    - the caller (the `Requester` fields only) and role;
    - the plan (`PlanView`, through the sealed `plan_handle`);
    - the request with both salts, and the idempotency key;
    - the executions, without their operation keys, flagged `contradicted` after a late success contradicted "not done".

    Once the retention ends, the statement, caller, role, request, salts and key are gone, and `plan` is null.
  - **`act(operator, holdId, action)`.** Checked in this order:
    1. The action's shape. Unknown keys (arguments and requests included), a field on the wrong action, a bad `resultRef`/`proofRef` (`[A-Za-z0-9._:/-]{1,256}`) or a non-string `reason` throw a `TypeError`.
    2. Rule AR, rules 1 to 4.
    3. The attestation (`attestation_invalid`, `attestation_too_large`).
    4. A repeat of the same action by the same operator: the current status (and, for a re-dispatch, its execution).
    5. The named execution. `stale_execution` when it is unknown or running, or, for a re-dispatch, not the latest; `already_decided` when it is settled or finished.
    6. The statement digest (`stale_statement`).
  - **Settle as done.** The execution becomes `settled_done` and its operation `completed`, so the reservation stays committed. If it is the latest, the hold becomes `completed`: final times set, request deleted, any kept error result deleted (the check-back then gives the status), and a `hold.completed` event.
  - **Settle as not done.** The execution becomes `settled_not_done`; the operation is `released` into the windows it was charged to. If it is the latest, the hold becomes `not_done`. It needs one of:
    - a `proofRef` that the tool's `ProofVerifier` confirms. The verifier is asked once per action, outside any write, with the run's idempotency key, and has 5 s; only `true` counts. Evidence: `dead_letter.proof_verified`, `proofVerified: true`.
    - the tool's override role and a reason: 1 to 500 code points, not blank, stored with `escapeForDisplay`. Evidence: `dead_letter.override`, `override: true`, the reason, and `proofVerified: false` when a proof was given.

    Otherwise: `override_required`.
  - **Re-dispatch.** It is refused with `attempt_limit` at 8 executions and `request_deleted` once the request is gone. Otherwise it is the runner's same pass (checks 2 to 7 and the start batch, in the caller's turn). It runs under a new execution ID, named before the evidence is built, with `notAfter` set to the plan's expiry alone (`Number.MAX_SAFE_INTEGER` for a hold without a plan). The hold keeps its recorded approval.
    - The start batch carries the `dead_letter` record (`dead_letter.redispatched`), the `authorized` record with `decision: 'redispatch'`, `executionId` and `newExecutionId`, the action log, and `hold.decided` (status `executing`).
    - A check that fails answers `{ ok: true, status: 'uncertain', refusal }` and records a `dead_letter` record (`hold.<refusal>`, rule); nothing runs and the hold is unchanged.
    - A hook, engine or request-key failure answers `ok: false` with its reason.
  - **Evidence.** Every action, accepted or refused, writes a `dead_letter` record carrying `ApprovalEvidence`: the operator's keyed digest, role and kind, `selfApproval`, the statement digest, the `actionDigest` of its `SignedAction` (`notAfter` = `deadLetterUntil`), the references, and the attestation.
  - **The action log.** Accepted actions go to `hold-action/<d>`, one compare-and-set with the hold. It is how a repeat by the same operator is told from another operator's action.
- **`src/approvals/queue.ts`.** `ApprovalQueue` gains `deadLetters`, `deadLetter` and `act` (ADR-004 names). Its options gain `quotas`, `rulebook`, `proofVerifiers` and `proofVerifierTimeoutMs`.
- **`src/approvals/rule-ar.ts`.** Rules 1 to 4 are now `actorRules`, shared by approvals (prefix `approval.`) and dead-letter actions (`dead_letter.`). `ruleAR`'s behaviour is unchanged: all 44 approval tests pass.
- **`src/approvals/run.ts`.**
  - Check 2 is now the exported `openStoredRequest`, so the dead-letter view opens the request exactly as a re-dispatch does.
  - `RunAttempt.decided` is optional (a re-dispatch keeps the hold's approval), and `RunAttempt.executionId` is new.
  - The settlement handles a late result that meets an operator's settlement (carry item 1). A run's operation keeps `keepUntil: null` (carry item 2).
- **`src/holds/hold-store.ts`.**
  - New: `actionKeyOf`, `deadLetterRetentionMs(rule)`, `HoldStoreOptions.deadLetterMs(tool)` (`executionParts` uses it for every uncertain outcome, the sweep's `copy_died` included) and `SweepReport.deadLetters`.
  - `executionParts` handles a late result after a settlement (carry item 1).
  - The sweep ends a dead letter at `deadLetterUntil` (carry item 3). Its tombstone delete takes the action log and every execution's operation record (carry item 2).
- **`src/pipeline/reserve.ts`.**
  - `OperationRecord.keepUntil` is `number | null`; a run's operation is created with `null`.
  - `quotas.release` (the direct-call operator release) declines a held call's operation, which only a dead-letter action settles.
- **`src/approvals/statement.ts`.** `Requester` (ADR-004).
- **`src/gate.ts`.** Wiring only:
  - the hold store's `deadLetterMs` from the rulebook;
  - the queue's `quotas`, `rulebook` and proof verifiers;
  - new internal `GateOptions`: `proofVerifiers` and `proofVerifierTimeoutMs`;
  - `HoldMetrics.deadLetters`.
- **`src/index.ts`.** Added type exports only (see Public API additions).
- **`test/holds.test.ts`.** The six exact sweep-report literals gain `deadLetters: 0`.

## The carry items

1. **A late result after an operator settled the execution** (ADR-003 §5.4, D-18-44, red team RT-13).
   - After `settled_done`: evidence only, a `completed` record marked late (`<decision>.late.completed`, rules `hold.completed`, `hold.after_settled_done`). The execution, the hold and the operation stay as settled; no result is stored.
   - After `settled_not_done`, a late success contradicts the settlement:
     - the operation (`released`) is charged again in the windows and bucket it was first charged to, even past the plan's limit or a cap (`usage: 'charge'`; `addTo` charges nothing into a bucket that has left its window);
     - the execution becomes `completed` (its error class kept);
     - if it is the latest, the hold becomes `completed`, with the result stored, new final times and `hold.completed`;
     - evidence: `hold.completed`, `settlement.contradicted` (plus `hold.earlier_execution` for an earlier one);
     - the view flags the execution `contradicted`.
   - A late error after `settled_not_done`: evidence only (`hold.after_settled_not_done`).
   - A non-late settlement of a settled execution is declined.
   - Tests: RD-13, and "carry: a late result after an operator settled the execution goes to evidence only…".
2. **Operation retention.** A held call's execution has no time-based retention: `keepUntil: null`, which the `op/` sweep skips. The record is deleted in the batch that deletes the hold's tombstone, together with the hold, its request, result, grant and action log. So the operation outlives the dead letter at any retention (a 10-day `retentionDays` included), and a settlement at any time the hold can be acted on finds the reservation.
   - Side effect: a completed run's operation now lives until its hold's tombstone (at least 24 h) instead of exactly 24 h.
   - Test: "carry: a dead letter's operation outlives it…".
3. **The dead letter's retention end.** For an `uncertain` hold without a tombstone, once `deadLetterUntil` passes, one compare-and-set batch:
   - deletes the sealed request (with its salts and idempotency key) and any kept error result;
   - writes a `dead_letter` evidence record (`dead_letter.expired`, outcome `deny`);
   - sets `tombstoneUntil`.

   The hold stays `uncertain`. No event: its status doesn't change, and none of decision 11's types fits. Tests: RD-1, RD-9 (including that the sweep writes no event), RD-8.

## CTO note: `deadLetterUntil` (18-14's event audience)

Kept as asked; no change of meaning was needed. Nothing clears `deadLetterUntil`:

- a settle, a re-dispatch and a completion spread the record and keep it;
- a later execution that becomes uncertain refreshes it (18-11's rule: the retention runs from the latest uncertain execution);
- the retention-end sweep keeps it and only adds `tombstoneUntil`.

It goes only with the record, when the tombstone is deleted. The dead-letter view uses it the same way: a hold "is or was a dead letter" when it has `deadLetterUntil`. Test: "once a dead letter, always marked…".

## Tests: `test/dead-letter.test.ts` (30)

- **RD-1.** A timeout: `uncertain`, with the request kept. The view shows:
  - the request, both salts (they recompute `requestDigest` and `requesterDigest`) and the idempotency key;
  - the `Requester` fields only (no person key, budget key or scopes), and the role;
  - the plan with its usage;
  - a statement equal to the persisted digest, with the policy hash and tenant;
  - the history with its error class.

  It also appears in the list; `hold.uncertain` has only the event fields. After the retention, the view keeps exactly the hold ID, tool, digest, status, history and `deadLetterUntil` (`plan: null`), and an override settles it.
- **RD-2.**
  - An approver (finance), the plan approver (lead), an operator of another tenant and a static operator: `not_found` for the view, the list and an action. Each refusal is recorded (`dead_letter.role`, `.tenant`, `.not_verified`).
  - The caller through another OAuth client with the ops role, and an operator whose delegation chain holds the caller: `self_approval`. With `selfApprovalRoles` for ops: accepted, `selfApproval: true`. A static operator with `developerApprover`: accepted, `approverKind: 'static'`.
  - The 401 half, through the identity kit's real OIDC verifier: the caller's MCP-audience token is refused at the approver endpoint (`OAuthError` `InvalidToken`, 401), and an operator's approver-audience token reaches the view.
- **RD-3.** Settle as done: the hold is `completed`, the operation `completed`, the plan still charged and the request deleted. The `dead_letter` record's approval is exactly the operator's keyed digest, role, kind, `resultRef`, statement digest and the `SignedAction` digest. `hold.completed` follows; the check-back gives `completed`.
- **RD-4.** Settle as not done: plan usage and a daily cap drop by the charge, the operation is `released`, the hold is `not_done`, `hold.completed` says `not_done`, and the check-back gives the `not_done` text.
- **RD-5.**
  - A re-dispatch: a new `exe_` ID, attempt 2, and the arguments byte-identical to the stored canonical request. The handler gets the same idempotency key, and the `dead_letter` and `authorized` records exist before it runs. The `authorized` record names `redispatch`, the execution and the new execution; `hold.decided` (executing) follows; the hold keeps its approval.
  - Each check refuses it, with the hold left uncertain, nothing run and the refusal recorded:
    - a request re-sealed with other arguments: `request_unreadable`;
    - the hook says no: `caller_inactive`; the hook throws: `caller_check_unavailable`;
    - the role mapping changed: `tool_not_available`;
    - the plan's `max_calls` is spent: `over_limits`;
    - the engine now denies: `rules_changed`;
    - a second gate over the same store with a new policy: `policy_changed`;
    - the plan expired: `plan_expired`.
- **RD-6.**
  - Room for one call: the re-dispatch is `over_limits`. Settling the (latest) first execution as not done ends the hold, so a re-dispatch is `already_decided`, and usage is 0.
  - Room for two: execution 2 takes the last call, and a third is `over_limits` until execution 1 is settled as not done. Then it runs. Charges equal the executions not settled as not done (2), never over the budget.
- **RD-7.**
  - Malformed actions all throw a `TypeError`: arguments, a request, a field on the wrong action, a bad ref, a non-string reason, a non-string execution, an unknown action, a symbol key, `null`, an array.
  - A stale digest: `stale_statement`. An unknown execution: `stale_execution`.
  - Two operators at once: one `executing` and one `stale_execution`, and one new execution.
  - The winner repeating it: the same answer and the same execution, no second run. The other operator naming the earlier execution: `stale_execution`.
  - A settle repeated by its operator gets the status; by another operator, `already_decided`.
- **RD-8.** Hours, a day and the full retention pass with sweeps; a second gate over the same store sweeps too; at the tombstone end the hold is deleted. No run starts and nothing is settled.
- **RD-9.**
  - With the request key rotated (old key retired), the request still opens.
  - Past the hold's own expiry but not the plan's, a re-dispatch runs with `notAfter` equal to the plan's expiry (captured from the start batch).
  - The retention: nothing 1 ms before it; at it, once, with no event. The tombstone is `uncertain`, `tombstoneUntil` = now + 24 h, the request and result are deleted, and `dead_letter.expired` is recorded.
  - Byte scan: neither salt nor the key appears anywhere in the store.
  - Then: a re-dispatch gets `request_deleted`; the caller through another client and through an issuer-less delegation hop gets `self_approval`; settling with the persisted digest works, and the earlier execution can still be settled.
- **RD-10 (Phase 18 form).**
  - A retired content key is refused at key load (D-18-43).
  - A copy without the old request key: the view has no request or key, the list can't name the hold, and a re-dispatch gets `request_key_unavailable`.
  - With the old key retired in the ring: the view shows the same idempotency key, the list shows the hold, and a settle works.
- **RD-11.**
  - Build mode: the first run and two re-dispatches all carry one key, and the arguments are byte-identical with no key. An upstream deduplicating by the key records one effect; the final check-back returns `effect 1`. The key was in the view only: not in any answer to the agent, event or evidence. After the retention it is gone from the store.
  - Wrap mode: the first run and a re-dispatch send one `mcpack/idempotency-key` and their own `mcpack/execution-id` in `_meta`, never in the arguments.
  - RT-11: 10,000 holds (over 313 callers of 32 each), all keys distinct, neighbours by hold ID included. None equals the first 128 bits of sha256, sha384 or sha512 of the hold ID under six labels and three framings. About 6.7 s.
- **RD-12.** Hourly and daily caps. Charged at t; the hour rolls over; a 5,000 charge lands in the new hour. Settle as not done: the hourly window stays at 5,000, and the daily one drops from 25,000 to 5,000.
- **RD-13.** Settled not done, then a 9,000 direct call, then the late success. It is charged again even past a 25,000 cap (the window reads 29,000) and the plan reads 2 calls and 29,000. The hold is `completed`, the evidence `hold.completed` + `settlement.contradicted`, the view flags `contradicted`, and the check-back returns the late result. A tool error from a `once` tool: an uncertain dead letter (`tool_error`) with its error kept. Settling it as done deletes the error, and the check-back gives the status.
- **RD-14.** A caller with 8 delegation hops of 256-byte subjects, and facts at their cap (1,023 bytes, written into the record). Seven re-dispatches give 8 executions with the record under 16 KiB; a ninth is `attempt_limit`. Each execution is then settled in turn. Earlier ones leave the hold uncertain with its request; the last ends it and deletes the request. The record is still under 16 KiB.
- **RD-15.**
  - Without a proof, the ops role gets `override_required`, with or without a reason.
  - The override role gets `override_required` with no reason, a blank one, or 501 characters. These five refusals are recorded, and a day of time and sweeps settles nothing.
  - 500 characters including a U+200B: accepted, `override: true`, the reason stored with `\u{200b}`, the override operator named, and the usage released.
- **RD-16.**
  - A confirming verifier: accepted. It was given exactly the tool, `proofRef`, idempotency key and execution ID; the evidence has `proofVerified: true` and no override.
  - A verifier that says no, throws, hangs (its signal is aborted at the 20 ms test timeout) or answers a non-boolean: `override_required`, with `proofVerified: false` recorded.
  - The override role with a reason after a "no": an override with `proofVerified: false`.
  - No verifier for the tool: `override_required`.
  - After the retention, a confirming verifier is not asked, and only an override settles.
- **Also covered.**
  - The list: pages and cursor, odd filters take the default page, an unusable operator sees nothing, a settled hold leaves the list but keeps its view, a pending hold is no dead letter, and one past its tombstone is gone.
  - The view without its statement (plan changed or gone) and without its request (re-sealed); a plan-less hold's statement (`planScope: null`).
  - Settling an earlier execution while the latest runs, and the running one is `stale_execution`; a running execution has no error class in the view.
  - A missing operation record: the hold alone is settled. A store refusing that batch is an error.
  - A plan-less hold's re-dispatch (`notAfter` unbounded).
  - Unknown, non-string and unusable callers; an unmapped operator (recorded with no role); the attestation codes and an attestation carried unchanged; a tool without a dead-letter role.
  - A hold that keeps conflicting gives up (all three actions, and the missing-operation path). A refused re-dispatch whose record the store refuses is an error; a refused attempt whose record write throws keeps its answer.
  - `askProofVerifier` units; `quotas.release` declines a held call's operation.

## Deviations, and decisions for the CTO

1. **The plan's must-have line says "Settling as done needs a ProofVerifier or the override role".** ADR-003 §5.10 and ADR-004 (`DeadLetterAction.proofRef`, `ProofVerifier`, `override_required`) put proof and the override on settling as **not done**, and RD-15/RD-16 test that. Implemented per the ADRs; settling as done needs only the dead-letter role.
2. **The override role's reach.** A principal has one role (`RoleMapping`), so an operator holding the tool's override role must be able to reach the dead letter at all. The override role may view and take every action; the dead-letter role can't override. ADR-003 calls it "a role of its own that no approver or dead-letter role implies", and roles are matched exactly (no inheritance).
   - Open: `rulebook/validate.ts` (not in this plan's files) doesn't refuse an `overrideRole` equal to the dead-letter role or to an approver role. Suggest adding that.
   - 18-14's delivery adds only `deadLetter.role` to a dead letter's event audience; the override role hears nothing. Decide whether it should.
3. **The dead-letter role is per tool only.** ADR-003 allows a rulebook default; the signed-off rulebook has no such field. A hold whose tool has no `deadLetter` has no operator, including an engine hold on a tool without a rule (fail closed).
4. **The action log is a separate key** (`hold-action/<d>`), not fields on the hold record. `admit.ts`'s `worstHold` (not in this plan's files) sizes the hold record with today's `ExecutionRecord`. Putting the operator on each execution would grow the record by up to about 2 KB unaccounted, which is RT-22's failure mode. The log holds at most 15 entries (8 settles and 7 re-dispatches, about 4 KB) and is written in the same compare-and-set as the hold.
5. **A re-dispatch refused at the checks** answers `ok: true` with `refusal` (ADR-004 `DeadLetterActionResponse`) and is recorded in evidence only, not on the action log. So the same operator can try again once something changes, for example after a settle frees room (RD-6).
6. **RD-6's text** ("refused with `over_limits` until the operator settles the first as not done") holds only when the first execution is no longer the latest: settling the latest as not done ends the hold (§5.10 (b)). The test covers both readings (see RD-6 above).
7. **`stale_execution` against `already_decided`.**
   - `stale_execution`: an unknown or running execution, or for a re-dispatch any execution but the latest.
   - `already_decided`: a settled or finished execution.

   So the losing concurrent re-dispatcher gets `stale_execution`, as RD-7 allows.
8. **The tombstone after the retention ends** is §5.5's rule, with the retention end as the hold's end: the later of 24 h (result retention) after it and the plan's expiry plus 24 h. Read literally ("the later of the retention end and its plan's expiry plus the margin"), it usually ends the moment it starts, leaving no time to settle, which contradicts RD-9 and QA LOW-7. The retention end also deletes a kept error result, which is raw data, together with the request.
9. **A settle of the latest execution deletes a kept error result**, so the check-back gives the status (RD-3), not the error.
10. **The view shows the statement only when its rebuilt digest equals the persisted one.** Otherwise (the plan record changed or is gone) it is left out, never shown as something other than what was approved.
11. **`quotas.release` declines a held call's operation** (`keepUntil: null`): only a dead-letter action, under rule AR, settles one.
12. **Tests in Phase 18 form.**
    - RD-2's 401 is shown at the identity runtime; the HTTP adapter is 18-13's.
    - RD-8, RD-9 and RD-10's restart, `kill -9`, compaction byte scan, journal verification and switch forms, and RD-7's two-copy form, are Phase 19's.
    - RD-14 writes facts at their cap into the record: this rulebook's facts can't reach 1 KiB.
    - RT-11's 10,000 holds are spread over 313 callers, because a person's admission record keeps one entry per pending hold.
13. **Small refactors in service of the plan.** `actorRules` (rule AR rules 1 to 4, shared) and `openStoredRequest` (check 2, shared with the view). No behaviour change; the 18-11 tests are unchanged and pass.
14. **No raw-data retention cap.** ADR-003 says the dead-letter retention can't exceed the raw-data retention setting, which doesn't exist yet. `retentionDays` is taken as configured.

## ADR-004 change log for Phase 20 (D-18-14)

- **`ApprovalQueue`.** `deadLetters`, `deadLetter` and `act` are implemented. Pages default to 50 and hold at most 100; the cursor is opaque (a hold key's digest). `deadLetter` serves any hold that has been a dead letter, until its tombstone ends; `deadLetters` lists uncertain ones only. A malformed action is a `TypeError` (the approver API maps it to 400).
- **`DeadLetterView`.**
  - New fields: `holdId` and `tool`. Without them, a view whose statement is gone, and every list item, names nothing to act on.
  - `plan` is `PlanView | null`: null for a hold without a plan, and once the retention ended (the plan handle lives in the sealed request).
  - `role` is absent when the caller had none.
  - Each execution is the public `ExecutionRecord`.
- **`ExecutionRecord`.**
  - `chargedAt` is `reservedAt` (D-18-31).
  - New: `contradicted?: true`, the dead-letter view's flag for RD-13.
  - The stored form adds `opKey` (18-11), which is not shown.
- **`DeadLetterAction`.** `resultRef` and `proofRef` are 1 to 256 characters of `[A-Za-z0-9._:/-]`; `reason` is 1 to 500 code points, not blank, stored escaped. A field on the wrong action is rejected like an unknown key.
- **`DeadLetterActionResponse`.** A repeated re-dispatch echoes its `newExecutionId`. A re-dispatch refused at the checks answers `ok: true` with `status: 'uncertain'` and `refusal`.
- **`ProofVerifier`.** Configured per tool as `{ [tool]: ProofVerifier }` (`GateOptions.proofVerifiers`). Asked at most once per action. The input is frozen.
- **`ApprovalEvidence` on dead-letter records.** `approverKey` is the operator's keyed digest (`mcpack-approver-key-v1`). `proofVerified` is present only with a `proofRef`. `override` and `reason` are present only on an override. Refused attempts carry `actionDigest` = the unchained placeholder.
- **Evidence rules (new).**
  - Actions: `dead_letter.settled_done`, `dead_letter.settled_not_done`, `dead_letter.proof_verified`, `dead_letter.override`, `dead_letter.redispatched`.
  - Refusals: `dead_letter.override_required`, `dead_letter.request_deleted`, `dead_letter.attempt_limit`, `dead_letter.stale_execution`, `dead_letter.already_decided`, `dead_letter.stale_statement`, `dead_letter.not_verified`, `dead_letter.tenant`, `dead_letter.role`, `dead_letter.unknown_hold`, `dead_letter.self_approval`, `dead_letter.identity_ambiguous`, `dead_letter.attestation_invalid`, `dead_letter.attestation_too_large`.
  - The sweep: `dead_letter.expired`.
  - Late results: `hold.after_settled_done`, `hold.after_settled_not_done`, `settlement.contradicted`.
  - A re-dispatch refused at the checks: `hold.<refusal>` plus the runner's rule.
- **`Hold`.**
  - `deadLetterUntil` stays on a hold that has been a dead letter until the record is deleted (18-14 reads it).
  - The retention end sets `tombstoneUntil` on an `uncertain` hold.
  - A dead letter's actions live at `hold-action/<d>`, outside the record.
- **`OperationRecord.keepUntil`** is `number | null`. Null means a held call's execution, deleted with its hold.
- **Hold events.** A dead letter's retention end emits none: the status stays `uncertain`.
- **Internal.**
  - `GateOptions.proofVerifiers` and `proofVerifierTimeoutMs`.
  - `HoldMetrics.deadLetters`, `SweepReport.deadLetters`, `HoldStoreOptions.deadLetterMs`.
  - `RunAttempt.executionId`; `RunAttempt.decided` is optional.
  - `actorRules`, `openStoredRequest`, `actionKeyOf`, `deadLetterRetentionMs`, `askProofVerifier`, `createDeadLetters`.

## Public API additions

- **Types from the package entry, with ADR-004's names:** `DeadLetterView`, `DeadLetterAction`, `DeadLetterActionResponse`, `DeadLetterRefusal`, `ExecutionRecord`, `ExecutionErrorClass`, `ProofVerifier` (`src/approvals/dead-letter.ts`), and `Requester` (`src/approvals/statement.ts`).
- **`ApprovalQueue`** (already exported) gains `deadLetters`, `deadLetter` and `act`.
- No new runtime exports, dependencies or environment variables.

## Carry items for 18-13 and later

- **18-13 (`src/serve.ts`).**
  - Put the `ApprovalQueue` (now with the dead-letter methods) on the MCPack handle.
  - Add a public config field for proof verifiers, for example `config.proofVerifiers: { [tool]: ProofVerifier }`, passed to `GateOptions.proofVerifiers`. Validate that each named tool exists and has `deadLetter`.
  - The override role and the retention already come from the rulebook (`deadLetter.overrideRole`, `deadLetter.retentionDays`), so they need no `serve.ts` wiring.
  - The approver API's dead-letter endpoints:
    - a `TypeError` is 400;
    - the refusals take ADR-004 decision 10's HTTP statuses;
    - "kept changing" and store errors are 503.
- **18-13, hold events.** Wire the delivery duty with `deadLetterRoles: (tool) => deadLetterRolesOf(rulebook, tool)` (review round 1).
- **Board (raised by the CTO).** Whether an override role may also be an approver role or another tool's dead-letter role. Review round 1 enforces only the narrow form: not the tool's own dead-letter role.
- **Phase 19.**
  - RD-7 across two copies.
  - RD-8 across restarts and `kill -9`.
  - RD-9's journal byte scan after compaction.
  - RD-10's hash-method and content-key switches with the `carried` list.
  - The raw-data retention cap on `retentionDays`.
  - The list scans every hold; an index of dead letters would help.
- **18-21 upgrade notes.** The dead-letter API and types. A run's operation record now lives as long as its hold.

## Gates (Node 22.23.3, branch head)

- `npm run typecheck`, `npm run typecheck:test` and `npm run build` pass. `cmp README.md docs/docs.md` reports no difference.
- `npm run test:coverage`: 58 files, 2,750 tests pass (30 new).
  - Statements 99.80% (6,084 / 6,096; baseline 99.75%), branches 98.66% (4,657 / 4,720), functions 99.59%, lines 99.98%.
  - The 12 uncovered statements are all in files this plan doesn't touch.
- `npm --prefix packages/mcpack-oidc run test:coverage`: 416 tests, 100% statements (unchanged).
- The plan's verify loop passes: every ID from RD-1 to RD-16 is present.
- `npx tsx test/harness/ph2-timing.ts` exits 0 (PASS).
- `npx tsx test/harness/latency-v2.ts --gated --quick` exits 0. Quick runs are not judged.
  - Gp′ − B1′ HL: 0.245 ms (N=1), 21.243 ms (N=32).
  - G0′ − B1′ HL: 0.124 ms and −0.732 ms.
  - 18-11's quick run was 0.23 / 22.446 and 0.044 / −1.427 ms. This plan adds nothing to an ordinary call's path.
- The privacy grep over the changed files and the commit messages prints nothing. There are no absolute local paths.

## Review round 1 (CTO review)

The deviations and the override role's reach were accepted. 18-13 takes the `serve.ts` items: the queue on the handle, the public proof-verifier config, and the approver API's 400, refusal and 503 mapping.

### What changed

1. **The base merged in** (9999f0d). `feat/18-gate-pipeline` at 92de9d9, with 18-14, merged with a normal merge commit (no rebase).
   - The one conflict, in `src/index.ts`, is resolved by keeping both export blocks: 18-12's dead-letter types, then 18-14's hold-event exports.
   - Before the merge commit, the merged tree typechecked and `hold-events`, `dead-letter` and `holds` passed together (88 tests).
2. **A dedicated override role** (7e8df0e; ADR-003 board decision 15). `src/rulebook/validate.ts` refuses, at startup, a tool whose `deadLetter.overrideRole` equals its own `deadLetter.role`, in the existing validation style:
   - the message: `MCPack: config.rulebook.tools["<tool>"].deadLetter.overrideRole is "<role>", the same role as deadLetter.role; overrides need a dedicated role (ADR-003 decision 15).`
   - No other rulebook change. The broader rule (no approver role, and no other tool's dead-letter role) is the board's question.
3. **Dead-letter events reach the override role** (a115767). 18-14's `HoldEventDeliveryOptions.deadLetterRole?: (tool) => string | undefined` is now `deadLetterRoles?: (tool) => readonly string[]`. Every role it returns joins a dead letter's audience.
   - `deadLetterRolesOf(rulebook, tool)` (new export in `src/approvals/dead-letter.ts`) gives those roles: the dead-letter role, plus the override role when set, and none without `deadLetter`. The dead-letter actions use the same function, so who may act and who hears the events stay one definition.
   - The module doc is updated. Nothing calls the option yet (18-13 wires it).
   - 18-14's test moves to the new option, in this commit, since the old name no longer compiles.

### Tests

- **`test/rulebook.test.ts`, new.** `RB-7: an override role that is the tool's own dead-letter role is refused, naming the tool path (ADR-003 decision 15: a dedicated override role); a distinct one loads`.
- **`test/hold-events.test.ts`, changed.** The dead-letter audience test now also has an override-role subscriber, which gets exactly the dead-letter role's events: `hold_1`'s `hold.uncertain` and `hold.completed`, then `hold_3`'s events once it is a dead letter. Its title names both roles.
- **`test/dead-letter.test.ts`, new.** `deadLetterRolesOf`: both roles, one, or none (no `deadLetter`, an unknown tool, no rulebook).
- Each of 7e8df0e and a115767, checked out alone, typechecks (source and tests) and passes the suite (59 files, 2,774 tests).

### Gates (Node 22.23.3, head 4792768)

- `npm run typecheck`, `npm run typecheck:test` and `npm run build` pass. `cmp README.md docs/docs.md` reports no difference.
- `npm run test:coverage`: 59 files, 2,776 tests pass.
  - Statements 99.81% (6,449 / 6,461), branches 98.69% (4,904 / 4,969), functions 99.61%, lines 99.98%.
  - The same 12 uncovered statements as before, all in files this plan doesn't touch.
- `npm --prefix packages/mcpack-oidc run test:coverage`: 416 tests, 100% statements (unchanged).
- The verify loop, with every ID from RD-1 to RD-16 plus EV-1 and EV-2, passes.
- `npx tsx test/harness/ph2-timing.ts` exits 0 (PASS).
- `npx tsx test/harness/latency-v2.ts --gated --quick`, two runs, both exit 0. Quick runs are not judged.

  | Run | Gp′ − B1′ HL, N=1 | N=32 | G0′ − B1′ HL, N=1 | N=32 |
  |---|---|---|---|---|
  | 1 | 0.538 ms | 23.005 ms | 0.28 ms | −0.981 ms |
  | 2 | 0.349 ms | 22.257 ms | 0.141 ms | −0.249 ms |

  Nothing in this round is on a call's path (a startup check and the event audience).
- The privacy grep over the changed files and every commit message prints nothing. There are no absolute local paths.
