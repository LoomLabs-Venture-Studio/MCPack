import { describe, it, expect, afterEach } from 'vitest';
import { PassThrough } from 'node:stream';
import type { Readable } from 'node:stream';
import type { AddressInfo } from 'node:net';
import { Server } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import type { Principal } from '../src/contracts.js';
import { createHttpEdge, createHttpServer } from '../src/transport/http-edge.js';
import { MCPackStdioTransport } from '../src/transport/stdio.js';
import { PARSE_ERROR_BODY, TOO_LARGE_BODY } from '../src/transport/ingress.js';
import { DEFAULT_MAX_DEPTH, scanRawJson } from '../src/transport/raw-scan.js';
import { anyScanRefusal } from './support/ingress-answers.js';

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

// ─── P1-8: the scan without a set per object or a decode per key ───────────────

/** The scan as it was before P1-8, kept verbatim as the oracle. */
function referenceScan(input: Uint8Array, maxDepth = DEFAULT_MAX_DEPTH): { ok: true } | { ok: false; reason: string } {
  const forbidden = new Set(['__proto__', 'constructor', 'prototype']);
  const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
  const decodeKey = (raw: Uint8Array, escaped: boolean): string | undefined => {
    const text = decoder.decode(raw);
    if (!escaped) return text;
    try {
      return JSON.parse(`"${text}"`) as string;
    } catch {
      return undefined;
    }
  };
  const stack: { readonly keys: Set<string> | null; expectKey: boolean }[] = [];
  let i = 0;
  while (i < input.length) {
    const byte = input[i]!;
    if (byte === 0x22) {
      const start = i + 1;
      let j = start;
      let escaped = false;
      while (j < input.length && input[j] !== 0x22) {
        if (input[j] === 0x5c) {
          escaped = true;
          j += 2;
        } else {
          j += 1;
        }
      }
      if (j >= input.length) return { ok: true };
      const top = stack[stack.length - 1];
      if (top !== undefined && top.keys !== null && top.expectKey) {
        top.expectKey = false;
        const key = decodeKey(input.subarray(start, j), escaped);
        if (key === undefined) return { ok: true };
        if (forbidden.has(key)) return { ok: false, reason: 'forbidden_key' };
        if (top.keys.has(key)) return { ok: false, reason: 'duplicate_key' };
        top.keys.add(key);
      }
      i = j + 1;
      continue;
    }
    if (byte === 0x7b || byte === 0x5b) {
      if (stack.length >= maxDepth) return { ok: false, reason: 'too_deep' };
      stack.push(byte === 0x7b ? { keys: new Set(), expectKey: true } : { keys: null, expectKey: false });
    } else if (byte === 0x7d || byte === 0x5d) {
      if (stack.pop() === undefined) return { ok: true };
    } else if (byte === 0x2c) {
      const top = stack[stack.length - 1];
      if (top !== undefined && top.keys !== null) top.expectKey = true;
    }
    i += 1;
  }
  return { ok: true };
}

/** Keys as raw bytes: plain ASCII, escaped spellings, non-ASCII, invalid UTF-8, a BOM, a bad escape. */
const KEY_BYTES: readonly Uint8Array[] = [
  'a', 'b', 'k1', 'k2', 'name', 'amount', '__proto__', 'constructor', 'prototype', 'proto', 'x'.repeat(40), '',
  '\\u0061', '\\u005f_proto__', 'n\\u0061me', 'construct\\u006fr', '\\"', '\\\\', '\\/', 'a\\/b', 'a/b',
  'é', 'e\u0301', '😀', '\\ud83d\\ude00', '\\x',
].map((key) => Buffer.from(key, 'utf8') as Uint8Array).concat([
  Uint8Array.of(0xff), Uint8Array.of(0xfe), Uint8Array.of(0xc3), Uint8Array.of(0x61, 0xff), Uint8Array.of(0xef, 0xbb, 0xbf, 0x61),
]);

