---
phase: 17-sdk-2-x-port-and-identity-foundation
plan: 14
subsystem: wrap-mode
tags: [wrap-mode, sdk-2x, in-memory-transport, proxy, startup-snapshot, rbac, token-hygiene, legacy-removal, typescript]

# Dependency graph
requires:
  - phase: 17-13
    provides: "assemble and servingSurface (src/serve.ts), createBuildBackend, the v2 public types"
  - phase: 17-11
    provides: "createGate (single call path, snapshot check, opaque denial), connectGate, toolFailure"
  - phase: 17-07
    provides: "MCPackEngine v2 search path (session handles), so the legacy path could go"
provides:
  - "createWrapBackend (src/backend.ts): the user's SDK 2.x server behind an in-memory transport and an SDK client; paged tools/list into a frozen startup snapshot"
  - "mcpack(server, config) = createWrapBackend + assemble + servingSurface, returning { handle, serveStdio, createHttpListener }"
  - "QA O1: an invalid tool result becomes a fixed tool error in both backends"
  - "The legacy v1 session path is gone (handleToolsList, handleSearchTools, markToolLoaded, SessionRegistry, src/session.ts)"
  - "QA W6-L1: unknown top-level config keys are refused in assemble (build and wrap key sets)"
  - "serveStdio refuses a null input or output stream (QA wave 6, O1)"
affects: [17-15, 17-16, 17-17, 17-19, 17-21]

# Tech tracking
tech-stack:
  added: []
  patterns:
    - "Wrap mode is a backend: the same assembly, gate and serving surface as build mode"
    - "The optional client peer is loaded by one dynamic import, and the loader is injectable for tests"
    - "Tool lists are read page by page with the client's raw request, never the aggregating listTools()"
    - "Golden values recorded from a path before deleting it, so its equivalence test survives"

key-files:
  created:
    - test/wrap-backend.test.ts
  deleted:
    - src/session.ts
    - test/session.test.ts
  modified:
    - src/backend.ts
    - src/wrap.ts
    - src/core.ts
    - src/types.ts
    - src/serve.ts
    - src/analytics-store.ts
    - test/wrap.test.ts
    - test/analytics-integration.test.ts
    - test/core.test.ts
    - test/semantic-index-build.test.ts
    - test/serve.test.ts

key-decisions:
  - "The inner wrap connection keeps the SDK's default negotiation (2025-11-25); pinning 2026-07-28 fails against every server attached with connect(), so it is recommended against (decision 1)"
  - "Top-level config keys are checked per entry point: build accepts MCPackConfig's keys plus name, version and tools; wrap accepts MCPackConfig's keys plus tools"
  - "QA O1 in the wrap backend: an SDK rejection with code -32602 whose message starts 'Invalid tools/call result' gets the fixed text; other rejections keep 'Tool <name> failed: <message>'"
  - "SearchToolResponse.session_id is removed, as its deprecation note said it would be with this port"
  - "config.tools is typed in mcpack's own signature, not added to MCPackConfig"
  - "A refused configuration closes the inner client, which disconnects the user's server so it can be wrapped again"

patterns-established:
  - "A refused wrap is proven by connecting the user's server to a fresh transport afterwards"
  - "Canary checks for wrap mode run on both a low-level Server and an McpServer, over stdio and over HTTP with a real verified token"

requirements-completed: [REQ-v2-wrap-as-proxy, REQ-v2-v1-compat, REQ-v2-no-token-passthrough, R-1]

# Metrics
duration: 45min
completed: 2026-12-06
---

# Phase 17 Plan 14: Wrap mode as an in-process proxy Summary

