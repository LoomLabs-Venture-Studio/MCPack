---
phase: 17-sdk-2-x-port-and-identity-foundation
plan: 08
subsystem: transport
tags: [http-edge, ingress, node-http, oauth, rfc-9728, token-passthrough, byte-limits, dns-rebinding, mcp-sdk-2, av-4]

# Dependency graph
requires:
  - phase: 17-sdk-2-x-port-and-identity-foundation
    provides: "17-02: Principal (src/contracts.ts)"
  - phase: 17-sdk-2-x-port-and-identity-foundation
    provides: "17-04: readLimitedBody, decodeUtf8Strict, IngressScan, noopScan and the fixed error bodies (src/transport/ingress.ts), after the QA fix round"
provides:
  - "src/transport/auth-info.ts: PRINCIPAL_KEY, REDACTED_TOKEN, tokenFreeAuthInfo, principalFromAuthInfo"
  - "src/transport/http-edge.ts: createHttpEdge (node:http listener and in-process fetch face over the same checks) and createHttpServer (requestTimeout and headersTimeout set)"
  - "test/http-edge.test.ts: IG-1 to IG-6, IG-8 (HTTP), IG-9, IV-14 (response shape), AV-4 (HTTP part), fetch-face parity, answers before the body, auth-info units, the missing-peer error"
affects: [17-13, 17-15, 17-16, 18]

# Tech tracking
tech-stack:
  added: []
  patterns:
    - "Authenticate before reading the body: a caller without a valid token never has its body read, buffered or parsed"
    - "Answers sent before the body is read close the connection gracefully: FIN after the answer, a short linger that discards input, then destroy"
    - "Raw request bytes live only in a helper frame that returns before the hand-off, so only the parsed value is held while the SDK works"
    - "The SDK gets a duck-typed request whose stream throws if iterated, plus parsedBody, so any SDK read of the body fails loudly"
    - "Token-free AuthInfo: token is a fixed marker, the frozen Principal rides in extra['mcpack/principal'], and it must read back out before the hand-off"

key-files:
  created:
    - src/transport/auth-info.ts
    - src/transport/http-edge.ts
    - test/http-edge.test.ts
  modified: []

key-decisions:
  - "CTO review: authenticate before reading the body; the body is parsed once, after authentication"
  - "Every answer sent before the body is read carries Connection: close; on the Node face the socket lingers up to 2 s, discarding input, so the client receives the whole answer"
  - "Allowed origins are hostnames, in the SDK's validateOriginHeader convention; the default is the resource URL's hostname, plus the loopback names when it is loopback (accepted by the CTO)"
  - "Valid JSON that is not an object is refused with -32600; authenticate returning anything but a frozen principal is a 401 (accepted by the CTO)"

patterns-established:
  - "HTTP edge check order: Host/Origin, path and method, content type, declared Content-Length, authenticate, body (limit, empty, scan, UTF-8, JSON, batch, object), hand-off"
  - "Memory tests assert deterministic facts: bytes delivered to JavaScript (counted by wrapping emit, never by a data listener), Buffer.alloc sizes filtered by stack, a non-retaining call counter, WeakRef plus a forced GC"

requirements-completed: [REQ-v2-ingress-edge, REQ-v2-no-token-passthrough]

# Metrics
duration: 31min
completed: 2026-12-06
---

# Phase 17 Plan 08: MCPack's HTTP ingress edge Summary

**MCPack now owns the HTTP edge in front of `createMcpHandler`. It checks `Host` and `Origin`, then path, method and content type, then refuses an oversized declared `Content-Length` from the header alone, and then authenticates the caller before it reads a single body byte. A caller without a valid token gets the whole 401 at once and never has its body read, buffered or parsed. For a caller who is authenticated, MCPack reads the body itself with the 4 MiB limit enforced while reading, checks it, parses it once, and hands the SDK `parsedBody`. The SDK also gets a header set without `Authorization`, a token-free `AuthInfo` carrying the frozen principal, and a request stream that throws if read.**

## Performance

- **Duration:** about 31 min for the plan, plus one CTO review round (completed 2026-12-06T15:19Z)
- **Started:** 2026-12-06T07:23:08Z
- **Tasks:** 2 of 2, plus the review change
- **Files created:** 3 (2 source, 1 test); no existing file modified

