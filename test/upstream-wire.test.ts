/**
 * What `UpstreamHttpTransport` sends and how it reads what comes back (21B
 * contracts §2.3, §2.6, §3.3, §4.3), as bytes from a local HTTPS server and,
 * where it matters, through the SDK's own `Client`: HU-W1 to HU-W3, HU-O2 and
 * HU-K2.
 */
import { inspect } from 'node:util';
import { Client } from '@modelcontextprotocol/client';
import type { JSONRPCMessage } from '@modelcontextprotocol/server';
import { describe, expect, it, vi } from 'vitest';
import { UpstreamHttpTransport } from '../src/transport/upstream-http.js';
import type { UpstreamHttpOptions } from '../src/transport/upstream-http.js';
import { WITHHELD_TEXT } from '../src/transport/upstream-secrets.js';
import type { Fault } from './support/https-upstream.js';
import { call, certificates, cleanups, errors, initialize, open, outcome, secretHeaders, serve, turn, until, withSession } from './support/upstream-http-kit.js';

type Body = string | Buffer;
const JSON_TYPE = 'Content-Type: application/json\r\n';
const STREAM_TYPE = 'Content-Type: text/event-stream\r\n';

/** Answers with these bytes, whole or byte by byte, each in a TLS record and so a chunk of its own. The end of the connection ends the body. */
const bytes = (head: string, body: (answer: string) => Body, single = false, stay = false): Fault => async ({ tls, answer }) => {
  const write = (piece: Body): Promise<void> => new Promise((resolve) => tls.write(piece, () => resolve()));
  await write(`HTTP/1.1 200 OK\r\n${head}\r\n`);
  const whole = Buffer.from(body(answer) as string);
  if (single) for (const byte of whole) await write(Buffer.of(byte));
  else await write(whole);
  if (!stay) tls.end();
};
const event = (message: unknown): string => `data: ${typeof message === 'string' ? message : JSON.stringify(message)}\n\n`;
const events = (...before: unknown[]): Fault => bytes(STREAM_TYPE, (answer) => [...before, answer].map(event).join(''));
const ping = (id: unknown = 1) => ({ jsonrpc: '2.0', id, method: 'ping' });
const note = (data: unknown = 'x') => ({ jsonrpc: '2.0', method: 'notifications/message', params: { level: 'info', data } });
/** An answer whose result is nested this deep, the message included. */
const nested = (levels: number): string => `{"jsonrpc":"2.0","id":1,"result":{"content":[],"structuredContent":{"x":${'['.repeat(levels - 3)}${']'.repeat(levels - 3)}}}}`;

/** Plays one fault for one call. */
async function play(fault: Fault, options: Partial<UpstreamHttpOptions> = {}) {
  const upstream = await serve(certificates.good, { fault });
  const opened = await open(upstream.url, options);
  return { ...opened, upstream, result: await outcome(opened.transport.send(call('fault'))) };
}

/** The SDK's client on a transport of its own, connected. */
async function connect(faults: Record<string, Fault>, options: Partial<UpstreamHttpOptions> = {}) {
  const upstream = await serve(certificates.good, faults);
  const transport = new UpstreamHttpTransport({ url: upstream.url, secretHeaders, ca: [certificates.ca], idleTimeoutMs: 300_000, ...options });
  const client = new Client({ name: 'test', version: '1' }, { supportedProtocolVersions: ['2025-06-18', '2025-03-26'] });
  cleanups.push(() => client.close());
  await client.connect(transport);
  return { client, upstream, transport };
}

