---
phase: 18-gate-pipeline-and-declared-plans
plan: R1-A
status: partial
---

# 18-R1-A Summary: review fixes, round 1 (rulebook, conditions and stages)

Twelve commits on `fix/18-r1-a` (based on 71f66f1). They cover 11 of the 14 items in full and the contract half of R1-A-7. Four changes are finished and tested but held back, because each also changes test fixtures in files outside this batch's list (three of them are R1-B's files). They are described under "Held back", with the exact outside changes they need.

Every finding has a regression test named with its ID. Each test fails on 71f66f1 and passes after the fix. The reviewers' proofs of concept are among them.

## Landed

| ID | What changed | Regression tests | Commit |
|---|---|---|---|
| R1-A-1 | D-18-39. `readMeasure` returns a measure only when it is a non-negative safe integer. A negative, fractional or unsafe measure is refused at stage 5 with the generic refusal (`measure.invalid`; an absent one stays `measure.missing`). Validation warns when the measure argument's schema has no `minimum` (or `exclusiveMinimum`) of 0 or more. The draft example's `delete_rows` and `issue_credit` get this warning. | `test/pipeline.test.ts` R1-A-1 ×2 (both reviewers' PoCs: plan usage can't go negative; a negative call can't zero the threshold window). `test/rulebook.test.ts` R1-A-1 (unit and warning). | 56e050c |
| R1-A-2 | D-18-40, conditions. `null` counts as absent. An operand of the wrong type for its operator matches. Any-element matching over an empty array matches. Validation resolves `anyOf`/`oneOf` to the union of their branch types. RE-6 rows that encoded the old silent pass were updated. | `test/risk-engine.test.ts` R1-A-2. `test/pipeline.test.ts` R1-A-2 (the reviewer's `where: null/[]/0/{}` PoC). `test/rulebook.test.ts` R1-A-2 (type sets). | 48502a7 |
| R1-A-5 | An `each` target of more than 256 elements is refused at stage 5 (`target.too_many`). Stage 5 now runs the target's pure checks itself (shape, element count, pattern). The usage hook (keyed digests, store reads, rolling caps) runs only after the plan check passes. The rule engine finds the largest window usage with a loop instead of a `Math.max` spread. | `test/pipeline.test.ts` R1-A-5 ×2 (the reviewer's 200,000-element no-plan call; no usage read before the plan check). `test/risk-engine.test.ts` R1-A-5. | 6f4199e |
| R1-A-6 | No rulebook regex (target `pattern`, `capture`, `matches`/`notMatches`) ever runs on a string over 4,096 UTF-8 bytes. Such a target is refused at stage 5 (`target.too_long`). Such a condition matches (deny or hold). | `test/rulebook.test.ts` R1-A-6 (the reviewer's `\s+$` on 40,000 spaces; byte boundaries). `test/pipeline.test.ts` R1-A-6. | 7932f1a |
| R1-A-7 (contract) | A failed `PlanCheck` may carry `generic?: true`. Stage 6 then answers with the generic refusal instead of the hint. R1-B-2 sets the flag. | `test/pipeline.test.ts` R1-A-7 (contract). | db86528 |
| R1-A-8 | `handlerTimeoutMs` is at most 2^31 − 1 (`MAX_HANDLER_TIMEOUT_MS`). | `test/rulebook.test.ts` R1-A-8. | 80cc355 |
| R1-A-9 | Validation expands `forbiddenFor` to the listed roles plus every role that inherits from one, directly or not. It reads v2 `inherits` and v1 lists, and walks cycles once. So stage 4, plan declares and the plan-cap check all see the full list without other changes. The policy hash now depends on the role graph. | `test/rulebook.test.ts` R1-A-9. `test/pipeline.test.ts` R1-A-9 (stage 4). | cfefca2 |
| R1-A-10 | `runEngine`'s sanitise reads every field of the engine output once into a local: outcome, rule hits, scores, hold. | `test/risk-engine.test.ts` R1-A-10 (Proxy getters that change between reads). | 0486714 |
| R1-A-11 (display) | The display now also escapes U+180F, U+17B4, U+17B5 and U+2800. The regex lists its code points as escapes instead of literal invisible characters. New `hasNonAscii()`. | `test/display.test.ts` R1-A-11 ×2. | 23d723b |
| R1-A-12 | D-18-40, strict parsing. `parseStrict` enforces `const` (`not_const`), `pattern` (`pattern`; Unicode mode, else plain; a pattern that never compiles refuses every value), `maxLength` in code points (`too_long`), `false` sub-schemas (`false_schema`), `anyOf` (one branch) and `oneOf` (exactly one branch) (`wrong_type`). | `test/canonical.test.ts` R1-A-12 ×2. `test/pipeline.test.ts` R1-A-12 (the reviewer's string-or-null `where`). | c57e370 |
| R1-A-13 | An empty `each` array is refused at stage 5 (`target.empty`). | `test/pipeline.test.ts` R1-A-13 (reviewer B's PoC). `test/rulebook.test.ts` (updated assertion). | 358e897 |
| R1-A-14 | `PipelineConfig.now()` takes the gate clock. When it is set, every stage reads the call's time from it, once per call, and `PipelineInput.now` is ignored. `PipelineInput.now` is now optional (tests). With neither, the call throws. | `test/pipeline.test.ts` R1-A-14. | 2605d08 |

## Held back: finished, but each needs files outside R1-A's list

Each item below is a commit ready to apply on top of `fix/18-r1-a` (in this order), plus a fixture patch for the other files. The coordinator has the patch files. With all of them applied, every gate passes: 2,569 tests, 99.62 % statements.

1. **R1-A-3, `onVariant` (D-18-38).**
   - At stage 5, each target value is compared with its canonical form: the whole value, before capture. A value that differs gets the generic refusal (`target.variant`). With `target.onVariant: 'forward'`, the canonical value replaces it instead, and that is what the tool receives. A number whose canonical text differs is refused either way.
   - `onVariant` defaults to `'refuse'` and is part of the normalised rulebook and the policy hash.
   - SP-4 is rewritten to D-18-38: spelling variants are refused by default; with `'forward'`, every spelling shares one window, matches a plan naming INV-42, and the tool gets `inv-42`. SP-1 to SP-3 use the canonical spelling. GN-2's `send_email` forwards.
   - Outside files: `test/declare-intent.test.ts` (DI-10: `onVariant: 'forward'` on `push_branch`, and the `ran` expectation becomes the canonical `{"branch":"main","repo":"repo-a"}`); `test/holds.test.ts` (`onVariant: 'forward'` on `push` and `send_email`); `test/plan-targets.test.ts` (`onVariant: 'forward'` on `void_invoice`).
2. **R1-A-4, anchored `capture`.**
   - `capture` must now match the whole canonical value, like `pattern`.
   - The draft's `@([a-z0-9.-]+)$` no longer captures anything. Fixtures use `[a-z0-9._%+-]*@([a-z0-9.-]+)`, which takes the domain and still accepts a plan target written `@example.com`.
   - Outside files: `test/holds.test.ts` (the same capture on `send_email`), and `18-RULEBOOK-DRAFT.md`'s `send_email` example.
3. **R1-A-7, the rolling-cap half (D-18-41).**
   - A rolling-cap refusal is always the generic refusal (stage 6 under a plan, stage 9 without one), never the over-limits hint.
   - Outside file: `test/reservation.test.ts` QU-2 expects `GENERIC_REFUSAL_TEXT` instead of the hint.
4. **R1-A-11, the `nonAscii` fact.**
   - `holdFacts` sets `nonAscii` next to `mixedScript`, so an approver is told when a target holds any character outside ASCII. That catches a whole-word look-alike written in one other script, which `mixedScript` misses.
   - Outside files: `src/holds/admit.ts` (which is in no batch's list), and `test/holds.test.ts` (three facts expectations, plus a new R1-A-11 test calling `holdFacts`).

## Contracts with R1-B

- `PlanCheck` failure: `generic?: true` (landed). The plan store sets it when the exceeded limit came from a cap.
- Gate clock: `src/gate.ts` should pass `now: () => <gate clock>.now()` to `createPipeline`. Until it does, the pipeline uses `PipelineInput.now` as before.

## Notes

- **Operation record size (pre-existing; R1-B area, D-18-44).** The operation record keeps one window charge per unique target, and it must fit 16 KiB. So a call with more than about 80 unique `each` targets under an `approvalThreshold` is refused at stage 9 (`quota.store_refused`). This fails closed, but it is well below the 256-element cap.
- **Schema `pattern` is not length-capped.** The 4 KiB cap applies to rulebook regexes, as specified. A tool's own schema `pattern`, now enforced by strict parsing, runs on the full string.
- **`exists` on `null`.** Under D-18-40, a field sent as `null` is absent. A hold such as `contact.owner exists` does not fire for `owner: null`.
- **New evidence rule names:** `measure.invalid`, `target.empty`, `target.too_many`, `target.too_long`, `args.not_const`, `args.pattern`, `args.too_long`, `args.false_schema`. When the held-back items land, they add `target.variant`.

## ADR change log for Phase 20 (D-18-14)

- `PlanCheck` failure gains `generic?: true`.
- `PipelineConfig.now()`; `PipelineInput.now` is optional.
- `StrictSchema` gains `const`, `pattern`, `maxLength`, `anyOf` and `oneOf`, and boolean sub-schemas (`StrictSchemaNode`). `StrictReason` gains `not_const`, `pattern`, `too_long` and `false_schema`.
- `TargetRefusal` gains `empty`, `too_many` and `too_long`. New constants: `MAX_TARGET_ELEMENTS` (256), `MAX_REGEX_INPUT_BYTES` (4096) and `MAX_HANDLER_TIMEOUT_MS`.
- Normalised `forbiddenFor` includes inheriting roles.
- When the held-back items land: `TargetRule.onVariant` (normalised, default `'refuse'`), `forwardTarget()`, and the `nonAscii` hold fact.

## Gates (branch head, before this summary)

typecheck, typecheck:test and build pass. test:coverage: 54 files, 2,563 tests, 99.62 % statements. `npm run latency -- --quick` was run before every commit; the numbers are reported to the coordinator and not judged here.
