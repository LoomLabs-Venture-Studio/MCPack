/**
 * What `UpstreamHttpTransport` sends and how it reads what comes back (21B
 * contracts §2.3, §2.6, §3.3, §4.3), as bytes from a local HTTPS server and,
 * where it matters, through the SDK's own `Client`: HU-W1 to HU-W3, HU-O2 and
 * HU-K2.
 */
import { ClientRequest } from 'node:http';
import type { ServerResponse } from 'node:http';
import type { TLSSocket } from 'node:tls';
import { inspect } from 'node:util';
import { Client } from '@modelcontextprotocol/client';
import type { JSONRPCMessage } from '@modelcontextprotocol/server';
import { describe, expect, it, vi } from 'vitest';
import { HTTP_PROTOCOL_VERSIONS } from '../src/http-backend.js';
import { UPSTREAM_MAX_WAITING_LENGTH, UPSTREAM_MAX_WAITING_REPLIES, UpstreamHttpTransport, UpstreamShared } from '../src/transport/upstream-http.js';
import type { UpstreamHttpOptions } from '../src/transport/upstream-http.js';
import { UpstreamSecrets, withheldBy, WITHHELD_TEXT } from '../src/transport/upstream-secrets.js';
import type { Fault } from './support/https-upstream.js';
import { call, cancel, certificates, cleanups, errors, initialize, open, outcome, secretHeaders, serve, settled, turn, until, withSession } from './support/upstream-http-kit.js';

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
  const transport = new UpstreamHttpTransport({ url: upstream.url, allowPeer: undefined, secretHeaders, ca: [certificates.ca], idleTimeoutMs: 300_000, ...options });
  const client = new Client({ name: 'test', version: '1' }, { supportedProtocolVersions: [...HTTP_PROTOCOL_VERSIONS] });
  cleanups.push(() => client.close());
  await client.connect(transport);
  return { client, upstream, transport };
}

