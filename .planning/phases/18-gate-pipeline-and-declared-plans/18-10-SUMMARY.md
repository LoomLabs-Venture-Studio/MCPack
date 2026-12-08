---
phase: 18-gate-pipeline-and-declared-plans
plan: 10
status: complete
requirements: [R-6, R-15, R-24]
---

# 18-10 Summary: holds, HeldResult and the check-back

## What was built

- `src/holds/hold-store.ts`, `createHoldStore({ store, contentKey, requestKey, now? })`:
  - **Store keys,** all from the hold ID's keyed digest under the content key (the raw hold ID is never a key and is kept only sealed): `hold/<d>` (the record; the same key space and label as 18-08's plan holds), `hold-request/<d>` (sealed request), `hold-result/<d>` (sealed result), `hold-dedupe/<k>` (keyed digest of principal key, plan ID and content hash).
  - **`CallHoldRecord`**, ADR-004 `Hold` for kind `call`: status, keyed content hash, plan ID and plan expiry, policy hash, approver role and `alsoApprovedBy`, `callerKeys` (person, subject, client, each hop; an issuer-less hop also as subject only), `holdRules`, tenant, facts, executions, `sealedId`, `dedupeKey`, `sealKeyId` and `resultSeals`, and the final-state times `finishedAt`, `resultUntil`, `tombstoneUntil`.
  - **Seal counter on the StateStore (CTO carry-forward).** `stateSealCounterStore(store)` adapts 18-05's `SealCounterStore` (read plus compare-and-set) to the `StateStore`: a fresh `get` of `seal-counter:<keyId>`, and a one-key `commit` with `expect` (a missing key is version 0). Each copy reserves a block (default 4,096) through 18-05's `SealCounter`, one reservation at a time per copy, so concurrent holds share a block instead of contending; below a block's worth it reserves exactly what a hold needs.
  - **Results.** `recordResult` (for 18-11's run) seals the result under purpose `result`, cut to `heldResultBytes` by `truncateResult`, and makes the hold final in one batch with the `completed` evidence record and a `hold.completed` event. It uses a seal the hold reserved at creation; after a request-key rotation it takes one from the new key's counter.
  - **Retention.** Results are kept 24 h after the hold is final; the hold then stays as a tombstone until the later of that and its plan's expiry plus 24 h. `sweep()` expires pending holds past their expiry (deleting the sealed request and the dedupe entry, with `expired` evidence and a `hold.expired` event), deletes results past retention and tombstones past their end.
- `src/holds/admit.ts`, `createHoldAdmission(holdStore, { rulebook, policyHash, holdTtlMs? })`, stage 8:
  1. approver role: the engine's, else the tool's `hold.approverRole`; neither → denied (`hold.no_approver`);
  2. the canonical `{tool, args}` over `heldRequestBytes` (8 KiB) → denied, evidence fact `hold.request_too_large`;
  3. mandatory facts, all shown in full with invisible characters escaped: `effect`, `measure` and `unit`, `cumulative` (window usage plus this call), the target (`target`, `target.<i>` per element of an `each` target, `target.<arg>` per composite part, never joined) and `mixedScript` (FU-09). Facts over 1 KiB → denied (`hold.facts_unshowable`); none is truncated because every one is mandatory;
  4. record sizes: the worst-case `authorized` record (this call's raw arguments, delegation and facts, a 4 KiB attestation, 16 fired rules and scores at 64 bytes, sha512 digests), the hold record with 8 executions, and the sealed request must each fit 16 KiB → else `record_too_large`;
  5. dedupe, the admission limits (pending holds per person in the record 18-08 uses for plan holds, the creation rate, deployment-wide), and seals (request, sealed ID, one per possible result: 10), then one CAS batch: hold, sealed request, dedupe entry, admission records, `held` evidence and the `hold.created` outbox event, with `notAfter` the hold's expiry;
  6. a dedupe hit on a pending hold returns it; a hit on one past its expiry expires it in the same batch that creates the new hold (H-5).
  - The sealed request holds the canonical request, the principal as verified, role, plan ID, policy hash, the `mcpack-idk2-` idempotency key and the salted `requestDigest`/`requesterDigest` with their salts.
  - Expiry: 24 h by default, never later than the plan's expiry.
  - The answer: `HeldResult` as JSON text (not an error) with the fixed `HELD:` text of ADR-003 §5.1.
- `src/holds/check-back.ts`, `createCheckBack(holdStore)`, stage 3: the §5.5 table. Pending → `HeldResult` (expired once past its expiry, before the sweep, without writing); executing → `HeldResult` with the fixed "approved and running" text; completed/failed → the stored result exactly as stored, then the tombstone's status; uncertain, not_done, denied, expired, closed → `HoldStatusResult` with fixed texts (`HOLD_TEXTS`); refused → the plan hint for `plan_expired`/`policy_changed`/`over_limits`, the generic refusal for `tool_not_available`/`request_unreadable`/`caller_inactive`, the fixed "rules changed" text. Another principal's, another tool's, a plan hold's, a garbage or a past-tombstone ID, or arguments whose content hash differs, all get the generic refusal on one path (a read, then a fresh read). `checkBackFromRequestState` (for 18-17) decodes a `requestState` under the caller's principal and is a check-back only.
- **Live by default (CTO review item 1).** `src/gate.ts` builds `createHoldStore` on the gate's store, content key and a new `requestKey` getter (a random per-process ring when none is given), and merges `admitHold` and `checkBack` into the hooks after the quotas and before `opts.hooks`, so a test can still replace any hook. `src/serve.ts` fills the request key into the gate's key slot next to the content key once `startAssembled` loads the keys, and the handle's `destroy()` calls `gate.destroy()`. A startup whose keys fail to load destroys the gate before the engine (CTO review of the wiring), so a retried startup leaves no sweep timers behind.
- **One definition of the hold labels (CTO review item 2).** `src/plans/plan-store.ts` exports `HOLD_LABEL`, `USER_LABEL`, `DEPLOYMENT_ADMISSION_KEY`, `holdKeyOf` and `userAdmissionKeyOf`, and uses them itself; `hold-store.ts` and `admit.ts` import them. No label is copied.
- **The scheduled sweep (CTO review item 3).** With a rulebook, `createGate` starts one `unref`'d interval (internal option `holdSweepMs`, default 60,000; 0 disables it) that calls `holdStore.sweep()`. A tick while a sweep runs is skipped and counted; a failing sweep is caught and counted, and nothing from the records is logged. `sweep()` itself skips and counts a record it can't handle (an unreadable sealed ID, a store error) and goes on with the others. `Gate.holdMetrics()` reports sweeps, skipped ticks, errors, and holds expired, results deleted and tombstones removed. `Gate.destroy()` clears the timer. **Phase 19 moves sweeping onto the journal's compaction.**
- `src/pipeline/stages.ts`: stage 3 passes the hook `canonicalArgs`, the other arguments sent with `hold_id` after the always-on checks only (no `required`), undefined when none, null when they don't parse. Docs name the 18-10 hooks.

## Tests

- `test/holds.test.ts` (24): GN-1; the one-batch write (hold, sealed request, dedupe, admission, `held` evidence, `hold.created`); dedupe including 20 concurrent identical calls → one hold; H-3; H-5; H-13; RA-10 (delegation-heavy principal; oversized sealed request); VW-3 (deny part) plus escaped and mixed-script facts; per-element facts; AP-7; the pending-hold limit; `admitCallHold` order; the seal counter adapter; seal limit (RA-13 shape, single copy), small blocks, rotation; store conflicts, refusals and throws; G10 truncation; the sweep; caller keys.
- `test/holds.test.ts`, gate level with fake timers (5 more, 29 in all): holds are live through `createGate` (held push, check-back directly and through `call_tool`); the 60 s sweep deletes a result past retention, removes a tombstone past its end, and turns an expired pending hold `expired` with a `hold.expired` event and `expired` evidence; a tick during a running sweep is skipped and a failing sweep is counted with nothing logged; `destroy()` clears the timer, and no timer starts without a rulebook or with `holdSweepMs: 0`; a record the sweep can't handle is skipped and counted.
- `test/startup-keys.test.ts`: KP-5 extended. With a rulebook, a startup whose key provider throws calls `gate.destroy()`, no interval is left, and a later sweep tick changes no hold metric. Without the fix this test fails.
- `test/check-back.test.ts` (8): CB-1, CB-2 (same text and same number of reads as unknown and garbage IDs), H-2, H-7, CB-4, CB-5, CB-6, the status table.
- No sleeps: concurrency is `Promise.all` over the CAS store; time is the hand-moved gate clock.

## Deviations

1. **Files outside `files_modified`, approved by the CTO in review:** `src/gate.ts` and `src/serve.ts` (live-by-default wiring, the gate destroyed on a failed startup, the request-key slot, the sweep timer, `Gate.holdMetrics()` and `Gate.destroy()`, which `Gate` did not have before), `src/plans/plan-store.ts` (exported labels and key helpers), and `test/startup-keys.test.ts` (the KP-5 extension). Once holds were live, no test outside this plan's files needed a change.
2. **Parts left to the plans that own them:** H-2's and H-3's "the run charges only `hold.planId`", H-5's "approval after expiry", CB-4's "another approval gets `already_decided`" (18-11, the run on approval); `statementDigest` (the `HoldStatement` names the approver API's `resource`, 18-12/18-13).
3. **The unknown-hold answer is the generic refusal.** ADR-003 defines no separate text for it.
4. **Effective held-request size.** With raw arguments in evidence assumed, the worst-case `authorized` record leaves about 7.4 KiB for arguments, so a request between that and 8 KiB is denied as `record_too_large`, not `hold.request_too_large`. H-13 shows both.
5. **The sweep runs on a timer in each gate** until Phase 19 moves it onto the journal's compaction. Check-backs also read expiry and retention from the record, so answers are right between sweeps.
6. In the unit tests, the holds use their own content key next to the plan store's, so a call hold and a plan hold of one person are counted in separate admission records there. In the gate they share one content key.

## ADR-004 change log for Phase 20 (D-18-14)

- `Hold` (kind `call`) gains `planExpiresAt`, `alsoApprovedBy`, `sealedId`, `dedupeKey`, `sealKeyId`, `resultSeals`, `resultUntil`, `tombstoneUntil`; `planId` is `null` for a hold on a tool without a plan; `statementDigest` is filled later (18-12).
- `ExecutionRecord.chargedAt` → `reservedAt` (genericity rename).
- Store keys `hold-request/…`, `hold-result/…`, `hold-dedupe/…`, `seal-counter:<keyId>`; `StoredRequest` and `StoredResult` (`truncated`, `bytes`) shapes.
- `HeldResult`/`HoldStatusResult` travel as JSON text; `HoldStatusResult.message` ends with the decision ID.
- Fact names: `effect`, `measure`, `unit`, `cumulative`, `target` / `target.<i>` / `target.<arg>`, `mixedScript`.
- Evidence rules: `hold.no_approver`, `hold.request_too_large` (also a fact), `hold.facts_unshowable`, `record_too_large`, `hold.pending_hold_limit`, `hold.rate_limit`, `hold.deployment_limit`, `hold.seal_limit`, `hold.store_refused`, `hold.store_contention`, `hold.expired`, `hold.completed`, `hold.failed`.
- `PipelineHooks.checkBack` input gains `canonicalArgs`.
- Internal gate surface: `GateOptions.requestKey`, `GateOptions.holdSweepMs`, `Gate.holdMetrics()`, `Gate.destroy()`.

## Gates

- typecheck, typecheck:test and build pass.
- test:coverage: 2,534 tests pass, 99.61% statements. The oidc package is unchanged: 416 tests, 100%.
- The plan's verify command passes, including every ID grep. The privacy grep prints nothing.
- Latency (`npm run latency -- --quick`, holds live): N=1 added p99 0.048, 0.109 and 0.251 ms; N=32 3.272, 0.619 and 3.422 ms; W1/L1/G0@1 1.784 ms. After the startup fix: N=1 0.026 ms, N=32 3.496 ms, W1/L1/G0@1 1.812 ms. The same quick run without the wiring gave N=32 −0.056, 1.361 and 2.39 ms, so N=32 swings by several ms between runs on this machine either way. The harness's tools have no rulebook entries, so no sweep timer starts there, and the hold hooks run only for a hold or a `hold_id`. Quick runs don't count; 18-19 and 18-21 measure.
