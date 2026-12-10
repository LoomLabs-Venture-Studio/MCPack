/**
 * The benchmark's client transport (19-16 prep; test/harness/client-transport.ts):
 * the same requests as the SDK's transport, without an `AbortSignal.any` per
 * request, through public seams only. These run on the installed SDK, so an
 * SDK 2.x update that changes what the SDK sends, or how it composes signals,
 * fails here first.
 *
 * - CT-1: the face receives the same requests from both transports: method,
 *   URL, every header and the body, request by request.
 * - CT-2: the harness transport composes no signal; the SDK's composes one
 *   per call (a tripwire: when an update stops that, revisit the module).
 * - CT-3: under the harness transport no request follows the long-lived
 *   transport signal; under the SDK's, every one does.
 * - CT-4: the wrapper forwards everything and drops only `requestSignal`.
 * - CT-5: the selection a run's child makes from its spec.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Server, createMcpHandler } from '@modelcontextprotocol/server';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import type { Transport, TransportSendOptions } from '@modelcontextprotocol/client';
import { BENCH_TOOL, NOOP_TEXT, w1Args } from './harness/corpus.js';
import {
  CLIENT_TRANSPORTS,
  connectBenchClient,
  selectClientTransport,
  selectedClientTransport,
  withoutRequestSignals,
} from './harness/client-transport.js';
import type { ClientTransportKind } from './harness/client-transport.js';
import { ENDPOINT, PROTOCOL } from './harness/latency-variants.js';

interface Seen {
  readonly method: string;
  readonly url: string;
  readonly headers: readonly (readonly [string, string])[];
  readonly body: string;
}

/** B1′'s bare server behind a face that records every request it receives. */
function recordingFace(): { face: (request: Request) => Promise<Response>; seen: Seen[]; requests: Request[] } {
  const handler = createMcpHandler(() => {
    const server = new Server({ name: 'ct-bare', version: '0' }, { capabilities: { tools: {} } });
    server.setRequestHandler('tools/list', () => ({ tools: [BENCH_TOOL] }));
    server.setRequestHandler('tools/call', () => ({ content: [{ type: 'text', text: NOOP_TEXT }] }));
    return server;
  });
  const seen: Seen[] = [];
  const requests: Request[] = [];
  return {
    seen,
    requests,
    face: async (request) => {
      requests.push(request);
      seen.push({
        method: request.method,
        url: request.url,
        headers: [...request.headers.entries()].sort(([a], [b]) => a.localeCompare(b)),
        body: await request.clone().text(),
      });
      return handler.fetch(request);
    },
  };
}

/** Connects with `kind`, makes `calls` W1 calls one after another, closes; returns what the face saw. */
async function session(kind: ClientTransportKind, calls: number): Promise<ReturnType<typeof recordingFace>> {
  const recorded = recordingFace();
  const client = await connectBenchClient(new URL(ENDPOINT), { name: 'ct', protocol: PROTOCOL, face: recorded.face, token: 'ct-token', kind });
  expect(client.getNegotiatedProtocolVersion()).toBe(PROTOCOL);
  for (let i = 0; i < calls; i++) {
    const result = (await client.callTool({ name: BENCH_TOOL.name, arguments: w1Args(i) })) as { isError?: unknown };
    expect(result.isError).toBeFalsy();
  }
  await client.close();
  return recorded;
}

afterEach(() => {
  vi.restoreAllMocks();
  selectClientTransport('harness');
});

