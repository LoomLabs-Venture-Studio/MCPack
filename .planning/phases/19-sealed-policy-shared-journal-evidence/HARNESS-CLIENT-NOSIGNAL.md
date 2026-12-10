# Latency harness: a client transport without a composed signal per request (for the board)

**Status:** preparation, pending the board's decision. Branch `prep/19-harness-client-nosignal` (from `feat/19-sealed-journal` at c69053a). Not merged, and nothing here has been used for judging. The alternative to option a (`prep/19-harness-client-process`, kept as it is for the record; its note is `HARNESS-CLIENT-PROCESS.md` on that branch).

## Why

19-08 found that the benchmark's own MCP client inflates MCPack's slow variants. SDK 2.4.0's `StreamableHTTPClientTransport._send` composes `AbortSignal.any([transportSignal, requestSignal])` for every request on a 2026-era connection. The protocol layer hands each request a `requestSignal` whenever the transport reports `hasPerRequestStream`, which this transport does. The transport signal lives as long as the connection.

In Node, each composed signal registers a finalizer on every source signal. When a composed signal is collected, that finalizer walks the source's whole dependant set to delete the dead entries (`lib/internal/abort_controller.js`: `signal[kDependantSignals].forEach(...)`, the same in Node 22.13.0, 22.23.3 and 24.13.0, checked in each binary here). The cleanup therefore grows with the square of the requests between collections. Long runs pay it as event-loop stalls of up to a second, on the thread the benchmark measures: G0′d and Gp′d's runs (11 to 18 s) paid it, while B1′'s (2 s) mostly escaped.

Option a moved the client to its own process. That took the stalls off the server's thread, but they followed the client and now hit B1′ too. Gated mode shifted far more (G0′ − B1′ at N=32 from about 1 ms to 7.5 to 13.7 ms) for reasons tied to the CPU's layout. So the cause has to be removed at its source, in the client.

## What changes in the method

**Only the benchmark's client transport.** The client stays in the server's process, as in every judged run so far (L1). It is still the SDK's own `Client` over the SDK's own `StreamableHTTPClientTransport`, so every HTTP request, header, body and response is the SDK's. Two public seams keep per-request signals off the long-lived one (`test/harness/client-transport.ts`):

1. **A `Transport` wrapper** that sends every message to the SDK transport without `TransportSendOptions.requestSignal`. That option is documented and optional in the SDK's public `Transport` interface. Without it the transport uses only its own signal and composes nothing. The wrapper is a `Proxy` that forwards every other property and method, present or future, to the SDK transport unchanged, including the callbacks the client installs.
2. **The transport's `fetch` option** builds each web `Request` into the variant's fetch face without a signal. Without this second seam the transport's long-lived signal would reach every `Request`. undici's `Request` adds an `abort` listener to it per request, released only by a finalizer: 22,000 listeners by the end of a run, with a Node warning per request (measured here). That is the same kind of cost in another place.

The selection is `--client-transport harness|sdk` (every mode; `harness` is the default on this branch). Each run's child takes it from its spec, and the report's session and stdout record it. It applies to every benchmark client: B1′, G0′, Gp′, G0′d, Gp′d, the copies cells, default mode's L1 and L2 cells, and wrap mode's benchmark client. Wrap mode's own internal client is product code and is not touched.

**Unchanged:** where the client lives, each variant's server side, the requests the server receives (checked by CT-1, below), the protocol pin and era check, the client names, the workload, warm-up and measured counts, the closed loop and its timing points, the run clock, pairing, order, repetitions, the statistics (`stats.ts`), the limits, Option B and the exit codes.

**What the benchmark's client gives up:** a cancelled or timed-out call no longer aborts its HTTP request; the call still rejects on time. The benchmark cancels nothing, and no run has timed out a call.

