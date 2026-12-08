import { describe, it, expect, afterEach } from 'vitest';
import { PassThrough } from 'node:stream';
import type { Readable } from 'node:stream';
import type { AddressInfo } from 'node:net';
import { Server } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import type { Principal } from '../src/contracts.js';
import { createHttpEdge, createHttpServer } from '../src/transport/http-edge.js';
import { MCPackStdioTransport } from '../src/transport/stdio.js';
import { INVALID_REQUEST_BODY, PARSE_ERROR_BODY, TOO_LARGE_BODY } from '../src/transport/ingress.js';
import { DEFAULT_MAX_DEPTH, scanRawJson } from '../src/transport/raw-scan.js';

// ─── Test Helpers ──────────────────────────────────────────────────────────────

const cleanups: Array<() => Promise<unknown> | unknown> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const bytes = (text: string): Uint8Array => Buffer.from(text, 'utf8');
const scan = (text: string, maxDepth?: number) => scanRawJson(bytes(text), maxDepth === undefined ? undefined : { maxDepth });

/** `depth` nested objects `{"a":{"a":...}}` with `inner` as the innermost value. */
function nestedObjects(depth: number, inner = '1'): string {
  return '{"a":'.repeat(depth - 1) + `{"a":${inner}}` + '}'.repeat(depth - 1);
}

/** An object at depth `depth` (1 = top level) that carries `key`. */
function keyAtDepth(depth: number, key: string): string {
  let text = `{${key}:1}`;
  for (let d = 1; d < depth; d++) text = `{"a":${text}}`;
  return text;
}

/** A `tools/call` line whose arguments are the given raw JSON text. */
const callWithArgs = (id: number, args: string): string =>
  `{"jsonrpc":"2.0","id":${id},"method":"tools/call","params":{"name":"echo","arguments":${args}}}`;

/** A low-level server with one tool, `echo`, that records the arguments it receives. */
function echoFactory(received: unknown[]): () => Server {
  return () => {
    const server = new Server({ name: 'echo-server', version: '1.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler('tools/list', async () => ({
      tools: [{ name: 'echo', description: 'Echo', inputSchema: { type: 'object' as const, properties: {} } }],
    }));
    server.setRequestHandler('tools/call', async (request) => {
      received.push(request.params.arguments);
      return { content: [{ type: 'text' as const, text: 'ok' }] };
    });
    return server;
  };
}

function lineReader(stream: Readable): { lines: string[]; waitFor(match: (line: string) => boolean): Promise<string> } {
  const lines: string[] = [];
  const waiters: Array<() => void> = [];
  let pending = '';
  stream.setEncoding('utf8');
  stream.on('data', (text: string) => {
    const parts = (pending + text).split('\n');
    pending = parts.pop() ?? '';
    lines.push(...parts);
    for (const wake of waiters.splice(0)) wake();
  });
  return {
    lines,
    async waitFor(match) {
      for (;;) {
        const found = lines.find(match);
        if (found !== undefined) return found;
        await new Promise<void>((resolve) => waiters.push(resolve));
      }
    },
  };
}

const withId = (id: number) => (line: string): boolean => (JSON.parse(line) as { id?: unknown }).id === id;

const INITIALIZE =
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"raw","version":"1.0.0"}}}';
const INITIALIZED = '{"jsonrpc":"2.0","method":"notifications/initialized"}';

/** An initialized stdio connection over MCPack's transport, with the default (no-op) hook. */
async function stdioHarness(maxMessageBytes?: number) {
  const input = new PassThrough();
  const output = new PassThrough();
  const received: unknown[] = [];
  const transport = new MCPackStdioTransport(input, output, maxMessageBytes === undefined ? undefined : { maxMessageBytes });
  const reader = lineReader(output);
  const handle = serveStdio(echoFactory(received), { transport });
  cleanups.push(() => handle.close());
  input.write(INITIALIZE + '\n');
  await reader.waitFor(withId(1));
  input.write(INITIALIZED + '\n');
  return { input, reader, received };
}

const ISSUER = 'https://issuer.test.invalid';
const ALICE: Principal = Object.freeze({
  kind: 'verified' as const,
  issuer: ISSUER,
  subject: 'user:alice',
  clientId: 'client:alice',
  tenant: 'ns',
  delegation: Object.freeze([]),
  scopes: Object.freeze(['mcp']),
  budgetKey: JSON.stringify([ISSUER, 'ns', 'user:alice', 'client:alice']),
  userKey: JSON.stringify([ISSUER, 'user:alice']),
  tokenExpiresAt: 4_000_000_000,
});

