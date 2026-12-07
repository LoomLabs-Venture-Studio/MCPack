# Phase 17: latency re-measure on protocol 2026-07-28 (LT)

**Judged run (run 2):** 2026-12-07, 14:03:31–14:09:47 UTC, full length (`quick: false`), every run on protocol `2026-07-28`, after the board-approved fix.
**Earlier run (run 1):** 2026-12-07, 06:37:54–06:45:00 UTC, same harness and settings, before the fix. It failed and was escalated; it is kept below as history.
**Harness:** `test/harness/latency-v2.ts` (`npm run latency`). The JSON report (`test/harness/latency-v2-report.json`) is gitignored; the numbers below are copied from it.
**Judged against:** ADR-002 line 1 (`16-THRESHOLDS.md` §4.6 line 1).

## Purpose

- **D-17-28:** re-measure the non-durable decision path on protocol 2026-07-28, through `createMcpHandler`'s per-request factory, with ES256 token verification included, against bare SDK 2.x.
- **F-7:** the Phase 16 benchmark silently ran every SDK 2.4.0 variant on the 2025-era path. ADR-002 §3 says line 1 was therefore not measured on the target protocol and Phase 17 must re-measure it. This harness asserts the negotiated protocol after every connect and aborts the whole report on any other era. All runs in both reports recorded `2026-07-28`.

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
- **Repetitions:** 5, interleaved across variants and cells. 70 runs per report.
- **Statistics:** each run reports p50, p95, p99, p99.9 and max. The cell value is the **median of the 5 run p99s**, with the min–max range. **Added p99 = G0′ − B1′** at the same N, layer and session.
- **ES256 verify** is timed separately (5,000 verifications).
- The JWKS was fetched once for the whole session (`jwksFetches: 1`) in both runs.

## Environment

| Item | Value |
|---|---|
| Node | 22.23.3 (V8 12.4.254.21, libuv 1.51.0) |
| MCP SDK | server 2.4.0, client 2.4.0, node 2.1.2 |
| MCPack | 1.1.1 working tree on the Phase 17 branch; OIDC adapter 2.0.0-dev.0 |
| CPU | Intel Core i7-14700KF (desktop, 8P+12E cores); 24 logical processors visible to Node |
| OS | Linux kernel 6.6 under WSL2 on Windows, x64 |
| Run 2, during runs | highest 1-min load 1.43; lowest free memory 35,844 MiB (about 35 GiB) of 45,148 MiB; swap 0 (none configured, none used) |
| Run 1, during runs | highest 1-min load 1.51; lowest free memory 36,213 MiB of 45,148 MiB; swap 0 |

**This is a fast desktop CPU.** It is likely faster per core than typical server CPUs, so the same code would probably show higher absolute latencies, and likely a larger added p99, in production. This machine is also not the Phase 16 reference machine, so these numbers are not directly comparable with ADR-002 §3's table.

## Run 1 (2026-12-07, before the fix): FAIL, kept as history

W1, L1. p99 cells are the median of 5 run p99s, with [min–max]. p50 and throughput are the medians across the 5 runs.

| N | B1′ p99 (ms) | B1′ p50 (ms) | B1′ calls/s | G0′ p99 (ms) | G0′ p50 (ms) | G0′ calls/s | Added p99 (ms) |
|---|---|---|---|---|---|---|---|
| 1 | 0.608 [0.497–0.673] | 0.090 | 8,008 | 2.532 [2.103–2.645] | 0.250 | 3,426 | **1.924** |
| 8 | 2.604 [2.485–2.659] | 0.566 | 10,930 | 3.718 [3.634–3.877] | 1.212 | 5,618 | 1.114 |
| 32 | 5.158 [4.513–6.650] | 2.093 | 11,434 | 8.127 [7.445–8.760] | 4.376 | 6,079 | **2.969** |
| 128 | 19.828 [18.440–22.945] | 9.978 | 12,167 | 28.697 [26.594–34.427] | 19.730 | 6,360 | 8.869 |

Run 1 context (not judged): W1c added 1.986 ms (N=1) and 3.052 ms (N=32); L2 added −0.857 ms (N=1) and 10.045 ms (N=32). ES256 verify (run 1): p50 0.057 ms, p99 0.139 ms (n = 5,000).

Run 1 verdict lines, as recorded then:

- Run 1, N=1: added p99 = 1.924 ms (limit 1 ms) FAIL
- Run 1, N=32: added p99 = 2.969 ms (limit 2 ms) FAIL
- Run 1 outcome: FAIL, escalated to the CTO. No code, test, harness, budget or threshold was changed after run 1 until the board decided.

## What changed between runs