/** Whether the bytes parse as UTF-8 JSON with no lone surrogate in any string, keys included. */
function parsesWithoutLoneSurrogate(input: Uint8Array): boolean {
  const lone = (value: unknown): boolean =>
    typeof value === 'string'
      ? /\p{Cs}/u.test(value)
      : typeof value === 'object' && value !== null && Object.entries(value).some(([key, item]) => lone(key) || lone(item));
  try {
    return !lone(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(input)));
  } catch {
    return false;
  }
}

function scanCase(next: () => number): Uint8Array {
  const parts: number[] = [];
  const text = (t: string): void => {
    for (const b of Buffer.from(t, 'utf8')) parts.push(b);
  };
  const key = (): void => {
    parts.push(0x22);
    for (const b of KEY_BYTES[Math.floor(next() * KEY_BYTES.length)]!) parts.push(b);
    parts.push(0x22);
  };
  const value = (depth: number): void => {
    const kind = Math.floor(next() * (depth > 0 ? 6 : 4));
    if (kind === 0) text(String(Math.floor(next() * 1000)));
    else if (kind === 1) key(); // a string value that looks like a key
    else if (kind === 2) text(['true', 'null', '"v,{\\"}"'][Math.floor(next() * 3)]!);
    else if (kind === 3) text(' ');
    else if (kind === 4) object(depth - 1);
    else {
      parts.push(0x5b);
      const n = Math.floor(next() * 4);
      for (let k = 0; k < n; k += 1) {
        if (k > 0) parts.push(0x2c);
        value(depth - 1);
      }
      parts.push(0x5d);
    }
  };
  const object = (depth: number): void => {
    parts.push(0x7b);
    // Up to 40 keys: past LINEAR_KEYS (16) an object keeps a set.
    const n = next() < 0.3 ? Math.floor(next() * 40) : Math.floor(next() * 5);
    for (let k = 0; k < n; k += 1) {
      if (k > 0) parts.push(0x2c);
      // Malformed: a container where a key belongs.
      if (next() < 0.05) text(next() < 0.5 ? '{}' : '[{"a":1}]');
      if (next() < 0.7) text(`"u${k}"`);
      else key();
      parts.push(0x3a);
      value(depth);
    }
    parts.push(0x7d);
  };
  object(3);
  // Malformed now and then: a byte dropped, doubled or swapped for a structural one.
  if (next() < 0.3 && parts.length > 0) {
    const at = Math.floor(next() * parts.length);
    const op = Math.floor(next() * 3);
    if (op === 0) parts.splice(at, 1);
    else if (op === 1) parts.splice(at, 0, parts[at]!);
    else parts[at] = [0x7b, 0x7d, 0x5b, 0x5d, 0x2c, 0x22, 0x5c][Math.floor(next() * 7)]!;
  }
  return Uint8Array.from(parts);
}