describe('HU-W1: what is sent', () => {
  it('exactly these headers; the session ID and the version once they are known; no cookie', async () => {
    const init: Fault = ({ response, answer }) => void response.setHeader('Mcp-Session-Id', 'MARKER-session').setHeader('Set-Cookie', 'a=b').end(answer);
    const { client, upstream } = await connect({ initialize: init }, { headers: [{ name: 'X-Plain', value: 'plain' }] });
    await client.callTool({ name: 'ok', arguments: { text: 'é🎉' } });
    const session = { 'MCP-Protocol-Version': '2025-06-18', 'Mcp-Session-Id': 'MARKER-session' };
    expect(upstream.received).toHaveLength(3);
    for (const [index, { raw, body }] of upstream.received.entries()) {
      const sent = raw.flatMap((name, at) => (at % 2 === 0 ? [[name, raw[at + 1]]] : []));
      expect(new Set(sent.map(([name]) => name)).size).toBe(sent.length);
      expect(Object.fromEntries(sent)).toEqual({
        Host: `127.0.0.1:${upstream.port}`,
        Connection: 'close',
        'X-Plain': 'plain',
        Authorization: 'Bearer MARKER-credential',
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'Accept-Encoding': 'identity',
        'User-Agent': 'mcpack',
        'Content-Length': String(body.length),
        ...(index === 0 ? {} : session),
      });
    }
  });

  it.each([
    ['1 character', '!', 'answered'],
    ['1,024 characters', '~'.repeat(1_024), 'answered'],
    ['1,025 characters', 'x'.repeat(1_025), 'unknown bad_session'],
    ['no character', '', 'unknown bad_session'],
    ['a space', 'MARKER session', 'unknown bad_session'],
    ['a character outside ASCII', 'MARKER\xe9', 'unknown bad_session'],
  ])('a session ID of %s', async (_name, id, expected) => {
    // Only the answer to `initialize` gives one.
    const other: Fault = ({ response, answer }) => void response.setHeader('Mcp-Session-Id', 'other').end(answer);
    const upstream = await serve(certificates.good, { ...withSession(id), other });
    const { transport, answers } = await open(upstream.url);
    expect(await outcome(transport.send(initialize))).toBe(expected);
    expect(answers).toHaveLength(expected === 'answered' ? 1 : 0);
    for (const name of ['other', 'ok']) await transport.send(call(name));
    expect(upstream.received.map(({ headers }) => headers['mcp-session-id'])).toEqual([undefined, ...Array(2).fill(expected === 'answered' ? id : undefined)]);
  });
});

describe('HU-W1: an event stream', () => {
  const rows: Array<[string, (answer: string) => Body]> = [
    ['LF', (answer) => `data: ${answer}\n\n`],
    ['CRLF', (answer) => `event: message\r\ndata: ${answer}\r\n\r\n`],
    ['CR', (answer) => `event: message\rdata: ${answer}\r\r`],
    ['mixed line endings', (answer) => `: a\r\n\n\r\rdata: ${answer}\n\r`],
    ['a byte-order mark', (answer) => `\ufeffdata: ${answer}\n\n`],
    ['several data lines', (answer) => `data: ${answer.replaceAll(',', '\ndata:,\ndata\ndata: ')}\n\n`],
    ['no space after the colon', (answer) => `event:message\ndata:${answer}\n\n`],
    ['an empty first event', (answer) => `id: 1\nretry: 5\ndata:\n\ndata\n\ndata: ${answer}\n\n`],
    ['comments and unknown fields', (answer) => `:\n: data: x\nx\nx: y\nData: x\ndatas: x\n data: x\ndata: ${answer}\n:é\n\n`],
    // One space is left out, and no more.
    ['other event types', (answer) => `event: other\ndata: {\n\nevent:  message\ndata: {\n\nevent: x\n\nevent: x\nevent: message\ndata: ${answer}\n\n`],
  ];
  it.each(rows)('%s, whole and byte by byte', async (_name, body) => {
    const text = 'dóne 🎉 \u2028\u0085 done';
    const wide = (answer: string): Body => body(answer.replace('done', text));
    for (const single of [false, true]) {
      const { result, answers } = await play(bytes(STREAM_TYPE, wide, single));
      expect(result).toBe('answered');
      expect(answers).toEqual([{ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text }] } }]);
    }
  });

  it('gives what comes before the answer, and nothing after it; then the connection is closed', async () => {
    const late = (answer: string): Body => [note('first'), note('second'), answer, note('late'), ping(), answer].map(event).join('');
    const { result, answers, upstream } = await play(bytes(STREAM_TYPE, late, false, true));
    expect(result).toBe('answered');
    expect(answers).toEqual([note('first'), note('second'), expect.objectContaining({ id: 1, result: expect.anything() })]);
    await until(() => upstream.open() === 0);
  });

  it('10 MiB cover the whole stream', async () => {
    const filled = (size: number) => (answer: string): Body => `${`:${'x'.repeat(1_022)}\n`.repeat(10_238)}:${'x'.repeat(size - 10_238 * 1_024 - answer.length - 10)}\ndata: ${answer}\n\n`;
    expect((await play(bytes(STREAM_TYPE, filled(10_485_760)))).result).toBe('answered');
    expect((await play(bytes(STREAM_TYPE, filled(10_485_761)))).result).toBe('unknown');
  });
});

