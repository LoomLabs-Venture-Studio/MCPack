# Phase 16 spike report: SDK 2.x and identity

**Status:** Accepted by the board on 2026-12-05 as the basis for Phase 17, together with the four ADRs and the threat model. Every decision is decided (§6, §7); what remains are the Phase 17 follow-ups in §7, including the runs that need real clients (the Claude Desktop HTTP test, OAuth renewal, MRTR). Q8 ran on Cursor on 2026-12-05 and is met under the board's reading (§2.8).
**History:** The board ran Claude Desktop and Cursor for D4 on 2026-12-05 (§2.5). The status of each item is in §4. Revised 2026-12-01 after the QA review; §5 maps every finding to where it is addressed. Revised 2026-12-05 with the board's runs; §6 maps the board's decisions of that day to where they are written.
**Dates:** 2026-11-30 to 2026-12-01; board runs 2026-12-05
**Branch:** `spike/phase-16`, from `planning/v2-roadmap`
**Harness:** GSD `/gsd-spike`. Per the CTO brief, the outputs live in this phase folder instead of `.planning/spikes/`, and commits use `docs(16)` and `spike(16)`. The roadmap's 11 questions served as the spike decomposition. No milestone was regenerated.
**Pre-registration:** `16-THRESHOLDS.md` was committed first (`f4fd371`), before any client, agent or latency run.
**Machine:** Apple M4 Pro, 12 cores, 24 GiB RAM, macOS 26.2 (25C56), internal APFS SSD, Node 22.23.3 (libuv 1.51.0)
**SDK:** `@modelcontextprotocol/server` 2.4.0, `/client` 2.4.0, `/node` 2.1.2, `/core` 2.4.0 (spike lockfile). v1.1 baseline on `@modelcontextprotocol/sdk` 1.27.1.

---

## 1. Answers at a glance

