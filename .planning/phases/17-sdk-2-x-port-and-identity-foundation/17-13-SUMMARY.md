---
phase: 17-sdk-2-x-port-and-identity-foundation
plan: 13
subsystem: build-mode
tags: [build-mode, sdk-2x, serve-stdio, http-edge, identity, static-principal, rbac, project-call-tool-result, typescript]

# Dependency graph
requires:
  - phase: 17-11
    provides: "createGate, createBuildBackend, connectGate"
  - phase: 17-12
    provides: "snapshotIdentityConfig, validateStaticConfig, staticConfigFromDefaultRole, assertStaticAllowed, createRoleMapping, createIdentityRuntime"
  - phase: 17-07
    provides: "MCPackEngine v2 search, mintSessionHandle({ pinned }), releaseSessionHandle"
  - phase: 17-04
    provides: "MCPackStdioTransport"
  - phase: 17-08
    provides: "createHttpEdge, createHttpServer, principalFromAuthInfo"
  - phase: 17-23
    provides: "snapshotRoleConfig with required options"
provides:
  - "src/serve.ts: assemble (validation + engine + gate + identity, once) and servingSurface (serveStdio, createHttpListener, handle), shared with wrap mode"
  - "createMCPackServer on SDK 2.x returning { handle, serveStdio, createHttpListener }"
  - "v2 public types: MCPackHandlerContext { toolName, principal, role, signal }, MCPackToolDefinition, MCPackServer, MCPackHttpListener, config additions, identity type exports"
  - "tools/call results projected for the connection's era (projectCallToolResult)"
  - "QA W5-L1 and W5-L2 fixed in the 17-11 gate and backend"
affects: [17-14, 17-15, 17-16, 17-17, 17-19, 17-21]

# Tech tracking
tech-stack:
  added: []
  patterns:
    - "One assembly, built once; one SDK server per stdio connection or HTTP request"
    - "A stdio connection's implicit session is a pinned handle released by the transport's own close"
    - "The gate refuses any caller the identity hook would not accept (isUsablePrincipal)"
    - "Every option object (config.stdio, serveStdio options, createHttpListener options) refuses unknown keys"

key-files:
  created:
    - src/serve.ts
    - test/serve.test.ts
  modified:
    - src/build.ts
    - src/types.ts
    - src/index.ts
    - src/backend.ts
    - src/gate.ts
    - src/identity/resolver.ts
    - test/build.test.ts
    - test/analytics-integration.test.ts
    - test/gate.test.ts

key-decisions:
  - "allowAll without an identity config gives stdio a built-in local principal with no role; roles without a static principal refuse serveStdio when it is called, not at assemble (an HTTP-only server legitimately has none)"
  - "Duplicate tool names are refused in createMCPackServer (before the build backend's last-wins) and in assemble (any backend); createBuildBackend keeps its warning"
  - "tools/call results go through server.projectCallToolResult(result, undefined); results without structuredContent are byte-identical"
  - "The gate's no-principal check is the identity hook's isUsablePrincipal"
  - "The package entry exports the plan's type list only; the identity factories stay internal"

patterns-established:
  - "Startup refusals tested with an embedding-provider spy that must not have been called"
  - "Before/after byte identity proved against a control server running the same handler without the change"

requirements-completed: [REQ-v2-build-mode-first, REQ-v2-sdk2-both-eras, REQ-v2-engine-once, REQ-v2-v1-compat, REQ-v2-static-resolver]

# Metrics
duration: 30min
completed: 2026-12-06
---

# Phase 17 Plan 13: Build mode on SDK 2.x Summary

**Build mode now runs on SDK 2.x.**
- **Built once, served many times.** `createMCPackServer` validates the configuration and builds the roles, the identity layer, the engine and the gate once, in `assemble` (`src/serve.ts`). It returns `{ handle, serveStdio, createHttpListener }`.
- **stdio.** `serveStdio` serves one connection over MCPack's own stdio transport as the static principal. Each connection gets an implicit session that lives exactly as long as the connection.
- **HTTP.** `createHttpListener` serves HTTP through MCPack's edge with OIDC-verified tokens. It refuses to start without a verifier and an mcp resource, and never serves the static principal over HTTP.
- **Handlers.** Handlers receive `{ toolName, principal, role, signal }`, never a token or a session ID.
- **Projection.** `tools/call` results are projected for the connection's era, so 2025-era clients accept non-object `structuredContent`.
- **QA fixes first.** Wave 5's two LOW findings in the 17-11 gate and backend are fixed in their own commits, ahead of the wiring.