**Wrap mode now runs on SDK 2.x through the same assembly as build mode.**
- **A proxy, not a patch.** `mcpack(server, config)` connects the user's SDK 2.x `Server` or `McpServer` to an in-memory transport and reads its tools through an SDK client. It no longer touches the SDK's private `_requestHandlers` or imports SDK 1.x.
- **Same rules as build mode.** The wrapped server's tools go through `assemble`. Wrap mode gets build mode's role snapshot, stdio identity rules, `validateStaticConfig`, role mapping, reserved and duplicate names and the result projection. It returns `{ handle, serveStdio, createHttpListener }`.
- **A fixed snapshot.** The tool list is frozen at startup. A tool registered later is refused with `Unknown tool: <name>`, even under `allowAll` or `'*'`, and its handler never runs (IE-7).
- **Nothing of the caller passes through.** The wrapped handler gets a copy of the arguments, and never the token, the auth info or the request `_meta`. This is proven with canaries over stdio and over HTTP.
- **QA O1.** In both modes, a result that is not a valid tool result becomes `Tool "<name>" failed: the tool returned an invalid result`, instead of the SDK's -32602 validator dump.
- **Legacy path removed.** The v1 session path is deleted from the engine, and `src/session.ts` with it.
- **Wave 6 QA.** Two more fixes: an unknown top-level config key is refused in both modes (W6-L1), and `serveStdio` refuses a `null` stream instead of falling back to stdin.

## Status

| Part | State |
|---|---|
| Task 1: wrap backend and `test/wrap-backend.test.ts` | Done (`2c3e6d2`) |
| QA O1: invalid result shapes become a fixed tool error | Done (`30e464e`) |
| Task 2: `mcpack` through `assemble`; `test/wrap.test.ts` rewritten; analytics wrap blocks ported | Done (`9c85a1f`) |
| Task 3: legacy v1 session path deleted | Done (`10bb9a0`) |
| Carried 1: wrap mode through `assemble` | Done (Task 2) |
| Carried 2: interim `defaultRole` warning deleted | Done (Task 2; such a `defaultRole` is refused) |
| Carried 3: startup snapshot, `list_changed` ignored | Done (Tasks 1 and 2; mutants M1, M7, M8) |
| Carried 4: `structuredClone(args)`, no `_meta`, no token or auth info | Done (Tasks 1 and 2; mutants M2, M3) |
| Carried 5: QA O1 in the backends | Done (`30e464e`; mutants O1-a to O1-f) |
| Carried 6: `a@b.com` → `a@example.com` in `test/wrap.test.ts` | Done (Task 2) |
| Carried 7: analytics wrap blocks ported; legacy block of `test/core.test.ts` removed with its path | Done (Tasks 2 and 3) |
| Carried 8: table of changed v1.1 wrap-mode assertions | Below |
| Two comments in `src/analytics-store.ts` name `SessionRegistry` | Done (`b7a022e`, comment-only, after approval) |
| QA W6-L1: unknown top-level config keys refused | Done (`15eb3b5`, `src/serve.ts` and `test/serve.test.ts` pre-approved) |
| QA wave 6 O1: `serveStdio` refuses a `null` stream | Done (`7d4b3c3`) |
| A wrapped `McpServer`'s non-object `structuredContent`, pinned by a test | Done (`538a610`, test-only) |

## Performance

- **Duration:** about 45 min of work, across two sessions
- **Started:** 2026-12-06T22:05:29Z
- **Completed:** 2026-12-06T22:55:00Z
- **Tasks:** 3 of 3, plus the QA O1, W6-L1 and null-stream fixes
- **Files:** 1 created, 2 deleted, 11 modified

## Accomplishments

- **`createWrapBackend(server, { fallbackTools?, importClient? })` (`src/backend.ts`):**
  1. Loads `@modelcontextprotocol/client` with the only dynamic import in `src/`. If the import fails or the module has no `Client`, it throws `MCPack: wrap mode requires the optional peer dependency @modelcontextprotocol/client. Install it with: npm install @modelcontextprotocol/client`, before the server is connected.
  2. Connects the server to one end of an `InMemoryTransport` pair and a client named `mcpack-wrap` to the other, then sets a no-op `notifications/tools/list_changed` handler.
  3. Reads `tools/list` page by page with `inner.request(...)`, never `listTools()`. The v1.1.1 rules apply:
     - A name already seen on an earlier page is skipped on a later page. Duplicates on page 1 are kept, for `assemble` to refuse.
     - Paging stops on a missing, empty or repeated cursor, or after 1000 pages.
     - A page-1 failure falls back to `fallbackTools`.
     - A later-page failure throws `MCPack: tools/list page N failed: <message>`, with the client's error as `cause` (N1).
     - If nothing is left, it throws `MCPack: no tools found on server. …`.
  4. Freezes deep copies of the tools as the snapshot.
  5. Takes `serverInfo` from `getServerVersion()`, falling back to `{ name: 'mcpack-wrap', version: '0.0.0' }`.
  6. Any failure closes the inner client, which disconnects the user's server.