describe('CT: the benchmark client transport', () => {
  it('CT-1: the face receives the same requests from both transports (method, URL, every header, body)', async () => {
    const sdk = await session('sdk', 5);
    const harness = await session('harness', 5);
    expect(sdk.seen.length).toBeGreaterThanOrEqual(6);
    expect(harness.seen).toEqual(sdk.seen);
    // The pinned era's headers are there, and the bearer token.
    const call = harness.seen.find((s) => s.body.includes('"tools/call"'))!;
    const headers = new Map(call.headers);
    expect(headers.get('mcp-protocol-version')).toBe(PROTOCOL);
    expect(headers.get('mcp-method')).toBe('tools/call');
    expect(headers.get('mcp-name')).toBe(BENCH_TOOL.name);
    expect(headers.get('authorization')).toBe('Bearer ct-token');
  });

  it('CT-2: the harness transport composes no abort signal; the SDK transport composes one per call (tripwire)', async () => {
    const any = vi.spyOn(AbortSignal, 'any');
    await session('harness', 20);
    expect(any).not.toHaveBeenCalled();
    await session('sdk', 20);
    // If an SDK update stops composing per request, this fails: the harness transport may no longer be needed.
    expect(any.mock.calls.length).toBeGreaterThanOrEqual(20);
  });

  it('CT-3: under the harness transport no request follows the transport signal; under the SDK transport every one does', async () => {
    const harness = await session('harness', 3);
    expect(harness.requests.length).toBeGreaterThan(0);
    // client.close() aborted the transport's own controller.
    for (const request of harness.requests) expect(request.signal.aborted).toBe(false);
    const sdk = await session('sdk', 3);
    const calls = sdk.requests.filter((_, i) => sdk.seen[i]!.body.includes('"tools/call"'));
    expect(calls.length).toBe(3);
    for (const request of calls) expect(request.signal.aborted).toBe(true);
  });

  it('CT-4: the wrapper forwards every property and method, and drops only requestSignal', async () => {
    const sent: (TransportSendOptions | undefined)[] = [];
    const fake = {
      hasPerRequestStream: true,
      sessionId: 'sess-1',
      started: 0,
      async start() {
        this.started++;
      },
      async send(_message: unknown, options?: TransportSendOptions) {
        sent.push(options);
      },
      async close() {},
      setProtocolVersion(version: string) {
        this.sessionId = `v:${version}`;
      },
    };
    const wrapped = withoutRequestSignals(fake as unknown as Transport);
    expect(wrapped.hasPerRequestStream).toBe(true);
    expect(wrapped.sessionId).toBe('sess-1');
    await wrapped.start();
    expect(fake.started).toBe(1);
    wrapped.setProtocolVersion?.('2026-07-28');
    expect(fake.sessionId).toBe('v:2026-07-28');
    const onmessage = (): void => undefined;
    wrapped.onmessage = onmessage;
    expect((fake as unknown as Transport).onmessage).toBe(onmessage);
    const signal = new AbortController().signal;
    const message = { jsonrpc: '2.0' as const, method: 'ping', id: 1 };
    await wrapped.send(message, { relatedRequestId: 7, requestSignal: signal });
    await wrapped.send(message);
    await wrapped.send(message, { relatedRequestId: 8 });
    expect(sent).toEqual([{ relatedRequestId: 7 }, undefined, { relatedRequestId: 8 }]);
    // The SDK transport behind it is still the SDK's.
    const sdkTransport = new StreamableHTTPClientTransport(new URL(ENDPOINT));
    const wrappedSdk = withoutRequestSignals(sdkTransport);
    expect(wrappedSdk).toBeInstanceOf(StreamableHTTPClientTransport);
    expect(wrappedSdk.hasPerRequestStream).toBe(sdkTransport.hasPerRequestStream);
  });

  it('CT-5: a run selects its transport from its spec; harness by default; anything else is refused', () => {
    expect(selectedClientTransport()).toBe('harness');
    expect(CLIENT_TRANSPORTS).toEqual(['harness', 'sdk']);
    selectClientTransport(undefined);
    expect(selectedClientTransport()).toBe('harness');
    selectClientTransport('sdk');
    expect(selectedClientTransport()).toBe('sdk');
    expect(() => selectClientTransport('fetch' as ClientTransportKind)).toThrow(/unknown client transport/);
  });
});