## Status

| Part | State |
|---|---|
| QA W5-L1: the gate refuses any caller that is not a usable principal | Done (`a451e7e`) |
| QA W5-L2: an unreadable thrown `message` gives `Unknown error` | Done (`95f7449`) |
| Task 1: shared assembly (`serve.ts`) with serving and startup-refusal tests | Done (`13d0737`) |
| Task 2: build-mode suites on the assembly | Done (`03b76a6`) |
| Task 3: `createMCPackServer` and the public types on v2 | Done (`e0124f5`) |
| Carried 5: `projectCallToolResult` | Done (`b0c168c`, after approval to edit `src/gate.ts`) |
| Carried 1: one role snapshot for the engine and the gate | Done (Task 1; mutant A11) |
| Carried 2: stdio identity | Done (decision 1) |
| Carried 3: `validateStaticConfig` wired; interim `defaultRole` warning deleted | Done (Tasks 1 and 3) |
| Carried 4: duplicate tool names refused | Done (Tasks 1 and 3) |
| Carried 6: identity exports from `src/index.ts` | Done (Task 3) |
| Carried 7: `a@b.com` → `a@example.com` in `test/build.test.ts` | Done (Task 2) |
| Carried 8: documented changes table | Below |

## Performance

- **Duration:** about 30 min of work, across two sessions
- **Started:** 2026-12-06T21:23:58Z
- **Completed:** 2026-12-06T21:54:00Z
- **Tasks:** 3 of 3, plus the 2 QA fixes and the carried projection
- **Files:** 2 created, 9 modified

## Accomplishments

- **`assemble` (`src/serve.ts`)** validates and builds everything once (D-17-05), in the 17-12 order. Every refusal throws `MCPack: …` before the engine exists, so before any embedding call. The steps:
  1. The gate mode (`'watch'` is refused).
  2. Name and version, a non-empty tool list with unique names, and no reserved names.
  3. **One role snapshot**, given to both the engine and the gate.
  4. `defaultRole` together with `identity` is refused.
  5. The identity snapshot. Then the static configuration, from `identity.static` or else the `defaultRole` shorthand, checked by `validateStaticConfig`.
  6. The role mapping, over the union of the trusted issuers' allowlisted claims. Then the identity runtime.
  7. `config.stdio`.
  8. Then the engine and the gate.
- **`serveStdio`.**
  - Uses `MCPackStdioTransport` (D-17-35) with the stdio principal and `config.stdio.maxMessageBytes`.
  - Gives each connection one pinned implicit session (D-17-39 item 5). The handle is released when the transport closes, whether the client ends the pipe or `close()` is called.
  - Without a principal it is refused, with a message that says why.
- **`createHttpListener`.**
  - Uses MCPack's HTTP edge. The factory builds each request's server from the token-free `AuthInfo`'s principal, and the identity hook's `authenticate` verifies the token.
  - Refused without `identity.verifier` and `identity.resources.mcp`. A configured static principal gets the SR-2 or SR-3 refusal instead.
  - The listener is created, not listening. It closes cleanly whether or not it listened.
- **`createMCPackServer` (`src/build.ts`)** is now about 20 lines. The SDK 1.x server, the old handlers and `normalizeResult` copy, the `markToolLoaded` call and the interim `defaultRole` warning are all gone.
- **Projection (`src/gate.ts`).** The gate's `tools/call` handler returns `server.projectCallToolResult(result, undefined)`.
- **W5-L1 and W5-L2** are fixed as QA described (sections below).

## Test count and coverage

| Commit | Tests | Statements |
|---|---|---|
| Base `5d4b63f` | 1720 | 99.95% (2086/2087) |
| `a451e7e` W5-L1 | 1743 | 99.95% |
| `95f7449` W5-L2 | 1750 | 99.95% |
| `13d0737` Task 1 | 1803 | 99.95% |
| `03b76a6` Task 2 | 1806 | 99.9% |
| `e0124f5` Task 3 | 1808 | 99.95% |
| `b0c168c` projection | **1814** | **99.95% (2163/2164)** |

