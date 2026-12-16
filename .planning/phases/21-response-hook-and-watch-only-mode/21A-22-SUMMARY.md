---
phase: 21-response-hook-and-watch-only-mode
plan: 21A-22
requirements: B-21A-8 (the progress half), A-1; draft 3.4, 3.8; MT-5, MT-10
status: complete (awaiting CTO review)
---

# 21A-22 Summary: the progress relay, and build mode's `ctx.meta` and `ctx.reportProgress`

Branch `plan/21a-22-response-hook`, from phase-branch commit `d36e14b`. Not pushed.

## Commits

| Commit | What |
|---|---|
| `f3565f6` | feat: `src/meta/relay.ts`, the gate's slot and dispatch wiring, the client backend's `onprogress`, build mode's `ctx.meta`, the two public context members, CHANGELOG |
| `aafac03` | test: `test/meta-relay.test.ts` (new), MT-5 in `test/eras.test.ts`, MT-10 in `test/build.test.ts` and `test/handler-timeout.test.ts`, two earlier tests updated |
| (this file) | docs: summary |

## Board checkpoint

Did not fire. No relay uses a table that maps tokens across requests, connections or copies: each relay is a closure over its request's `ctx.mcpReq.notify` and the caller's token. The per-copy tables hold counts and rates only (per principal, keyed by `quotaKey`), and one set of tokens per SDK `Server` (per connection; over HTTP, per request). `message` and a notification's `_meta` are dropped, as the draft says. No new dependency, environment variable, signed format or D-NN decision. `src/contracts.ts` and `docs/contracts.md` are unchanged: `MCPackHandlerContext` lives in `src/types.ts`, not in the contract blocks.

## What changed

