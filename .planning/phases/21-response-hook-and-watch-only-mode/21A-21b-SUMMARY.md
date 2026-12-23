# 21A-21b SUMMARY: the caller's `_meta` into the gate, and what the upstream receives

Branch `plan/21a-21b-meta-wire`, from phase-branch commit `fc339d3`. Not pushed.

## SDK facts

Task 0 (draft 3.1, 3.4, 3.2 rule 4, §10). The lockfile pins `@modelcontextprotocol/server`, `client` and `core` 2.4.0. 2.5.0 was read from `npm pack` tarballs unpacked in a scratch directory outside the repo. Paths are under `node_modules/@modelcontextprotocol/`.

| Fact the draft rests on | 2.4.0 (installed) | 2.5.0 | Differs? |
|---|---|---|---|
| The envelope keys lifted before the handler: `RESERVED_ENVELOPE_META_KEYS` = `protocolVersion`, `clientInfo`, `clientCapabilities`, `logLevel` under `io.modelcontextprotocol/` | `server/dist/src-DdvbAHrR.mjs:6077-6082` | `src-DVkcFPAa.mjs:6206` | No (same four) |
| `liftWireOnlyMaterial` removes them from `request.params._meta` before validation and dispatch | `src-DdvbAHrR.mjs:6100-6129`, called from `_onrequest` at `:6465` | `src-DVkcFPAa.mjs:6240` (identical body), `_onrequest` `:6629` | No |
| `ctx.mcpReq._meta = request.params?._meta` (after the lift) | `src-DdvbAHrR.mjs:6526` | `src-DVkcFPAa.mjs:6698` | No |
| The request is validated against the wire schema before the handler, so a non-object `_meta` never reaches the gate (`_meta` a loose object; `progressToken` string or integer; related-task `{ taskId }`) | `setRequestHandler` `:6856`, `dispatchCodec.validateRequest` `:6863`; `RequestMetaSchema` `:697` (2025 era) and `:2520`; `ProgressTokenSchema = z.union([z.string(), z.number().int()])` `:683`, `:2477` | `setRequestHandler` `:7175`, validate `:7182`; `RequestMetaSchema` `:670`, `:2521` | No |
| `ctx.mcpReq.notify` is `sendNotification`; with no transport it throws `SdkError` `NotConnected`, otherwise awaits `transport.send` | `notify` `:6540`; `_notificationViaCodec` `:6833` | `notify` `:6712`; `_notificationViaCodec` `:7077` (now through `_sendNotificationMessage`, same behaviour) | No |
| A send on a plain-JSON response or a closed SSE stream is skipped quietly; after the request's mapping is gone it throws "No connection established" (the relay, 21A-22, must catch) | `server/dist/index.mjs:724` (`WebStandardStreamableHTTPServerTransport.send`); the `responseMode: 'json'` warning that mid-call notifications are dropped `:1132` | `index.mjs:724`, identical | No |
| The client's `onprogress` sets `progressToken` to the request's message ID | `client/dist/src-CeKsbNLO.mjs:6188`, `:6194` | `src-4TMN2cj3.mjs:6057`, `:6063` | No |
| The client's outgoing `_meta`: the caller's `_meta` spread last over the envelope (`_envelopeOutbound`); `callTool` sends its params as given; the modern era adds `protocolVersion`, `clientInfo`, `clientCapabilities` (not `logLevel`) | `_envelopeOutbound` `src-CeKsbNLO.mjs:5753`; `callTool` `public-CvV4ZHkX.mjs:3866`; `_outboundMetaEnvelope` `:2809` | `_envelopeOutbound` `src-4TMN2cj3.mjs:5590`; `callTool` `public-CDeESV79.mjs:3915` | No |
| The keys the SDK sets on each hop (cited by 21A-24a): `io.modelcontextprotocol/related-task`, `serverInfo`, `subscriptionId`, `skills`; the trace names `traceparent`, `tracestate`, `baggage` | `core/dist/schemas-DscsoNZN.mjs:18-96`; `core/dist/ext/skills/index.mjs:11` | `core` dist byte-identical (`diff -rq` empty) | No |