- `npm run typecheck && npm run build && npm run test:coverage` exits 0 at every commit. The three task commits were re-verified after being cherry-picked onto the QA fixes.
- **`src/serve.ts`:** 100% of statements. Branches are at 97%: the two `process.stdin`/`process.stdout` defaults are untested, because testing them would attach listeners to the test runner's own stdin.
- **Test files.**
  - `test/serve.test.ts`: 59 tests, new.
  - `test/build.test.ts`: 58 → 63.
  - `test/analytics-integration.test.ts`: 24, unchanged in number.
  - `test/gate.test.ts`: 59 → 89, from 30 W5 tests added; none changed.

## Task Commits (local `feat/17-13`, not pushed)

1. **QA W5-L1.** `a451e7e` (fix(17-11)). Files: `src/gate.ts`, `src/identity/resolver.ts`, `test/gate.test.ts`.
2. **QA W5-L2.** `95f7449` (fix(17-11)). Files: `src/backend.ts`, `test/gate.test.ts`.
3. **Task 1: shared assembly.** `13d0737` (feat). Files: `src/serve.ts`, `src/types.ts` (additive), `test/serve.test.ts`. `src/build.ts` untouched.
4. **Task 2: build-mode suites on the assembly.** `03b76a6` (test). Files: `test/build.test.ts`, `test/analytics-integration.test.ts`.
5. **Task 3: `createMCPackServer` and the public types on v2.** `e0124f5` (feat). Files: `src/build.ts`, `src/types.ts`, `src/index.ts`, `src/backend.ts`, `src/serve.ts`, `test/build.test.ts`.
6. **Carried 5: projection.** `b0c168c` (feat). Files: `src/gate.ts`, `test/serve.test.ts`.

**Plan metadata:** the `docs(17-13)` commit that adds this summary. `STATE.md`, `ROADMAP.md` and `REQUIREMENTS.md` are left to the integrator.

**Commit order.** The lead asked for the two QA fixes before the commits that wire the gate. Tasks 1–3 had already been committed (`af8ce2c`, `2318c58`, `860a00f`), so the local, unpushed branch was rebuilt:
1. reset to `5d4b63f`;
2. committed the two fixes;
3. cherry-picked the three task commits, with no conflicts;
4. added the projection and this summary.

The old SHAs are unreachable but were never pushed.

## QA W5-L1: a caller that is not a usable principal

- **Before.** The gate treated only `undefined` as "no principal". A `null` principal, the IdentityResolver's refusal value, ran tools under `allowAll`, directly and through `call_tool`, and `search_tools` threw a raw `TypeError`.
- **Fix.** The gate now applies the identity hook's own check, `isUsablePrincipal` (exported from `src/identity/resolver.ts`; the lead allowed that), on every method. A usable principal is a frozen object of kind `verified` or `static`, with non-empty own `issuer`, `subject`, `budgetKey` and `userKey`, and array `delegation` and `scopes`.
- **Refusal.** Anything else gets exactly `Unknown tool: <name>` and one denial event with role `''`, `search_tools` included. There is no `TypeError`. The `Gate` principal parameters now admit `null`.
- **Tests** (added to `test/gate.test.ts`, none changed). 11 shapes: `undefined`, `null`, a string, a number, an array, an unfrozen copy, a missing `budgetKey`, an empty `subject`, an unknown kind, a non-array `delegation`, and fields held only by inheritance.
  - Each is run through `gate.callTool` (direct, `call_tool`, `search_tools`), under `allowAll` and with roles.
  - Each is also run over the wire through `newServer`.
  - A control with a usable principal.
- **Mutation.**
  - The original `=== undefined` check: 20 fail.
  - A looser null-only check: 18 fail.
  - `search_tools` keeping the old check: 20 fail.

## QA W5-L2: a thrown value whose message can't be read

- **Before.** `toolFailure` read `error.message` without a guard. When a getter or a Proxy trap threw, the secondary error's text reached the failure result.
- **Fix.** `message` is read once, inside `try/catch`, and anything unreadable gives `Unknown error`.
- **Tests** (added to `test/gate.test.ts`). A throwing getter, a Proxy whose `has` trap throws and one whose `get` trap throws:
  - thrown by a handler, directly and through `call_tool`;
  - thrown by a rejecting backend;
  - and a check that the getter is read exactly once.
