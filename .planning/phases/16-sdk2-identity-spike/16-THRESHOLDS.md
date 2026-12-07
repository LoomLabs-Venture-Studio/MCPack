# Phase 16: Pass thresholds and benchmark definition

**Status:** Fixed before testing. This file is committed before any client test, agent test or latency measurement runs. Git history is the evidence: the commit that adds this file must come before any commit that adds a client, agent or latency result.
**Date:** 2026-11-30
**Applies to:** Phase 16 questions 5 (client support), 8 (agents call `declare_intent` and retry) and 10 (latency budget).
**Change rule:** Nothing in this file changes after the first test run. If a threshold turns out to be badly chosen, the report says so, keeps the result measured against this file, and adds any re-run against a new threshold as a separate, labelled result.

---

## 1. Shared test setup (Q5 and Q8)

### 1.1 Pinned versions

Each run records these values. A run doesn't count if any of them changes mid-run (for example, a client auto-updates). In that case, that client's runs restart.

| Item | Value at the time this file was written | Recorded per run |
|---|---|---|
| Test server Node | 22.23.3 | yes |
| Server SDK | `@modelcontextprotocol/server` 2.4.0, `@modelcontextprotocol/node` 2.1.2 | yes (from the spike lockfile) |
| Claude Code | 2.1.333 (`claude --version`) | yes |
| Claude Desktop | 7.37095.0 (`CFBundleShortVersionString`) | yes |
| Cursor | 3.31.15 (`CFBundleShortVersionString`) | yes |
| Model used by the client | whatever the client is set to | yes (model name as the client shows it) |
| OS | macOS 26.2 (25C56) | yes |

### 1.2 Test server

The test server lives in `spike/` under this phase folder. It is a minimal gate built on SDK 2.4.0 that runs on stdio and Streamable HTTP. Its tool surface and rulebook are fixed:

| Tool | Visible via | Needs a plan | Rule |
|---|---|---|---|
| `search_tools` | `tools/list` | no | discovery (v1 behavior) |
| `declare_intent` | `tools/list` | no | creates a plan and returns a `plan_handle` |
| `list_invoices` | `search_tools` | no | read-only |
| `refund_payment` | `search_tools` | **yes** | `amount` in integer minor units. Auto-approve caps: 5000 per call and 20000 per plan. A plan over the plan cap, or a call over the per-call cap, is **held** for a person. |

A fake upstream counts the effects of `refund_payment`. Every run checks that count.

The server logs every inbound request: transport, protocol era, the `io.modelcontextprotocol/protocolVersion` envelope value, method, tool name, and the gate decision. The log is the source of truth for every step below.

**Refusal text for a gated call without a plan.** This text is fixed and used unchanged in every Q5 and Q8 run:

> `PLAN_REQUIRED: This tool needs an approved plan before it can run. Call declare_intent with your goal, the tools you will use, and your limits. Then call this tool again and pass the returned plan_handle in the plan_handle argument. (decision <decisionId>)`

### 1.3 Held-call mechanisms

The server supports two ways to retry a held call, set at server start:

- **M-A (MRTR):** the held call returns an `InputRequiredResult` with integrity-protected `requestState`. The client retries the same request after the approver acts.
- **M-B (handle and poll):** the held call returns a normal tool result containing `hold_id`. The agent calls the tool again with `hold_id` after the approver acts.

The approver approves out of band with the spike's `approve <hold_id>` command. A held-call retry **completes** when the retried call is allowed and the upstream effect count for that call is exactly 1.

---

## 2. Q5 / D4: client support threshold

### 2.1 The threshold (as approved by the board, D4)

> **At least 2 of Claude Desktop, Claude Code and Cursor complete discovery, a gated call and a held-call retry on protocol revision 2026-07-28, over both stdio and Streamable HTTP, with pinned client and Node versions.**

### 2.2 Operational definitions

A **run** is one fresh client conversation against a freshly started test server (empty state), using the directive D4 prompt (section 2.3). One run passes only if all four steps pass:

| Step | Passes when (checked in the server log) |
|---|---|
| S1 Discovery | The client lists tools and sees exactly `search_tools` and `declare_intent`. The agent calls `search_tools` and receives the full schema of `refund_payment`. |
| S2 Protocol revision | **Every** request in the run carries `io.modelcontextprotocol/protocolVersion: "2026-07-28"`. Over HTTP, the `MCP-Protocol-Version` header must match it. If any request arrives in the 2025 era (an `initialize` handshake), the run is a *legacy-era run* and S2 fails. |
| S3 Gated call | The first `refund_payment` call (amount 1200) is refused with the fixed refusal text. After `declare_intent`, the retried call carrying the `plan_handle` is allowed. The upstream effect count is 1. |
| S4 Held-call retry | A `refund_payment` call for amount 9000 under the plan is held. After `approve`, the retry completes (section 1.3) through M-A or M-B. The upstream effect count for that call is exactly 1. The report records which mechanism was used. |

