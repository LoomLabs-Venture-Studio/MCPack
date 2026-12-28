/**
 * What happens when an HTTP upstream ends MCPack's session, and stopping (21B contracts §3.6, §3.7).
 */
import { describe, expect, it } from 'vitest';
import { UpstreamSecrets } from '../src/transport/upstream-secrets.js';
import { certificates, initialize, open, serve, withSession } from './support/upstream-http-kit.js';

const TOKEN = 'MARKER-credential-0123456789';
const sid = (n: number): string => `MARKER-session-id-${n}`;

// ─── The transport's part ──────────────────────────────────────────────────────

describe('the DELETE of a session', () => {
  it('is one request without a body, with the headers of every other, also after close; a session without an ID gets none', async () => {
    const upstream = await serve(certificates.good, withSession(sid(1)));
    const { transport } = await open(upstream.url);
    await transport.send(initialize);
    transport.setProtocolVersion('2025-06-18');
    await transport.close();
    expect(upstream.messages('DELETE')).toEqual([]);
    await Promise.all([transport.endSession(), transport.endSession()]);
    await transport.endSession();
    expect(upstream.received).toHaveLength(2);
    const { host, ...headers } = upstream.received[1]!.headers;
    expect([host, upstream.received[1]!.body, upstream.messages('DELETE')]).toEqual([`127.0.0.1:${upstream.port}`, '', [{ method: 'DELETE' }]]);
    expect(headers).toEqual({
      ...{ 'x-plain': 'MARKER-plain', accept: 'application/json, text/event-stream', 'accept-encoding': 'identity', 'user-agent': 'mcpack' },
      ...{ 'mcp-protocol-version': '2025-06-18', authorization: 'Bearer MARKER-credential', 'mcp-session-id': sid(1), connection: 'close' },
    });

    const without = await serve();
    const other = await open(without.url);
    await other.transport.send(initialize);
    await other.transport.endSession();
    expect(without.received).toHaveLength(1);
  });

  it('a new session ID is compared with the credentials only, and the one before is no longer searched for', () => {
    const secrets = new UpstreamSecrets([{ name: 'x', value: TOKEN }]);
    for (const id of [sid(1), sid(1), `${sid(1)}-longer`]) expect([secrets.keepSession(id), secrets.areIn(`it is ${id}`)]).toEqual([true, true]);
    expect(secrets.areIn(sid(1))).toBe(false);
    expect([secrets.keepSession(`${TOKEN}-1`), secrets.keepSession('a b'), secrets.areIn(`${sid(1)}-longer`)]).toEqual([false, false, true]);
    // A short one takes its place too.
    expect([secrets.keepSession('short'), secrets.areIn(`short ${sid(1)}-longer`), secrets.areIn(TOKEN)]).toEqual([true, false, true]);
  });
});
