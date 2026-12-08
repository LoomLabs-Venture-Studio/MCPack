# Phase 18: review fixes, round 1 (R1)

**Why:** two independent code reviews of everything merged up to 18-10 and 18-19 (2026-12-07) found 3 HIGH, 11 MEDIUM and 16 LOW issues, most confirmed with proofs of concept. Nothing else is built on top until these are fixed. Decisions D-18-38 to D-18-44 are in `18-CONTEXT.md`.

**Two batches, in parallel, on disjoint files.** Each batch adds a named regression test for every finding it fixes (IDs `R1-A-*` and `R1-B-*`) that fails on the code before the fix.

## R1-A: rulebook, conditions and stages

Files: `src/rulebook/{types,target,validate}.ts`, `src/canonical.ts`, `src/display.ts`, `src/engine/{risk-engine,rule-engine}.ts`, `src/pipeline/stages.ts`, and their tests (`test/rulebook.test.ts`, `test/risk-engine.test.ts`, `test/pipeline.test.ts`, `test/canonical.test.ts`, `test/display.test.ts`, `test/split-action.test.ts` for SP-4).

| ID | Finding | Fix |
|---|---|---|
| R1-A-1 | A-H1/B-H1: a negative or non-integer measure passes every limit (`readMeasure`) | D-18-39: refuse at stage 5; validation warning when the schema has no `minimum >= 0` |
| R1-A-2 | A-H2: `null`, `[]` and wrong types make deny and hold conditions pass | D-18-40 |
| R1-A-3 | A-M2: the target is checked canonical, but the tool gets the raw value | D-18-38: `onVariant`, default refuse; SP-4 updated |
| R1-A-4 | A-M3: `capture` searches instead of matching the whole value | anchor `capture` like `pattern` |
| R1-A-5 | A-M4: large `each` arrays cost CPU before the plan check | cap elements at stage 5 (at most 256 per target); do the usage reads after the plan check |
| R1-A-6 | A-M5: rulebook regexes can be made to hang | cap the string length any rulebook regex tests (4 KiB); longer fails closed |
| R1-A-7 | A-M1 (stage side of D-18-41): the over-limits hint for a cap-derived limit, and for a rolling cap (also secret: refused probes with different measures bracket it for free) | contract with R1-B-2: a failed `PlanCheck` may carry `generic: true`, and stage 6 then answers the generic refusal; a rolling-cap refusal (stages.ts, `quota.rolling_cap`) is always the generic refusal |
| R1-A-8 | A-L: `handlerTimeoutMs` has no maximum | at most 2^31 − 1 ms (validation) |
| R1-A-9 | A-L: `forbiddenFor` ignores role inheritance | applies to the role and every role that inherits from it |
| R1-A-10 | A-L: `runEngine` reads `outcome` twice | snapshot the engine's decision once |
| R1-A-11 | A-L: display misses U+180F, U+17B4/U+17B5, U+2800; whole-word look-alikes in another script aren't flagged | escape those; add a `nonAscii` fact (shown to approvers) when a target contains any non-ASCII character |
| R1-A-12 | A-L: `parseStrict` ignores `false` sub-schemas, `const`, `pattern`, `maxLength` | D-18-40 |
| R1-A-13 | B-L1: an empty `each` array passes a plan naming targets | an empty target array is refused when the tool has a target rule |
| R1-A-14 | B-L3 (stage side): stages use `Date.now()` | use the gate clock |

## R1-B: plans, quotas, operations, keys and crypto

Files: `src/pipeline/{reserve,rolling}.ts`, `src/plans/{declare,plan-store,admission}.ts`, `src/gate.ts` (dispatch and clock only), `src/keys/provider.ts`, `src/crypto/seal.ts`, `src/holds/hold-store.ts` (sweep of usage buckets and operation records only), and their tests (`test/reservation.test.ts`, `test/declare-intent.test.ts`, `test/plan-targets.test.ts`, `test/admission.test.ts`, `test/keys.test.ts`, `test/seal.test.ts`, `test/holds.test.ts`).