- **Mutation.** The original unguarded read: 7 fail. A guard that reads `message` twice: 1 fails.
- **Not changed.** QA's third reproduction is a handler that *returns* a Proxy whose `has` trap throws. That trap throws a real `Error` while the result is normalised, so `Tool "x" failed: <that Error's message>` follows the documented rule for a thrown `Error`. That message is the handler's own code's text.

## Public API changes (input to the 2.0.0 migration guide)

**Breaking:**
1. **`MCPackHandlerContext`** is `{ readonly toolName; readonly principal: Principal; readonly role: string | undefined; readonly signal: AbortSignal }`. `sessionId` is removed, and a token is never present.
2. **`MCPackToolDefinition`** is `ToolDefinition & { handler(args, ctx: MCPackHandlerContext): unknown }`. It no longer extends the SDK 1.x `Tool`, and a handler may return a value as well as a promise.
3. **`MCPackServer`** is `{ readonly handle; serveStdio(opts?); createHttpListener(opts?) }`. `server` is removed: each stdio connection and each HTTP request gets its own SDK server.
4. **`src/types.ts` no longer imports SDK 1.x.**
5. **Behaviour.** `createMCPackServer` refuses at startup what v1.1 warned about:
   - duplicate tool names (v1.1: the last one won);
   - a `defaultRole` that is not a role, is empty, or names an `Object.prototype` member (v1.1: a warning, and the role saw no tools).

   It also refuses `defaultRole` together with `identity`, `mode: 'watch'`, and malformed `config.stdio`. Omitted roles without `allowAll: true` have been refused since 17-23.
6. **Results with `structuredContent`** are projected per era: on the 2025 era, a non-object value is wrapped as `{ result }` (carried 5).

**Additive:**

7. **`MCPackConfig` gains `mode`, `identity`, `roleMapping` and `stdio`.**
8. **New types:** `StdioServeOptions`, `HttpListenerOptions`, `MCPackHttpListener`.
9. **New package-entry exports:** `ToolDefinition`, `StdioServeOptions`, `HttpListenerOptions`, `MCPackHttpListener`, `IdentityConfig`, `TrustedIssuerConfig`, `StaticPrincipalConfig`, `RoleMappingRule`. `assemble` and `servingSurface` stay internal.

## Documented v2 changes

Every existing v1.1 test whose expectation changed. Tests that only moved from the private handler map to an SDK 2.x client, with the same assertions, are not listed. `test/build.test.ts` shows +289/−423 lines because the verbose request scaffolding (`getHandler`, `makeExtra`, request objects) became one-line client calls; no assertion was dropped without a replacement.

**`test/build.test.ts`**

| # | Test (before → after) | Before | After | Reason |
|---|---|---|---|---|
| 1 | "returns MCPackServer with server and handle properties" → "the assembly returns a handle with destroy(), stats() and getAnalytics()" (Task 2), plus "returns exactly { handle, serveStdio, createHttpListener }" (Task 3) | `result.server` defined; `handle.destroy` and `stats` functions | The handle has `destroy`, `stats` and `getAnalytics`. `createMCPackServer` returns exactly the three keys, frozen, with no `server` | No single server any more (Q4, D-17-04) |
| 2 | "tools/list returns exactly one tool named search_tools" → "… exactly search_tools and call_tool" | 1 tool | `['search_tools', 'call_tool']`; `query` still in the schema | D-17-08 |
| 3 | "tools/call with search_tools returns search results" → "…; a session handle appears only with a session" | `session_id === 'session-1'` | No `session_id`. Without a session, no `session_handle`. With an implicit session, a stable `ses_…` handle | D-17-23, D-17-24 |
| 4 | "tools/call routes to correct handler by tool name" | `email: 'a@b.com'` | `email: 'a@example.com'` (same result) | Test data must not use a real domain (carried 7) |
| 5 | "handler receives MCPackHandlerContext with toolName, sessionId, role" → "… toolName, principal, role and signal" | `sessionId === 'session-ctx'` | Exactly four keys; the principal is the static `stdio` principal; role `admin`; an `AbortSignal` | D-17-19, R-1 |
| 6 | "duplicate tool names warn and last definition wins" → "duplicate tool names are refused at setup, before the embedding provider is called" | A warning; the second handler runs | `createMCPackServer` throws `MCPack: tool name "dupe_tool" appears more than once. Tool names must be unique.` and the provider is not called | Carried 4: the engine indexed the first, the gate ran the last |
| 7 | "successful tools/call marks tool as loaded in session" → "IH-5: a successful tools/call does not mark a tool as loaded; only a search that delivers its schema does" | Search, call, search: `loaded: true`, credited to the call | Call first, then search: `loaded: false` with the schema. Search again: `loaded: true` | D-17-24 |
| 8 | "stats() returns correct session and tool counts" | A search on transport session `new-session` → 1 session | A search without a session → 0; with `session_handle: 'new'` → 1 | D-17-24 |
| 9 | "destroy() cleans up session registry" | Session created by a transport session ID | Session created with `session_handle: 'new'`; `destroy()` → 0 (same assertion) | No transport session IDs (R-1) |
| 10 | "warns when defaultRole is not defined in roles config" → "a defaultRole that is not defined in roles config is refused at setup" | A warning | Throws `MCPack: the static principal's role "nonexistent" is not defined in config.roles.` | Carried 3 (17-12 `validateStaticConfig`) |
| 11 | "session ID falls back to __stdio__ when absent from extra" → "the handler context has no session ID; the caller is the stdio static principal" | `ctx.sessionId === '__stdio__'` | No `sessionId` property; the principal is the static `stdio` principal | R-1, Q4 |
| 12–15 | "defaultRole \"%s\" that is not an own role warns, sees no tools and does not crash" (`constructor`, `toString`, `__proto__`, `hasOwnProperty`) → "RR-2: defaultRole \"%s\", the name of an Object.prototype member, is refused at setup" | A warning, an empty search, `Unknown tool` on a call | Throws `MCPack: config.defaultRole is "<name>", the name of an Object.prototype member, which MCPack refuses as a role name.` | RR-2 via 17-12 `staticConfigFromDefaultRole` (carried 3) |

