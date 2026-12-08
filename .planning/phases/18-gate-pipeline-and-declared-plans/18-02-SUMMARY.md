---
phase: 18-gate-pipeline-and-declared-plans
plan: 02
status: complete
requirements: [R-2, R-15]
---

# 18-02 Summary: StateStore contract, in-memory store, store guard

## What was built

- `src/state/store.ts`: ADR-004's `StateStore`, `CommitBatch`, `CommitResult`, `Versioned`, `RecoveryReport`, `EvidenceRecord`, `HoldEvent` and the types they need (`Digest`, `KeyedDigest`, `HashSetting`, `Outcome`, `Facts`, `TruncatedFact`, `HoldStatus`, `ApprovalEvidence`, `HASH_ALGS`), copied word for word from the ADR block. No shape change.
- `src/state/memory-store.ts`: `createMemoryStateStore()`, the reference store. Atomic CAS batches; versions from one store-wide counter (no ABA after delete and recreate); `notAfter` against `createGateClock()` (max of the system clock, the observed record floor plus monotonic time, and the last value: never backwards); 16 KiB per record and 4 MiB per batch refused before anything applies; frozen copies in and out; `durable:false` and `fresh` accepted (nothing to flush or catch up in memory).
- `src/state/records.ts`: `buildEvidenceRecord`, `buildHoldEvent`, `evidenceKey` (`evidence/<decisionId>/<phase>`), `outboxKey` (`outbox/<eventId>`), and `withRecords(batch, { evidence, events })`, which adds them to the state batch under `expect: 0` (never overwritten).
- `src/state/test-only.ts`: `createTestMemoryStateStore()` and `assertStoreAllowed({ mode, rulebook, store })`. Refuses enforce mode + a rulebook + a store that is memory-durability or process-sharing, or no store (the default is memory until Phase 19), unless the store came from the test-only factory. No env var; not exported from `src/index.ts`; the exports map exposes only `.`.
- `src/serve.ts`: `assemble()` takes optional internal `store` and `rulebook` inputs and runs the guard right after the gate mode, before anything else is built.
- `test/support/store-contract.ts`: `runStoreContract(name, makeStore)` for Phase 19's file store (SS-1, SS-2, SS-4, SS-5, SS-6 plus freeze/close).
- `test/state-store.test.ts`: runs the contract on both factories; SS-3, SS-7, SS-8 and detail tests.

## Tests

SS-1 CAS conflict; SS-2 notAfter (including a wall-clock step back); SS-3 gate clock monotonic; SS-4 evidence + outbox both or neither (stale CAS and an oversized record both leave nothing); SS-5 100 concurrent CAS increments (successes equal the final count; with retries exactly 100); SS-6 record over 16 KiB refuses the batch; SS-7 guard, directly and through `assemble()`, with the stub `{ version: 1, tools: {} }`; SS-8 `@llvs/mcpack/state/test-only` and `@llvs/mcpack/dist/state/test-only.js` give `ERR_PACKAGE_PATH_NOT_EXPORTED` through Node's package self-reference.

## Deviations

- ADR-004's state types were not in `src/contracts.ts`, which is outside this plan's files, so they are copied into `src/state/store.ts` rather than re-exported from there. Phase 20 may move them into `contracts.ts`.
- `assemble()` gains internal `store` and `rulebook` inputs. `MCPackConfig` does not change: the rulebook key arrives with 18-06, and the store key with Phase 19.

## ADR-004 change log for Phase 20 (D-18-14)

1. **Store-assigned sequence numbers.** `EvidenceRecord.seq`, `evidenceSeq` and the chain digests, and `HoldEvent.seq` ("journal sequence number of the state change"), are assigned by the journal at write time. `CommitBatch` has no way to have the store stamp them into records it carries, and `CommitResult` does not return the assigned sequence. Until Phase 19 the builders write `0` and the all-zero sha384 digest, and the key's `Versioned.version` is the record's position. Proposal: `CommitResult` `{ ok: true; seq: number }`, and the journal fills record sequence fields.
2. **Conflict codes.** `CommitResult.conflict` is a free string. The memory store uses `notAfter`, `version:<key>`, `record_too_large`, `batch_too_large` and `record_invalid` (a value without a JSON form). These should be named in the contract.
3. **Gate clock.** `CommitBatch.notAfter` relies on the gate's time, but `StateStore` does not expose the clock it checks against. The memory store exposes `clock` (`GateClock`); the contract suite passes one to `makeStore`.
