# Phase 18: latency CI, ungated and plan-gated (LC, plan 18-19)

**Status: FAIL on the gated workload. Board checkpoint: escalated, awaiting the board's decision. The limits, repetitions and method are unchanged.**

**First full run:** 2026-12-08, 03:39:05–03:56:00 UTC, full length (`quick: false`), 90 runs, every run on protocol `2026-07-28`.
**Harness:** `npx tsx test/harness/latency-v2.ts --gated --reps 15` (gated mode writes no report file; the numbers below are copied from its stdout).
**Judged against:** ADR-002 line 1 (1 ms at N=1, 2 ms at N=32), by the board's method (17-LT-latency.md).

## Method

- **Process per run.** B1′ and G0′ run in `latency-v2-run.ts`; Gp′ runs in `latency-gated.ts`. No two variants share a process.
- **Order.** Per repetition and N: B1′, G0′, Gp′ on even repetitions, the reverse on odd ones.
- **Repetitions and load.** 15 repetitions at L1, N = 1 and 32. Each run is 2,000 warm-up and 20,000 measured calls.
- **Statistic.** Paired differences of run p99 against B1′, the Hodges–Lehmann estimate, and an exact Wilcoxon 95% CI (T = 25). PASS only if the CI's upper bound is within the limit.
- **Variants:**
  - **B1′:** bare SDK 2.x.
  - **G0′ (W1, ungated):** as in 17-LT.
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

## Board decision

Pending. The CI `latency` job will fail until the board decides.