**`test/analytics-integration.test.ts`** (build-mode tests only; the wrap-mode blocks stay on the legacy path until 17-14)

| # | Test | Before | After | Reason |
|---|---|---|---|---|
| 16 | "WR-02 regression (build mode): … does NOT markToolLoaded" | Checked without any session, so `loaded: false` could not have been otherwise | Same assertions (`loaded: false`, schema present), now over an implicit session, so the check means something | D-17-24; keeps the test meaningful |
| 17 | "Pr6: tools/list returns exactly one tool, name === \"search_tools\"" → "… exactly the standard surface, search_tools and call_tool" | Length 1, `search_tools` | Length 2, `['search_tools', 'call_tool']` | D-17-08 |
| 18 | "WR-03 #1 (build mode, admin wildcard)" | `['search_tools']` | `['search_tools', 'call_tool']` (the literal `response.tools.map((t) => t.name)` pattern kept) | D-17-08 |
| 19 | "WR-03 #2 (build mode, reader subset)" | `['search_tools']`; `tool1` absent | `['search_tools', 'call_tool']`; `tool1` still absent | D-17-08 |

**Unchanged in meaning:** analytics events, the privacy invariants Pr1–Pr5, dead-tool detection, role checks, refusal texts and the config-snapshot tests. The other 10 build-mode analytics tests (14 in all), and every build test not in the table, run the same assertions through the SDK client.

## projectCallToolResult (carried 5)

- **Planning gap.** The projection is a method on the SDK `Server` and depends on the connection's era. Only the `tools/call` handler in `src/gate.ts`'s `newServer` has both the server and the result, and `src/gate.ts` is not in 17-13's `files_modified`. I asked; the lead approved the one-line change, as its own commit (`b0c168c`). The alternative, re-registering `tools/call` from `src/serve.ts`, would have duplicated the gate's handler wiring.
- **The change.** `server.projectCallToolResult(await callTool(…), undefined)`.
  - The advertised schema is `undefined` because MCPack's `tools/list` never advertises a user tool's `outputSchema`.
  - Both eras: a non-object `structuredContent` gains a JSON text block when it has none.
  - 2025 era: the value is also wrapped as `{ result }`.
  - 2026-07-28: the value is kept, and the SDK adds its own `resultType` and `_meta` envelope.
