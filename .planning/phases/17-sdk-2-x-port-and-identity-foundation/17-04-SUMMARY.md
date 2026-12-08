---
phase: 17-sdk-2-x-port-and-identity-foundation
plan: 04
subsystem: transport
tags: [ingress, stdio, http, json-rpc, byte-limits, mcp-sdk-2, serveStdio, av-4]

# Dependency graph
requires:
  - phase: 17-sdk-2-x-port-and-identity-foundation
    provides: "17-01: SDK 2.x packages installed (server 2.4.0, client 2.4.0, node 2.1.2) next to SDK 1.x, and the Node 22.13 floor"
provides:
  - "src/transport/ingress.ts: IngressScan hook type and noopScan, DEFAULT_MAX_MESSAGE_BYTES (4 MiB), five fixed id-null JSON-RPC error bodies, readLimitedBody, decodeUtf8Strict"
  - "src/transport/stdio.ts: MCPackStdioTransport, the SDK Transport that serveStdio(factory, { transport }) uses so MCPack reads stdin bytes itself"
  - "test/support/line-transport.ts: LineClientTransport and createStdioPair, an in-process stdio pipe that SDK 2.x and SDK 1.x clients both accept"
  - "Tests IG-1 and IG-2 (reader part), IG-7, IG-8 (stdio part) and AV-4 (stdio)"
affects: [17-08, 17-13, 18]

# Tech tracking
tech-stack:
  added: []
  patterns:
    - "Fixed error bodies are string constants with id null; nothing from the input is ever echoed"
    - "Limits are enforced while reading: a byte counter decides before a chunk is kept"
    - "The scan hook runs on raw bytes before UTF-8 decoding and JSON parsing; a throwing hook fails closed"
    - "stdio tests run in process over PassThrough pipes, so coverage counts and no child process is spawned"

key-files:
  created:
    - src/transport/ingress.ts
    - src/transport/stdio.ts
    - test/support/line-transport.ts
    - test/ingress.test.ts
    - test/stdio-edge.test.ts
  modified: []

key-decisions:
  - "decodeUtf8Strict keeps a leading byte-order mark (ignoreBOM: true), so JSON.parse refuses it with the fixed -32700 instead of MCPack silently dropping bytes the scan hook saw"
  - "A scan hook that throws is treated as a refusal (INVALID_REQUEST_BODY) and reported through onerror"
  - "On stdio the per-message limit counts the line's bytes before a trailing \\r is stripped"
  - "The stdio transport keeps its output 'error' listener after close, so a late EPIPE is never an uncaught error event"
  - "The new modules are not exported from src/index.ts (plan 17-02 owns that file); 17-08 and 17-13 import them directly"

patterns-established:
  - "Ingress refusal: write a fixed constant, never input-derived text, and keep the connection open on stdio"
  - "Byte-limited HTTP read: Content-Length precheck with no listener attached, then a counted read that removes its listeners and pauses at the limit; the caller sends 413 with Connection: close and destroys the request"

requirements-completed: [REQ-v2-ingress-edge]

# Metrics
duration: 15min
completed: 2026-12-06
---

# Phase 17 Plan 04: MCPack's own ingress readers (HTTP body reader and stdio transport) Summary

**MCPack now reads raw input bytes itself. `readLimitedBody` refuses an oversized `Content-Length` without reading and stops a chunked body at 4 MiB plus one chunk. `MCPackStdioTransport` gives `serveStdio` a line reader that answers an oversized message with one fixed `id: null` error and keeps the connection open. Both run a raw-byte scan hook before any parsing, ready for Phase 18's rules.**

## Performance

- **Duration:** about 15 min
- **Started:** 2026-12-06T06:00:45Z
- **Completed:** 2026-12-06T06:15Z
- **Tasks:** 2 of 2
- **Files created:** 5 (2 source, 1 test support, 2 test files); no existing file modified

## Accomplishments

- `src/transport/ingress.ts` holds everything both edges share:
  - the `IngressScan` hook type and the Phase 17 default, `noopScan`;
  - `DEFAULT_MAX_MESSAGE_BYTES`, equal to the SDK's `DEFAULT_MAX_REQUEST_BODY_SIZE` (4 MiB);
  - five fixed error bodies: `-32700 Parse error` and `-32600` with `Invalid Request`, `Message too large`, `Batch requests are not supported` and `Forbidden`. Each is a plain string literal with `id: null`;
  - `readLimitedBody` and `decodeUtf8Strict`.