| # | Question | Answer | Confidence | Evidence |
|---|---|---|---|---|
| 1 | Does `ServerContext` keep a per-connection ID? | **No.** `ctx.sessionId` is `undefined` on 2026-07-28 over both HTTP and stdio. Only the 2025 sessionful transport has one. `{loaded:true}` survives only behind a principal-bound handle (ADR-001). | High (runtime test) | `spike/q01-session-id.ts` |
| 2 | How does a verified token reach the handler? | `verifyBearerToken` / `requireBearerAuth` → `req.auth` → `toNodeHandler(createMcpHandler(f))` → `ctx.http.authInfo` (and the factory's `authInfo`). The SDK passes it through and never verifies it. Works for both eras. | High (runtime test, 14 cases) | `q02-auth-flow.ts` |
| 3 | Engine once vs a factory per request | Build the engine once and have the factory close over it. The factory costs about 1 µs per request. An engine inside the factory either silently never gets its semantic index, or costs about 2.4 s per request. | High (runtime test) | `q03-engine-hoist.ts` |
| 4 | Can holds use MRTR? | **Not as the baseline.** State-only MRTR gives up after about 2.5 s in the reference client, and 2025-era clients can't elicit. Use **handle-and-poll** (`hold_id`) as the baseline, with MRTR plus elicitation optional for 2026-07-28 clients. Since the board's 2026-12-05 decision, the gate runs an approved call itself and the agent's `hold_id` call only checks back for the result (ADR-003 §5). | High (runtime test, reference client). MRTR on real clients: untested | `q04-mrtr-hold.ts` |
| 5 | Which clients support 2026-07-28, and does D4 hold? | **Only Claude Code speaks 2026-07-28. D4 is not met; the board chose option (a).** Claude Code 2.1.333 speaks it on stdio and HTTP, but on the pre-registered surface fails the gated-call step, because it only lets the model call tools listed in `tools/list`. Claude Desktop 18.35363.2 and Cursor 3.33.23 open with a 2025-11-25 `initialize` (first message captured, `results/client-first-message.jsonl`). Desktop fails the gated-call step on the pre-registered surface for the same reason as Claude Code. On the `call_tool` surface (a labelled re-run; S1 scored more loosely than pre-registered; see §3) the scenario passes on Claude Code (6 of 6, on 2026-07-28), on Desktop over stdio and on Cursor over HTTP (1 run each, through SDK 2.x's 2025-era fallback). Desktop doesn't accept local HTTP servers. OAuth renewal on real clients: not run. | High for the protocol era (captured first message); one run per transport for Desktop and Cursor | `clients/claude-code-driver.ts`, `results/claude-code-d4.jsonl`, `results/board-desktop-d4.jsonl`, `results/board-cursor-d4.jsonl`, `results/client-first-message.jsonl` |
| 6 | Cost of wrap mode on v2 | Latency is negligible: wrap through the private map and an in-process proxy using public APIs both measure p99 ≈ 0.03 ms, against 0.036 ms direct. The cost is depending on a private API (`_requestHandlers` in the unpublished `core-internal`). Recommendation: implement "wrap" as an in-process proxy. | High | `q06-wrap-cost.ts` |
| 7 | Does the gate still see every call in the code-execution pattern? | **Yes:** 18 of 18 code-issued calls were decided by the gate, and 15 parallel refunds against a 10-call plan produced 10 effects. It doesn't see transformations inside the sandbox, or direct network access from the sandbox. | High (emulated pattern) | `q07-code-exec.ts` |
| 8 | Do agents call `declare_intent` and retry? | **As pre-registered, Claude Code fails:** 0 of 1 on the pre-registered surface (it can't call unlisted tools), and 0 of 10 by definition with the plan hint, because it declared up front every time. **Labelled re-run** (`call_tool` surface, no hint): 10 of 10 (refusal → declare → retry, 2 calls, 1 effect each). **Second client, Cursor 3.33.23** (`call_tool` surface, no hint): 4 of 10 under the pre-registered definition, because 6 trials declared a plan first; 10 of 10 under the board's reading (4 of 4 recovered after the refusal, 6 planned first, 0 failures, 1 effect each). **Q8 is met under the board's reading and not under the strict rule** (board decision 2026-12-05, ADR-003 decision 8). | High for Claude Code; one 10-trial set for Cursor | `results/claude-code-q8*.jsonl`, `results/board-cursor-q8.jsonl` |
| 9 | Plan binding with concurrent plans | **An explicit `plan_handle` argument on each gated call, bound to the principal.** One active plan per principal misattributes calls or widens the plan. | High (runtime test) | `q09-plan-binding.ts` |
| 10 | Latency budget | v1.1 baseline W1 p99: 0.047 ms at N=1, 2.13 ms at N=32. The gate CPU path adds +0.016 / +0.23 ms (**passes**). The durable path (one shared journal, `F_FULLFSYNC` p99 5.94 ms) adds +27.8 ms at N=32, **missing** the pre-registered 13.9 ms line; deferring completion records gets +17.4 ms. **Budget: 1 ms + 2 × fsync_p99, per machine** (12.9 ms here; board decision 2026-12-05, measured on each deployment's own storage), and Phases 18 and 19 must make design changes to meet it. | High for this machine. The SDK 2.x variants ran on the 2025-era path (F-7). Deferred completion as prototyped breaks the chain (F-4). Linux not measured. | `bench/latency-bench.ts`, `results/q10-latency*.json`, `q10-durability.json` |
| 11 | Threat model | Written before ADR-003 and ADR-004. After the QA review, the 2026-12-05 revision and the red-team fix round: 64 threats, of which **16 are tested**, 8 partial, 9 contradicted by QA repros, 4 code references only and 27 design or out of scope. 36 requirements. | Medium (design review; labels corrected after QA) | `16-THREAT-MODEL.md` |

### Headline findings

1. **Clients may not let the model call tools that `search_tools` discovers.** Claude Code 2.1.333 exposes only the tools in `tools/list`. Its own `ToolSearch` found nothing for `refund_payment`, so the agent stopped. Claude Desktop 18.35363.2 did the same on 2026-12-05: the agent got the schema from `search_tools` and could not call the tool. This affects v1.1's discovery model as well as v2 (§2.5). Two fixes are compatible with 2026-07-28:
   - (a) a listed `call_tool` meta-tool, **part of the standard surface since the board's decision of 2026-12-05** (ADR-002 §1). On Claude Code: 6 of 6 D4 runs, and 10 of 10 Q8 trials as a labelled no-hint re-run. On Claude Desktop (stdio) and Cursor (HTTP): the D4 scenario passed S1, S3 and S4, 1 run each.
   - (b) listing each principal's role-visible tools in `tools/list`. SEP-2567 allows lists to vary "by the authorization presented on the request". This leans on the client's own deferred loading for token savings. Exploratory check on Claude Code: 1 of 1 D4 run, and 3 of 3 no-hint Q8 trials (2 of 3 under a strict reading, because trial 32 declared before the refusal).
2. **SDK 2.x serves 2025-era clients through its stateless fallback, and every gate mechanism works there.** Handles are tool arguments, holds use poll, and tokens are bearer tokens. The scripted D4 scenario passes S1, S3 and S4 with SDK 2.x in legacy mode and with SDK 1.27.1, on stdio and HTTP (`smoke-gate.json`). Claude Desktop and Cursor, both still on the 2025 era, passed the same steps through the fallback. D4's fallback choice (a), "ship on SDK 2.x anyway", therefore doesn't strand 2025-era clients, and the board chose it on 2026-12-05 (ADR-002).
3. **The durable write path dominates gate latency on this machine.** Node's `fsync` is `F_FULLFSYNC` on macOS. The committed raw probe shows p50 3.9 ms and p99 6.4 ms; the benchmark's reference p99 was 5.94 ms. Plain `fsync(2)` measured 0.019 ms p50 and 0.040 ms p99, but doesn't flush the drive cache (`results/fsync-*.txt`). One shared journal for state and evidence, plus group commit, is the design to build (§2.10).
4. **The v1.1 session bug reproduces on SDK 2:** two 2026-07-28 clients share `'__stdio__'`, and client B is told `{loaded:true}` for a schema it never received (`q03`).
5. **Clients start several copies of a stdio server.** Claude Desktop 18.35363.2 starts at least two per launch: an app-level copy and a shared agent-pool copy that serves regular chats. With D8's single-writer lock the second copy is refused, and the tools go missing from chats (§2.5). The board decided on 2026-12-05 that v2 must work with several copies; ADR-001 §4.7 has the design.

---

## 2. Answers in detail

### 2.1 Q1: per-connection identifier

**Method.** A low-level SDK 2.4.0 `Server` records `ctx.sessionId`, the per-request envelope, HTTP header names and `authInfo` in its `tools/call` handler. It runs behind `createMcpHandler` (default `legacy: 'stateless'`), behind a 2025-style sessionful `NodeStreamableHTTPServerTransport`, and behind `serveStdio`. It is called by SDK 2.4.0 clients (pinned to 2026-07-28, auto-negotiating, and in the default legacy mode) and by an SDK 1.27.1 client.

**Result** (`results/q01-session-id.json`):

| Scenario | Era | Version | `ctx.sessionId` | `Mcp-Session-Id` |
|---|---|---|---|---|
| HTTP `createMcpHandler`, client A, 2026-07-28 | modern | 2026-07-28 | `null` | none |
| HTTP `createMcpHandler`, client B, 2026-07-28 | modern | 2026-07-28 | `null` | none |
| HTTP `createMcpHandler`, auto negotiation | modern | 2026-07-28 | `null` | none |
| HTTP `createMcpHandler`, SDK 2.x default (legacy) | legacy | 2025-11-25 | `null` | none |
| HTTP `createMcpHandler`, SDK 1.27.1 | legacy | 2025-11-25 | `null` | none |
| HTTP legacy sessionful transport, SDK 2.x legacy | legacy | 2025-11-25 | UUID | same UUID |
| HTTP legacy sessionful transport, 2026-07-28 client | rejected: "server did not offer pinned protocol version 2026-07-28 via server/discover" | | | |
| stdio `serveStdio`, 2026-07-28 | modern | 2026-07-28 | `null` | n/a |
| stdio `serveStdio`, legacy | legacy | n/a | `null` | n/a |

The only caller-specific data on a 2026-07-28 request is the self-reported `io.modelcontextprotocol/clientInfo` and, when auth is on, `authInfo`. This matches the spec's Streamable HTTP rule for an `Mcp-Session-Id` on a request: "ignore it, and do not mint or echo session IDs".

**Source.** SDK 2.4.0 `Protocol` builds the handler context with `sessionId: capturedTransport?.sessionId` (`@modelcontextprotocol/server` 2.4.0, bundled `src-*.mjs`). The per-request transport used for 2026-07-28 traffic carries no session ID.

**Implication.** `{loaded:true}` elision can only be kept behind a server-minted session handle bound to the principal (SEP-2567), passed as a `search_tools` argument. ADR-001 makes it opt-in, with full schemas by default. **Confidence:** high.

### 2.2 Q2: how a verified OAuth token reaches the handler

**Method.** A local test issuer (`src/local-oauth.ts`) issues ES256 tokens; the keys are generated in memory and published as a local JWKS. A strict `OAuthTokenVerifier` (`JwksVerifier`) does `kid` lookup, the algorithm allowlist, issuer, expiry and not-before checks, and puts `aud` into `AuthInfo.resource`. The `node:http` edge calls `verifyBearerToken(header, {verifier, expectedResource, resourceMetadataUrl})` and sets `req.auth`. `toNodeHandler` forwards `req.auth` as the pass-through `authInfo`.

**Result** (`results/q02-auth-flow.json`):

| Case | Outcome |
|---|---|
| Two principals at once on one endpoint (alice via agent-A, bob via agent-B) | Distinct principals, distinct `budgetKey`s |
| `act` delegation chain | Surfaces as `["svc:orchestrator", "svc:planner"]` |
| Refreshed token for the same principal | Same `budgetKey` |
| 2025-era client (SDK 2.x legacy mode, SDK 1.27.1) with a token | `authInfo` present; principal resolved |
| No token, wrong audience, expired, `alg: none`, HS256 confusion, other issuer, retired key | 401 with `WWW-Authenticate: Bearer error="invalid_token" … resource_metadata="…"` |
| Key rotation (new `kid`) | Fetched on demand, then accepted |

The factory ran 16 times for about 10 client sessions, because each request builds a fresh server instance (Q3). The SDK docs state the pass-through explicitly: the "entry performs no token verification: `authInfo` given to `fetch` is passed through to handlers and the factory as-is". The `ctx.http.authInfo` usage is documented at <https://ts.sdk.modelcontextprotocol.io/v2/serving/authorization.html> (SDK v2 docs; quote via the research pass).

**Implication.** D6 fits the SDK's own seams. Identity is the same for 2025-era clients, which is how Claude Desktop and Cursor connect today; ADR-001 §1a lists what is weaker on that path and why. Core maps `AuthInfo` to `Principal`, and the OIDC adapter supplies the `OAuthTokenVerifier`. The spec's rule against token passthrough ("MCP servers MUST NOT accept or transit any other tokens", <https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization>, via the research pass) becomes TM-02. **Confidence:** high.

### 2.3 Q3: building the engine once under a per-request factory

**Method.** The unmodified v1.1 engine (`dist/core.js`) runs inside SDK 2.4.0 servers behind `createMcpHandler`. A simulated semantic build of 1,210 ms stands in for the measured MiniLM figure.

**Result** (`results/q03-engine-hoist.json`):

| Measure | Value |
|---|---|
| v1.1 keyword engine build, 50 tools | p50 0.108 ms, p99 0.74 ms |
| Per-request factory with the engine hoisted (new `Server` plus 2 handlers) | p50 0.001 ms, p99 0.007 ms |
| Engine hoisted, 20 searches | p50 0.82 ms. The semantic build runs once, in the background. |
| Engine inside the factory | Every request builds an engine. The semantic index is never ready, so ranking stays keyword-only, and analytics and session state reset on every request. |
| Engine inside the factory, awaiting the build | p50 **2,434 ms per call**: a 2026-07-28 call makes 2 requests (`server/discover`, then `tools/call`), each paying 1.2 s |

**Answer.** Build the engine, index, `StateStore` and evidence buffer once at module scope, and have the factory close over them. The SDK docs give the same advice ("create connection pools and caches once at module scope and close over them", <https://ts.sdk.modelcontextprotocol.io/v2/serving/http.html>, via the research pass). **Confidence:** high.

### 2.4 Q4: approval holds and MRTR

**Method.** A held refund is approved out of band 1.5 s after the hold, by a simulated approver. The client is the SDK 2.4.0 reference client.

| Scenario | Outcome | Upstream effects | Server rounds |
|---|---|---|---|
| M-A1: MRTR, `requestState` only | Completed, but only because the approval arrived within about 1.5 s | 1 | 7 (paced about 260 ms apart) |
| M-A2: MRTR plus elicitation; the client's user waits | Completed | 1 | 2 |
| M-A3: MRTR plus elicitation; the client's user continues at once | `InputRequiredRoundsExceeded` after 10 rounds in 38 ms | 0 | 11 |
| M-A4: forged `inputResponses` claiming approval | Ignored; rounds exhausted | 0 | 11 |
| M-A5: tampered `requestState` | `Invalid or expired requestState` | 0 | 1 |
| M-A6: alice's `requestState` replayed by bob | `Invalid or expired requestState` (principal binding) | 0 | 1 |
| M-A7: 2025-era client on the stateless fallback | The legacy shim can't send `elicitation/create` ("per-request legacy serving cannot receive server-to-client requests") | 0 | 1 |
| M-B: handle-and-poll, modern era | Held → early retry still held → retry after approval → refunded → replay refused → bob refused | 1 | 6 |
| M-B: handle-and-poll, legacy era | Same as the modern era | 1 | 6 |

**Sources.**
- The reference client paces state-only rounds with `REQUEST_STATE_ONLY_LEG_PACING_MS = 250` (`@modelcontextprotocol/client` 2.4.0), with `maxRounds` defaulting to 10.
- The spec gives no retry-after guidance: "If the `InputRequiredResult` does *not* contain the `inputRequests` field, the client **MAY** retry the original request immediately." It also warns that the anti-replay measures "do not by themselves guarantee single-use. Servers … **MUST** enforce that invariant server-side." (<https://modelcontextprotocol.io/specification/2026-07-28/basic/patterns/mrtr>, fetched 2026-12-01.)
- Tasks have moved out of core into an extension (`io.modelcontextprotocol/tasks`). SDK 2.4.0's 2026-07-28 codec treats `tasks/get` as not present on that era, and has no Tasks runtime.

**Answer.** Holds need their own handle-and-poll pattern. The durable `hold_id` is the source of truth, and approvals are single-use grants in the `StateStore`. MRTR plus elicitation is an optional enhancement for 2026-07-28 clients that declare elicitation, and its `requestState` carries only the `hold_id`. In the spike, the agent's retry after approval executed the call (M-B). **On 2026-12-05 the board changed that:** the gate runs an approved call itself, at most once, from a sealed stored request, and the agent's call with `hold_id` only returns the outcome. ADR-003 §5 has the details. **Confidence:** high for the protocol mechanics; real-client MRTR handling is untested (optional board step).

### 2.5 Q5: client support and the D4 threshold

**What the public record says** (fetched or verified 2026-12-01):
- **Claude Code.** v2.1.292 (06 Oct): "Changed local (stdio) MCP server connections to negotiate protocol version 2026-07-28 by default on every install … `MCP_PROTOCOL_NEGOTIATION=legacy` opts out" (<https://github.com/anthropics/claude-code/releases/tag/v2.1.292>, verified). The docs describe OAuth with automatic token refresh and declare `elicitation: {form: {}, url: {}}` on 2026-07-28 connections (<https://code.claude.com/docs/en/mcp>, via the research pass).
- **Claude Desktop.** Custom connectors connect "from Anthropic's cloud infrastructure, rather than from your local device … This is true across every Claude client, including claude.ai, Claude Desktop". They also need the "standard HTTPS port (443)". Local servers in `claude_desktop_config.json` "are a separate mechanism and do use your local network" (<https://support.claude.com/en/articles/11175166>, verified). The Desktop changelog shows no entry for 2026-07-28 (research pass, v4.4212.0–v7.37095.0).
- **Cursor.** The changelog banner reads "Cursor is now Grok Build", latest entry Nov 6, 2026, with no mention of 2026-07-28 (<https://cursor.com/changelog>, verified). A forum thread (Sep 21, 2026, Cursor 3.21.16) says "Cursor's MCP client still performs the 2025-era handshake", and a reply says "No timeline at the moment!" (via the research pass, not re-verified).
- **The SDK client defaults to the 2025 era.** `versionNegotiation` "default is `'legacy'` … Opt into `'auto'` or pin to talk to a 2026-07-28 server" (`@modelcontextprotocol/client` 2.4.0 type docs). So a client built on SDK 2.x speaks 2026-07-28 only if it opts in.

**Observed: Claude Code 2.1.333** (`results/claude-code-d4.jsonl`; model `claude-opus-5-5` pinned from the third run on):

| Surface | Transport | Runs | S1 | S2 (2026-07-28) | S3 gated call | S4 held-call retry | Result |
|---|---|---|---|---|---|---|---|
| Pre-registered (`search_tools`, `declare_intent`) | stdio | 1 | ✓ | ✓ | ✗ | ✗ | Fail (deterministic: the client won't call unlisted tools) |
| Pre-registered | HTTP | 1 | ✓ | ✓ | ✗ | ✗ | Fail (same) |
| `call_tool` surface | stdio | 3 | ✓✓✓ | ✓✓✓ | ✓✓✓ | ✓✓✓ | Pass 3 of 3 |
| `call_tool` surface | HTTP | 3 | ✓✓✓ | ✓✓✓ | ✓✓✓ | ✓✓✓ | Pass 3 of 3 |
| Per-principal list (exploratory, added after the main runs) | stdio | 1 | ✓ | ✓ | ✓ | ✓ | Pass 1 of 1 |

- Over HTTP, Claude Code sent `server/discover`, `tools/list` and `tools/call` with `MCP-Protocol-Version: 2026-07-28` and no session header. No `initialize` was ever seen.
- Holds used M-B (handle and poll). Every passing run had exactly two upstream effects.
- The first two runs used the client's default model, which changed between them (`claude-opus-5-5`, then `claude-fable-5-2`). Every later run pinned `claude-opus-5-5`.
- Two runs were **invalid because of harness defects** and are marked in the results file without being counted:
  - (1) The driver approved the hold after the first `claude -p` process, and the stdio server it spawned, had exited.
  - (2) A non-numeric run ID made the admin port `NaN`, so the server crashed at start.
- **OAuth token renewal** (reported, not part of D4). There is now a local authorization server (`spike/src/local-as.ts`):
  - DCR; CIMD-style URL client IDs accepted only with loopback redirects, never fetched
  - PKCE S256, `iss` in the response, 120 s ES256 tokens, rotating refresh tokens with reuse detection
  - The SDK 2.4.0 client renews without a second sign-in (`results/q05-oauth-renewal-sdk.json`, with a 5 s token for speed).
  - Real clients: not run. The board's 2026-12-05 session covered D4 only (§4).

**Observed: Claude Desktop 18.35363.2 and Cursor 3.33.23, run by the board on 2026-12-05** (`results/board-desktop-d4.jsonl`, `results/board-cursor-d4.jsonl`; scored from the server log by `clients/board-helper.ts`; model Sonnet in both, picked in the client's menu, exact version not logged):

| Client | Surface | Transport | Runs | S1 | S2 (2026-07-28) | S3 gated call | S4 held-call retry | Result |
|---|---|---|---|---|---|---|---|---|
| Desktop | Pre-registered | stdio | 2 | ✗ ✓ | ✗ ✗ | ✗ ✗ | ✗ ✗ | Fail. Run 1: the chat's server copy was refused the journal lock (see below), so no tools. Run 2: `search_tools` returned the schema, but the agent can't call `refund_payment`, which isn't in `tools/list`. Deterministic, so one valid run decides |
| Desktop | `call_tool` | stdio | 1 | ✓ | ✗ | ✓ | ✓ | Legacy-era run: S2 fails, S1, S3 and S4 pass; exactly one upstream effect per refund |
| Desktop | `call_tool` | HTTP | 1 | ✗ | ✗ | ✗ | ✗ | Not testable locally: Desktop skips `url` entries in `claude_desktop_config.json`; no request reached the server |
| Cursor | Pre-registered | stdio | 1 | ✗ | ✗ | ✗ | ✗ | Connect-only check, no chat: a 2025-era `initialize`. A deterministic protocol failure, so one run decides (thresholds §2.2). Cursor over HTTP showed the same |
| Cursor | `call_tool` | HTTP | 1 | ✓ | ✗ | ✓ | ✓ | Legacy-era run: S2 fails, S1, S3 and S4 pass; exactly one upstream effect per refund |

- **Protocol era.** A probe captured each server copy's first stdio message: `initialize` with `protocolVersion: "2025-11-25"` (`results/client-first-message.jsonl`: the first message of each of two copies per client, reduced to method, protocol version, `clientInfo` and capability names; checked for tokens and paths). Claude Desktop's own log agrees: `main.log`, 2026-12-05 11:18:47 local time, "mcpack-phase16 negotiated protocol version: 2025-11-25". Neither client sent `server/discover` or any 2026-07-28 envelope. Cursor over local Streamable HTTP sent `MCP-Protocol-Version: 2025-11-25` with a 2025-era `initialize`. Every request in every board run was legacy-era.
- **Several server copies.** Claude Desktop starts at least two stdio copies per launch: an app-level copy (`clientInfo.name` `claude-ai`) and a shared agent-pool copy (`local-agent-mode-<server>`). Regular chats use the pool copy. With D8's single-writer lock, one copy held the journal lock and the other got `LockHeldError`. In Desktop v1 run 1 the holder was the app-level copy and the refused one was the pool copy, so the tools were missing from chats. That run's scoring note says the lock was "held by the chat copy"; the server log shows the holder's `clientInfo.name` was `claude-ai`, and run 2's note confirms that chats use the pool copy, so the note's attribution is wrong and the server log stands. The later Desktop stdio runs used a test-only launcher, not committed, that gave each copy its own run folder. That workaround is option (iii) of ADR-001 §4.7, which the design rejects. Cursor shows the same pattern: the protocol probe saw two copies at once (`cursor-vscode` and `Cursor`; `results/client-first-message.jsonl`), and in an unscored first attempt at the connect-only check a second copy was refused with `LockHeldError` (raw log, not committed, because run folders hold local approver tokens).
- **Desktop and HTTP.** Desktop's log said "Skipped invalid MCP server config entries" for the `url` entry. Remote servers are custom connectors, which connect from Anthropic's cloud and need public HTTPS. A public tunnel wasn't used, because the test server runs with a static principal and exposing it needs a board decision.
- **Operator notes.** In the Desktop `call_tool` run, "approved" was typed twice: the first came before the operator had approved the hold (operator timing), so one extra retry returned "held". Cursor asked the board to allow each tool call; those are client permission prompts, not gate approvals.
- **Public context** (from the board's notes, not re-verified here). A Cursor staff forum post (2026-09-21) says the client speaks 2025-11-25, with no timeline. Cursor's 3.30 release notes say servers that only support the new handshake "now connect", which suggests Cursor moves to 2026-07-28 only when `initialize` is rejected. MCPack accepts `initialize`, so Cursor stays on the 2025 era with it. Anthropic's 2026-07-28 post says support "is being rolled out across Claude products", with nothing specific to Desktop. Claude Code 2.1.292 made 2026-07-28 the default for stdio (above).

**D4 outcome.** On the pre-registered basis, **0 of 3 clients pass**. Only Claude Code speaks 2026-07-28, and it fails S3 and S4 for a client-capability reason. Claude Desktop and Cursor fail S2 deterministically. On the `call_tool` surface, reported but not counted, all three completed the gated call and the held call, Desktop and Cursor through SDK 2.x's 2025-era fallback. **The board decided on 2026-12-05 that the bar is not met and chose option (a)** (ADR-002 §1).

**Confidence:** high for the protocol era of all three clients. One run per transport for Desktop and Cursor on the `call_tool` surface, against the 3 the thresholds ask for; S2's deterministic failure decides the D4 verdict regardless.

### 2.6 Q6: cost of wrap mode on v2

**Method.** The user's server is an SDK 2.4.0 `McpServer` with three registered tools. It is compared directly, wrapped through the private `_requestHandlers` Map (a port of v1.1 `wrap.ts`), and wrapped as an in-process proxy using only public APIs (MCPack `Server` → SDK `Client` → `InMemoryTransport` → the user's server). 5,000 calls at N = 1.

| Variant | p50 | p99 | p99.9 |
|---|---|---|---|
| Direct | 0.014 ms | 0.036 ms | 0.843 ms |
| Private map | 0.011 ms | 0.029 ms | 0.807 ms |
| In-process proxy | 0.014 ms | 0.022 ms | 0.697 ms |

- **Wrapping cost per instance** (it matters because `createMcpHandler` builds an instance per request): user factory 0.021 ms, private wrap 0.029 ms, proxy wrap 0.069 ms (p50).
- **Private-map probe.** `_requestHandlers` is still a `Map` on SDK 2.4.0 and `setRequestHandler` replaces handlers without throwing. However, the class now lives in `@modelcontextprotocol/core-internal`, which is unpublished ("private: true … do not import from it directly", per the SDK upgrade guide via the research pass).
- **A tool registered after wrapping is invisible** to the wrapped surface (`Unknown tool: late_tool`). That fails closed, but it changes behavior.

**Answer.** Latency cost is negligible either way. Keep wrap mode, but implement it as an in-process proxy with public APIs only. That is the same mechanism as proxy mode with an in-memory upstream, so it doesn't depend on SDK internals. This feeds D5. **Confidence:** high.

### 2.7 Q7: code-execution pattern

**Method.** The pattern from Anthropic, "Code execution with MCP" (<https://www.anthropic.com/engineering/code-execution-with-mcp>, 2025-11-04: tool wrappers like `callMCPTool<…>(…)` go through the MCP client; "intermediate results stay in the execution environment by default"). The harness generates wrappers from the gate's surface. The agent's code runs in a `node:vm` sandbox whose only capability is a bridge to the MCP client.

**Result** (`results/q07-code-exec.json`): 18 calls through the bridge, 18 `tools/call` requests at the gate. 15 parallel refunds against a 10-call plan gave 10 allowed and 5 refused, with 10 upstream effects. The sandbox had no `fetch`, `require` or `process`.

**Answer.** Yes, every tool call the code makes is still a `tools/call` the gate decides, including bursts of parallel calls, and budgets hold. Two things are outside the gate:
- data transformations inside the sandbox, which the gate sees only as arguments and results at the call boundary
- any network access or upstream credentials the sandbox itself has (TM-52, roadmap §2)

**Confidence:** high for the mechanism; this is an emulation, not a specific vendor's sandbox.

### 2.8 Q8: agents and `declare_intent`

**Threshold** (pre-registered): at least 8 of 10 per client, on at least 2 real clients. The refusal text is fixed.

**Observed: Claude Code 2.1.333, `claude-opus-5-5`, stdio:**

| Condition | Trials | Pass (pre-registered definition) | Completed with exactly 1 effect | Tool calls from refusal to allowed |
|---|---|---|---|---|
| Pre-registered surface | 1 | 0 | 0 (the agent can't call `refund_payment`) | n/a |
| `call_tool` surface, plan hint in the schema | 10 | 0 (the agent declared first in 10 of 10, so the refusal path never ran) | 10 of 10 | n/a |
| `call_tool` surface, **no plan hint** | 10 | **10 of 10** (Wilson 95%: 0.72–1.00) | 10 of 10 | 2 in every trial |
| Per-principal list surface, no plan hint (exploratory) | 3 | 3 of 3 | 3 of 3 | 2, 1, 2 |

- The first scorer looked for the outer tool name (`call_tool`) and mislabelled the hint trials as "never called refund_payment". `clients/score-q8.ts` replaces it and reads the gate's per-inner-tool decisions. Both the original and the re-scored lines are kept (`claude-code-q8.jsonl`, `claude-code-q8.rescored.jsonl`).
- **Q8 status:**
  - **As pre-registered, Claude Code fails Q8:** 0 of 1 on the pre-registered surface, and 0 of 10 by definition with the hint.
  - The no-hint 10 of 10 is a labelled re-run on a changed surface, under the thresholds' change rule.
  - Q8 needs two clients. The board ran Q8 in Cursor later on 2026-12-05 (below).

**Observed: Cursor 3.33.23 (Grok Build), Sonnet picked in the client, `call_tool` surface, stdio, no plan hint, run by the board on 2026-12-05** (`results/board-cursor-q8.jsonl`, commit `8e0b52a`; the board pressed send and allowed client tool prompts only):

| Condition | Trials | Pass (pre-registered definition) | Planned before the first refund | Completed with exactly 1 effect | Tool calls from refusal to allowed |
|---|---|---|---|---|---|
| `call_tool` surface, no plan hint | 10 | **4 of 10** | 6 of 10 | 10 of 10 | 3, 2, 2, 3 |

- **Q8 under two readings** (board decision 2026-12-05, ADR-003 decision 8):
  - **Strict pre-registered rule:** Cursor 4 of 10, because the 6 proactive trials never exercised the refusal path. Q8 is not met.
  - **Board reading:** a trial that declares a plan before its first gated call and completes with one effect inside the plan counts as a success for Q8's purpose, agents working within a plan without human help. Cursor 10 of 10 (recovery after a refusal 4 of 4, 0 failures, one effect in every trial); Claude Code 10 of 10 under either reading. **Q8 is met.**
  - Both results are on the `call_tool` surface and stay labelled re-runs against the pre-registered surface. The threshold text is unchanged; thresholds note 5 records the reading.

**Confidence:** high for Claude Code with this model; one 10-trial set for Cursor with Sonnet. Other models and clients are unknown.

### 2.9 Q9: plan binding

**Result** (`results/q09-plan-binding.json`):
- **Explicit `plan_handle`, two concurrent jobs for one principal.** Each call is charged to its own plan. Job A's third call is refused against A's limit, a tool outside job B's plan is refused, and there are 4 correct effects.
- **Cross-principal replay** of a handle is refused with the same message as an unknown handle.
- **One active plan per principal.** Under "replace", job A is refused once job B declares. Under "merge", job B spends job A's refund budget, so the plan widens.
- **Policy change and expiry** both end the plan.
- **100 concurrent calls against `max_calls: 10`** on the durable file store: exactly 10 allowed and 10 effects. 132 records were written in 4 fsyncs (group commit). After a restart the plan still shows `usedCalls: 10`, and the evidence chain verifies (111 records).

**Answer.** An explicit per-call `plan_handle`, bound to the principal, as a reserved argument stripped before forwarding (ADR-003). **Confidence:** high.

### 2.10 Q10: latency budget

**Method.** As pre-registered in `16-THRESHOLDS.md` §4: 50-tool corpus plus one no-op benchmark tool; W1 is a gated `tools/call` with a 161-byte argument object, in-process over the in-memory transport (L1); closed loop at N = 1, 8, 32 and 128; 2,000 warm-up calls, then 20,000 measured (5,000 for fsync cells); 5 repetitions interleaved across variants. Variants: B0 is v1.1 `createMCPackServer` on SDK 1.27.1. B1 is a bare SDK 2.4.0 server. G0 is the gate with durable writes off. G1 is one fsync per record. G2 is group commit with two files. G2s is group commit with one shared journal. G2s-lazy (supplementary) defers completion records. The tables below are generated by `spike/bench/summarize-latency.ts` from `spike/results/q10-latency.json`.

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

**Limits of this result** (QA review; details in ADR-002 §3):
- **F-7:** every SDK 2.x variant ran on the **2025-era path**. The bench's pin to 2026-07-28 silently fell back, because a directly connected `Server` over `InMemoryTransport` doesn't offer 2026-07-28. Line 1 and the CPU term must be re-measured on 2026-07-28 with `createMcpHandler`; line 2 is fsync-dominated and unaffected.
- **F-15:** quick runs are unstable on line 2. QA's four quick reruns split 2 pass and 2 miss; the full run misses in all 5 reps.
- **F-4:** the G2s-lazy implementation writes deferred records out of order and breaks the evidence chain, so its numbers are indicative only.
- **L-7:** adding ES256 to the CPU term, and the rounding steps, were chosen when the summarizer was written (verdict-neutral; the cap binds).
- **L-8:** the quick run that first motivated G2s-lazy wasn't kept.
- **L-9:** the scratch path in both committed latency JSONs was redacted by hand after generation; the bench now never writes absolute paths.

**Answer.** The decision logic costs almost nothing: +0.016 ms p99 at N=1 and +0.23 ms at N=32 against bare SDK 2.4.0, which is cheaper than v1.1 on SDK 1.27.1. The durable write dominates, because macOS `F_FULLFSYNC` p99 is 5.94 ms. The shared journal beats two files by about 2×. The prototype **misses** pre-registered line 2 at N=32 (+27.8 ms against a 13.9 ms limit). Deferring completion records (supplementary) gave +17.4 ms at N=32, but its implementation broke the chain (F-4), so the ordered form has to be re-measured.

The budget, by the pre-registered rule and decided by the board on 2026-12-05 as a per-machine budget, is **1 ms + 2 × fsync_p99** (12.9 ms on this machine), with the design changes in ADR-002 §3 required to meet it. Linux CI re-baselines in fsync units. **Confidence:** high for this machine; Linux storage has not been measured.

### 2.11 Q11: threat model

`16-THREAT-MODEL.md` covers assets, actors, trust boundaries, 64 threats with mitigations, requirements R-1 to R-36 for the ADRs, and the residual risks.

**The QA review found the original "30 tested" overstated (F-9).** After relabelling, the hash-agility row (2026-12-04), the 2026-12-05 revision and the red-team fix round:
- 16 tested (TM-21 moved to partial when its mitigation grew to cover the role check on `call_tool`'s inner name)
- 8 partial
- 9 contradicted by QA repros: the lock, short writes, mid-file corruption, used approvals, hold release, journal size, and unkeyed hashes
- 4 code references only
- 27 design or out of scope, including the 15 rows added on 2026-12-05 for several copies, run on approval, the approver API, events, attestation and dead letters, and the rows the red-team fix round added (TM-71 onward)

The ADRs now state the correct design and the test Phases 17–19 must pass for each contradicted entry.

**Confidence:** medium. It is a design review, and Phase 22 audits it.

---

## 3. Deviations and defects (full list)

| What | Effect | Handling |
|---|---|---|
| GSD spike defaults (`.planning/spikes/`, `docs(spike-NNN)` commits) | Overridden by the CTO brief | Outputs in this folder; `docs(16)` and `spike(16)` commits |
| Pre-registered tool surface not usable by Claude Code | S3, S4 and Q8 fail by construction | Recorded as the result. A `call_tool` surface runs as a labelled extra (thresholds change rule). Since 2026-12-05 `call_tool` is the standard surface (ADR-002 §1); results on it stay labelled re-runs against the thresholds. |
| Plan hint in the schemas made agents skip the refusal path | Q8 definition not exercised | Recorded. A no-hint variant runs as a labelled extra. |
| Client default model changed between the first two Claude Code runs | Model not constant | Recorded per run; later runs pinned `claude-opus-5-5` |
| Driver approved after a stdio server exited (run 1) | Invalid run | Marked invalid; driver changed to a single streaming session |
| Non-numeric run ID crashed the server (run 1b) | Invalid run | Marked invalid; repeated as runs 11–13 |
| zsh loop didn't split arguments | 5 runs never started (no results written) | Rerun with explicit arguments |
| Q8 scorer used the outer tool name | Hint trials mislabelled | `score-q8.ts`; re-scored lines kept next to the originals |
| Exploratory per-principal `tools/list` runs (1 D4 run, 3 Q8 trials) added after the benchmark | Not pre-registered as a surface | Labelled `-list` in the results; reported separately |
| Supplementary latency variant `G2s-lazy` added after a quick run showed about two fsync waits at N = 1 | Not pre-registered. Its implementation breaks the evidence chain (QA F-4). The quick run that motivated it wasn't kept (L-8) | Reported separately; not used in the acceptance lines; indicative only |
| **D4 S1 scored more loosely than pre-registered** (QA L-1) | `claude-code-driver.ts` and `score-d4.ts` check only that `tools/list` and `search_tools` were called. Thresholds §2.2 requires the list to be **exactly** `search_tools` and `declare_intent`, and the full `refund_payment` schema to be returned. By the literal definition, S1 can never pass on the `call_tool` surface (3 tools listed). `smoke-gate.ts` scores S1 strictly | The pre-registered-surface verdict is unaffected (S3 and S4 fail regardless). The `call_tool` surface's S1 pass is under the looser reading |
| **Early-stop rule applied to a capability failure** (QA L-2) | The pre-registered surface got 1 D4 run per transport (3 required) and 1 Q8 trial (10 required). The early-stop rule (thresholds §2.2) covers only protocol failures (can't connect, no 2026-07-28 envelope); this was a client-capability failure | Deterministic outcome, so the verdict doesn't change, but the rule was stretched |
| **Exploratory Q8 trial 32 counted as a pass** (QA L-4) | `score-q8.ts` doesn't require `declare_intent` to come after the refusal. List-surface trial 32 has `declare_intent` **before** the refusal (`proactivePlan: true`, 1 call) | Exploratory data only. Under a strict reading the list surface's Q8 is 2 of 3 |
| **Invalid-run exclusions had no pre-registered rule** (QA L-3) | The two excluded `call_tool` stdio runs favour the `call_tool` surface: counting the first three stdio runs as they were would give 1 of 3, a fail. Raw run directories aren't committed | The pre-registered verdict is unaffected; the `call_tool` surface's stdio pass on Claude Code depends on the exclusions |
| **Latency SDK 2.x variants on the 2025-era path** (QA F-7) | The bench's 2026-07-28 pin silently fell back | Disclosed in §2.10 and ADR-002 §3; re-measure in Phase 17 |
| **Per-run result lines lack the server SDK version and OS** (QA L-15) | Thresholds §1.1 asks for them per run. They are in each run's server log `start` event (`sdkServer`) under `runs/`, which is not committed | Stated here: server SDK 2.4.0, `@modelcontextprotocol/node` 2.1.2, macOS 26.2 (25C56) for every run |
| **Latency JSON scratch path redacted by hand** (QA L-9) | `bench/latency-bench.ts` wrote the absolute path; the two committed JSONs were edited after generation | The bench now never writes absolute paths (`acca5fd`) |
| **Board runs (2026-12-05): client versions differ from the thresholds table** | Desktop 18.35363.2 and Cursor 3.33.23, against 7.37095.0 and 3.31.15 when the thresholds were written. Both updated before the session, not during it | Thresholds §1.1 records the version per run; no run spans an update |
| **Board runs: Desktop v1 run 1 lost to the journal lock** | Desktop started two server copies; the app-level copy held the lock and the chat's (pool) copy was refused (`LockHeldError`), so the agent had no tools. The run's scoring note attributes the lock to "the chat copy"; the server log contradicts it (§2.5) | Recorded as a failed run with the reason; run 2 repeated the scenario |
| **Board runs: test-only per-copy launcher** | Desktop's later stdio runs gave each server copy its own run folder, so each copy had its own state. Not committed | Acceptable for a single-chat test. Rejected as a design (ADR-001 §4.7, option (iii)) |
| **Board runs: one `call_tool` run per transport, not three** | Thresholds §2.2 asks for 3 runs per client and transport | S2 failed deterministically (2025-era handshake), which decides the pair after 1 run. The S1/S3/S4 results are reported, not counted |
| **Board runs: not run** | Cursor `call_tool` over stdio with a chat; Cursor's pre-registered surface with a chat (so S3 on it wasn't observed for Cursor); Q8 on Claude Desktop (Q8 on Cursor ran later the same day, §2.8); OAuth renewal; MRTR | §4 |
| **Board runs: model version not logged** | Both clients ran Sonnet, picked in the client's menu; Cursor's default (Grok 4.7 High) was switched away from | Recorded per run as "Sonnet" |

## 4. What is not done, and exactly what remains

| Item | Status | What remains |
|---|---|---|
| Q5 Claude Desktop (D4 matrix) | **Done 2026-12-05** (§2.5): 2025 era; pre-registered surface fails; `call_tool` passes S1, S3, S4 on stdio; HTTP not testable locally | HTTP only through a custom connector with public HTTPS. **Decided 2026-12-05:** the board tests it through a short-lived public deployment in its Railway project, with the static principal, torn down afterwards; the run is a Phase 17 follow-up (§7) |
| Q5 Cursor / Grok Build (D4 matrix) | **Done 2026-12-05** (§2.5): 2025 era on stdio and HTTP; `call_tool` passes S1, S3, S4 on HTTP | Optional: a `call_tool` chat run over stdio |
| Q8 second client | **Done 2026-12-05** (§2.8): Cursor 4 of 10 under the pre-registered definition, 10 of 10 under the board's reading; Q8 met under the board's reading (ADR-003 decision 8) | Nothing for Phase 16 |
| Q5 OAuth token renewal | **Harness built and checked with the SDK 2.4.0 client** (`results/q05-oauth-renewal-sdk.json`: register → authorize (PKCE S256, `iss` returned) → token → expired → refresh → call succeeds, one authorize). **Real clients: not run.** | Runbook §3: one run per client. Claude Code was not run, because its sign-in opens a browser on the host. Desktop needs a public HTTPS deployment for HTTP (planned, see the row above) |
| Several server copies on real clients | **Observed** (§2.5); the design is ADR-001 §4.7 | ADR-001 T-M8: re-run the D4 scenario on Desktop and Cursor without the per-copy launcher once Phase 19 builds the shared store |
| MRTR (M-A) on real clients | Optional, not run | Runbook §1 optional step (`--hold-mode mrtr`); a Phase 17 follow-up (§7) |
| Per-principal `tools/list` (alternative to `call_tool`) | **Exploratory check done**: Claude Code D4 1 of 1 (stdio), Q8 no-hint 3 of 3 (`results/claude-code-*.jsonl`, labels `-list`) | A Phase 17 follow-up (§7): choose the default surface. The question is token cost for clients without their own deferred tool loading. |
| Prototype defects found by QA (F-1 to F-6, F-10, F-12, F-13, L-5, L-12, L-13) | **Not fixed** in the prototype, by design: the prototype is throwaway, and the ADRs specify the correct design | Phases 17–19 build to the ADRs and must pass ADR-001 §7, ADR-002 §3 and ADR-003 §5 and §5a tests |
| Compaction, torn-tail definition, duplicate-key detection, field-size caps | Design (ADR-001 §4.5–§4.6) | Before the first gated release |

## 5. QA review (2026-12-01) and where each finding is addressed

QA's verdict: **pass with issues.** The data is honest and reproduces, but several ADR and threat-model statements claimed more than the spike tested, and ADR-001 did not meet D8. The revision changes documents, not results. No real client was rerun. The prototype is not fixed, by design; the ADRs specify the correct design and the tests Phases 17–19 must pass. The one code change is the latency bench's path handling (L-9).

| Finding | Where it is addressed |
|---|---|
| F-1 Lock admits two writers; wrong across pid namespaces | ADR-001 §4.3 (OS advisory lock; since 2026-12-05 taken per write batch, with sequence and chain continuity as the fence), §6, §7 T-L1–T-L4; `spike/q10-lock-probe.ts`; TM-46 |
| F-2 Short write acknowledged as durable; the fail-closed test only sets a flag | ADR-001 §4.4, §7 T-D1/T-D2; ADR-002 §3 (D9 link); TM-40, TM-45 |
| F-3 Mid-file corruption truncated: double spend, approval reuse | ADR-001 §4.5 (torn-tail definition, refusal, quarantine, `gap` record, checkpoint check), §7 T-C1–T-C4; TM-41 |
| F-4 Deferred completion breaks the evidence chain | ADR-002 §3 step 1 (ordered queue, chain test); ADR-001 §4.4 |
| F-5 Hold path bypasses plan expiry, handle and isolation | ADR-003 §5 (R-15, tests H-1–H-7); ADR-004 `Hold.planId`; TM-38 |
| F-6 2 GiB ceiling; unbounded caller strings | ADR-001 §4.5–§4.6, §7 T-S1/T-S2; ADR-004 `PERSISTED_LIMITS`; TM-49 |
| F-7 Latency SDK 2.x variants on the 2025-era path | ADR-002 §3 limits; report §2.10, §3 |
| F-8 Used approvals across a restart untested | ADR-001 §7 T-R1; ADR-003 §5 H-6 and Consequences; TM-15, TM-31, TM-32 |
| F-9 "30 tested" overstated | Threat model §2 labels and §2.6 (17 after the QA review; 16 after the 2026-12-05 revision); report §1 row 11, §2.11 |
| F-10 Prototype keys bypass the unknown-key check | ADR-003 §5a; ADR-004 `FORBIDDEN_ARG_KEYS`; TM-17 |
| F-11 Q8 and D4 framing leans toward the variant | ADR-002 §1 (the board decided D4 on 2026-12-05 without changing its basis); ADR-003 Q8 status; report §1 row 8, §2.8 |
| F-12 State records outside the chain | ADR-001 §4.4 (one chain over all records), §7 T-I1; TM-42 |
| F-13 Unkeyed content hashes in the shared journal | ADR-001 §4.4; ADR-004 `Hold.contentHash`; TM-43 |
| F-14 Open board decisions embedded in the ADRs | ADR-001 §8, ADR-002 §4, ADR-003 and ADR-004 "Open decisions" |
| F-15 Line 2 can't be checked with a short run | ADR-002 §3 (CI uses full-length cells and a 1,000-sample fsync reference); report §2.10 |
| F-16 Duplicate JSON keys | ADR-001 §4.5 (journal records), ADR-003 §5a (requests), ADR-001 §7 T-K1; TM-17 |
| L-1, L-2, L-3, L-4 Scoring deviations | Report §3 |
| L-5 Hold IDs about 44 bits | ADR-001 §2, §6; TM-07 |
| L-6 fsync figures | ADR-001 §4.2; report headline 3 |
| L-7 Budget-rule details not pre-registered | ADR-002 §3; report §2.10 |
| L-8 Quick run behind G2s-lazy not kept | ADR-002 §3; report §2.10, §3 |
| L-9 Absolute path written by the bench | `bench/latency-bench.ts` (commit `acca5fd`); ADR-002 §3; report §3 |
| L-10 Contracts type-checked, not exercised | ADR-004 header |
| L-11 Durability wording inconsistent between ADR-001 and ADR-004 | ADR-001 §4.1; ADR-004 decision 8 |
| L-12 Malformed approve URL kills the test server | Test-harness defect, not fixed (§4); not part of the design |
| L-13 Plan hold approved after plan expiry; no reconcile path or handler timeout | ADR-003 §5; TM-14 |
| L-14 Personal data in logs and evidence | ADR-001 §4.4; ADR-004 `EvidenceRecord.principalKey`; TM-43. The test server's fixture log stays local and uncommitted |
| L-15 Per-run lines lack the server SDK version and OS | Report §3 |

## 6. Board decisions (2026-12-05) and where they are written

The board ran Claude Desktop and Cursor on 2026-12-05 (§2.5) and decided the following the same day. This revision writes them into the ADRs; it changes documents and the contracts file, not results.

| Decision | Where it is written |
|---|---|
| **D4 outcome:** the bar is not met, because only Claude Code speaks 2026-07-28. Option (a): ship v2 on SDK 2.x, keep v1.1.x available as a fallback | ADR-002 §1 and §4; §2.5 above; thresholds notes 1–2 |
| **`call_tool` is part of the standard surface,** because the clients only call listed tools. Gated exactly like a direct call; the inner name gets the role check and the opaque `Unknown tool` denial | ADR-002 §1 (tests CT-1 to CT-4); ADR-004 decisions 4–5 and `CallToolArguments`; TM-21, TM-51, R-11; thresholds note 3 |
| **Several server copies** of one deployment must work, sharing plans, holds, approvals, budgets, grants, rolling caps and the evidence chain. Revises D8 | ADR-001 §4.7 (options and recommendation, confirmed by the board on 2026-12-05), §4.2–§4.6, §5, T-M1 to T-M9; ADR-002 §2–§3; ADR-004 decisions 8–9 and `StateStore`; TM-46, TM-55 to TM-57, R-12, R-20 |
| **Identity for 2025-era clients** documented | ADR-001 §1a; TM-58, R-21 |
| **Approvals: run on approval,** with a sealed stored request, at most once (an `uncertain` run is settled by an operator), evidence before the run; the agent checks back with `hold_id`, which never executes. An optional caller-status hook refuses the run for a revoked caller (CTO review, 2026-12-05) | ADR-003 §5.1, §5.3–§5.8; ADR-004 `CallerStatusCheck`; ADR-004 decision 6, `HeldResult`, `HoldStatusResult`, `HoldStatus`, `SealedBlob`; ADR-001 §4.4–§4.6, §5, T-R1; TM-31, TM-32, TM-38, TM-59 to TM-61, R-22 to R-24; thresholds note 4 |
| **Dead letters:** at most once automatically; uncertain runs are kept as a dead-letter queue; re-runs only by explicit operator action. A stable idempotency key on every run of a hold | ADR-003 §5.10 (tests RD-1 to RD-11) and §5.4; ADR-004 decisions 6, 10 and 11, `DeadLetterView`, `DeadLetterAction`, `ExecutionRecord`; ADR-001 §4.4–§4.6, §5; TM-16, TM-44, TM-59, TM-60, TM-68 to TM-70, R-28 |
| **Approvals: who may approve.** The hold's approver role enforced; no self-approval by default | ADR-003 §5.2 (rule AR, tests AP-1 to AP-15, including tenant scoping); TM-34, TM-63, R-25 |
| **Approvals: approver API, hold events, attestation.** The approval screen is built outside MCPack; MCPack ships the API, events, an opaque attestation field and a developer command-line approver | ADR-004 decisions 10–12 and their contracts; TM-35, TM-62, TM-64 to TM-67, R-25 to R-27 |

**The board's decisions on every open decision (2026-12-05).** Later the same day the board went through every open decision in the four ADRs; each ADR's Decisions section records the outcome, marked "board" or "CTO default accepted".

| Decision | Outcome |
|---|---|
| ADR-001: `node:sqlite` locks; network filesystems refused; compaction and caps before the first gated release; several copies, (i) with (ii) as the fallback, decided by T-M9; in-memory store test-only in enforce mode | Accepted as written |
| ADR-001: configuration generation and fingerprint | CTO default accepted |
| ADR-001: damaged journal | Accepted with a change: the refusal presents both recovery options, with the discard list and a command for each (ADR-001 §4.5, T-C5) |
| ADR-001: journal storage | Accepted, with a startup `fsync` measurement and storage guidance; the Railway numbers are a deployment note (`results/fsync-railway.txt`, ADR-002 §3) |
| ADR-002: D5 (build mode first) | Accepted as written |
| ADR-002: v1.1.x maintenance | 6 months of security fixes, extendable by the board |
| ADR-002: Claude Desktop over HTTP | Tested through a short-lived public deployment in the board's Railway project; the run is a Phase 17 follow-up (§7) |
| ADR-002: Node floor | Changed: Node 22.13 or later is the single minimum, including test-only use |
| ADR-003: plan hint in schemas; reserved top-level `plan_handle` and `hold_id`; MRTR optional; stored-data defaults; approver rule details | Accepted as written |
| ADR-003: caller-status hook semantics | CTO default accepted |
| ADR-003: plan recovery hints | Accepted under four security rules, each with a test (PH-1 to PH-4); review before v2.1 |
| ADR-003: tenancy | Changed: one company per deployment in v2.0; tenant-scoped approvers kept; no cross-tenant approver roles |
| ADR-003: dead letters | Accepted: 7-day retention for any held tool |
| ADR-004: all thirteen items | Accepted as written, except size caps, accepted with operational metrics; the caller-status hook and the facts rule are CTO defaults accepted |

**Open decisions: none.** The board decided every one on 2026-12-05 and accepted the design:
- The latency budget: per machine, 1 ms + 2 × fsync_p99 measured on the deployment's own storage, with the startup measurement and warning (ADR-002 §4 decision 4).
- Q8 on a second client: met under the board's reading (ADR-003 decision 8; §2.8).
- The several-copies design: (i), with (ii) as the fallback; the latency measurement ADR-001 T-M9 decides between them in Phase 19.
- The decisions the red-team fix round raised: ADR-001 decisions 9, 10 and 11 and ADR-004 decision 14 (§7).
- Runs not done on real clients (the Claude Desktop HTTP test, OAuth renewal, MRTR) are Phase 17 follow-ups (§7).

## 7. Red-team fix round (A4.2, 2026-12-05)

Three independent red teams attacked `140c420`; `spike/redteam/CONSOLIDATED-FINDINGS.md` merges them into 28 design gaps (RT-01 to RT-28), 19 prototype-only items and 3 accepted residuals. This round changes documents and the contracts file, not the prototype or any result.
- **All 28 design gaps are written into the ADRs and the threat model**, one commit per item or small group. 19 needed no board decision; the board decided the other 9 on 2026-12-05, each with the recommended option. `CONSOLIDATED-FINDINGS.md` §6 maps every item to its commit, the sections it changed and its tests.
- **Threat model:** 64 threats (TM-71 to TM-73 are new) and 36 requirements (R-30 to R-36 are new); the labels of existing rows didn't change.
- **Decisions the round raised, all decided by the board on 2026-12-05:** ADR-001 decision 9 (the raw-data deadline wins over compaction's kept file; the unverifiable stretch is recorded as an `alarm_gap`), ADR-001 decision 11 (below), and ADR-004 decision 14 (`facts` is the default evidence profile; `raw` is an explicit opt-in per deployment, documented with its consequences).
- **Accepted.** On 2026-12-05 the board accepted the design, the four ADRs, the threat model and this report, as the basis for Phase 17.
- **Enforce mode requires a separate OS user** (board decisions on RT-01, ADR-001 decisions 10 and 11). The gate, its journal, keys, configuration and upstream credentials are owned by an OS user the agent can't become, and approvals come from another device or account. Off-machine checkpoints remain an optional tamper alarm, not a basis for enforce mode. **On a single-user laptop where the AI agent has a shell, MCPack watches but doesn't enforce,** unless it is set up under a separate user; a server running the gate as its own service user meets the requirement.
- **QA of the round:** pass with issues, 22 of 28 items closed at first; NEW-M1 to NEW-M6, LOW-1 and LOW-7 are fixed (`CONSOLIDATED-FINDINGS.md` §6), and the other LOWs are Phase 17 follow-ups (below).
- **Q8** on a second client was decided the same day, under the board's reading (§2.8).

**Phase 17 follow-ups.** Nothing else is open.
- **Runs that need real clients:** the Claude Desktop HTTP test through a short-lived Railway deployment (ADR-002 decision 2); OAuth token renewal on real clients; MRTR on real clients (optional); a `call_tool` chat run over stdio on Cursor (optional) (§4).
- **The default tool surface:** whether to list role-visible tools as well as `call_tool` (§4; ADR-002 §1).

From the QA round (LOW-2 to LOW-6 of the A4.2 QA report):
- **LOW-2 (RT-18).** The raw scan must compare keys after JSON unescaping, or `"\u0061mount"` (a duplicate of `amount`) and `"\u005f_proto__"` (`__proto__`) slip past a byte-level scan. Add both to ADR-003 §5a's test 7.
- **LOW-3 (RT-20).** A forward clock step is permanent, because the gate's time never comes back down. Cap how far the gate's time may lead the system clock, or document an operator procedure for recovering from a large forward step.
- **LOW-4 (RT-02).** Compaction keeps the replaced file under a single name, so a second compaction before the store acknowledges the first restatement would overwrite it. Block compaction while a restatement is unacknowledged.
- **LOW-5 (RT-10).** Making invisible characters visible doesn't cover homoglyphs: a Cyrillic "і" in an invoice ID is visible but misleading. Consider flagging targets that mix scripts in the approver view.
- **LOW-6 (threat model and tests).** TM-33 is still labelled "tested", although P-11 found that the gate's own `requestState` codec lacks principal binding (only q04's codec has it). AV-1 to AV-3 and CB-5, proposed for P-07, P-08, P-10 and P-11 in `CONSOLIDATED-FINDINGS.md` §3, appear in no ADR's test list.

From the final QA of the round (LOW-A to LOW-G):
- **LOW-A (RT-04, RT-13).** A re-dispatch is blocked by its own earlier charge in the cumulative window. Exclude the hold's own executions from its re-check window.
- **LOW-B (RT-08).** The residual was understated: three refinements can pin a cap within minutes to about an hour. The estimate in ADR-003 §3 and TM-19 is corrected in this round; an alert on bursts of unused auto-approved plans is still to consider.
- **LOW-C (RT-14).** `holdRules` compares every fired rule, so a rule that fired without causing the hold also refuses the run. Consider comparing only the rules that produced the hold, or document the strictness.
- **LOW-D (RT-01).** Under (a), say which channel serves approvals from another device or account: a TLS listener for another device, or a group-accessible socket for a dedicated approver account.
- **LOW-E (RT-01).** (a)'s `sudo` check refuses most developer machines (`%admin ALL=(ALL) ALL`). The docs must say that the agent's account must not be able to run commands as other users.
- **LOW-F (RT-08, RT-15).** The limit of 3 above-cap plan requests a day can hit legitimate users; document the per-role setting.
- **LOW-G (ADR-001).** Annotate the ADR-001 revision note for RT-01 as superseded by decision 11. Done in this round.
