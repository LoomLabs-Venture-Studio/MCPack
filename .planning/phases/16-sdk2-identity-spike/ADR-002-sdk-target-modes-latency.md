# ADR-002: SDK target, deployment modes and latency budget

**Status:** Accepted (board, 2026-12-05). The full decision history is in this file: §4 lists every decision, all decided by the board, the latency budget last.
**History:** Revised 2026-12-01 after the QA review (F-2, F-4, F-7, F-11, F-15, L-7, L-8, L-9). Revised 2026-12-05 with the board's Claude Desktop and Cursor runs and the board's decisions that day: D4's outcome (bar not met, option (a)), `call_tool` in the standard surface, and several server copies (§2, §3). D4's pass basis was not changed. The decisions, all decided, are listed in §4. Decision 6 was added on 2026-12-08. Revised in Phase 20 (2026-12-11): the Phase 20 revision at the end records what Phases 17 to 19 built and decided.
**Date:** 2026-12-01, revised 2026-12-05, 2026-12-08 and 2026-12-11
**Phase:** 16, SDK 2.x and identity spike (questions 3, 5, 6, 7 and 10)
**Confirms or changes:** D4 (approved 2026-11-30, provisional; outcome decided 2026-12-05: bar not met, option (a)) and D5 (decided 2026-12-05, §4 decision 5). Records the latency budget (decided 2026-12-05: per machine, §4 decision 4).
**Threat model:** `16-THREAT-MODEL.md`, R-11 and TM-21 (`call_tool`), R-29 and TM-47 (flush semantics and storage latency), TM-50 and TM-51 (client behavior), TM-57 (several copies and latency)
**Evidence:** `16-SPIKE-REPORT.md` §2.3, §2.5–§2.7 and §2.10; `spike/results/claude-code-d4.jsonl`, `board-desktop-d4.jsonl`, `board-cursor-d4.jsonl`, `smoke-gate.json`, `q03-*`, `q06-*`, `q07-*`, `q10-latency.json`

## 1. D4: which SDK and protocol to target

### What the threshold says, and what was observed

The threshold, pre-registered in `16-THRESHOLDS.md` §2: at least 2 of Claude Desktop, Claude Code and Cursor complete discovery, a gated call and a held-call retry on 2026-07-28, over both stdio and Streamable HTTP.

Claude Code was run by the engineer on 2026-12-01. Claude Desktop and Cursor were run by the board on its own machine on 2026-12-05 (`spike/results/board-desktop-d4.jsonl`, `board-cursor-d4.jsonl`). Both had updated themselves since `16-THRESHOLDS.md` §1.1 was written; the version in the table is the one recorded with each run, as §1.1 requires.

| Client (version at the run) | Speaks 2026-07-28 (S2) | Pre-registered surface | `call_tool` surface (labelled re-run, not counted toward D4) |
|---|---|---|---|
| Claude Code 2.1.333 | **Yes,** on stdio and HTTP | **Fail.** S1 and S2 pass on both transports, but S3 and S4 fail: the client only lets the model call tools listed in `tools/list` | **Pass** on 2026-07-28: 3 of 3 stdio, 3 of 3 HTTP. S1 scored more loosely than pre-registered; 2 harness-invalid runs excluded (report §3) |
| Claude Desktop 18.35363.2 | **No.** Opens with `initialize` requesting 2025-11-25 | **Fail** on stdio: S1 passes, then the agent can't call `refund_payment` because it isn't in `tools/list`, the same failure as Claude Code. HTTP: **not testable locally** | stdio, as a legacy-era run: S1, S3 and S4 pass, one upstream effect per refund (1 run). HTTP: not testable locally |
| Cursor 3.33.23 (the app now calls itself Grok Build) | **No.** Opens with `initialize` requesting 2025-11-25, on stdio and on local Streamable HTTP | **Fail:** a deterministic protocol failure, which decides the pair after 1 run (thresholds §2.2). That run was connect-only, so S3 on this surface wasn't observed | HTTP, as a legacy-era run: S1, S3 and S4 pass, one upstream effect per refund (1 run). stdio with a chat: not run |