describe('HU-W1: an answer that MCPack takes, or not', () => {
  it.each<[string, (answer: string) => Body]>([
    ['another ID', (answer) => answer.replace('"id":1', '"id":2')],
    ['a string ID', (answer) => answer.replace('"id":1', '"id":"1"')],
    ['no ID', (answer) => answer.replace('"id":1,', '')],
    ['a batch', (answer) => `[${answer}]`],
    ['no version', (answer) => answer.replace('"jsonrpc":"2.0",', '')],
    ['a result and an error', (answer) => answer.replace(/}$/, ',"error":{"code":1,"message":"x"}}')],
    ['neither', () => '{"jsonrpc":"2.0","id":1}'],
    ['an error without a message', () => '{"jsonrpc":"2.0","id":1,"error":{"code":1}}'],
    ['a method that is no string', () => '{"jsonrpc":"2.0","id":1,"method":5}'],
    ['broken JSON', (answer) => answer.slice(0, -1)],
    ['no object', () => 'null'],
    ['invalid UTF-8', (answer) => Buffer.from(answer.replace('done', '\xff'), 'latin1')],
  ])('%s: unknown', async (_name, body) => {
    const line = (answer: string): Body => Buffer.concat([Buffer.from('data: '), Buffer.from(body(answer) as string), Buffer.from('\n\n')]);
    // On a stream it ends the exchange: a right answer after it isn't taken.
    const stream = (answer: string): Body => Buffer.concat([line(answer) as Buffer, Buffer.from(event(answer))]);
    for (const fault of [bytes(JSON_TYPE, body), bytes(STREAM_TYPE, stream)]) expect(await play(fault)).toMatchObject({ result: 'unknown', answers: [] });
  });

  it.each<[string, string, (answer: string) => Body]>([
    ['an end without an answer', STREAM_TYPE, () => event(note())],
    ['an answer cut off by the end', STREAM_TYPE, (answer) => `data: ${answer}\n`],
    ['invalid UTF-8 in a comment', STREAM_TYPE, (answer) => Buffer.from(`:\xff\n\ndata: ${answer}\n\n`, 'latin1')],
    ['a message that is no answer, as JSON', JSON_TYPE, () => JSON.stringify(note())],
    ['an empty body', JSON_TYPE, () => ''],
  ])('%s: unknown', async (_name, head, body) => {
    expect((await play(bytes(head, body))).result).toBe('unknown');
  });

  it.each([
    ['Content-Type: Application/JSON ; Profile=x; Charset="UTF-8"', 'answered'],
    ['Content-Type: application/json; charset=latin1', 'unknown'],
    ['Content-Type: application/json; charset=utf-8; charset=utf-16', 'unknown'],
    ['Content-Type: application/jsonp', 'unknown'],
    ['Content-Type: text/html', 'unknown'],
    ['X: application/json', 'unknown'],
    [`${JSON_TYPE}Content-Encoding: gzip`, 'unknown'],
    [`${JSON_TYPE}Content-Encoding: identity`, 'unknown'],
  ])('%j: %s', async (head, expected) => {
    expect((await play(bytes(`${head}\r\n`, (answer) => answer))).result).toBe(expected);
  });

  it.each([201, 202, 204, 206, 302, 400, 401, 404, 429, 500])('status %i: unknown, with the status', async (status) => {
    const { result, answers } = await play(({ response, answer }) => response.writeHead(status).end(answer));
    expect([result, answers]).toEqual([`unknown ${status}`, []]);
  });

  it("the client gets a JSON-RPC error as one, and an unusable result as the tool's invalid answer", async () => {
    const json = (rest: string): Fault => bytes(JSON_TYPE, (answer) => answer.replace(/"result":.*/, `${rest}}`));
    const results = { number: '"result":5', none: '"result":null', meta: '"result":{"_meta":5}', error: '"error":{"code":-5,"message":"no"}', more: '"result":{"content":[]},"x":1' };
    const { client } = await connect(Object.fromEntries(Object.entries(results).map(([name, rest]) => [name, json(rest)])));
    expect(await client.callTool({ name: 'more' })).toMatchObject({ content: [] });
    for (const name of ['number', 'none', 'meta']) await expect(client.callTool({ name }), name).rejects.toMatchObject({ code: 'INVALID_RESULT' });
    await expect(client.callTool({ name: 'error' })).rejects.toMatchObject({ code: -5, message: 'no' });
  });

  it.each([[16, 'answered'], [17, 'unknown'], [40_000, 'unknown']])('%i informational responses: %s', async (count, expected) => {
    const early: Fault = ({ tls, response, answer }) => void tls.write('HTTP/1.1 103 Early Hints\r\nLink: x\r\n\r\n'.repeat(count), () => response.end(answer));
    const { result, upstream } = await play(early);
    expect(result).toBe(expected);
    await until(() => upstream.open() === 0);
  });

  it('a 101: unknown', async () => {
    expect((await play(({ tls }) => void tls.write('HTTP/1.1 101 X\r\nConnection: Upgrade\r\nUpgrade: x\r\n\r\n'))).result).toBe('unknown');
  });
});

