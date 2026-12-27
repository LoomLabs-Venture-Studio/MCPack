/**
 * `UpstreamHttpTransport` (21B contracts §2.1 to §2.6, §3.2, §3.7) against a
 * local HTTPS server that misbehaves: HU-T1 to HU-T5 and HU-O5.
 */
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { ClientRequest } from 'node:http';
import { Agent } from 'node:https';
import { connect as connectTcp, createServer as createTcpServer } from 'node:net';
import type { AddressInfo, Socket } from 'node:net';
import { join } from 'node:path';
import type { TLSSocket } from 'node:tls';
import { fileURLToPath } from 'node:url';
import { inspect } from 'node:util';
import { Client } from '@modelcontextprotocol/client';
import type { JSONRPCMessage } from '@modelcontextprotocol/server';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { UpstreamHttpTransport, UpstreamNotSentError, UpstreamUnknownError } from '../src/transport/upstream-http.js';
import type { UpstreamHttpOptions } from '../src/transport/upstream-http.js';
import { makeCertificates } from './support/certificates.js';
import { startHttpsUpstream } from './support/https-upstream.js';
import type { Fault } from './support/https-upstream.js';
import type { ChildInput, ChildResult } from './support/upstream-http-child.js';

const certificates = makeCertificates();
const secretHeaders = Object.entries({ Authorization: 'Bearer MARKER-credential', 'Mcp-Session-Id': 'MARKER-session' }).map(([name, value]) => ({ name, value }));
const cleanups: Array<() => unknown> = [];
const errors: unknown[] = [];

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

async function serve(identity = certificates.good, faults: Record<string, Fault> = {}, tls: object = {}) {
  const upstream = await startHttpsUpstream({ ...identity, ...tls }, faults);
  cleanups.push(() => upstream.close());
  return upstream;
}

async function listen(onSocket: (socket: Socket) => void): Promise<number> {
  const server = createTcpServer(onSocket);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => server.close());
  return (server.address() as AddressInfo).port;
}

/** A started transport that trusts the test CA. `answers` is what it handed on. */
async function open(url: string, options: Partial<UpstreamHttpOptions> = {}): Promise<{ transport: UpstreamHttpTransport; answers: JSONRPCMessage[] }> {
  const defaults = { headers: [{ name: 'X-Plain', value: 'MARKER-plain' }], secretHeaders, ca: [certificates.ca], idleTimeoutMs: 300_000 };
  const transport = new UpstreamHttpTransport({ url, ...defaults, ...options });
  const answers: JSONRPCMessage[] = [];
  transport.onmessage = (message) => void answers.push(message);
  cleanups.push(() => transport.close());
  await transport.start();
  return { transport, answers };
}

const call = (name: string, id = 1, extra: object = {}): JSONRPCMessage => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, ...extra } });
const cancel = (requestId = 1): JSONRPCMessage => ({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId } });

/** `answered`, `unknown` with the status if there was one, or the reason and code of a *not sent*. */
const outcome = (sending: Promise<void>): Promise<string> =>
  sending.then(() => 'answered', (error: unknown) => {
    errors.push(error);
    const words = error instanceof UpstreamNotSentError ? [error.reason, error.code] : ['unknown', (error as UpstreamUnknownError).status];
    return words.filter((word) => word !== undefined).join(' ');
  });

const turn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const fakeTimers = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

/** Waits on real I/O, also while the timers are fake. */
async function until(condition: () => boolean): Promise<void> {
  const limit = performance.now() + 4_000;
  while (!condition()) {
    if (performance.now() > limit) throw new Error('the condition never held');
    await turn();
  }
}

/** What it settled with, or `pending` if it still hasn't after some turns of the event loop. */
async function settled(sending: Promise<string>): Promise<string> {
  for (let turns = 0; turns < 20; turns++) await turn();
  return Promise.race([sending, Promise.resolve('pending')]);
}

const CHILD = fileURLToPath(new URL('./support/upstream-http-child.ts', import.meta.url));