What the board runs showed, beyond the table:
- **Protocol era, from the first message.** Each server copy's first stdio message was captured: an `initialize` request with `protocolVersion: "2025-11-25"`, from two copies per client (`spike/results/client-first-message.jsonl`, reduced to method, protocol version, `clientInfo` and capability names). Neither client sent `server/discover` or any 2026-07-28 envelope. Claude Desktop's own log agrees: `main.log`, 2026-12-05 11:18:47 local time, "mcpack-phase16 negotiated protocol version: 2025-11-25". Cursor over local Streamable HTTP did the same (`MCP-Protocol-Version: 2025-11-25`).
- **Claude Desktop rejects local `url` entries** in `claude_desktop_config.json` ("Skipped invalid MCP server config entries"). Remote servers are custom connectors, which connect from Anthropic's cloud and need public HTTPS. A public tunnel was not used, because the test server runs with a static principal and that needs a board decision. Under thresholds §2.2, Desktop HTTP counts as not passed.
- **Claude Desktop starts at least two stdio copies of the server per launch:** an app-level copy (`clientInfo.name` `claude-ai`) and a shared agent-pool copy (`local-agent-mode-<server>`). Regular chats use the pool copy. In Desktop v1 run 1, with D8's single-writer journal lock, the app-level copy held the lock and the pool copy got `LockHeldError`, so the tools were missing from chats. That run's scoring note says the lock was "held by the chat copy"; the server log shows the holder was the `claude-ai` copy, and run 2's note confirms that chats use the pool copy. Cursor also started two copies at once in the protocol probe (`cursor-vscode` and `Cursor`, `client-first-message.jsonl`). The later Desktop stdio runs used a test-only launcher that gave each copy its own run folder. ADR-001 §4.7 is the design response.
- **Models.** Both clients ran Sonnet, picked in the client's model menu; the exact version wasn't logged.
- **Public context** (from the board's notes, not re-verified here). A Cursor staff forum post (2026-09-21) says the client speaks 2025-11-25, with no timeline. Cursor's 3.30 release notes say servers that only support the new handshake "now connect", which suggests Cursor falls back to 2026-07-28 only when `initialize` is rejected; MCPack accepts `initialize`, so Cursor will stay on the 2025 era with it. Anthropic's 2026-07-28 post says support "is being rolled out across Claude products", with nothing specific to Desktop. Claude Code 2.1.292 made 2026-07-28 the default for stdio.

**Status against the threshold: not met.** 0 of 3 clients pass as written. Only Claude Code speaks 2026-07-28, and it fails S3 and S4 on the pre-registered surface. Claude Desktop and Cursor fail S2.

### What the spike found that bears on the choice

1. **The obstacle on the observed clients has nothing to do with the SDK.** Claude Code and Claude Desktop can't call a tool that isn't in `tools/list`, whichever SDK the server uses. That breaks v1.1's discovery model on these clients today, on SDK 1.x as well. The fix is a tool-surface change: a listed `call_tool` meta-tool, standard since 2026-12-05 (below), or listing each principal's role-visible tools, which SEP-2567 allows. Option (b), building on SDK 1.x first, doesn't avoid it.
2. **SDK 2.x serves 2025-era clients through its stateless fallback, with every gate mechanism working.**
   - SDK 2.4.0 clients in legacy mode, and SDK 1.27.1 clients, pass discovery, the gated call and the held-call retry on stdio and HTTP (`smoke-gate.json`).
   - **Real clients confirm it:** Claude Desktop (stdio) and Cursor (HTTP) completed the scenario's gated call and held call on SDK 2.4.0's fallback, with exactly one upstream effect per refund.
   - Plans and holds are ordinary tool arguments. Holds use poll.
   - Bearer tokens reach the handler in both eras (`q02`).
   - The only feature limited to 2026-07-28 is MRTR, which ADR-003 makes optional.
3. **SDK 1.x has no 2026-07-28 support,** and v1.1's HTTP session bug is in v1.1's own code (ADR-001), not in the SDK. Building the gate on SDK 1.x means porting it again later, with the same transport rework done twice.
4. **SDK 2.x needs Node 20 or later** (`engines.node >= 20` on `@modelcontextprotocol/server` 2.4.0). MCPack 1.1 declares Node 18 or later. MCPack 2.0 sets one higher floor, Node 22.13 or later (board decision 2026-12-05; below).

### Board decision (2026-12-05)

> **D4 outcome: the bar is not met. The board chose option (a): ship v2 on SDK 2.x, and keep v1.1.x available as a fallback.**
> - D4's pass basis was not changed. The board applied D4's own fallback rule ("If fewer pass, ADR-002 applies D4's fallback choice", thresholds §2.2). The earlier proposal in this ADR, to replace the basis with "clients can call gated tools", is withdrawn: it is no longer needed.
> - The `call_tool` results support (a), though they don't count toward D4: all three clients completed the gated call and the held call on SDK 2.x, Claude Code on 2026-07-28, and Claude Desktop and Cursor through SDK 2.x's 2025-era fallback.

### Decision (board 2026-12-05)

**Option (a): ship v2 on SDK 2.x.** Specifically:
- `@modelcontextprotocol/server` 2.x as the peer dependency (2.4.0 at the time of the spike).
- **Serve both eras from day one.**
  - HTTP: `createMcpHandler(factory)` with the default `legacy: 'stateless'`.
  - stdio: `serveStdio(factory)`, which negotiates per connection.
- 2026-07-28-only features (MRTR holds) are optional enhancements, used only when the client declares support.
- **Standard tool surface (board decision, 2026-12-05): `search_tools`, `declare_intent` and `call_tool`.** `tools/list` returns these three for every caller.
  - **Why `call_tool` is standard, not an option.** Clients let the model call only tools that are listed in `tools/list`. That was measured on Claude Code 2.1.333 and Claude Desktop 18.35363.2: both failed the gated call on the pre-registered surface for exactly this reason. Cursor's run on that surface was connect-only, so it wasn't observed there, but Cursor called the listed `call_tool` without trouble. Without a listed way to call a discovered tool, `search_tools` finds tools the agent can't use, on any SDK.
  - **Gated exactly like a direct call** (R-11, TM-21). `call_tool` takes `{name, arguments}` (`CallToolArguments`, ADR-004). The inner call goes through the same pipeline as a `tools/call` for `name`: identity, the role check, strict arguments, plan checks, the engine, then allow, deny or hold, with evidence. Evidence records the inner tool name. The same call gets the same decision either way.
  - **The inner name is checked against the caller's role, and the opaque denial is kept.** An inner name the caller's role can't see, an unknown name, or a reserved tool name (`search_tools`, `declare_intent`, `call_tool`) gets `Unknown tool: <name>`, with the same text and the same result shape as a direct call. So `call_tool` tells a caller nothing a direct call wouldn't, and hidden tools stay invisible, not merely blocked.
  - **Reserved arguments** (`plan_handle`, `hold_id`) go inside `arguments`, as on a direct call.
  - **Malformed `call_tool` arguments** (no `name`, `arguments` not an object, extra keys) get one fixed error about `call_tool`'s own shape. It says nothing about other tools.
  - **Direct `tools/call`** of a role-visible tool keeps working for clients that allow it, through the same pipeline.
  - **Evidence.** D4 on this surface: Claude Code 3 of 3 runs per transport on 2026-07-28; Claude Desktop (stdio) and Cursor (HTTP) 1 run each on the 2025-era fallback, with S1, S3 and S4 passing. Q8: 10 of 10 on Claude Code over stdio, a labelled re-run without the plan hint. The results stay labelled re-runs against the thresholds, because the pre-registered surface didn't include `call_tool`.
  - **Scoring note:** the D4 runs were scored with a looser S1 than pre-registered. S1 required `tools/list` to show exactly `search_tools` and `declare_intent`, which the `call_tool` surface can't satisfy by construction (report §3).
  - **Listing role-visible tools as well** is an option Phase 17 may offer: SEP-2567 allows a list to vary by authorization, though not by connection. It never replaces `call_tool`, and it relies on the client's own deferred tool loading for token savings. In exploratory runs on Claude Code it passed D4 1 of 1 and Q8 3 of 3; one of those Q8 passes had `declare_intent` before the refusal (report §3).
  - **Prototype difference.** The spike's `call_tool` refuses only `call_tool` as an inner name; it routes `search_tools` and `declare_intent` (`gate.ts` `callInner`). No spike test sent an out-of-role inner name through `call_tool`; that check is a code reference only.
  - **Required tests (Phase 17):**
    - **CT-1** An inner name outside the caller's role gets `Unknown tool: <name>`, identical in text and shape to a direct call, and the same `denied` evidence.
    - **CT-2** An unknown inner name gets exactly the same answer as CT-1, so hidden and absent tools can't be told apart.
    - **CT-3** A reserved tool name as the inner name gets `Unknown tool: <name>`.
    - **CT-4** Property test: for generated calls, the decision, refusal text, evidence and upstream payload are the same direct and through `call_tool`.
- **MCPack 2.0 requires Node 22.13 or later** (board decision 2026-12-05). It is the single minimum for every use, including test-only use and the in-memory store. 22.13 is the first Node 22 release with `node:sqlite` available without a flag, which the durable store's locks use (ADR-001 §4.3). There is no Node 20 option; Node 20 reached end of life on 2026-04-30.
- **v1.1.x stays available as a fallback,** in maintenance (security fixes only): for users on Node 18, for users who wrap SDK 1.x servers, and for anyone who needs to step back from v2. **6 months of security fixes,** which the board can extend (board decision 2026-12-05). The first is the role-resolution fix of red team RT-06, shipped as v1.1.1 by board decision of the same day (ADR-004 decision 13).

**Why (a) holds without clients speaking 2026-07-28:**
- The SDK 2.x server serves 2025-era clients through its fallback, with every gate mechanism working, on SDK clients and on Claude Desktop and Cursor.
- What deployments depend on is clients being able to call gated tools. The tool surface solves that.

### What the board runs mean for client support

The docs list what was observed, per client and transport:

| Client | stdio | Streamable HTTP |
|---|---|---|
| Claude Code 2.1.333 | Gated tools work, on 2026-07-28 | Gated tools work, on 2026-07-28 |
| Claude Desktop 18.35363.2 | Gated tools work, on the 2025-era fallback. The client starts several copies of the server, which v2 must support (ADR-001 §4.7) | Local servers not accepted. A custom connector needs a public HTTPS deployment. Decided (board, 2026-12-05): to be tested through a short-lived public deployment in the board's Railway project, with the static principal, torn down afterwards. The run is a Phase 17 follow-up (report §7) |
| Cursor 3.33.23 | Connects on the 2025-era fallback; a chat run wasn't done | Gated tools work, on the 2025-era fallback |

- If a client later fails only on 2026-07-28 features, nothing changes, because those are optional.
- Not run on real clients: MRTR holds and OAuth token renewal; both are Phase 17 follow-ups (report §7). Q8 ran on Cursor on 2026-12-05 and is met under the board's reading (ADR-003 decision 8).

## 2. D5: deployment shape

| Mode | Decision | Evidence |
|---|---|---|
| **Build mode** | **First.** Build the engine, `StateStore` and evidence buffer once at module scope; the per-request factory closes over them (about 1 µs per request). Public SDK APIs only. | `q03`: engine inside the factory costs about 2.4 s per call or never gets its semantic index |
| **Proxy mode** | Supported, secondary. Config takes `upstreams: [...]` from the start; a working multi-server proxy is v2.x. | `q06` in-process proxy p99 0.022 ms |
| **Wrap mode** | **Keep, re-implemented as an in-process proxy** (MCPack server → SDK client → `InMemoryTransport` → user's server). Same latency as direct. No dependency on private SDK internals. Tools registered after wrapping are not visible, which fails closed, and the docs say so. | `q06`: private map 0.029 ms p99; proxy 0.022 ms p99; `_requestHandlers` now lives in the unpublished `core-internal` |
| **Standalone gateway** | Later and optional (roadmap v2.x) | n/a |

Every mode has the same coverage limit (roadmap §2). In the code-execution pattern, every call the code makes is still decided by the gate (`q07`: 18 of 18). Direct upstream or network access from a sandbox is outside the gate.

**Several copies (board decision 2026-12-05).** Clients start several stdio copies of a server; Claude Desktop starts at least two per launch (§1). Every mode must work with that. MCPack's own state (plans, holds, approvals, budgets, caps, evidence) is shared across copies through the journal (ADR-001 §4.7). In wrap and build mode, the user's own server state, if it keeps any in memory, is still per copy, and the docs say so.

## 3. Latency budget (question 10)

The benchmark was pre-registered in `16-THRESHOLDS.md` §4 and committed before any measurement. It ran with 5 interleaved repetitions on 2026-12-01, 05:58–07:01 UTC. Full tables are in `spike/results/q10-latency-summary.md`, raw data in `spike/results/q10-latency.json`.

**Read these limits first** (from the QA review):
- **Protocol era (F-7).** Every SDK 2.4.0 variant (B1, G0, G1, G2, G2s, G2s-lazy) ran on SDK 2.x's **2025-era path**, not on 2026-07-28 (`runs[].era = "legacy"` in the JSON).
  - The benchmark tries to pin 2026-07-28 and silently falls back, because a `Server` connected directly over `InMemoryTransport` doesn't offer 2026-07-28 through `server/discover`.
  - The fsync-dominated line-2 result is unaffected.
  - Line 1 and the 1 ms CPU term were **not** measured on the target protocol or on `createMcpHandler`'s factory-per-request path. Phase 17 must re-measure both there.
- **Quick runs (F-15).** The quick variant (`--quick`, 300 calls per fsync cell, 200-sample fsync reference) is unstable on line 2:
  - QA's four quick reruns split 2 pass and 2 miss
  - the committed quick run missed

  The full run's miss holds in all 5 reps (cell minimum +27.0 ms). CI checks must use full-length cells and a 1,000-sample fsync reference.
- **Budget-rule details not pre-registered (L-7).** Adding ES256 verification to the CPU term, and rounding to 0.5 ms and 0.25 fsync units, were chosen when the summarizer was written. They don't change the outcome, because the acceptance-line cap binds.
- **Path redaction (L-9).** The scratch path in both committed latency JSONs was redacted by hand after generation. The bench now never writes absolute paths (`acca5fd`).

**Baseline (W1, gated `tools/call` to a no-op handler, in-process, p99 = median of 5 runs):**

| | N=1 | N=8 | N=32 | N=128 |
|---|---|---|---|---|
| B0: v1.1 (`createMCPackServer`, SDK 1.27.1) | 0.047 ms | 0.860 ms | 2.128 ms | 6.440 ms |
| B1: bare SDK 2.4.0 server | 0.015 ms | 0.600 ms | 1.058 ms | 2.955 ms |
| G0: prototype gate, durable writes off | 0.031 ms | 0.646 ms | 1.289 ms | 5.426 ms |
| G2: gate, group commit, state and evidence in two files | 31.626 ms | 31.767 ms | 33.272 ms | 36.028 ms |
| G2s: gate, group commit, one shared journal | 14.251 ms | 17.598 ms | 28.822 ms | 19.916 ms |
| G1: gate, one fsync per record (naive) | 24.3 ms | 238 ms | 910 ms | 2,338 ms |
| *G2s-lazy (supplementary, not pre-registered; **implementation breaks the evidence chain**, F-4): completion records ride with the next durable batch* | *8.397 ms* | *11.798 ms* | *18.417 ms* | *13.067 ms* |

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
  - Holding completion records back until the next durable batch (supplementary G2s-lazy) removes the extra flush. It measured 8.4 / 11.8 / 18.4 / 13.1 ms, which would meet line 2's limit at N=1, 8 and 128 and still misses at N=32 (2.9 fsync units).
  - **The G2s-lazy implementation is wrong (F-4).** It wrote deferred records ahead of records already queued. QA's repro shows 8 sequence inversions on disk and a broken evidence chain (`verifyChain ok:false`). Its numbers are indicative only.
  - The correct form keeps one ordered queue where deferred records don't start a flush (ADR-001 §4.4). It needs the same number of fsyncs, so similar latency is expected, but that hasn't been measured.
  - The extra wait at N=32 isn't explained yet.
- **Where these results came from (L-8).** The quick run that first showed the two-fsync wait at N=1 wasn't kept. The committed `q10-latency-quick.json` is a later quick run that already included G2s-lazy.

### Budget (decided by the board, 2026-12-05)

The pre-registered rule takes each term as the measured value × 1.5, rounded up, and never looser than the acceptance lines. Here it gives:

> **The gate may add at most 1 ms + 2 × fsync_p99 to a gated call's p99**, measured on the Phase 16 benchmark (W1, N=32, in-process) against bare SDK 2.x on the same storage. On the reference machine that is **12.9 ms**.

**The budget is per machine** (board decision 2026-12-05, §4 decision 4): fsync_p99 is measured on the deployment's own storage, by the startup measurement below, and the gate warns when the resulting budget passes the configured ceiling (R-29).

The durable term hits its ceiling (2 fsync units) because the prototype measured above it. **The prototype doesn't meet this budget yet.** Under the pre-registered rule, the response is a design change, not a looser budget. Phases 18 and 19 must:

1. **Defer completion records, keeping the chain intact.**
   - Post-dispatch "completed" evidence and commit records are queued **in sequence order** in the single journal queue. They don't start a flush of their own; the next durable batch or an idle timer (20 ms) carries them. Sequence numbers and chain hashes are assigned in queue order (ADR-001 §4.4).
   - Durability is unaffected: those records were never required before the effect, and a loss reads as "authorized, outcome unknown" (TM-40).
   - The prototype's G2s-lazy measured −37% at N=32, but its implementation broke the chain (F-4). The ordered version must be re-measured before this step counts toward the budget.
   - **Required test:** the evidence chain verifies, and sequence numbers are monotonic on disk, under concurrent load with deferral enabled and upstream latency jitter (QA repro `n2-lazy-chain`).
2. **Remove the remaining extra wait at N=32.** Instrument flush start times against arrivals. Candidates: start the next flush as soon as the previous fsync returns, even for a single waiter; move journal writes off the libuv threadpool (`writeSync` for small batches); keep one flush in flight at any time.
3. **Re-baseline on Linux CI storage,** on 2026-07-28 through `createMcpHandler` (F-7). On Linux, `fsync` is a full flush and much cheaper on enterprise NVMe.
   - The budget is expressed in fsync units so the Phase 18 and 19 CI checks carry over.
   - CI first measures `fsync_p99` on its own runner, with at least 1,000 samples.
   - The check is `added_p99 ≤ 1 ms + 2 × fsync_p99`, on **full-length cells** (F-15). Short runs pass or fail at random.
4. **Keep durability honest.** Don't swap `F_FULLFSYNC` for `F_BARRIERFSYNC` (0.26 ms p50, but ordering only, not durability across power loss) without a board decision. A lower durability level for development may be offered, but enforce mode in production keeps the full flush (TM-47).

**If step 2 can't close the gap,** the fallback is a board decision to accept a measured budget, for example 1 ms + 3 × fsync_p99. This ADR doesn't take that step on its own.

**Several copies (2026-12-05).** Everything above was measured with one process. With several copies of a deployment sharing the journal (ADR-001 §4.7), each write batch also takes the OS write lock and checks for other copies' batches.
- Uncontended, that adds a lock round-trip and a `stat`: microseconds, well inside the CPU term.
- With two busy copies, a batch can wait for the other copy's in-flight `fsync`. The budget's "2 × fsync_p99" already allows one such wait. Each further busy copy can add one more; the budget applies with at most one other busy copy, which is what the observed clients produce.
- `node:sqlite` has no blocking lock wait, so a waiting copy sleeps and retries. ADR-001 T-M9 measures this before Phase 19 commits to the design. If the wait adds more than half of fsync_p99 at p99, the lock needs a blocking wait or the board falls back to ADR-001 §4.7 option (ii).
- Phases 18 and 19 add a two-copy cell to the CI latency check.

**Deployment note: a Railway volume (measured 2026-12-05; no change to the budget formula).** The board measured `fsync` on a Railway volume, a ZFS zvol on a shared pool in region us-west2, with 2,000 calls per mode in two rounds (`spike/results/fsync-railway.txt`):

| Storage | Call | p50 | p99 | max |
|---|---|---|---|---|
| Railway volume | `fdatasync` | 3.0–3.4 ms | 18.9–34.2 ms | 0.16–0.30 s |
| Railway volume | `fsync` (synchronous, and Node's async `fs.fsync`) | 3.3–5.2 ms | 25–73 ms | 0.12–0.77 s |
| Container's own filesystem | `fsync`, `fdatasync` (synchronous) | 0.23–0.26 ms | 0.7–1.3 ms | up to 39 ms |

- **The budget formula holds; the storage is the difference.** With 1 ms + 2 × fsync_p99, the volume gives about **39–146 ms** per gated call at p99, depending on the round and the call, against 12.9 ms on the reference machine. Node's async `fs.fsync`, which the gate uses, measured 27.8–37.4 ms p99 there, so about 57–76 ms.
- **The container's own filesystem is fast but can't hold the journal:** it is wiped on every redeploy, which would refill budgets and forget approvals (D8).
- **Shared, virtualised volumes have long tails** (a maximum of up to 0.77 s), which a p99 budget doesn't show. The D9 durable-wait timeout has to allow for them.
- Because the budget is per machine (§4 decision 4), on this volume it comes to about 39–146 ms, and the startup measurement shows it.

**Startup measurement and storage guidance** (board decision 2026-12-05; R-29).
- **At startup** the gate measures `fsync` latency in the journal's own directory, with a short probe on a scratch file next to the journal. It logs p50, p99 and max, reports them as metrics, and computes the formula's budget from the measured p99.
- **If that budget exceeds a configured ceiling,** it logs a warning and raises a metric that can drive an alert. It still starts: this is a warning, not a gate.
- **The docs give storage guidance:** local NVMe with power-loss protection, or provisioned low-latency disks; a warning against shared or virtualised network volumes; never the container's ephemeral filesystem for the journal.

**Throughput note:** with one shared journal and group commit, the gate sustained 2,330 gated calls/s at N=32 and 8,668 calls/s at N=128 on `F_FULLFSYNC`. The broken-order G2s-lazy reached 13,422 calls/s at N=128 (indicative only, F-4).

**D9 link.** Disk errors must fail closed (ADR-001 §4.4).
- The prototype does **not** do this for short writes. A disk-full short write is acknowledged and the gate dispatches (F-2). The committed "disk failure" test only sets a failure flag.
- With the corrected write path, a slow or stalled device becomes a latency problem before it becomes a refusal. Phase 19 should add a configurable timeout on the durable wait that answers with the D9 generic refusal.

## 4. Decisions (board, 2026-12-05)

The board went through every open decision of this ADR on 2026-12-05. "Board" means the board decided; "CTO default accepted" means the board accepted the CTO's default. **No decision in this ADR is still open.**

**Decided earlier the same day, and written into this ADR:**
- **D4's outcome** (§1): the bar is not met, and D4's pass basis stays as approved. The proposal to change the basis is withdrawn.
- **Option (a)** (§1): ship v2 on SDK 2.x, serving both eras, with v1.1.x available as a fallback.
- **`call_tool` is part of the standard surface** (§1): `search_tools`, `declare_intent` and `call_tool` for every caller.
- **Several server copies** must work (§2; ADR-001 §4.7).

**The former open decisions:**

1. **v1.1.x maintenance. Decided 2026-12-05 (board):** 6 months of security fixes, which the board can extend (§1). The board also decided on 2026-12-05 to patch v1.1.x now for red team RT-06 (role resolution; v1.1.1).
2. **Claude Desktop over HTTP. Decided 2026-12-05 (board):** tested through a short-lived public deployment in the board's Railway project, with the static principal, torn down afterwards. The run is a Phase 17 follow-up (report §7).
3. **Node floor. Decided 2026-12-05 (board), changed:** Node 22.13 or later is the single minimum for every use, including test-only use; the Node 20 option is dropped (§1).
4. **Latency budget. Decided 2026-12-05 (board): per machine.** The budget is 1 ms + 2 × fsync_p99, with fsync_p99 measured on the deployment's own storage, together with the startup measurement and warning (R-29). It is the Phase 18 and 19 CI target, knowing the prototype misses it at N=32. Only if the design changes in §3 can't close the gap does a looser budget become a separate board decision. With several copies, the budget applies with at most one other busy copy (§3, ADR-001 T-M9). The Railway measurements (§3) are a deployment note: they don't change the formula, but show it reaching about 39–146 ms on shared volumes.
5. **D5. Decided 2026-12-05 (board): accepted as written.** Build mode first; wrap mode re-implemented as an in-process proxy (§2).
6. **Plan-call limit and CI runner limits. Decided 2026-12-08 (board),** after two full runs of the Phase 18 gated workload (18-LC-latency.md). The design changes (performance plan P1) did not close the gap for calls that need a plan, so the board set a separate limit for them, as decision 4 foresaw. With the board's method (Hodges–Lehmann paired p99 difference against B1′, exact Wilcoxon 95% CI upper bound):
   - **On the board's machine, the judged limits:** calls without a plan (G0′) 1 ms at N=1 and 2 ms at N=32; calls with a plan (Gp′) 1.5 ms at N=1 and 20 ms at N=32. Both block. They are judged at each phase close and each release, on Node 22.23.3. The second run (2026-12-08, after P1) passes all four: G0′ 0.732 / 0.643 ms, Gp′ 1.259 / 14.969 ms (CI upper bounds 0.763 / 0.989 / 1.291 / 15.255).
   - **On GitHub's CI runners, ceilings:** 50 ms without a plan and 150 ms with a plan, at both N=1 and N=32 (the upper bound acceptable there). The runners measured 1.5 to 5 times the board machine's numbers (G0′ 1.509 / 3.238 ms, Gp′ 1.883 / 22.181 ms on 2026-12-08), so CI can't judge the product limits; it blocks only past these ceilings.

## Consequences

- Phase 17: port to SDK 2.x for both eras, make `call_tool` part of the standard surface (tests CT-1 to CT-4), require Node 22.13 or later for every use, and re-implement wrap mode as a proxy. Update `engines` and the peer range (a breaking change, which belongs in the 2.0.0 major).
- Phase 18 and 19: the latency budget below becomes a CI check (Phase 18 done-when 12, Phase 19 done-when 7), expressed in fsync units so it carries over to CI storage.
- The board ran Claude Desktop and Cursor on 2026-12-05 (`spike/clients/BOARD-RUNBOOK.md`); §1 holds the results and the board's decision.

## Revision (Phase 20)

What Phases 17 to 19 built and decided that changes this ADR. Phases 18 and 19 edited no ADR, except for decision 6 (D-18-14, D-19-37); they logged each change as a numbered item: items 1–19 in `18-CONTEXT.md`, items 20–139 in `19-PHASE-GATE.md` ("ADR change log for Phase 20"). Each bullet names its items and where the full text is. This section records; it decides nothing. Code references are to the phase branch at `576920b`. Appendix C (`../20-adapter-conformance-and-e2e-example/ADR-004-v1-APPENDIX-C.md`) lists every amendment by item.

**§1, D4: the SDK 2.x port as built** (Phase 17; outside the numbered log).
- Option (a) is built. The peers are `@modelcontextprotocol/server ^2.4.0` (required), and `@modelcontextprotocol/node ^2.1.2` and `@modelcontextprotocol/client ^2.4.0` (optional) (`package.json:46-58`). `engines.node` is `>=22.13.0` (`package.json:23-25`; D-17-07).
- Both protocol eras are served from day one (D-17-04). MCPack's own `node:http` edge reads and parses the body and hands it to the SDK (D-17-34). stdio uses MCPack's own transport (D-17-35).
- `call_tool` is gated exactly like a direct call (D-17-09).
- **Item 1** (D-18-01): `tools/list` returns `search_tools`, `declare_intent` and `call_tool`. `declare_intent` is also reachable as `call_tool`'s inner name, with the same validation and results as a direct call (`src/gate.ts:1175`). This is an exception to the rule above that a reserved tool name as the inner name gets `Unknown tool` (CT-3). A client is sent `notifications/tools/list_changed` because the standard surface changed (`:1194`). A stale tool list from a Phase 17 deployment was waived (RC-4, D-18-50).
- **FU-05** (D-17-32): the default surface stays `call_tool` only for 2.0. Listing each caller's role-visible tools beside it is revisited in 2.1 (`17-PHASE-GATE.md`).
- **FU-01** (§4 decision 2; D-17-29): the run over public HTTPS passed 2 of 3 runs. Run 3 failed S1 only: the client used a cached tool list and sent no `tools/list` (`17-PHASE-GATE.md`).

**§2, D5: the modes as built.**
- The engine is built once per process (D-17-05). A fresh SDK `Server` serves each stdio connection or HTTP request.
- Build mode came first (D-17-06). Wrap mode is an in-process proxy through an SDK client and an in-memory transport, on public SDK interfaces only. A tool registered after wrapping is refused by the gate, even for `'*'` (D-17-36).
- **Items 6 and 17, merged** (D-20-14; D-18-09, D-18-30): proxy mode fronts exactly one stdio upstream, configured as `upstreams: [{ id, … }]`. A second entry is refused ("several upstreams arrive in v2.x"), and so is an HTTP upstream (`src/proxy.ts:25`). The upstream's whole environment is `PATH` plus only the variable names listed in `upstreams[0].env` (`src/proxy.ts:177-188`).
- **Several copies:** they work in every mode, on one machine only in 2.0 (D-19-44; ADR-001's Phase 20 revision, item 132).

**§3, the latency method and limits.**
- **Line 1 re-measured** (D-17-28): Phase 17 measured on protocol 2026-07-28 through the per-request factory, as §3 required. Run 6, by the board's method: N=1 0.699 ms (95% CI 0.638–0.741), N=32 0.416 ms; both PASS against 1 ms and 2 ms (`17-PHASE-GATE.md`, "Latency verdict").
- **The judged limits and CI ceilings** are §4 decision 6 (D-18-47, D-18-48), already written in. The harness holds them (`test/harness/latency-gated.ts:102-116`). Judged runs use Node 22.23.3 on an idle machine, at each phase close and each release (D-18-47; D-19-42).
- **Item 28** (D-19-08, board Q4 (a), 2026-12-09): the durable path is judged against each Phase 18 limit plus 2 × the session's fsync_p99 (`latency-gated.ts:449`). CI's durable step (`.github/workflows/ci.yml`, `--limits ci`) uses each ceiling plus 2 × the disk's fsync p99 during that cell's own runs, the median of the repetitions' p99s of the journal's `fsync` alone, not the reference or the journal's flush time; a full run also fails when flushes or journal `fsync`s per call pass 1.5 (N=1) or 0.046 (N=32), and a run that can't be judged only reports them (board, 2026-12-26; the `board` profile is unchanged). The judged durable run passed on 2026-12-10, with fsync_p99 = 7.2443 ms. Its no-plan N=32 cell is also within this ADR's original line, 1 ms + 2 × fsync_p99 (`19-PHASE-GATE.md`, "Judged latency").
- **Item 126** (19-16): step 3 as built. CI's fsync_p99 comes from two 1,000-sample references; cells are full length (D-19-08); quick runs are never judged.
- **Item 127** (D-19-45; 19-16): "Several copies": the two-copy cell is reported, not judged. T-M9's result and the board's choice of option (i) with I-worker are in ADR-001's Phase 20 revision (items 116 and 118).
- **Item 133** (board decision 2026-12-10, after an independent review): the benchmark's in-process client sends without a per-request abort signal. The SDK's per-request `AbortSignal.any` triggers a Node 22 cleanup cost that stalls the measured process (fixed in Node 24.16 and later and 26.1 and later, not 22.x). Judged figures before `66638ac` used the SDK's transport as it is (19-18; `HARNESS-CLIENT-NOSIGNAL.md`).
- **Item 135** (19-18): on a fast disk, the journal's own encoding CPU dominates: about 7 ms at p99 at N=32 with a zero-cost `fsync`. It is carry 2, a Phase 20 or 22 target.
- **Steps 1 and 2 as built** (D-19-10): one ordered queue per copy and one flush in flight. `durable: false` records ride the next flush or a 20 ms idle timer (`src/journal/writer.ts:64`).
- **Item 36, startup measurement** (D-19-12; 19-03): the probe appends and `fsync`s a 4 KiB random block on `fsync-probe.tmp` in the journal directory, at most 64 times or for 500 ms. It logs p50, p99, max and the count, and the budget 1 ms + 2 × p99. Above `journal.fsyncBudgetCeilingMs` (25 ms by default) it warns once; it never refuses to start (`src/journal/fsync-probe.ts:1-34`).
- **Item 78** (19-08): copies starting at once share `fsync-probe.tmp`.
- **Item 50, the D9 link** (D-19-11; 19-07): the durable-wait timeout this section asked for is built. It covers the lock wait, the write and `fsync`, is 2 s by default, and is configurable (`src/journal/file-store.ts:160`). Past it the call gets the D9 generic refusal (rule `journal.durable_timeout`). A batch that lands later is settled `uncertain`.

**§4, decisions.** Decision 4's formula is applied to the durable path as item 28 says (D-19-08). Decision 6 stands as written.

**Items taken:** 1, 6, 17, 28, 36, 50, 78, 126, 127, 133 and 135. Item 50 also amends ADR-001 (§4.7 item 7).
