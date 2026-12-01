Session: 2026-12-01T05:57:59.913Z → 2026-12-01T07:00:56.761Z, Node v22.23.3, libuv 1.51.0, 5 reps, N ∈ {1, 8, 32, 128}, warm-up 2000, measured 20000 (fsync cells 5000), W1 argument size 161 bytes, free space at start 27.1 GiB.

Reference fsync (Node async `fs.fsync`, single writer, 1,000 iterations per rep): p99 per rep at start 5.953, 5.938, 7.240, 6.006, 5.939 ms; at end 5.071, 5.211, 5.007, 6.279, 4.958 ms; **median 5.939 ms**.

ES256 token verification (identity at the HTTP edge): p50 0.035 ms, p99 0.159 ms.

**W1 p99 in ms (median of the per-run p99s, [min–max] across reps)**

| Variant | N=1 | N=8 | N=32 | N=128 |
|---|---|---|---|---|
| B0 | 0.047 [0.041–0.049] | 0.860 [0.840–1.091] | 2.128 [1.622–2.214] | 6.440 [6.186–7.371] |
| B1 | 0.015 [0.014–0.017] | 0.600 [0.540–0.647] | 1.058 [0.679–1.095] | 2.955 [2.907–3.289] |
| G0 | 0.031 [0.029–0.033] | 0.646 [0.631–0.704] | 1.289 [1.140–1.697] | 5.426 [4.927–6.226] |
| G1 | 24.284 [22.078–31.688] | 237.988 [139.762–249.984] | 909.950 [597.303–933.734] | 2337.994 [2293.876–5207.873] |
| G2 | 31.626 [22.682–36.151] | 31.767 [26.407–40.559] | 33.272 [31.971–34.697] | 36.028 [30.808–75.428] |
| G2s | 14.251 [13.672–20.170] | 17.598 [16.555–24.921] | 28.822 [27.003–37.799] | 19.916 [16.894–21.167] |
| G2s-lazy | 8.397 [7.433–9.754] | 11.798 [10.919–14.474] | 18.417 [14.997–20.443] | 13.067 [12.198–14.991] |

**W1 p50 in ms and throughput (calls/s), medians**

| Variant | N=1 p50 / thr | N=8 p50 / thr | N=32 p50 / thr | N=128 p50 / thr |
|---|---|---|---|---|
| B0 | 0.016 / 50077 | 0.119 / 54759 | 0.476 / 55179 | 1.973 / 54757 |
| B1 | 0.007 / 111268 | 0.049 / 124539 | 0.189 / 125205 | 0.770 / 122538 |
| G0 | 0.017 / 49279 | 0.116 / 57583 | 0.447 / 59001 | 2.191 / 55207 |
| G1 | 16.106 / 62 | 141.011 / 55 | 583.009 / 54 | 2210.170 / 57 |
| G2 | 17.037 / 56 | 18.104 / 424 | 20.755 / 1519 | 24.730 / 5005 |
| G2s | 8.077 / 120 | 9.970 / 772 | 12.942 / 2330 | 14.165 / 8668 |
| G2s-lazy | 4.740 / 219 | 5.869 / 1358 | 6.943 / 4320 | 9.025 / 13422 |

**Added p99 against B1 (bare SDK 2.4.0), ms**

| Variant | N=1 | N=8 | N=32 | N=128 |
|---|---|---|---|---|
| B0 | 0.032 | 0.260 | 1.070 | 3.485 |
| G0 | 0.016 | 0.046 | 0.231 | 2.471 |
| G1 | 24.269 | 237.388 | 908.892 | 2335.039 |
| G2 | 31.611 | 31.167 | 32.214 | 33.073 |
| G2s | 14.236 | 16.998 | 27.764 | 16.961 |
| G2s-lazy | 8.382 | 11.198 | 17.359 | 10.112 |

**Records per fsync (group-commit batch size), median**

| Variant | N=1 | N=8 | N=32 | N=128 |
|---|---|---|---|---|
| G0 | 0 | 0 | 0 | 0 |
| G1 | 1 | 1 | 1 | 1 |
| G2 | 1 | 8 | 32 | 127.9 |
| G2s | 2 | 16 | 63.9 | 254.6 |
| G2s-lazy | 4 | 32 | 127.3 | 500 |

W2 (search_tools, N=1, context only): B0 p50 0.060 / p99 0.106 ms; G0 p50 0.059 / p99 0.084 ms.

**Pre-registered acceptance (§4.6)**

| Line | Measured | Limit | Result |
|---|---|---|---|
| 1. Non-durable path (G0 vs B1), N=1 | 0.016 ms | ≤ 1 ms | PASS |
| 1. Non-durable path (G0 vs B1), N=32 | 0.231 ms | ≤ 2 ms | PASS |
| 2. Durable path (best of G2/G2s = G2s), N=32 | 27.764 ms | ≤ 2 × 5.939 + 2 = 13.878 ms | MISS |

Line 1 overall: PASS. Line 2: MISS.

**Budget derived by the pre-registered rule**

- CPU term: (G0 added p99 at N=32 = 0.231 ms + ES256 p99 0.159 ms) × 1.5, rounded up to 0.5 ms, capped at 2 ms → **1 ms**
- Durable term: (G2s added p99 at N=32 − G0 added p99 at N=32 = 27.533 ms) / fsync_p99 5.939 ms × 1.5, rounded up to 0.25, capped at 2.0 → **2 × fsync_p99**
- **Budget: added p99 ≤ 1 ms + 2 × fsync_p99** (on this machine: 12.878 ms)

Supplementary (not pre-registered): G2s-lazy added p99: N=1 8.382 ms, N=8 11.198 ms, N=32 17.359 ms, N=128 10.112 ms.