describe('HU-W1: a message without an answer', () => {
  const initialized: JSONRPCMessage = { jsonrpc: '2.0', method: 'notifications/initialized' };
  const notify = async (fault: Fault) => {
    const upstream = await serve(certificates.good, { [initialized.method]: fault });
    const { transport } = await open(upstream.url);
    return { upstream, sending: outcome(transport.send(initialized)) };
  };

  it.each<[string, string, Fault]>([
    ['202', 'answered', ({ response }) => response.writeHead(202).end()],
    ['200 with a body of another type', 'answered', ({ response }) => response.writeHead(200, { 'Content-Type': 'text/html', 'Content-Encoding': 'gzip' }).end('MARKER')],
    ['a body that is cut off', 'answered', ({ response, tcp }) => void response.writeHead(200, { 'Content-Length': 9 }).write('x', () => tcp.destroy())],
    ['a redirect', 'unknown 307', ({ response }) => response.writeHead(307, { Location: '/' }).end()],
    ['503', 'unknown 503', ({ response }) => response.writeHead(503).end('MARKER')],
  ])('%s: %s', async (_name, expected, fault) => {
    expect(await (await notify(fault)).sending).toBe(expected);
  });

  it('at most 64 KiB of the body is read, for at most 2 s', async () => {
    let written = 0;
    const endless: Fault = ({ response }) => {
      const more = (): unknown => response.write(Buffer.alloc(1_024), (error) => error ?? ((written += 1_024), setImmediate(more)));
      more();
    };
    const { upstream, sending } = await notify(endless);
    expect(await sending).toBe('answered');
    await until(() => upstream.open() === 0);
    expect(written).toBeGreaterThan(48 * 1_024);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let client: { bytesRead: number } | undefined;
    const slow = await serve(certificates.good, { [initialized.method]: ({ response }) => void response.write('x') });
    const { transport } = await open(slow.url, { allowPeer: (socket) => ((client = socket), true) });
    const waiting = outcome(transport.send(initialized));
    await until(() => (client?.bytesRead ?? 0) > 0 && vi.getTimerCount() === 1);
    for (let turns = 0; turns < 20; turns++) await turn();
    vi.advanceTimersByTime(1_999);
    expect(await Promise.race([waiting, turn()])).toBeUndefined();
    vi.advanceTimersByTime(1);
    expect(await waiting).toBe('answered');
  });
});