/** An HTTP edge with the default (no-op) hook, serving `echo`. */
async function httpHarness() {
  const received: unknown[] = [];
  const edge = await createHttpEdge({
    factory: echoFactory(received),
    authenticate: async () => ALICE,
    resourceUrl: 'http://127.0.0.1/mcp',
    authorizationServers: [ISSUER],
  });
  const server = createHttpServer(edge);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  cleanups.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await edge.close();
  });
  const post = async (body: string): Promise<{ status: number; body: string }> => {
    const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: 'Bearer t' },
      body,
    });
    return { status: res.status, body: await res.text() };
  };
  return { post, received };
}

// ─── Unit: scanRawJson ─────────────────────────────────────────────────────────

describe('scanRawJson', () => {
  it('RS-1: duplicate keys are refused in any object, including after unescaping (FU-06)', () => {
    expect(scan('{"amount":100,"amount":4999}')).toEqual({ ok: false, reason: 'duplicate_key' });
    expect(scan('{"name":1,"\\u006eame":2}')).toEqual({ ok: false, reason: 'duplicate_key' });
    expect(scan('{"\\u006Eame":1,"name":2}')).toEqual({ ok: false, reason: 'duplicate_key' });
    expect(scan('{"a\\/b":1,"a/b":2}')).toEqual({ ok: false, reason: 'duplicate_key' });
    expect(scan('{"\\ud83d\\ude00":1,"😀":2}')).toEqual({ ok: false, reason: 'duplicate_key' });
    expect(scan('[{"x":1},{"y":{"z":1,"z":2}}]')).toEqual({ ok: false, reason: 'duplicate_key' });
    // Same key in sibling or nested objects is fine; values equal to keys are not keys.
    expect(scan('{"a":{"a":1},"b":[{"a":1},{"a":2}],"c":"a","d":["a","a"]}')).toEqual({ ok: true });
    expect(scan('{"k":"x","v":"k"}')).toEqual({ ok: true });
  });

  it('FU-06: escaped forms of the prototype keys are the keys themselves', () => {
    expect(scan('{"\\u005f_proto__":1}')).toEqual({ ok: false, reason: 'forbidden_key' });
    expect(scan('{"\\u0063onstructor":1}')).toEqual({ ok: false, reason: 'forbidden_key' });
    expect(scan('{"protot\\u0079pe":1}')).toEqual({ ok: false, reason: 'forbidden_key' });
    // A string value containing an escape is not a key.
    expect(scan('{"a":"\\u005f_proto__"}')).toEqual({ ok: true });
  });

  it.each([1, 5, 64])('RS-2: prototype keys are refused at depth %i', (depth) => {
    for (const key of ['"__proto__"', '"constructor"', '"prototype"']) {
      expect(scan(keyAtDepth(depth, key))).toEqual({ ok: false, reason: 'forbidden_key' });
    }
    expect(scan(keyAtDepth(depth, '"proto"'))).toEqual({ ok: true });
  });

  it('RS-3: nesting of 64 levels is accepted and 65 is refused, for objects and arrays', () => {
    expect(DEFAULT_MAX_DEPTH).toBe(64);
    expect(scan(nestedObjects(64))).toEqual({ ok: true });
    expect(scan(nestedObjects(65))).toEqual({ ok: false, reason: 'too_deep' });
    expect(scan('['.repeat(64) + ']'.repeat(64))).toEqual({ ok: true });
    expect(scan('['.repeat(65) + ']'.repeat(65))).toEqual({ ok: false, reason: 'too_deep' });
    expect(scan(nestedObjects(4), 3)).toEqual({ ok: false, reason: 'too_deep' });
    // A million open brackets don't exhaust the stack: the loop is iterative.
    expect(scan('['.repeat(1_000_000))).toEqual({ ok: false, reason: 'too_deep' });
  });

  it('RS-7: {"force":false,"force":true} is refused (non-payment duplicate)', () => {
    expect(scan('{"force":false,"force":true}')).toEqual({ ok: false, reason: 'duplicate_key' });
  });

  it('accepts well-formed messages with escapes, whitespace and every value kind', () => {
    expect(scan(' { "a" : [ 1 , -2.5e3 , true , false , null , "x\\"}{," ] , "b\\\\" : { } } ')).toEqual({ ok: true });
    expect(scan('"just a string"')).toEqual({ ok: true });
    expect(scan('')).toEqual({ ok: true });
  });

  it('leaves malformed input to the parser that follows', () => {
    expect(scan('{"a')).toEqual({ ok: true });
    expect(scan('}{')).toEqual({ ok: true });
    expect(scan('{"\\x":1}')).toEqual({ ok: true });
  });
});

