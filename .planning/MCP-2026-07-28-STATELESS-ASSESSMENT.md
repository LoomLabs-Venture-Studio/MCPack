# MCP 2026-07-28 (Stateless) — Impact Assessment

**Status:** ASSESSMENT ONLY — board elected to HOLD (2026-07-28). No work authorized.
**Author:** CTO
**Revisit trigger:** meaningful client adoption of protocol revision `2026-07-28`, OR any decision to open v1.2.

---

## 1. What shipped

MCP spec revision **2026-07-28** (released today; prior revision was 2025-11-25). Three merged SEPs:

| SEP | Effect |
|---|---|
| SEP-1442 / SEP-2575 | Removes the `initialize` / `notifications/initialized` handshake. Per-request `_meta` carries protocol version + client capabilities. |
| SEP-2567 | Removes protocol-level sessions and the `Mcp-Session-Id` header from Streamable HTTP. |
| SEP-2322 (MRTR) | Server-initiated requests replaced by an `InputRequiredResult` retry pattern. |

Changelog, verbatim:

> "Remove protocol-level sessions and the `Mcp-Session-Id` header from the Streamable HTTP transport. List endpoints (`tools/list`, `resources/list`, `prompts/list`) no longer vary per-connection. Servers that need cross-call state use explicit, server-minted handles passed as ordinary tool arguments (SEP-2567)."

**Mandatory, not opt-in** — for servers claiming `2026-07-28`. Servers may still legally speak 2025-03-26 … 2025-11-25, which remain stateful. Also newly deprecated (12-month policy, SEP-2596): Roots, Sampling, Logging, **HTTP+SSE transport**. New `server/discover` RPC is MUST.

Sources: `modelcontextprotocol.io/specification/2026-07-28/changelog`, `.../basic/transports/streamable-http`, PRs #2575 / #2567 / #2322.

---

## 2. What survives (majority of the product)

- **Core thesis is untouched.** MCPack's value — replace bulk schema dumping with one queryable `search_tools` — was never session-dependent.
- **`tools/list` is already compliant.** `core.ts:110` returns exactly one tool, constant across connections. The new MUST-NOT-vary-per-connection rule is satisfied by construction; the new `ttlMs` / `cacheScope` caching fields and deterministic-order guidance *favour* a one-entry list. We are more aligned with this revision than a conventional server.
- **RBAC is session-independent.** `core.ts:191` reads `defaultRole` from static config. `Session.role` is written at creation and **never read anywhere**. `resolveRoleAccess` / `isToolAllowed` are pure functions of config.
- **Ranking is session-independent.** Keyword and hybrid paths never consult `loadedTools`.
- **Analytics survives.** `AnalyticsStore` is engine-global; no session field on any event.

---

## 3. What breaks — exactly one feature

The **`{loaded:true}` schema-elision gate** (`core.ts:266-267`).

**Chain:** session ID originates at the transport, never from us —
`protocol.js:316` → `sessionId: capturedTransport?.sessionId`, read at `build.ts:116,155` and `wrap.ts:104,143` as `(extra as any).sessionId`.
With `Mcp-Session-Id` deleted, that value is permanently `undefined`.

**Failure mode is silent and wrong, not merely degraded.** `core.ts:190` falls back to `sessionId ?? STDIO_SESSION_ID` (`'__stdio__'`), collapsing every caller into one shared bucket:

> Client A searches, loads `get_deals`. Client B searches, receives `{name:'get_deals', loaded:true}` with **no schema** — told it already holds something it has never seen. B cannot construct a valid call.

- **stdio: unaffected.** One client per process; `'__stdio__'` is correct there (`session.ts:6` — "single session per process").
- **Multi-client HTTP: broken.** Under 2026-07-28 that is the only kind of HTTP deployment available.

Not an active production defect — MCPack ships stdio-first today. It is a **landmine directly on the v1.2 path** (Phase 13 introduces HTTP).

---

## 4. Primary consequence — v1.2 is built on removed primitives