**Also added (reported, never judged; the review's item 4):** each run's `eldMaxMs`, the maximum of Node's event-loop delay monitor (`monitorEventLoopDelay`, 10 ms ticks) from just before the warm-up to the end of the measured calls. It appears in the default and durable reports' run lists and in every gated and durable progress line. It is the time between two ticks: about 10 to 12 ms when the event loop never stalls, and a stall's length plus about 10 ms when it does.

`null` means the monitor took no sample because the run never returned to the event loop. At L1 every call of B1′, G0′ and Gp′ completes within microtasks: an in-process B1′ run of 22,000 calls fired neither the monitor nor a 10 ms `setInterval` once in its 2 s. Runs that wait on I/O (G0′d and Gp′d: fsync) do turn the event loop, and those are the runs that stalled; quick runs here read 11.8 to 37.3 ms for them. The monitor's 10 ms timer runs in every run's process alike, and no verdict reads the field.

## Surviving SDK 2.x updates

No private field, subclass, patched module or SDK-internal import. The code uses only `Client`, `StreamableHTTPClientTransport` (its public constructor options `fetch` and `requestInit`), and the public types `Transport` and `TransportSendOptions`, all exported by `@modelcontextprotocol/client`. The proxy changes one option of one public method and passes everything else through, so members a later 2.x adds still reach the SDK transport. `test/latency-client-transport.test.ts` runs on whatever SDK is installed:

- **CT-1:** the face receives the same requests from both transports: method, URL, every header (including `mcp-protocol-version`, `mcp-method`, `mcp-name` and the bearer token) and the body, request by request. An update that changes what the SDK sends keeps the two equal; an update that the wrapper breaks fails here.
- **CT-2:** the harness transport composes no signal (`AbortSignal.any` is never called). It also asserts that the SDK transport still composes one per call: a tripwire that fails when an update fixes this, so the harness transport can be retired.
- **CT-3:** no request made through the harness transport follows the transport's signal; every one made through the SDK's does.
- **CT-4:** the wrapper forwards properties, methods and callbacks, and drops only `requestSignal`.
- **CT-5:** the selection a run's child makes from its spec. A spec without the field selects `harness` again, whatever was selected before.
- **CT-6:** at L2, over a real loopback socket, both transports put the same bytes on the wire (method, URL, every raw header in order and case, and the body), and the harness transport composes no signal.

If a 2.x update renamed or removed `requestSignal`, CT-2 would fail rather than let the composition quietly return.

## A/B on this machine (unjudged)

**How it was run.** This is not the board method and not judged. A scratch driver (not committed) spawned the real run children (`latency-v2-run.ts`, and `latency-gated.ts` for Gp′) with the client transport set in each run's spec. It covered B1′, G0′, Gp′, G0′d and Gp′d at N=1 and N=32, old (`sdk`) and new (`harness`) client back to back for each variant, with the order reversed on odd repetitions. That made 3 repetitions and 60 runs, every one full length (2,000 warm-up and 20,000 measured calls) and every one exit 0. It ran on 2026-12-10 with Node 22.23.3 on the 19-16 machine (WSL2), alone on the machine, at a load of 0.8 to 2.9 from its own runs. A probe loaded into each run's process counted event-loop gaps over 50 ms; each process's startup gap (about 235 ms) is left out.

p99 medians (ms; the three repetitions in brackets) and stalls in the run's process:

| Cell | Old client (`sdk`) | New client (`harness`) | Stalls per run, old → new |
|---|---|---|---|
| B1′ N=1 | 0.633 (0.633, 0.530, 0.669) | 0.452 (0.452, 0.432, 0.569) | none → none |
| G0′ N=1 | 1.379 (1.413, 1.379, 1.323) | 1.224 (1.224, 1.282, 1.215) | none → none |
| Gp′ N=1 | 1.924 (1.874, 1.956, 1.924) | 1.788 (1.788, 1.856, 1.730) | none → none |
| G0′d N=1 | 9.666 (9.666, 10.391, 9.480) | 9.535 (9.411, 9.535, 9.606) | none → none |
| Gp′d N=1 | 9.640 (9.795, 9.572, 9.640) | 9.573 (9.567, 9.573, 9.779) | none → none |
| B1′ N=32 | 5.457 (5.704, 5.054, 5.457) | 5.266 (5.296, 4.400, 5.266) | none → none |
| G0′ N=32 | 6.866 (6.866, 6.165, 7.203) | 6.378 (6.359, 6.378, 6.824) | none → none |
| Gp′ N=32 | 21.365 (22.490, 21.222, 21.365) | 20.805 (20.805, 21.543, 20.648) | none → none |
| G0′d N=32 | 25.212 (25.040, 25.212, 37.741) | 17.981 (17.981, 17.441, 19.516) | **4 to 5, 1.4 to 1.9 s in all, longest 470 to 512 ms** → none |
| Gp′d N=32 | 62.312 (49.694, 93.581, 62.312) | 28.511 (26.849, 28.511, 28.828) | **6, 1.3 to 1.5 s in all, longest 279 to 290 ms** → none |

Slowest calls at N=32 (ms), old → new: G0′d about 500 → 24 to 28; Gp′d 302 to 353 → 42 to 43 (one run 279). At N=1 the durable variants' slowest calls (0.5 to 1 s) are the same with both clients: those are the disk's (fsync), not the client's.

Variant minus B1′, paired by repetition, same client (ms):

| Difference | N | Old client (`sdk`) | New client (`harness`) |
|---|---|---|---|
| G0′ − B1′ | 1 | 0.780, 0.849, 0.654 (median 0.780) | 0.772, 0.850, 0.646 (median 0.772) |
| G0′ − B1′ | 32 | 1.162, 1.111, 1.746 (median 1.162) | 1.063, 1.978, 1.558 (median 1.558) |
| Gp′ − B1′ | 1 | 1.241, 1.426, 1.255 (median 1.255) | 1.336, 1.424, 1.161 (median 1.336) |
| Gp′ − B1′ | 32 | 16.786, 16.168, 15.908 (median 16.168) | 15.509, 17.143, 15.382 (median 15.509) |
| G0′d − B1′ | 1 | 9.033, 9.861, 8.811 (median 9.033) | 8.959, 9.103, 9.037 (median 9.037) |
| G0′d − B1′ | 32 | 19.336, 20.158, 32.284 (median 20.158) | 12.685, 13.041, 14.250 (median 13.041) |
| Gp′d − B1′ | 1 | 9.162, 9.042, 8.971 (median 9.042) | 9.115, 9.141, 9.210 (median 9.141) |
| Gp′d − B1′ | 32 | 43.990, 88.527, 56.855 (median 56.855) | 21.553, 24.111, 23.562 (median 23.562) |

**What this shows.**
1. **The cause is gone.** No run with the new client has a stall in its process. The old client stalls the durable variants at N=32 in every repetition (4 to 6 times per run, up to 0.5 s).
2. **B1′ hardly moves:** −0.18 ms at N=1 and −0.19 ms at N=32. That is the composition's own per-call cost, now gone from every variant alike.
3. **Gated mode stays where it is.** G0′ − B1′: 0.78 and 0.77 ms at N=1; at N=32, 1.16 and 1.56 ms. The repetitions overlap (old 1.11 to 1.75, new 1.06 to 1.98), so three repetitions cannot tell them apart; the board method's 15 would. Gp′ − B1′: 1.26 and 1.34 ms at N=1; at N=32, 16.2 and 15.5 ms. In full-length runs both clients put Gp′ − B1′ at N=32 near 16 ms. The 22 to 26 ms quoted for it came from quick runs, which are too short to settle it.
4. **The durable variants lose the client's cost at N=32:** G0′d − B1′ from 20.2 to 13.0 ms (19-08 estimated about 13 ms), and Gp′d − B1′ from 56.9 to 23.6 ms. The spread across repetitions shrinks too (G0′d 19.3 to 32.3 → 12.7 to 14.3 ms; Gp′d 44.0 to 88.5 → 21.6 to 24.1 ms). At N=1 nothing moves (about 9.0 and 9.1 ms).

## Draft SDK issue (not filed; filing is the board's decision)

> **Title:** `StreamableHTTPClientTransport`: an `AbortSignal.any` per request on the connection's signal stalls the event loop (Node's cleanup is quadratic)
>
> **Versions:** `@modelcontextprotocol/client` and `@modelcontextprotocol/server` 2.4.0; Node 22.13.0, 22.23.3 and 24.13.0; Linux.
>
> **What happens.** On a 2026-era connection, a client that makes many requests whose handlers take a few milliseconds (I/O) sees its event loop stall for up to 1.7 s at a time, and its throughput drop by a third. The longer it runs, the worse it gets.
>
> **Reproduction.** A client and a server in one process; the client's `fetch` goes into the server's `createMcpHandler` fetch handler (no network). The server waits 10 ms per `tools/call` (an I/O stand-in), and 32 callers make 60,000 calls. A 10 ms interval timer counts event-loop gaps over 50 ms. The second form sends each request without `requestSignal`, through a `Transport` wrapper, and builds each `Request` without a signal.
>
> | Node | Client | Time | Gaps over 50 ms | Longest | Total stalled |
> |---|---|---|---|---|---|
> | 22.23.3 | as shipped | 30.0 to 32.2 s | 12 to 16 | 0.77 to 1.41 s | 9.1 to 11.6 s |
> | 22.23.3 | no `requestSignal` | 20.5 s | 0 | | 0 |
> | 24.13.0 | as shipped | 31.6 s | 10 | 1.70 s | 10.8 s |
> | 24.13.0 | no `requestSignal` | 20.8 s | 0 | | 0 |
> | 22.13.0 | as shipped | 29.3 s | 17 | 0.73 s | 8.1 s |
>
> With a server that answers at once (200,000 calls) there are no stalls, but the run takes 18.0 s instead of 13.8 s. The script follows (`node repro.mjs sdk 60000 10`, then `node repro.mjs no-request-signal 60000 10`).
>
```js
// repro.mjs
// An MCP client and server in one process, the client's fetch into the server's fetch handler (no network),
// 32 concurrent tools/call for a while. Reports event-loop gaps over 50 ms.
// `node repro.mjs`            : the SDK as is (AbortSignal.any per request)
// `node repro.mjs no-request-signal` : the same, with each send's requestSignal dropped (and no signal on the Request)
// Optional: [calls] [delayMs], the server waiting delayMs per call (as an fsync would).
import { performance } from 'node:perf_hooks';
import { Server, createMcpHandler } from '@modelcontextprotocol/server';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

const mode = process.argv[2] ?? 'sdk';
const CALLS = Number(process.argv[3] ?? 200_000);
const DELAY_MS = Number(process.argv[4] ?? 0); // the server's wait per call (an I/O stand-in, e.g. an fsync)
const handler = createMcpHandler(() => {
  const server = new Server({ name: 'repro', version: '0' }, { capabilities: { tools: {} } });
  server.setRequestHandler('tools/list', () => ({ tools: [{ name: 'noop', inputSchema: { type: 'object' } }] }));
  server.setRequestHandler('tools/call', async () => {
    if (DELAY_MS > 0) await new Promise((done) => setTimeout(done, DELAY_MS));
    return { content: [{ type: 'text', text: 'ok' }] };
  });
  return server;
});
const strip = mode === 'no-request-signal';
const transport = new StreamableHTTPClientTransport(new URL('http://127.0.0.1/mcp'), {
  fetch: (url, init) => handler.fetch(new Request(url, strip ? { ...init, signal: null } : init)),
});
const used = strip
  ? new Proxy(transport, {
      get: (t, p) => (p === 'send' ? (m, o) => t.send(m, o && { ...o, requestSignal: undefined }) : typeof t[p] === 'function' ? t[p].bind(t) : t[p]),
      set: (t, p, v) => Reflect.set(t, p, v, t),
    })
  : transport;
const client = new Client({ name: 'repro', version: '0' }, { versionNegotiation: { mode: { pin: '2026-07-28' } } });
await client.connect(used);

let beat = performance.now();
const gaps = [];
const timer = setInterval(() => {
  const now = performance.now();
  if (now - beat - 10 > 50) gaps.push(Math.round(now - beat - 10));
  beat = now;
}, 10);
let next = 0;
const t0 = performance.now();
await Promise.all(Array.from({ length: 32 }, async () => {
  while (next < CALLS) {
    next++;
    await client.callTool({ name: 'noop', arguments: {} });
  }
}));
clearInterval(timer);
console.log(JSON.stringify({ node: process.version, mode, calls: CALLS, delayMs: DELAY_MS, protocol: client.getNegotiatedProtocolVersion(), seconds: Math.round((performance.now() - t0) / 100) / 10, gapsOver50ms: gaps.length, longestGapMs: Math.max(0, ...gaps), stalledMs: gaps.reduce((a, b) => a + b, 0) }));
await client.close();
```

