# 18-06 Summary: rulebook validation, policy hash, RiskEngine

**Status:** done. Requirements REQ-v2-risk-engine, R-9, R-35, FU-16.

## What was built

- `src/rulebook/types.ts`: the signed-off `Rulebook`, `ToolRule`, `TargetRule`, `HoldRule`, `Condition`, `ArgPath`, `CanonicaliseStep`, `PlanCaps`, `RollingCap`, `AdmissionLimits` (public), plus the internal normalised forms, `DEFAULT_ADMISSION` and `CANONICALISE_ORDER`.
- `src/rulebook/target.ts`: JSON Pointers (bare name → pointer, own properties only), the six steps always in the fixed order, `canonicaliseTarget`/`targetOfCall` (steps, capture, full-match pattern; composite targets as a canonical JSON array of parts), `readMeasure` (value/length/bytes read from the arguments), and the one `evaluateCondition` shared by `denyIf` and `hold.when` (missing pointer: all false except exists/notExists; target parts compared canonically; any-element on arrays).
- `src/rulebook/validate.ts`: `normaliseRulebook` (validation rules 1–8 and 10; rule-11 warnings; refusals name the path), `policyHash` (`sha384:<base64url>` over canonical JSON of the normalised rulebook), `planCapFor`, `planApproverFor`.
- `src/engine/risk-engine.ts`: `RiskEngine`, `Decision`, `CallContext`, `PlanContext`, `PlanRequest`, `PlanView`, `RuleHit`, `Limits`, `Outcome`, `Severity`, and `runEngine` (throw/timeout/malformed output → deny or configured hold; critical never allows; 16 rules / 16 scores).
- `src/engine/rule-engine.ts`: `createRuleEngine(rulebook)`, the deterministic rule-only reference engine.
- `src/types.ts`, `src/serve.ts`: `config.rulebook` and `config.riskEngine` (both in `CONFIG_KEYS`). The rulebook is validated after the role snapshot. `Assembled` carries `rulebook`, `policyHash` and `riskEngine`. The store guard now also fires on `config.rulebook`.
- `src/index.ts`: exports the rulebook and RiskEngine types (types only).

## Tests

`test/rulebook.test.ts` (68): RB-1–RB-8 (RB-8 is one case per validation rule), RB-10–RB-21, GN-5, GN-6, SP-4 (canonicalisation part), VW-3 (startup part), AP-15 (startup part), FU-16.
`test/risk-engine.test.ts` (10): RE-1–RE-7, plan evaluation, and `config.riskEngine` startup checks.

## Deviations and interpretations (accepted by the CTO)

1. **Cross-tenant role (AP-15).** Roles can't name a tenant in config. A role reference containing `/` that is not a defined role is treated as tenant-qualified and refused with an AP-15 message. A defined role whose name contains `/` is accepted.
2. **VW-3 at startup.** There is no display option, so a facts-only `display` key is refused as an unknown key, with a message citing VW-3.
3. **`assemble`'s `input.rulebook`** stays a guard-only input. SS-7 passes a stub through it and must not be validated.
4. **Conditions on targets** see the value after the target's steps and before capture. Otherwise the draft's own `email.external` condition would see only the domain.
5. **Open choices:** windows and timeouts must be at least 1; targets may be strings or numbers; a given `admission` block needs all five limits, as the type says; regexes compile in Unicode mode; `casefold` is upper-casing then lower-casing (`ß` becomes `ss`).
6. **Pinned key lists.** `test/serve.test.ts` and `test/wrap.test.ts` were edited (CTO-approved) only to insert `"rulebook"` and `"riskEngine"` into the pinned config-key lists.
7. **Engine caps.** As the plan says, rule and score counts over 16 are truncated. ADR-004's `PERSISTED_LIMITS` comment calls that an engine error, so the plan wins here. Critical hits are found before truncation and kept first, so one is never dropped. A rule ID or score key over 64 bytes (or empty), or a non-finite score, is an engine error and fails closed. A critical hit on an `allow` maps to `deny`.
8. **`config.riskEngine`.** No later 18-* plan adds a `riskEngine` key, so it is added here (`riskEngine?: RiskEngine`, shape-checked at startup) and the RiskEngine types are exported. Wiring it into the pipeline is the pipeline plans' work.
9. **Rule engine `evaluatePlan`.** The rule engine has no `evaluatePlan`. `runEngine` allows a plan when an engine has none, and caps are enforced by core (18-08).

## ADR-004 change log for Phase 20 (D-18-14)

- `Limits.amount` → `Limits.measure`. `PlanView.limits`/`used` and `PlanContext.caps` become per tool (G1).
- `CallContext.target` becomes `readonly { hash, usedInWindow }[]`, one entry per canonical target. A new `CallContext.usedInWindow` covers a tool without a target (G3, G8).
- `PlanRequest.limits?: { [tool]: { max_calls?, max_measure? } }` replaces `max_calls`/`max_amount`. `targets` values may be `string[]` for a composite target (G1, D-18-35).
- New config key `riskEngine` on `MCPackConfig`.
- `runEngine`'s cap behaviour: truncation, not error, for counts (item 7 above).

## Gates

typecheck, typecheck:test and build pass. test:coverage: 2382 tests pass, 99.88% statements. The oidc package's coverage gate is unchanged (416 tests, 100%). Every test-ID grep from the plan's verify commands passes. The privacy grep prints nothing. README and docs were not touched.