| Phase | Problem |
|---|---|
| **12** — `resolveRole(session)` + transport-boundary auth | Designed around a session object the protocol no longer provides |
| **13** — HTTP/**SSE** transport | HTTP+SSE now formally deprecated; assumed session semantics are gone |
| **14** — `@llvs/mcpack-google` JWKS | Inherits Phase 12's session-boundary model |

Three of five deferred v1.2 phases require re-specification before planning. **This is the headline, not the elision bug.**

**Spec-blessed replacement path (SEP-2567):** mint an opaque server-side handle and accept it as an ordinary optional `search_tools` argument. Transport-independent (works on stdio *and* HTTP), and it resolves the cross-tenant bug because the handle is per-caller rather than per-connection. This is the natural basis for the session-identity ADR when v1.2 reopens.

---

## 5. SDK exposure

- `@modelcontextprotocol/sdk` **1.x is current and still patched** (1.30.0, 2026-07-27; not deprecated). Implements pre-2026 revisions only. Installed here: **1.27.1**.
- The 2026-07-28 protocol is implemented by a **new split package family at 2.0.0**: `@modelcontextprotocol/core`, `/core-internal`, `/server`, `/client`, `/node`, `/hono`, `/fastify`, `/express`, `/codemod`, `/server-legacy`.
- **`wrap.ts` risk.** `wrap.ts:38` reaches into the private `_requestHandlers` Map. In v2 it still exists and is still soft-`private` (so the cast still compiles), but it **moved into `@modelcontextprotocol/core-internal`**, explicitly stamped *"SDK-internal contract; may change in any release."* Our declared peer range is `^1.0.0` — 27 minors wide against a private-shape assumption. Independently worth tightening regardless of this spec change.
- **Architectural tension.** v2's `createMcpHandler` constructs **a fresh server instance per request** from a caller-supplied factory. MCPack builds its index once at construction and holds it; the hybrid index measured **1,210 ms** to build. Per-request construction would be fatal — the engine must be hoisted out of the request factory into enclosing scope.

---

## 6. Measurement defect found during this assessment (independent of the spec change)

**Gate 6a's 89.8% is inflated by session elision — the exact mechanism 2026-07-28 removes.**

- `test/harness/stripe-harness.ts:142` hoists `const sessionId = 'harness-hybrid-session'` **outside** the query loop, reusing it across all five queries.
- Its own comment at lines 158-162 claims the opposite: *"we emit a fresh session per query — same as scoreAndRank's stateless behaviour above."* Code contradicts stated intent.
- Tell-tale: `list invoices` reports **100.0% reduction / 2 chars** — only possible when every schema is elided.
- The keyword block (`stripe-harness.ts:256`) calls the **pure** `scoreAndRank` and touches no session. So **81.7% vs 89.8% was never like-for-like** — part of the "+8.1pt from semantic ranking" is elision the keyword path never received.
- `v1.1-release-report.md` methodology section does not disclose the shared session.

**Severity is contained:**
- Public `README.md` publishes the conservative **80.7%**; customer-facing exposure is nil.
- Cold-session query #1 measured **86.8%** (hybrid) / 86.1% (keyword), so Gate 6a's **PASS verdict still holds** on honest methodology.
- The conclusion survives; the published internal figure does not.

**Deferred fix:** fresh session per query in `measureHybrid`, rerun, correct the figure in `v1.1-release-report.md` and `10-03-SUMMARY.md`.

---

## 7. Top open question (blocks any elision-salvage design)

**Does SDK v2's `ServerContext` (which replaces v1's `extra`) retain any per-connection identifier?**

Unresolved. Research explicitly could not confirm from source inspection and correctly declined to guess. This single fact determines whether schema elision is salvageable at all, or whether SEP-2567 handles are the only path. **First question any future spike must answer.**

Secondary unknown: whether `@modelcontextprotocol/sdk` 1.x has a stated EOL beyond "still current, still patched."

---

## 8. Why HOLD is defensible

- Spec landed **today**; client adoption is effectively zero for months.
- SDK 1.x is not deprecated and remains patched.
- MCPack ships stdio-first — the broken path is not one we currently expose.
- v1.1 shipped clean; nothing in production regresses.

Cost of holding is bounded and known: the v1.2 re-spec grows slightly staler, and the internal 89.8% figure remains uncorrected in planning artifacts (public docs are already safe).

---

## 9. Queued work if/when unblocked

| Item | Type | Gate |
|---|---|---|
| Harness fresh-session fix + release-report correction | BUG (v1.1.1) | Board authorization; test + docs only |
| Session-identity ADR — adopt SEP-2567 handles | ADR | Blocks v1.2 planning |
| SDK v2 compatibility spike (`ServerContext` ID? wrap-mode cost? engine hoisting?) | SPIKE | Feeds the ADR |
| Re-spec v1.2 Phases 12-14 | RE-SPEC | Gated on ADR |
| Tighten `@modelcontextprotocol/sdk` peer range from `^1.0.0` | CHORE | Independent of this assessment |