**New in 2.5.0, no effect on the design.** Opt-in OpenTelemetry: a `Client` or `Server` constructed with `openTelemetry: true` (`client/dist/public-CDeESV79.mjs:2813`, `server/dist/mcp-CmoAeoeF.mjs:896`) reads the trace keys (`TRACE_CONTEXT_META_KEYS`, server `src-DVkcFPAa.mjs:6097-6101`, client `src-4TMN2cj3.mjs:5261-5265`). The client's `_startOutbound` (`:6253`) would then write its own carrier after the caller's `_meta`, replacing a forwarded `traceparent`; the server's `_startInbound` (`:6287`) reads `_meta` without changing it. Also new: request middleware (`use`, `_resolveRequestHandler`). MCPack's gate `Server` and its inner wrap and proxy `Client` never set `openTelemetry`, so neither applies; a wrapped or upstream server that turns it on reads the trace keys MCPack forwards, which is what forwarding them is for.

**Conclusion:** no fact the draft rests on differs between 2.4.0 and 2.5.0, and the design is unchanged. The board checkpoint's SDK half does not fire.

## Commits

| Commit | What |
|---|---|
| `470d7ad` | `feat`: the caller's `_meta` into the gate (`callerMeta`, `operationId`), judged where the tool resolves, carried on the staged call; refusals and holds forward nothing; the backend's fourth argument and the fresh outgoing `_meta`; RA-11 and IE-8 tests rewritten for the new rule; tests that named an operation through `_meta` moved to `operationId`; CHANGELOG line |
| `0ce2ad2` | `test`: `test/meta-wire.test.ts` (30 tests) and the watch MT-9 block in `test/eras.test.ts` (6) |
| (this file) | `docs`: summary |

## Board checkpoint

Did not fire. No caller key can set an operation ID, an idempotency key or an execution ID, or reach the upstream under MCPack's names: the operation ID is read only from MCPack's own `operationId` option; the classifier strips MCPack's family in every case and spelling form (rule 3) and every name outside the key syntax (rule 2); the client backend skips those names again as it builds the outgoing `_meta`, then writes MCPack's two keys last. RA-11's own protections still hold, now tested over the wire in both modes (MT-2 below; `test/proxy.test.ts` RA-11, `test/wrap-backend.test.ts` R1-C-3, `test/reservation.test.ts` QU-4). SDK 2.5.0 changes no fact the draft rests on (above). No new dependency, environment variable, signed format or D-NN decision.

## What changed

