/**
 * The benchmark's MCP client transport (19-16 prep, pending the board).
 *
 * Why: SDK 2.4.0's `StreamableHTTPClientTransport` composes
 * `AbortSignal.any([transportSignal, requestSignal])` for every request on a
 * 2026-era connection. Node's cleanup of those composed signals walks the
 * long-lived transport signal's whole dependant set once per collected
 * signal (`lib/internal/abort_controller.js`, the same in Node 22.13.0,
 * 22.23.3 and 24.13.0), so its cost grows with the square of the requests
 * between collections. In a long run that becomes event-loop stalls of up to
 * a second, in the process the benchmark measures (19-08's investigation;
 * HARNESS-CLIENT-NOSIGNAL.md).
 *
 * What this changes: only how the benchmark's client hands abort signals
 * around. The client is the SDK's own `Client` over the SDK's own
 * `StreamableHTTPClientTransport`, in the server's process as before, so
 * every HTTP request, header, body and response is the SDK's. Two public
 * seams keep any per-request signal off the long-lived one:
 *
 * 1. {@link withoutRequestSignals}: every `send` reaches the SDK transport
 *    without `TransportSendOptions.requestSignal` (a documented, optional
 *    option of the public `Transport` interface), so the transport has only
 *    its own signal and composes nothing.
 * 2. {@link benchFetch}: the transport's `fetch` option builds each web
 *    `Request` without a signal. Otherwise undici's `Request` adds an
 *    `abort` listener to the long-lived transport signal per request
 *    (22,000 in a run, released only by a finalizer): the same kind of cost
 *    in another place.
 *
 * What the benchmark loses: a cancelled or timed-out call no longer aborts
 * its HTTP request (the call still rejects on time). The benchmark cancels
 * nothing.
 *
 * Surviving SDK 2.x updates: no private field, no subclass, no patched
 * module. The wrapper is a `Proxy` that forwards every property and method
 * (present or future) to the SDK transport and changes one option of one
 * public method; `fetch` and `requestInit` are public constructor options.
 * `test/latency-client-transport.test.ts` checks, on the installed SDK, that
 * the face receives the same requests from both transports (method, URL,
 * every header, body; CT-1), that the same bytes go over a loopback socket
 * at L2 (CT-6), that the harness transport composes no signal, and that the
 * SDK transport still does (a tripwire: when an update stops it, this module
 * may no longer be needed).
 *
 * @since v2.0 (19-16 prep)
 */

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import type { Transport, TransportSendOptions } from '@modelcontextprotocol/client';

/** The benchmark's client transport: `harness` (this module's, the default) or `sdk` (the SDK's as is: every judged run before 19-16 prep). */
export type ClientTransportKind = 'harness' | 'sdk';
export const CLIENT_TRANSPORTS: readonly ClientTransportKind[] = ['harness', 'sdk'];

export const CLIENT_TRANSPORT_NOTE: Readonly<Record<ClientTransportKind, string>> = {
  harness:
    'the SDK’s Client and StreamableHTTPClientTransport, through two public seams that keep per-request abort signals off the ' +
    'long-lived transport signal (no AbortSignal.any per request); same requests, headers and protocol pin (19-16 prep)',
  sdk: 'the SDK’s Client and StreamableHTTPClientTransport as they are (an AbortSignal.any per request; every judged run before 19-16 prep)',
};

let selected: ClientTransportKind = 'harness';

/**
 * Selects the transport every benchmark client in this process uses. A run's
 * child calls it once, from its spec, before it builds anything; each run is
 * its own process. `undefined` (a spec without the field) selects the
 * default, `harness`, whatever was selected before (review, item 3).
 */
export function selectClientTransport(kind: ClientTransportKind | undefined): void {
  if (kind !== undefined && !CLIENT_TRANSPORTS.includes(kind)) throw new Error(`latency: unknown client transport ${JSON.stringify(kind)}`);
  selected = kind ?? 'harness';
}

export function selectedClientTransport(): ClientTransportKind {
  return selected;
}

/**
 * The SDK transport, with every `send` stripped of `requestSignal` and
 * everything else forwarded unchanged: properties, methods and the callbacks
 * the client installs (`onmessage`, `onerror`, `onclose`) all live on the
 * SDK transport itself. Own properties (those callbacks included) are
 * returned as they are; inherited methods are bound to the SDK transport
 * once and the same bound function is returned on every read (review, item
 * 2), so `wrapped.onmessage === wrapped.onmessage` and
 * `wrapped.start === wrapped.start`.
 */
export function withoutRequestSignals(transport: Transport): Transport {
  const send = (message: Parameters<Transport['send']>[0], options?: TransportSendOptions): Promise<void> => {
    if (options === undefined || options.requestSignal === undefined) return transport.send(message, options);
    const { requestSignal: _dropped, ...rest } = options;
    return transport.send(message, rest);
  };
  const bound = new Map<PropertyKey, { readonly from: unknown; readonly fn: unknown }>();
  return new Proxy(transport, {
    get(target, prop) {
      if (prop === 'send') return send;
      const value: unknown = Reflect.get(target, prop, target);
      if (typeof value !== 'function' || Object.hasOwn(target, prop)) return value;
      // An inherited method: bound to the SDK transport (its own `this`, private fields included), once per function.
      const cached = bound.get(prop);
      if (cached !== undefined && cached.from === value) return cached.fn;
      const fn = (value as (...args: unknown[]) => unknown).bind(target);
      bound.set(prop, { from: value, fn });
      return fn;
    },
    set(target, prop, value) {
      return Reflect.set(target, prop, value, target);
    },
  });
}

/** `init` without its signal. */
function unsignalled(init: RequestInit | undefined): RequestInit | undefined {
  if (init?.signal === undefined || init.signal === null) return init;
  return { ...init, signal: null };
}

/**
 * The transport's `fetch`: into `face` in process (each request a web
 * `Request`, as before), or the global `fetch` over the network (L2). For
 * `harness` the request carries no signal.
 */
export function benchFetch(
  kind: ClientTransportKind,
  face: ((request: Request) => Promise<Response>) | undefined,
): ((url: string | URL, init?: RequestInit) => Promise<Response>) | undefined {
  if (face !== undefined) {
    return kind === 'harness'
      ? (u: string | URL, init?: RequestInit) => face(new Request(u, unsignalled(init)))
      : (u: string | URL, init?: RequestInit) => face(new Request(u, init));
  }
  return kind === 'harness' ? (u: string | URL, init?: RequestInit) => fetch(u, unsignalled(init)) : undefined;
}

/**
 * A benchmark client, connected: the SDK client pinned to `protocol`, over
 * the SDK transport to `url` (into `face` in process when given), with the
 * bearer token, through the selected transport (or `opts.kind`). The caller
 * checks the negotiated era.
 */
export async function connectBenchClient(
  url: URL,
  opts: {
    readonly name: string;
    readonly protocol: string;
    readonly face?: (request: Request) => Promise<Response>;
    readonly token?: string;
    readonly kind?: ClientTransportKind;
  },
): Promise<Client> {
  const kind = opts.kind ?? selected;
  const client = new Client({ name: opts.name, version: '0' }, { versionNegotiation: { mode: { pin: opts.protocol } } });
  const fetchFn = benchFetch(kind, opts.face);
  const transport = new StreamableHTTPClientTransport(url, {
    ...(fetchFn === undefined ? {} : { fetch: fetchFn }),
    ...(opts.token === undefined ? {} : { requestInit: { headers: { authorization: `Bearer ${opts.token}` } } }),
  });
  await client.connect(kind === 'harness' ? withoutRequestSignals(transport) : transport);
  return client;
}
