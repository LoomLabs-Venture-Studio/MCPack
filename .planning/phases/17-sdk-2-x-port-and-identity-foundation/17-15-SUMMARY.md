---
phase: 17-sdk-2-x-port-and-identity-foundation
plan: 15
subsystem: performance
tags: [latency, benchmark, protocol-2026-07-28, createMcpHandler, es256, adr-002, f-7, signature-cache]
status: complete

# Dependency graph
requires:
  - phase: 17-sdk-2-x-port-and-identity-foundation (plan 17-13)
    provides: "createMCPackServer on SDK 2.x with createHttpListener (the fetch face measured here)"
  - phase: 17-sdk-2-x-port-and-identity-foundation (plan 17-09)
    provides: "createOidcVerifier (ES256 verification in the measured path)"
provides:
  - "17-LT-latency.md: the full-length 2026-07-28 re-measure, run 1 (FAIL, history) and run 2 after the board-approved fix (PASS), recorded against ADR-002 line 1"
  - "A bounded verified-signature cache in the OIDC verifier, plus fixes F1 and F4 on the G0′ path"
affects: [phase-18]

# Tech tracking
tech-stack:
  added: []
  patterns:
    - "Verified-signature cache: HMAC-keyed, bound to the served KeyObject, claim checks on every request"

key-files:
  created:
    - .planning/phases/17-sdk-2-x-port-and-identity-foundation/17-LT-latency.md
  modified: []

key-decisions:
  - "Board: after the run 1 FAIL, profile first, then fix (budget unchanged; ADR-002 §3)"
  - "Board: approved a bounded verified-signature cache in the OIDC verifier, together with F1 and F4"

patterns-established: []

requirements-completed: [REQ-v2-latency-remeasure]

# Metrics
duration: about 7 min per benchmark run (two full-length runs)
completed: 2026-12-07
---

# Phase 17 Plan 15: latency re-measure on protocol 2026-07-28 Summary

**Complete.** The first full-length run failed ADR-002 line 1 and was escalated. The board chose to profile first, then approved a fix. The re-run after the fix passes both judged points, with the budget and the harness unchanged. Later runs showed the 5-repetition method was too noisy, so the board approved a sounder method (process per run, 15 paired repetitions, 95% CI) with the same limits. Run 6 under that method passes: N=1 added p99 0.699 ms (95% CI 0.638–0.741; limit 1 ms), N=32 0.416 ms (CI −0.051–0.916; limit 2 ms). Wrap mode is reported, not judged: 1.177 ms at N=1, 1.535 ms at N=32. All runs are recorded in `17-LT-latency.md`.

## Verdict (run 2, original method, copied from `17-LT-latency.md`; run 6 under the board's method is now the judged result)

N=1: added p99 = 0.952 ms (limit 1 ms) PASS
N=32: added p99 = -0.054 ms (limit 2 ms) PASS

Result: PASS

## Performance

- **Run 1 (before the fix):** 2026-12-07, 06:37:54–06:45:00 UTC (about 7 min)
- **Run 2 (after the fix):** 2026-12-07, 14:03:31–14:09:47 UTC (about 6 min)
- **Tasks:** Task 1 (harness) is in the branch base; Task 2 ran twice and both results are recorded.
- **Files:** 2 created (`17-LT-latency.md`, this summary)

## Accomplishments

### Task 1: shared corpus and the era-asserted harness

- `test/harness/corpus.ts`, `test/harness/latency-v2.ts` and the `latency` script are already in the branch base (`cd755fd`). This summary does not re-verify Task 1's acceptance criteria.

### Task 2: run 1, the escalation and the board's decisions

- **Run 1 FAIL.** Full length, 70 runs, every run on `2026-07-28`. N=1 added p99 1.924 ms (limit 1 ms); N=32 added p99 2.969 ms (limit 2 ms). Recorded and escalated to the CTO, then the board; nothing was changed in the meantime.
- **Board decision 1:** profile first, then fix. Profiling found that per-request ES256 verification plus token parsing was about 60% of the added CPU, and that the N=1 tail came from GC pauses.
- **Board decision 2:** approved a bounded verified-signature cache in the OIDC verifier, plus F1 and F4. The budget was not loosened.

### The fix commits (on `feat/17-15-perf`)

1. `00bbff4` perf(17-15): forward a body-less Request from the fetch face (F1)
2. `1d73983` perf(17-15): skip the result schema check for string, null and undefined (F4)
3. `ce70b14` perf(17-15): cache verified token signatures in the OIDC verifier. Keyed by an HMAC of the token, which is never stored; a hit needs the same KeyObject; every claim check still runs on every request; defaults 1,024 entries and 5 minutes; cleared on any key-set fetch.

QA approved all three after differential attack tests (cache on against cache off) that found no acceptance difference.

### Task 2: run 2 and the recorded result

- `npm run latency` ran full length again (`quick: false`): 2,000 warm-up and 20,000 measured calls per run, 5 interleaved repetitions, N = 1, 8, 32 and 128, 70 runs. Every run recorded `protocol: "2026-07-28"`. Same harness and limits as run 1.
- **Cells (W1, L1, median of 5 run p99s):**

  | N | B1′ p99 | G0′ p99 | Added p99 | Run 1 added p99 |
  |---|---|---|---|---|
  | 1 | 0.536 ms | 1.488 ms | 0.952 ms | 1.924 ms |
  | 8 | 2.665 ms | 3.248 ms | 0.583 ms | 1.114 ms |
  | 32 | 5.807 ms | 5.753 ms | −0.054 ms | 2.969 ms |
  | 128 | 20.248 ms | 24.758 ms | 4.510 ms | 8.869 ms |

