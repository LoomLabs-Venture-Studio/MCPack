# Phase 17: latency re-measure on protocol 2026-07-28 (LT)

**Run:** 2026-12-07, 06:37:54–06:45:00 UTC, full length (`quick: false`), every run on protocol `2026-07-28`.
**Harness:** `test/harness/latency-v2.ts` (`npm run latency`). The JSON report (`test/harness/latency-v2-report.json`) is gitignored; the numbers below are copied from it.
**Judged against:** ADR-002 line 1 (`16-THRESHOLDS.md` §4.6 line 1).

## Purpose

- **D-17-28:** re-measure the non-durable decision path on protocol 2026-07-28, through `createMcpHandler`'s per-request factory, with ES256 token verification included, against bare SDK 2.x.
- **F-7:** the Phase 16 benchmark silently ran every SDK 2.4.0 variant on the 2025-era path. ADR-002 §3 says line 1 was therefore not measured on the target protocol and Phase 17 must re-measure it. This harness asserts the negotiated protocol after every connect and aborts the whole report on any other era. All runs in this report recorded `2026-07-28`.

## Method

- **Variants:**
  - **B1′:** bare SDK 2.x, `createMcpHandler(() => new Server(...))` listing `bench_noop`. The floor.
  - **G0′:** MCPack `createMCPackServer` (the 50-tool corpus plus `bench_noop`) behind its edge: ES256 verification with the OIDC adapter, identity mapping, role mapping and the gate. Durable writes are not part of this path.
  - Each variant's client is an SDK 2.x `Client` pinned to `2026-07-28` over `StreamableHTTPClientTransport`, with a bearer token on every request.
- **Workloads:**
  - **W1 (judged):** a direct `tools/call` of `bench_noop` with 161-byte arguments (165 bytes at most) and about 50 bytes of text in the result.
  - **W1c (context, reported, not judged):** the same call through `call_tool`.
- **Layers:**
  - **L1 (judged):** in process; the client's fetch goes straight into the server's fetch face.
  - **L2 (context, reported, not judged):** a loopback `node:http` server; MCPack through its full Node edge.
- **Load:** closed loop with N workers, N = 1, 8, 32 and 128 (context cells at N = 1 and 32).
- **Per run:** 2,000 warm-up calls discarded, then 20,000 measured calls.
- **Repetitions:** 5, interleaved across variants and cells.
- **Statistics:** each run reports p50, p95, p99, p99.9 and max. The cell value is the **median of the 5 run p99s**, with the min–max range. **Added p99 = G0′ − B1′** at the same N, layer and session.
- **ES256 verify** is timed separately (5,000 verifications).
- The JWKS was fetched once for the whole session (`jwksFetches: 1`).

## Environment

| Item | Value |
|---|---|
| Node | 22.23.3 (V8 12.4.254.21, libuv 1.51.0) |
| MCP SDK | server 2.4.0, client 2.4.0, node 2.1.2 |
| MCPack | 1.1.1 working tree on the Phase 17 branch; OIDC adapter 2.0.0-dev.0 |
| CPU | Intel Core i7-14700KF (desktop, 8P+12E cores); 24 logical processors visible to Node |
| OS | Linux kernel 6.6 under WSL2 on Windows, x64 |
| Memory at start | 37,611 MiB free of 45,148 MiB; 1-min load 0.14 |
| Memory at end | 36,232 MiB free of 45,148 MiB; 1-min load 1.27 |
| During runs | lowest free memory 36,213 MiB; highest 1-min load 1.51; swap 0 (none configured, none used) |

**This is a fast desktop CPU.** It is likely faster per core than typical server CPUs, so the same code would probably show higher absolute latencies, and likely a larger added p99, in production. This machine is also not the Phase 16 reference machine, so these numbers are not directly comparable with ADR-002 §3's table.

## Results (W1, L1, judged)

p99 cells are the median of 5 run p99s, with [min–max]. p50 and throughput are the medians across the 5 runs.

