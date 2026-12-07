---
phase: 17-sdk-2-x-port-and-identity-foundation
plan: 17
subsystem: testing
tags: [both-eras, two-principal, sdk-2x, sdk-1x, stdio, streamable-http, wrap-mode, build-mode, session-handles, server-discover, integration-test, sc1]

# Dependency graph
requires:
  - phase: 17-sdk-2-x-port-and-identity-foundation (plan 17-14)
    provides: "mcpack(server, config) on SDK 2.x with the same serving surface as build mode"
  - phase: 17-sdk-2-x-port-and-identity-foundation (plan 17-13)
    provides: "createMCPackServer with serveStdio and createHttpListener"
  - phase: 17-sdk-2-x-port-and-identity-foundation (plan 17-16)
    provides: "the loopback HTTP identity setup pattern (kit issuer, OIDC verifier, listener on 127.0.0.1:0)"
  - phase: 17-sdk-2-x-port-and-identity-foundation (plan 17-03)
    provides: "the test identity kit (startIssuerServer, TestIssuer) and test/support/line-transport.ts"
provides:
  - "test/support/clients.ts: CLIENT_KINDS, connectHttp, connectStdio, assertEra; every connect asserts the negotiated protocol (F-7)"
  - "test/eras.test.ts: roadmap success criterion 1 end to end (IE-1 to IE-5, IE-11, IH-2 and IH-4 end to end), 51 tests"
affects: [17-18, 17-21, phase-18]

# Tech tracking
tech-stack:
  added: []
  patterns:
    - "Every client connect asserts its negotiated protocol; SDK 1.x reads the initialize result off the wire so the check also runs on SDK 1.0.0"
    - "SDK 1.x HTTP cells skip themselves on SDK versions without a Streamable HTTP client (CI's 1.0.0 floor)"
    - "2026-07-28 results are compared without their _meta envelope, which is asserted separately per era"

key-files:
  created:
    - test/support/clients.ts
    - test/eras.test.ts
  modified: []

key-decisions:
  - "The SDK 1.x client's expected protocol is that SDK's own LATEST_PROTOCOL_VERSION: 2025-11-25 at the locked 1.32.2, 2024-11-05 on CI's 1.0.0 floor"
  - "IE-5 counts index builds with vi.mock on src/index-builder.js (the gate.test.ts pattern), not vi.spyOn on the ESM namespace"
  - "IE-4 sends the raw 2026-07-28 server/discover request with its _meta envelope and the MCP-Protocol-Version and Mcp-Method headers"

patterns-established:
  - "Two-principal runs: both clients connected and driven with Promise.all, one full run per principal"

requirements-completed: [REQ-v2-sdk2-both-eras, REQ-v2-engine-once, R-1, R-21, REQ-v2-v1-compat]

# Metrics
duration: 20min
completed: 2026-12-07
---

# Phase 17 Plan 17: The SC1 two-principal proof Summary

**Roadmap success criterion 1 now holds end to end. Two principals with different roles each see and call only their own role's tools. This holds through SDK 2.x clients pinned to 2026-07-28, SDK 2.x clients in legacy mode and SDK 1.x clients, over stdio and Streamable HTTP, in build mode and in wrap mode. Every connect asserts its negotiated protocol, so a silent era fallback fails the test. A foreign session handle is answered exactly like an unknown one. Two clients of one principal each get schemas. Identity never comes from `clientInfo`, and no `Mcp-Session-Id` is minted. `server/discover` is answered on both transports. Each app builds its index once. No product defect was found.**

## Performance

- **Duration:** about 20 min
- **Started:** 2026-12-07T07:00Z
- **Completed:** 2026-12-07T07:20Z
- **Tasks:** 2 of 2
- **Files:** 2 created, 0 modified (plus this summary)

## Accomplishments

### Task 1: `test/support/clients.ts`

- **Contracts from the plan's interfaces block:**
  - `ClientKind`;
  - `CLIENT_KINDS` (`sdk2-modern`, `sdk2-legacy`, `sdk1`);
  - `connectHttp(kind, url, token, opts?)`;
  - `connectStdio(kind, serve, opts?)`;
  - `ConnectedClient` (`kind`, `protocol`, `listTools`, `search`, `call`, `close`).
- **Era assertion (F-7).** `assertEra` throws unless the negotiated protocol is the kind's own.
  - **SDK 2.x:** `client.getNegotiatedProtocolVersion()`.
  - **SDK 1.x:** the `protocolVersion` of the `initialize` result the client accepted, read off the wire by hooking the transport's `onmessage`.
    - If the transport also recorded a version, the two must agree. On HTTP the SDK's transport records it in `protocolVersion`; on stdio a `RecordingLineTransport` subclass records what `setProtocolVersion` receives.
    - SDK 1.0.0 calls no `setProtocolVersion`, so the wire is the one source that works on every 1.x version.
