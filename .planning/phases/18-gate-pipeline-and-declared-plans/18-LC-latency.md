# Phase 18: latency CI, ungated and plan-gated (LC, plan 18-19)

**Status: PASS under the board's decision of 2026-12-08 (ADR-002 decision 6): the second run, after P1, passes the plan-call limit (1.5 / 20 ms) and the no-plan limit (1 / 2 ms), and so does the judged Phase 18 close run (third full run, 2026-12-09, below). The first run failed the original 1 / 2 ms on the gated workload. Repetitions and method are unchanged. Both variants now block: the harness judges these limits as its `board` profile (`--limits board`, the default), and the CI job runs `--limits ci`, which blocks only past the runners' ceilings (50 ms without a plan, 150 ms with one).**

**First full run:** 2026-12-08, 03:39:05–03:56:00 UTC, full length (`quick: false`), 90 runs, every run on protocol `2026-07-28`.
**Harness:** `npx tsx test/harness/latency-v2.ts --gated --reps 15` (gated mode writes no report file; the numbers below are copied from its stdout).
**Judged against:** ADR-002 line 1 (1 ms at N=1, 2 ms at N=32), by the board's method (17-LT-latency.md).

## Method

- **Process per run.** B1′ and G0′ run in `latency-v2-run.ts`; Gp′ runs in `latency-gated.ts`. No two variants share a process.
- **Order.** Per repetition and N: B1′, G0′, Gp′ on even repetitions, the reverse on odd ones.
- **Repetitions and load.** 15 repetitions at L1, N = 1 and 32. Each run is 2,000 warm-up and 20,000 measured calls.
- **Statistic.** Paired differences of run p99 against B1′, the Hodges–Lehmann estimate, and an exact Wilcoxon 95% CI (T = 25). PASS only if the CI's upper bound is within the limit.
- **Limits (ADR-002 decision 6, `--limits`).** G0′ and Gp′ both block, each against its own limit; a FAIL of either exits 1.
  - `board` (the default; the judged limits, on the board's machine): G0′ 1 ms at N=1 and 2 ms at N=32; Gp′ 1.5 ms at N=1 and 20 ms at N=32.
  - `ci` (the CI `latency` job; ceilings on GitHub's runners): G0′ 50 ms and Gp′ 150 ms, at both N.
  - The two runs below predate the profiles: they were judged against ADR-002 line 1 (1 / 2 ms) for both variants, with only Gp′ blocking.
- **Variants:**
  - **B1′:** bare SDK 2.x.
  - **G0′ (W1, ungated, blocking):** as in 17-LT.
  - **Gp′ (Wg, plan-gated, blocking):**
    - G0′'s edge, identity and corpus, with an enforce-mode rulebook in which `bench_noop` needs a plan.
    - The rule for `bench_noop` has a measure, a target, a hold threshold, a denyIf condition and a rolling cap.
    - The state store is the test-only memory store, with keys.
    - One plan is declared per run. Every call carries its `plan_handle`, so it goes through the plan lookup, the rule engine and an in-memory reservation (a CAS batch) before dispatch.

## Environment

The machine is the same as 17-LT:
- Intel Core i7-14700KF with 24 logical processors.
- Linux 6.6 under WSL2.
- Node 22.23.3.

Load and memory during the run:
- The highest 1-minute load was 1.47.
- Free memory was at least 37 GiB.
- Swap was 0.

## Cells (median run p99, [min–max], ms)

| N | B1′ | G0′ | Gp′ |
|---|---|---|---|
| 1 | 0.674 [0.612–0.811] | 1.555 [1.511–1.766] | 2.093 [2.038–2.133] |
| 32 | 6.225 [5.414–6.866] | 7.086 [6.790–7.662] | 82.425 [78.409–156.109] |

At N=32, Gp′ ran at about 475 calls/s against G0′'s 8,680 calls/s.

## Verdicts

| Workload | N | HL (ms) | 95% CI (ms) | Limit | Verdict |
|---|---|---|---|---|---|
| Gp′ − B1′ (gated, blocking) | N=1 | 1.416 | 1.375–1.449 | 1 ms | **FAIL** |
| Gp′ − B1′ (gated, blocking) | N=32 | 75.954 | 74.560–102.272 | 2 ms | **FAIL** |
| G0′ − B1′ (W1, ungated, reported) | N=1 | 0.910 | 0.864–0.951 | 1 ms | PASS |
| G0′ − B1′ (W1, ungated, reported) | N=32 | 0.955 | 0.532–1.339 | 2 ms | PASS |

The harness exited 1.

## Observations for the board (not a fix)

- **N=32:**
  - All 32 workers reserve against one plan. They also share one cumulative window (`usage/`) and one rolling cap (`rolling/`).
  - A version conflict re-runs stages 6 to 9, up to 64 attempts (18-09). The reservations therefore serialise and retry, so p50 is about 67 ms.
  - This is the workload the plan specifies: a plan declared once, with every call reserving in memory.
- **N=1:**
  - The gated path adds about 0.5 ms over G0′. That covers the plan lookup, the engine, the reservation batch with its evidence and operation records, and the settle write.
  - G0′ itself is already at an HL of 0.91 ms against the 1 ms limit.
- **Every call writes records.** It writes an operation record and two evidence records, so the memory store grows by about 3 records per call.

## Second full run (after review round 1 and performance plan P1)

**Run:** 2026-12-08, 13:18:19–13:26:21 UTC, full length, 90 runs, protocol `2026-07-28`, Node 22.23.3, the same machine and method; tree e64a8ea (P1 merged). The highest 1-minute load at the start was 1.08. No call failed.

An earlier attempt the same day (13:10–13:18 UTC) ran on Node 24.13.0 by mistake (the shell's nvm default) and is not judged. For the record only: Gp′ − B1′ N=1 HL 0.462 ms (CI 0.444–0.480), N=32 HL 12.382 ms (CI 12.191–12.560); G0′ − B1′ N=1 0.128 ms, N=32 −0.139 ms.

### Cells (median run p99, [min–max], ms)

| N | B1′ | G0′ | Gp′ |
|---|---|---|---|
| 1 | 0.686 [0.590–0.786] | 1.420 [1.375–1.480] | 1.940 [1.900–2.001] |
| 32 | 5.939 [5.466–6.884] | 6.475 [5.547–7.141] | 20.855 [20.213–22.438] |

At N=32, Gp′ ran at a median 2,208 calls/s (first run: about 475) against G0′'s 9,888.

### Verdicts

| Workload | N | HL (ms) | 95% CI (ms) | Limit | Verdict | First run |
|---|---|---|---|---|---|---|
| Gp′ − B1′ (gated, blocking) | N=1 | 1.259 | 1.227–1.291 | 1 ms | **FAIL** | 1.416 |
| Gp′ − B1′ (gated, blocking) | N=32 | 14.969 | 14.531–15.255 | 2 ms | **FAIL** | 75.954 |
| G0′ − B1′ (ungated, reported) | N=1 | 0.732 | 0.701–0.763 | 1 ms | PASS | 0.910 |
| G0′ − B1′ (ungated, reported) | N=32 | 0.643 | 0.137–0.989 | 2 ms | PASS | 0.955 |

The harness exited 1.

### What changed, and what is left
- P1-1 (D-18-46) makes one person's calls take turns from the plan check through the reservation commit, so the 32 workers (one person, one plan) no longer retry: N=32 is now about 32 × the gated path's per-call CPU.
- At N=1 the probe found the p99 is mostly a young-generation GC pause that more of Gp′'s calls overlap, because it allocates about 222 KiB per call against B1′'s 137 KiB.
- The probe's estimate of what passing would need: the gated path within about 0.03 ms of G0′'s CPU per call at N=1, and about 0.06 ms added CPU per call at N=32. P1 left it at about +0.2 ms (N=1) and about +0.37 ms (N=32).

## Board decision (2026-12-08; ADR-002 decision 6, D-18-47, D-18-48)

- **Board machine, judged limits:** G0′ (no plan) 1 ms at N=1 and 2 ms at N=32; Gp′ (plan) 1.5 ms at N=1 and 20 ms at N=32. Both block. Judged at each phase close and release on Node 22.23.3. The second run passes all four (upper bounds 0.763, 0.989, 1.291 and 15.255 ms).
- **GitHub CI runners, ceilings:** 50 ms without a plan and 150 ms with a plan, at both N. The CI run of 2026-12-08 (e64a8ea) measured G0′ 1.509 / 3.238 ms and Gp′ 1.883 / 22.181 ms.

## Third full run: the judged Phase 18 close (18-21, 2026-12-09)

**Run:** 2026-12-09, 06:43:34–06:51:39 UTC, full length (`quick: false`), 90 runs, every run on protocol `2026-07-28`; no call failed. `npx tsx test/harness/latency-v2.ts --gated --reps 15` (the `board` limits profile, the default), on Node 22.23.3. Tree `0cfec6e` (branch `feature/18-21-close-out`); its `src/` is `feat/18-gate-pipeline` at `65e0cbd`, so it includes the whole-millisecond gate clock and D-18-51's clock alarm. The harness exited 0.

**Machine:** the same as the earlier runs (Intel Core i7-14700KF, 24 logical processors, Linux 6.6 under WSL2). Run last, after every other gate had passed, with no vitest or tsx process running. At the start: 1-minute load 0.41 (5- and 15-minute 0.37, 0.36), 37,041 MiB free, swap 0. The highest 1-minute load sampled every 30 s during the run was 1.35; 1.20 at the end.

### Cells (median run p99, [min–max], ms)

| N | B1′ | G0′ | Gp′ |
|---|---|---|---|
| 1 | 0.692 [0.580–0.793] | 1.422 [1.366–1.489] | 1.930 [1.864–2.011] |
| 32 | 5.625 [5.195–6.694] | 6.431 [5.461–7.066] | 21.116 [20.380–22.217] |

At N=32, Gp′ ran at a median 2,190 calls/s against G0′'s 9,824.

### Verdicts (D-18-47, both variants blocking)

| Workload | N | HL (ms) | 95% CI (ms) | Limit | Verdict | Pre-close, 973d772 | Second run, e64a8ea (HL; upper bound) |
|---|---|---|---|---|---|---|---|
| Gp′ − B1′ (plan, blocking) | N=1 | 1.241 | 1.206–1.267 | 1.5 ms | **PASS** | 1.288 | 1.259; 1.291 |
| Gp′ − B1′ (plan, blocking) | N=32 | 15.372 | 15.006–15.760 | 20 ms | **PASS** | 15.882 | 14.969; 15.255 |
| G0′ − B1′ (no plan, blocking) | N=1 | 0.730 | 0.695–0.751 | 1 ms | **PASS** | 0.757 | 0.732; 0.763 |
| G0′ − B1′ (no plan, blocking) | N=32 | 0.713 | 0.232–1.024 | 2 ms | **PASS** | 0.901 | 0.643; 0.989 |

**Against the CTO's pre-close run on 973d772** (same machine, Node 22.23.3, idle, full method; PLAYBOOK records it as "plan 1.288 / 15.882 ms, no plan 0.757 / 0.901 ms" without saying whether those are the estimates or the CI upper bounds):
- Read as upper bounds, the judged statistic: plan N=1 1.267 against 1.288 (−0.021 ms), plan N=32 15.760 against 15.882 (−0.122 ms), no plan N=1 0.751 against 0.757 (−0.006 ms), no plan N=32 1.024 against 0.901 (+0.123 ms).
- Read as estimates: every cell is lower (1.241, 15.372, 0.730, 0.713 against 1.288, 15.882, 0.757, 0.901).
- So the clock change since 973d772 (whole milliseconds, then D-18-51's system clock with a high-water mark) is neutral or faster, as expected: the clock read lost its `performance.now()` call. The one cell that reads higher as an upper bound is no plan at N=32, whose interval is wide in every run (0.137–0.989 in the second run, 0.232–1.024 here); it is about half its 2 ms limit.

The workload's rulebook makes the gate print two startup warnings per Gp′ process (the measure argument has no `minimum`, and a holdable tool has a string argument without `maxLength`). They are expected for this benchmark rule and don't touch the measured calls.

