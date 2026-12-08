# Phase 18: latency CI, ungated and plan-gated (LC, plan 18-19)

**Status: PASS under the board's decision of 2026-12-08 (ADR-002 decision 6): the second run, after P1, passes the plan-call limit (1.5 / 20 ms) and the no-plan limit (1 / 2 ms). The first run failed the original 1 / 2 ms on the gated workload. Repetitions and method are unchanged. Both variants now block: the harness judges these limits as its `board` profile (`--limits board`, the default), and the CI job runs `--limits ci`, which blocks only past the runners' ceilings (50 ms without a plan, 150 ms with one).**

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
