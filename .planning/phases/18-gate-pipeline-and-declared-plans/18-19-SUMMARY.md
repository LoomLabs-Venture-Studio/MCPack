---
phase: 18-gate-pipeline-and-declared-plans
plan: 19
status: complete (board checkpoint resolved 2026-12-08: ADR-002 decision 6)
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

## Deviation after the plan (18-ci, 2026-12-08): LC-3's stub blocks instead of sleeping

**What changed:**
- **Stub:** `--stub-delay-ms` now blocks Gp′'s event loop with `Atomics.wait` for the given time on every call. Before, the handler slept on `setTimeout`.
- **Test:** LC-3 still requires exit 1, an N=1 FAIL and an N=1 HL of at least 2.5 ms. Only a comment was added.
- **Unchanged:** the workload, variants, repetitions, statistic, limits and the unstubbed path.

**Why:**
- LC-3 failed in all 35 test jobs of CI runs 71f66f1 through e64a8ea. Every failure was on the HL assertion: HL ranged from 1.23 to 2.47 ms. The exit code and the FAIL line were always right.
- During a timer's sleep the event loop is idle, and V8 runs its young-generation GC there. A local probe (N=1, 1,000 calls) found all 71 of 71 GC pauses inside the stub's sleep. Only 3 of the 30 slowest calls overlapped a GC pause; without the stub, 30 of 30 did.
- At N=1 the p99 is a call hit by a GC pause. With the timer stub, Gp′ lost that tail, while B1′ kept its own. `setTimeout(3)` also returned as early as 2.05 ms.
- So the stub added about 3.5 ms at p50 but less at p99:
  - Locally the HL was 3.02 ms. Pinned to 2 CPUs it was 2.63 ms, because B1′'s GC pauses grow.
  - On the runners, GC pauses are longer: Gp′'s full-run p99 minus p50 is 2.05–2.33 ms there. The HL fell below 2.5 ms.
- `Atomics.wait` runs no JavaScript and never returns early (minimum 3.07 ms for 3 ms). The stall is therefore in series with the GC pauses.
- A `performance.now()` spin was tried and rejected. It allocates, so the GC ran inside the spin and was absorbed again.

**After:**
- Local LC-3 HL was 4.47, 4.28 and 4.25 ms. Pinned to 4 CPUs it was 4.32 ms; pinned to 2 CPUs, 4.20 ms.
- Cost: the N=32 stub calls now run one after another. That adds about 4 s to each N=32 Gp′ run, and LC-3 takes about 75 s locally instead of about 51 s.

## Change after the board decision (2026-12-08): limits profiles, both variants block

**What changed** (ADR-002 decision 6, D-18-47, D-18-48; limits only):
- **`--limits board|ci`** in gated mode picks one of two constant tables in `latency-gated.ts`. `BOARD_LIMITS`, the default, holds the judged limits: G0′ 1 / 2 ms and Gp′ 1.5 / 20 ms at N=1 / 32. `CI_LIMITS` holds the runners' ceilings: G0′ 50 ms and Gp′ 150 ms at both N.
- **Both variants block.** `judgeGated` judges Gp′ − B1′ and G0′ − B1′, each against its own limit, and a FAIL of either exits 1. Before, only Gp′ set the exit code. The stdout lines and the JSON name the profile and every limit, and mark both variants "blocking". A quick run whose CI can't be bounded is still not judged.
- **CI:** the `latency` job runs `--gated --reps 15 --limits ci`, so it fails only past the ceilings. This resolves deviation 5.
- **Tests:** LC-3 passes `--limits board` explicitly. LC-4 is new: one test checks that both tables hold exactly the board's numbers, and one checks that a G0′ failure alone makes the exit code 1.
- **Unchanged:** the workload, variants, repetitions, statistic and judged code paths. The default mode (`npm run latency`) keeps its own 1 / 2 ms line 1 constants.