- **Context (reported, not judged):** W1c through `call_tool` adds 0.696 ms (N=1) and 0.410 ms (N=32); L2 loopback HTTP adds −1.381 ms (N=1) and 13.078 ms (N=32).
- **ES256 verify (run 2):** p50 0.008 ms, p99 0.041 ms, now mostly cache hits (see the caveats). The JWKS was fetched once.
- **Environment:** a desktop CPU (Intel Core i7-14700KF) under WSL2; likely faster than typical server CPUs. Run 2: highest 1-min load 1.43, lowest free memory about 35 GiB, swap 0. Details in `17-LT-latency.md`.

## Caveats (in brief; full text in `17-LT-latency.md`)

- **N=1 margin:** 0.952 ms is 95% of the budget, a 0.048 ms margin. Paired by repetition, all 5 added p99 values are under 1 ms (0.673–0.952 ms). Individual G0′ p99 ranged 1.167–1.519 ms, B1′ 0.494–0.603 ms.
- **One token, repeated:** after the first call every call is a cache hit, as for an agent reusing its access token in a session. A new token's first call still pays full verification (about 0.06 ms p50, 0.14 ms p99, run 1 timing).
- **The ES256 row is cache-dominated in run 2.** The raw signature cost is run 1's: p50 0.057 ms, p99 0.139 ms.
- **N=32 is noise-level:** G0′ is within B1′'s spread; read it as overhead too small to measure there.
- **L2 at N=32 (about 13 ms) is reported, not judged;** it belongs to the full Node edge over sockets.
- **Wrap mode was not measured;** these are build-mode cells.

## Task Commits

1. **Run 1 record:** `368e3a4` on `feat/17-15`, cherry-picked onto `feat/17-15-perf` (the FAIL record).
2. **Fix:** `00bbff4`, `1d73983`, `ce70b14` (above).
3. **Run 2 record:** the `docs(17-15)` commit that rewrites `17-LT-latency.md` and this summary.

`STATE.md`, `ROADMAP.md` and `REQUIREMENTS.md` are not touched.

## Verification

| Check | Result |
|---|---|
| Task 2 `<automated>` verify (full report, era on every run, a `Result:` line, no home-directory path) | pass |
| Exactly one line starting `Result:` in `17-LT-latency.md` | 1 |
| Report is full length | `quick: false` |
| Every run on `2026-07-28` | 70 of 70 |
| Verdict lines compare against 1 ms (N=1) and 2 ms (N=32) as ADR-002 line 1 states (LT-1) | yes |
| L2 and W1c reported, not judged (LT-2) | yes |
| Privacy: private terms and absolute paths in both files and the commit message | 0 hits |

## Decisions Made

None in this plan's record. The two decisions above are the board's (ADR-002 §3). The budget, thresholds and harness are unchanged.

## Deviations from Plan

**1. [Process] Task 2 ran twice.** Run 1 failed and stopped at the escalation as the plan requires. After the board-approved fix, Task 2 was re-run with the same harness and settings, and its record was rewritten to keep run 1 as history.

**2. [Process] Records written after each run.** The benchmark was not re-run to write this record. The numbers come from the gitignored `test/harness/latency-v2-report.json` and the run's console output, which agree.

**3. [Process] Shell.** Node 22.23.3 via `nvm use 22.23.3`, as instructed.

**Total deviations:** 3, all process. Code and tests changed only in the three board-approved fix commits; the harness, budget and thresholds are unchanged.

## Issues Encountered

- **Run 1 failed ADR-002 line 1** on the target protocol at N=1 (1.924 ms) and N=32 (2.969 ms). Resolved by the board-approved fix; run 2 passes.

## Follow-ups (not blocking)

- **QA-1715-M1:** FIFO eviction in the signature cache gets slower at large `maxEntries` (about 14 µs per insert on average at the 65,536 cap, with a spike of about 2 ms once per cycle). The default of 1,024 is fine. Suggested: evict in batches.
- **QA-1715-L1:** an unknown-`kid` refetch empties the cache at most once per `minRefetchIntervalMs` per issuer. Noted; no change needed.
- **QA-1715-I2:** a changelog line saying fetch-face handlers now see a body-less Request, for 17-21.
- **Wrap-mode latency cells** (board request): measure `mcpack()` wrap mode with the same harness, reported but not judged.

## User Setup Required

None.

## Next Phase Readiness

- ADR-002 line 1 holds on protocol 2026-07-28 (roadmap success criterion 5, latency part), with the N=1 margin noted above.
- Phase 18's CI latency check (D-17-28) can build on this harness. The N=1 margin (0.048 ms) is worth keeping in view when it is set up.

## Self-Check: PASSED

- `17-LT-latency.md` exists and has exactly one `Result:` line (PASS); run 1's lines are kept as history and don't start with `Result:`.
- This record commit changes only `17-LT-latency.md` and this summary; no code, test, harness, budget or threshold.

---
*Phase: 17-sdk-2-x-port-and-identity-foundation*
*Completed: 2026-12-07*