- **`src/gate.ts`.** The wire handler passes `ctx.mcpReq._meta` as the internal option `callerMeta`. `Gate.callTool`'s `meta` option is replaced by `callerMeta` and `operationId` (1 to 128 characters; anything else is none). `OPERATION_META_KEY` is removed. `callPath` judges the caller's `_meta` once, after the known-tool check (never for `tool.unknown` or `call_tool.shape`), with `judgeCallerMeta(callerMeta, rule of the resolved tool, mode)`; for `call_tool` the outer request's `_meta` is the inner call's, judged by the inner tool's rule. The pipeline's live dispatch hands `call.meta.forwarded` to the backend; the run on approval's dispatch never does.
- **`src/pipeline/stages.ts`.** `StagedCall.meta` and `PipelineInput.meta` (`CallerMeta`: the classification plus `keys`, every key the gate saw). No stage reads it. It is copied onto the call in each of the three places a call is staged (watch, the P1-5 direct path, enforce's `base`). `refuse()` and the call handed to `admitHold` carry `forwardingNothing(meta)`: nothing forwarded, `dropped` = every key the gate saw (draft 3.5's field note, 3.6). `progressSlot` is `false` until 21A-22 wires the relay, so a `progressToken` is dropped and counted.
- **`src/backend.ts`.** `ToolBackend.call(name, args, ctx, callerKeys?)`. `outgoingMeta(callerKeys, ctx)` builds the outgoing `_meta` as a plain object: the forwarded keys in their order (skipping again a name that fails the syntax, is always stripped, or is `progressToken`), each value a `structuredClone`, each set with `defineProperty` (so `__proto__` stays a key), then `mcpack/idempotency-key` and `mcpack/execution-id`. No `_meta` is sent when it is empty. The build backend ignores the fourth argument (`ctx.meta` is 21A-22's).
- **`src/serve.ts`** (outside `files_modified`): the backend wrapper took three parameters and would have dropped the fourth; it now passes every argument through.
- **`src/wrap.ts`, `src/proxy.ts`:** doc comments only (they said no caller `_meta` reaches the server). No code change: both pass the backend through.

## The `_meta` key classes

What the upstream (a wrapped server or a proxy upstream) receives on a live call. A held call forwards nothing; a run on approval and a re-dispatch send only MCPack's two keys (MT-8: `test/proxy.test.ts` RA-11 "on a run on approval" and RD-11 (`_meta`), which now sends caller keys with the held call). Build mode hands no caller key to a handler yet (21A-22).

| Class | What enters the gate | Upstream receives, enforce | Upstream receives, watch | Tests |
|---|---|---|---|---|
| Reserved MCPack keys: `mcpack/operation-id`, `mcpack/idempotency-key`, `mcpack/execution-id`, anything in MCPack's family in any case or label form (`MCPack/...`, `x.mcpack/...`), and lookalikes that fail the syntax (zero-width, BiDi, fullwidth, division slash) | The key, in `ctx.mcpReq._meta`; judged and counted in `dropped`; read for nothing (the operation ID comes only from the `operationId` option) | Never as the caller's. MCPack's own `mcpack/idempotency-key` (an operation MCPack named) and `mcpack/execution-id` (a run) are written last | Same as enforce | `meta-wire` MT-2 (both modes, direct and `call_tool`, lookalikes; no context field; no reconcile, with the `operationId` positive control), `outgoingMeta` units, MT-9 enforce; `eras` MT-9 watch; `proxy` RA-11 and RD-11; `wrap-backend` R1-C-3; `passthrough` IE-8; `wrap` (stdio, HTTP); `reservation` QU-4 |
| MCP-reserved and host-action keys: the four envelope keys (`io.modelcontextprotocol/protocolVersion`, client info, `clientCapabilities`, `logLevel`); other `io.modelcontextprotocol/*` and `mcp`-labelled keys (`related-task`, `serverInfo`, `mcp/www_authenticate`); `progressToken` | The envelope keys never (the SDK lifts them first; not counted). The rest, judged and counted in `dropped` | Never. `progressToken` is never sent as sent (21A-22 relays progress under MCPack's own token) | Never | `meta-wire` MT-1 over the wire (envelope keys not counted), "what the upstream receives" (`progressToken`), `outgoingMeta` (related-task, `progressToken`) |
| Allow-listed: `traceparent`, `tracestate` (rules 6, 7, 10) and the keys a tool's rule lists in `meta` (rule 9) | Judged by the resolved tool's rule | Valid `traceparent`; `tracestate` only with it; a listed key whose value passes its format | As sent (an invalid one too, `wouldDrop`) | `meta-wire` "enforce without a rulebook", "enforce with a rulebook", "judged once ... inner tool's rule", MT-9 enforce; `wrap-backend` R1-C-3, `proxy` RA-11 (traceparent forwarded) |
| Other: `baggage`, unlisted extension keys, bare or prefixed `www_authenticate` (see below) | Judged | Dropped | Forwarded as sent, `wouldDrop` | `meta-wire` "watch forwards every key...", MT-1, MT-2 (watch), "a `_meta` that isn't a plain object is none"; `gate` handler-context; `passthrough` IE-8 (watch); `eras` MT-9 |

The token from `Authorization` appears in none of it: `meta-wire` MT-9 (enforce, HTTP, every client kind), `passthrough` IE-8 (watch), `wrap` HTTP, `gate` handler-context.

## New tests fail at `fc339d3`

Counted in a detached worktree at `fc339d3` (node_modules linked) with the new and rewritten test files copied in. Of 50 new or rewritten tests, **40 fail** with `src/` at `fc339d3` and 10 pass:

| File | New or rewritten | Fail at `fc339d3` | Pass (guards that held before) |
|---|---|---|---|
| `test/meta-wire.test.ts` | 30 | 25 | 5: a build handler's four context keys (enforce, watch); an unknown name and a malformed `call_tool` never judged; no `_meta` hands the backend nothing; two held calls differing only in `_meta` are one hold |
| `test/eras.test.ts` MT-9 (watch) | 6 | 6 | 0 |
| `test/passthrough.test.ts` IE-8 `_meta` | 8 | 4 (wrap mode) | 4 (build mode: no handler receives a caller key, before or now) |
| `test/wrap.test.ts` | 2 | 2 | 0 |
| `test/gate.test.ts` handler-context | 1 | 1 | 0 |
| `test/proxy.test.ts` RA-11, RD-11 (`_meta`) | 2 | 1 | 1 (RD-11: a run and a re-dispatch send only MCPack's two keys, now with caller keys on the held call) |
| `test/wrap-backend.test.ts` R1-C-3 | 1 | 1 | 0 |

The `operationId` migrations (`reservation` QU-4 and R1-B-3 and the rest under "Files changed outside") also fail at `fc339d3`, which ignores that option; they are not counted above.

## Decisions

- **Where the judging happens** (draft 3.1): in `callPath`, after the known-tool check and before the pipeline, so stage 2 on has it (draft 3.5's record list: "a `denied` record from stage 2 on") and `tool.unknown` and `call_tool.shape` never do. It is judged once per call; a test counts the classifier's calls.
- **A refusal and a hold carry `forwardingNothing(meta)`** (draft 3.5 field note, 3.6): `dropped` is every key the gate saw (`keys`), `received` kept for the record, `wouldDrop` empty (nothing was forwarded). 21A-23 writes the records; a refusal before staging (stages 2 to 5) has no staged call, so 23 applies `forwardingNothing` to the gate's `meta` there.
- **The backend's fourth argument is given only when there are forwarded keys**, so every existing backend and mock keeps its three-argument calls; the runner's dispatch never passes it (draft 3.6, MT-8).
- **Defence in depth in `outgoingMeta`:** it skips again any name the classifier must never forward (syntax, MCPack's family, MCP-reserved, `progressToken`), copies each value, and sets keys as own data properties (`__proto__` stays a key, as `JSON.parse` makes it).
- **`Gate.callTool`'s `meta` option is removed**, not kept beside `callerMeta`: nothing in `src/` set it except the wire handler, which never did; keeping a second spelling would leave a path that reads an operation ID from an object.

## Files changed outside `files_modified`

- `src/serve.ts`: the backend wrapper dropped a fourth argument; it passes every argument now.
- `test/wrap.test.ts`: its two `_meta` tests asserted RA-11's old rule (no caller `_meta` at the wrapped server); rewritten as the plan's RA-11 and IE-8 rewrites.
- `test/support/clients.ts`: `call()` takes an optional `_meta` (eras MT-9, meta-wire MT-9).
- Tests that named an operation through `{ meta: { 'mcpack/operation-id': … } }` now use `{ operationId }`: `test/handler-timeout.test.ts`, `test/compaction.test.ts`, `test/watch-bytes-ordered.test.ts`, `test/no-evidence.test.ts`, `test/file-store.test.ts`, `test/holds.test.ts`, `test/reservation.test.ts` (QU-4 also checks that the caller's `_meta` names no operation), `test/support/copy-runner.ts` (multi-copy helper).
- `CHANGELOG.md`: one line under "### Phase 21 (in progress)".

In `files_modified` and not changed: `src/pipeline/reserve.ts`, `src/holds/admit.ts` (the dedupe key, hashes and reconcile already ignore `_meta`, plan check n1; the hold half is in `stages.ts`, which hands admission the call with every key dropped), `src/build.ts`, `src/types.ts` (nothing passes through them; `MCPackHandlerContext`'s "no `_meta` of the original request" on a run stays true), `test/call-tool.test.ts` (the `call_tool` cases are in `test/meta-wire.test.ts`).

## Gates (Node 22.23.3)

| Gate | Result |
|---|---|
| `npm run build` | pass |
| `npm run typecheck`, `typecheck:test` | pass |
| `npm run check:invisible` (after staging) | 844 files clean |
| `npm run test:coverage` | 133 files, 6,551 tests pass; statements 99.4 % (floor 99) |
| `npm run test:multi` | 24 files, 90 passed, 1 skipped (the full-volume ext4 case) |
| `rc18-self-check` / `rc19-self-check` | 90 passed, 0 failed / 83 passed, 0 failed |
| `ph2-timing` | PASS (3 repeats) |
| `latency-v2 --gated --quick` | exit 0 both runs, not judged (n = 1, CI unbounded). See below |
| `npm run example:e2e` | fails, unchanged: at `fc339d3` and here the same 6 checks pass and the same check fails ("issue_refund ... without a plan: PLAN_REQUIRED"; a watch deployment forwards it). 21A-24b moves the enforce flow |
| Private-terms grep | 0 on every changed file |

**Latency** (quick, harness client; the machine was not idle: other worktrees' suites ran throughout, load average 3 to 10). Hodges–Lehmann p99 differences against D-18-47 (with a plan 1.5 / 20 ms, without 1 / 2 ms at N=1 / 32):

| Run | With plan N=1 | With plan N=32 | Without plan N=1 | Without plan N=32 |
|---|---|---|---|---|
| 1 | 0.781 | 27.274 | 0.086 | 3.094 |
| 2 (rerun, CTO decision (d)) | 0.344 | 26.006 | 0.074 | 3.381 |

Run 1 percentiles: N=1 baseline p50 0.251 / p99 1.455 ms, without plan 0.378 / 1.541, with plan 0.663 / 2.236; N=32 baseline 4.054 / 5.319, without plan 5.374 / 8.413, with plan 23.182 / 32.593. Neither run is a judged miss (both exit 0); the N=32 point estimates sit above the limits as 21A-17a's did (24.081 with a plan). An alternating quick comparison with `fc339d3` under the same load swung as widely on both sides (with plan N=32: base 22.4 and 31.1, head 46.3 and 49.0 while the load average rose to 9.7; without plan N=32: base -0.9 and 3.7, head 2.0 and -1.4), so it says nothing either way. The harness's calls carry no caller keys, so the new code returns at its first check there. A judged run on an idle machine is 21A-29's.

## For the CTO

1. **Watch forwards a caller's host-action-named keys to the upstream.** A caller's bare `www_authenticate` or `x/WWW-Authenticate` is rule 9 (an extension): dropped in enforce, forwarded as sent in watch. Only `mcp/www_authenticate` is stripped (rule 4). The draft's host-action rule is for results (§3.7, 21A-24a), and the request goes to an upstream, not a host, so this follows the signed rules; flagged in case the board wants the result rule mirrored on requests.
2. **Watch forwards whatever value a caller puts in an extension key**, a credential included (rule 9 as signed). The `Authorization` token itself never enters `_meta`.
3. **`src/canonical.ts`'s `stripMcpackMeta` and `MCPACK_META_PREFIX`** (unused, doc still says RA-11) are not this plan's file; they could go in a cleanup.
4. `docs/proxy.md:63` still describes RA-11's old rule; it is 21A-27c's per the plan.
