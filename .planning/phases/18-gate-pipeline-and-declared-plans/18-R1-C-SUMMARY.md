---
phase: 18-gate-pipeline-and-declared-plans
plan: R1-C
status: complete
decisions: [D-18-38, D-18-41, D-18-43, D-18-44]
---

# R1-C Summary: integration and follow-ups (review round 1)

Branch `fix/18-r1-C`, from `feat/18-gate-pipeline` at ef95325. One commit per item (item 1 is the held-back R1-A work: three patches plus three follow-up commits). Every item has a regression test named with its ID. Each test was run against the code before its fix and failed there, except R1-C-8's (see the item).

## Items

| ID | What changed | Tests | Commits |
|---|---|---|---|
| R1-C-1 | The held-back R1-A work. `git am` of R1-A-3 (`onVariant`, D-18-38, SP-4), R1-A-4 (anchored `capture`) and the R1-A-7 rolling-cap half: all three applied cleanly. The fixture patch applied cleanly. One more fixture needed the same change: R1-B-1's threshold test (`reservation.test.ts`, from R1-B) sent `INV-1`, now a refused spelling variant, so it sends the canonical `inv-1`. The `nonAscii` patch applied cleanly; its test's look-alike word was a brand name and is now the neutral `payee` (all Cyrillic). The draft's `send_email` capture is the anchored `[a-z0-9._%+-]*@([a-z0-9.-]+)`, and its `capture` field comment says it matches the whole value. Commit prefixes stay `fix(18-r1-a)`/`docs(18-r1-a)`, the originals' style. | R1-A-3 ×3, R1-A-4, R1-A-7, SP-4 (`rulebook`, `pipeline`, `split-action`): all fail on ef95325's source. R1-A-11 (`holds.test.ts`): fails without the `admit.ts` change. | 5700de1, 6def75a, 46a12e1, b7eb6c2, 7c58671, 680efed |
| R1-C-2 | A role cap table without `aboveCapPerDay` stays unset after validation, so `limitsFor` falls back to `'*'`, then 3. `NormalisedPlanCaps.aboveCapPerDay` is optional. The `'*'` table itself still defaults to 3 (see Decisions). | `admission.test.ts` R1-C-2 (through `normaliseRulebook`) | a397a05 |
| R1-C-3 | `MCPackHandlerContext.idempotencyKey?: string` is public, with TSDoc: present only on operations MCPack named, the same on every attempt. The gate's local intersection type goes. The wrap backend sends it on `tools/call` as `_meta['mcpack/idempotency-key']` (`IDEMPOTENCY_META_KEY`, ADR-003 §5.4). A call without MCPack's operation ID sends no `_meta`, and the caller's `_meta` is never forwarded. | `wrap-backend.test.ts` R1-C-3: a wrapped low-level server, through `createGate`. The key is the same on the timed-out attempt and the retry. A call without an operation ID carries none. A wire call whose `_meta` forges the key and the operation ID, direct and through `call_tool`, carries none. | c732179 |
| R1-C-4 | `CallHoldRecord.principalKey`/`userKey` are `principalDigest`/`personDigest` (keyed digests under the content key), never the raw keys. The check-back computes the caller's digest once, before its reads, and compares digests. The expiry and completion evidence take the record's digest. | `holds.test.ts` R1-C-4: no stored `hold/` record contains either raw key; the own check-back still works; another principal gets the unknown-hold answer; the expiry evidence carries the digest. | d8b594b |
| R1-C-5 | The hold record keeps `sealKeyCheck` (the request key's check value) next to `sealKeyId`. `recordResult` uses a carried seal only when both match the active key; otherwise it takes a fresh seal from the active key's counter. | `holds.test.ts` R1-C-5: same key ID, other bytes. The result takes a reservation under the new bytes' counter, the carried count is unchanged, and the result opens. | b2c8787 |
| R1-C-6 | The hold sweep timer also starts when a `riskEngine` is configured without a rulebook (still not with neither, or with `holdSweepMs: 0`). `HoldMetrics` gains `operations` and `windows`. | `holds.test.ts` R1-C-6: a gate with a risk engine and no rulebook. A spent usage window and an MCPack-named operation's record are each swept and counted. | b2ab2af |
| R1-C-7 | The gate passes its clock to `createPipeline` as `config.now`. The call path no longer sets `PipelineInput.now`. | `gate.test.ts` R1-C-7: reads the config the gate gives the real pipeline, through a `vi.mock` spy like IE-5's. `config.now` follows the store's gate clock, and a stage hook sees that time. | 3065f29 |
| R1-C-8 | `PlanStoreCheck` is removed. `PlanStore.check` returns `PlanCheck`, which carries `generic`. | `declare-intent.test.ts` R1-C-8, through `createGate` and its own plan store: over a cap-derived calls or measure limit, the generic refusal; over a requested limit, the over-limits hint. This passes on ef95325, because the behaviour landed with the two merges. It fails without stage 6's half, which is the state at the R1-B merge (15303f0). | e103834 |
| R1-C-9 | Validation warns, per cap table (`'*'` or a role's), when a measured `needsPlan` tool's cap has no `measure`: every plan naming it under that table is always held (`plan.no_measure_cap`). | `rulebook.test.ts` R1-C-9 (`'*'` and a role table; the draft example stays quiet) | 7c57def |
| R1-C-10 | The operation record stores window charges grouped (`WindowChargeGroup`): one group per bucket, width, charge and key prefix (up to the digest's last `:`), so each further target costs only its digest's hex. `groupWindowCharges`/`windowChargesOf` convert; releases and late re-charges use the expanded form. At most `MAX_ROLLING_CAPS_PER_TOOL` = 8 rolling caps may name one tool (refused at load). `MAX_TARGET_ELEMENTS` = 130 (arithmetic below). | `reservation.test.ts` R1-C-10 ×4: the worst-case rule at the cap through `createGate` with a 32-character key ID (reserved, record ≤ 16 KiB, cap + 1 refused, nothing run); stage 5 `target.too_many` at cap + 1 and stage 9 at the cap; the analytic bound (fits at 130, not at 131) and lossless grouping; an operator release takes back all 130 + 8 windows, and a late success charges them again. `rulebook.test.ts` R1-C-10 (the rolling-cap bound). All fail on the code before the fix. | 552d04c |

## R1-C-10: the element cap and its arithmetic

The store measures a record as `JSON.stringify([key, record])`, at most 16,384 bytes. Before this fix, each target's window charge cost up to 253 bytes (a full object with the 147-character key). In the worst case below, that fit 60 targets without rolling caps and 52 with 8. R1-A's "about 80" was measured with the test key ID and smaller numbers.

Worst case after the fix: a tool with a plan, an `approvalThreshold` (one window per target) and 8 rolling caps of different widths (each its own group). Other bounds: a 128-byte name (`PERSISTED_LIMITS.toolNameBytes`, in `tool` and in the plan charge), 32-character key IDs (the `KEY_ID` maximum), sha384 digests, and every number at 16 digits. Measured with the real grouping and serialisation:

- record without windows: 1,119 bytes;
- the first target's window group: 267 bytes;
- each further target: 99 bytes (96 hex digits, two quotes and a comma);
- each rolling cap in a group of its own: 270 bytes.

1,119 + 267 + 99 × (N − 1) + 270 × 8 ≤ 16,384 gives N ≤ 130.7. At 130 targets the record is 16,317 bytes; at 131 it would be 16,416. So `MAX_TARGET_ELEMENTS` = 130. For reference, with 0, 2 or 4 rolling caps the largest count would be 152, 147 or 141; with 16 it would be 108.

## Decisions for the CTO to check

1. **R1-C-2, the `'*'` default.** The spec said to leave `aboveCapPerDay` unset whenever a table omits it. I left it unset on role tables only; `'*'` still defaults to 3. For `'*'`, omitting it and writing 3 mean the same, and RB-10 checks that writing a default explicitly leaves the policy hash unchanged. With `'*'` unset too, that check would break for a value that means the same thing. Behaviour is identical either way.
2. **R1-C-10, a new load-time refusal.** Rolling caps per tool had no bound, so no element cap could be guaranteed: each cap can add about 270 bytes to every call's record. I added `MAX_ROLLING_CAPS_PER_TOOL` = 8 (in `target.ts`, next to `MAX_TARGET_ELEMENTS`). Validation refuses a rulebook in which a ninth cap names a tool. The draft's validation-rule list (18-RULEBOOK-DRAFT.md) doesn't name this rule yet; I only changed that file's `send_email` example.
3. **R1-C-10, keys stored without their shared prefix.** Grouping alone, with full keys at 150 bytes each, would give about 100 targets. To reach 128 or more, each group stores the key prefix (`usage/hmac-sha384:<key ID>:`) once and only the digest's hex per key.
4. **R1-C-10, tool name length is assumed, not enforced.** The bound assumes a tool name of at most 128 bytes (`toolNameBytes`). Nothing checks that at startup, and a rulebook tool with a much longer name could still be refused at stage 9 with fewer targets. That is true of any call of such a tool, so I didn't change it.
5. **R1-C-6, scope.** A gate with neither a rulebook nor a risk engine still has no sweep. Its operation records for MCPack-named operations (an internal `mcpack/operation-id`) would not be swept. No code under `src/` sets that ID yet (18-11 and 18-17 will).
6. **Docs outside my files.** `CHANGELOG.md` still describes `MCPackHandlerContext` as `{ toolName, principal, role, signal }`; it should mention the additive `idempotencyKey` and the wrap `_meta` key. The draft's `send_email` example uses `trim`/`nfkc`/`casefold` without `onVariant: 'forward'`, so under D-18-38 a recipient written `User@Example.com` is refused as a variant. The test fixtures forward.

## Not done

Nothing from the item list.

## Behaviour changes other tests saw

- R1-C-1: DI-10, the holds fixtures and PT-1 forward variants, and DI-10's tool now gets the canonical value. QU-2 expects the generic refusal. Three holds facts expectations gain `nonAscii`. R1-B-1's threshold test sends `inv-1`.
- R1-C-10: R1-A-5's pipeline test and the `forwardTarget` over-cap case use `MAX_TARGET_ELEMENTS` (± 1) instead of 256/257.
- R1-C-2: a role table that omits `aboveCapPerDay` no longer has the field after validation, so the policy hash of such a rulebook changes.

## ADR-004 change log for Phase 20

- `MCPackHandlerContext.idempotencyKey?` (public, additive). Wrap mode sends it as `_meta['mcpack/idempotency-key']` (`IDEMPOTENCY_META_KEY`).
- `CallHoldRecord.principalKey`/`userKey` are keyed digests. New `CallHoldRecord.sealKeyCheck`.
- `HoldMetrics.operations` and `windows`. The sweep runs with a rulebook or a risk engine.
- `OperationRecord.charges.windows` is `WindowChargeGroup[]` (`start`, `windowSeconds`, `calls`, `measure`, `prefix`, `keys`).
- `MAX_TARGET_ELEMENTS` = 130 (was 256). New `MAX_ROLLING_CAPS_PER_TOOL` = 8, enforced at load.
- `NormalisedPlanCaps.aboveCapPerDay` is optional (unset on a role table that omits it).
- `PlanStoreCheck` is removed.
- The gate passes `PipelineConfig.now`.
- New validation warning: a measured `needsPlan` tool's cap without `measure`.
- From R1-A, now landed: `TargetRule.onVariant` (normalised, default `'refuse'`), `forwardTarget()`, the `nonAscii` hold fact, the `target.variant` evidence rule.

## Gates

- `npm run typecheck`, `npm run typecheck:test`, `npm run build`: clean. `cmp README.md docs/docs.md`: identical.
- `npm run test:coverage`: 54 files, 2,614 tests passing. Statements 99.74 % (baseline 99.73 %), branches 98.63 %, functions 99.5 %, lines 99.92 %.
- `npm run latency -- --quick` (one quick run; not judged): N=1 added p99 0.468 ms; N=32 added p99 −1.798 ms.
- Privacy grep over tracked files and every commit message: no match. No absolute local paths. No new dependencies or env vars.