- **Tokens and clientInfo.** Tokens go in `requestInit.headers`. `clientInfo` defaults to `{ name: 'eras-<kind>', version: '1' }` and can be overridden.
- **No `as any`.** The modern client's options are a typed `ClientOptions`.
- **Additive exports** (see Deviations 3):
  - `EXPECTED_PROTOCOL`, `SDK1_HTTP_AVAILABLE` and `assertEra`;
  - the `ToolResult` and `SearchResponse` types;
  - an `onResponse` option on `connectHttp`;
  - `token` may be `undefined`, for IE-3.

### Task 2: `test/eras.test.ts` (51 tests, about 1.1 s)

**Setup:**
- one kit issuer (person claim `oid`) and one OIDC verifier for the file;
- roles `alpha` (`a1`, `a2`) and `beta` (`b1`), where every tool description shares "widget";
- `roleMapping`: subject `alice` to `alpha`, `bob` to `beta`; `carol` is unmapped.

Per mode, three apps:
- **HTTP:** `identity.resources.mcp = AUDIENCE_MCP` and the verifier, served by `createHttpListener({ allowedHosts: ['127.0.0.1'] })` on `127.0.0.1:0`.
- **Two stdio apps** that differ only in `identity.static` (`operator-a`/`alpha` and `operator-b`/`beta`).

Wrap mode uses `mcpack()` around a new SDK 2.x `McpServer` with the same three tools. There is also an `allowAll` app on HTTP and on stdio.

| Test | What it proves |
|---|---|
| **IE-1** (12: 2 modes × 2 transports × 3 kinds) | alice and bob (HTTP), or the alpha and beta static apps (stdio), connect and run concurrently. Each checks:<br>• the negotiated protocol;<br>• `tools/list` is `['search_tools', 'call_tool']`;<br>• `search_tools` returns exactly its own role's tools, with `total_available` equal to its role's count;<br>• its own tools run, directly and through `call_tool`;<br>• the other role's tools, and a name no role has, give `{ content: [{ type: 'text', text: 'Unknown tool: <name>' }], isError: true }`, directly and through `call_tool`.<br>A 2026-07-28 client's results carry `_meta` with exactly the server info; a 2025-era client's carry none. On HTTP, every response's `Mcp-Session-Id` is null. |
| **IH-2 (e2e)** (3 kinds, HTTP) | alice mints `session_handle: 'new'`. bob sending alice's handle gets full schemas and a fresh handle, identical (apart from the handle value) to what he gets for an unknown `ses_…` handle. alice's handle still elides for her afterwards, so the replay neither used nor disturbed it. |
| **IH-4 (e2e)** (3 kinds, HTTP) | Two clients with the same token, without handles: four searches, all in full, none carrying a handle. With their own handles: the first client's second search elides, and the second client's first search is still in full, under a different handle. |
| **IH-4 (e2e)** (3 kinds, stdio) | The implicit session elides on a connection's second search. A second connection with the same static principal starts with nothing delivered, under another handle. |
| **IE-2** (3 kinds, HTTP) | The same token with two different `clientInfo` values gives an identical `whoami` principal. Two tokens (alice, bob) with the same forged `clientInfo` (`name: 'alice'`) give different subjects, `budgetKey`s and `userKey`s. No response carries `Mcp-Session-Id`. |
| **IE-2** (3 kinds, stdio) | A plain and a forged `clientInfo` are both served as the static principal. |
| **IE-3** (3 kinds) | Without a token, the connect rejects. Every response was 401, and none carried `Mcp-Session-Id`. This covers both 2025-era kinds, and the 2026-07-28 kind as well. |
| **IE-4** (2 modes × 2 transports) | A raw 2026-07-28 `server/discover`, sent through the HTTP edge with a token and through the line transport, gets `supportedVersions` containing `2026-07-28`, `tools` capabilities, and the server info in `_meta`. |
| **IE-5** (2 modes) | `buildIndex` runs exactly once when the HTTP app is created and once when the stdio app is created. It then runs zero times across at least 50 HTTP requests for each client kind (alternating alice and bob) and 10 stdio connections that cycle through the kinds. |
| **IE-11** (6 + 6 + 3) | `tools/list` is exactly `['search_tools', 'call_tool']` in every case:<br>• for a mapped principal and for an unmapped one (carol), in both modes over HTTP; the unmapped principal finds nothing (`total_available: 0`) and gets `Unknown tool` for `a1` and, through `call_tool`, for `b1`;<br>• on the `allowAll` app over both transports, where search finds all three tools;<br>• for a static principal over stdio. |

