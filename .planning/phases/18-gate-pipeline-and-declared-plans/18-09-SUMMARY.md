---
phase: 18-gate-pipeline-and-declared-plans
plan: 09
status: complete
requirements: [REQ-v2-rolling-caps, REQ-v2-direct-call-reconcile, R-2]
---

# 18-09 Summary: reservations, rolling caps, cumulative windows, direct-call reconcile

## What was built

- `src/pipeline/rolling.ts`: usage windows as short lists of time buckets, each `max(1 s, window / 64)` wide, so a record never holds more than 65 buckets. A bucket counts while any part of it is inside the window, so a sum can run high by one bucket's width, never low. A release takes usage back from the bucket it was reserved in; once that bucket has left the window, the release changes nothing current (SP-3). Also `rollingCapsFor` (a cap's `roles` filter) and `capHasRoom`.
- `src/pipeline/reserve.ts`, `createQuotas({ store, contentKey, rulebook, policyHash, now? })`, which gives the stage hooks and the operator's release:
  - **`usage`, before stage 6.** Reads the call's canonical targets, one per element of an `each` target. A target that fails its pattern is refused at stage 5 (SP-4). Reads the cumulative window, keyed by (person, tool, target), or (person, tool) for a tool without a target (G8). The window is kept only for a tool with an `approvalThreshold`, over its hold window. Also reads the per-person rolling caps. The person is `userKey`, so plans and OAuth clients of one person share them. Stage 7's `CallContext.target` and `usedInWindow` are now filled from it.
  - **`reserve`, stage 9: one CAS batch per call.** The batch carries:
    - the plan's per-tool usage;
    - every usage window and rolling cap the call touches, under the versions stage 7 decided on;
    - the operation record;
    - the `authorized` evidence record, written durably before dispatch;
    - `notAfter` = the plan's expiry.

    A version conflict runs stages 6 to 9 again on fresh state, up to 64 attempts, so parallel calls can't each pass a check. Every target is charged the call's full measure.
  - **Settling.**
    - A result is `completed`, written without waiting for `fsync`.
    - No answer within the tool's `handlerTimeoutMs`, or a thrown error, is `uncertain` and stays reserved. For `sideEffects: 'none'` it is `failed` and released instead, and so is a tool error result.
    - A result that arrives after the timeout settles an `uncertain` operation as `completed`.
    - Results up to 8 KiB are kept for reconcile.
  - **`reconcile`, after stage 5, only when the request carries an operation ID.** Operation records are keyed by (principal, operation ID) under the content key.
    - `completed` or `failed`: the call gets the recorded outcome.
    - `uncertain`: the call claims the operation and dispatches it again with the same operation ID. Nothing is reserved twice, and `notAfter` is the plan's expiry.
    - In flight, released, or a different tool or arguments: the generic refusal.
  - **`release`.** An operator releases an `uncertain` operation, giving back its usage in the plan and the windows. The evidence record carries the operator's keyed digest only.
- `src/pipeline/stages.ts`:
  - `PipelineInput.operationId` is internal and set by MCPack. The caller's own `mcpack/` keys are still stripped (RA-11).
  - `StagedCall` gains `operationId`, `planHandle` and `usage`. `usage` is for 18-10's hold facts.
  - New hooks: `reconcile` and `usage`. `reserve` may now return a `ReserveOutcome`: `true`/`false` as before, `refused`, `retry`, `recorded`, or `reserved` with `timeoutMs` and `settle`.
  - Rolling-cap check 6: for a plan-gated tool, the refusal is the `over_limits` hint at stage 6; otherwise it is the generic refusal at stage 9.
  - Dispatch under a reservation is aborted at the handler timeout, and the request's abort is passed on.
- `test/support/counting-upstream.ts`:
  - A counting upstream with idempotent dedupe and hang/release, lost-reply, error-result and throw modes.
  - A real plan store, quotas and pipeline over one memory store, with a hand-moved gate clock.
  - A store whose next commit can be held at the write lock.
  - Nothing is synchronised by sleeps.

## Tests

- `test/reservation.test.ts` (26, including QU-4 through the default gate with `mcpack/operation-id`):
  - QU-1: 100 concurrent calls give exactly 10, at the pipeline and through `createGate` with the quotas as `hooks`.
  - QU-2: the rolling cap across plans and OAuth clients; the window rolls over; the generic refusal without a plan; a role-limited cap.
  - QU-3: a timeout stays reserved; operator release; a thrown error; `sideEffects: 'none'` timeout, throw and error result are failed and released.
  - QU-4: a recorded outcome; a late result; an uncertain operation completed with one effect; a retry while in flight; an expired plan; a mismatch; another principal.
  - QU-5, GN-7, and T-T1 (in-memory): held at the write lock past expiry is refused by `notAfter`; exactly at `expiresAt` the call is expired.
  - Edge cases: store failures, the operation-ID race, contention exhaustion, results not kept, window units.