| N | B1′ p99 (ms) | B1′ p50 (ms) | B1′ calls/s | G0′ p99 (ms) | G0′ p50 (ms) | G0′ calls/s | Added p99 (ms) |
|---|---|---|---|---|---|---|---|
| 1 | 0.608 [0.497–0.673] | 0.090 | 8,008 | 2.532 [2.103–2.645] | 0.250 | 3,426 | **1.924** |
| 8 | 2.604 [2.485–2.659] | 0.566 | 10,930 | 3.718 [3.634–3.877] | 1.212 | 5,618 | 1.114 |
| 32 | 5.158 [4.513–6.650] | 2.093 | 11,434 | 8.127 [7.445–8.760] | 4.376 | 6,079 | **2.969** |
| 128 | 19.828 [18.440–22.945] | 9.978 | 12,167 | 28.697 [26.594–34.427] | 19.730 | 6,360 | 8.869 |

## Context rows (reported, not judged)

| Cell | N | B1′ p99 (ms) | G0′ p99 (ms) | G0′ p50 (ms) | G0′ calls/s | Added p99 (ms) |
|---|---|---|---|---|---|---|
| W1c (via `call_tool`), L1 | 1 | 0.608 (W1 floor) | 2.594 [2.272–2.946] | 0.251 | 3,401 | 1.986 |
| W1c (via `call_tool`), L1 | 32 | 5.158 (W1 floor) | 8.210 [7.620–14.320] | 4.414 | 6,036 | 3.052 |
| W1, L2 (loopback HTTP) | 1 | 3.683 [2.697–3.930] | 2.826 [2.614–3.812] | 0.566 | 1,278 | −0.857 |
| W1, L2 (loopback HTTP) | 32 | 21.237 [16.262–26.152] | 31.282 [30.550–37.908] | 16.742 | 1,490 | 10.045 |

L2 B1′ p50 / calls/s: 0.423 ms / 1,592 at N=1; 12.468 ms / 1,855 at N=32. At L2 the run maxima reach seconds in some runs (for example 3.36 s for B1′ at N=1), on both variants; p99 is not affected by those single outliers, but the L2 cells are noisy, which is one reason they are context only.

## ES256 verification

| n | p50 | p99 |
|---|---|---|
| 5,000 | 0.057 ms | 0.139 ms |

## Verdict (ADR-002 line 1)

N=1: added p99 = 1.924 ms (limit 1 ms) FAIL
N=32: added p99 = 2.969 ms (limit 2 ms) FAIL

Result: FAIL — escalated to the CTO

No code, test, harness, budget or threshold was changed after this run. Under ADR-002 §3 and `16-THRESHOLDS.md` §4.6, a missed line is recorded and answered with a design change; only the board may loosen the budget. The board decides the response.

## Observations

These are readings of the numbers above, not decisions.

- **The overhead is in the tail, not in each call.** At N=1 the median call costs about 0.16 ms more on G0′ than on B1′ (0.250 against 0.090 ms), while p99 costs about 1.9 ms more. Each run's p95 shows the same split (G0′ about 0.36–0.42 ms against B1′ about 0.17–0.23 ms). Whatever adds the 1.9 ms affects a small share of calls.
- **Token verification alone can't explain the gap.** ES256 verify is 0.057 ms at p50 and 0.139 ms at p99, an order of magnitude below the 1.9 ms added p99 at N=1.
- **Key fetching is not in the measured path.** The JWKS was fetched once for the whole session.
- **G0′ has roughly half of B1′'s throughput** at every N on L1 (for example 6,079 against 11,434 calls/s at N=32), so at higher N queueing behind the extra per-call work also widens p99 (added p99 8.869 ms at N=128).
- **`call_tool` adds little over a direct call:** W1c is within 0.1 ms of W1 at p99 on G0′, at N=1 and N=32.
- **Per repetition (G0′ − B1′ p99 of the same repetition):**
  - N=1: 1.430, 1.827, 2.048, 2.035 and 1.936 ms. All 5 are over the 1 ms limit.
  - N=32: 3.792, 2.924, 1.549, 3.528 and 2.110 ms. 4 of 5 are over the 2 ms limit; repetition 3 (1.549 ms) is under it. The verdict uses the cell medians as pre-registered, not these paired values.
