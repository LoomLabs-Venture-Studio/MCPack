---
phase: 18-gate-pipeline-and-declared-plans
plan: 07
status: complete
requirements: [REQ-v2-decision-pipeline, R-9, R-4, R-7]
---

# 18-07 Summary: decision pipeline, stages 1 to 7, and the reserved-argument startup refusal

## What was built

- `src/pipeline/stages.ts`: `createPipeline(config)` runs ADR-003 §1's stages in order for every `tools/call`, direct or through `call_tool`. The first stage that refuses decides, and nothing later runs.
  - Stage 1 (raw scan and identity) stays at ingress and in the gate.
  - Stage 2 is the role check (`Unknown tool`).
  - Stage 3 is the `hold_id` check-back hook. The default is the generic refusal.
  - Stage 4 is `forbiddenFor`.
  - Stage 5 parses the arguments and refuses a missing measure argument (D-18-34, D-18-37 below).
  - Stage 6 is the plan checks through the `PlanLookup` interface. The `NO_PLANS` stub answers every handle with "not valid for this caller". With no handle the answer is `PLAN_REQUIRED`; otherwise it is one of the five fixed hints.
  - Stage 7 runs the rule-only engine (`denyIf` and `hold.when`), then `config.riskEngine`, each through `runEngine` (CTO item 1). A `deny` gives the generic refusal; a `hold` goes to stage 8.
  - Stage 8 is the hold-admission hook. The default is the generic refusal, so a hold fails closed until 18-10.
  - Stage 9 is the `reserve` hook (default: nothing to reserve), then dispatch.
  - The pipeline returns `{ stage, outcome, rulesFired, result }`. Rules fired are for evidence only and never go on the wire.
  - Also exports `parseLoose`, `reservedArgumentOf` and `NO_RULEBOOK_POLICY_HASH`. The last is the policy hash an engine sees when no rulebook is configured.
- `src/pipeline/refusals.ts`: the fixed texts. These are `PLAN_REQUIRED` (16-THRESHOLDS §1.2), the five plan hints, and the generic `Refused.`, each followed by ` (decision dec_<128-bit random>)`. A new decision ID is drawn for every call.
- `src/gate.ts`:
  - `callPath` runs the pipeline. The backend receives a fresh copy of the canonical arguments; `copyArguments` is gone.
  - `call_tool` drops an own top-level `__proto__` from its inner arguments, as the SDK does for a direct call (CT-4 parity).
  - New `assertNoReservedArguments(toolDefinitions)`. Its refusal reads: `MCPack: tool "<t>" declares reserved argument "plan_handle"; rename it.`
  - `GateOptions` gains `schemas`, `rulebook`, `policyHash`, `riskEngine`, `plans` and `hooks`.
- `src/serve.ts`: `assemble()` calls `assertNoReservedArguments` at startup, which covers build and wrap now and proxy later. It passes the schemas, rulebook, policy hash and `riskEngine` to the gate.
- `src/core.ts`: unchanged.

## Decisions (CTO, recorded here)

- **D-18-37: argument parsing by tool.**
  - **Every tool:** arguments are parsed into null-prototype objects, with schema lookup by `Object.hasOwn`. `__proto__`, `constructor` and `prototype` are refused at any depth, nesting past 64 is refused, and only JSON values are accepted. Reserved arguments are stripped, and the backend gets the canonical arguments.
  - **A tool with a rulebook entry** (in enforce mode, every tool, D-18-23) gets full strict parsing (`parseStrict`): unknown keys refused, `required` enforced, types checked, plus measure reading.
  - **A tool without a rulebook entry** has unknown keys refused only where its schema says `additionalProperties: false`. `required` and type checks stay with the tool or the upstream, as before.
  - No build, wrap or passthrough test needed editing.
- **Raw-scan `denied` evidence (ADR-003 §5a, CTO item 2): deferred to Phase 19,** where the evidence chain and sink land. The scan is built into `src/transport/stdio.ts` and `src/transport/http-edge.ts` and runs before identity, so writing the record needs a refusal callback in both transports. The record would also need a placeholder principal. **Phase 19 item.**

## Tests

- `test/pipeline.test.ts`:
  - PL-1: a seeded property test over 600 cases on two separately built pipelines reaches stages 2 and 4 to 9.
  - PL-2: across ten earlier-refusal cases at stages 2 to 7, the engine records zero evaluations.
  - PL-3: the canonical payload is forwarded byte for byte, without reserved names.
  - PL-4: startup refuses `plan_handle` and `hold_id` in a build schema and in a wrapped schema.
  - PL-5: a missing measure argument gets the generic refusal, and `reserve` is never called.
  - D-18-37 cases: a loose schema keeps extra keys while prototype keys at any depth are refused; a closed schema refuses unknown keys; non-JSON values are refused.
  - Also covered: the default hooks, and an engine running without a rulebook.
- `test/plan-hints.test.ts`:
  - PH-1: every plan state on a hidden tool answers `Unknown tool`.
  - PH-3: deny, hold and allow engines are crossed with no handle and with live, expired, garbage and foreign handles, plus a forbidden tool. Answers without a usable plan are byte-identical across engines, the engine records zero evaluations for them, and a foreign handle reads exactly like a garbage one.
  - PH-4: a 500-case property test finds that every hint is one of the six fixed texts plus a decision ID, with no values in it.
- Updated: CT-4 in `test/call-tool.test.ts` and the handler-context cases in `test/gate.test.ts`, to the D-18-37 rules and the generic refusal, with decision IDs normalised.

## Deviations

- PH-3's "`hold` gives `HeldResult`" is tested through an injected stage-8 `admitHold` hook, because hold admission is 18-10's. Without the hook, a hold gets the generic refusal (fail closed).
- `CallContext.target` is not filled yet, and `usedInWindow` is 0. Target hashes need the content key, and usage is 18-09's (quotas).
- PL-3's byte-for-byte check compares against `canonicalise`. A plain JS object always lists integer-like keys first, so `JSON.stringify` of the forwarded object matches only when no key is integer-like.
- `mcpack/*` `_meta` keys: the gate forwards no caller `_meta` to the backend at all, so there is nothing to strip at this point.
- Refusals at stages 3 to 9 record no analytics `denial` event; stage 2 still does, as before.

## ADR-004 change log for Phase 20 (D-18-14)

- New internal `PlanLookup` (`check(query) → { ok, plan } | { ok: false, hint, rule }`) and `PipelineHooks` (`checkBack`, `admitHold`, `reserve`).
- When no rulebook is configured, `CallContext.policyHash` is `NO_RULEBOOK_POLICY_HASH` (sha384 of `null`).
- D-18-37's split between always-on and full-strict parsing should be reflected in ADR-003 §5a.

## Gates

- typecheck, typecheck:test and build pass.
- test:coverage: 2395 tests pass, 99.88% statements. The oidc package is unchanged (416 tests, 100%).
- Every PL and PH ID grep passes, and the privacy grep prints nothing.
- Latency (`npm run latency -- --quick`, N=1 added p99): 0.02 ms before the change and −0.021 ms after. W1/L1/G0@1 is 1.725 ms before and 1.748 ms after. Both quick runs are within run-to-run noise and don't count; 18-19 and 18-21 do the full measurement.