- **Why.** On a 2025-era connection, an SDK 2.x client rejected an unprojected array or number `structuredContent` with "Invalid tools/call result".
- **Tests (`test/serve.test.ts`, over stdio).** Clients: an SDK 2.x client pinned to 2026-07-28, a 2025-era SDK 2.x client and an SDK 1.x client.
  - **Matrix.** Array, number and object `structuredContent`, directly and through `call_tool`, checked on the bytes the server sent, and for SDK 2.x clients also on the parsed result. Direct and `call_tool` bytes are identical.
  - **Before and after.** A control server runs the same `gate.callTool` without the projection. A denial (direct and through `call_tool`), an unknown name, a reserved name, the shape error, the failure text (direct and through `call_tool`), plain text and a search are byte-identical to the control for every client. So 17-11's parity guarantees are unaffected.
  - At floor 1.0.0 the SDK 1.0.0 client passes the same checks.
- **Mutation.** Each of these fails 3 tests:
  - the projection removed;
  - `call_tool` results left unprojected;
  - a non-object advertised schema instead of `undefined`.
- **QA observation O1.** A handler result with invalid content items still becomes an SDK `-32602 Invalid tools/call result` error, with about 3.4 KB of validator output and none of the handler's values. The projection runs before that validation and doesn't change it. Normalising it into a `Tool failed` result is left open, for 17-14, which has the same question for wrapped servers, or 17-21.

## Decisions for CTO review

1. **Stdio identity (carried 2).** The plan refuses `serveStdio` without a static principal; your two preferences refine that.
   - **`allowAll: true` with no identity config** gets a built-in local principal: the `defaultRole` shorthand's identity (`static`/`stdio`/`local`) with **no role**. Under `allowAll` the role doesn't matter, and analytics events carry role `''`, as v1.1 without `defaultRole` did.
   - **Roles with no static principal and no `defaultRole`** are refused when `serveStdio` is called, with `MCPack: stdio serving needs identity.static or defaultRole. Without a static principal, every stdio call would be refused.` It is not refused in `assemble`, because a roles-plus-verifier HTTP-only server legitimately has neither.
   - **`allowAll` with an identity config but no static principal** is refused the same way.
2. **Duplicate tool names (carried 4, agreed).** Refused in `createMCPackServer`, before `createBuildBackend`, and in `assemble` for any backend. `createBuildBackend` keeps its warning, so 17-11's tests are unchanged.
3. **Projection (carried 5):** `server.projectCallToolResult(result, undefined)` in the gate (section above). QA O1 is still open.
4. **W5-L1:** the gate's principal check is the identity hook's own `isUsablePrincipal`, now exported from `src/identity/resolver.ts`, not a second check.
5. **W5-L2:** a returned Proxy whose trap throws an `Error` keeps that message, as the rule for a thrown `Error` says.
6. **Exports (carried 6):** exactly the plan's list.
   - **Not exported:** `TenantMode`, `PersonSource` and `IssuerMetadata`. Users can reach them as parts of `IdentityConfig`.
   - **Kept internal:** `createRoleMapping`, `createIdentityRuntime` and the static helpers. The config takes rules, a `RoleMapping` function or a static configuration directly.
7. **Option objects refuse unknown keys:** `config.stdio` (checked in `assemble`), the `serveStdio` options and the `createHttpListener` options. `serveStdio` also refuses `input` or `output` that is not a stream before anything is minted; such a connection otherwise kept its pinned handle until someone called `close()`.
8. **stdio serves the static principal only.** A custom `identity.resolver` is not consulted for stdio, as the plan says.
9. **A static principal next to a verifier.** With `identity.verifier`, `identity.resources.mcp` and a static principal all configured, HTTP serves verified tokens, and the static principal stays stdio-only; nothing is refused. SR-2 and SR-3 fire only when HTTP would otherwise have no verifier.
10. **`handle.destroy()`** stops the engine and closes the backend without waiting, ignoring a rejection. It does not close open stdio connections or HTTP listeners; their owners close those.
11. **`Assembled` carries four fields the plan's interface does not list:** `mode`, `identity`, `stdioPrincipal` and `stdio`; all internal. `assertUniqueToolNames` is exported from `serve.ts`, not from the package entry, for `build.ts`.
12. **`build.ts` repeats the v1.1.1 name, version and tools checks that `assemble` also makes,** to keep v1.1.1's order. Mutant B2 shows the repeat is equivalent.
13. **`validateRoleConfig` cleanup** is left for 17-21, because `src/roles.ts` is not in this plan's files.
14. **For 17-21's docs (QA O2):** a handler's own `Error` message reaches the client as `Tool "x" failed: <message>` (v1.1.1 behaviour). A handler that puts secrets in its error messages exposes them.

## Acceptance criteria

