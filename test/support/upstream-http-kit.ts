/**
 * What the tests of `UpstreamHttpTransport` share: certificates, the fault
 * server, a transport to it, and a check that no error repeats a secret. Each
 * test file that imports this gets its own copy, with the hooks installed.
 */
import { inspect } from 'node:util';
import type { JSONRPCMessage } from '@modelcontextprotocol/server';
import { afterAll, afterEach, expect, vi } from 'vitest';
import { UpstreamHttpTransport, UpstreamNotSentError, UpstreamUnknownError } from '../../src/transport/upstream-http.js';
import type { UpstreamHttpOptions } from '../../src/transport/upstream-http.js';
import { makeCertificates } from './certificates.js';
import { startHttpsUpstream } from './https-upstream.js';
import type { Fault } from './https-upstream.js';

export const certificates = makeCertificates();
export const secretHeaders = [{ name: 'Authorization', scheme: 'Bearer', value: 'MARKER-credential' }];
export const cleanups: Array<() => unknown> = [];
export const errors: unknown[] = [];

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  // Whatever a test provoked, no error repeats a header, the server's text or Node's own error.
  for (const error of errors.splice(0)) {
    expect(error instanceof UpstreamNotSentError || error instanceof UpstreamUnknownError).toBe(true);
    expect(inspect(error, { depth: 9, showHidden: true })).not.toContain('MARKER');
    expect(error).not.toHaveProperty('cause');
  }
});
afterAll(() => certificates.remove());

export async function serve(identity = certificates.good, faults: Record<string, Fault> = {}, tls: object = {}) {
  const upstream = await startHttpsUpstream({ ...identity, ...tls }, faults);
  cleanups.push(() => upstream.close());
  return upstream;
}

/** A started transport that trusts the test CA. `answers` is what it handed on. */
export async function open(url: string, options: Partial<UpstreamHttpOptions> = {}): Promise<{ transport: UpstreamHttpTransport; answers: JSONRPCMessage[] }> {
  const defaults = { headers: [{ name: 'X-Plain', value: 'MARKER-plain' }], secretHeaders, ca: [certificates.ca], idleTimeoutMs: 300_000, allowPeer: undefined };
  const transport = new UpstreamHttpTransport({ url, ...defaults, ...options });
  const answers: JSONRPCMessage[] = [];
  transport.onmessage = (message) => void answers.push(message);
  cleanups.push(() => transport.close());
  await transport.start();
  return { transport, answers };
}

export const call = (name: string, id = 1, extra: object = {}): JSONRPCMessage => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, ...extra } });
export const cancel = (requestId = 1): JSONRPCMessage => ({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId } });

export const initialize: JSONRPCMessage = {
  ...{ jsonrpc: '2.0', id: 0, method: 'initialize' },
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
};

/** An `initialize` that gives this session ID. */
export const withSession = (id: string): Record<string, Fault> => ({ initialize: ({ response, answer }) => void response.setHeader('Mcp-Session-Id', id).end(answer) });

export const turn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** `answered`, `unknown` with the status or the problem if there was one, or the reason and code of a *not sent*. */
export const outcome = (sending: Promise<void>): Promise<string> =>
  sending.then(() => 'answered', (error: unknown) => {
    errors.push(error);
    const words = error instanceof UpstreamNotSentError ? [error.reason, error.code] : ['unknown', (error as UpstreamUnknownError).status, (error as UpstreamUnknownError).problem];
    return words.filter((word) => word !== undefined).join(' ');
  });

/** Waits on real I/O, also while the timers are fake. */
export async function until(condition: () => boolean): Promise<void> {
  const limit = performance.now() + 4_000;
  while (!condition()) {
    if (performance.now() > limit) throw new Error('the condition never held');
    await turn();
  }
}

/** What it settled with, or `pending` if it still hasn't after some turns of the event loop. */
export async function settled(sending: Promise<string>): Promise<string> {
  for (let turns = 0; turns < 20; turns++) await turn();
  return Promise.race([sending, Promise.resolve('pending')]);
}
