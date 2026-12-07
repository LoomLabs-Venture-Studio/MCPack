---
phase: 17-sdk-2-x-port-and-identity-foundation
plan: 15
subsystem: performance
tags: [latency, benchmark, protocol-2026-07-28, createMcpHandler, es256, adr-002, f-7]
status: stopped-at-escalation

# Dependency graph
requires:
  - phase: 17-sdk-2-x-port-and-identity-foundation (plan 17-13)
    provides: "createMCPackServer on SDK 2.x with createHttpListener (the fetch face measured here)"
  - phase: 17-sdk-2-x-port-and-identity-foundation (plan 17-09)
    provides: "createOidcVerifier (ES256 verification in the measured path)"
provides:
  - "17-LT-latency.md: the full-length 2026-07-28 re-measure, recorded against ADR-002 line 1"
affects: [phase-18]

# Tech tracking
tech-stack:
  added: []
  patterns: []

key-files:
  created:
    - .planning/phases/17-sdk-2-x-port-and-identity-foundation/17-LT-latency.md
  modified: []

key-decisions:
  - "None taken in this plan. ADR-002 line 1 failed; the CTO escalated to the board, which decides the response (ADR-002 §3)"

patterns-established: []

requirements-completed: []

# Metrics
duration: about 7 min (benchmark run)
completed: not completed (stopped at the escalation)
---

# Phase 17 Plan 15: latency re-measure on protocol 2026-07-28 Summary

**Stopped at the escalation, not complete.** Task 2 ran full length on 2026-12-07 with every run on protocol `2026-07-28`. MCPack's non-durable decision path, including ES256 verification, misses ADR-002 line 1 at both judged points. The result is recorded in `17-LT-latency.md`. The CTO escalated it to the board. No code, test, harness, budget or threshold was changed.

## Verdict (copied from `17-LT-latency.md`)

N=1: added p99 = 1.924 ms (limit 1 ms) FAIL
N=32: added p99 = 2.969 ms (limit 2 ms) FAIL

Result: FAIL — escalated to the CTO

## Performance

- **Benchmark run:** 2026-12-07, 06:37:54–06:45:00 UTC (about 7 min)
- **Tasks:** Task 1 (harness) is in the branch base; Task 2 ran and its result is recorded. The plan stops here under Task 2's FAIL rule.
- **Files:** 2 created (`17-LT-latency.md`, this summary)

## Accomplishments

### Task 1: shared corpus and the era-asserted harness

- `test/harness/corpus.ts`, `test/harness/latency-v2.ts` and the `latency` script are already in the branch base (`cd755fd`), from which `feat/17-15` was created. This summary does not re-verify Task 1's acceptance criteria.

### Task 2: full-length run and the recorded result

- `npm run latency` ran full length (`quick: false`): 2,000 warm-up and 20,000 measured calls per run, 5 interleaved repetitions, N = 1, 8, 32 and 128, 70 runs in all. Every run recorded `protocol: "2026-07-28"`.
- **Cells (W1, L1, median of 5 run p99s):**

  | N | B1′ p99 | G0′ p99 | Added p99 |
  |---|---|---|---|
  | 1 | 0.608 ms | 2.532 ms | 1.924 ms |
  | 8 | 2.604 ms | 3.718 ms | 1.114 ms |
  | 32 | 5.158 ms | 8.127 ms | 2.969 ms |
  | 128 | 19.828 ms | 28.697 ms | 8.869 ms |

- **ES256 verify:** p50 0.057 ms, p99 0.139 ms (n = 5,000). The JWKS was fetched once.
- **Context (reported, not judged):** W1c through `call_tool` adds 1.986 ms (N=1) and 3.052 ms (N=32); L2 loopback HTTP adds −0.857 ms (N=1) and 10.045 ms (N=32).
- **Observation (not a decision):** the p50 overhead at N=1 is about 0.16 ms while the p99 overhead is about 1.9 ms, so the miss is in the tail rather than a per-call cost. ES256 verification (p99 0.139 ms) can't explain the gap on its own.
- **Environment:** a desktop CPU (Intel Core i7-14700KF) under WSL2; likely faster than typical server CPUs, so production numbers would probably be higher. Details in `17-LT-latency.md`.

## Task Commits

1. **Task 2: record the re-measure** - the `docs(17-15)` commit that adds `17-LT-latency.md` and this summary.

`STATE.md`, `ROADMAP.md` and `REQUIREMENTS.md` are not touched.

## Verification

| Check | Result |
|---|---|
| Task 2 `<automated>` verify (full report, era on every run, a `Result:` line, no home-directory path) | pass |
| Report is full length | `quick: false` |
| Every run on `2026-07-28` | 70 of 70 |
| Verdict lines compare against 1 ms (N=1) and 2 ms (N=32) as ADR-002 line 1 states (LT-1) | yes |
| L2 and W1c reported, not judged (LT-2) | yes |
| Privacy: private terms and absolute paths in both files and the commit message | 0 hits |

## Decisions Made

None. Under ADR-002 §3 and `16-THRESHOLDS.md` §4.6, a missed line is recorded and answered with a design change; only the board may loosen the budget. The board decides.

## Deviations from Plan

**1. [Process] The run was done before this record.** The full-length benchmark had already run when this summary and `17-LT-latency.md` were written; it was not re-run. The numbers come from the gitignored `test/harness/latency-v2-report.json` and the run's console output, which agree.

**2. [Process] Shell.** Node 22.23.3 via `nvm use 22.23.3`, as instructed.

**Total deviations:** 2, both process. No change to code, tests, harness, budget or thresholds.

## Issues Encountered

- **ADR-002 line 1 fails on the target protocol** at N=1 (1.924 ms against 1 ms) and N=32 (2.969 ms against 2 ms). Phase 16's line 1 PASS (+0.016 / +0.231 ms) was measured on the 2025-era path over the in-memory transport on a different machine (F-7), so it does not carry over.

## User Setup Required

None.

## Next Phase Readiness

- **Blocked on the board's decision** about the line 1 miss (ADR-002 §3). Roadmap success criterion 5 (latency part) is not met.
- Phase 18's CI latency check (D-17-28) depends on that decision.

## Self-Check: STOPPED AT ESCALATION

- `17-LT-latency.md` exists and has one `Result:` line (FAIL).
- The plan stopped after writing it, as Task 2 requires on FAIL; the CTO escalated to the board.
- No code, test, harness, budget or threshold was changed.

---
*Phase: 17-sdk-2-x-port-and-identity-foundation*
*Stopped: 2026-12-07*