| Criterion | Result |
|---|---|
| T1: `-t "SR-2\|SR-3\|SR-6\|IE-11\|stdio smoke\|IH-4\|http smoke"` passes with each name present | PASS (16 tests; every name present) |
| T1: typecheck passes; the commit's diff does not include `src/build.ts` | PASS (`13d0737`: `src/serve.ts`, `src/types.ts`, `test/serve.test.ts`) |
| T1: the legacy `test/build.test.ts` still passes unchanged | PASS at `13d0737` |
| T2: `grep -n "_requestHandlers\|makeExtra" test/build.test.ts` prints nothing | PASS |
| T2: both suites pass with the same or a documented count | PASS (build 58 → 58 at Task 2, plus 3 temporary; analytics 24 → 24) |
| T2: every changed assertion has a row | PASS (rows 1–19) |
| T3: no `@modelcontextprotocol/sdk`, `_requestHandlers` or `markToolLoaded` outside comments in `build.ts`, `serve.ts`, `types.ts` | PASS (0) |
| T3: `dist/index.d.ts` contains `createHttpListener`, `serveStdio`, `MCPackHttpListener`, `IdentityConfig`, `RoleMappingRule`, `ToolDefinition` | **PARTIAL.** The four type names are there. `createHttpListener` and `serveStdio` are members of the exported `MCPackServer`, declared in `dist/types.d.ts`, which `index.d.ts` re-exports. `tsc` does not bundle declarations |
| T3: `npm run test:coverage` at or above 99% | PASS (99.95%) |
| T3: public type changes and changed v1.1 assertions listed | PASS (above) |
| Truths: `{ handle, serveStdio, createHttpListener }`, built once; stdio implicit session for the connection's lifetime; HTTP refusals; startup refusals; handler context; each commit green | PASS |

## Mutation check

`src/serve.ts` or `src/build.ts` was changed one mutant at a time. `test/serve.test.ts`, `test/build.test.ts` and `test/analytics-integration.test.ts` were run each time, and the file was restored from memory. The run was on `860a00f`; `src/serve.ts` and `src/build.ts` are byte-identical at `b0c168c`, and later commits only add tests. The W5 and projection mutants are in their sections above.

| Mutant | Fails |
|---|---|
| A1 the gate mode not validated | 2 |
| A2 the name check dropped | 2 |
| A3 the version check dropped | 2 |
| A4 an empty tool list accepted | 2 |
| A5 duplicate names not refused in `assemble` | 1 |
| A6 reserved names left to the gate, after the engine (so after the embedding call) | 3 |
| A7 `defaultRole` with `identity` accepted | 1 |
| A8 the static config not checked against the roles | 3 |
| A9 the issuers' allowlisted claims not collected | 1 |
| A10 `config.stdio` not validated | 5 |
| A11 the gate gets a different role snapshot (carried 1) | 15 |
| A12 a static principal's configured role ignored | 22 |
| S1 `serveStdio` without a principal not refused | 2 |
| S2 no built-in principal for `allowAll` | 17 |
| S3 the built-in principal even with an identity config | 1 |
| S4 the implicit session not pinned | 1 |
| S5 the implicit session never released | 3 |
| S6 the implicit session not given to the server | 2 |
| S7 `implicitSession: false` ignored | 1 |
| S8 `maxMessageBytes` not passed to the transport | 1 |
| S9 stdio streams not checked | 2 |
| S10 the transport's close does not release the session | 1 |
| H1 the static principal over HTTP not refused (SR-2, SR-3) | 2 |
| H2 a missing verifier not refused | 1 |
| H3 a missing mcp resource not refused | 1 |
| H4 the factory ignores the edge's principal | 3 |
| H5 the token reaches the handler (inside the principal) | 2 |
| H6 `authenticate` accepts any caller | 4 |
| H7 `allowedHosts` not forwarded | 5 |
| H8 listener options not checked | 1 |
| B1 build mode lets duplicate names through | 1 |
| B2 `build.ts`'s own name check dropped | **0: equivalent** (`assemble` repeats it with the same text; decision 12) |

`assertStaticAllowed({ transport: 'stdio', endpoint: 'mcp', … })` in `serveStdio` never throws, because only HTTP and the approver endpoint are refused. The plan asks for the call, so it stays, but it is not a separate mutant.

## Other checks (on `b0c168c`)

