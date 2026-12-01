# ADR-002: SDK target, deployment modes and latency budget

**Status:** Proposed (the board accepts). The D4 section is **provisional until the board's Claude Desktop and Cursor runs are in**. See "What would change this ADR".
**Date:** 2026-12-01
**Phase:** 16, SDK 2.x and identity spike (questions 3, 5, 6, 7 and 10)
**Confirms or changes:** D4 (approved 2026-11-30, provisional) and D5 (open). Records the latency budget.
**Threat model:** `16-THREAT-MODEL.md`, R-11 (`call_tool`), TM-47 (flush semantics), TM-50 and TM-51 (client behavior)
**Evidence:** `16-SPIKE-REPORT.md` §2.3, §2.5–§2.7 and §2.10; `spike/results/claude-code-d4.jsonl`, `smoke-gate.json`, `q03-*`, `q06-*`, `q07-*`, `q10-latency.json`

## 1. D4: which SDK and protocol to target

### What the threshold says, and what was observed

The threshold, pre-registered in `16-THRESHOLDS.md` §2: at least 2 of Claude Desktop, Claude Code and Cursor complete discovery, a gated call and a held-call retry on 2026-07-28, over both stdio and Streamable HTTP.

| Client | Pre-registered surface | `call_tool` variant | Source |
|---|---|---|---|
| Claude Code 2.1.333 | **Fail.** S1 and S2 pass on both transports (2026-07-28 on every request), but S3 and S4 fail: the client only lets the model call tools listed in `tools/list`. | **Pass**: 3 of 3 stdio, 3 of 3 HTTP | observed |
| Claude Desktop 7.37095.0 | awaiting board run | awaiting board run | Public: custom connectors are brokered from Anthropic's cloud and need public HTTPS on port 443, so a localhost HTTP server isn't reachable |
| Cursor 3.31.15 (now "Grok Build") | awaiting board run | awaiting board run | Public: forum, Sep 2026, "still performs the 2025-era handshake", "No timeline" |

**Status against the threshold: not met so far** (0 of 1 observed on the pre-registered surface), and **unlikely to be met** as written once Desktop and Cursor are run. Under D4 that means this ADR chooses between (a) and (b).

### What the spike found that bears on the choice

1. **The obstacle on the observed client has nothing to do with the SDK.** Claude Code can't call a tool that isn't in `tools/list`, whichever SDK the server uses. That breaks v1.1's discovery model on this client today, on SDK 1.x as well. The fix is a tool-surface change: a listed `call_tool` meta-tool, which was tested, or listing each principal's role-visible tools, which SEP-2567 allows. Option (b), building on SDK 1.x first, doesn't avoid it.
2. **SDK 2.x serves 2025-era clients through its stateless fallback, with every gate mechanism working** (`smoke-gate.json`):
   - SDK 2.4.0 clients in legacy mode, and SDK 1.27.1 clients, pass discovery, the gated call and the held-call retry on stdio and HTTP.
   - Plans and holds are ordinary tool arguments. Holds use poll.
   - Bearer tokens reach the handler in both eras (`q02`).
   - The only feature limited to 2026-07-28 is MRTR, which ADR-003 makes optional.
3. **SDK 1.x has no 2026-07-28 support,** and v1.1's HTTP session bug is in v1.1's own code (ADR-001), not in the SDK. Building the gate on SDK 1.x means porting it again later, with the same transport rework done twice.
4. **SDK 2.x needs Node 20 or later** (`engines.node >= 20` on `@modelcontextprotocol/server` 2.4.0). MCPack 1.1 declares Node 18 or later.

### Decision (proposed)

**Option (a): ship v2 on SDK 2.x.** Specifically:
- `@modelcontextprotocol/server` 2.x as the peer dependency (2.4.0 at the time of the spike).
- **Serve both eras from day one.**
  - HTTP: `createMcpHandler(factory)` with the default `legacy: 'stateless'`.
  - stdio: `serveStdio(factory)`, which negotiates per connection.
- 2026-07-28-only features (MRTR holds) are optional enhancements, used only when the client declares support.
- **Tool surface:** `search_tools`, `declare_intent` and `call_tool`, the same for every caller. This is fully tested on Claude Code (D4 6 of 6, Q8 10 of 10). Listing each principal's role-visible tools in `tools/list` as well, which SEP-2567 allows because it varies by authorization and not by connection, is a supported option: exploratory Claude Code runs passed D4 1 of 1 and Q8 3 of 3. Phase 17 picks the default. The trade-off is that a listed surface relies on the client's own deferred tool loading for token savings.
- **MCPack 2.0 requires Node 20 or later.**
- **v1.1.x goes into maintenance (security fixes only)** for users on Node 18, and for users who wrap SDK 1.x servers. The board sets how long.

