---
phase: 18-gate-pipeline-and-declared-plans
plan: 11
status: complete
requirements: [R-6, R-25, R-27, R-28, FU-11, FU-13]
decisions: [D-18-19, D-18-41, D-18-42, D-18-46, D-18-49]
---

# 18-11 Summary: run on approval (rule AR, ApprovalQueue, CallerStatusCheck, sealed results)

Branch `feature/18-11-run-on-approval`, from `feat/18-gate-pipeline` at 74efb5c. Node 22.23.3.

| Commit | What |
|---|---|
| 3494047 | `feat(18-11): hold statements and rule AR` |
| 0bf0484 | `feat(18-11): the approval queue and run on approval` |
| 013e772 | `test(18-11): rule AR and the approval queue` |
| 839bf5e | `test(18-11): run on approval` |
| 34f9730 | `docs(18-11): summary` |
| d30867c | `fix(18-11): clean up plan holds; rule AR's check order` (review round 1) |
| 68d902f | `test(18-11): plan-hold cleanup` (review round 1) |

The commits follow the code's layers, not the two tasks: the queue's approval path calls the run, so the queue and the run land in one commit (see Deviations, item 1). Each commit typechecks and passes the suite on its own.

## Task 1: rule AR and ApprovalQueue

### What changed

- **`src/approvals/statement.ts`: the single source of a hold's statement** (carry item, CTO review of 18-10).
  - `HoldStatement`, `holdStatement(input)` and `statementDigestOf(statement)`: a pure function of the hold record and the request as shown to the approver (its salted `requestDigest` and `requesterDigest`, and the plan's scope). The digest is `sha384` over the canonical JSON.
  - Hold admission (call holds) and `declare_intent` (plan holds) compute it once, when the hold is made. It is persisted as `statementDigest` on the hold. Rule AR checks every decision against that persisted value.
  - 18-13's approver view rebuilds the same statement from the hold record, the sealed request and the plan record, and gets the same digest. A test does exactly this, for a call hold and a plan hold.
  - `SignedAction`, `signedAction()` and `actionDigestOf()`: the gate records each decision's `actionDigest`, so a signature over one action verifies against exactly one recorded decision.
- **`src/approvals/rule-ar.ts`: rule AR, rules 1 to 6.**
  1. **A verified approver.** A static approver principal is accepted only with `developerApprover`.
  2. **The same tenant.** A principal or a hold without a tenant matches nothing.
  3. **The hold's role.** For a call hold, its `approverRole` or one of its `alsoApprovedBy`. For a plan hold, one of its required roles. No inheritance. Rules 1 to 3 all answer `not_found`.
  4. **No self-approval** (carry item 4). Both sides are compared as keyed digests under the content key, the same `callerKeysOf` digests the hold stores for its caller:
     - the person key;
     - the token's own issuer and `sub`;
     - every delegation hop, as issuer and subject;
     - the client ID;
     - the ambiguity rule. When the tokens' issuers differ and an issuer-less hop on one side has the subject of a member on the other side, the decision is refused as `approval.identity_ambiguous`. To support this, `callerKeys` gains the issuer's digest and each member's subject alone.

     A denial of one's own call is accepted (AP-13).
  5. **Pending, unexpired, and the current statement digest.**
  6. **The first decision wins.** The same decision repeated by the same approver gets the current status.

  The attestation must be base64url and at most 4 KiB. It is never cut.
- **`src/approvals/queue.ts`: `createApprovalQueue`, with `decide(approver, holdId, request)`.**
  - Every refused attempt writes an `approval` record: the approver's keyed digest, role and kind, and the rule.
  - **A call hold, denied.** One batch makes the hold `denied` and deletes its stored request and dedupe entry. It writes the `approval` record and a `hold.decided` event.
  - **A call hold, approved.** The decision goes to the run (task 2). Its own parts ride in the run's start batch, or in the batch that refuses the run:
    - the grant (`ApprovalGrant` at `hold-grant/<d>/0`, `expect: 0`);
    - the `approval` record, carrying the attestation unchanged and the `actionDigest`;
    - the dedupe entry's deletion;
    - the hold's release from the pending-hold count (D-18-49).
  - **A decision after the hold's expiry.** The answer is `expired`, and the hold becomes `expired` in the same batch.
  - **Retries.** A version conflict decides again from a fresh read, up to `DECIDE_ATTEMPTS` = 128.
- **D-18-42, plan holds.**
  - The plan-hold record now has everything rule AR needs: the caller's tenant, `callerKeys` and `statementDigest`, plus its `decisions`, `planId`, `contentHash` (the keyed hash of the canonical plan request) and `policyHash`.
  - Its stored request is sealed at `hold-request/<d>`: the caller, the role, and the requester salt and digest (ADR-003 §5.3).
  - Its `hold.created` and `hold.decided` events carry every role (`approverRoles`). They are built as `PlanHoldEvent`, and the `HoldEvent` type is unchanged.
  - **Approval.** Each required role approves once, with its own grant (`hold-grant/<d>/<role index>`). An approval that leaves other roles to go answers `pending`. The last one approves the hold and the plan in a batch whose `notAfter` is the plan's expiry (L-13).
  - **Denial.** A denial by any required role denies the hold and closes the plan.
- **D-18-49.** `releaseHold(user, until)` in `src/plans/admission.ts` takes one entry out of the person's pending-hold list. The entry is a call hold's `expiresAt`, or a plan hold's `countsUntil`.
  - **When.** It is applied in the same batch as an approval: a call hold's start batch, or the batch that refuses the run (a person approved it), or a plan hold's last approval.
  - **What keeps counting.** Denied and expired holds keep counting until their original end. For a plan hold, that is at least 15 minutes.

### Tests: `test/approval.test.ts` (40)

- **AP-1.** The call runs once.
  - Evidence names the approver by keyed digest and the caller by principal digest.
  - A 4 KiB attestation appears unchanged in the grant, the `approval` record and the `authorized` record. Each record is under 16 KiB, also with 6 KB of raw arguments added.
  - Other characters give `attestation_invalid`; 4,097 bytes give `attestation_too_large`.
- **AP-2.** Another role gets `not_found`, the hold is unchanged, and a refused-attempt record is written.
  - Also covered: unknown, garbage and non-string hold IDs; an unusable approver; malformed requests (`TypeError`).
  - A static approver is refused unless the developer approver is enabled.
- **AP-3.** The same person gets `self_approval`. With self-approval allowed for the role, the approval goes through with `selfApproval: true`.
- **AP-4.** Another OAuth client of the same person gets `self_approval`.
- **AP-5.** Every overlap case is checked, including NEW-M2's person claim that isn't `sub`. Also: the ambiguous issuer-less hop, both ways, and a shared client ID. Through the gate, the evidence rules are `approval.self_approval` and `approval.identity_ambiguous`.
- **AP-8.** A denial: the hold is `denied`, nothing runs, and the check-back says "not approved". The stored request and the dedupe entry are deleted. A later decision gets `already_decided`; the same denial repeated gets the status.
- **AP-9.**
  - A stale digest gets `stale_statement`.
  - The digest changes with every requester field (issuer, subject, client ID, each hop, the salt) and every plan-scope field (tools, limits, expiry).
  - A plan hold's statement binds the plan's tools, limits, expiry and roles.
  - An approval and a denial of one statement have different `actionDigest`s, and so do two re-dispatches naming different executions.
  - A test ed25519 signer's signature over one `SignedAction` verifies against exactly one of two recorded decisions of the same statement.
  - The persisted digest equals the one rebuilt from the record, the sealed request and the plan.
- **AP-11.** An approval after expiry gets `expired`. The hold becomes `expired`, with its evidence and its `hold.expired` event.
- **AP-13.** The caller in the approver role denies their own call: accepted.
- **AP-14.** A hook that says inactive: `ok: true`, `refused`, `caller_inactive`, followed by `hold.completed`. A hook that times out: `caller_check_unavailable`, no grant, and a later approval goes through.
- **AP-15** (through the real token mapping with the identity kit).
  - Another tenant gets `not_found`.
  - Two issuers in different namespaces with the same tenant label are different tenants. Two issuers in one namespace are the same tenant.
  - A principal without a tenant, and a hold whose caller has none, match nothing.
  - An empty or missing tenant claim is refused (401).
- **AP-16.** Two clients of one person at a pairwise-`sub` provider (same `oid`) get `self_approval`.
  - The pending-hold limit is shared across the two clients.
  - A token without the person claim is refused at both endpoints.
  - Startup refuses an issuer without a person source, and `sub` as the person claim of a pairwise-only issuer.
- **D-18-42.**
  - Partial and full approval, with grants per role and events carrying every role.
  - A role outside the required ones gets `not_found`. Another member of a role that already decided gets `already_decided`.
  - Denial after a partial approval: the plan is closed.
  - A single role. An approval after the plan's expiry. A plan that is gone. A plan approval waiting at the lock past the plan's expiry (`notAfter`).
- **D-18-49.**
  - An approved call hold stops counting.
  - Denied and expired holds keep counting until their end.
  - An approval refused at run time still releases the hold.
  - A plan hold counts at least 15 minutes, stops counting on its last approval, and keeps counting when denied or expired.
  - `releaseHold` unit cases.
- **The caller-status runner**: every answer class, the timeout's abort, and 30 s reuse.
- **Store conflicts and refusals.**
  - A refused-attempt record that can't be written.
  - A denial that conflicts once (decided again), that the store refuses (an error), and that conflicts every time (gives up after 128 attempts).
  - A refused run's batch that conflicts.
  - A plan approval the store refuses.
  - An expiry batch that conflicts, and one that fails.
- **Edges.** A hold past its tombstone; a missing dedupe entry; a missing or empty admission record; a tenantless plan hold; a plan hold whose request can't be sealed (`plan.seal_limit`).

## Task 2: run on approval

### What changed

- **`src/approvals/run.ts`, `createRunner`.** `attempt()` is one pass of ADR-003 §5.4's checks 2 to 7 and the start batch.
  - **Check 2: the stored request.**
    - A key ID this copy lacks refuses the decision: `request_key_unavailable`, and the hold stays pending.
    - A request that doesn't open, isn't a request, or doesn't match the hold's tool and keyed content hash refuses the run: `request_unreadable`.
  - **Check 3: `CallerStatusCheck`** (`src/approvals/caller-status.ts`). It is asked about the stored principal, with the tool and the stored role.
    - It runs before the caller's turn, outside any write.
    - The timeout is 5 s, after which the hook's signal aborts.
    - `false` refuses the run (`caller_inactive`). A throw, a non-boolean answer or a timeout refuses the decision (`caller_check_unavailable`, evidence `caller.check_failed`).
    - One answer is reused for up to 30 s of gate time across one decision's retries.
  - **Checks 4 and 5.** The hold's policy must be the current one (`policy_changed`). The tool must be visible to the stored principal's current role (`tool_not_available`).
  - **Checks 4 to 7 and the start batch** run inside the caller's turn (D-18-46). The run enters at the head of the person's line and is never refused for a full line (`ReservationQueue.enter(person, { front: true })`). It leaves the turn before dispatch.
    - **The plan.** The hold's own plan is found by the caller's `plan_handle`, now kept inside the sealed request. It is checked through the plan store's own `check()`, so only `hold.planId` is ever charged.
    - **Limits.** The plan's limits and the rolling caps must have room (`over_limits`).
    - **Check 7, the rules.** The static `forbiddenFor` rule for the stored role, then the rule engine and the configured engine, on the stored request with the stored principal and role.
      - An `allow` passes.
      - A `deny` refuses (`rules_changed`).
      - A `hold` passes only when its fired rules, as a set, and its approver role equal the recorded ones. This is FU-13's strictness, documented in the run's JSDoc.
      - An engine error or timeout refuses the decision (`engine_unavailable`).
  - **The start batch** goes through `Quotas.reserveRun` under one compare-and-set, with `notAfter` the earlier of the hold's and the plan's expiry. It writes:
    - the hold's move to `executing`, with an execution: ID, attempt, deadline, `opKey`;
    - the reservation, an operation record named by the execution ID;
    - the decision's own parts;
    - the `authorized` record, carrying `holdId` and the approval;
    - `hold.decided`.

    A conflict, or `notAfter`, starts again from check 1.
- **Dispatch.** The gate runs the stored request with the hold's `mcpack-idk2-` key.
  - In build mode, the handler context has the stored principal and role, `trigger: 'approval'`, `holdId`, `executionId`, `attempt`, `decisionId` and `idempotencyKey`.
  - In wrap mode, the wrapped server's `_meta` carries `mcpack/idempotency-key` and `mcpack/execution-id` (`EXECUTION_META_KEY`), never the arguments.
  - The run has its own abort signal, aborted only at the handler timeout. The default timeout is 30 s for a tool without a rulebook entry (a hold made by a configured engine).
- **Settlement.** One durable batch settles the execution and its operation together (`Quotas.settleOperation` plus `HoldStore.executionParts`). It reads `sideEffects`:
  - a result: `completed`, stored (capped at 8 KiB, marked `truncated` with its full length);
  - a tool error result:
    - `none`: `failed`, stored, usage released;
    - `once` or `retryable`: `uncertain` (`tool_error`), stored for the operator, and a dead letter (the request is kept, `deadLetterUntil` is 7 days, `hold.uncertain`);
  - no answer within the handler timeout:
    - `none`: `failed` with a fixed text, usage released, no dead letter and no `hold.uncertain`;
    - otherwise: `uncertain` (`handler_timeout`), still reserved, a dead letter;
  - a late result settles its own execution (`running` or `uncertain`). It changes the hold, deletes the request and stores the result only when that execution is the latest (red team RT-21).
  - **Order.** One execution's settlements run one at a time, in order. Without this, a late result arriving while the timeout's own write waited at the lock could be overwritten with `uncertain`. A test proves it: it fails without the ordering.
- **Sweep.** It marks an `executing` hold `uncertain` (`copy_died`) once its latest execution is past its deadline: the handler timeout plus 5 s.
- **FU-11.** `StagedCall.ownOperations`: a run passes its hold's earlier executions' operation keys. The usage read takes their still-live charges out of the cumulative `usage/` windows the rules re-check. Rolling caps still count them.
- **D-18-41.** When a cap-derived plan limit or a rolling cap refuses a run, the approver is told `over_limits`. The hold is marked `genericAnswer`, so the agent's check-back gets the generic refusal, never the hint.
- **Gate (`src/gate.ts`).**
  - One `ReservationQueue` is shared by the pipeline and the runner.
  - `Gate.approvals` (the `ApprovalQueue`) and the internal `Gate.runsIdle()`.
  - `HoldMetrics.uncertain`.
  - New `GateOptions`: `approverResource`, `callerStatus`, `callerStatusTimeoutMs`, `developerApprover`, `selfApprovalRoles`.
- **Hot path.** An ordinary call allocates nothing new: no Map and no array spread unless the call is a hold's run.

### Tests: `test/run-on-approval.test.ts` (37)

- **RA-5.** The `approval` and `authorized` records are in the store when the handler runs; `completed` follows.
- **RA-8.**
  - The run goes ahead with the caller's token a day expired, under the stored principal.
  - The handler context: `trigger`, the IDs, the `idk2` key, frozen.
  - The idempotency key appears nowhere in clear in the store.
  - Check-backs return the stored result, and nothing runs twice.
- **RA-6 (state view).** The stored request is gone once the hold is final (completed, denied), and still there while it is pending. H-2's run part: only the hold's own plan is charged, once.
- **RA-2.** A timeout: `uncertain`, still charged, a dead letter with its request, `hold.uncertain`, and the check-back says so. Nothing ever runs it again: the same approval repeated gets the status, another gets `already_decided`.
- **RA-12(a).**
  - Execution 1 times out.
  - A simulated operator re-dispatch leaves execution 2 running.
  - Execution 1's late result settles execution 1 alone: the hold stays `executing`, the request stays, no result is stored, and the evidence says `hold.earlier_execution`.
  - Past execution 2's deadline, the sweep marks the hold `uncertain` (`copy_died`), and it stays re-dispatchable.
- **Late results.** A late result of the latest execution completes the hold. One arriving while the timeout's write waits at the lock settles after it.
- **RA-3.**
  - `none` with an error: `failed`, the exact stored error, usage released.
  - `once` with an error: `uncertain` (`tool_error`), the error stored, the request kept.
- **GN-4.**
  - `export_customers` (`none`) times out: `failed`, no dead letter, no `hold.uncertain`, usage released, the fixed text. A late answer changes nothing.
  - A 20 KB export is stored cut to 8 KiB with the documented marker and its full length.
- **H-1.** A closed plan, or a plan record whose expiry passed while the hold is live, gives `plan_expired`. Nothing runs and nothing is charged. After the plan's own expiry, the hold reads `expired`.
- **H-4.** A second gate over the same store and keys, with a changed rulebook: `policy_changed`, and the check-back gives the expired hint.
- **H-8.** `caller_inactive`: nothing runs, no operation record, evidence `caller.inactive`, and the check-back gives the generic refusal.
- **H-9.** A throwing hook: `caller_check_unavailable`, no grant, pending, evidence `caller.check_failed`. A later approval goes through.
- **H-10.**
  - The hook gets the stored principal, the tool and the stored role, never inside a commit.
  - A hold changed while the hook ran: the decision starts again, with one run.
  - 100 forced conflicts: the hook is called once. Spread one second of gate time apart, it is asked at 0, 30, 60 and 90 s.
- **H-11.** No hook: the call runs with the token long expired.
- **H-12.**
  - The engine now denies: `rules_changed`, the fixed check-back text, nothing charged.
  - The identical hold: runs. Another rule set, or another role: `rules_changed`.
  - The cumulative window moved while pending, so the fired rules grew: `rules_changed`.
  - A hook that says no: `caller_inactive`.
  - An engine that throws, or times out (fake timers): `engine_unavailable`, the hold pending, then a normal decision.
- **Checks 5 and 6.**
  - A changed role mapping: `tool_not_available`.
  - A requested plan limit spent: `over_limits`, with the hint on the check-back.
  - A cap-derived limit, or a rolling cap: `over_limits` to the approver, the generic refusal to the agent.
- **Check 2 and check 7 with re-sealed requests.** As only the key holder could, under the request's own associated data:
  - a request whose content hash or tool doesn't match: `request_unreadable`;
  - a stored role the rulebook forbids: `rules_changed`;
  - a plan handle that isn't the hold's plan, or none: `plan_expired`;
  - a key ID this copy lacks: `request_key_unavailable`;
  - another hold's sealed request: `request_unreadable`;
  - a missing request: `request_unreadable`.
- **RA-1 (single copy).**
  - Two approvers at once, with 100 concurrent check-backs: one effect, one `executing` transition, one grant.
  - A stale budget: another writer spends the plan's last call while the start batch waits at the lock. The batch conflicts, re-checks and gives `over_limits`.
  - A start batch reaching the lock past the hold's expiry is refused by `notAfter`, and the decision answers `expired`.
- **RA-9 (in-memory bytes).** Holds with low-entropy arguments are approved, denied and expired. After that:
  - no salt and no idempotency key appears in clear;
  - a target value appears only inside `facts`;
  - no unkeyed sha384 digest of the arguments or the canonical request exists, for amounts 0 to 20,000 and four invoice IDs;
  - no unkeyed sha256, sha384 or sha512 digest of the requester exists;
  - no statement rebuilt from a guess without the salts reproduces a persisted digest.
- **FU-11.**
  - The usage hook with the hold's own operation left out gives the window as 0 (6,000 without).
  - A rolling cap still counts the first execution: under a cap of 11,000, a second 6,000 has no room.
  - The runner's re-dispatch form starts execution 2 of an uncertain hold that would otherwise be `rules_changed`. Both executions are charged.
- **Also covered.**
  - A store that refuses the start batch: `record_too_large` is a refused decision; anything else is an error.
  - An engine-held hold on a gate without a rulebook runs: no plan, the 30 s default timeout.
  - `executionParts` declines an unknown hold, an unknown execution, and a settled execution.
  - A declining settlement writes nothing.
  - The front-of-line turn.
  - Wrap mode's `_meta`.
  - The sweep leaves a run alone until its deadline.

## Carry items (18-CARRY.md)

1. **HoldStatement and `statementDigest`.** Owned here: `src/approvals/statement.ts`, exported from the module and from the package (`HoldStatement`, `SignedAction`, `PlanScope` types). The module comment states the contract for 18-13.
   - Computed at creation and persisted: call holds in `admit.ts`, plan holds in `plan-store.ts`.
   - Rule AR compares a decision against the persisted digest.
   - A test rebuilds both kinds of statement from the record, the sealed request and the plan, and gets the persisted digest.
2. **D-18-42.** Plan holds record every role and every decision, and need an approval from each distinct role. A denial by any role denies. The record and its events carry all roles.
3. **D-18-49.** `releaseHold` runs in the batch of an approval (including an approval refused at run time). Denied and expired holds keep counting until their original end; a plan hold at least 15 minutes.
4. **Self-approval by digests.** Both sides go through `callerKeysOf` under the same content key. The hold stores the caller's at creation, and the check computes the approver's.

## Deviations, and decisions for the CTO

1. **Commits by layer.** The queue's approval path needs the run, and the run needs `reserve.ts`'s new entry points, so a task-1-only commit wouldn't compile. The commits are: the data model and rule AR; the queue with the run and the wiring; then each task's tests.
2. **`plan-store.ts` beyond D-18-42 and D-18-49.** To let rule AR decide a plan hold at all, plan holds also carry the caller's tenant, `callerKeys`, `statementDigest`, a sealed request and `decisions`.
   - The sealing comes in through a new `PlanStoreOptions.holds` (resource, `sealRequest`).
   - `requesterOf` moved here from `admit.ts` so both kinds of hold digest the requester the same way.
   - Also new: `admissionKeyOfPerson` (D-18-49) and `planHoldEvent`.
3. **Not done: these need `src/serve.ts`, which is outside this plan's files.**
   - **The handle.** ADR-004 decision 6 puts `ApprovalQueue` on the MCPack handle. It is on the `Gate` (`gate.approvals`). Putting it on the handle is one line in `serve.ts` plus `MCPackHandle.approvals` in `types.ts`; 18-13, which changes `serve.ts`, could do it.
   - **Configuration.** The caller-status hook (a public `config.callerStatus`) and the statement's `resource` (`identity.resources.approver`) are gate options only. Until `serve.ts` passes them, served deployments run without a hook, and statements name `urn:mcpack:approver`.
4. **Not done: allowing self-approval per role in the rulebook (AP-3's second half).** The signed-off rulebook has no such field. It is the internal `GateOptions.selfApprovalRoles`, which AP-3 tests. A rulebook field needs `src/rulebook/{types,validate}.ts`, the policy hash and board sign-off.
5. **FU-13 in the docs.** The strict re-check is documented in `run.ts`'s JSDoc. The README and docs site are outside this plan's files, so I suggest 18-21's upgrade notes.
6. **A store failure in `decide`** (a non-version refusal, or 128 conflicts) throws `MCPack: the decision could not be recorded…` instead of adding an `ApprovalRefusal` value ADR-004 doesn't have. 18-13 can map it to 503.
7. **The sealed request keeps the caller's `plan_handle`.** It is deleted with the request. This lets the run re-check and charge exactly the hold's plan through the plan store's own `check()`. The hold record still names the plan by `planId` only.
8. **H-1.** A hold's expiry is capped at its plan's, so an approval after the plan's own expiry reads `expired` at check 1. `plan_expired` arises when the plan becomes unusable while the hold is live (closed, gone, or not the hold's), and is tested that way.
9. **H-12's "a hard rule now forbids".** Any rulebook change changes the policy hash, so it is `policy_changed` first (H-4). The static `forbiddenFor` re-check stays as defence in depth, and is tested with a re-sealed request.
10. **D-18-41.** A run refused by a secret limit (a cap-derived plan limit or a rolling cap) answers `over_limits` to the approver, and the generic refusal to the agent's check-back (`CallHoldRecord.genericAnswer`).
11. **Engine failure.** `engine_unavailable` is detected as `runEngine`'s fail-closed decision: the single rule `engine.timeout` or `engine.error`. An engine that returns exactly that by itself is also treated as unavailable, which still fails closed.
12. **A plan hold's partial approval** emits no event. `hold.decided` follows only an approval or a denial.
13. **`approverKey`** is a keyed digest of the approver's person key under the content key (label `mcpack-approver-key-v1`; D-18-43, one content key).
14. **Left for 18-12.**
    - A late result after an operator settlement (`settled_done`, `settled_not_done` plus the re-charge): `executionParts` declines executions that aren't `running` or `uncertain`.
    - A run's operation record lives 7 days while uncertain, the same as the dead-letter retention. Settling a tombstone after that (RD-9) finds no operation to release.
15. **Unchanged.** The reconcile carry item: runs never reconcile, because an execution ID can't come from a caller. (Plan holds are now swept; see Review round 1.)

## ADR-004 change log for Phase 20 (D-18-14)

- **`HoldStatement`.**
  - `planId` and `planScope` are nullable (a hold on a tool that needs no plan).
  - `planScope.limits` is per tool (G1).
  - A plan hold adds `approverRoles` (D-18-42).
  - `resource` defaults to `urn:mcpack:approver`.
  - `statementDigest` and `actionDigest` are sha384 over the canonical JSON.
- **`ApprovalGrant`.** `planId` is nullable. It is stored at `hold-grant/<d>/<index>`, one per decision (one per role on a plan hold).
- **`ApprovalQueue`.** Only `decide` so far. `list` and `get` come with 18-13, and the dead-letter methods with 18-12.
- **`ApprovalDecisionResponse`.** A partial plan-hold approval answers `status: 'pending'`.
- **`Hold` (call).**
  - `statementDigest` is now filled at creation.
  - New: `decided` (`RecordedDecision`), `deadLetterUntil` and `genericAnswer`.
  - `ExecutionRecord.opKey` is new.
  - `callerKeys` gains `issuer` and `alone`.
  - `StoredRequest.planHandle` is new.
- **Plan hold record.**
  - `status` is now `pending`, `approved`, `denied` or `expired`.
  - New fields: `tenant`, `callerKeys`, `statementDigest`, `decisions`, `contentHash`, `policyHash`, `planId`, `tool`, `finishedAt`.
  - It has a sealed request at `hold-request/<d>`: the principal, the role, and the requester salt and digest. It is deleted in the batch that ends the hold (review round 1).
  - Review round 1: `tombstoneUntil` and `sealedId` (the hold ID sealed under the request key, associated data `id:<hold key>`, as call holds keep it).
- **`HoldEvent`.** A plan hold's events carry `approverRoles` (D-18-42).
- **`MCPackHandlerContext`** gains `trigger`, `holdId`, `executionId`, `attempt` and `decisionId` (ADR-003 §5.4's names). Wrap mode adds `_meta['mcpack/execution-id']`.
- **`ExecutionErrorClass`.** `lost_reply` is used for a dispatch that throws.
- **Evidence rules.**
  - Approvals: `approval.approved`, `approval.approved_partly`, `approval.denied`, `approval.not_verified`, `approval.tenant`, `approval.role`, `approval.unknown_hold`, `approval.self_approval`, `approval.identity_ambiguous`, `approval.already_decided`, `approval.expired`, `approval.stale_statement`, `approval.attestation_invalid`, `approval.attestation_too_large`, `approval.request_key_unavailable`, `approval.engine_unavailable`, `approval.plan_gone`.
  - The caller-status hook: `caller.check_failed`, `caller.inactive`.
  - The run: `hold.run` (the `authorized` record), `hold.<refusal>`, `hold.request_unreadable`, `rules.forbidden`, `rules.deny`, `rules.other_hold`, `plan.not_the_holds`, `hold.completed` / `hold.failed` / `hold.uncertain` with `hold.<errorClass>`, `hold.earlier_execution`.
  - Plans: `plan.seal_limit`.
  - Plan holds (review round 1): `hold.expired` on the `expired` record of a plan hold that expired, by a decision or by the sweep.
- **Internal.**
  - `SweepReport.uncertain` and `HoldMetrics.uncertain`.
  - `GateOptions`: `approverResource`, `callerStatus`, `callerStatusTimeoutMs`, `developerApprover`, `selfApprovalRoles`.
  - `Gate.approvals` and `Gate.runsIdle`.
  - `Quotas.reserveRun`, `Quotas.settleOperation` and `operationKeyOf`.
  - `ReservationQueue.enter(person, { front })`, `dispatchReserved` exported, and `StagedCall.ownOperations`.
  - `PlanStoreOptions.holds` and `HoldStore.sealRequest` / `executionParts`.
  - Review round 1: `HoldStore.planExpireParts` / `planFinalTimes`, `planHoldFinalTimes`, `ReadPlanHold`. `HoldStore.holdIdOf` takes a call or plan hold. `SweepReport.expired` and `tombstones` count plan holds too.

## Public API additions

- **Types from the package entry, with ADR-004's names:** `ApprovalQueue`, `ApprovalDecisionRequest`, `ApprovalDecisionResponse`, `ApprovalRefusal`, `HoldStatement`, `PlanScope`, `SignedAction`, `CallerStatusCheck`, `HoldRefusal`, `HoldStatus`.
- **`MCPackHandlerContext`** (optional, present only on a run on approval): `trigger: 'approval'`, `holdId`, `executionId`, `attempt`, `decisionId`. `idempotencyKey` is now also set on runs (the hold's `mcpack-idk2-` key).
- **Wire behaviour:** wrap mode sends `_meta['mcpack/execution-id']` on a run.
- **No new runtime exports or functions** from the package entry, no new dependencies and no environment variables.

## Review round 1 (CTO review)

### What changed

- **Plan holds are cleaned up.** A plan hold's sealed request holds the caller's verified principal and the requester salt. It is now deleted in every batch that ends the hold:
  - `decidePlan` approved, and denied;
  - `expire()` for a plan hold;
  - the sweep's expiry.
- **The last approval of a plan hold whose plan is gone or no longer pending.** It used to answer `expired` and leave the hold `pending`. Now it expires the hold in the batch that records the attempt: the `approval` record (`approval.plan_gone`), the `expired` record, a `hold.expired` event with every role, and the request deleted. The hold keeps counting toward the pending holds (D-18-49).
- **The hold sweep handles plan holds.**
  - A pending plan hold past its `expiresAt` becomes `expired`, with the `expired` evidence record, a `hold.expired` event carrying `approverRoles`, and its request deleted. It is counted in `expired`.
  - A finished plan hold (approved, denied or expired) is deleted once its tombstone ends, together with its request and every grant (`grantKeyOf(key, i)` for each role index). It is counted in `tombstones`.
  - The call-hold tombstone delete is unchanged: request, result and grant 0.
- **The sweep needs a plan hold's ID** for its evidence and event, so plan holds now keep it sealed like call holds (`sealedId`, associated data `id:<hold key>`). That is a second seal at `declare_intent`. A plan hold made without sealing (a plan store built without `holds`, unit tests only) can't be named: the sweep skips it and counts an error, the same as an unreadable call hold.
- **A decision after a plan hold's tombstone** reads as `not_found`, as it does for call holds.
- **`rule-ar.ts`.** The module comment now says rule 6 is checked before rule 5, and why: a decided hold answers `already_decided`, or its status to a repeat, even after its expiry and whatever statement digest the late decision carries. The code order is unchanged.

### The tombstone end

A finished plan hold's tombstone ends at **the later of 24 h after it ended and its plan's expiry plus 24 h**. This is call holds' rule (`finalTimes`, ADR-003 §5.5 and decision 5), with the plan hold's own `expiresAt` as the plan's expiry; the 24 h are `resultRetentionMs` and `tombstoneMarginMs`.

- For an approved or denied plan hold, that is the plan's expiry plus 24 h.
- For one the sweep expires late, it is at least 24 h after the sweep.

`planHoldFinalTimes` computes it, and every batch that ends a plan hold stores it as `tombstoneUntil`.

The caller's tenant stays on the hold record until then (ADR-004 `Hold.tenant`; rule AR rule 2 needs it to answer `already_decided` rather than `not_found`), as it does on call holds.

### Tests (`test/approval.test.ts`, 4 new, 1 changed; 44 in the file)

- `R1-1: a plan hold approved, denied, or expired by a decision or by the sweep loses its sealed request in the batch that ends it`. It also checks the tombstone end, the sweep's `expired` evidence and its `hold.expired` event with `approverRoles`, and that the expired hold still counts (D-18-49).
- `R1-1: past its tombstone the sweep deletes a finished plan hold with its request and every grant; the hold ID is then unknown`. Covers an approved hold with two roles (two grants), a denial after a partial approval, and an expired hold. One millisecond before the end nothing is deleted and a decision gets `already_decided`; at the end it gets `not_found`, and the sweep leaves no `hold/` or `hold-grant/` key.
- `R1-1: once its plan holds are final, the store holds no raw field of the caller's principal and no requester salt; past the tombstone not even its tenant`. A byte scan over the whole store for the subject, client ID, delegation hop and issuer, and each hold's requester salt (read from the sealed request while it was pending).
- `R1-1: the sweep skips and counts a plan hold it can't name (made without sealing), and leaves an unfinished one alone`.
- Changed: `D-18-42: a single-role plan hold is approved by that role alone; …; a plan gone is never approved` now asserts that the hold is `expired`, its request is gone, the rule is `approval.plan_gone`, and a later denial gets `already_decided`.
- All five fail on the source before the fix (checked with the source stashed).

## Gates (Node 22.23.3, branch head)

After review round 1:

- `npm run typecheck`, `npm run typecheck:test` and `npm run build` pass. `cmp README.md docs/docs.md` reports no difference.
- `npm run test:coverage`: 57 files, 2,720 tests pass.
  - Statements 99.75% (5,763 / 5,777; baseline 99.72%), branches 98.66%, functions 99.57%, lines 99.93%.
  - Only the 14 statements uncovered before this plan remain.
- `npm --prefix packages/mcpack-oidc run test:coverage`: 416 tests, 100% statements (unchanged).
- Both verify loops pass: every listed test ID is present.
- `npx tsx test/harness/ph2-timing.ts` exits 0 (PASS).
- `npx tsx test/harness/latency-v2.ts --gated --quick` exits 0. Quick runs are not judged.
  - Head after review round 1: Gp′ − B1′ HL 0.23 ms (N=1) and 22.446 ms (N=32); G0′ − B1′ 0.044 ms and −1.427 ms.
  - Before review round 1: Gp′ − B1′ HL 0.340 ms and 23.661 ms; G0′ − B1′ 0.106 ms and 0.124 ms.
  - A/B, three quick runs each, Gp′ N=32: the base (74efb5c) gives 23.6 to 24.2 ms; this branch 21.8 to 24.8 ms. N=1: base 0.16 to 0.31 ms, branch 0.24 to 0.34 ms. The base is already over the 20 ms limit in quick mode on this machine.
- The privacy grep over tracked files and every commit message prints nothing. There are no absolute local paths.