describe('HU-W1: what is sent', () => {
  it('exactly these headers; the session ID and the version once they are known; no cookie', async () => {
    const init: Fault = ({ response, answer }) => void response.setHeader('Mcp-Session-Id', 'MARKER-session').setHeader('Set-Cookie', 'a=b').end(answer);
    const set = vi.spyOn(ClientRequest.prototype, 'setHeader');
    const last: unknown[] = [];
    const allowPeer = (): boolean => last.push(set.mock.calls.at(-1)?.[0]) > 0;
    const { client, upstream } = await connect({ initialize: init }, { headers: [{ name: 'X-Plain', value: 'plain' }], allowPeer });
    await client.callTool({ name: 'ok', arguments: { text: 'é🎉' } });
    // Until the server's certificate has been checked, no header is added to the one that Node gives a request.
    expect(last).toEqual(['Host', 'Host', 'Host']);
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
    ['CRLF', (answer) => `event: x\r\ndata: {\r\n\r\ndata: ${answer}\r\n\r\n`],
    ['CR', (answer) => `event: message\rdata: ${answer}\r\r`],
    ['mixed line endings', (answer) => `: a\r\n\n\r\rdata: ${answer}\n\r`],
    ['a byte-order mark, at the start only', (answer) => `\ufeffdata: {\ndata: ${answer.slice(1)}\n\ufeffdata: x\n\n`],
    ['several data lines', (answer) => `data: ${answer.replaceAll(',', '\ndata:,\ndata\ndata: ')}\n\n`],
    ['no space after the colon', (answer) => `event:message\ndata:${answer}\n\n`],
    ['an empty first event', (answer) => `id: 1\nretry: 5\ndata:\n\ndata\n\ndata: ${answer}\n\n`],
    ['comments and unknown fields', (answer) => `:\n: data: x\nx\nx: y\nData: x\ndatas: x\n data: x\ndata: ${answer}\n:é\n\n`],
    // One space is left out, and no more.
    ['other event types', (answer) => `event: other\ndata: {\n\nevent:  message\ndata: {\n\nevent: x\nevent: message\n\nevent: x\n\ndata: ${answer}\n\n`],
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
    expect((await play(bytes(STREAM_TYPE, filled(10_485_761)))).result).toBe('unknown too_large');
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
    ['Content-Type: application/json; charset="latin1"', 'unknown'],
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

  it.each(['Upgrade: x\r\nConnection: Upgrade\r\n', ''])('a 101 with %j: unknown', async (head) => {
    expect((await play(({ tls }) => void tls.write(`HTTP/1.1 101 X\r\n${head}\r\n`))).result).toMatch(/^unknown/);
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

  it('at most 64 KiB of the body is read, for at most 2 s, however it drips', async () => {
    let [response, client]: [ServerResponse?, TLSSocket?] = [];
    const upstream = await serve(certificates.good, { [initialized.method]: (sent) => void (response = sent.response).write('x') });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { transport } = await open(upstream.url, { allowPeer: (socket) => ((client = socket), true) });
    /** Writes more of the body, waits until it has arrived, and gives what the sending has come to. */
    const arrive = async (body: string, sending: Promise<string>): Promise<string> => {
      const before = client!.bytesRead;
      response!.write(body);
      await until(() => client!.bytesRead >= before + body.length);
      return settled(sending);
    };
    for (const rest of ['x'.repeat(65_534), 'x']) {
      response = undefined;
      const sending = outcome(transport.send(initialized));
      await until(() => response !== undefined && client!.bytesRead > 0);
      expect(await settled(sending)).toBe('pending');
      vi.advanceTimersByTime(1_999);
      expect(await arrive(rest, sending)).toBe('pending');
      if (rest === 'x') vi.advanceTimersByTime(1);
      else void response!.write('x');
      expect(await sending).toBe('answered');
    }
  });
});

describe("HU-W2: the server's own messages on a call's stream", () => {
  it("a ping with the call's own ID, and a request that MCPack refuses, are answered on the session; the call goes on", async () => {
    const sampling = { jsonrpc: '2.0', id: 's', method: 'sampling/createMessage', params: { messages: [], maxTokens: 1 } };
    let finish = (): unknown => undefined;
    const asks: Fault = (sent) => {
      finish = () => sent.tls.end(event(sent.answer));
      bytes(STREAM_TYPE, () => [ping(1), ping('1'), sampling].map(event).join(''), false, true)(sent);
    };
    const { client, upstream } = await connect({ ...withSession('MARKER-session'), asks });
    const calling = client.callTool({ name: 'asks' });
    await until(() => upstream.messages(undefined).length === 3);
    finish();
    expect(await calling).toMatchObject({ content: [{ text: 'done' }] });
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
    const reply = (id: number): Promise<string> => transport.send({ jsonrpc: '2.0', id, result: {} }).then(() => 'over');
    const received = async (count: number): Promise<void> => {
      await until(() => silent.received.length === count && silent.messages(undefined).length === count);
      await settled(replies.at(-1)!);
      expect(silent.received).toHaveLength(count);
    };
    const replies = [1, 2, 3, 4, 5, 6].map(reply);
    await received(4);
    vi.advanceTimersByTime(1_999);
    expect(await settled(replies[0]!)).toBe('pending');
    await received(4);
    vi.advanceTimersByTime(1);
    await received(6);
    // Two are under way, so two of these go at once.
    replies.push(...[7, 8, 9, 10, 11, 12, 13].map(reply));
    await received(8);
    vi.advanceTimersByTime(2_000);
    await received(12);
    await transport.close();
    await Promise.all(replies);
    expect(silent.received).toHaveLength(12);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('the replies that wait go out in the order the server asked', async () => {
    const held: Array<{ id: unknown; release: () => void }> = [];
    const silent = await serve(certificates.good, {
      reply: ({ response, message }) => void held.push({ id: message.id, release: () => response.writeHead(202).end() }),
    });
    const { transport } = await open(silent.url);
    const replies = [1, 2, 3, 4, 5, 6, 7].map((id) => transport.send({ jsonrpc: '2.0', id, result: {} }));
    await until(() => held.length === 4);
    // One place at a time comes free, so each one that waited arrives alone.
    for (const [at, id] of [5, 6, 7].entries()) {
      held[at]!.release();
      await until(() => held.length === 5 + at);
      expect(held.at(-1)!.id).toBe(id);
    }
    for (const reply of held.slice(3)) reply.release();
    await Promise.all(replies);
  });

  it('64 replies wait, of 1 MiB together; one over either is dropped, and none that waits keeps its sender waiting', async () => {
    expect([UPSTREAM_MAX_WAITING_REPLIES, UPSTREAM_MAX_WAITING_LENGTH]).toEqual([64, 1_048_576]);
    const silent = await serve(certificates.good, { reply: () => {} });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { transport } = await open(silent.url);
    const reply = (id: string): Promise<string> => transport.send({ jsonrpc: '2.0', id, result: {} }).then(() => 'over');
    const names = (letter: string, count: number): string[] => Array.from({ length: count }, (_, index) => `${letter}${10 + index}`);
    /** An ID that makes the reply's JSON this long. */
    const long = (name: string, length: number): string => name.padEnd(length - '{"jsonrpc":"2.0","id":"","result":{}}'.length, 'x');
    /** The first four are under way and don't count, however long they are; the others wait or are dropped. */
    const play = async (under: string[], waiting: string[], dropped: string[]): Promise<void> => {
      const before = silent.messages(undefined).length;
      const first = under.map(reply);
      for (const id of [...waiting, ...dropped]) expect(await settled(reply(id))).toBe('over');
      expect(await settled(first[0]!)).toBe('pending');
      const all = [...under, ...waiting];
      for (let count = 4; count < all.length + 4; count += 4) {
        await until(() => silent.messages(undefined).length === before + Math.min(count, all.length));
        vi.advanceTimersByTime(2_000);
        expect(await settled(first[0]!)).toBe('over');
      }
      expect(silent.messages(undefined).slice(before).map(({ id }) => id).sort()).toEqual(all.sort());
    };
    await play(names('a', 4), names('b', 64), names('c', 2));
    const [mib, half] = [UPSTREAM_MAX_WAITING_LENGTH, UPSTREAM_MAX_WAITING_LENGTH / 2];
    await play(names('d', 4).map((name) => long(name, mib)), [long('e', half), long('f', half)], ['g', long('h', mib * 2)]);
    // What has gone no longer counts.
    await play(names('i', 4), [long('j', mib)], ['k']);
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

describe.each(['2025-06-18', '2025-11-25'])("HU-W3: cancelling through the SDK's client, with a server at %s", (version) => {
  const faults: Record<string, Fault> = {
    initialize: ({ response, answer }) => void response.setHeader('Mcp-Session-Id', 'MARKER-session').end(answer.replace('2025-06-18', version)),
    silent: () => {},
  };

  it.each([['just before the write', 0], ['just after it', 1]])('%s: %i calls and as many notices received', async (_name, received) => {
    const stop = new AbortController();
    let armed = false;
    const allowPeer = (): boolean => {
      if (armed && received === 0) stop.abort();
      else if (armed) queueMicrotask(() => stop.abort());
      armed = false;
      return true;
    };
    const { client, upstream } = await connect(faults, { allowPeer });
    armed = true;
    await expect(client.callTool({ name: 'silent' }, { signal: stop.signal })).rejects.toThrow('abort');
    // Another call goes through, on a connection of its own.
    await client.callTool({ name: 'ok' });
    await until(() => upstream.open() === 0);
    expect(upstream.messages('tools/call').map(({ params }) => params?.name)).toEqual([...Array(received).fill('silent'), 'ok']);
    expect(upstream.messages('notifications/cancelled')).toMatchObject(Array(received).fill({ params: { requestId: 1 } }));
    for (const { headers } of upstream.received.slice(1)) expect(headers).toMatchObject({ 'mcp-session-id': 'MARKER-session', 'mcp-protocol-version': version });
  });

  it("the SDK's own timeout: one notice, and the call's connection is closed", async () => {
    const { client, upstream } = await connect(faults);
    await expect(client.callTool({ name: 'silent' }, { timeout: 1_000 })).rejects.toThrow('timed out');
    await until(() => upstream.open() === 0);
    expect(upstream.messages('tools/call')).toHaveLength(1);
    expect(upstream.messages('notifications/cancelled')).toMatchObject([{ params: { requestId: 1 } }]);
  });
});

it.each([
  ['informational responses', '', 'HTTP/1.1 103 X\r\n\r\n'],
  ['a body', `HTTP/1.1 200 OK\r\n${STREAM_TYPE}\r\n${event(note())}`, ':'.repeat(9_999)],
])("HU-W3: a cancelled call's connection is closed before its notice is over if the server floods it with %s", async (_name, first, text) => {
  let server: TLSSocket | undefined;
  const upstream = await serve(certificates.good, { flood: ({ tls }) => void (server = tls).write(first), 'notifications/cancelled': () => {} });
  const { transport, answers } = await open(upstream.url);
  const sending = outcome(transport.send(call('flood')));
  await until(() => server !== undefined && answers.length === (first === '' ? 0 : 1));
  const notice = transport.send(cancel()).then(() => 'over');
  expect(await sending).toBe('unknown');
  const more = (): unknown => server!.write(text.repeat(100), (error) => error ?? setImmediate(more));
  more();
  await until(() => server!.destroyed);
  expect(await Promise.race([notice, turn()])).toBeUndefined();
});

it('HU-W3: once calls have ended, however they did, the transport keeps none of them', async () => {
  const upstream = await serve(certificates.good, { asks: events(ping(7), ping(8)), reply: ({ response }) => response.writeHead(500).end() });
  const { transport } = await open(upstream.url);
  const kept = (): number[] => ['calls', 'open', 'waiting'].map((name) => { const held = Reflect.get(transport, name) as { size?: number; length?: number }; return (held.size ?? held.length)!; });
  const sending = ['ok', 'unavailable', 'reset', 'asks', 'silent'].map((name, id) => outcome(transport.send(call(name, id))));
  expect(kept()).toEqual([5, 5, 0]);
  await until(() => upstream.messages('tools/call').length === 5);
  await transport.send(cancel(4));
  expect(await Promise.all(sending)).toEqual(['answered', 'unknown 503', 'unknown', 'answered', 'unknown']);
  await until(() => kept().every((count) => count === 0));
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
  /** Plays one answer to a call in a session, and gives what the client's side saw, and what `onWithheld` was told. */
  const ask = async (body: (answer: string) => Body, id = session) => {
    const upstream = await serve(certificates.good, { ...withSession(id), fault: bytes(STREAM_TYPE, body) });
    const onWithheld = vi.fn();
    const { transport, answers } = await open(upstream.url, { onWithheld });
    await transport.send(initialize);
    answers.length = 0;
    return { result: await outcome(transport.send(call('fault'))), answers, told: onWithheld.mock.calls.flat() };
  };
  const withResult = (result: object) => (answer: string): Body => event({ ...(JSON.parse(answer) as object), result });
  const text = (value: string, more: object = {}) => ({ content: [{ type: 'text', text: value }], ...more });

  it.each<[string, boolean, (answer: string) => Body, string?]>([
    ['the credential in a text', false, withResult(text(`Authorization: Bearer ${secret}\n`))],
    ['the session ID in a text', false, withResult(text(`x${session}x`)), 'session'],
    ['both, the session ID first', false, withResult({ content: [session, secret].map((value) => ({ type: 'text', text: value })) })],
    ['both, the session ID last', false, withResult({ content: [secret, session].map((value) => ({ type: 'text', text: value })) })],
    ['in an object key', false, withResult(text('', { structuredContent: { a: [{ [`x-${secret}`]: 1 }] } }))],
    ['in a key named __proto__', false, (answer) => event(answer.replace('"content"', `"__proto__":["${secret}"],"content"`))],
    ['written with escapes', false, (answer) => event(answer.replace('done', secret.replace('M', '\\u004d')))],
    ['beside the result', false, (answer) => event(answer.replace('"id":1', `"id":1,"x":"${secret}"`))],
    ['in a result that says isError', true, withResult(text(secret, { isError: true }))],
    ['in a result that says isError: false', false, withResult(text(secret, { isError: false }))],
    ['in a JSON-RPC error', true, (answer) => event({ jsonrpc: '2.0', id: (JSON.parse(answer) as { id: number }).id, error: { code: -1, message: 'x', data: { [secret]: 1 } } })],
  ])('%s: the answer is withheld, isError: %s', async (_name, isError, body, repeated = 'credential') => {
    const { result, answers, told } = await ask(body);
    expect([result, told]).toEqual(['answered', [repeated]]);
    // An error only for the SDK's client: the backend makes the caller's answer of it (21C contracts §1.4).
    const { error } = answers[0] as { error: { data: unknown } };
    expect(answers).toEqual([{ jsonrpc: '2.0', id: 1, error: { code: -32_603, message: WITHHELD_TEXT, data: { isError } } }]);
    // The mark is that very object: the same words from the wire, or a copy of it, are none.
    expect(withheldBy(error)).toEqual({ isError });
    expect([withheldBy(structuredClone(error)), withheldBy({ data: { isError } }), withheldBy(undefined)]).toEqual([undefined, undefined, undefined]);
    expect(WITHHELD_TEXT).toBe('The tool answered, but its reply contained a credential that belongs to MCPack, so the reply is withheld. Do not call the tool again to see it; tell the operator.');
  });

  it('each of several credentials is searched for', async () => {
    const both = [...secretHeaders, { name: 'X-Other', value: 'MARKER-other' }];
    for (const { value } of both) {
      const { answers } = await play(bytes(STREAM_TYPE, withResult(text(`x${value}x`))), { secretHeaders: both });
      expect(answers).toMatchObject([{ error: { message: WITHHELD_TEXT } }]);
    }
  });

  it('a notification or a request is dropped, and the request still counts toward the 16', async () => {
    const before = (count: number) => [note(secret), ...Array.from({ length: count }, () => ({ ...ping(), params: { x: session } })), note('kept')];
    const stream = (count: number) => (answer: string): Body => [...before(count), answer].map(event).join('');
    const told = ['credential', ...Array(16).fill('session')];
    expect(await ask(stream(16))).toMatchObject({ result: 'answered', answers: [note('kept'), { id: 1 }], told });
    expect(await ask(stream(17))).toMatchObject({ result: 'unknown', answers: [], told });
  });

  it.each(['initialize', 'tools/list'])('the answer to %s: a failure that says so, without the text', async (method) => {
    const echo: Fault = ({ response, answer }) => void response.setHeader('Mcp-Session-Id', session).end(answer.replace(/"(name|description)":"/, `$&${method === 'initialize' ? session : secret}`));
    const onWithheld = vi.fn();
    const { transport, answers } = await open((await serve(certificates.good, { [method]: echo })).url, { onWithheld });
    expect(await outcome(transport.send({ ...initialize, method } as JSONRPCMessage))).toBe('unknown withheld');
    expect([answers, onWithheld.mock.calls]).toEqual([[], [[method === 'initialize' ? 'session' : 'credential']]]);
  });

  it('a session ID of 15 characters, a value written as a number, and a part of a value are no match: nothing is changed', async () => {
    const id = '123456789012345';
    const result = {
      content: [{ type: 'image', data: Buffer.from(secret).toString('base64'), mimeType: 'image/png' }, { type: 'text', text: `${id} ${secret.slice(1)} ${secret.toLowerCase()}` }],
      structuredContent: { schema: { type: 'object', properties: { [id]: { const: Number(id) } } }, 'a\u2028b': [null, true, 1.5, ''] },
    };
    expect(await ask(withResult(result), id)).toEqual({ result: 'answered', answers: [{ jsonrpc: '2.0', id: 1, result }], told: [] });
    // One digit more, and it is searched for: in a string, not in a number.
    expect(await ask(withResult(text('', { structuredContent: { x: 1234567890123456 } })), `${id}6`)).toMatchObject({ told: [] });
    expect(await ask(withResult(text(`${id}6`)), `${id}6`)).toMatchObject({ told: ['session'] });
  });

  it('a value is found exactly where it is, also in a text made of its own pieces', () => {
    let state = 1;
    const below = (limit: number): number => ((state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0) >>> 8) % limit;
    const letters = (count: number): string => Array.from({ length: count }, () => 'ab'[below(2)]).join('');
    const found = [0, 0];
    for (let round = 0; round < 20_000; round++) {
      // A repeated piece, with one letter drawn again: such a value starts again inside itself.
      const plain = letters(1 + below(6)).repeat(40).slice(0, 17 + below(24));
      const at = below(plain.length);
      const value = plain.slice(0, at) + letters(1) + plain.slice(at + 1);
      let searched = round % 4 === 0 ? '\u0100' : '';
      while (searched.length < 60) searched += below(2) === 0 ? value.slice(0, below(value.length)) : value.slice(1 + below(value.length));
      const finds = new UpstreamSecrets([{ name: 'x', value }]).foundIn([searched]) !== undefined;
      if (finds !== searched.includes(value)) expect.fail(`${value} in ${searched}: ${finds}`);
      found[Number(finds)]!++;
    }
    expect(Math.min(...found)).toBeGreaterThan(5_000);
  });

  // Judged against a short value that takes the same steps, so a slow machine changes both. `includes` takes hundreds of
  // times as long. The text is long enough for milliseconds a search, and short enough for coverage on a slow CI runner,
  // which the default 5 s limit didn't allow for at 4 times this length.
  it('the longest session ID takes no longer to search for than a short one, however both and the text repeat themselves', () => {
    const as = (count: number): string => 'a'.repeat(count);
    const near = `b${as(1_022)}`;
    const long = 2 ** 19;
    const rows = [[`ab${as(30)}`, as(long)], [`ab${as(1_022)}`, as(long)], [`${as(512)}b${as(511)}`, as(long)], [`b${as(1_023)}`, near.repeat(long / 1_024)]] as const;
    const best = rows.map(() => Infinity);
    for (let round = 0; round < 5; round++) {
      for (const [index, [id, searched]] of rows.entries()) {
        const secrets = new UpstreamSecrets([]);
        expect(secrets.keepSession(id)).toBe(true);
        const start = performance.now();
        expect(secrets.foundIn(searched)).toBeUndefined();
        best[index] = Math.min(best[index]!, performance.now() - start);
      }
    }
    expect(Math.max(...best)).toBeLessThan(best[0]! * 10);
  }, 30_000);

  describe("the session ID in a message's own `_meta`", () => {
    const answered = (result: object) => ({ result: 'answered', answers: [{ jsonrpc: '2.0', id: 1, result }], told: [] });
    const own = (_meta: unknown, more: object = {}) => text('done', { _meta, ...more });

    it.each<[string, object, object]>([
      ['as a value', { 'a.example/session': session, kept: 'x' }, { kept: 'x' }],
      ['inside a value', { a: `x${session}x`, kept: session.slice(1) }, { kept: session.slice(1) }],
      ["in a key's name", { [`a.example/${session}`]: 1, kept: [null, 1.5, { b: '' }] }, { kept: [null, 1.5, { b: '' }] }],
      ['deep in a value', { a: { b: [1, { _meta: { [session]: true } }], c: 'x' }, kept: { a: { b: [] } } }, { kept: { a: { b: [] } } }],
      ['in two keys', { a: session, kept: 'x', b: [session] }, { kept: 'x' }],
      ['in the only key', { a: session }, {}],
    ])('%s: that key is removed, and nothing else', async (_name, meta, kept) => {
      expect(await ask(withResult(own(meta)))).toEqual(answered(own(kept)));
      expect(await ask(withResult(own(meta, { isError: true })))).toEqual(answered(own(kept, { isError: true })));
    });

    const part = (more: object) => ({ content: [{ type: 'text', text: 'done', ...more }] });
    it.each<[string, object]>([
      ['also in the text', { ...text(session), _meta: { a: session } }],
      ["in a content part's", part({ _meta: { a: session } })],
      ["in an embedded resource's", { content: [{ type: 'resource', resource: { uri: 'a:b', text: '', _meta: { a: session } } }] }],
      ["in a tool's", { tools: [{ name: 'a', inputSchema: { type: 'object' }, _meta: { a: session } }] }],
      ["in structuredContent's", text('', { structuredContent: { _meta: { a: session } } })],
      ['in one beside the own one', own({ kept: 'x' }, { other: { _meta: { a: session } } })],
      ['in one that is an array', own([session])],
      ['in one that is a string', own(session)],
      ['in the text beside one that is null', { ...text(session), _meta: null }],
    ])('%s: the answer is withheld', async (_name, result) => {
      for (const isError of [false, true]) {
        const seen = await ask(withResult({ ...result, ...(isError ? { isError } : {}) }));
        expect(seen).toMatchObject({ result: 'answered', answers: [{ error: { message: WITHHELD_TEXT, data: { isError } } }], told: ['session'] });
      }
    });

    it.each<[string, object]>([
      ["in an error's data", { error: { code: -1, message: 'x', data: { _meta: { a: session } } } }],
      ["in an error's", { error: { code: -1, message: 'x', _meta: { a: session } } }],
      ['in one beside the result', { result: text('done'), _meta: { a: session } }],
      ["in an answer's params", { result: text('done'), params: { _meta: { a: session } } }],
    ])('%s: the answer is withheld', async (_name, body) => {
      const seen = await ask(() => event({ jsonrpc: '2.0', id: 1, ...body }));
      expect(seen).toMatchObject({ answers: [{ error: { message: WITHHELD_TEXT, data: { isError: 'error' in body } } }], told: ['session'] });
    });

    it.each<[string, object]>([
      ['in the same text', { a: `${session} ${secret}` }],
      ['in the same value, before it', { a: [secret, session] }],
      ['in the same value, after it', { a: [session, secret] }],
      ["in the name of the ID's key", { [secret]: session }],
      ['in the value of the key it names', { [session]: { b: secret } }],
      ['in another key, before it', { a: secret, b: session }],
      ['in another key, after it', { a: session, b: secret }],
    ])('and a credential %s: the answer is withheld, for the credential', async (_name, meta) => {
      expect(await ask(withResult(own(meta)))).toMatchObject({ answers: [{ error: { message: WITHHELD_TEXT } }], told: ['credential'] });
    });

    it('a notification and a request: removed from `params._meta`; anywhere else they are dropped', async () => {
      const stamped = { ...note(), params: { ...note().params, _meta: { a: session, kept: 'x' } } };
      const asked = { ...ping('p'), params: { _meta: { [session]: 1 } } };
      const elsewhere = [{ ...note(), result: { _meta: { a: session } } }, { ...note(), params: { ...note().params, data: { _meta: { a: session } } } }];
      const secretToo = { ...note(), params: { ...note().params, _meta: { a: session, b: secret } } };
      const { answers, told } = await ask((answer) => [stamped, asked, ...elsewhere, secretToo, answer].map(event).join(''));
      const params = { ...note().params, _meta: { kept: 'x' } };
      expect(answers).toEqual([{ ...note(), params }, { ...ping('p'), params: { _meta: {} } }, expect.objectContaining({ id: 1 })]);
      expect(told).toEqual(['session', 'session', 'credential']);
    });

    it.each(['initialize', 'tools/list'])('the answer to %s', async (method) => {
      const stamp: Fault = ({ response, answer }) => void response.setHeader('Mcp-Session-Id', session).end(answer.replace('"result":{', `$&"_meta":{"a":"${session}","kept":"x"},`));
      const onWithheld = vi.fn();
      const { transport, answers } = await open((await serve(certificates.good, { initialize: stamp, [method]: stamp })).url, { onWithheld });
      await transport.send(initialize);
      if (method !== 'initialize') await transport.send({ jsonrpc: '2.0', id: 1, method });
      expect(answers.map((answer) => (answer as unknown as { result: { _meta: unknown } }).result._meta)).toEqual(answers.map(() => ({ kept: 'x' })));
      expect([answers.length, onWithheld.mock.calls]).toEqual([method === 'initialize' ? 1 : 2, []]);
    });

    it("another session's ID, while that session is in use; one of 15 characters never", async () => {
      const shared = new UpstreamShared([certificates.ca]);
      const onWithheld = vi.fn();
      const [other, short] = ['MARKER-session-2', '123456789012345'];
      const meta = { a: session, b: other, c: short };
      const faults = { stamps: bytes(STREAM_TYPE, withResult(own(meta))), says: bytes(STREAM_TYPE, withResult(text(other))) };
      const [one, two, three] = await Promise.all(
        [session, other, short].map(async (id) => {
          const opened = await open((await serve(certificates.good, { ...withSession(id), ...faults })).url, { shared, onWithheld });
          await opened.transport.send(initialize);
          opened.answers.length = 0;
          return opened;
        }),
      ) as [Awaited<ReturnType<typeof open>>, Awaited<ReturnType<typeof open>>, Awaited<ReturnType<typeof open>>];
      for (const { transport, answers } of [one, two, three]) {
        await transport.send(call('stamps'));
        expect(answers).toEqual(answered(own({ c: short })).answers);
      }
      await one.transport.send(call('says'));
      expect([one.answers[1], onWithheld.mock.calls]).toMatchObject([{ error: { message: WITHHELD_TEXT } }, [['session']]]);
      two.transport.forgetSession();
      await one.transport.send(call('stamps'));
      await one.transport.send(call('says'));
      expect(one.answers.slice(2)).toEqual([own({ b: other, c: short }), text(other)].map((result) => ({ jsonrpc: '2.0', id: 1, result })));
      expect(onWithheld).toHaveBeenCalledTimes(1);
    });

    it('a message without the ID is searched once, and nothing is taken out of it', async () => {
      const searched = vi.spyOn(UpstreamSecrets.prototype, 'foundIn');
      const removed = vi.spyOn(UpstreamSecrets.prototype, 'withoutSession');
      expect(await ask(withResult(own({ kept: 'x' })))).toEqual(answered(own({ kept: 'x' })));
      // `initialize` and the call.
      expect([searched.mock.calls.length, removed.mock.calls.length]).toEqual([2, 0]);
    });

    it('what is taken out: also a key named __proto__, which sets no prototype; the given message stays as it was', () => {
      const secrets = new UpstreamSecrets(secretHeaders);
      expect(secrets.keepSession(session)).toBe(true);
      const without = (json: string, kind: 'answer' | 'notification' = 'answer') => {
        const message = { kind, raw: JSON.parse(json) as Record<string, unknown> };
        const { raw } = secrets.withoutSession(message);
        expect(JSON.stringify(message.raw)).toBe(json);
        return { same: raw === message.raw, json: JSON.stringify(raw), raw };
      };
      const { json, raw } = without(`{"__proto__":{"p":1},"result":{"__proto__":{"q":1},"_meta":{"1":"x","__proto__":{"r":1},"a":"${session}"},"z":1}}`);
      expect(json).toBe('{"__proto__":{"p":1},"result":{"__proto__":{"q":1},"_meta":{"1":"x","__proto__":{"r":1}},"z":1}}');
      const result = raw.result as Record<string, unknown>;
      expect([raw, result, result._meta].map((each) => Object.getPrototypeOf(each) === Object.prototype)).toEqual([true, true, true]);
      expect(without(`{"result":{"_meta":{"__proto__":["${session}"],"a":1}}}`).json).toBe('{"result":{"_meta":{"a":1}}}');
      // A key with a credential stays, for the search that follows.
      expect(without(`{"params":{"_meta":{"a":["${session}","${secret}"],"b":"${session}"}}}`, 'notification').json).toBe(`{"params":{"_meta":{"a":["${session}","${secret}"]}}}`);
      for (const meta of [`["${session}"]`, `"${session}"`, 'null', '1']) expect(without(`{"result":{"_meta":${meta}}}`).same).toBe(true);
      for (const holder of [`["${session}"]`, `"${session}"`, 'null', '1', '{}']) expect(without(`{"result":${holder}}`).same).toBe(true);
      expect(without('{}').same).toBe(true);
    });

    // Judged against parsing the same text, so a slow machine changes both: it takes about 3 times as long. A copy of
    // `_meta` for each removed key would take thousands of times as long.
    it('takes time linear in the message, however many keys hold the ID', () => {
      const secrets = new UpstreamSecrets(secretHeaders);
      expect(secrets.keepSession(session)).toBe(true);
      const json = JSON.stringify({ result: { _meta: Object.fromEntries(Array.from({ length: 50_000 }, (_, at) => [`key-${at}`, at % 2 === 0 ? session : 'x'])) } });
      let [parsing, removing] = [Infinity, Infinity];
      for (let round = 0; round < 5; round++) {
        const start = performance.now();
        const raw = JSON.parse(json) as Record<string, unknown>;
        const parsed = performance.now();
        const left = secrets.withoutSession({ kind: 'answer', raw });
        removing = Math.min(removing, performance.now() - parsed);
        parsing = Math.min(parsing, parsed - start);
        expect(Object.keys((left.raw.result as { _meta: object })._meta)).toHaveLength(25_000);
      }
      expect(removing).toBeLessThan(parsing * 60);
    }, 30_000);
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