## Accomplishments

- **`src/transport/auth-info.ts`** (68 lines) has the plan's four exports and nothing else:
  - `tokenFreeAuthInfo(principal)` gives `{ token: 'mcpack:redacted', clientId, scopes (copy), expiresAt?, extra: frozen { 'mcpack/principal': principal } }`.
  - `principalFromAuthInfo(info)` returns the principal only if `token` is exactly the marker and `extra` has an own `mcpack/principal` property holding a frozen object of kind `verified` or `static`.
- **`src/transport/http-edge.ts`** (670 lines):
  - `createHttpEdge(opts)` builds `createMcpHandler(opts.factory)` once with default options (D-17-04).
  - It loads `toNodeHandler` through `opts.importNode ?? (() => import('@modelcontextprotocol/node'))`. This is the only reference to that package, and it is not a static import.
  - It returns `{ listener, fetch, resourceMetadataUrl, close }`, and both faces run the same checks.
  - `createHttpServer(edge, { requestTimeoutMs = 30000, headersTimeoutMs = 15000 })` returns a server that is not yet listening.
- **The final order of checks (CTO review).** It is the same on both faces. Each refusal is a constant that echoes nothing and never reaches the factory:

  | Step | When | Refusal |
  |---|---|---|
  | 1 | `Host` or `Origin` not allowed (missing `Host`, `Origin: null`, unparseable values) | 403 `FORBIDDEN_BODY` |
  | 2 | `GET` on the RFC 9728 metadata path | 200 with `{ resource, authorization_servers, bearer_methods_supported: ['header'], scopes_supported? }`, no token needed |
  | 2 | other method on the metadata path / any other path / not `POST` on the endpoint | 405 `Allow: GET` / 404 / 405 `Allow: POST` |
  | 3 | `Content-Type` not `application/json` (parameters allowed) | 415 |
  | 4 | declared `Content-Length` over the limit, or not plain digits | 413 `TOO_LARGE_BODY` from the header alone, request destroyed |
  | 5 | `authenticate` throws (anything), or returns a value that is not a frozen principal | 401 with one fixed challenge built from MCPack's own `OAuthError` |
  | 6 | only now, the body: over the limit while reading (chunked) | 413 `TOO_LARGE_BODY`, `Connection: close`, request destroyed |
  | 6 | empty | 400 `INVALID_REQUEST_BODY` (never forwarded without `parsedBody`) |
  | 6 | scan result other than `ok === true`, or a hook that throws | 400 `INVALID_REQUEST_BODY` |
  | 6 | invalid UTF-8 or JSON | 400 `PARSE_ERROR_BODY` |
  | 6 | JSON array / JSON that is not an object | 400 `BATCH_REFUSED_BODY` / 400 `INVALID_REQUEST_BODY` |

  The 401 challenge is `WWW-Authenticate: Bearer error="invalid_token", error_description="The access token is invalid.", resource_metadata="<metadata URL>"`, with `Connection: close`, and it is never a 500.
- **Answers sent before the body is read** (steps 1 to 5, except the metadata document) carry `Connection: close`.
  - On the Node face, Node destroys a socket at once after such an answer. If the client is still sending its body, the TCP stack then sends a reset, and the client can lose the answer. Measured without the fix: most clients sending 1 to 4 MiB lost an early 401 (`ECONNRESET`, `EPIPE` or nothing received).
  - So for these answers the socket half-closes instead: FIN after the answer, while Node discards the unread body. It is destroyed when the client closes, or after 2 s. Nothing is buffered.
  - With this, 240 of 240 attempts (Node `http`, `fetch` and raw sockets; 100 B to 4 MiB bodies; no token) received the whole 401.
  - A 413 is still destroyed at once, as the plan says.
  - On the fetch face the unread body stream is cancelled.
- **The hand-off.**
  - Node face: `node(edgeReq, res, parsedBody)`, where `edgeReq` is `{ method: 'POST', url, headers: <copy without authorization>, auth: <token-free AuthInfo>, [Symbol.asyncIterator]() { throw … } }`.
  - Fetch face: `handler.fetch(new Request(url, { headers: <without authorization>, body: JSON.stringify(parsed) }), { authInfo, parsedBody })`. The tests show the SDK never consumed that body (`bodyUsed === false`).
  - While the SDK works, the edge holds only the parsed value. A forced-GC test shows the reader's buffer is already garbage while a tool runs, on both faces.