- `test/split-action.test.ts` (7):
  - SP-1, SP-2 (including 20 parallel calls on one invoice: 1 allowed, 19 held), SP-3, SP-4.
  - GN-2: not in the plan; 3 × 20 to one domain is held at 60; per-element windows.
  - GN-3.

## Decisions and deviations (CTO-approved 2026-12-07)

1. **Live by default (CTO).** `src/gate.ts` builds `createQuotas` next to `createPlanStore` on the same store, content key and policy hash, and passes `hooks: { ...quotas.hooks, ...opts.hooks }`. A test can still replace any hook.
2. **Operation ID (CTO).** `Gate.callTool` takes an internal `opts.meta`. Its `mcpack/operation-id` (`OPERATION_META_KEY`, a string of 1 to 128 characters) becomes `PipelineInput.operationId`, directly and through `call_tool`.
   - The wire `tools/call` handler never passes the request's `_meta`, so a caller can't set the key (RA-11). MCPack's own runs (18-11, 18-18) will set it.
   - Without the key, the pipeline uses the call's fresh, random decision ID. That is the requested fresh ID per call, and it skips a reconcile read that could never match.
3. **Shared plan-store helpers (CTO).** `src/plans/plan-store.ts` exports `planKeyOf` and `principalDigest`, and `reserve.ts` uses them; the copied labels are gone.
4. **PT-1 updated (CTO).** In `test/plan-targets.test.ts`, the `invoice_id: 'xyz'` case now expects the generic refusal: SP-4 and ADR-003 §3a refuse a target that fails its pattern at stage 5. PT-1's other cases are unchanged.
5. **No handler timeout for tools without a rulebook entry.** Defaulting such tools to 30 s broke W7-M1 in `test/wrap.test.ts` ("adds no timeout; the caller's timeout governs"). So `handlerTimeoutMs` applies only to tools with a rulebook entry (default 30,000 ms there).
   - A tool without an entry has nothing to reserve. It writes nothing unless MCPack gave an operation ID, so ungated calls keep their earlier behaviour and cost.
6. **Per-element charging (accepted).** An `each` target charges each distinct element the call's full measure, matching the rule engine's "measure plus the largest element's window". Duplicate elements count once.
7. **Bucketed windows (accepted).** There are 64 slots per window. A sum can overcount by at most one slot's width, never undercount.
8. **Rolling caps without a plan (accepted).** Going over a rolling cap on a tool that needs no plan gets the generic refusal at stage 9. With a plan, the refusal is the `over_limits` hint at stage 6 (check 6).
9. **Operator release (accepted).** `Quotas.release` is a library function for now; an approver-API route could come with 18-13. Its evidence uses phase `completed`, rule `quota.operator_release`, and only the operator's keyed digest.

## ADR-004 change log for Phase 20 (D-18-14)

- New internal `OperationRecord` under `op/<keyed digest of [budgetKey, operationId]>`, and window records under `usage/…` and `rolling/…`.
- `PipelineHooks` gains `reconcile` and `usage`. `reserve` returns `ReserveOutcome`. `StagedCall` gains `operationId`, `planHandle` and `usage`. `PipelineInput` gains `operationId`.
- `CallContext.target[].hash` is a keyed digest of `[tool, canonical target]` under the content key.
- Evidence rules: `quota.reserved`, `quota.completed`, `quota.completed_late`, `quota.failed`, `quota.failed_timeout`, `quota.failed_error`, `quota.uncertain_timeout`, `quota.uncertain_error`, `quota.reconcile`, `quota.operator_release`. Refusal rules (never on the wire): `quota.rolling_cap`, `quota.contention`, `quota.operation_exists`, `quota.operation_mismatch`, `quota.operation_in_flight`, `quota.operation_released`, `quota.store_refused`, `plan.expired_at_commit`, and `target.<reason>`.
- New fixed texts: `QUOTA_TEXTS.uncertain`, `failed` and `notKept`.

## Gates

- typecheck, typecheck:test and build pass.
- test:coverage: 2,496 tests pass, 99.69% statements. The oidc package is unchanged: 416 tests, 100%.
- Every ID grep in the plan's verify command passes. The privacy grep prints nothing.
- Latency (`npm run latency -- --quick`, reservations on by default):
  - N=1 added p99 is 0.089 ms; N=32 added p99 is -0.272 ms (noise).
  - W1/L1/G0@1 is 1.9 ms; W1/L1/G0@32 is 7.978 ms.
  - Quick runs don't count.
  - The harness's tools have no rulebook entries, so they take the no-reservation path (decision 5). 18-19 measures the plan-gated workload with reservations.