- **Floor 1.0.0 (CI recipe).** Ran `npm install --no-save @modelcontextprotocol/sdk@1.0.0`: typecheck 0 errors, then `npm test` gave 1813 passed and 1 skipped. The skip is the expected one, IG-3's SDK 1.x case in `test/http-edge.test.ts`; nothing new. Restored with `git checkout package-lock.json && npm ci`: the SDK is back to 1.32.2 and the tree is clean.
- **Strict test-file typecheck (throwaway tsconfig, not committed).** It extends the root strict config over `src`, `test` and `packages/*/{src,test}`, with `typeRoots` set to the repository's own.
  - This branch reports 20 errors; a clean checkout of `5d4b63f` reports 22.
  - The two that went away are the implicit-`any` `t` parameters in the two build-mode WR-03 tests, which are typed now.
  - No new errors at any commit.
- **Private names and absolute paths.** For every changed file, every commit message and this summary: private names 0, the board owner's handle 0, absolute local paths 0.

## Deviations from Plan

**1. [Lead-approved scope] Files outside `files_modified`:**
- `src/gate.ts`: W5-L1 and the projection;
- `src/identity/resolver.ts`: one `export` for `isUsablePrincipal`, W5-L1;
- `test/gate.test.ts`: W5 tests added, none changed.

**2. [Process] A temporary legacy block in Task 2 (`03b76a6`).** Task 2 moved every build-mode test onto the assembly while `src/build.ts` still held its v1.1 body. Nothing then exercised `build.ts`, and the coverage gate fell to 97.32%. To keep that commit green, three tests drove the legacy `createMCPackServer` through the SDK 1.x client and `InMemoryTransport`. They used public APIs only, with no `_requestHandlers` or `makeExtra`. Task 3 deleted them together with the legacy body.

**3. [Fail-closed] stdio streams checked up front** (decision 7). The unreachable `try/catch` was removed, and the handle is now minted after the transport exists.

**4. [Process] History rebuilt** to put the QA fixes first, as the lead asked (see "Task Commits").

**5. [Criterion] `dist/index.d.ts`** cannot contain the member names (see "Acceptance criteria").

## Issues Encountered

- **The first fetch-face test got 403.** The test sent its request to the audience's host, which the listener's `allowedHosts` did not include. That is the Host check working as designed; the test now uses `127.0.0.1`.
- **The first oversized-stdio test timed out.** The fixed error line carries `id: null`, so the client's own request never gets an answer. The test now writes a raw oversized line and checks the wire.
- **The first projection sanity check raced.** It sent its calls concurrently, so the last bytes on the wire were not each call's own. The check now collects the bytes inside the sequential loop. The byte comparisons themselves were sequential and passed from the start.
- **A post-commit `graphify` hook** rebuilds `graphify-out/`, which is ignored, so nothing extra was staged.

## User Setup Required

None - no external service configuration required.

## Next Phase Readiness

- **17-14 (wrap mode).**
  - Build the wrap backend and its tool definitions, then `servingSurface(assemble(config, { backend, toolDefinitions, serverInfo }))`. `assemble` already refuses duplicate names and applies `validateStaticConfig`; delete the interim `defaultRole` warning in `src/wrap.ts`.
  - The gate already projects wrapped results and refuses unusable principals.
  - Port the wrap-mode blocks of `test/analytics-integration.test.ts`, remove the engine's legacy methods, and decide QA O1 for wrapped servers.
- **17-16 and 17-17** can drive `createHttpListener` and `serveStdio` from `createMCPackServer`. `MCPackHttpListener.fetch` serves the endpoint in process.
- **17-21:**
  - the upgrade notes from "Public API changes";
  - `validateRoleConfig` cleanup;
  - docs for `allowAll`'s built-in stdio principal, the stdio refusal message, and QA O2 (handler error messages reach clients).

## Self-Check: PASSED

- `src/serve.ts` and `test/serve.test.ts` exist.
- `git log --oneline 5d4b63f..HEAD` lists `a451e7e`, `95f7449`, `13d0737`, `03b76a6`, `e0124f5` and `b0c168c` on the local branch `feat/17-13` (not pushed).
- Every acceptance criterion and must-have truth was re-run (table above).
- Plan verification `npm run typecheck && npm run build && npm run test:coverage` on `b0c168c`: exit 0, 1814 tests, 99.95%.

---
*Phase: 17-sdk-2-x-port-and-identity-foundation*
*Completed: 2026-12-06*