describe("HU-W2: the server's own messages on a call's stream", () => {
  it("a ping with the call's own ID, and a request that MCPack refuses, are answered on the session; the call goes on", async () => {
    const sampling = { jsonrpc: '2.0', id: 's', method: 'sampling/createMessage', params: { messages: [], maxTokens: 1 } };
    const { client, upstream } = await connect({ ...withSession('MARKER-session'), asks: events(ping(1), ping('1'), sampling) });
    expect(await client.callTool({ name: 'asks' })).toMatchObject({ content: [{ text: 'done' }] });
    await until(() => upstream.messages(undefined).length === 3);
    const replies = new Map(upstream.messages(undefined).map((reply) => [reply.id as unknown, reply]));
    expect([replies.get(1), replies.get('1'), replies.get('s')]).toMatchObject([{ result: {} }, { result: {} }, { error: { code: -32601 } }]);
    for (const { headers } of upstream.received.slice(1)) expect(headers).toMatchObject({ 'mcp-session-id': 'MARKER-session', 'mcp-protocol-version': '2025-06-18' });
  });

  it('16 requests on one stream, and not a 17th', async () => {
    const asks = (count: number): Fault => events(...Array.from({ length: count }, (_, id) => ping(id)), note());
    expect(await play(asks(16))).toMatchObject({ result: 'answered', answers: { length: 18 } });
    expect(await play(asks(17))).toMatchObject({ result: 'unknown', answers: { length: 16 } });
  });

  it('four replies at a time, 2 s each; the others wait, and closing drops them', async () => {
    const silent = await serve(certificates.good, { reply: () => {} });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { transport } = await open(silent.url);
    const over: number[] = [];
    const replies = Array.from({ length: 14 }, async (_, id) => transport.send({ jsonrpc: '2.0', id, result: {} }).then(() => over.push(id)));
    for (const round of [4, 8]) {
      await until(() => silent.messages(undefined).length === round);
      for (let turns = 0; turns < 20; turns++) await turn();
      expect(silent.received).toHaveLength(round);
      vi.advanceTimersByTime(1_999);
      for (let turns = 0; turns < 20; turns++) await turn();
      expect(over).toHaveLength(round - 4);
      vi.advanceTimersByTime(1);
    }
    await until(() => silent.messages(undefined).length === 12);
    await transport.close();
    await Promise.all(replies);
    expect(silent.received).toHaveLength(12);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a reply that fails doesn't fail the call", async () => {
    const { client, upstream } = await connect({ asks: events(ping(7), ping(8)), reply: ({ response }) => response.writeHead(500).end('MARKER') });
    const reported = (client.onerror = vi.fn());
    expect(await client.callTool({ name: 'asks' })).toMatchObject({ content: [{ text: 'done' }] });
    await until(() => upstream.messages(undefined).length === 2);
    expect(await client.callTool({ name: 'ok' })).toMatchObject({ content: [{ text: 'done' }] });
    expect(reported).not.toHaveBeenCalled();
  });

  it('256 levels of nesting, and not 257, in an answer or a notification; brackets in a string are none', async () => {
    const deep = (levels: number) => event(note('LEVELS')).replace('"LEVELS"', '['.repeat(levels - 2) + ']'.repeat(levels - 2));
    const flat = event(note(`\\"${'[{'.repeat(300)}`));
    for (const [levels, result] of [[256, 'answered'], [257, 'unknown']] as const) {
      expect((await play(bytes(JSON_TYPE, () => nested(levels)))).result).toBe(result);
      expect((await play(bytes(STREAM_TYPE, (answer) => `${flat}${deep(levels)}${event(answer)}`)))).toMatchObject({ result, answers: { length: levels === 256 ? 3 : 1 } });
    }
  });
});