async function child(input: ChildInput, env: Record<string, string> = {}, options: readonly string[] = []): Promise<ChildResult & { output: string }> {
  const running = spawn(process.execPath, [...options, '--import', 'tsx', CHILD, JSON.stringify(input)], { env: { PATH: process.env.PATH, ...env } });
  let [stdout, stderr] = ['', ''];
  running.stdout.on('data', (chunk) => (stdout += chunk));
  running.stderr.on('data', (chunk) => (stderr += chunk));
  const code = await new Promise((resolve) => running.on('close', resolve));
  expect(code, stderr.slice(-2_000)).toBe(0);
  return { ...(JSON.parse(stdout.trim().split('\n').at(-1)!) as ChildResult), output: stdout + stderr };
}

describe('HU-T1: no variable or Node option changes the settings', () => {
  const other = join(certificates.dir, 'other.pem');
  const conf = join(certificates.dir, 'weak.cnf');
  const weak = `CipherString=ALL:@SECLEVEL=0\nMinProtocol=TLSv1\nVerifyCAFile=${other}\n`;
  writeFileSync(conf, `nodejs_conf=init\nopenssl_conf=init\n[init]\nssl_conf=ssl\n[ssl]\nsystem_default=weak\n[weak]\n${weak}`);

  // `trusted`: whether Node's defaults then trust that server, and send it the control request.
  it.each<[string, Record<string, string>, string[], boolean]>([
    ['clean', {}, [], false],
    ['NODE_TLS_REJECT_UNAUTHORIZED=0', { NODE_TLS_REJECT_UNAUTHORIZED: '0' }, [], true],
    ['NODE_EXTRA_CA_CERTS', { NODE_EXTRA_CA_CERTS: other }, [], true],
    ['SSL_CERT_FILE with --use-openssl-ca', { SSL_CERT_FILE: other }, ['--use-openssl-ca'], true],
    ['OPENSSL_CONF', { OPENSSL_CONF: conf }, [], false],
  ])('%s: an untrusted server receives nothing', async (_name, env, options, trusted) => {
    const upstream = await serve(certificates.untrusted);
    for (const ca of [{}, { ca: [certificates.ca] }]) {
      const transport = { url: upstream.url, secretHeaders, idleTimeoutMs: 5_000, ...ca };
      expect(await child({ transport, tool: 'ok', control: { header: 'x' } }, env, options)).toMatchObject({ outcome: 'untrusted UNABLE_TO_VERIFY_LEAF_SIGNATURE', control: trusted });
    }
    expect(upstream.received.filter(({ headers }) => headers['x-control'] === undefined)).toEqual([]);
  });

  // With a trusted server: what MCPack makes of its answer, and whether Node's defaults take it.
  it.each<[string, object, string, string, boolean, Record<string, string>?]>([
    ['--tls-cipher-list=AES128-SHA', { ciphers: 'AES128-SHA', maxVersion: 'TLSv1.2' }, 'ok', 'unreachable', true],
    ['--tls-max-v1.2', { minVersion: 'TLSv1.3' }, 'ok', 'answered', false],
    // OpenSSL's own level rules TLS 1.1 out too, unless its configuration lowers it.
    ['--tls-min-v1.0', { minVersion: 'TLSv1', maxVersion: 'TLSv1.1', ciphers: 'ALL:@SECLEVEL=0' }, 'ok', 'unreachable ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION', true, { OPENSSL_CONF: conf }],
    ['--insecure-http-parser', {}, 'badHeader', 'unknown', true],
    ['--max-http-header-size=99999', {}, 'longHeader', 'unknown', true],
  ])('%s: MCPack keeps its own setting', async (option, tls, tool, expected, control, env) => {
    const withHeader = (value: string): Fault => ({ tls: socket, answer }) => {
      socket.end(`HTTP/1.1 200 OK\r\nContent-Length: ${answer.length}\r\nX: ${value}\r\nConnection: close\r\n\r\n${answer}`);
    };
    const { url } = await serve(certificates.good, { badHeader: withHeader('a\x01b'), longHeader: withHeader('x'.repeat(20_000)) }, tls);
    const transport = { url, secretHeaders, ca: [certificates.ca], idleTimeoutMs: 5_000 };
    const result = await child({ transport, tool, control: { header: 'x', ca: certificates.ca } }, env, [option]);
    expect(result).toMatchObject({ outcome: expect.stringContaining(expected), control });
  });
});