- **The wrap backend's `call`** sends `callTool({ name, arguments: structuredClone(args) })` and nothing else. A valid result comes back unchanged, `isError` and `structuredContent` included. An invalid one gets the QA O1 text. Any other rejection becomes `Tool "<name>" failed: <message>`, using 17-13's guarded message read (W5-L2).
- **`mcpack(server, config)` (`src/wrap.ts`)** first refuses a value without `connect()`. Then it runs `createWrapBackend`, then `assemble`, then `servingSurface`. If `assemble` refuses, it closes the backend and rethrows. The JSDoc states the wrap-mode limits below.
- **Engine (`src/core.ts`):** `handleToolsList`, `handleSearchTools`, `markToolLoaded`, the legacy response builder and definition, and the `SessionRegistry` field are deleted. `stats().sessions` counts live session handles only; `destroy()` stops the handle store.
- **Types (`src/types.ts`):** the internal `Session` type and `SearchToolResponse.session_id` are deleted. `SessionConfig` stays because it sets the handle TTL. Comments were updated (`MCPackHandle`, `MCPackServer`, `StdioServeOptions`).
- **W6-L1 (`src/serve.ts`):** `assemble` checks the top-level keys first, before the embedding provider can be called, using the nested checks' `readOptions`. The message is `MCPack: config has the unknown key "<key>"; it accepts …`.
  - Build mode accepts `BUILD_CONFIG_KEYS`: `MCPackConfig`'s keys plus `name`, `version`, `tools`. It is `assemble`'s default, so `src/build.ts` is unchanged.
  - Wrap mode passes `WRAP_CONFIG_KEYS`: `MCPackConfig`'s keys plus `tools`. `name` and `version` are refused there, because they come from the wrapped server and would be ignored.
  - A compile-time check fails if `MCPackConfig` gains a key the list lacks (proven by removing `embeddings`: TS2322).
- **`serveStdio` (`src/serve.ts`):** only an omitted or `undefined` stream means the process's stdin or stdout. `null` now reaches the existing stream check and is refused before any session is minted.
- **Comments (`src/analytics-store.ts`):** two comments now name `src/handles.ts` / `HandleStore` instead of the deleted registry.

## Wrap-mode limits (in the `mcpack` JSDoc)

- Serve through the returned `serveStdio` / `createHttpListener`. The user's server is connected to MCPack's in-memory transport and must not be connected to stdio or HTTP directly.
- The tool list is fixed at startup: late tools are refused with `Unknown tool: <name>` even for `'*'` or `allowAll`, and `list_changed` is ignored.
- Nothing of the caller reaches the user's server: no token, no auth info, no `_meta`; arguments are a copy. Handlers see a client named `mcpack-wrap`.
- Not forwarded: requests from the user's server to the client (elicitation, sampling, roots), and its progress and log notifications.
- The SDK describes the in-memory transport as meant for testing and development. MCPack uses it in-process, as ADR-002 decided (D-17-39 item 3).
- SDK 1.x servers are not supported; MCPack v1.1.x wraps those.
- `@modelcontextprotocol/client` is an optional peer that wrap mode needs.
- `config.tools` stands in for the server's list when its first page fails or it lists nothing (v1.1 behaviour).

## QA O1: an invalid tool result