- **The HTTP body reader stops at the limit, measured over real loopback HTTP.** With a 64 MiB chunked body and a 4 MiB limit:
  - the reader stopped at 4,250,916 bytes (the limit plus one 65,432-byte chunk);
  - no further byte reached JavaScript in the next 100 ms;
  - the client got 413 after sending about 6 MiB of the 64 MiB.
  A `Content-Length` over the limit is refused before any `data` listener is attached.
- **`MCPackStdioTransport`** is MCPack's own reader for `serveStdio(factory, { transport })`.
  - While a 64 MiB line streams in, at most 4 MiB is ever buffered. It gets exactly one `TOO_LARGE_BODY` line, the next request is answered, and the transport is never closed.
  - Three clients complete `tools/list` and `tools/call` through it: an SDK 2.x client pinned to `2026-07-28` (asserted), a default SDK 2.x client (`2025-11-25`, asserted) and an SDK 1.x client.
  - With each of the three clients connected, a 1 MiB line sent over a 64 KiB limit gets the fixed error, and the client's next calls still succeed (AV-4, stdio).
- **The scan hook sees every message's exact bytes**, without `\n` or `\r\n`, tagged `'stdio'`. A refused `tools/call` gets `INVALID_REQUEST_BODY` and never reaches the server's handler.

## Task Commits

1. **Task 1: Shared ingress pieces and the byte-limited HTTP body reader** - `2632980` (feat). Files: `src/transport/ingress.ts`, `test/ingress.test.ts`.
2. **Task 2: MCPackStdioTransport and the stdio edge tests (IG-7, IG-8 stdio, AV-4 stdio)** - `92b03f3` (feat). Files: `src/transport/stdio.ts`, `test/support/line-transport.ts`, `test/stdio-edge.test.ts`.

**Plan metadata:** the `docs(17-04)` commit that adds this summary.

## Files Created/Modified

- `src/transport/ingress.ts` (168 lines): scan hook type and default, the message limit, fixed error bodies, `readLimitedBody` (returns `ReadBodyResult`), `decodeUtf8Strict`.
- `src/transport/stdio.ts` (240 lines): `MCPackStdioTransport` and its options type `MCPackStdioTransportOptions` (`maxMessageBytes`, `scan`). The constructor refuses a limit that isn't a positive integer.
- `test/support/line-transport.ts` (64 lines): `LineClientTransport` and `createStdioPair()`.
- `test/ingress.test.ts` (25 tests): fixed bodies, limits, `decodeUtf8Strict`, IG-1 and IG-2 against a real `node:http` server on `127.0.0.1:0`.
- `test/stdio-edge.test.ts` (44 tests): IG-7 (oversize, framing, parsing), IG-8 (scan hook), AV-4 (stdio) with three clients, the three-client `serveStdio` check, lifecycle and error paths.

## Test and coverage numbers

| Measure | Before (base `41daac6`) | After (`92b03f3`) |
|---|---|---|
| Test files | 15 | 17 |
| Tests | 403 | 472 (+69) |
| Statements | 99.82% (557/558) | 99.85% (703/704) |
| Branches | 96.13% (348/362) | 96.65% (405/419) |
| Functions | 98.09% (103/105) | 98.47% (129/131) |

`src/transport/ingress.ts` and `src/transport/stdio.ts` are at 100% statements, branches, functions and lines (146/146 statements). The one uncovered statement is the existing `src/wrap.ts:41`.

## Decisions Made

- **Byte-order mark.** `decodeUtf8Strict` keeps a leading BOM (`ignoreBOM: true`). JSON then refuses it with the fixed `-32700`, as the SDK's own reader would. Dropping it silently would mean the parser sees different bytes from the ones the scan hook saw.
- **A throwing scan hook fails closed.** The message gets `INVALID_REQUEST_BODY`, and the error goes to `onerror`. The plan didn't say what a throwing hook should do. Refusing is the safe answer for a security check.
- **Error lines are written immediately.** `TOO_LARGE_BODY` is written the moment a message crosses the limit, not when its newline finally arrives, so a client streaming a huge line learns early.
- **`send` resolves on the write callback**, that is, once `output` has accepted the line. This keeps backpressure.
- **No `src/index.ts` export.** The plan doesn't list that file, and plan 17-02 owns it in this wave. The HTTP edge (17-08) and the stdio wiring (17-13) import the modules directly.

## Deviations from Plan

**1. [Rule 3 - Blocking] The non-numeric `Content-Length` case can't go through real HTTP**
- **Found during:** Task 1
- **Issue:** Node's HTTP parser answers 400 itself to a malformed `Content-Length` before any handler runs, so the reader's own check can't be reached over loopback HTTP.
- **Fix:** That one IG-1 case uses a request-shaped `PassThrough` with headers. It covers `abc`, `-1`, `1e3`, a trailing space and an empty value. Every other reader case runs against a real `node:http` server.
- **Files modified:** `test/ingress.test.ts`
- **Committed in:** `2632980`