describe("HU-W3: cancelling through the SDK's client", () => {
  it.each([['just before the write', 0], ['just after it', 1]])('%s: %i calls and as many notices received', async (_name, received) => {
    const stop = new AbortController();
    let armed = false;
    const allowPeer = (): boolean => {
      if (armed && received === 0) stop.abort();
      else if (armed) queueMicrotask(() => stop.abort());
      armed = false;
      return true;
    };
    const { client, upstream } = await connect({ ...withSession('MARKER-session'), silent: () => {} }, { allowPeer });
    armed = true;
    await expect(client.callTool({ name: 'silent' }, { signal: stop.signal })).rejects.toThrow('abort');
    // Another call goes through, on a connection of its own.
    await client.callTool({ name: 'ok' });
    await until(() => upstream.open() === 0);
    expect(upstream.messages('tools/call').map(({ params }) => params?.name)).toEqual([...Array(received).fill('silent'), 'ok']);
    expect(upstream.messages('notifications/cancelled')).toMatchObject(Array(received).fill({ params: { requestId: 1 } }));
    for (const { headers } of upstream.received.slice(1)) expect(headers).toMatchObject({ 'mcp-session-id': 'MARKER-session' });
  });
});

describe("HU-O2: where the SDK's own transport waits or sends twice, a call settles within a second, sent once", () => {
  const refuse = (status: number): Fault => ({ response }) => response.writeHead(status, { Location: '/other' }).end('Bearer MARKER-credential');
  const rows: Array<[string, Fault, number?]> = [
    ['a redirect', refuse(307), 307],
    ['421', refuse(421), 421],
    ['an event stream that ends without an answer', bytes(STREAM_TYPE, () => '')],
    ['an event ID, and then the end', bytes(STREAM_TYPE, () => 'id: 1\ndata:\n\n')],
    ['202', refuse(202), 202],
    ["another request's ID", bytes(STREAM_TYPE, (answer) => event(answer.replace('"id":1', '"id":9')))],
    ['a closed connection', ({ tcp }) => tcp.destroy()],
    ['JSON that is cut short', ({ response, tcp, answer }) => void response.writeHead(200, { 'Content-Length': answer.length }).write('{', () => tcp.destroy())],
    ['401 with the credential in its text', refuse(401), 401],
    ['500 with the credential in its text', refuse(500), 500],
    ['silence', () => {}],
  ];
  it.each(rows)('%s', async (_name, fault, status) => {
    const { client, upstream } = await connect({ fault }, { idleTimeoutMs: 300 });
    const start = performance.now();
    const error = await client.callTool({ name: 'fault' }).catch((reason: unknown) => reason);
    expect(performance.now() - start).toBeLessThan(1_000);
    expect(error).toMatchObject({ name: 'UpstreamUnknownError', status });
    errors.push(error);
    await until(() => upstream.open() === 0);
    expect(upstream.messages('tools/call')).toHaveLength(1);
    expect(upstream.received).toHaveLength(3);
  });
});

