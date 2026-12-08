---
phase: 18-gate-pipeline-and-declared-plans
plan: R1-B
status: complete (R1-B-8 needs a one-line change outside this batch's files)
decisions: [D-18-39, D-18-41, D-18-43, D-18-44]
---

# R1-B Summary: plans, quotas, operations, keys and crypto (review round 1)

Branch `fix/18-r1-B`, from `feat/18-gate-pipeline` at 71f66f1. Every finding has a regression test named with its ID. Each test was run against the code before its fix and failed there.

## Fixes

| ID | What changed | Tests |
|---|---|---|
| R1-B-1 | `addTo` (rolling.ts) takes an explicit `'charge' \| 'release'`, never the sign: a negative or non-finite amount counts as 0, and no bucket goes below 0. The usage hook refuses a measure that is not a non-negative safe integer at stage 5 (`measure.invalid`, generic refusal), and the reservation refuses it again. | `reservation.test.ts` R1-B-1 ×4 (review B's H1 proofs of concept: plan limit plus rolling cap, cumulative threshold, the hooks, the window flag) |
| R1-B-2 | Plans record which limits the agent requested. Over a cap-derived limit, `check()` returns `{ ok: false, hint: 'over_limits', rule: 'plan.over_cap_limit', generic: true }`. An omitted `expires_in_seconds` is the fixed public 3600 s, judged against the role maximum like a requested value. A plan naming only tools that need no plan is not judged against the expiry cap. | `declare-intent.test.ts` R1-B-2 ×3 |
| R1-B-3 | A retry of an uncertain operation runs again only for `sideEffects: 'retryable'`; any other gets the uncertain answer again. Before a retry runs: the operation's `policyHash` (now on the record) must be the gate's, and its plan must be approved, unexpired, under the same policy and still name the tool. The claim commits against the plan's version, under `notAfter`. Every attempt of an operation MCPack named carries one idempotency key (`idempotencyKeyOf`, `mcpack-idk1-…`, keyed digest under the content key), put in the handler context by the gate's real dispatch. A call without MCPack's operation ID gets none and keeps its four context keys. Settlements of one operation now run in order, so a late result waits for the timeout's own write and completes a `reserved`, `running` or `uncertain` operation. | `reservation.test.ts` R1-B-3 ×5 (not retryable; policy and plan re-checks; the late-result race; the key through `createGate`; a claim at the lock across expiry and a plan that moved) |
| R1-B-4 | A result is kept only when MCPack set the operation ID, sealed under the request key (associated data: the operation key and argument hash). A record that would exceed 16 KiB drops the result. `keepUntil`: 24 h once settled, 7 days while uncertain or unfinished. The hold sweep deletes operation records past `keepUntil`, and usage and rolling-cap windows whose buckets have all left the window (window records now carry `windowSeconds`). The gate gives the quotas its request key and the hold store's seal block. | `reservation.test.ts` R1-B-4 ×5 |
| R1-B-5 | `loadDeploymentKeys` refuses a content ring with retired keys (D-18-43), naming the provider and key ID only. | `keys.test.ts` R1-B-5 |
| R1-B-6 | `PlanRecord` and `PlanHoldRecord` store `principalDigest` and the new `personDigest`, never the raw keys. Stage 6 computes the caller's digest before the store read, so unknown and foreign handles still take one path. | `declare-intent.test.ts` R1-B-6 |
| R1-B-7 | The gate uses the store's gate clock (a fresh `createGateClock()` for a store without one) for the plan store, the quotas, the hold store and the pipeline's `now`. | `declare-intent.test.ts` R1-B-7, `holds.test.ts` R1-B-7 |
| R1-B-8 | `limitsFor` resolves `aboveCapPerDay` from the role table, then `'*'`, then 3. **Partial:** see "Not fixed here". | `admission.test.ts` R1-B-8 |
| R1-B-9 | A measured `needsPlan` tool whose cap has no `measure` is always plan-held (`plan.no_measure_cap`). | `declare-intent.test.ts` R1-B-9 |
| R1-B-10 | `admit()` takes `aboveCap`: only a plan held for exceeding its caps uses the above-cap budget. An engine hold within the caps doesn't. | `admission.test.ts` R1-B-10 |
| R1-B-11 | The unused-plan marks are only read inside the CAS loop. The marks of plans a committed batch pruned are forgotten after that commit. | `admission.test.ts` R1-B-11 |
| R1-B-12 | `loadDeploymentKeys` refuses key bytes shared by two purposes, active or retired, comparing check values and naming purposes and key IDs only. | `keys.test.ts` R1-B-12 |
| R1-B-13 | A late success after an operator release completes the operation and charges it again in the same batch (plan usage, and the windows and buckets it was first charged to, even past a limit). Evidence: `quota.completed_late` + `settlement.contradicted`. | `reservation.test.ts` R1-B-13 ×2 |
| R1-B-14 | The seal counter key is `seal-counter:<key check value>`. `SealBlock` is a class with private fields; only seal.ts can construct one. `seal()` refuses anything else, and refuses a block reserved for other bytes under the same key ID. `split()` and `SealCounter.carried()` replace hold-store's look-alike blocks. | `seal.test.ts` R1-B-14 ×2 |
| R1-B-15 | Every refused `declare_intent` (before or at admission) takes a creation-rate token in the batch that writes its evidence. With none left, the first refusal is recorded and marks the bucket dry; later ones write nothing (metrics still count them) until a token is taken again. | `admission.test.ts` R1-B-15 ×2 |

A last commit adds tests for the error and race paths: a seal that can't be taken, a charge into a window that is gone, refusal batches that conflict or fail, and the hold store's own clock.

## Contract with R1-A (`generic`)

`src/plans/plan-store.ts` declares `PlanStoreCheck = PlanCheck | (Extract<PlanCheck, { ok: false }> & { readonly generic?: true })`, and `PlanStore.check` returns it. Once R1-A adds `generic?: true` to `PlanCheck` in stages.ts, the intersection is redundant and harmless. It can then be dropped. On this branch, stage 6 still answers the over-limits hint, so the R1-B-2 test checks the plan store's `PlanCheck` directly. The end-to-end answer (generic refusal) can only be tested after the merge.

## Not fixed here (files outside this batch)

1. **R1-B-8, end to end:** `src/rulebook/validate.ts:567` fills `aboveCapPerDay: 3` into every normalised table, so the `'*'` fallback in `limitsFor` never applies through `normaliseRulebook`. Fix: leave it unset when the table omits it, and make `NormalisedPlanCaps.aboveCapPerDay` optional in `src/rulebook/types.ts` (both R1-A files). The R1-B-8 test builds a normalised rulebook without the field.
2. **R1-B-3, wrap and the public type:** the wrap backend (`src/backend.ts`) forwards no `_meta`, so `mcpack/idempotency-key` doesn't reach a wrapped server yet (ADR-003 §5.4). `MCPackHandlerContext` (`src/types.ts`) doesn't list `idempotencyKey`. Build-mode handlers receive the key; the gate types it locally.
3. **R1-B-6, call holds:** `CallHoldRecord` (written in `src/holds/admit.ts`) still stores the raw `budgetKey` and `userKey`, and `check-back.ts` compares them.
4. **R1-B-7, requestState:** `encodeRequestState`/`decodeRequestState` already take `now`. Nothing calls them yet; 18-17 must pass the gate clock.
5. **R1-B-9, startup warning:** a validation warning for a calls-only cap on a measured tool would belong in `validate.ts`.
6. **R1-B-14, carried seals:** the hold record's `sealKeyId` (written in `admit.ts`) has no check value. A hold's carried result seal is matched by key ID only, so after a same-ID change of the request key's bytes it is counted under the old bytes.

## Behaviour changes other tests saw

- FL-1 (`admission.test.ts`) states its bound under R1-B-15: 2 open-limit records, then 1 rate-limit record (44 rate-limit refusals counted in metrics only).
- DI-4 (`declare-intent.test.ts`): without a rulebook, a 7200 s plan is approved (D-18-41).
- QU-4 tests that re-ran a `once` tool now use a new `retryable` tool (`retry_job`); an expired plan on a retry is `plan.expired`.
- PH-2 finds its record by goal; fixtures that moved time with fake `Date` give their store a gate clock that reads `Date.now` late.
- Seal API: `SealCounter.reserve(key, n)` and `sealCounterKey(key)` take the key, not its ID. `SweepReport` gains `operations` and `windows`. The gate's `holdMetrics()` doesn't add them yet (gate.ts scope was dispatch and clock).
- The sweep (and so operation retention) runs only in a gate with a rulebook, as before. Operation records for MCPack-named operations in a gate without one are not swept.

## Gates

- `npm run typecheck`, `npm run typecheck:test`, `npm run build`: clean.
- `npm run test:coverage`: 54 files, 2572 tests passing. Statements 99.73% (baseline 99.61%), branches 98.57%, functions 99.36%, lines 99.92%.
- `npm run latency -- --quick` (one quick run; not judged): N=1 added p99 0.163 ms; N=32 added p99 4.683 ms.
- Privacy grep over tracked files: no match. No new dependencies or env vars.

## ADR-004 change log for Phase 20

- `OperationRecord`: `result` is a `SealedBlob | null`; new `keepUntil` and `policyHash`.
- `WindowRecord.windowSeconds`. `PlanRecord.requested`. `PlanRecord.principalKey`/`userKey` and `PlanHoldRecord.principalKey`/`userKey` are keyed digests.
- `UserAdmission.rate.dry`.
- Store key `seal-counter:<key check value>`.
- Evidence rules: `measure.invalid`, `plan.over_cap_limit`, `plan.no_measure_cap`, `quota.policy_changed`, `plan.not_usable`, `plan.expired` (reconcile), `settlement.contradicted`.
- Handler context: `idempotencyKey` on operations MCPack named.