**2. [Process] Task 2 was not written test-first**
- **Issue:** The plan marks both tasks `tdd="true"`, and the lead asked for one commit per task. Task 1 followed the test-first order: its test ran and failed (module missing) before the module was written. For Task 2 I wrote `stdio.ts` before its tests.
- **What was done instead:** To show the Task 2 tests can fail, I ran two throwaway mutations, then restored the file.
  - Closing the transport on an oversized message failed 7 tests (four IG-7 and all three AV-4).
  - Not stripping `\r` failed the empty-lines IG-7 test and the IG-8 exact-bytes test.
- **Committed in:** n/a

**3. [Minor] Additions beyond the plan's export list**
- **What was added:** The named types `ReadBodyResult` (in `ingress.ts`) and `MCPackStdioTransportOptions` (in `stdio.ts`), which name the shapes the plan's contracts wrote inline.
- **Also added:** A source-scan test in `stdio-edge.test.ts` that repeats the acceptance grep for `StdioServerTransport`.
- **Size note:** `line-transport.ts` is 64 lines rather than "about 30", because of its JSDoc, `onerror` on a bad line, and an idempotent `close`.

---

**Total deviations:** 3 (1 blocking, handled in the test; 1 process; 1 minor addition)
**Impact on plan:** None on the deliverable. Every acceptance criterion passes.

## Issues Encountered

- **SDK clients ignore an `id: null` error.** In the AV-4 tests, all three clients (pinned 2.x, default 2.x, 1.x) receive the fixed `TOO_LARGE_BODY` line and keep working; their next calls succeed. Plan 17-13 can rely on this.
- **No typecheck for test files.** `npm run typecheck` covers only `src/`, because `tsconfig.json` includes only `src`. I typechecked the three new test files separately with a scratch tsconfig (strict, `verbatimModuleSyntax`), and they pass. This gap predates this plan.
- **A post-commit hook writes `graphify-out/`.** The folder is in `.gitignore`, so nothing extra was committed.

## Notes for later plans

- **17-08 (HTTP edge):**
  - On `too_large`, answer 413 with `Connection: close`, then destroy the request once the response is flushed. `res.end(body, () => req.destroy())` works in the tests.
  - Refuse an empty POST before calling `toNodeHandler`; this is research Pitfall 10.
  - The full IG-2 memory bound and the 413 through the edge are still 17-08's to assert.
- **REQ-v2-ingress-edge** is half done (the stdio half and the HTTP reader). It should stay Pending in `REQUIREMENTS.md` until 17-08 completes the HTTP edge. This plan did not touch `REQUIREMENTS.md`, `STATE.md` or `ROADMAP.md`; the integrator owns them. The frontmatter field `requirements-completed` copies the plan's list, as GSD requires.

## User Setup Required

None - no external service configuration required.

## Next Phase Readiness

- Plans 17-08 and 17-13 can import `readLimitedBody`, the fixed bodies, `IngressScan` and `MCPackStdioTransport` as they are.
- Phase 18's scan plugs into the `scan` option on both edges.

## Self-Check: PASSED

- All five files exist on branch `feat/17-04`.
- `git log --oneline --grep="17-04"` lists `2632980` and `92b03f3`.
- **Task 1 acceptance criteria:**
  - `-t "IG-1"`: 3 passed.
  - `-t "IG-2"`: 7 passed.
  - `grep -n '\${' src/transport/ingress.ts` finds nothing.
  - `npm run typecheck` passes.
- **Task 2 acceptance criteria:**
  - `-t "IG-7"`: 20 passed.
  - `-t "IG-8"`: 4 passed.
  - `-t "AV-4"`: 3 passed.
  - The three-client test asserts `'2026-07-28'` and `'2025-11-25'`.
  - `grep -n "StdioServerTransport" src/transport/stdio.ts` finds nothing.
- **Plan-level verification:** `npx vitest run test/ingress.test.ts test/stdio-edge.test.ts` passes 69 of 69.
- **Full gate:** `npm run typecheck && npm run build && npm run test:coverage` passes: 472 tests, 99.85% statements.
- **Private-names check:** `grep -ciF -f …/private-terms.txt` gives 0 for each of the five files and for this summary.

## QA fix round (2026-12-06)