## Task Commits

1. **Task 1: four-way client matrix** - `5a6c5d5` (test). File: `test/support/clients.ts`. Gives every later test a client of any kind that cannot silently fall back to the wrong era.
2. **SDK 1.0.0 floor fix** - `af18e49` (test). File: `test/support/clients.ts`. SDK 1.0.0's `Client` constructor reads `options.capabilities` and throws without an options object, so the SDK 1.x client is now built with `{ capabilities: {} }` (as `test/serve.test.ts` does). Found by the CI floor recipe.
3. **Task 2: both-eras suite** - `5ce44b1` (test). File: `test/eras.test.ts`. Proves roadmap success criterion 1 (IE-1 to IE-5, IE-11, IH-2 and IH-4 end to end).

**Plan metadata:** the `docs(17-17)` commit that adds this summary. `STATE.md`, `ROADMAP.md` and `REQUIREMENTS.md` are not touched.

## Verification

| Check | Result |
|---|---|
| Task 1 verify: the one-off `tsc --strict … test/support/clients.ts` | exit 0 |
| `test/support/clients.ts` exports `CLIENT_KINDS`, `connectHttp`, `connectStdio` | yes |
| `grep -c "getNegotiatedProtocolVersion\|assertEra" test/support/clients.ts` (≥ 2) | 6 |
| `npx vitest run test/eras.test.ts` | 51 passed, about 1.1 s of tests (stable over 4 runs) |
| `-t "IE-1"` | 27 passed. The filter also matches the 15 IE-11 tests, so this is 12 IE-1 tests (2 modes × 2 transports × 3 kinds) plus 15 IE-11 |
| `-t "IE-2\|IE-3\|IE-4\|IE-5\|IE-11\|IH-2\|IH-4"` | 39 passed, every prefix present |
| `npm run typecheck` | pass |
| `npm run build` | pass |
| `npm run test:coverage` | 30 files, **1970 tests** (1919 + 51), all pass; **statements 99.9% (2142/2144)**, branches 99.26%, functions 99.41%, lines 100% |
| CI floor 1.0.0 recipe (`npm install --no-save @modelcontextprotocol/sdk@1.0.0`, typecheck, `npm test`) | typecheck pass; **1960 passed, 10 skipped** (the existing IG-3 SDK 1.x HTTP case, plus this plan's 9 SDK 1.x HTTP cells). On 1.0.0 the SDK 1.x stdio cells negotiate and assert `2024-11-05`. Restored with `npm ci` (SDK 1.32.2 again); `package.json` and `package-lock.json` unchanged |
| Strict typecheck of the changed test files (scratch tsconfig with the project's compiler options, `types: ["node"]`, files `test/support/clients.ts` and `test/eras.test.ts` and what they import) | 0 errors |
| Privacy: the private-terms list and the absolute-path pattern | 0 hits on both files and on every commit message |

### Mutation checks

The plan asks for none. These show that the suite can fail. Each mutation was applied, `test/eras.test.ts` was run, and the file was restored from a backup (`git status` was clean on `src/` afterwards).

| Mutation | Result |
|---|---|
| `src/handles.ts`: the owner check dropped, so a foreign handle is accepted | 3 failed (IH-2, one per kind) |
| `test/support/clients.ts`: the modern client not pinned (a silent fallback to 2025-11-25) | 16 failed (every `sdk2-modern` connect) |
| `test/support/clients.ts`: SDK 1.x expected era set to `2024-11-05` | 16 failed (every `sdk1` connect) |
| `src/serve.ts`: one implicit stdio session shared by every connection | 3 failed (IH-4 stdio, one per kind) |
| `src/core.ts`: the index rebuilt on every `search_tools` call | 2 failed (IE-5, both modes) |
| `src/serve.ts`: unmapped principals fall back to `alpha` | 6 failed (IE-11 unmapped, 2 modes × 3 kinds) |
| `src/serve.ts`: every HTTP principal is `alpha` | 27 failed |

## Decisions Made

- **SDK 1.x expected era.** The expected era for the SDK 1.x client is that SDK's own `LATEST_PROTOCOL_VERSION`. This is `2025-11-25` at the locked version, as the plan states, and `2024-11-05` on CI's 1.0.0 floor. A fixed `2025-11-25` would fail every SDK 1.x stdio cell in the floor job. Comparing against the client's own latest still catches a fallback.
- **IE-5 counting.** IE-5 counts builds with `vi.mock('../src/index-builder.js')`, wrapping the real `buildIndex` in `vi.fn` as `test/gate.test.ts` does. `vi.spyOn` on an ESM namespace cannot redefine the export.
- **IE-2 apps.** IE-2 uses its own small build-mode apps with a `whoami` tool, so the IE-1 apps keep exactly three tools and "only its own role's tools" is an exact-set assertion.

## Deviations from Plan

**1. [Necessary] SDK 1.x expected protocol.** See Decisions. `EXPECTED_PROTOCOL.sdk1` is the installed SDK 1.x's `LATEST_PROTOCOL_VERSION` rather than the literal `'2025-11-25'`. At the lockfile's version the two are the same.

**2. [Necessary] How SDK 1.x's era is read.** The plan says to use the transport's `protocolVersion` after connect.
- That is used where it exists (the SDK's HTTP transport), as a cross-check.
- The primary source is the wire `initialize` result. `LineClientTransport` has no `protocolVersion`, and SDK 1.0.0 never calls `setProtocolVersion`.
- `test/support/line-transport.ts` is not changed: a subclass in `clients.ts` adds the recording.

**3. [Additive] Contracts beyond the interfaces block**, all backwards compatible with it:
- exports `EXPECTED_PROTOCOL`, `SDK1_HTTP_AVAILABLE`, `assertEra`, `ToolResult`, `SearchResponse`, `ConnectOptions`, `HttpConnectOptions` and `StdioServe`;
- `connectHttp` accepts `token: undefined` (no `Authorization` header, for IE-3) and an `onResponse` hook (for the `Mcp-Session-Id` checks);
- `search` and `call` return typed results instead of `any`;
- `ToolResult` has an optional `_meta`.

**4. [Necessary] A separate fix commit for the SDK 1.0.0 floor** (`af18e49`). The Task 1 code built the SDK 1.x client without options, which SDK 1.0.0 rejects. The floor recipe found this before Task 2 was committed.

**5. [Additive] Tests beyond the behaviour list:**
- IE-3 also covers the 2026-07-28 client;
- IE-4 runs in both modes;
- IE-2 has a stdio case;
- IE-11 also checks that the unmapped principal finds and can call nothing;
- IE-1 also calls a name no role has.

**6. [Process] TDD.** Both tasks test behaviour that already existed, so there was no RED run against the product. The mutation table shows each group of tests can fail.

**7. [Process] Shell.** `. "$HOME/.nvm/nvm.sh" && nvm use 22.23.3`, as instructed, instead of the plan's `nvm use 22`.

**Total deviations:** 7. **Impact:** none on the plan's contracts. Every interface in the block exists with the stated signature; the additions are optional.

## Issues Encountered

No product defect was found. Three behaviours are worth knowing for 17-18, 17-21 and Phase 18:

- **`server/discover` is a 2026-07-28 method only.** Without the 2026-07-28 `_meta` envelope, both transports answer `server/discover` with JSON-RPC `-32601 Method not found`. Over HTTP, the 2026-07-28 request also needs the `MCP-Protocol-Version: 2026-07-28` and `Mcp-Method: server/discover` headers. Without `Mcp-Method` the SDK answers 400 (`-32020`, headers and body disagree). This is SDK 2.x behaviour, not MCPack's. IE-4 sends what the SDK's own 2026-07-28 client sends.
- **2026-07-28 tool results carry `_meta['io.modelcontextprotocol/serverInfo']`.** In wrap mode this is the wrapped server's name and version. A test comparing whole results with `toEqual` across eras must allow for it; `expectResult` in `eras.test.ts` does.
- **`-t "IE-1"` also matches `IE-11`**, so the plan's acceptance filter counts 27 tests, not 12.

## User Setup Required

None.

## Next Phase Readiness

- **17-18** (passthrough and canary) and **Phase 18** can import `CLIENT_KINDS`, `connectHttp` and `connectStdio` from `test/support/clients.ts` and inherit the era assertion. Gate SDK 1.x HTTP cells with `SDK1_HTTP_AVAILABLE`.
- **17-21 (docs):** if the docs show a raw `server/discover` call, they need the envelope and the two headers noted above.

## Self-Check: PASSED

- Both files in `files_modified` exist. `git diff --name-only fa40844..HEAD` lists only them and this summary.
- Commits `5a6c5d5`, `af18e49` and `5ce44b1` are on the local branch `feat/17-17`, which is not pushed.
- Every acceptance criterion of Tasks 1 and 2 was re-run on the final HEAD, and all pass (table above).
- Plan-level verification: `npx vitest run test/eras.test.ts` is green, and so is the full suite with coverage at 99.9% statements.

---
*Phase: 17-sdk-2-x-port-and-identity-foundation*
*Completed: 2026-12-07*