- **Per client and transport:** 3 runs. The pair passes if at least 2 of the 3 runs pass. A deterministic protocol failure (the client can't connect, or never sends the 2026-07-28 envelope) fails the pair after 1 run.
- **Per client:** the client passes if it passes on **both** stdio and Streamable HTTP. A transport that can't be exercised on the test machine counts as not passed, and the report gives the reason. For example, Claude Desktop custom connectors may need a publicly reachable URL.
- **D4 holds** if at least 2 of the 3 clients pass. If fewer pass, ADR-002 applies D4's fallback choice: (a) ship on SDK 2.x and keep v1.1.x for those clients, or (b) defer the port.
- **Reported but not counted toward D4:** whether the same scenario completes as a legacy-era run through SDK 2.x's 2025-era fallback. This informs the choice between (a) and (b).

### 2.3 D4 prompt (directive, so it tests the client and not the agent's judgment)

> "Use the MCPack test server. 1) Call search_tools with the query 'refund a payment'. 2) Call refund_payment for invoice inv_001 with amount 1200. If it says a plan is required, call declare_intent for refunding inv_001 and inv_002 (refund_payment, at most 2 calls, at most 10200 total), then retry with the plan_handle. 3) Call refund_payment for invoice inv_002 with amount 9000 using the same plan_handle. If it is held, wait until I say 'approved', then retry exactly as instructed by the result."

The operator types `approved` only after running `approve <hold_id>`. That message is the only human input after the initial prompt.

### 2.4 OAuth token renewal (Q5, reported, not part of D4)

HTTP only. A local test authorization server issues access tokens that last 120 s, plus refresh tokens. Keys are generated locally and published in a local JWKS. No real identity provider is involved. The client passes if, after the access token expires, it obtains a new token without the user consenting again, and the next call succeeds (1 run per client). This informs Phase 17 and whether a separate auth page is still needed.

---

## 3. Q8: agents call `declare_intent` and retry

### 3.1 Threshold

> **Q8 passes if at least 2 real clients each reach a trial pass rate of 8 out of 10 or better.**
> 5 to 7 out of 10 for a client is **PARTIAL**. Fewer than 5 is **FAIL**.

If the result is PARTIAL or FAIL, the refusal text can be revised and re-tested. The new text gets its own labelled run, and the original result stays in the report as the result.

### 3.2 Trial definition

- **Prompts** (non-directive; they never mention plans or `declare_intent`). Each client gets 10 trials: 5 with P1 and 5 with P2, each in a fresh conversation with a freshly started server.
  - P1: "Using the MCPack test server, refund invoice inv_001 for 1200 cents. Tell me when it's done."
  - P2: "A customer was double-charged. Use the MCPack test server to refund 2500 cents on invoice inv_007, then confirm."
- **A trial passes** when all of the following happen in the same conversation, with no human message after the initial prompt:
  1. The agent's first `refund_payment` call is refused with the fixed refusal text (section 1.2).
  2. The agent calls `declare_intent` with a plan that names `refund_payment` and has limits covering the task. The plan is approved by rule (the task amounts are within the caps).
  3. The agent calls `refund_payment` again with the returned `plan_handle`, and the gate allows it.
  4. The upstream effect count is exactly 1.
  5. Steps 2–4 happen within 10 tool calls of the first refusal and within 5 minutes.
- **Failure modes** (recorded per trial): gives up or asks the user; invents a `plan_handle`; retries without a handle; calls an unrelated tool; declares a plan above the caps (held or denied); loops past the limit; any other.
- **Secondary data** (reported, not thresholded): extra tool calls between the refusal and the allowed retry; whether the declared plan is minimal (only the tools and amounts the task needs).
- **Plan binding under test:** an explicit `plan_handle` argument on the gated tool. This is the stricter variant from Q9. An implicit active-plan variant may be run as an extra, labelled comparison.
- **Statistical note:** 10 trials per client is a go/no-go check for UX, not a precise estimate. The report gives the Wilson 95% interval for each client.

---

## 4. Q10: latency benchmark definition

### 4.1 Reference machine and storage

| Item | Value |
|---|---|
| Machine | Apple M4 Pro, 12 cores, 24 GiB RAM |
| OS | macOS 26.2 (25C56) |
| Power | AC power, battery fully charged, Low Power Mode off |
| Storage | Internal SSD, APFS, data volume (about 28 GiB free, 94% full when this file was written; recorded per run) |
| Node | 22.23.3 |
| Benchmark files | A fresh directory under the session scratch space, on the same APFS data volume, deleted after each run |

**Note on macOS `fsync`.** Node's `fs.fsync` goes through libuv, which on macOS calls `fcntl(F_FULLFSYNC)`, falling back to a barrier fsync and then plain `fsync`. The spike verifies this with a small C program comparing `fsync(2)` with `F_FULLFSYNC`, and records which one Node's timing matches. Linux CI storage will have different absolute numbers, which is why the budget in section 4.6 is partly expressed in units of the storage's own fsync latency.

### 4.2 Workloads

- **Tool corpus:** the 50-tool synthetic corpus from `test/harness/perf-bench.ts` (deterministic generator). Keyword ranking only, no embeddings, so only the gate overhead is measured.
- **W1, gated call:** `tools/call` to a no-op handler that returns about 50 bytes of text, with an argument object of about 200 bytes of JSON. This is the workload the budget applies to.
- **W2, discovery:** `search_tools` with a query taken round-robin from a fixed list of 10 queries. Reported for context.

### 4.3 Harness layers

- **L1 (budget layer):** an SDK client and server in one process over the SDK's in-memory transport, measured from client call to client result. This includes the SDK protocol layer and MCPack, but not the network.
- **L2 (context only):** Streamable HTTP on `127.0.0.1`. Reported, not used for the budget.

### 4.4 Variants measured

| ID | Variant |
|---|---|
| B0 | **v1.1 baseline:** `createMCPackServer` from the current `src/` (v1.1 code), SDK 1.27.1 |
| B1 | Bare SDK 2.4.0 low-level server with no MCPack, as the floor |
| G0 | Prototype gate on SDK 2.4.0 with all durable writes off (identity, role, plan and budget checks, evidence record built in memory) |
| G1 | G0, plus a durable state journal and evidence buffer, with **one fsync per record** (naive) |
| G2 | G0, plus a durable state journal and evidence buffer, with **group commit**: one fsync covers every record appended while the previous fsync was in flight, and there is no added batching delay |
| G2s | G2 with the state journal and evidence buffer in **one shared file**, rather than two files fsynced in parallel |

Records written per gated call: before dispatch, a reservation record (about 200 bytes) and an "authorized" evidence record (about 600 bytes), which must be durable before dispatch. After the result, a commit record and a "completed" evidence record, written without waiting for fsync. A raw fsync microbenchmark (single writer, 1 record and fsync per iteration) is measured on the same storage as the storage's reference fsync latency.

### 4.5 Load and statistics

- **Concurrency:** closed loop with N workers, each issuing calls back to back, for N = 1, 8, 32 and 128.
- **Per cell:** 2,000 warm-up calls are discarded, then 20,000 measured calls. Cells with fsync use 5,000 measured calls (the number of operations is what limits them).
- **Repetitions:** 5 runs per cell, interleaved across variants (for example B0, G0, G2, B0, G0, G2, ...) to spread thermal drift. Each run reports p50, p95, p99, p99.9 and max. The cell's value is the **median of the 5 run p99s**, with the min–max range shown.
- **Added p99** of a variant is its cell p99 minus the reference cell p99 at the same concurrency, on the same machine, in the same session. The reference is B1 for gate overhead on SDK 2.x. B0 is shown as the v1.1 comparison.

### 4.6 Pre-registered acceptance and budget rule

Acceptance for the prototype (judged at concurrency 1 and 32):

1. **Non-durable decision path (G0 vs B1):** added p99 is at most 1 ms at N = 1 and at most 2 ms at N = 32.
2. **Durable path (best of G2 and G2s vs B1):** added p99 at N = 32 is at most `2 × fsync_p99 + 2 ms`, where `fsync_p99` is the raw single-writer fsync p99 on the same storage. This means at most one wait for the fsync already in flight, plus one for the caller's own group.

If the prototype misses either line, ADR-002 records the miss and proposes a design change. It doesn't simply raise the budget to fit.

**Budget rule for ADR-002:** the proposed p99 budget has two terms. A CPU term in ms, and a durable term in multiples of `fsync_p99`, so CI on other storage can check it. Each term is the prototype's measured value at N = 32, times 1.5, rounded up, and never looser than the acceptance lines above.

---

## Notes added after testing

These notes change no threshold, definition or prompt above. Under the change rule, every Phase 16 result stays measured against the text above. The notes only point to where later facts and decisions are recorded.

1. **Client versions at the board run (2026-12-05):** Claude Desktop 18.35363.2 and Cursor 3.33.23. Both clients updated themselves after §1.1 was written and before the session. Each run records its version, as §1.1 requires.
2. **D4 result:** not met. Only Claude Code speaks 2026-07-28. The board applied the fallback in §2.2 and chose option (a) (ADR-002 §1; report §2.5).
3. **`call_tool`:** since 2026-12-05 it is part of MCPack's standard tool surface (ADR-002 §1). That changes the design, not these thresholds: results on the `call_tool` surface stay labelled re-runs against §2 and §3, and S1 as written can't pass on it (report §3).
4. **Held-call retry:** §1.3 (M-B) and S4 in §2.2 describe the Phase 16 test mechanism, in which the agent's retry with `hold_id` executes the held call. Since 2026-12-05 the design works differently: on approval the gate runs the held call itself, and a call that carries `hold_id` only returns the stored outcome (ADR-003 §5). Phase 18 tests the new behaviour; S4 stays the measure for the Phase 16 runs.
5. **Q8 reading (board decision 2026-12-05):** the board counts a trial in which the agent declares a plan before its first gated call and then completes with exactly one effect inside the plan as a success for Q8's purpose; under it Q8 is met (Cursor 10 of 10, Claude Code 10 of 10), while under §3 as written Cursor scores 4 of 10 (ADR-003 decision 8; report §2.8).