- **No token past the edge (IG-9).** A canary token in `Authorization` was not found by `deepContains` in any of these:
  - the factory context;
  - the handler's `ctx.http`;
  - every request handed to the Node adapter.

  This holds on both the 2025-era and the 2026-07-28 paths. In the handler, `Authorization` is `null`, the token is the marker, and `principalFromAuthInfo(ctx.http.authInfo)` is the very object `authenticate` returned.
- **Three client kinds work through the edge (IG-3):** an SDK 2.x client pinned to 2026-07-28, a default SDK 2.x client (2025-11-25) and an SDK 1.x client. The handed-off request's stream was never iterated.
- **Both new source files are at 100% statements, branches, functions and lines** (283 of 283 statements, 180 of 180 branches, 40 of 40 functions).

## Task Commits

1. **Task 1: Token-free AuthInfo, the HTTP edge (both faces) and its refusal tests** - `4a3bdab` (feat). Files: `src/transport/auth-info.ts`, `src/transport/http-edge.ts`, `test/http-edge.test.ts`.
2. **Task 2: Remaining edge tests (IG-2, IG-3, IG-8 HTTP, IG-9, fetch-face parity)** - `794d7d7` (feat). File: `test/http-edge.test.ts`.
3. **First summary** - `9088689` (docs).
4. **CTO review: authenticate before reading the body** - `5d8645e` (fix). Files: `src/transport/http-edge.ts`, `test/http-edge.test.ts`.

**Plan metadata:** this summary's `docs(17-08)` commit. The branch is local and was never pushed. The review change is a new commit; nothing was amended after review.

## Test and coverage numbers

| Measure | Before (base `d1525c3`) | After (`5d8645e`) |
|---|---|---|
| Test files | 19 | 20 |
| Tests | 792 | 961 (+169, all in `test/http-edge.test.ts`) |
| Statements | 99.88% (882/883) | **99.91% (1165/1166)** |
| Branches | 97.02% (522/538) | 97.77% (702/718) |
| Functions | 98.65% (147/149) | 98.94% (187/189) |

The one uncovered statement is still the existing `src/wrap.ts:41`. Tests per name prefix: IG-1 6, IG-2 9, IG-3 4, IG-4 17, IG-5 25, IG-6 22, IG-8 11, IG-9 2, IV-14 19, auth-info 14, peer 3, config 22, edge 5, fetch face 31, answers before the body 5. The whole file was run 5 times; the timing and GC tests were run 8 more times. No flakes.

## Memory measurements

These are the QA reproduction scripts from the 17-04 round, adapted to go through the edge: a real `createHttpEdge` plus `createHttpServer` from `dist/`, a stub factory, and an `authenticate` that accepts only `Bearer good`. They are kept outside the repo. Each script ran twice: without a token, and with `Bearer good`. Node 22.23.3 on one machine, final build.

In these probes, body bytes are counted by wrapping `req.emit`, so the counter never starts the stream itself. `scan calls` counts the bodies the edge actually read. The clients run in the same process, so whole-process heap figures include client-side buffers.

**Unauthenticated (no token).** About zero is held per request: the edge never reads a body.