The QA review of plans 17-01 to 17-04 (PR #9 at `8f35ac7`) found one HIGH and three LOW issues in this plan's code. All four are fixed in `4a30031`. L-4 (the `RoleConfig` type change) is left to 17-21 and 17-23.

| Finding | Fix |
|---|---|
| **F-1 (HIGH).** Both readers kept one `Buffer` object per chunk, so a body or line sent in 1-byte chunks cost about 100 to 200 bytes of heap per byte. | Each chunk is copied into one buffer the reader owns, and no chunk is kept. HTTP: the buffer grows geometrically, never past the declared `Content-Length` (a body of that size fills it exactly; up to 16 KiB is one allocation) and never past `maxBytes`. stdio: the pending-line buffer grows geometrically, capped at `maxMessageBytes`; a buffer grown past 16 KiB is released when its message ends. |
| **L-2.** `readLimitedBody` never settled for a request that had already closed or errored. | It returns `{ ok: false, reason: 'aborted' }` at once for a request that is destroyed, errored or already read to its end. |
| **L-3.** The stdio scan check accepted a truthy non-boolean `ok`. | Only `ok === true` passes. The rule is documented on `IngressScan`, so 17-08 applies it too. |
| **L-5.** stdio error lines were written without backpressure. | When an error write returns false, input pauses until `output` emits `drain`. `close()` removes the drain listener. |

Everything else behaves as before: the limit is enforced while reading, `too_large` removes the listeners and pauses the stream, the error bodies are fixed, the oversized line is skipped to the next newline, and UTF-8 split across reads is safe.

**F-1 before and after.** The QA reproduction scripts (kept outside the repo), Node 22.23.3, one machine. Before is `8f35ac7`, after is `4a30031`.

| Run | Before | After |
|---|---|---|
| HTTP, 4 MiB limit, 4,000,000 one-byte chunks (ok) | heap +787 MB, RSS +1,120 MB | heap +10 to 11 MB, ArrayBuffers +11 MB, RSS +25 MB |
| HTTP, 4,500,000 one-byte chunks (`too_large` after 4,194,305 chunks) | heap +816 MB, RSS +994 MB | heap +11 MB, RSS +25 MB |
| HTTP, 2 concurrent requests, 1 GiB heap cap | crash (heap out of memory) | survives, peak heap 25 MB |
| HTTP, 8 concurrent requests, 1 GiB heap cap | crash | survives, peak heap 49 MB |
| HTTP, 32 concurrent requests, 1 GiB heap cap | crash | survives, peak heap 52 MB |
| stdio, one 4,000,000-byte message in one-byte reads | heap +455 MB | heap +8 MB |
| Controls with 64 KiB chunks (HTTP; stdio) | heap +4.7 MB; +0 MB | heap +4.7 MB; +0 MB |

**Tests.** 25 new tests: 12 in `test/ingress.test.ts` and 13 in `test/stdio-edge.test.ts`. They are deterministic and don't read the heap. They cover:
- one reused chunk object fed 300,000 times, on both readers;
- `Buffer.alloc` spies for the `Content-Length` and chunked growth;
- a `bufferedCapacity` getter on the stdio transport (internal, like `bufferedBytes`);
- requests already over, both as streams and over real HTTP;
- truthy scan results;
- an unread stdout receiving 20,000 error lines.

Every F-1, L-2, L-3 and L-5 test was run against the old source and fails there. The exceptions are a few checks that existing behaviour is kept, which pass on both. Full suite: 792 tests, 99.88% statements. Both transport files are at 100%.

**Decided differently from the fix brief:**
- **HTTP: no up-front allocation of the declared length.** The brief said to allocate once at the `Content-Length`. Instead, the buffer grows geometrically toward it and ends at exactly that size. A declared length is a client claim, and 17-08 reads the body before authenticating. Allocating it up front would let a client without a token make the server hold `maxBytes` per connection by sending one body byte. Bodies up to 16 KiB are still a single allocation of the declared size.
- **L-5: the rest of the current read is still framed before input pauses.** So queued output is bounded by the high-water mark plus one read's worth of error lines (a 64 KiB pipe read of 2-byte lines is about 2.5 MB), not by one line. Stopping in the middle of a read would mean holding its rest. A paused stream can still emit `end` after its last read, and the transport closes on `end`, so the held lines would be lost. Avoiding that would mean deferring the close, possibly forever. That is not a small change, so it was not made.
- **L-2 also covers a request whose body was already read to the end.** Such a request never emits again, so the old reader hung on it as well.

**For 17-08.**
- `readLimitedBody` returns `bytes` as a view. For a chunked body, the `ArrayBuffer` under it can be up to twice as long (zero-filled), so use `bytes`, not `bytes.buffer`.
- Apply the `ok === true` rule when calling the scan hook.
- The planned IG-2 memory test should send many tiny chunks, not 64 KiB ones.

---
*Phase: 17-sdk-2-x-port-and-identity-foundation*
*Completed: 2026-12-06*
