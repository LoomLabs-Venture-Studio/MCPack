---
phase: 21-response-hook-and-watch-only-mode
plan: 21A-29b
status: complete (awaiting CTO review)
---

# 21A-29b Summary: two SDK findings

Branch `plan/21a-29b-sdk-findings`, from phase-branch commit `4a90ded`. Not pushed. Product code (`src/`) is unchanged: neither finding shows a fault in MCPack.

## Finding 1: the dropped last progress report

**Mechanism** (`@modelcontextprotocol/client`, class `Protocol`, `dist/src-CeKsbNLO.mjs` in 2.4.0). A transport read holding several lines runs `onmessage` for each, synchronously. `_onnotification` (l. 5899) dispatches the handler on a microtask (`Promise.resolve().then(...)`), but `_onresponse` (l. 6057) deletes the call's progress handler at once. The notifications of the same read reach `_onprogress` (l. 6030) after the handler is gone: `Received a progress notification for an unknown token`, dropped.

**Versions** (bare SDK client, an upstream writing 4 reports and the result in one write, stdio): 2.4.0 delivers 0 of 4, 2.5.0 0 of 4, 2.6.0 (latest) 4 of 4 (its `_onresponse` deletes the handler on a microtask). All of the burst is lost, not only the last report; fix11's "one fewer" came from the harness's own chunking.

**MCPack adds no loss.** Through a proxy over the same upstream: 2.4.0 delivers 0 of 4 to the agent (the SDK delivers 0), 2.6.0 delivers 4 of 4 (SDK 4). Direct and through `call_tool`. With a turn between the writes all 4 arrive, on both.

**Test:** `test/progress-burst.test.ts` (4 tests, `test/support/burst-upstream.mjs`) asserts the agent receives exactly what an SDK client delivers over MCPack's own upstream transport, as a prefix of what was sent, so it holds whether or not the SDK is fixed. Run on 2.4.0 (repo) and 2.6.0 (scratch copy with `npm i --no-save`).

**Docs:** known-limit paragraph in `docs/watch-mode.md` ("Progress"); one line in CHANGELOG's known limits.

## Finding 2: an unsafe-integer `progressToken`

**Where.** The SDK's `ProgressTokenSchema` is `z.union([z.string(), z.number().int()])` (server `dist/src-DdvbAHrR.mjs` l. 683); zod's `.int()` takes safe integers only. A request with a token of 2^53 or more fails `isJSONRPCRequest` (l. 4479), and `Protocol`'s `onmessage` (l. 6410) only calls `onerror("Unknown message type")`: no response. The SDK's own stdio server transport drops it earlier, in its message parse, with the same silence. Checked on server 2.4.0 and 2.6.0, in memory and over the SDK's stdio transport (other requests on the connection are answered).

**It predates 21A:** the same refusals and the same SDK behaviour at base `a58cc87` (detached worktree, removed).

**The CTO note's premise does not hold through MCPack's own edges.** MCPack's stdio transport and HTTP edge both run `parseJSONRPCMessage` first and answer `-32600` ("not a JSON-RPC 2.0 message", the request's `id` echoed; HTTP status 400) at once, so the SDK server never sees the message. Nothing hangs: no gate resource is held and no edge timeout is involved (the HTTP edge's `requestTimeoutMs` 30,000 and `headersTimeoutMs` 15,000 only bound reading a slow body). The call hangs only where the SDK server gets the message directly over an in-process transport, which is probably what 21A-22's review saw (a test harness).

**Tests** (`test/eras.test.ts`, new describe "an unsafe-integer progressToken", 2 tests): 17 such requests (more than the 16-call relay limit) over stdio and over HTTP are each refused `-32600` (HTTP: 400 with the exact signed body), the tool never runs, and a following call on the same connection still relays its progress; at base the refusals are identical. The slot half is shown by behaviour (the 17th would exhaust a leaked slot), not by reading the relay's tables.

## Files

- `test/progress-burst.test.ts`, `test/support/burst-upstream.mjs` (new); `test/eras.test.ts` (+ import, + 2 tests); `docs/watch-mode.md`; `CHANGELOG.md`; this file.
- Drafts, not filed: `~/mcpack-local/reviews/2026-12-phase21/sdk-issues/01-client-drops-progress-in-same-read-as-result.md` and `02-server-drops-request-with-unsafe-integer-progress-token.md` (each with a runnable repro; private-terms grep clean, no project names).

## Gates (Node 22.23.3)

| Gate | Result |
|---|---|
| `typecheck:test` | pass |
| `check:invisible` (after staging) | 900 files clean |
| private-terms grep (diff and drafts) | nothing |
| `rc21a-self-check` | 32 passed, 0 failed |
| `npm run test:coverage` | 7,074 tests: 7,040 pass, 34 fail. 33 are `test/holds.test.ts` (A-29/21A-07b hold limits, H1/H2, AP), which fail identically on a clean detached worktree at `4a90ded` (so not from this plan; they need the CTO). The 34th, `destroy.test.ts` "the double fault", failed under load from the other plans' suites running at once and passes alone (47 of 47). No coverage percentage was reported because the run failed, so the 99% floor is unconfirmed. |

## For the CTO

1. CHANGELOG line 313 ("Not forwarded in wrap mode: ... its progress and log notifications") is stale since 21A-22; left alone (out of scope).
2. Finding 1 is already fixed upstream in 2.6.0; the floor (2.4.0) keeps the limit, so the docs line stays. A draft is still worth filing as a backport request or for the record.