describe('HU-K2: a message that repeats a credential or the session ID', () => {
  const secret = 'MARKER-credential';
  const session = 'MARKER-session-1'; // 16 characters
  /** Plays one answer to a call in a session, and gives what the client's side saw. */
  const ask = async (body: (answer: string) => Body, id = session) => {
    const upstream = await serve(certificates.good, { ...withSession(id), fault: bytes(STREAM_TYPE, body) });
    const onWithheld = vi.fn();
    const { transport, answers } = await open(upstream.url, { onWithheld });
    await transport.send(initialize);
    answers.length = 0;
    return { result: await outcome(transport.send(call('fault'))), answers, count: onWithheld.mock.calls.length };
  };
  const withResult = (result: object) => (answer: string): Body => event({ ...(JSON.parse(answer) as object), result });
  const text = (value: string, more: object = {}) => ({ content: [{ type: 'text', text: value }], ...more });

  it.each<[string, boolean, (answer: string) => Body]>([
    ['the credential in a text', false, withResult(text(`Authorization: Bearer ${secret}\n`))],
    ['the session ID in a text', false, withResult(text(`x${session}x`))],
    ['in an object key', false, withResult(text('', { structuredContent: { a: [{ [`x-${secret}`]: 1 }] } }))],
    ['in a key named __proto__', false, (answer) => event(answer.replace('"content"', `"__proto__":["${secret}"],"content"`))],
    ['written with escapes', false, (answer) => event(answer.replace('done', secret.replace('M', '\\u004d')))],
    ['beside the result', false, (answer) => event(answer.replace('"id":1', `"id":1,"x":"${secret}"`))],
    ['in a result that says isError', true, withResult(text(secret, { isError: true }))],
    ['in a result that says isError: false', false, withResult(text(secret, { isError: false }))],
    ['in a JSON-RPC error', true, (answer) => event({ jsonrpc: '2.0', id: (JSON.parse(answer) as { id: number }).id, error: { code: -1, message: 'x', data: { [secret]: 1 } } })],
  ])('%s: the answer is withheld, isError: %s', async (_name, isError, body) => {
    const { result, answers, count } = await ask(body);
    expect([result, count]).toEqual(['answered', 1]);
    expect(answers).toEqual([{ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: WITHHELD_TEXT }], ...(isError ? { isError } : {}) } }]);
    expect(WITHHELD_TEXT).toBe('The tool answered, but its reply contained a credential that belongs to MCPack, so the reply is withheld. Do not call the tool again to see it; tell the operator.');
  });

  it('a notification or a request is dropped, and the request still counts toward the 16', async () => {
    const before = (count: number) => [note(secret), ...Array.from({ length: count }, () => ({ ...ping(), params: { x: session } })), note('kept')];
    const stream = (count: number) => (answer: string): Body => [...before(count), answer].map(event).join('');
    expect(await ask(stream(16))).toMatchObject({ result: 'answered', answers: [note('kept'), { id: 1 }], count: 17 });
    expect(await ask(stream(17))).toMatchObject({ result: 'unknown', answers: [], count: 17 });
  });

  it.each(['initialize', 'tools/list'])('the answer to %s: a failure that says so, without the text', async (method) => {
    const echo: Fault = ({ response, answer }) => void response.setHeader('Mcp-Session-Id', session).end(answer.replace(/"(name|description)":"/, `$&${method === 'initialize' ? session : secret}`));
    const onWithheld = vi.fn();
    const { transport, answers } = await open((await serve(certificates.good, { [method]: echo })).url, { onWithheld });
    expect(await outcome(transport.send({ ...initialize, method } as JSONRPCMessage))).toBe('unknown withheld');
    expect([answers, onWithheld.mock.calls]).toEqual([[], [[]]]);
  });

  it('a session ID of 15 characters, a value written as a number, and a part of a value are no match: nothing is changed', async () => {
    const id = '123456789012345';
    const result = {
      content: [{ type: 'image', data: Buffer.from(secret).toString('base64'), mimeType: 'image/png' }, { type: 'text', text: `${id} ${secret.slice(1)} ${secret.toLowerCase()}` }],
      structuredContent: { schema: { type: 'object', properties: { [id]: { const: Number(id) } } }, 'a\u2028b': [null, true, 1.5, ''] },
    };
    expect(await ask(withResult(result), id)).toEqual({ result: 'answered', answers: [{ jsonrpc: '2.0', id: 1, result }], count: 0 });
    // One digit more, and it is searched for: in a string, not in a number.
    expect(await ask(withResult(text('', { structuredContent: { x: 1234567890123456 } })), `${id}6`)).toMatchObject({ count: 0 });
    expect(await ask(withResult(text(`${id}6`)), `${id}6`)).toMatchObject({ count: 1 });
  });

  it('printing the transport shows neither, also during a call', async () => {
    const upstream = await serve(certificates.good, withSession(session));
    const { transport } = await open(upstream.url, { headers: [] });
    await transport.send(initialize);
    const sending = outcome(transport.send(call('silent')));
    await until(() => upstream.received.length === 2);
    expect(upstream.received[1]!.headers).toMatchObject({ authorization: `Bearer ${secret}`, 'mcp-session-id': session });
    expect(inspect(transport, { depth: 12, showHidden: true })).not.toContain('MARKER');
    await transport.close();
    expect(await sending).toBe('unknown');
  });
});