> **Cause.** `StreamableHTTPClientTransport._send` composes `anySignal(transportSignal, options.requestSignal)`, that is `AbortSignal.any([...])`, whenever both exist. The protocol layer passes a `requestSignal` for every request on a 2026-era connection, because the transport sets `hasPerRequestStream`. `transportSignal` (`_abortController.signal`) lives as long as the connection, so every request adds a dependant to it. In Node's `lib/internal/abort_controller.js`, `AbortSignal.any` registers each composed signal with `dependantSignalsCleanupRegistry`. When a composed signal is collected, the callback walks the source signal's whole `kDependantSignals` set to delete dead references. When requests live long enough to survive a minor GC, a major GC collects thousands at once, and each one's finalizer walks a set of thousands: quadratic work, run as one long pause.
>
> **A trap for the fix.** Passing the connection's signal straight to `fetch` (as `_send` already does when there is no `requestSignal`) moves the cost into undici. `new Request(url, { signal })` adds an `abort` listener per request to that signal (`MaxListenersExceededWarning`; 22,000 listeners in one of our runs), released only by a finalizer.
>
> **Suggestion.** Don't make per-request signals dependants of a connection-lifetime signal. For example, keep each request's `AbortController` in a set on the transport, abort them all in `close()`, and pass `fetch` only the request's own signal. Separately, Node's finalizer could delete only its own reference instead of walking the set.