describe('P1-8: the scan without a set per object or a decode per key', () => {
  it('answers exactly as the scan before it, on 20,000 generated messages, well-formed and malformed', () => {
    let state = 0x18_08_0001 >>> 0;
    const next = (): number => {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = state;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const seen: Record<string, number> = {};
    for (let n = 0; n < 20_000; n += 1) {
      const input = scanCase(next);
      const depth = n % 10 === 0 ? 2 : DEFAULT_MAX_DEPTH;
      const want = referenceScan(input, depth);
      const got = scanRawJson(input, { maxDepth: depth });
      const label = want.ok ? 'ok' : want.reason;
      seen[label] = (seen[label] ?? 0) + 1;
      // The lone-surrogate refusal (19-FIX-surrogates) is newer than the reference: a message it refuses must be one
      // the parser refuses or one that really decodes to a lone surrogate. Every other answer is the reference's.
      if (!got.ok && got.reason === 'lone_surrogate') {
        expect(parsesWithoutLoneSurrogate(input), Buffer.from(input).toString('latin1')).toBe(false);
        continue;
      }
      expect(got, Buffer.from(input).toString('latin1')).toEqual(want);
    }
    // The generator covered every answer.
    for (const label of ['ok', 'duplicate_key', 'forbidden_key', 'too_deep']) expect(seen[label]).toBeGreaterThan(100);
  });

  it('compares past 16 keys, across byte-compared and decoded keys, and keeps sibling objects apart', () => {
    const keys = (n: number, prefix = 'k'): string => Array.from({ length: n }, (_, k) => `"${prefix}${k}":${k}`).join(',');
    expect(scan(`{${keys(40)}}`)).toEqual({ ok: true });
    expect(scan(`{${keys(40)},"k3":1}`)).toEqual({ ok: false, reason: 'duplicate_key' });
    expect(scan(`{${keys(10)},"k\u0033":1}`)).toEqual({ ok: false, reason: 'duplicate_key' });
    expect(scan(`{"é":1,${keys(5)},"\u00e9":2}`)).toEqual({ ok: false, reason: 'duplicate_key' });
    expect(scan(`{"é":1,${keys(20)},"k19":2}`)).toEqual({ ok: false, reason: 'duplicate_key' });
    expect(scan(`[{${keys(20)}},{${keys(20)}},{"a":{${keys(17)}},"k0":1}]`)).toEqual({ ok: true });
    expect(scan(`{"a":{${keys(20)}},"b":{"é":1,${keys(3)}},${keys(17)}}`)).toEqual({ ok: true });
    // Two invalid UTF-8 keys that decode alike are duplicates, as before.
    expect(scanRawJson(Uint8Array.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x2c, 0x22, 0xfe, 0x22, 0x3a, 0x32, 0x7d]))).toEqual({ ok: false, reason: 'duplicate_key' });
    // An object that never got its key keeps waiting for it after an inner value closes.
    expect(scan('{{}"__proto__":1}')).toEqual({ ok: false, reason: 'forbidden_key' });
    expect(scan('{"a":1,{}"a":2}')).toEqual({ ok: false, reason: 'duplicate_key' });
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
  it.each(REFUSED_ARGS)('ADR3-T7 (stdio): %s gets the scan refusal (-32600) and never reaches the server', async (_label, args) => {
    const { input, reader, received } = await stdioHarness();
    input.write(callWithArgs(2, args) + '\n');
    input.write(callWithArgs(3, '{"ok":1}') + '\n');
    await reader.waitFor(withId(3));
    // The only line for id 2 is its refusal, which echoes the id (draft §6.2).
    expect(reader.lines.filter(withId(2))).toEqual([expect.stringMatching(anyScanRefusal('2'))]);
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
    expect(reader.lines.filter((l) => anyScanRefusal(JSON.stringify(JSON.parse(l).id)).test(l))).toHaveLength(3);
    expect(received).toEqual([{ x: 1 }]);
  });

  it('AV-4 (stdio): an oversized message and a scan refusal each get their fixed error, and the next call is served', async () => {
    const { input, reader, received } = await stdioHarness(1024);
    input.write(callWithArgs(2, `{"pad":"${'a'.repeat(2000)}"}`) + '\n');
    input.write(callWithArgs(3, '{"x":1,"x":2}') + '\n');
    input.write(callWithArgs(4, '{"x":1}') + '\n');
    await reader.waitFor(withId(4));
    expect(reader.lines).toContain(TOO_LARGE_BODY);
    expect(reader.lines).toContainEqual(expect.stringMatching(anyScanRefusal('3')));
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
  it.each(REFUSED_ARGS)('ADR3-T7 (HTTP): %s gets 400 with the scan refusal (-32600) and never reaches the server', async (_label, args) => {
    const { post, received } = await httpHarness();
    const reply = await post(callWithArgs(2, args));
    expect(reply).toEqual({ status: 400, body: expect.stringMatching(anyScanRefusal('2')) });
    expect(received).toEqual([]);
  });

  it('ADR3-T7 (HTTP): a clean call still reaches the server', async () => {
    const { post, received } = await httpHarness();
    const reply = await post(callWithArgs(2, '{"x":1}'));
    expect(reply.status).toBe(200);
    expect(received).toEqual([{ x: 1 }]);
  });
});