This changes D4's basis. The decision no longer depends on clients speaking 2026-07-28, because the SDK 2.x server doesn't need them to. What it does depend on is clients being able to call gated tools, and that is solved at the tool surface.

### What would change this ADR

- If the board's runs show that Claude Desktop **or** Cursor can't complete the D4 scenario **even on the `call_tool` surface in the 2025 era** (through SDK 2.x's fallback), option (a) still holds, but the docs must list that client as unsupported for gated tools.
- If a client fails only on 2026-07-28 features, nothing changes, because those are optional.
- If the board wants the threshold met **as written** before committing to (a), the decision waits for the board's runs, plus a client update from Cursor.

## 2. D5: deployment shape

| Mode | Decision | Evidence |
|---|---|---|
| **Build mode** | **First.** Build the engine, `StateStore` and evidence buffer once at module scope; the per-request factory closes over them (about 1 µs per request). Public SDK APIs only. | `q03`: engine inside the factory costs about 2.4 s per call or never gets its semantic index |
| **Proxy mode** | Supported, secondary. Config takes `upstreams: [...]` from the start; a working multi-server proxy is v2.x. | `q06` in-process proxy p99 0.022 ms |
| **Wrap mode** | **Keep, re-implemented as an in-process proxy** (MCPack server → SDK client → `InMemoryTransport` → user's server). Same latency as direct. No dependency on private SDK internals. Tools registered after wrapping are not visible, which fails closed, and the docs say so. | `q06`: private map 0.029 ms p99; proxy 0.022 ms p99; `_requestHandlers` now lives in the unpublished `core-internal` |
| **Standalone gateway** | Later and optional (roadmap v2.x) | n/a |

Every mode has the same coverage limit (roadmap §2). In the code-execution pattern, every call the code makes is still decided by the gate (`q07`: 18 of 18). Direct upstream or network access from a sandbox is outside the gate.

## 3. Latency budget (question 10)

The benchmark was pre-registered in `16-THRESHOLDS.md` §4 and committed before any measurement. It ran with 5 interleaved repetitions on 2026-12-01, 05:58–07:01 UTC. Full tables are in `spike/results/q10-latency-summary.md`, raw data in `spike/results/q10-latency.json`.

**Baseline (W1, gated `tools/call` to a no-op handler, in-process, p99 = median of 5 runs):**

| | N=1 | N=8 | N=32 | N=128 |
|---|---|---|---|---|
| B0: v1.1 (`createMCPackServer`, SDK 1.27.1) | 0.047 ms | 0.860 ms | 2.128 ms | 6.440 ms |
| B1: bare SDK 2.4.0 server | 0.015 ms | 0.600 ms | 1.058 ms | 2.955 ms |
| G0: prototype gate, durable writes off | 0.031 ms | 0.646 ms | 1.289 ms | 5.426 ms |
| G2: gate, group commit, state and evidence in two files | 31.626 ms | 31.767 ms | 33.272 ms | 36.028 ms |
| G2s: gate, group commit, one shared journal | 14.251 ms | 17.598 ms | 28.822 ms | 19.916 ms |
| G1: gate, one fsync per record (naive) | 24.3 ms | 238 ms | 910 ms | 2,338 ms |
| *G2s-lazy (supplementary, not pre-registered): completion records ride with the next durable batch* | *8.397 ms* | *11.798 ms* | *18.417 ms* | *13.067 ms* |

**Storage reference.** Node's `fs.fsync` is `F_FULLFSYNC` on macOS (`results/fsync-raw.txt`, `fsync-node.txt`): p50 about 3–4 ms. The single-writer p99 is **5.94 ms**, the median of 10 measurements taken before and after the session. Plain `fsync(2)`, which doesn't flush the drive cache, takes 0.02–0.04 ms. ES256 token verification at the HTTP edge: p99 0.159 ms.

**Pre-registered acceptance:**

| Line | Measured | Limit | Result |
|---|---|---|---|
| 1. Non-durable decision path, G0 vs B1, N=1 | +0.016 ms | ≤ 1 ms | **PASS** |
| 1. Non-durable decision path, G0 vs B1, N=32 | +0.231 ms | ≤ 2 ms | **PASS** |
| 2. Durable path, best of G2 and G2s (G2s), N=32 | +27.76 ms | ≤ 2 × 5.94 + 2 = 13.88 ms | **MISS** |

**What the numbers say:**
- **The decision logic is cheap.** The gate's CPU path adds 0.016 ms at N=1 and 0.23 ms at N=32 over the bare SDK. That is less than v1.1 plus SDK 1.27.1 adds over SDK 2.4.0 (+0.03 ms and +1.07 ms).
- **The durable write dominates, as expected.** One shared journal beats two files by about 2× at low concurrency, because two concurrent `F_FULLFSYNC` calls serialize on the device: 14.3 against 31.6 ms at N=1. That confirms ADR-001's single-journal choice.
- **Naive per-record fsync is unusable:** 910 ms p99 at N=32, and about 55 calls/s whatever the concurrency.
- **G2s waits for about 2.4 fsync durations at N=1, rising to about 4.7 at N=32.** At N=1 the cause is visible. The previous call's "completed" records start a flush of their own, and the next call's pre-dispatch record queues behind it. At N=32, flush cycles that alternate between completion records and pre-dispatch records make that worse.
  - Holding completion records back until the next durable batch (supplementary G2s-lazy) removes the extra flush. That measured 8.4 / 11.8 / 18.4 / 13.1 ms, which **meets** line 2's limit at N=1, 8 and 128 and **still misses at N=32** (2.9 fsync units).
  - The extra wait at N=32 isn't explained yet.

### Budget (proposed)

The pre-registered rule takes each term as the measured value × 1.5, rounded up, and never looser than the acceptance lines. Here it gives:

> **The gate may add at most 1 ms + 2 × fsync_p99 to a gated call's p99**, measured on the Phase 16 benchmark (W1, N=32, in-process) against bare SDK 2.x on the same storage. On the reference machine that is **12.9 ms**.

The durable term hits its ceiling (2 fsync units) because the prototype measured above it. **The prototype doesn't meet this budget yet.** Under the pre-registered rule, the response is a design change, not a looser budget. Phases 18 and 19 must:

1. **Defer completion records.** Post-dispatch "completed" evidence and commit records ride with the next durable batch, or an idle timer (20 ms) flushes them. This is measured as G2s-lazy (−37% at N=32) and costs nothing in safety: those records were never required before the effect, and a loss only reads as "authorized, outcome unknown" (TM-40).
2. **Remove the remaining extra wait at N=32.** Instrument flush start times against arrivals. Candidates: start the next flush as soon as the previous fsync returns, even for a single waiter; move journal writes off the libuv threadpool (`writeSync` for small batches); keep one flush in flight at any time.
3. **Re-baseline on Linux CI storage,** where `fsync` is a full flush and much cheaper on enterprise NVMe. The budget is expressed in fsync units so the Phase 18 and 19 CI checks carry over. CI measures `fsync_p99` on its own runner first, and the check is `added_p99 ≤ 1 ms + 2 × fsync_p99`.
4. **Keep durability honest.** Don't swap `F_FULLFSYNC` for `F_BARRIERFSYNC` (0.26 ms p50, but ordering only, not durability across power loss) without a board decision. A lower durability level for development may be offered, but enforce mode in production keeps the full flush (TM-47).

**If step 2 can't close the gap,** the fallback is a board decision to accept a measured budget, for example 1 ms + 3 × fsync_p99. This ADR doesn't take that step on its own.

**Throughput note:** with one shared journal and group commit, the gate sustained 2,330 gated calls/s at N=32 and 8,668 calls/s at N=128 on `F_FULLFSYNC`, and 13,422 calls/s at N=128 with deferred completion records.

**D9 link.** With fail-closed behavior on disk errors (tested in `q10-durability`), a slow or stalled device becomes a latency problem before it becomes a refusal. Phase 19 should add a configurable timeout on the durable wait that answers with the D9 generic refusal.

## Consequences

- Phase 17: port to SDK 2.x for both eras, add `call_tool`, require Node 20 or later, and re-implement wrap mode as a proxy. Update `engines` and the peer range (a breaking change, which belongs in the 2.0.0 major).
- Phase 18 and 19: the latency budget below becomes a CI check (Phase 18 done-when 12, Phase 19 done-when 7), expressed in fsync units so it carries over to CI storage.
- The board receives the Desktop and Cursor runs (`spike/clients/BOARD-RUNBOOK.md`) and this ADR is amended with the results.
