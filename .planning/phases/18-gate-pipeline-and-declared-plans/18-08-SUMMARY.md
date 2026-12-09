---
phase: 18-gate-pipeline-and-declared-plans
plan: 08
status: complete
requirements: [REQ-v2-declare-intent, R-4, R-5, R-35, R-32, FU-12, FU-16]
---

# 18-08 Summary: declare_intent, plans, per-tool limits, targets, admission limits, PH-2 timing job

## What was built

- `src/plans/declare.ts`:
  - `DECLARE_INTENT_DEFINITION`, the frozen definition. Its schema describes `max_measure` as "measure, in the tool's unit".
  - `parsePlanRequest`, strict validation of the request:
    - unknown keys and accessors are refused at every level;
    - the goal is at most 500 characters;
    - the plan names 1 to 10 unique tools;
    - limits are per tool, `max_calls` 1..1e9 and `max_measure` 0..1e9, for named tools only;
    - `expires_in_seconds` is 1 to 604,800;
    - each tool has 1 to 10 targets, each part at most 128 bytes, and a composite target is a `string[]`.
  - The wire results. An approved plan echoes only the limits and targets the agent sent. A held plan returns `plan_handle`, `hold_id` and a fixed message. Every refusal is `Plan denied. (decision dec_…)`.
- `src/plans/plan-store.ts`, `createPlanStore`:
  - **Plan lookup for stage 6 (checks 1 to 5).** Every handle (garbage, compacted or another principal's) gets the same work:
    - one keyed digest under the content key;
    - one store read of `plan/<digest>`;
    - the same `invalid` hint when it fails.
  - **The remaining checks:** a pending plan gets the `pending` hint; an expired plan or a changed policy hash gets `expired`; a tool or a canonical target outside the plan gets `not_in_plan`; a call over the tool's limits gets `over_limits`.
  - **`declare`:**
    - A named tool must be in the startup snapshot, visible to the role and not forbidden; otherwise the plan is denied.
    - `max_measure` is refused for a tool that has no measure.
    - Targets are canonicalised by the tool's target rule, and a composite target is stored as its canonical JSON array. A sensitive tool named without targets is denied.
    - Caps come from `planCapFor`: the role's table, then `'*'`, then none. A missing limit takes the cap's value. A tool with no cap, a limit above the cap, or an expiry above the table's `maxExpiresInSeconds` makes the plan held.
    - The plan-hold approver is the tool's `hold.approverRole`, else `planApproverFor`, which applies the role's override.
    - The configured `RiskEngine.evaluatePlan` runs through `runEngine` and sees the caps per tool. It may deny a plan or hold one; it never widens a plan.
  - **What a plan writes, in one CAS batch:**
    - the plan record;
    - a `pending` plan-hold record under `hold/<keyed digest of hold_id>`;
    - a `hold.created` outbox event;
    - the admission records;
    - a `plan` evidence record.
  - **Metrics:** refusals by rule, unused bursts, and counts of approved and held plans.
- `src/plans/admission.ts`: pure admission functions over per-person (`userKey`) and deployment-wide records.
  - Open plans per person.
  - Pending holds per person; a plan hold counts for at least 15 minutes.
  - A token-bucket rate limit, 60 a minute with bursts of up to 20.
  - Above-cap requests per 24 hours, the limit taken from the role's table (FU-16).
  - A deployment-wide limit on open plans and pending holds together.
  - `perRole` overrides.
  - FU-12: counting auto-approved plans that expire unused, and detecting a burst of them (`plan.unused_burst`).
- `src/gate.ts`:
  - `tools/list` returns `search_tools`, `declare_intent`, `call_tool`.
  - `declare_intent` is handled directly and as `call_tool`'s inner name, on one path with the same answer.
  - The plan store is the stage-6 lookup by default; a test may inject its own.
  - New `GateOptions`: `store`, `contentKey` (a lazy getter) and `unusedBurst`. New `Gate.planMetrics()`.
  - `newServer` advertises `tools.listChanged` and sends `notifications/tools/list_changed` once the client has initialised; a failed send is ignored.
- `src/core.ts`: `MCPackEngine.advertisePlanHandle(tools)`. The schemas `search_tools` returns for those tools carry `plan_handle`. Each copy is built once; the index is unchanged.
- `src/serve.ts`: passes the store and the content key to `createGate` (deviation 1 below).
- `test/harness/ph2-timing.ts`: the PH-2 timing check as its own statistical job, following ADR-003 §1 rule (b) as pre-registered.
  - **Method:** server-side time to the decision; 3 repeats of 1,000 interleaved calls per class (garbage, compacted, foreign); and in each repeat an A/A control of two more garbage batches.
  - **Verdicts:**
    - LEAK (exit 1) when a class has a median gap over 25 µs and a Mann–Whitney p below 0.01 in at least 2 of the 3 repeats.
    - INVALID (exit 2) when the A/A control trips that test in more than 1 repeat.
    - PASS (exit 0) otherwise.
  - **Options:** `--quick` uses 200 calls per batch. `--inject-delay-us N` is the self-test.
- `.github/workflows/ci.yml`: a new `ph2-timing` job on the pinned `ubuntu-24.04` image, outside the coverage suite. It runs the full harness, then the self-test, which must report LEAK. No `*.test.ts` file contains a PH-2 timing assertion.

## Tests

- `test/declare-intent.test.ts`:
  - DI-1, DI-3 (the notification, and a failed push), DI-4.
  - Strict validation cases.
  - TM-19: a generic Plan denied that names no tool.
  - PH-2, text and shape: garbage, malformed, compacted and foreign handles give byte-identical answers with exactly one `plan/` read each.
  - Plan checks 2 to 5.
  - PH-5: no limit is echoed that the agent didn't send, plus a 300-case property test.
  - DI-9, DI-10, DI-8.
  - Engine, store-failure and late-key cases.
- `test/plan-targets.test.ts`: PT-1, including SP-4's spellings; PT-2; PT-3, a 300-case property test.
- `test/admission.test.ts`:
  - FL-1: open-plan and rate limits, with the bound stated before the run.
  - FL-2: the deployment-wide bound, stated before the run.
  - DI-5: the fourth above-cap request in 24 hours, through a second OAuth client, is denied.
  - PH-5 extended: a plan hold whose plan expires after 1 s still counts for 15 minutes.
  - DI-6 (FU-12) and DI-7 (FU-16).
  - Unit tests of the pure functions.
- `test/call-tool.test.ts`: DI-2 replaces the old CT-3 checks for `declare_intent`. CT-4 now treats `declare_intent` as part of the standard surface.

## Deviations

1. **Files outside `files_modified`, approved by the CTO:**
   - `src/serve.ts`, only to pass the store and a lazy content-key getter into `createGate`. A `WeakMap` slot is filled by `startAssembled` once the keys have loaded.
   - `test/wrap.test.ts`, `test/eras.test.ts`, `test/serve.test.ts`, `test/build.test.ts`, `test/analytics-integration.test.ts` and `test/semantic-index-build.test.ts`, only for the expected tool list (now three tools) and one matching length check.
   - `test/serve.test.ts`'s projection test now normalises decision IDs before its byte comparison. Its `declare_intent {}` case now returns `Plan denied.` with a random decision ID.
2. Every `declare_intent` refusal, admission limits included, reads `Plan denied. (decision dec_…)`. That is the generic refusal for `declare_intent`.
3. A plan hold that covers several tools with different approver roles keeps the first in `approverRole` and lists all of them in `approverRoles`, in request order. 18-11 decides how such a hold is approved.
4. A tool with no cap in either table and no requested limit gets an unlimited internal limit. Such a plan is always held, so the approver sees the limit and decides on it.
5. Plans are looked up only under the active content key, not retired keys.
6. Without deployment keys, the gate uses a random per-process content key. **This applies only outside enforce mode.** Enforce mode with a rulebook needs `config.keys`, and `startAssembled` loads them before anything is served.
7. FU-12 tracks which plans were used in process memory, capped at 100,000 entries. The burst setting (default 10 in one hour) is an internal gate option, not public config.
8. Plan usage (`used`) is not incremented yet; that is 18-09's reservation. Check 5 therefore compares a single call's measure against the plan's limit.
9. Pending holds deployment-wide are counted in hour buckets, so the count can only run high, never low.
10. A held plan also writes a `hold.created` outbox event in the same batch (D-18-08).
11. The ADR-004 shape changes listed in the change log below.

## ADR-004 change log for Phase 20 (D-18-14)

- `PlanResult`:
  - an approved plan echoes per-tool `limits` (`{ [tool]: { max_calls?, max_measure? } }`) and `targets`, composites as `string[]`, and nothing it wasn't sent;
  - a `denied` result is the refusal text `Plan denied. (decision dec_…)` with `isError`, not a `{ status: 'denied' }` object.
- New internal `PlanRecord` and `PlanHoldRecord`. The hold record carries `approverRoles` alongside `approverRole`, and `countsUntil`.
- Store keys: `plan/<keyed digest>`, `hold/<keyed digest>`, `admission/user/<keyed digest of the userKey>` and `admission/deployment`.
- New evidence rules: `plan.unused_burst`, `plan.above_cap_limit`, `plan.open_limit`, `plan.pending_hold_limit`, `plan.rate_limit`, `plan.deployment_limit`, `plan.invalid_request`, and the `plan.*` denial reasons.
- `notifications/tools/list_changed` and `tools.listChanged: true` on every gate server (D-18-01).
- `search_tools` advertises `plan_handle` on tools that need a plan.

## Gates

- typecheck, typecheck:test and build pass.
- test:coverage: 2,463 tests pass, 99.74% statements. The oidc package is unchanged: 416 tests, 100%.
- Every test-ID grep from the plan's verify commands passes.
- The privacy grep prints nothing.
- README and docs were not touched.
- PH-2 timing, `--quick`: PASS. The largest median gaps were 0.08 µs (compacted vs garbage) and 0.07 µs (foreign vs garbage).
- PH-2 self-test with `--inject-delay-us 200`: LEAK, exit 1, as it should.
- Latency (`npm run latency -- --quick`, N=1):
  - added p99 is 0.151 ms;
  - W1/L1/G0@1 is 1.818 ms;
  - N=32 added p99 is 0.035 ms.
  - The run prints FAIL only because a quick run's interval can't be bounded from one run. Quick runs don't count; 18-19 and 18-21 do the full measurement.