- **The board chose to profile first, then fix.** Under ADR-002 §3 and `16-THRESHOLDS.md` §4.6, a missed line is answered with a design change; only the board may loosen the budget, and it did not.
- **Profiling found** that per-request ES256 verification plus token parsing was about 60% of the added CPU on the G0′ path, and that the N=1 tail came from GC pauses.
- **The board approved a bounded verified-signature cache in the OIDC verifier** (`ce70b14`). The design:
  - Entries are keyed by an HMAC of the token under a per-verifier random key. The token itself is never stored.
  - A hit also needs the same `KeyObject` that the key set serves for the token now.
  - Every header and claim check (exp, nbf, iat, audience and the rest) still runs on every request, hit or miss. Only the signature result is reused.
  - Defaults: 1,024 entries and 5 minutes (an entry also expires at the token's `exp`, whichever is earlier).
  - The cache is cleared on any key-set fetch.
- **F1 and F4 are also in:**
  - F1 (`00bbff4`): the fetch face forwards a body-less Request, since the SDK takes the arguments from the already-parsed body.
  - F4 (`1d73983`): string, null and undefined tool results skip the result schema check, which they always pass.
- **QA approved** the three commits after differential attack tests (cache on against cache off, sharing one issuer and one clock: time edges, token variants, key rotation, stale keys, concurrency and claims). They found no acceptance difference.
- **The budget and the harness are unchanged.** Run 2 used the same harness, settings and limits as run 1.

## Run 2 (2026-12-07, after the fix)

### Results (W1, L1, judged)

p99 cells are the median of 5 run p99s, with [min–max]. p50 and throughput are the medians across the 5 runs.

| N | B1′ p99 (ms) | B1′ p50 (ms) | B1′ calls/s | G0′ p99 (ms) | G0′ p50 (ms) | G0′ calls/s | Added p99 (ms) |
|---|---|---|---|---|---|---|---|
| 1 | 0.536 [0.494–0.603] | 0.097 | 7,483 | 1.488 [1.167–1.519] | 0.164 | 4,902 | **0.952** |
| 8 | 2.665 [2.584–2.913] | 0.585 | 10,608 | 3.248 [3.043–3.536] | 0.762 | 8,308 | 0.583 |
| 32 | 5.807 [4.845–7.360] | 2.130 | 11,218 | 5.753 [5.529–7.284] | 2.609 | 9,343 | **−0.054** |
| 128 | 20.248 [14.024–21.816] | 10.211 | 11,912 | 24.758 [21.565–28.043] | 12.582 | 9,703 | 4.510 |

### Context rows (reported, not judged)

| Cell | N | B1′ p99 (ms) | G0′ p99 (ms) | G0′ p50 (ms) | G0′ calls/s | Added p99 (ms) |
|---|---|---|---|---|---|---|
| W1c (via `call_tool`), L1 | 1 | 0.536 (W1 floor) | 1.232 [0.925–1.922] | 0.167 | 4,797 | 0.696 |
| W1c (via `call_tool`), L1 | 32 | 5.807 (W1 floor) | 6.217 [6.046–7.635] | 2.671 | 8,882 | 0.410 |
| W1, L2 (loopback HTTP) | 1 | 4.048 [2.881–4.129] | 2.667 [2.499–4.903] | 0.502 | 1,375 | −1.381 |
| W1, L2 (loopback HTTP) | 32 | 18.666 [18.435–23.542] | 31.744 [27.672–36.377] | 14.448 | 1,691 | 13.078 |

L2 B1′ p50 / calls/s: 0.436 ms / 1,488 at N=1; 13.234 ms / 2,473 at N=32.

### ES256 verification (run 2)

| n | p50 | p99 |
|---|---|---|
| 5,000 | 0.008 ms | 0.041 ms |

This row now mostly measures cache hits; see the caveats.

### Verdict (ADR-002 line 1)

N=1: added p99 = 0.952 ms (limit 1 ms) PASS
N=32: added p99 = -0.054 ms (limit 2 ms) PASS

Result: PASS

## Caveats

- **N=1 margin.** The N=1 result is 95% of the budget, a margin of 0.048 ms. Per-repetition p99 at N=1: G0′ ranged 1.167–1.519 ms and B1′ 0.494–0.603 ms. Paired by repetition from the report's `runs` array (G0′ − B1′ p99 of the same repetition), the added p99 values are 0.952, 0.673, 0.898, 0.933 and 0.909 ms. All 5 of 5 are under 1 ms; the largest is the cell value. None of the individual G0′ p99 values is under 1 ms (all 5 B1′ values are).
- **One token, repeated.** The harness reuses one token, so after the first call every call is a cache hit. That reflects an agent reusing its access token across a session. The first call with each new token still pays full verification, about 0.06 ms at p50 and 0.14 ms at p99 by run 1's standalone timing.
- **The ES256 row is now cache-dominated.** Run 2's standalone "ES256 verify" row (p50 0.008 ms, p99 0.041 ms) times the verifier after the key set is warm, so it now mostly measures cache hits. The raw signature cost is run 1's figure: p50 0.057 ms, p99 0.139 ms.
- **N=32 is noise-level.** The G0′ value (5.753 ms) is within B1′'s spread (4.845–7.360 ms). Read it as overhead too small to measure at N=32, not as MCPack being faster. Paired by repetition, the added p99 at N=32 was −0.755, −1.831, 1.357, 0.231 and 2.439 ms; 4 of 5 are under the 2 ms limit. The verdict uses the cell medians as pre-registered.
- **L2 at N=32 is reported, not judged.** On loopback HTTP the gap is about 13 ms at p99 (13.078 ms). It belongs to the full Node edge over sockets, which line 1 does not judge (LT-2).
- **Wrap mode was not measured.** These cells measure build mode (`createMCPackServer`). The board has asked for wrap-mode cells as a follow-up, to be reported but not judged.

## Observations

These are readings of the numbers, not decisions.

- **Run 1: the overhead was in the tail.** At N=1 the median call cost about 0.16 ms more on G0′ than on B1′, while p99 cost about 1.9 ms more. Profiling then placed most of the added CPU in per-request ES256 verification and token parsing, and the N=1 tail in GC pauses.
- **Run 1: key fetching was not in the measured path.** The JWKS was fetched once for the whole session, as in run 2.
- **Run 1: G0′ had roughly half of B1′'s throughput** at every N on L1, so at higher N queueing behind the extra per-call work also widened p99 (8.869 ms added at N=128).
- **Run 2: throughput moved closer to the floor.** G0′ now reaches 65–83% of B1′'s calls/s on L1 (for example 9,343 against 11,218 at N=32), and the added p99 at N=128 fell from 8.869 to 4.510 ms.
- **`call_tool` adds little over a direct call** in both runs: in run 2, W1c is within 0.5 ms of W1 at p99 on G0′, at N=1 and N=32.