// ─── ADR-003 test 7 over both transports ───────────────────────────────────────

const REFUSED_ARGS: ReadonlyArray<readonly [string, string]> = [
  ['a duplicate key', '{"amount":100,"amount":4999}'],
  ['an escaped duplicate key', '{"amount":100,"\\u0061mount":4999}'],
  ['the non-payment duplicate', '{"force":false,"force":true}'],
  ['a __proto__ key the SDK would drop', '{"__proto__":{"admin":true}}'],
  ['an escaped __proto__ key', '{"\\u005f_proto__":{"admin":true}}'],
  ['a nested constructor key', '{"a":{"b":{"constructor":1}}}'],
  ['nesting past the limit', nestedObjects(63)], // envelope and params add 2: 65 levels
];

describe('ADR3-T7 (stdio): raw-input fuzz cases', () => {
  it.each(REFUSED_ARGS)('ADR3-T7 (stdio): %s gets the fixed -32600 and never reaches the server', async (_label, args) => {
    const { input, reader, received } = await stdioHarness();
    input.write(callWithArgs(2, args) + '\n');
    input.write(callWithArgs(3, '{"ok":1}') + '\n');
    await reader.waitFor(withId(3));
    expect(reader.lines).toContain(INVALID_REQUEST_BODY);
    expect(reader.lines.some(withId(2))).toBe(false);
    expect(received).toEqual([{ ok: 1 }]);
  });

  it('RS-4: stdio carries on after refusals: each refused line gets one error, the next call is served', async () => {
    const { input, reader, received } = await stdioHarness();
    input.write(callWithArgs(2, '{"x":1,"x":2}') + '\n');
    input.write(callWithArgs(3, '{"prototype":1}') + '\n');
    input.write(callWithArgs(4, nestedObjects(80)) + '\n');
    input.write(callWithArgs(5, '{"x":1}') + '\n');
    const served = JSON.parse(await reader.waitFor(withId(5))) as { result?: unknown };
    expect(served.result).toBeDefined();
    expect(reader.lines.filter((l) => l === INVALID_REQUEST_BODY)).toHaveLength(3);
    expect(received).toEqual([{ x: 1 }]);
  });

  it('AV-4 (stdio): an oversized message and a scan refusal each get their fixed error, and the next call is served', async () => {
    const { input, reader, received } = await stdioHarness(1024);
    input.write(callWithArgs(2, `{"pad":"${'a'.repeat(2000)}"}`) + '\n');
    input.write(callWithArgs(3, '{"x":1,"x":2}') + '\n');
    input.write(callWithArgs(4, '{"x":1}') + '\n');
    await reader.waitFor(withId(4));
    expect(reader.lines).toContain(TOO_LARGE_BODY);
    expect(reader.lines).toContain(INVALID_REQUEST_BODY);
    expect(received).toEqual([{ x: 1 }]);
  });

  it('malformed JSON is still a parse error, not a scan refusal', async () => {
    const { input, reader } = await stdioHarness();
    input.write('{"a\n');
    input.write(callWithArgs(2, '{}') + '\n');
    await reader.waitFor(withId(2));
    expect(reader.lines).toContain(PARSE_ERROR_BODY);
  });
});

describe('ADR3-T7 (HTTP): raw-input fuzz cases', () => {
  it.each(REFUSED_ARGS)('ADR3-T7 (HTTP): %s gets 400 with the fixed -32600 body and never reaches the server', async (_label, args) => {
    const { post, received } = await httpHarness();
    const reply = await post(callWithArgs(2, args));
    expect(reply).toEqual({ status: 400, body: INVALID_REQUEST_BODY });
    expect(received).toEqual([]);
  });

  it('ADR3-T7 (HTTP): a clean call still reaches the server', async () => {
    const { post, received } = await httpHarness();
    const reply = await post(callWithArgs(2, '{"x":1}'));
    expect(reply.status).toBe(200);
    expect(received).toEqual([{ x: 1 }]);
  });
});