| ID | Finding | Fix |
|---|---|---|
| R1-B-1 | B-H1: a negative change is read as a release (`addTo`, `rolling.ts`) | D-18-39: explicit release flag; usage clamped at 0 |
| R1-B-2 | A-M1/B-M2/B-M3: caps leak through the hint, `expires_at` and ungated-only plans | D-18-41; the plan store's failed `PlanCheck` carries `generic: true` when the exceeded limit was cap-derived (stage side: R1-A-7) |
| R1-B-3 | B-M1: an operation-ID retry re-runs an uncertain call | D-18-44 |
| R1-B-4 | B-M5: unsealed results stored for every gated call, never deleted; usage records grow | D-18-44 |
| R1-B-5 | B-M6: rotating the content key resets everything | D-18-43 |
| R1-B-6 | B-L2: plan records store the raw `budgetKey`/`userKey` | store keyed digests (L-14) |
| R1-B-7 | B-L3: the plan store, quotas and `requestState` use `Date.now()` | gate clock |
| R1-B-8 | B-L4: a role table without `aboveCapPerDay` gets 3, not the `'*'` value | fall back to `'*'` |
| R1-B-9 | B-L5: a measured tool with a calls-only cap gets an unlimited measure approved | a missing measure cap means "always held" |
| R1-B-10 | B-L6: engine-held plans count against the above-cap budget | only cap-exceeding requests count |
| R1-B-11 | B-L7: the unused-plan marker is deleted inside the retry loop | delete it only in the committed batch |
| R1-B-12 | B-L8: nothing checks that the four key purposes use different bytes | refuse duplicate key bytes across purposes at load |
| R1-B-13 | B-L9: a late success after an operator release is dropped | charge it again and write evidence (ADR-003 decision 15) |
| R1-B-14 | B-L10: the seal counter is keyed by key ID; `SealBlock` can be forged | key the counter by key ID plus a key check value; make `SealBlock` unforgeable outside the module |
| R1-B-15 | B-L11: refused `declare_intent` calls each write evidence, unlimited | they count against the per-user creation rate |

**Owned by later plans:** D-18-42 (multi-approver plan holds) → 18-11. A raw-scan `denied` evidence record → Phase 19.

**After R1:** a performance plan (profile, then make reservations on one plan take turns inside the process instead of retrying, and remove repeated hashing and canonicalisation), then the full latency re-run (ADR-002 line 1; 18-LC-latency.md).

## R1-C: integration and follow-ups (after R1-A and R1-B merged)

R1-A and R1-B merged into `feat/18-gate-pipeline` (15303f0, 804fa94). Four R1-A changes were finished but held back because they need files from the other batch; the other items below are the gaps both engineers reported outside their file lists. One engineer, in order, one commit per item, each with a regression test that fails before the fix.

| ID | Item | Files |
|---|---|---|
| R1-C-1 | Land the held-back R1-A work: R1-A-3 (`onVariant`, SP-4), R1-A-4 (anchored `capture`, fixtures and the `send_email` example in 18-RULEBOOK-DRAFT.md), R1-A-7 rolling-cap half (QU-2 expects the generic refusal), R1-A-11 `nonAscii` fact. Patches in the local handover folder `r1a-pending/` | `src/rulebook/{target,types,validate}.ts`, `src/pipeline/stages.ts`, `src/holds/admit.ts`, tests |
| R1-C-2 | R1-B-8 end to end: validation leaves `aboveCapPerDay` unset when a table omits it; `NormalisedPlanCaps.aboveCapPerDay` optional | `src/rulebook/{validate,types}.ts` |
| R1-C-3 | R1-B-3 for wrap mode: `MCPackHandlerContext.idempotencyKey?` (public, additive); the wrap backend forwards it as `_meta['mcpack/idempotency-key']`; the gate's local type goes | `src/types.ts`, `src/backend.ts`, `src/gate.ts` |
| R1-C-4 | R1-B-6 for call holds: `CallHoldRecord` keeps keyed digests, never the raw `budgetKey`/`userKey`; the check-back compares digests | `src/holds/{admit,check-back}.ts` |
| R1-C-5 | R1-B-14 for holds: the hold record keeps the request key's check value with `sealKeyId`; a carried seal needs both to match | `src/holds/{admit,hold-store}.ts` |
| R1-C-6 | The sweep also runs when a `riskEngine` is configured without a rulebook (engine holds and MCPack-named operations exist then too); `holdMetrics()` reports `operations` and `windows` | `src/gate.ts` |
| R1-C-7 | R1-A-14 hand-off: the gate passes its clock to `createPipeline` (`config.now`) | `src/gate.ts` |
| R1-C-8 | End to end: a call over a cap-derived plan limit gets the generic refusal through the real gate; `PlanStoreCheck` goes (now `PlanCheck` carries `generic`) | `src/plans/plan-store.ts`, tests |
| R1-C-9 | Validation warning: a measured `needsPlan` tool whose cap has no `measure` is always held | `src/rulebook/validate.ts` |
| R1-C-10 | Every `each` array stage 5 accepts must fit its operation record at stage 9: today more than about 80 targets with an `approvalThreshold` is refused at stage 9 (`quota.store_refused`, record over 16 KiB). Store the window charges compactly (grouped by window, each key once), and set `MAX_TARGET_ELEMENTS` to the largest value that fits the worst-case tool (keep it at 128 or more if possible). A test at the cap proves it | `src/pipeline/reserve.ts`, `src/rulebook/target.ts` |

**Owned by later plans:** `requestState` callers pass the gate clock → 18-17.