it.each([
  ['expired', 'CERT_HAS_EXPIRED'],
  ['misnamed', 'ERR_TLS_CERT_ALTNAME_INVALID'],
  ['selfSigned', 'DEPTH_ZERO_SELF_SIGNED_CERT'],
  ['untrusted', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE'],
] as const)('HU-T2: a certificate that is %s: not sent, and the server receives nothing', async (kind, code) => {
  const upstream = await serve(certificates[kind]);
  const { transport } = await open(upstream.url);
  expect(await outcome(transport.send(call('ok')))).toBe(`untrusted ${code}`);
  expect(upstream.received).toEqual([]);
});

it.each(['TLSv1.2', 'TLSv1.3'] as const)('HU-T2: over %s, connections share one TLS context and no session: each checks the certificate it is given', async (version) => {
  const upstream = await serve(certificates.good, {}, { minVersion: version, maxVersion: version });
  const seen: unknown[] = [];
  upstream.server.on('secureConnection', (socket) => seen.push([socket.alpnProtocol, socket.isSessionReused()]));
  const create = vi.spyOn(Agent.prototype, 'createConnection');
  let tickets = 0;
  const { transport } = await open(upstream.url, { allowPeer: (socket) => (socket.on('session', () => tickets++), true) });
  const send = () => outcome(transport.send(call('ok')));
  expect([await send(), await send()]).toEqual(['answered', 'answered']);
  expect(seen).toEqual([['http/1.1', false], ['http/1.1', false]]);
  expect(tickets).toBeGreaterThanOrEqual(2);
  for (const [kind, expected] of [['untrusted', 'untrusted UNABLE_TO_VERIFY_LEAF_SIGNATURE'], ['misnamed', 'untrusted ERR_TLS_CERT_ALTNAME_INVALID'], ['good', 'answered']] as const) {
    upstream.server.setSecureContext({ ...certificates[kind], minVersion: version, maxVersion: version });
    expect(await send()).toBe(expected);
  }
  expect(upstream.received).toHaveLength(3);
  const contexts = new Set(create.mock.calls.map(([options]) => (options as unknown as { secureContext?: object }).secureContext));
  expect([...contexts]).toEqual([expect.any(Object)]);
});

it('HU-T3: under NODE_DEBUG neither the credential nor the session ID is printed', async () => {
  const upstream = await serve();
  const transport = { url: upstream.url, secretHeaders, ca: [certificates.ca], idleTimeoutMs: 5_000 };
  const result = await child({ transport, tool: 'ok', control: { header: 'CONTROL', ca: certificates.ca } }, { NODE_DEBUG: 'https,tls,http' });
  expect(result).toMatchObject({ outcome: 'answered', control: true });
  expect(upstream.received[0]!.headers).toMatchObject({ authorization: 'Bearer MARKER-credential', 'mcp-session-id': 'MARKER-session' });
  // Node does print a header that a request is created with.
  expect(result.output).toContain('CONTROL');
  expect(result.output).not.toContain('MARKER');
});

it('HU-T4: with proxy variables set, the proxy gets no connection', async () => {
  let connections = 0;
  const url = `http://127.0.0.1:${await listen((socket) => (connections++, socket.destroy()))}`;
  const names = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy'];
  const env = { ...Object.fromEntries(names.map((name) => [name, url])), NODE_USE_ENV_PROXY: '1' };
  const input = { transport: { url: (await serve()).url, ca: [certificates.ca], idleTimeoutMs: 5_000 }, tool: 'ok' };
  expect(await child(input, env)).toMatchObject({ outcome: 'answered' });
  expect(connections).toBe(0);
  // Node's own agent does use it, in a Node that has the feature.
  await child({ ...input, control: { header: 'x', ca: certificates.ca } }, env);
  expect(connections).toBe(process.allowedNodeEnvironmentFlags.has('--use-env-proxy') ? 1 : 0);
});

describe('HU-T5: the bounds of one connection', () => {
  it('connecting: 10 s, the TLS handshake included', async () => {
    const upstream = await serve();
    const held: Socket[] = [];
    const port = await listen((socket) => held.push(socket));
    fakeTimers();
    const { transport } = await open(`https://127.0.0.1:${port}/`);
    const [stuck, late] = [outcome(transport.send(call('ok', 1))), outcome(transport.send(call('ok', 2)))];
    await until(() => held.length === 2);
    vi.advanceTimersByTime(9_999);
    expect(await settled(stuck)).toBe('pending');
    held[1]!.pipe(connectTcp(upstream.port, '127.0.0.1')).pipe(held[1]!);
    expect(await late).toBe('answered');
    vi.advanceTimersByTime(1);
    expect(await stuck).toBe('unreachable');
  });

  it('silence: idleTimeoutMs after the last byte, of the headers or of the body', async () => {
    let [server, client]: TLSSocket[] = [];
    const upstream = await serve(certificates.good, { drip: ({ tls }) => void (server = tls) });
    fakeTimers();
    const { transport } = await open(upstream.url, { idleTimeoutMs: 1_000, allowPeer: (socket) => ((client = socket), true) });
    const sending = outcome(transport.send(call('drip')));
    await until(() => server !== undefined);
    for (const piece of ['HTTP/1.1 200 OK\r\nContent-', 'Length: 99\r\n\r\n{', ' ']) {
      vi.advanceTimersByTime(999);
      expect(await settled(sending)).toBe('pending');
      const before = client!.bytesRead;
      server!.write(piece);
      await until(() => client!.bytesRead > before);
    }
    vi.advanceTimersByTime(999);
    expect(await settled(sending)).toBe('pending');
    vi.advanceTimersByTime(1);
    expect(await sending).toBe('unknown');
  });

  it('headers: 16 KiB as Node counts them; body: 10 MiB', async () => {
    // Node counts the reason, the names and the values, and refuses the 16,384th byte.
    const counted = (length: number) => `OKContent-TypeDateConnectionContent-LengthXapplication/json${new Date().toUTCString()}close${length}`.length;
    const headers = (size: number): Fault => ({ response, answer }) => {
      response.writeHead(200, { 'Content-Length': answer.length, X: 'x'.repeat(size - counted(answer.length)) }).end(answer);
    };
    const body = (size: number): Fault => ({ response, answer }) => response.end(answer.padEnd(size));
    const faults = { headersAt: headers(16_383), headersOver: headers(16_384), bodyAt: body(10_485_760), bodyOver: body(10_485_761) };
    const { transport } = await open((await serve(certificates.good, faults)).url);
    const outcomes = await Promise.all(Object.keys(faults).map((name, id) => outcome(transport.send(call(name, id)))));
    expect(outcomes).toEqual(['answered', 'unknown', 'answered', 'unknown']);
  });
});

describe('HU-O5: the flag', () => {
  const throws = (): never => {
    throw new Error('MARKER-thrown');
  };
  /** Runs `hook` with the next client socket, before the transport sees it. */
  const onSocket = (hook: (socket: TLSSocket) => void): void => {
    const create = Agent.prototype.createConnection;
    vi.spyOn(Agent.prototype, 'createConnection').mockImplementationOnce(function (this: Agent, ...args) {
      const socket = create.apply(this, args) as TLSSocket;
      hook(socket);
      return socket;
    });
  };
  /** When a row acts: with `send()`, in a `secureConnect` listener ahead of the transport's, in step 2, or right after the step. */
  type When = 'at once' | 'before' | 'step 2' | 'after';
  type Act = (transport: UpstreamHttpTransport, socket: TLSSocket) => unknown;
  const giveUp: Act = (transport) => transport.send(cancel());
  const connectLimit: Act = () => vi.advanceTimersByTime(10_000);

  it.each<[string, When, string, number, number, Act]>([
    ['a cancel', 'at once', 'unreachable', 0, 0, giveUp],
    ['a cancel', 'before', 'unreachable', 0, 0, giveUp],
    ['a cancel', 'step 2', 'unreachable', 0, 0, giveUp],
    ['a cancel', 'after', 'unknown', 1, 1, giveUp],
    ['two cancels', 'after', 'unknown', 1, 1, (transport) => Promise.all([transport.send(cancel()), transport.send(cancel())])],
    ['close()', 'before', 'unreachable', 0, 0, (transport) => transport.close()],
    ['the connect limit', 'before', 'unreachable', 0, 0, connectLimit],
    ['the connect limit', 'after', 'answered', 1, 0, connectLimit],
    ['a throw in step 1', 'before', 'unreachable', 0, 0, (transport, socket) => [transport.send(cancel()), vi.spyOn(socket, 'destroy').mockImplementationOnce(throws)]],
    ['a throw in step 2', 'step 2', 'untrusted', 0, 0, throws],
    ['an unauthorized socket', 'before', 'untrusted', 0, 0, (_, socket) => (socket.authorized = false)],
    ['a throw in step 3', 'step 2', 'untrusted', 0, 0, () => vi.spyOn(ClientRequest.prototype, 'setHeader').mockImplementationOnce(throws)],
    ['a throw in step 4', 'step 2', 'untrusted', 0, 0, () => vi.spyOn(globalThis, 'clearTimeout').mockImplementationOnce(throws)],
    ['a throw from end()', 'step 2', 'unknown', 0, 0, () => vi.spyOn(ClientRequest.prototype, 'end').mockImplementationOnce(throws)],
  ])('%s (%s): %s, %i received, %i notices', async (_name, when, expected, calls, notices, act) => {
    const upstream = await serve();
    fakeTimers();
    const acted: unknown[] = [];
    const run = (socket: TLSSocket): unknown => acted.push(act(transport, socket));
    const allowPeer = (socket: TLSSocket): boolean => {
      if (acted.length === 0 && when === 'step 2') run(socket);
      if (acted.length === 0 && when === 'after') queueMicrotask(() => run(socket));
      return true;
    };
    const { transport } = await open(upstream.url, { allowPeer });
    if (when === 'before') onSocket((socket) => socket.once('secureConnect', () => run(socket)));
    const sending = outcome(transport.send(call('ok')));
    if (when === 'at once') run(undefined as never);
    expect(await sending).toBe(expected);
    // A cancel is over once its notice, if there is one, has been answered.
    await Promise.all(acted);
    await transport.close();
    expect(upstream.messages('tools/call')).toHaveLength(calls);
    expect(upstream.messages('notifications/cancelled')).toHaveLength(notices);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('only `true` from allowPeer lets the message go', async () => {
    const upstream = await serve();
    for (const given of [Promise.resolve(true), 1, 'true', {}]) {
      const { transport } = await open(upstream.url, { allowPeer: () => given as boolean });
      expect(await outcome(transport.send(call('ok')))).toBe('untrusted');
    }
    expect(upstream.received).toEqual([]);
  });

  it('an onmessage that throws: unknown', async () => {
    const { transport } = await open((await serve()).url);
    transport.onmessage = throws;
    expect(await outcome(transport.send(call('ok')))).toBe('unknown');
  });

  it("a code of Node's or OpenSSL's is kept, with `_` for a slash; any other is left out", async () => {
    const { url } = await serve(certificates.good, {}, { ciphers: 'AES128-SHA', maxVersion: 'TLSv1.2' });
    const { transport } = await open(url);
    expect(await outcome(transport.send(call('ok')))).toMatch(/^unreachable ERR_SSL_\w+_ALERT_HANDSHAKE_FAILURE$/);
    const codes = { 'ERR_SSL_SSL/TLS_ALERT': ' ERR_SSL_SSL_TLS_ALERT', '/ERR': '', 'ERR\\X': '', 'ERR X': '', 'ERR_X\n': '', err_x: '', 'ERR-X': '', ['E'.repeat(65)]: '' };
    for (const [code, kept] of Object.entries(codes)) {
      onSocket((socket) => socket.once('connect', () => socket.destroy(Object.assign(new Error('MARKER'), { code }))));
      expect(await outcome(transport.send(call('ok'))), code).toBe(`unreachable${kept}`);
    }
  });

  it('a reset after receipt but before the write callback: unknown', async () => {
    const upstream = await serve();
    const { transport } = await open(upstream.url);
    let held = 0;
    onSocket((socket) => {
      const [write, writev] = [socket._write.bind(socket), socket._writev!.bind(socket)];
      socket._write = (chunk, encoding) => write(chunk, encoding, () => void held++);
      socket._writev = (chunks) => writev(chunks, () => void held++);
    });
    expect(await outcome(transport.send(call('reset')))).toBe('unknown');
    expect(held).toBe(1);
    expect(upstream.messages('tools/call')).toHaveLength(1);
  });

  it('a TLS alert after secureConnect: unknown', async () => {
    // In TLS 1.3 the client is done before the server sees that it gave no certificate.
    const upstream = await serve(certificates.good, {}, { requestCert: true, rejectUnauthorized: true, minVersion: 'TLSv1.3' });
    let secure = false;
    const { transport } = await open(upstream.url, { allowPeer: () => (secure = true) });
    expect(await outcome(transport.send(call('ok')))).toBe('unknown');
    expect(secure).toBe(true);
  });

  it('a body larger than the socket takes at once: received once, or cut off as unknown', async () => {
    const upstream = await serve();
    const { transport, answers } = await open(upstream.url);
    const text = 'x'.repeat(8 * 1024 * 1024);
    expect(await outcome(transport.send(call('ok', 1, { text })))).toBe('answered');
    expect(answers).toMatchObject([{ id: 1 }]);
    upstream.server.once('request', (request) => request.once('data', () => request.destroy()));
    expect(await outcome(transport.send(call('ok', 2, { text })))).toBe('unknown');
    expect(upstream.received).toHaveLength(2);
  });

  it('an answer that is no answer: unknown, sent once', async () => {
    // Node ends a 101 with the request's `close` event alone.
    const switching: Fault = ({ tls }) => void tls.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: x\r\n\r\n');
    const upstream = await serve(certificates.good, { switching });
    const { transport, answers } = await open(upstream.url);
    const expected = { switching: 'unknown', unavailable: 'unknown 503', redirect: 'unknown 307', cut: 'unknown', garbage: 'unknown', wrongId: 'unknown' };
    const outcomes = await Promise.all(Object.keys(expected).map(async (name, id) => [name, await outcome(transport.send(call(name, id)))]));
    expect(Object.fromEntries(outcomes)).toEqual(expected);
    expect(answers).toEqual([]);
    expect(upstream.received).toHaveLength(6);
  });

  it('a cancel notice gets 2 s in total, and then the call\'s own connection is closed', async () => {
    const upstream = await serve();
    const sockets: Socket[] = [];
    // The call goes through; the notice's connection is never answered.
    const port = await listen((socket) => {
      if (sockets.push(socket) === 1) socket.pipe(connectTcp(upstream.port, '127.0.0.1')).pipe(socket);
      else socket.resume();
    });
    fakeTimers();
    const { transport } = await open(`https://127.0.0.1:${port}/`);
    const sending = outcome(transport.send(call('silent')));
    await until(() => upstream.received.length === 1);
    const notice = transport.send(cancel()).then(() => 'over');
    expect(await sending).toBe('unknown');
    await until(() => sockets.length === 2);
    vi.advanceTimersByTime(1_999);
    expect(await settled(notice)).toBe('pending');
    expect(sockets.map((socket) => socket.destroyed)).toEqual([false, false]);
    vi.advanceTimersByTime(1);
    expect(await notice).toBe('over');
    await until(() => sockets.every((socket) => socket.destroyed));
  });

  it('a random run: every exchange settles, none is received twice, and nothing reported as not sent was received', async () => {
    const RUNS = 400;
    let seed = 21;
    const random = (below: number): number => (seed = (seed * 48_271) % 2_147_483_647) % below;
    const upstream = await serve();
    // One connection in five is reset, anywhere from before the handshake to after the answer.
    upstream.server.on('connection', (socket: Socket) => {
      if (random(5) === 0) setTimeout(() => socket.resetAndDestroy(), random(40));
    });
    const opened = await Promise.all([15, 30, 10_000, 10_000].map((connectTimeoutMs) => open(upstream.url, { connectTimeoutMs })));
    const outcomes: string[] = [];
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < RUNS) {
        const id = next++;
        const { transport } = opened[random(4)]!;
        const name = ['ok', 'ok', 'ok', 'reset', 'cut', 'unavailable', 'silent'][random(7)]!;
        const sending = outcome(transport.send(call(name, id)));
        if (name === 'silent' || random(4) === 0) setTimeout(() => void transport.send(cancel(id)), random(60));
        outcomes[id] = (await sending).replace(/^(un\w+able) .*/, '$1');
      }
    };
    await Promise.all(Array.from({ length: 16 }, worker));
    await Promise.all(opened.map(({ transport }) => transport.close()));
    const times = outcomes.map(() => 0);
    for (const { id } of upstream.messages('tools/call')) times[id!]!++;
    const kinds = new Set(outcomes.map((result, id) => `${result}: received ${times[id]}`));
    const possible = ['answered: received 1', 'unknown 503: received 1', 'unknown: received 1', 'unknown: received 0', 'unreachable: received 0'];
    expect(outcomes.filter(Boolean)).toHaveLength(RUNS);
    expect([...kinds].filter((kind) => !possible.includes(kind))).toEqual([]);
    for (const kind of ['answered: received 1', 'unknown: received 1', 'unreachable: received 0']) expect(kinds).toContain(kind);
    // Nothing arrived in part, so no receipt went uncounted.
    expect(upstream.received).toHaveLength(upstream.messages('tools/call').length + upstream.messages('notifications/cancelled').length);
  });
});

it("the SDK's Client runs on it: a new TLS connection each time, and a failed call gives the transport's own error", async () => {
  const upstream = await serve();
  const resumed: boolean[] = [];
  upstream.server.on('secureConnection', (socket) => resumed.push(socket.isSessionReused()));
  const transport = new UpstreamHttpTransport({ url: upstream.url, ca: [certificates.ca], idleTimeoutMs: 5_000 });
  const client = new Client({ name: 'test', version: '1' }, { supportedProtocolVersions: ['2025-06-18'] });
  await client.connect(transport);
  expect(await client.callTool({ name: 'ok' })).toMatchObject({ content: [{ type: 'text', text: 'done' }] });
  errors.push(await client.callTool({ name: 'unavailable' }).catch((error: unknown) => error));
  expect(errors[0]).toMatchObject({ name: 'UpstreamUnknownError', status: 503 });
  expect(resumed).toEqual([false, false, false, false]);
  await client.close();
});

it('close() ends open exchanges and leaves no socket or timer: the process exits by itself', async () => {
  const { url } = await serve();
  const result = await child({ transport: { url, ca: [certificates.ca], idleTimeoutMs: 300_000 }, tool: 'ok', left: ['silent', 'silent'] });
  expect(result).toMatchObject({ outcome: 'answered', left: ['unknown', 'unknown'], open: [] });
  const { transport } = await open(url);
  const onclose = (transport.onclose = vi.fn());
  await Promise.all([transport.close(), transport.close()]);
  expect(onclose).toHaveBeenCalledTimes(1);
  expect(await outcome(transport.send(call('ok')))).toBe('unreachable');
});