| Run | Result |
|---|---|
| One request, 4,000,000 one-byte chunks; and 4,500,000 | 401 at once; 0 scan calls; 88 body bytes reached JavaScript (Node discarding after the answer); peak heap +3.1 / +8.4 MB (client strings); 0 held after GC |
| One request, 64 KiB chunks, 4,000,000 bytes; and 64 MiB | 401 in 10 to 11 ms; 0 scan calls; peak heap +3.2 / +2.2 MB |
| 2 / 8 / 32 / 128 concurrent, whole 4 MiB bodies (padded JSON) | all 401; 0 scan calls; peak heap +0 / +1 / +2 / +4 MB; all 128 answered in 185 ms |
| 2 / 8 / 32 / 128 concurrent, whole 4 MiB bodies of `[[],[],…]` | all 401; 0 scan calls; peak heap +0 / +1 / +2 / +5 MB |
| 2 / 8 / 32 / 128 concurrent, 4,000,000 one-byte chunks, 1 GiB heap cap | all 401; 0 scan calls; peak heap 25 / 38 / 61 / 129 MB (mostly the in-process clients' framing strings) |
| 200 clients each declare 4 MiB, send 1 byte, stall | **0.0 KiB held per client**; all 200 answered 401 and closed |
| 200 clients each send 20,000 bytes; 50 clients each send 1 MiB + 1 byte | 0.0 KiB held per client; all 401 and closed |

The same stall before the review: 16.0 KiB per client while the edge read bodies and waited for `requestTimeout`.

**Authenticated (`Bearer good`).** This is the remaining exposure from decision 2: an authenticated caller can hold up to `maxBodyBytes`.

| Run | Result |
|---|---|
| One request, 4,000,000 one-byte chunks | 200; one buffer read; peak heap +10.8 MB, ArrayBuffers +10.9 MB; 0 held after GC |
| One request, 4,500,000 one-byte chunks | 413 after exactly 4,194,305 bytes (limit + 1); peak heap +9.2 MB |
| One request, 64 MiB in 64 KiB chunks | reset after 4,194,392 bytes read (at most limit + one chunk); peak heap +7.2 MB |
| 2 / 8 / 32 concurrent, 4,000,000 one-byte chunks, 1 GiB heap cap | all 200; peak heap 39 / 51 / 69 MB |
| 2 / 8 / 32 / 128 concurrent, whole 4 MiB bodies (padded JSON) | all 200; peak heap +0 / +2 / +3 / +10 MB; peak ArrayBuffers +6 / +54 / +153 / +223 MB; max RSS 114 / 153 / 324 / 451 MB |
| 2 / 8 / 32 / 128 concurrent, whole 4 MiB bodies of `[[],[],…]` (parses to about 37 MB each) | all 200; peak heap about +105 MB at every concurrency (parsing is synchronous, one at a time); peak ArrayBuffers +16 / +44 / +74 / +146 MB; total time 0.2 / 0.7 / 2.5 / 10.2 s |
| 2 / 8 / 32 / 128 clients, each declares 4 MiB, sends limit − 1 bytes, stalls | **4,096 KiB held per client** (8 / 32 / 128 / 512 MB), until `requestTimeout` |
| 32 such clients with `requestTimeoutMs: 3000` | all 408 within 3.9 s; 0 MB held afterwards |
| 200 clients each send 1 byte of a declared 4 MiB, stall | 16.0 KiB per client; with `requestTimeoutMs: 2000`, all 408 within 3.0 s and 0 MB held afterwards |

**One unexplained probe run.** The first 128-client authenticated stall run of the string-based script reported 17 requests answered 400 and 18 bytes more delivered than were sent. It did not reproduce in four reruns: two with the same script, and two with a variant that writes one shared `Buffer` and logs bytes per request. All four were exact: every request received exactly the bytes sent, 0 scans, 512 MB held. I believe it was a client-side artifact of building 128 strings of 4 MiB under a 1 GiB heap cap, but I could not confirm that.

## Tests shown to fail

Each mutation below was applied to the final source, the tests named in brackets were run, and the source was restored byte for byte (from memory, never with `git checkout`). 30 mutations; 29 are caught.

| Mutation | Tests failing |
|---|---|
| **M23 Node face reads the body before `authenticate`** | never-read / whole-401 / whole-answer tests: 4 |
| **M24 fetch face reads the body before `authenticate`** | never-read / fetch face: 5 |
| M25 no lingering close (Node destroys at once) | 5 |
| M26 the 401 keeps the connection | IV-14/IG-6: 4 |
| M27 declared `Content-Length` checked only while reading | IG-1: 6 |
| M28 fetch face leaves the unread body uncancelled | 2 |
| M29 raw bytes kept across the hand-off | GC hand-off test: 2 |
| M30 the linger timer never closes the socket | 1 |
| M1 Node face drops `parsedBody` | IG-3/IG-9: 6 |
| M2 `Authorization` not removed (Node) | 6 |
| M3 real token handed off in `auth` (Node) | 6 |
| M4 `Host` check removed | IG-4: 7 |
| M5 `Origin` check removed | IG-4: 9 |
| M6 batch check removed | IG-6: 3 |
| M7 scan accepts a truthy `ok` | IG-8: 2 |
| M8 throwing scan not caught | IG-8: 1 |
| M9 `authenticate` throw becomes 500 | IV-14: 12 |
| M10 413 without `Connection: close` | IG-1/IG-6: 2 |
| M10c refusals before the body keep the connection | IG-4/IG-6: 8 |
| M11 body limit ignored | IG-1/IG-2: 2 |
| M12 no request or header timeouts | 2 |
| M13 empty body not refused first | IG-6: 2 |
| M14 `principalFromAuthInfo` skips the frozen check | 2 |
| M15 fetch face ignores the URL host | 1 |
| M16 fetch face keeps `Authorization` | 2 |
| M17 fetch face drops `parsedBody` | 1 |
| M18 fetch reader unbounded | 2 |
| M19 non-object JSON forwarded | IG-6: 5 |
| M20 401 echoes the verifier's message | IV-14: 12 |
| M10b no `req.destroy()` after a 413 | **none: equivalent** (accepted by the CTO). The 413 carries `Connection: close`, so Node ends the connection itself. |

The first round's M21 and M22 (holding the parsed value across `authenticate`, and a re-parse after it) no longer apply: there is now one parse, after authentication.

## Required checks

| Check | Result |
|---|---|
| `npm run typecheck && npm run build && npm run test:coverage` | pass; 961 tests; 99.91% statements |
| CI "core vs SDK floor 1.0.0" recipe | `@modelcontextprotocol/sdk@1.0.0` installed; typecheck passed; `npm test` 960 passed, 1 skipped. The skipped test is IG-3's SDK 1.x client case: 1.0.0 has no Streamable HTTP client, so the test skips itself. `package-lock.json` was byte-identical afterwards (`shasum`), and `npm ci` restored SDK 1.32.2. |
| New test file typechecked with a throwaway tsconfig (not committed) | 0 errors |
| `grep -ciF -f <private-terms> <file>` | 0 for all three files, for all commit messages and for this summary |
| Absolute local paths in files | none |

## Decisions Made

- **Authenticate before reading the body (CTO review).** The visible change is that a malformed request without a valid token now gets 401 instead of 400; an unauthenticated caller learns nothing about how bodies are parsed.
- **Lingering close for answers sent before the body.** `destroySoon` is a documented `net.Socket` method that Node's HTTP server calls after a `Connection: close` answer. The edge gives that one socket its own version: `end()`, then `destroy()` when the client closes or after 2 s. If a future Node stopped calling it, the edge would fall back to closing at once. The whole-answer tests would catch that.
- **Origins are hostnames** (accepted). `validateOriginHeader` compares hostnames, port- and scheme-agnostic. So the plan's "the resource URL's origin" became its hostname, and a page on another port of an allowed hostname passes. Bearer tokens are not ambient credentials, so such a page still needs a token.
- **Option checks at setup**, unchanged from the first round:
  - `createHttpEdge` rejects bad options with `MCPack: …` errors before loading the optional package.
  - `createHttpServer` rejects timeouts that aren't positive integers, and a `headersTimeoutMs` above `requestTimeoutMs`.
  - The server checks for expired requests every `min(1 s, headersTimeout / 2)`.

## Decisions for CTO review: outcome

| # | Item | Outcome |
|---|---|---|
| 1 | Parse before `authenticate` | **Changed:** authenticate first, one parse after (`5d8645e`) |
| 2 | Aggregate memory has no cap at the edge | **Unauthenticated half removed** (0 KiB per unauthenticated request, measured). **Open item, carried to STATE by the CTO:** authenticated callers can hold up to `maxBodyBytes` each (measured: 4,096 KiB per stalled authenticated client, 512 MB for 128, until `requestTimeout`). Per-caller budgets come with the budget work; operators should put a connection limit in front. |
| 3 | No edge-side timeout on `authenticate` | **Accepted.** A request whose body is still arriving is bounded by `requestTimeout`. While `authenticate` runs, a request holds only its headers and whatever Node already buffered (at most its stream high-water mark, then the socket is paused). |
| 4 | `Origin` allowlist is hostname-based | **Accepted** (the plan's `validateOriginHeader`; bearer tokens are not ambient) |
| 5 | Metadata document: `resource` verbatim, `GET` only, no CORS; `OPTIONS` on the endpoint gets 405 | **Accepted for now. Follow-up:** no CORS on the metadata document |
| — | Fail-closed additions: non-object JSON gets -32600; a non-frozen principal gets 401; early refusals close the connection; non-origin-form targets get 404; non-GET on the metadata path gets 405 | **Accepted as they are** |
| — | M10b survivor | **Accepted** |

**New in this round, for the record:**
- **The lingering close** (above). It adds at most 2 s of discarding input per refused connection, bounded by time, with no buffering.
- **The fetch face cancels the unread body on every answer sent before the body is read,** not only the 401.
  - Cancelling marks a body as used under the Streams spec. So `request.bodyUsed === false` is asserted while `authenticate` runs, not after the cancel.
  - The test's source (`highWaterMark: 0`) is never pulled, and its `cancel` is reached.
- **Follow-up, not done:** `Expect: 100-continue`. Node answers `100 Continue` itself before the edge runs, so such a client sends its body even without a token. The edge then discards it rather than reading it. Answering `100 Continue` only after authentication (Node's `checkContinue` event) would stop the client from sending it at all.

## Deviations from Plan

### Auto-fixed Issues

**1. [Rule 2 - Missing critical: denial of service] Unauthenticated memory amplification, then the order change**
- **Found during:** first-round verification. With the plan's order (body, then `authenticate`), the parsed body was held while `authenticate` ran. 32 concurrent 4 MiB `[[],[],…]` bodies with a 1 s `authenticate` crashed a 1 GiB heap.
- **First fix:** validate the body, then parse it again after authentication (`4a3bdab`).
- **Replaced in review:** at the CTO's decision, the edge now authenticates before reading the body at all (`5d8645e`). This removes the unauthenticated exposure entirely and the double parse.
- **Verification:**
  - The never-read tests (both faces) fail when the body is read first (M23, M24).
  - Unauthenticated stalls measure 0 KiB per request.
- **Files modified:** `src/transport/http-edge.ts`, `test/http-edge.test.ts`

**2. [Rule 2 - Missing critical] Early answers could be lost to a TCP reset**
- **Found during:** the review change. The CTO asked that the 401 sent with the body unread reach the client whole.
- **Issue:** Measured with Node's default close, clients sending 1 to 4 MiB mostly lost the answer.
- **Fix:** The lingering close above. 240 of 240 attempts then received the whole 401.
- **Verification:** M25 (no linger) fails 5 tests, and M30 (no linger timeout) fails 1.
- **Committed in:** `5d8645e`

**3. [Rule 2 - Missing critical] Gaps the plan left open, each closed fail-closed and accepted in review**
- **Covered:** non-object JSON; non-frozen principals; non-origin-form targets; non-GET on the metadata path; fetch-face stream errors.
- **Committed in:** `4a3bdab`, `794d7d7`

**4. [Rule 3 - Blocking] `connectionsCheckingInterval`**
- **Issue:** Node checks timeouts only every 30 s by default.
- **Fix:** `createHttpServer` sets the interval to `min(1 s, headersTimeout / 2)`.
- **Committed in:** `4a3bdab`

**5. [Process] Task 1 code was written before its tests**
- **What was done instead:** The mutations above show the tests can fail.

**6. [Minor] Additions beyond the plan's export list**
- **Added:** In `http-edge.ts`, the named types `EdgeNodeRequest`, `FetchFaceHandler`, `NodeAdapterModule` and `HttpServerOptions`.
- **Unchanged:** `auth-info.ts` exports exactly the plan's four.

---

**Total deviations:** 6 (3 missing-critical, 1 blocking, 1 process, 1 minor).
**Impact on plan:** The plan's order of checks was changed at the CTO's direction. No file outside `files_modified` was touched.

## Issues Encountered

- **Test tools that keep what they observe.**
  - `vi.fn` and `vi.spyOn` record every result, so a spy on `readLimitedBody` or `JSON.parse` keeps the body alive and breaks GC tests. The tests use a non-retaining counter and a hand-made wrapper.
  - A `data` listener added at request time starts the stream flowing before the edge's reader attaches. Now that `authenticate` runs first, that would steal body bytes. Counters wrap `emit` instead.
- **The SDK's SSE answers set `connection: keep-alive`** even when the request says `Connection: close`. Raw-socket helpers end on the chunked terminator instead of waiting for a close.
- **First round: my mutation script once discarded uncommitted work** by restoring with `git checkout`. The work was recovered byte for byte, and the script now restores from memory.
- **`npm run typecheck` still covers only `src/`** (pre-existing). The test file was checked separately.

## User Setup Required

None - no external service configuration required.

## Next Phase Readiness

- **17-13 can wire the edge as planned.**
  - Pass `factory: ctx => gate.newServer(principalFromAuthInfo(ctx.authInfo))`. `principalFromAuthInfo` returns the exact principal `authenticate` returned.
  - Pass `authenticate: runtime.authenticate`. It is called with `this` set to the options object.
  - Then call `createHttpServer(edge, opts)`.
- **The latency harness (17-15)** can drive `edge.fetch` through `StreamableHTTPClientTransport`'s `fetch` option (tested with a pinned 2026-07-28 client).
- **Open items for STATE (CTO):**
  - an authenticated caller can hold up to `maxBodyBytes` (decision 2);
  - no CORS on the metadata document;
  - `Expect: 100-continue` handled before authentication.
- **Both halves of REQ-v2-ingress-edge exist:** stdio from 17-04, HTTP here. This plan did not touch `REQUIREMENTS.md`, `STATE.md` or `ROADMAP.md`.

## Self-Check: PASSED

- All three files exist on branch `feat/17-08`.
- `git log --oneline --grep="17-08"` lists `4a3bdab`, `794d7d7`, `9088689` and `5d8645e`.
- **Task 1 acceptance criteria:**
  - `-t "IG-1|IG-4|IG-5|IG-6|IV-14|auth-info|peer"`: 106 passed, and each prefix is present.
  - No `hostHeaderValidationResponse` or `originValidationResponse` in `http-edge.ts`.
  - `parsedBody` appears in the hand-off on both faces.
  - The only load of the package is `import('@modelcontextprotocol/node')`, with no static import.
  - typecheck and build pass.
- **Task 2 acceptance criteria:**
  - `-t "IG-1|IG-2|IG-3|IG-4|IG-5|IG-6|IG-8|IG-9|IV-14"`: 115 passed, and every ID is present.
  - `IG2_MEMORY_BOUND_BYTES` is declared before the body is sent.
  - The coverage report lists no uncovered line or branch for either new file.
  - 99.91% statements overall.
- **Plan verification:** `npx vitest run test/http-edge.test.ts` passes 169 of 169.

## Addendum: QA W3-M1, requests after an early answer (branch `fix/17-w3-m1`)

**Finding.** After an early refusal, the lingering close kept the connection open for 2 s, and Node kept parsing it. Every later request on that connection went through the whole edge: `checkHead`, `authenticate`, and with a valid token the factory and the tool. The tool's answer was then thrown away. QA measured, from one connection:
- 848 extra `authenticate` calls without a token;
- 241 tool runs with a valid token.

**Fix (`src/transport/http-edge.ts`).**
- `lingerOnClose` now also records the socket in a module-level `WeakMap` of closing sockets.
- The listener's first step: a request on a closing socket is never checked, authenticated, built or answered, and its body is never read. The edge keeps no state for it beyond one counter per connection.
- After 8 such requests (`MAX_REQUESTS_WHILE_CLOSING`), the socket is destroyed, so a flood can't make Node parse and hold requests for the whole linger.
- **Why not destroy on the first later request, as QA suggested:** that brings the reset problem back for pipelining clients. I measured a client that sends a second request with a 4 MiB body before reading the first answer:

  | First answer | Whole first answer received, guard destroys at once | Whole first answer received, guard ignores |
  |---|---|---|
  | 415 | 15 of 20 | 20 of 20 |
  | 401 | 15 of 20 | 20 of 20 |

  A guard that only ignores requests would let Node parse all 5,001 requests of a flood and hold them for 2 s; that is why the cap of 8 exists. Pausing the socket instead did not help, because Node resumes it.

**Before and after (QA's scripts, separate server process, Node 22.23.3).**

| Measure | Before | After |
|---|---|---|
| `pipeline2.mjs`, the 16 linger-window cases (every early refusal, with and without a valid follow-up token, plus after a 512 KiB unread body): later requests reaching `authenticate` / factory / tool | 16 / 8 / 8 | **0 / 0 / 0**, every first answer delivered |
| `linger-stress.mjs`, one connection, 401 then 5,000 pipelined requests without a token: extra `authenticate` calls | 848 | **0** |
| Same, with a valid token: `authenticate` / factory / tool | 242 / 241 / 241 | **0 / 0 / 0** |
| Same flood: requests Node emitted at all (no token; valid token) | 849; 243 | 486; 182 (only what Node had already read before the socket was destroyed) |
| 500 lingering connections × 5 rounds; error cases on lingering sockets (RST, garbage, half-close, oversized header, bad chunked framing) | all answered and closed; server alive, no uncaught errors | unchanged |

QA's scripts still print `failed` on every row. Their pass rule also requires Node to emit at most one `request` event per connection. A guard in the edge runs after Node has emitted the request, so meeting that rule would mean stopping Node's own parser. In every row, `authenticate`, the factory and the tool counts all pass, and every first answer arrives. The only number that fails is `requestsEmitted: 2`.

**O2 (for the record).** A request pipelined in the same TCP write as a refused one is processed even with Node's native close; that is standard HTTP/1.1. With this guard:
- **After a synchronous refusal** (403, 404, 405, 415), the same-write request is covered: the socket is marked before Node emits the next request. This holds even with a 50 ms `authenticate`, and a test covers it (404).
- **The 413s don't linger**, so they don't mark the socket. Nothing can follow them anyway:
  - after the 413 from `Content-Length`, Node reads the next bytes as part of the declared oversized body;
  - after a 413 while reading, the body is still incomplete;
  - in both cases the request is destroyed once the answer is out.
- **After the async 401**, it is covered only if `authenticate` settles before Node emits the next request. With QA's quick stub it is: 0 of 6 reached `authenticate`. With a 50 ms `authenticate` it is not: 6 of 6 reached `authenticate`, and the 3 with a valid token ran the tool. That is the same behaviour as Node's native close, and it stays as described in O2.

**Tests (`test/http-edge.test.ts`, +17, all named `W3-M1: …`).**
- For each early refusal (401 without a token, 401 with a refused token, 403, 404, 405, 415), a later request with and without a valid token on the same connection, sent during the linger. Assertions:
  - the client gets exactly the first answer, whole;
  - `authenticate` runs only for a first request that reached it;
  - the factory and the tool never run;
  - Node emitted the later request, but the edge never answered it or read its body.
- A request pipelined in the same write as a 404 is not served.
- A flood of 50 later requests gets the server's socket closed in under 1.5 s.
- 2 later requests only: the socket still closes by the linger (at least 1.5 s).
- A pipelining client sending a second request with a 4 MiB body gets the whole first answer: 10 of 10, after a 415 and after a 401.

**Mutation check (two runs each, source restored byte for byte).**

| Mutation | New tests failing |
|---|---|
| Guard removed | 15 |
| Socket never marked | 15 |
| Destroy on the first later request (QA's suggestion) | 3 (both pipelining tests and the linger-timing test) |
| No cap of 8 | 1 (flood) |

**Gates.**

| Check | Result |
|---|---|
| typecheck, build, `test:coverage` | pass; 21 files, 1,215 tests (QA's baseline 1,198); 99.93% statements (1440/1441) |
| `http-edge.ts` and `auth-info.ts` | 100% statements, branches, functions and lines |
| Test file typechecked with a throwaway tsconfig | 0 errors |
| SDK floor 1.0.0 recipe | 1,214 passed, 1 skipped (the SDK 1.x HTTP client case); lockfile byte-identical; restored to 1.32.2 |
| Repeated runs of the timing tests (5×) and the whole file (3×), while QA load was possible (load average about 3 to 4) | no flakes |
| Private terms | 0 |

---
*Phase: 17-sdk-2-x-port-and-identity-foundation*
*Completed: 2026-12-06*