## Independent review

An independent reviewer (Gemini 4 Neon, working in an isolated clone) reviewed 2e4636f and judged it **adopt with changes**. It checked:
- **Equal removal.** The artifact is removed equally for B1′ and every variant, and every benchmark client (including wrap mode's B1w′ and W0′ and both copies harnesses) goes through the harness transport. Its full-length N=32 runs: G0′d's event-loop delay maximum fell from 839.9 ms to 13.5 ms and Gp′d's from 187.6 ms to 19.4 ms. In the one-busy-one-idle cell, the idle copy's 100 ms caller p99 fell from 853.3 ms to 29.26 ms.
- **No distortion.** Against the alternative of clearing the transport's private `_abortController`, the harness transport's differences were 0.03 to 0.13 ms, equal for B1′ and the variants, so variant − B1′ is not distorted. MCPack's server-side signal handling still runs, because every web `Request` has a signal of its own.
- **Byte-identical requests** at L1 and at L2 (11 requests over loopback; `AbortSignal.any` 10 calls with the SDK transport, 0 with the harness's).
- **Public seams only**, with SDK 2.x robustness. One stated limit: an SDK that compared the transport's identity inside callbacks would see the proxy, not the transport (judged unlikely).

Its four changes, all applied on this branch as new commits:
1. **An L2 unit test:** CT-6 above.
2. **No rebinding of own callback properties on every read.** `onmessage`, `onerror` and `onclose`, set by the client on the transport, come back as they were set. Inherited methods are bound once, and the same bound function is returned on every read (CT-4 checks both).
3. **`selectClientTransport(undefined)` resets to `harness`.** I kept the per-process selection rather than threading the choice through every harness builder: each run is its own process and selects once, from its spec, before building anything, so a module-level choice cannot leak between runs. Threading it would change more harness code than the fix.
4. **`eldMaxMs` in each run's result**, reported only (above). It showed that at L1 the in-process variants without I/O never yield to the event loop, so for them the field is `null`.

## For the board

1. **The harness transport removes the cause in place, and it changes only the benchmark's client transport.** The client stays in the server's process; the requests the server receives are the SDK's own (CT-1). B1′ moves by about −0.2 ms, gated G0′ and Gp′ minus B1′ stay where they are within the repetitions' spread, and the durable variants lose the stalls that inflated them at N=32. This is the recommended alternative to option a.
2. **What adopting it changes.** Judged durable figures at N=32 would drop (G0′d − B1′ about 20 → 13 ms; Gp′d − B1′ about 57 → 24 ms on this machine). In-process gated and B1′ figures do not shift beyond noise, so Phase 18's judged figures stay comparable. 19-16's CI rows so far used the old client, so rows before and after the change should be marked.
3. **Decisions for the board:** adopt `harness` as the benchmark's client transport (`--client-transport`, default `harness` on this branch); keep `--client-transport sdk` for comparison, or drop it; and file the draft SDK issue above, which is an outward-facing step. The tripwire in CT-2 shows when an SDK update makes the harness transport unnecessary.
4. **Option a** (`prep/19-harness-client-process`) stays on its branch, as asked, and is not recommended.