| Source | Before | After |
|---|---|---|
| Build handler returns an invalid shape (for example a text item without `text`) | The SDK answers -32602 with about 3.4 KB of validator output, echoing the result's values | `{ content: [{ type: 'text', text: 'Tool "<name>" failed: the tool returned an invalid result' }], isError: true }`, no call event |
| Wrapped server returns an invalid shape | Its own SDK rejects with -32602 `Invalid tools/call result: [...]` | The same fixed text |
| Wrapped server throws -32602 for another reason (for example invalid arguments) | n/a | `Tool "<name>" failed: <its message>` (unchanged rule) |
| Valid result, either mode | Passed through | Passed through as the same object (build) or unchanged (wrap); `lastResultJson` byte-identical |

- **The check.** Both backends use the SDK's public `isCallToolResult`, which is the schema the SDK itself validates with.
- **Wording pin.** A test fails if the SDK's -32602 `Invalid tools/call result` rejection wording changes.
- **No echo.** Each invalid-shape case carries a canary in its values, and the canary is absent from the reply.

## Behaviour changes for 17-21's upgrade notes (wave 6)

| Change | Before | After |
|---|---|---|
| Unknown top-level config key (W6-L1) | Accepted silently. A misspelled `stdio`, `session` or `index` fell back to the default limits (4 MiB lines, 2 h TTL) | Refused at startup in both modes: `MCPack: config has the unknown key "<key>"; it accepts …`. A v1.1 config carrying stray keys now fails to start |
| `name` or `version` in a wrap-mode config | Ignored (the wrapped server's own name and version are used) | Refused as unknown keys |
| `serveStdio({ input: null })` or `{ output: null }` | Fell back to `process.stdin` / `process.stdout` | Refused: `MCPack: serveStdio options.input must be a readable stream, but it is null.` (same for output); only `undefined` means the default |

## Public API changes (input to the 2.0.0 migration guide)

| Item | v1.1 | v2 (17-14) |
|---|---|---|
| `mcpack` parameter | SDK 1.x `Server` | `WrappableServer`: an SDK 2.x `Server` or `McpServer` (anything with `connect(transport)`) |
| `mcpack` return | `Promise<MCPackHandle>`; the user then connected their own server | `Promise<MCPackServer>`: `{ handle, serveStdio, createHttpListener }`; serve through these |
| `config.tools` in wrap mode | Read untyped (`(config as any).tools`) | Typed `readonly ToolDefinition[]` in `mcpack`'s signature; `MCPackConfig` unchanged |
| `SearchToolResponse.session_id` | Always set (`'__stdio__'` or the transport session ID) | Removed; sessions are `ses_` handles (`session_handle`) |
| `handle.stats().sessions` | Transport sessions | Live session handles: minted ones and one implicit handle per stdio connection |
| Wrap-mode peer | none | `@modelcontextprotocol/client` (already an optional peer in `package.json`) |
| New error texts | | `MCPack: wrap mode requires the optional peer dependency @modelcontextprotocol/client. …`; `MCPack: mcpack() needs an SDK 2.x Server or McpServer (an object with connect(transport)).`; `Tool "<name>" failed: the tool returned an invalid result` (both modes); `MCPack: config has the unknown key "<key>"; it accepts …` (both modes); `serveStdio` `null` streams refused |
| Non-object `structuredContent` from a wrapped server | n/a (v1.1 forwarded the user's result to its own SDK) | A wrapped `McpServer` delivers it as `{ result: … }` to every client kind, a 2026-07-28 client included (build mode gives that client the raw value). A low-level `Server`'s SDK refuses it, and the caller gets the O1 tool error (decision 1) |
| Removed (engine internals, not exported) | `handleToolsList`, `handleSearchTools`, `markToolLoaded`, `SessionRegistry`, `STDIO_SESSION_ID`, `Session` | |

## Documented v2 changes (changed v1.1 wrap-mode assertions)

`test/wrap.test.ts` (v1.1 cases at `20d2268` → this plan):

| v1.1 test | Old expectation | New expectation | Reason |
|---|---|---|---|
| returns MCPackHandle | `{ destroy, stats }` | `{ handle, serveStdio, createHttpListener }`; the handle has `destroy`, `stats`, `getAnalytics` | Wrap mode shares build mode's serving surface (D-17-06) |
| tools/list | `['search_tools']` | `['search_tools', 'call_tool']` | v2 standard surface (17-11) |
| search_tools via tools/call | Response JSON with `session_id` | No `session_id`; `session_handle` `ses_…` (the stdio implicit session) | Legacy session path removed (R-1); D-17-24 |
| forwards to original handler | Our replacement handler called the captured original | Forwarded through the inner client; same text `original:create_customer` | In-process proxy instead of handler replacement |
| RR-3 no roles | Refused; handlers untouched | Same text; the server is released (it can be connected again) | Nothing is patched any more; the inner connection is closed |
| stats() | `sessions` 0, then 1 after a search with a session ID | 0, then 1 after a stdio connection | Sessions are handles; stdio has one implicit handle per connection |
| destroy() | Clears the session registry | Ends the sessions (0) and releases the wrapped server | Registry removed |
| STDIO_SESSION_ID fallback | `session_id === '__stdio__'` | The response names the connection's implicit handle and no session ID | `STDIO_SESSION_ID` removed |
| no `_requestHandlers` | Throws a shape-change error | Test removed; replaced by "refuses anything that is not an SDK 2.x server" | No private SDK internals (plan) |
| no original call handler | `Unknown tool: create_customer` | `Tool "create_customer" failed: Method not found`, no call event | The tool is listed and allowed; the failure is the wrapped server's (decision 3) |
| defaultRole not in roles | Warns, then sees no tools | Refused: `MCPack: the static principal's role "nonexistent" is not defined in config.roles.` | `validateStaticConfig` via `assemble` (carried 1) |
| defaultRole `constructor`, `toString`, `__proto__`, `hasOwnProperty` | Warns, sees no tools | Refused with the RR-2 Object.prototype text | Interim warning deleted (carried 2) |
| collisions, empty roles, roles not an object | Refused; handlers untouched | Same texts; the server is released | As RR-3 |
| N1 cause | `err.cause` is the thrown error object | `err.cause.message === 'cursor expired'` (the client's error) | The error now crosses an MCP connection |
| tool named like a role, called at call time | `Unknown tool: billing`, one denial | Same | Now also outside the snapshot (IE-7) |
| `a@b.com` | | `a@example.com` | Reserved example domain (carried 6) |

Unchanged expectations, now on SDK 2.x: paging (later pages, repeated cursor, 1000 pages, N2, the `config.tools` fallback), near-match warning, the `ops` role, L-4, deprecation warning, RR-1 to RR-4, error text when the wrapped handler throws.

New in `test/wrap.test.ts`:
- **IE-7** (`allowAll` and `'*'`): a late `McpServer` tool is refused directly and through `call_tool`, its handler never runs, and search doesn't show it.
- **Duplicate names** in the wrapped server's list are refused.
- **IE-11** reserved names are refused.
- **stdio identity**: refused with roles but no static principal; served with `allowAll`.
- **Projection**: object `structuredContent` arrives unchanged; non-object becomes the O1 error.
- **Canaries**: request `_meta` (stdio) and a verified token plus `_meta` (HTTP) never reach the wrapped handler.
- **Non-server refusal.**

`test/analytics-integration.test.ts` (wrap blocks, on `createWrapBackend` + `assemble` + `connectGate`):

| Test | Old | New | Reason |
|---|---|---|---|
| WR-03 #3, #4 (wrap) | `['search_tools']` | `['search_tools', 'call_tool']` | v2 standard surface |
| Pr5 (wrap) | Reader only; comment said `'*'` would pass any name through | Reader and admin both get `Unknown tool: getAnalytics` | The snapshot refuses it even for `'*'` (IE-7) |
| Two emission tests | Named after `handleSearchTools` | Named after `search_tools`; same assertions | Method deleted |
| Call event (wrap) | "AFTER markToolLoaded" | Success path only, and asserts the text `tool1 ok` | A direct call marks nothing delivered (D-17-24) |
| WR-02 (wrap) | `isError`, no call event | Same, and asserts the text `validation failed` | |
| WR-02 (build) | Named after `markToolLoaded` | "does NOT mark the schema delivered"; same assertions | Method deleted |

`test/core.test.ts`, `test/semantic-index-build.test.ts`, `test/session.test.ts`:

| Test | Change | Reason |
|---|---|---|
| Legacy blocks of `core.test.ts` (v1.1 cases, legacy limit clamp) | Removed | They pinned the deleted path; their v2 ports (17-07) stay |
| "legacy handleToolsList keeps serving the v1.1 definition" | Removed | Method deleted |
| stats counts handles plus legacy sessions | Handles only: a minted handle and a pinned one count 2; a search without a handle adds nothing; `destroy()` gives 0 | Registry removed |
| v2 search path matches the legacy path (ranking, role filter, analytics) | Compared with results recorded from the legacy path at `20d2268` | The path to compare against is gone; the recorded values keep the guarantee |
| Hybrid ranking matches the legacy order | Compared with the recorded order `create_customer, create_subscription, get_balance` | Same |
| IH-5: legacy `markToolLoaded` never touches a handle | Removed | Method deleted; `test/build.test.ts:314` covers "a direct call marks nothing delivered" end to end |
| `response.session_id` undefined | `'session_id' in response` is false | Field removed from the type |
| `handleToolsList()` while the build is in flight | `tools/list` over the gate while a provider is held pending: `['search_tools', 'call_tool']`, index not ready | Method deleted; now checked on the wire |
| `test/session.test.ts` | Deleted | `src/session.ts` deleted |

## Decisions for CTO review

1. **The inner wrap connection negotiates 2025-11-25, the SDK default. Recommendation: keep it, and document the limit in 17-21.** Evidence from two throwaway probes (SDK 2.4.0, in-memory transport):
   - **Pinning fails at setup.** An inner client pinned to 2026-07-28 failed to connect to every server kind tried: a low-level `Server`, an `McpServer`, both again with `supportedProtocolVersions` listing 2026-07-28, and an SDK 1.x `Server`. The error each time was `ERA_NEGOTIATION_FAILED … did not offer pinned protocol version 2026-07-28 via server/discover`. The SDK serves the modern era only through its entry helpers (`serveStdio`, `createMcpHandler`), which build an instance per connection from a factory. A server attached with `connect(transport)` keeps the legacy era. Wrap mode receives one instance, not a factory, so pinning would mean an API change (`mcpack` taking a factory) and a different serving path. Neither is small.
   - **`auto` changes nothing.** It fell back to 2025-11-25 against all five server kinds.
   - **Today's behaviour.** A wrapped `McpServer` wraps array and number `structuredContent` as `{ result: … }` itself, so all three client kinds get `{ result: [1, 2] }`. That matches build mode for 2025-era and SDK 1.x clients. A 2026 client gets `{ result: [1, 2] }` where build mode gives it `[1, 2]`. A low-level `Server` returning a non-object is refused by its own SDK, exactly as it would be for any 2025-era client connecting to it directly; the caller gets the O1 error. Object `structuredContent` is unchanged everywhere. `538a610` pins the `McpServer` case for a 2025 and a pinned 2026 client.
   - **Costs if pinning were forced through the entry helpers anyway:**
     - The modern era attaches a `_meta` envelope (protocol version, client info) to every inner request. It carries nothing of the caller, but the token-hygiene tests that assert no `_meta` would become "envelope only".
     - A wrapped server that only speaks 2025 (any SDK 1.x server) would fail to wrap at all; pin has no fallback.
     - There is no `initialize` handshake, so server info would come from `server/discover`.
     - `list_changed` delivery differs. It is irrelevant to the snapshot, which ignores it.
     - Test impact: the hygiene, projection and `serverInfo` tests.
2. **How QA O1 recognises an invalid wrapped result.** It matches code -32602 plus the message prefix `Invalid tools/call result`.
   - Mapping every -32602 would hide the wrapped server's own invalid-argument messages.
   - A test pins the SDK wording. If the SDK changed it, the failure would carry the SDK's message again; the test catches that on upgrade.
3. **A listed, allowed tool the wrapped server can't call** (no tools/call handler) answers `Tool "<name>" failed: Method not found`, not v1.1's `Unknown tool: <name>`.
   - The opaque denial is unchanged for out-of-role and out-of-snapshot names.
   - This case only reports the server's own missing handler, for a tool the caller may see.
4. **`SearchToolResponse.session_id` is removed from the public type.** Its own deprecation note said it would go with this port. The alternative was to keep it as a field that is never set.
5. **`config.tools` is typed in `mcpack`'s signature** (`MCPackConfig & { readonly tools?: readonly ToolDefinition[] }`) rather than added to `MCPackConfig`. `MCPackServerConfig` already uses `tools` for build tools, which have handlers.
6. **SDK 1.x servers are not refused.** A probe wrapped an SDK 1.x `Server` and listed and called a tool successfully. They stay documented as unsupported, because detecting them would need SDK internals.
7. **`mcpack` refuses a value without `connect()`** with a new `MCPack:` text before importing anything. In v1.1 the error came from the `_requestHandlers` check.

## Acceptance criteria

| Check | Result |
|---|---|
| Task 1: `vitest run test/wrap-backend.test.ts -t "N1\|wrap paging\|wrap pass-through\|wrap token hygiene\|wrap peer"` | 27 passed at `2c3e6d2` |
| Task 1: `grep -n "import('@modelcontextprotocol/client')" src/backend.ts` | 1 line, the only load |
| Task 1: `grep -n structuredClone src/backend.ts` | Finds the copy in `call` |
| Task 1: `src/wrap.ts` unchanged in that commit | Yes |
| Task 2: no `_requestHandlers` or `@modelcontextprotocol/sdk` in `src/` outside comments | 0 |
| Task 2: "_requestHandlers not found" test removed; one e2e via `serveStdio` over `createStdioPair` | Yes (every `wrap.test.ts` session is one) |
| Task 3: `test ! -e src/session.ts` | Passes |
| Task 3: `! grep -rnE "handleSearchTools\|markToolLoaded\|STDIO_SESSION_ID\|SessionRegistry" src/ test/` | Passes (after `b7a022e`) |
| Task 3: `npm run test:coverage` ≥ 99% | 99.95% statements, 99.25% branches, 99.7% functions, 100% lines |
| Each commit typechecks and is green | Yes; `2c3e6d2` rerun alone after its amend: 1841 passed |

## Mutation checks

QA O1 (wrap-backend, gate and serve suites; each mutant restored):

| Mutant | Failed tests |
|---|---|
| O1-a build backend without the shape check | 6 |
| O1-b SDK rejection not mapped | 4 |
| O1-c every -32602 mapped | 1 |
| O1-d failure text echoes the result | 7 |
| O1-e wrap: resolved results not checked | 1 |
| O1-f a weaker shape check (content is an array) | 6 |

Task 2 (wrap, wrap-backend and analytics suites):

| Mutant | Failed tests | Caught by |
|---|---|---|
| M1 gate snapshot check removed | 4 | IE-7 ×2, Pr5 wrap admin, Pr5 build |
| M2 principal forwarded as `_meta` | 3 | wrap token hygiene ×2, stdio canary |
| M3 arguments not copied | 1 | wrap pass-through clone |
| M4 stdio: local principal despite roles | 1 | stdio identity refusal |
| M5 stdio: no local principal under `allowAll` | 17 | every `allowAll` stdio test |
| M6 refused setup keeps the server connected | 22 | every "releases the server" check |
| M7 snapshot not copied or frozen | 1 | frozen-copies test |
| M8 `list_changed` handler not set | 1 | `list_changed` test |
| M9 non-server guard removed | 1 | non-server refusal |

Under M1 the "billing" and "ops" tests still pass, because the role-name rule refuses those names on its own.

W6-L1 and the null streams (serve and wrap suites):

| Mutant | Failed tests |
|---|---|
| W1 top-level key check removed | 12 |
| W2 wrap passes no key set (build's apply) | 5 |
| W3 check moved after the engine starts | 11 |
| W4 wrap accepts `name` and `version` | 6 |
| W5 build refuses `tools` | 7 |
| S1 `input` falls back on `null` | 1 |
| S2 `output` falls back on `null` | 1 |

## Other checks (on `538a610`)

- **Floor:** `@modelcontextprotocol/sdk@1.0.0` installed, then typecheck passes and `npm test` gives 1848 passed and 1 skipped (IG-3, SDK 1.x). The lockfile was restored with `npm ci` (1.32.2). On `10bb9a0` it was 1830 passed and 1 skipped.
- **Strict test-file typecheck:** 20 errors at `20d2268`, 5 now. Sixteen are gone: 2 implicit `any` errors in the old analytics wrap helpers and 14 union errors in the legacy `core.test.ts` blocks. One is new: `test/harness/perf-bench.ts` uses `handleToolsList`. Plan 17-15 owns that file and ports the call this wave. The wave 6 commits keep it at 5.
- **Privacy:** 0 private terms, 0 for the board owner's handle and 0 absolute local paths, in every changed file, in all commit messages and in all added diff lines.
- **Tests:** 1849 passed in 27 files, coverage 99.95 / 99.25 / 99.7 / 100. At `10bb9a0`: 1831. At `20d2268`: 1814 in 27 files. `test/wrap-backend.test.ts` was added and `test/session.test.ts` deleted.

## Deviations from Plan

- **QA O1** was carried in by the lead, so it has its own commit between Tasks 1 and 2. Its build-backend tests live in `test/wrap-backend.test.ts`, because `build.test.ts` and `gate.test.ts` are not in this plan's files.
- **The Task 1 commit was amended once** to fix a strict-typecheck cast in its own test file, then rerun alone.
- **`test/semantic-index-build.test.ts`** was edited with the lead's pre-approval. Its `tools/list` check moved to the wire.
- **Wave 6 additions.** W6-L1 and the null-stream fix came from wave 6 QA. `src/serve.ts` and `test/serve.test.ts` were pre-approved for them, and each has its own commit. The `src/analytics-store.ts` comment edit was approved and has its own commit.
- **Commit order.** The summary commit was moved after them, so it stays last.
- **Golden values.** The two v2-versus-legacy equivalence tests in `test/core.test.ts` now check values recorded from the legacy path before deletion. The alternative was deleting them.

## Issues Encountered

- **Escapes.** The first test-file write had literal `\\'` escapes and failed to parse. Fixed before running.
- **Projection.** The test first expected projected non-object `structuredContent`. The probe showed the wrapped server's own SDK refuses it under 2025-11-25 (decision 1), so the test now pins that.

## User Setup Required

None.

## Next Phase Readiness

- **17-15** ports `test/harness/perf-bench.ts`'s `handleToolsList` call. The method is gone.
- **Docs still show the v1.1 wrap pattern.** `packages/mcpack-embeddings/README.md:21` shows `const handle = await mcpack(server, …)`. `docs/analytics.md:59` and `docs/semantic-search.md:84` name `SessionRegistry` and `handleToolsList`. None of these files is in this plan.
- **17-21's upgrade notes:** the three wave 6 behaviour changes above, and the wrap-mode `structuredContent` limit (decision 1).

## Self-Check: PASSED

- Files: `src/backend.ts`, `src/wrap.ts`, `src/core.ts`, `src/types.ts`, `test/wrap-backend.test.ts`, `test/wrap.test.ts`, `test/analytics-integration.test.ts`, `test/core.test.ts` and `test/semantic-index-build.test.ts` exist. `src/session.ts` and `test/session.test.ts` are gone.
- Commits `2c3e6d2`, `30e464e`, `9c85a1f`, `10bb9a0`, `b7a022e`, `15eb3b5`, `7d4b3c3` and `538a610` are on `feat/17-14`, with this summary last (local, not pushed).
- Also modified: `src/serve.ts`, `src/analytics-store.ts` and `test/serve.test.ts`.
