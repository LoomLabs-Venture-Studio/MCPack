---
phase: 18-gate-pipeline-and-declared-plans
plan: 19
status: blocked-at-checkpoint
requirements: [REQ-v2-latency-cpu-ci]
---

# 18-19 Summary: latency CI (ungated and plan-gated), zero runtime deps

## What was built

- **`test/harness/latency-gated.ts`:**
  - **Gp′**, the plan-gated workload, built through `assemble`, `startAssembled` and `servingSurface` with the test-only memory store and keys. The rulebook gives `bench_noop` a plan requirement, a measure, a target, a hold threshold, a denyIf condition and a rolling cap. One plan is declared per run, and each call carries its `plan_handle`.
  - The run order (`gatedPlan`), the verdict (`gatedVerdict`, with PASS on the CI upper bound) and the exit code (`gatedExitCode`).
  - The file is also the one-run child process for Gp′.
- **`test/harness/latency-v2.ts`:**
  - `--gated` runs B1′, G0′ and Gp′ at N = 1 and 32 in alternating order. It exits 1 when a Gp′ verdict fails; G0′ − B1′ is reported with its verdict.
  - `--reps N` and `--stub-delay-ms N` work in gated mode only.
  - `runChild` takes the child's path.
  - Default and wrap modes are unchanged.
- **`.github/workflows/ci.yml`:**
  - A new blocking `latency` job on `ubuntu-24.04`, running `--gated --reps 15`, with a 90-minute timeout.
  - A `zero-runtime-deps` step in `core`.
- **`test/latency-gated.test.ts`:**
  - LC-1: the workload's shape, plus a real in-process run: one plan, one operation record per call, and refusal past `max_calls`.
  - LC-2: the verdict is judged on the CI upper bound, and an unbounded CI fails a full run.
  - LC-3: `--gated --quick --reps 6 --stub-delay-ms 3` exits 1 with an N=1 FAIL. It takes about 55 s.
- **`18-LC-latency.md`:** the first full run.

## Verdict (checkpoint, Task 2): FAIL, escalated to the board

| Workload | N | HL (ms) | 95% CI (ms) | Limit | Verdict |
|---|---|---|---|---|---|
| Gp′ − B1′ (gated) | N=1 | 1.416 | 1.375–1.449 | 1 ms | FAIL |
| Gp′ − B1′ (gated) | N=32 | 75.954 | 74.560–102.272 | 2 ms | FAIL |
| G0′ − B1′ (W1) | N=1 | 0.910 | 0.864–0.951 | 1 ms | PASS |
| G0′ − B1′ (W1) | N=32 | 0.955 | 0.532–1.339 | 2 ms | PASS |

The limits, repetitions and method are unchanged. Task 2's automated check (`N=1.*PASS` and `N=32.*PASS` for the gated workload) is not met. The plan stays blocked until the board decides.

## Deviations

1. **No report file in gated mode.** `.gitignore` is not in `files_modified`, so no ignored report name exists for gated mode. Writing one of the existing names would overwrite the line 1 report. The summary JSON, with every pair, goes to stdout instead.
2. **LC-3 runs the harness through `npx --yes tsx`.** `tsx` is not a dependency, and adding it would be a new dependency.
3. **Gp′'s arguments.** They are W1's arguments plus `plan_handle` (workload `Wg`).
4. **Gp′'s build path.** Gp′ uses `assemble`, `startAssembled` and `servingSurface` directly. `createMCPackServer` can't take a store, and enforce mode with a rulebook refuses the default memory store (D-18-36).
5. **The CI `latency` job fails as committed.** It will stay red until the board decides on the gated FAIL.

## ADR-004 change log for Phase 20 (D-18-14)

None.

## Gates

- typecheck, typecheck:test and build pass.
- test:coverage: 2,502 tests pass, 99.69% statements. The oidc package is unchanged: 416 tests, 100%.
- `--gated --quick` exits 0. It isn't judged, because one repetition can't bound the CI.
- The LC-1 to LC-3 greps pass. The privacy grep prints nothing.