- **`src/meta/relay.ts` (new).** `createRelayHost(clock)` (steady clock, `performance.now` by default) and `RELAY_LIMITS`. `take(principalKey, token, channel, signal)` returns a relay or undefined; the relay is `{ report, close }`. Bounds as the draft: per notification `progress` and `total` finite and at least 0, `progress` increasing (a bad `total` drops the notification); per call 10 a second (burst 10), 1,000 in all, 32 outstanding; per principal 16 calls and 50 a second; one active token per connection. `close` is idempotent and also runs on the signal's abort. Idle principals are swept at most once a second.
- **`src/gate.ts`.** `callPath` takes the slot first (`takeRelay`: a plain-object `_meta` with an own relayable `progressToken`, and a `progress` channel), passes it to `judgeCallerMeta` (so `classify`'s `progressSlot` is true and `dropped` counts a token that got none), and closes it in a `finally` around the pipeline: every exit, whether before or after dispatch. A check-back (`requestState`) takes none. The wire handler gives each call `{ notify: ctx.mcpReq.notify, active }`, `active` being one set per `newServer`. Dispatch puts `call.meta.relay.report` on the handler context as `reportProgress`; a run on approval has none, and `forwardingNothing` (held calls, refusals) drops the relay.
- **`src/backend.ts`.** The client backend passes `onprogress` to the inner client's `callTool` when the context has `reportProgress` (numbers only). The build backend gives the handler `meta`, a `structuredClone` of the passed keys, deep-frozen; none when there are none.
- **`src/types.ts`.** `MCPackHandlerContext.meta` and `reportProgress`, with the draft's text.
- **`src/pipeline/stages.ts`.** `CallerMeta.relay`; `judgeCallerMeta`'s fourth argument. **`src/meta/classify.ts`:** `isRelayableToken` exported (one word).

## Decisions

- **Sends are handed over at once, not queued behind each other (draft 3.4 "32 queued").** My first version serialised sends and discarded the queue at settlement; over stdio a handler that reports twice and returns lost its second report to the settlement race. The SDK's `notify` reaches `transport.send` before its first `await` (`dist/src-DdvbAHrR.mjs:6833-6855`), so calling it in order, synchronously, keeps order. "32 queued" is now 32 sends outstanding (handed over, not yet done); the 33rd is dropped. Same bound, same slow-consumer behaviour, no lost last report. Nothing is relayed after the close.
- **"One active token per stdio connection"** is read as: a second live call with a token still relaying on that connection (the same type and value) gets no slot. Concurrent calls with different tokens on one connection are all relayed. The other reading (one relaying call per connection) would stop concurrent progress on stdio.
- **A bad `total` drops the whole notification** (the draft says `progress` and `total` are finite and at least 0, and drops what isn't).
- **No `progress` channel, no relay:** a call through `gate.callTool` without the internal `progress` option (an in-process caller) is counted as dropped, like a token that got no slot.
- **Inner progress is relayed in watch and enforce alike** (draft 3.4: "in either mode"). The inner client also reports its own input-required rounds through `onprogress`; those pass as numbers under the same bounds.

## Tests

- New: `test/meta-relay.test.ts` 26 (relay host on a manual clock: per-notification checks, never throws, 11 in one tick send 10, refill, 1,001st, 33rd outstanding, 17th call, 51st a second, sweep, one token per connection, abort; through the gate and a wrapped upstream: own token type and value kept in both modes, direct and `call_tool`, two callers one token, 257-byte and empty tokens counted, tokens the wire refuses and an unsafe integer counted, 17th call, one token per connection, nothing after settlement, held call, refusal and check-back, slot released after sixteen D9 refusals, sixteen throws and sixteen aborts); `test/eras.test.ts` 12 (MT-5 over both eras and both transports in build and wrap mode, one token per stdio connection, two HTTP requests with one token); `test/build.test.ts` 5 (MT-10); `test/handler-timeout.test.ts` 3.
- **At `d36e14b`, 45 of the 46 new tests fail** (all 26 in `meta-relay` through the missing module). The one that passes is the guard that a run on approval has neither member. Counted in a detached worktree.
- Updated, not new: `test/meta-wire.test.ts` (3 tests read the upstream's `_meta` and now ignore the inner client's own numeric token, asserting it isn't the caller's; the four-keys handler test now expects `meta` in watch) and `test/passthrough.test.ts` (IE-8 expected a four-key handler context in watch; it now expects `meta` with the extension key and none of the forged ones).
- Wire tests for HTTP and stdio live in `test/eras.test.ts`; `test/stdio-edge.test.ts` and `test/http-edge.test.ts` (in `files_modified`) are unchanged, since those test the transport edge with servers that have no gate.

## Gates (Node 22.23.3)

| Gate | Result |
|---|---|
| `npm run build`, `typecheck`, `typecheck:test` | pass |
| `npm run check:invisible` (after staging) | 849 files clean |
| `npm run test:coverage` | 135 files, 6,635 tests pass; statements 99.40%, branches 98.03%; `relay.ts` 100% statements |
| `npm run test:multi` | 24 files, 90 passed, 1 skipped. The first run failed once in `fence.multi.ts` (a child: "journal's write lock stayed busy for 10 s at startup"); that file alone and a full rerun pass, so I took it for load, not this change |
| `rc18-self-check`, `rc19-self-check` | 90 passed, 0 failed; 83 passed, 0 failed |
| `ph2-timing` | PASS (3 repeats) |
| `npm run example:e2e` | fails, unchanged: the same 6 checks pass and "issue_refund inv_1001 ... without a plan: PLAN_REQUIRED" fails (21A-24b moves the enforce flow) |
| Private-terms grep | 0 on every changed file |

Latency was not run (not in this plan's gates); the relay returns at its first check on a call with no `progressToken`.

## For the CTO

1. **Decision on "queued" (above)** changes the draft's word, not its bounds; confirm.
2. **Token reading (above):** confirm same-token, not one-call-per-connection.
3. **The SDK hangs on an unsafe-integer `progressToken` sent by a client** (I saw a call never answer with `2 ** 60`), before MCPack's code; the gate counts it as dropped when given directly. Not investigated further.
4. **Files outside `files_modified`:** `test/meta-wire.test.ts`, `test/passthrough.test.ts`, `src/meta/classify.ts`, `CHANGELOG.md` (one line, plus one sentence of 21b's line that said build handlers got no keys yet).
