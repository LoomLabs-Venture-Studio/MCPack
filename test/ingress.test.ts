import { describe, it, expect, afterEach, vi } from 'vitest';
import { EventEmitter, once } from 'node:events';
import { createServer, request as httpRequest } from 'node:http';
import type { IncomingMessage, Server as HttpServer, ServerResponse } from 'node:http';
import { connect } from 'node:net';
import type { AddressInfo } from 'node:net';
import { PassThrough } from 'node:stream';
import { randomBytes } from 'node:crypto';
import { DEFAULT_MAX_REQUEST_BODY_SIZE } from '@modelcontextprotocol/server';
import {
  BATCH_REFUSED_BODY,
  DEFAULT_MAX_MESSAGE_BYTES,
  EMPTY_REQUEST_BODY,
  FORBIDDEN_BODY,
  INGRESS_TEXTS,
  PARSE_ERROR_BODY,
  TOO_LARGE_BODY,
  UNREADABLE_REQUEST_BODY,
  answerDecisionId,
  decodeUtf8Strict,
  noopScan,
  notJsonRpcBody,
  readLimitedBody,
  scanRefusedBody,
} from '../src/transport/ingress.js';
import type { ReadBodyResult } from '../src/transport/ingress.js';
import { DECISION_ID, SCAN_REASONS, SIGNED_TEXTS, signedBody } from './support/ingress-answers.js';

// ─── Test Helpers ──────────────────────────────────────────────────────────────

type Handler = (req: IncomingMessage, res: ServerResponse) => void;

let server: HttpServer | undefined;

afterEach(async () => {
  const s = server;
  server = undefined;
  if (s) {
    s.closeAllConnections();
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
});

/** A real loopback HTTP server on 127.0.0.1:0, so the reader runs against Node's own request stream. */
async function listen(handler: Handler): Promise<number> {
  server = createServer(handler);
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', () => resolve()));
  return (server!.address() as AddressInfo).port;
}

/** What the server-side reader saw for one request. */
interface Observed {
  result: ReadBodyResult;
  dataListeners: number;
  flowing: boolean | null;
  paused: boolean;
}

/** Runs `readLimitedBody` inside the request handler and reports what it saw. */
function readerServer(maxBytes: number): { port: Promise<number>; observed: Promise<Observed> } {
  let report!: (o: Observed) => void;
  const observed = new Promise<Observed>((resolve) => (report = resolve));
  const port = listen(async (req, res) => {
    const result = await readLimitedBody(req, maxBytes);
    report({
      result,
      dataListeners: req.listenerCount('data'),
      flowing: req.readableFlowing,
      paused: req.isPaused(),
    });
    if (result.ok) {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(result.bytes);
    } else {
      // What the HTTP edge (plan 17-08) does: answer 413, close, destroy.
      res.writeHead(413, { 'content-type': 'application/json', connection: 'close' });
      res.end(TOO_LARGE_BODY, () => req.destroy());
    }
  });
  return { port, observed };
}

/** Sends a POST with an explicit Content-Length and the whole body. */
function postFixed(port: number, body: Buffer, contentLength = body.length): Promise<{ status: number; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: '127.0.0.1', port, method: 'POST', path: '/mcp', headers: { 'content-length': String(contentLength) } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks) }));
      },
    );
    req.on('error', reject);
    req.end(contentLength === body.length ? body : undefined);
  });
}

/** Sends a chunked POST (no Content-Length) of `totalBytes`, in `chunkBytes` pieces, until the server answers or cuts the connection. */
function postChunked(
  port: number,
  totalBytes: number,
  chunkBytes: number,
): Promise<{ status: number | undefined; bytesWritten: number }> {
  return new Promise((resolve) => {
    let status: number | undefined;
    let written = 0;
    let done = false;
    const chunk = Buffer.alloc(chunkBytes, 0x61);
    const req = httpRequest({
      host: '127.0.0.1',
      port,
      method: 'POST',
      path: '/mcp',
      headers: { 'transfer-encoding': 'chunked' },
    });
    const finish = (): void => {
      if (done) return;
      done = true;
      resolve({ status, bytesWritten: written });
    };
    req.on('response', (res) => {
      status = res.statusCode;
      res.resume();
      res.on('end', finish);
      res.on('error', finish);
    });
    req.on('error', finish);
    req.on('close', finish);
    const pump = (): void => {
      while (!done && written < totalBytes) {
        written += chunk.length;
        if (!req.write(chunk)) {
          req.once('drain', pump);
          return;
        }
      }
      if (!done) req.end();
    };
    pump();
  });
}

function parseBody(body: string): { jsonrpc: string; id: unknown; error: { code: number; message: string } } {
  return JSON.parse(body);
}

/**
 * A request-shaped emitter. The reader gets exactly the chunk objects a test emits,
 * synchronously, so a test can reuse one chunk object and count allocations.
 */
class FakeRequest extends EventEmitter {
  destroyed = false;
  errored: Error | null = null;
  readableEnded = false;
  paused = false;
  constructor(readonly headers: Record<string, string> = {}) {
    super();
  }
  pause(): this {
    this.paused = true;
    return this;
  }
}

const asRequest = (req: FakeRequest | PassThrough): IncomingMessage => req as unknown as IncomingMessage;

/** The size of every `Buffer.alloc` call made while `run` executes (synchronously). */
function allocationsDuring(run: () => void): number[] {
  const spy = vi.spyOn(Buffer, 'alloc');
  try {
    run();
    return spy.mock.calls.map((call) => call[0]);
  } finally {
    spy.mockRestore();
  }
}

/** Each allocation at least doubles the last, except one that stops at `ceiling`; none passes it. */
function expectGeometric(sizes: number[], ceiling: number): void {
  expect(sizes.length).toBeGreaterThan(0);
  expect(Math.max(...sizes)).toBeLessThanOrEqual(ceiling);
  for (let i = 1; i < sizes.length; i++) {
    if (sizes[i] === ceiling) expect(sizes[i]).toBeGreaterThan(sizes[i - 1]!);
    else expect(sizes[i]).toBeGreaterThanOrEqual(2 * sizes[i - 1]!);
  }
  // So everything ever allocated is under three times the ceiling.
  expect(sizes.reduce((sum, size) => sum + size, 0)).toBeLessThan(3 * ceiling);
}

/** Resolves to 'hung' if `pending` hasn't settled within `ms`. */
function orHung<T>(pending: Promise<T>, ms: number): Promise<T | 'hung'> {
  return Promise.race([pending, new Promise<'hung'>((resolve) => setTimeout(() => resolve('hung'), ms))]);
}

// ─── Fixed bodies, limits and the scan hook ────────────────────────────────────

describe('fixed JSON-RPC error bodies', () => {
  it.each([
    ['PARSE_ERROR_BODY', PARSE_ERROR_BODY, -32700, 'Parse error: the message is not valid JSON in UTF-8.'],
    ['EMPTY_REQUEST_BODY', EMPTY_REQUEST_BODY, -32600, 'Invalid Request: the request body is empty.'],
    ['UNREADABLE_REQUEST_BODY', UNREADABLE_REQUEST_BODY, -32600, 'Invalid Request: the request body could not be read.'],
    ['TOO_LARGE_BODY', TOO_LARGE_BODY, -32600, "Message too large: the message is over this server's size limit."],
    ['BATCH_REFUSED_BODY', BATCH_REFUSED_BODY, -32600, 'Batch requests are not supported: send one JSON-RPC message at a time.'],
    ['FORBIDDEN_BODY', FORBIDDEN_BODY, -32600, "Forbidden: this request's Host or Origin is not allowed."],
  ])('%s is a JSON-RPC error with id null, code %i and message %s', (_name, body, code, message) => {
    const parsed = parseBody(body);
    expect(parsed).toEqual({ jsonrpc: '2.0', id: null, error: { code, message } });
    // Exact JSON with nothing else: no data member, no trailing newline.
    expect(body).toBe(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code, message } }));
  });

  it('every fixed body is a distinct constant string', () => {
    const all = [PARSE_ERROR_BODY, EMPTY_REQUEST_BODY, UNREADABLE_REQUEST_BODY, TOO_LARGE_BODY, BATCH_REFUSED_BODY, FORBIDDEN_BODY];
    expect(new Set(all).size).toBe(all.length);
    for (const body of all) expect(typeof body).toBe('string');
  });
});

// ─── IG-10: the signed texts and the answer builder (draft §6.1, D-20-17) ──────

describe('IG-10: the ingress texts are the signed ones, and each answer is built in the signed shape', () => {
  it('IG-10: the texts are exactly §6.1\'s, one per row', () => {
    expect(INGRESS_TEXTS).toEqual(SIGNED_TEXTS);
    expect(Object.isFrozen(INGRESS_TEXTS)).toBe(true);
  });

  it('IG-10: no text names a number or a limit: its only digits are in UTF-8, UTF-16 and JSON-RPC 2.0', () => {
    for (const text of Object.values(INGRESS_TEXTS)) expect(text.replace(/UTF-8|UTF-16|JSON-RPC 2\.0/g, '')).not.toMatch(/[0-9]/);
  });

  it('IG-10: the fixed answers are the signed bodies with id null and no decision ID', () => {
    expect(PARSE_ERROR_BODY).toBe(signedBody(-32700, SIGNED_TEXTS.parse_error));
    expect(EMPTY_REQUEST_BODY).toBe(signedBody(-32600, SIGNED_TEXTS.empty_body));
    expect(UNREADABLE_REQUEST_BODY).toBe(signedBody(-32600, SIGNED_TEXTS.unreadable_body));
    expect(TOO_LARGE_BODY).toBe(signedBody(-32600, SIGNED_TEXTS.too_large));
    expect(BATCH_REFUSED_BODY).toBe(signedBody(-32600, SIGNED_TEXTS.batch));
    expect(FORBIDDEN_BODY).toBe(signedBody(-32600, SIGNED_TEXTS.forbidden));
  });

  it('IG-10: a scan or hook refusal carries the echoed id bytes as they are and the decision suffix', () => {
    const decision = 'dec_AAAAAAAAAAAAAAAAAAAAAA';
    for (const reason of SCAN_REASONS) {
      for (const id of ['7', '"req-12"', '-42', null]) {
        const body = scanRefusedBody(reason, id, decision);
        expect(body).toBe(
          `{"jsonrpc":"2.0","id":${id ?? 'null'},"error":{"code":-32600,"message":${JSON.stringify(`${SIGNED_TEXTS[reason]} (decision ${decision})`)}}}`,
        );
        const parsed = JSON.parse(body) as Record<string, Record<string, unknown>>;
        expect(Object.keys(parsed)).toEqual(['jsonrpc', 'id', 'error']);
        expect(Object.keys(parsed.error!)).toEqual(['code', 'message']);
      }
    }
  });

  it('IG-10: a not-JSON-RPC refusal carries the echoed id and no decision ID', () => {
    expect(notJsonRpcBody(null)).toBe('{"jsonrpc":"2.0","id":null,"error":{"code":-32600,"message":"Invalid Request: the message is not a JSON-RPC 2.0 message."}}');
    expect(notJsonRpcBody('"a b"')).toBe(
      '{"jsonrpc":"2.0","id":"a b","error":{"code":-32600,"message":"Invalid Request: the message is not a JSON-RPC 2.0 message."}}',
    );
  });

  it('IG-10: answerDecisionId keeps a well-formed decision ID and replaces anything else with a fresh one', () => {
    const good = 'dec_0123456789abcdefABCD-_';
    expect(answerDecisionId(good)).toBe(good);
    const others: unknown[] = [undefined, null, '', 'dec_', `${good}x`, 'dec_0123456789abcdefABCD"_', ' dec_0123456789abcdefABCD-_', 42, {}];
    const fresh = others.map((value) => answerDecisionId(value));
    for (const id of fresh) expect(id).toMatch(DECISION_ID);
    expect(new Set(fresh).size).toBe(fresh.length);
  });
});

describe('limits and the scan hook', () => {
  it('DEFAULT_MAX_MESSAGE_BYTES equals the SDK default request body size (4 MiB)', () => {
    expect(DEFAULT_MAX_MESSAGE_BYTES).toBe(DEFAULT_MAX_REQUEST_BODY_SIZE);
    expect(DEFAULT_MAX_MESSAGE_BYTES).toBe(4 * 1024 * 1024);
  });

  it('noopScan accepts every message on both transports', () => {
    expect(noopScan(new Uint8Array([0x7b, 0x7d]), 'http')).toEqual({ ok: true });
    expect(noopScan(new Uint8Array(0), 'stdio')).toEqual({ ok: true });
  });
});

// ─── decodeUtf8Strict ──────────────────────────────────────────────────────────

describe('decodeUtf8Strict', () => {
  it('decodes valid UTF-8, including multi-byte characters', () => {
    const text = '{"s":"é漢😀"}';
    expect(decodeUtf8Strict(Buffer.from(text, 'utf8'))).toBe(text);
    expect(decodeUtf8Strict(new Uint8Array(0))).toBe('');
  });

  it.each([
    ['a lone continuation byte', [0x7b, 0x80, 0x7d]],
    ['an invalid lead byte', [0xff]],
    ['a truncated 4-byte sequence', [0xf0, 0x9f, 0x98]],
    ['an overlong encoding of "/"', [0xc0, 0xaf]],
    ['a UTF-16 surrogate encoded as UTF-8', [0xed, 0xa0, 0x80]],
  ])('returns undefined for %s', (_name, bytes) => {
    expect(decodeUtf8Strict(new Uint8Array(bytes))).toBeUndefined();
  });

  it('keeps a leading byte-order mark instead of silently dropping it', () => {
    const withBom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{}')]);
    expect(decodeUtf8Strict(withBom)).toBe('\uFEFF{}');
  });
});

// ─── readLimitedBody over real loopback HTTP ───────────────────────────────────

describe('readLimitedBody', () => {
  it('IG-1: a Content-Length over the limit is refused as too_large without reading any body byte', async () => {
    const { port, observed } = readerServer(1024);
    const response = await postFixed(await port, Buffer.alloc(1025, 0x61));
    const seen = await observed;
    expect(seen.result).toEqual({ ok: false, reason: 'too_large' });
    // The reader never attached a data listener and never started the stream.
    expect(seen.dataListeners).toBe(0);
    expect(seen.flowing).toBeNull();
    expect(response.status).toBe(413);
    expect(response.body.toString()).toBe(TOO_LARGE_BODY);
  });

  it('IG-1: a Content-Length of 64 MiB is refused before the client sends the body', async () => {
    const { port, observed } = readerServer(DEFAULT_MAX_MESSAGE_BYTES);
    // Declare 64 MiB but send nothing: the reader must decide from the header alone.
    const p = await port;
    const answered = new Promise<number>((resolve, reject) => {
      const req = httpRequest(
        { host: '127.0.0.1', port: p, method: 'POST', path: '/mcp', headers: { 'content-length': String(64 * 1024 * 1024) } },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on('error', reject);
      req.flushHeaders();
    });
    const seen = await observed;
    expect(seen.result).toEqual({ ok: false, reason: 'too_large' });
    expect(seen.dataListeners).toBe(0);
    expect(await answered).toBe(413);
  });

  it('IG-1: a non-numeric Content-Length is refused as too_large without reading', async () => {
    // Node's HTTP parser rejects a malformed Content-Length before a handler runs, so
    // this case uses a request-shaped stream to exercise the reader's own check.
    for (const value of ['abc', '-1', '1e3', '12 ', '']) {
      const req = Object.assign(new PassThrough(), { headers: { 'content-length': value } });
      const result = await readLimitedBody(req as unknown as IncomingMessage, 1024);
      expect(result).toEqual({ ok: false, reason: 'too_large' });
      expect(req.listenerCount('data')).toBe(0);
    }
  });

  it('IG-2: a chunked 64 MiB body stops at the limit plus at most one chunk, then the reader detaches and pauses', async () => {
    const maxBytes = DEFAULT_MAX_MESSAGE_BYTES;
    let counted = 0;
    let largestChunk = 0;
    let countedAtResult = -1;
    let listenersBefore: Record<string, number> = {};
    let listenersAfter: Record<string, number> = {};
    let report!: (o: Observed) => void;
    const observed = new Promise<Observed>((resolve) => (report = resolve));
    const events = ['data', 'end', 'error', 'close'] as const;
    const port = await listen(async (req, res) => {
      // An independent counter of every body byte Node delivers to JavaScript.
      req.on('data', (c: Buffer) => {
        counted += c.length;
        largestChunk = Math.max(largestChunk, c.length);
      });
      listenersBefore = Object.fromEntries(events.map((e) => [e, req.listenerCount(e)]));
      const result = await readLimitedBody(req, maxBytes);
      countedAtResult = counted;
      listenersAfter = Object.fromEntries(events.map((e) => [e, req.listenerCount(e)]));
      report({ result, dataListeners: req.listenerCount('data'), flowing: req.readableFlowing, paused: req.isPaused() });
      // Give the socket time to deliver more if the reader had not stopped it.
      await new Promise((r) => setTimeout(r, 100));
      res.writeHead(413, { 'content-type': 'application/json', connection: 'close' });
      res.end(TOO_LARGE_BODY, () => req.destroy());
    });

    const sent = await postChunked(port, 64 * 1024 * 1024, 64 * 1024);
    const seen = await observed;

    expect(seen.result).toEqual({ ok: false, reason: 'too_large' });
    expect(countedAtResult).toBeGreaterThan(maxBytes);
    expect(countedAtResult).toBeLessThanOrEqual(maxBytes + largestChunk);
    // Nothing more reached JavaScript after the reader stopped.
    expect(counted).toBe(countedAtResult);
    expect(seen.paused).toBe(true);
    // The reader removed every listener it added; only the test's counter remains.
    expect(listenersAfter).toEqual(listenersBefore);
    // The client never got to send the whole 64 MiB, or got a 413 (or a reset).
    expect(sent.status === 413 || sent.status === undefined).toBe(true);
  });

  it.each([
    ['with Content-Length', 'fixed'],
    ['chunked', 'chunked'],
  ])('IG-2: a body of exactly maxBytes (%s) is accepted byte for byte', async (_label, mode) => {
    const maxBytes = 4096;
    const body = randomBytes(maxBytes);
    const { port, observed } = readerServer(maxBytes);
    const p = await port;
    let echoed: Buffer;
    if (mode === 'fixed') {
      const response = await postFixed(p, body);
      expect(response.status).toBe(200);
      echoed = response.body;
    } else {
      echoed = await new Promise<Buffer>((resolve, reject) => {
        const req = httpRequest(
          { host: '127.0.0.1', port: p, method: 'POST', path: '/mcp', headers: { 'transfer-encoding': 'chunked' } },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (c: Buffer) => chunks.push(c));
            res.on('end', () => resolve(Buffer.concat(chunks)));
          },
        );
        req.on('error', reject);
        req.write(body.subarray(0, 1000));
        req.write(body.subarray(1000, 3000));
        req.end(body.subarray(3000));
      });
    }
    const seen = await observed;
    expect(seen.result.ok).toBe(true);
    if (seen.result.ok) expect(seen.result.bytes.equals(body)).toBe(true);
    expect(echoed.equals(body)).toBe(true);
    // The reader left no data listener behind.
    expect(seen.dataListeners).toBe(0);
  });

  it('IG-2: a chunked body one byte over maxBytes is too_large', async () => {
    const maxBytes = 4096;
    const { port, observed } = readerServer(maxBytes);
    const p = await port;
    const status = await new Promise<number | undefined>((resolve) => {
      const req = httpRequest({ host: '127.0.0.1', port: p, method: 'POST', path: '/mcp', headers: { 'transfer-encoding': 'chunked' } }, (res) => {
        res.resume();
        resolve(res.statusCode);
      });
      req.on('error', () => resolve(undefined));
      req.write(Buffer.alloc(maxBytes, 0x61));
      req.end(Buffer.from('b'));
    });
    const seen = await observed;
    expect(seen.result).toEqual({ ok: false, reason: 'too_large' });
    expect(seen.paused).toBe(true);
    expect(status === 413 || status === undefined).toBe(true);
  });

  it('IG-2: an empty body is accepted with zero bytes (the HTTP edge refuses empty POSTs itself)', async () => {
    const { port, observed } = readerServer(1024);
    const response = await postFixed(await port, Buffer.alloc(0));
    const seen = await observed;
    expect(seen.result.ok).toBe(true);
    if (seen.result.ok) expect(seen.result.bytes.length).toBe(0);
    expect(response.status).toBe(200);
  });

  it('IG-2: a client that aborts mid-body yields aborted', async () => {
    let reading!: () => void;
    const readerStarted = new Promise<void>((resolve) => (reading = resolve));
    let report!: (r: ReadBodyResult) => void;
    const result = new Promise<ReadBodyResult>((resolve) => (report = resolve));
    const port = await listen(async (req) => {
      const pending = readLimitedBody(req, 1024 * 1024);
      req.once('data', () => reading());
      report(await pending);
    });
    const req = httpRequest({ host: '127.0.0.1', port, method: 'POST', path: '/mcp', headers: { 'content-length': '10000' } });
    req.on('error', () => {});
    req.write(Buffer.alloc(100, 0x61));
    await readerStarted;
    req.destroy();
    expect(await result).toEqual({ ok: false, reason: 'aborted' });
  });

  it('IG-2: a stream error before the end yields aborted', async () => {
    const req = Object.assign(new PassThrough(), { headers: {} });
    const pending = readLimitedBody(req as unknown as IncomingMessage, 1024);
    req.write(Buffer.from('partial'));
    req.destroy(new Error('socket hang up'));
    expect(await pending).toEqual({ ok: false, reason: 'aborted' });
    expect(req.listenerCount('error')).toBe(0);
  });
});

// ─── readLimitedBody: memory with tiny chunks (QA F-1) ─────────────────────────
//
// The reader used to keep every chunk object until the end, so a body sent as one-byte
// chunks cost about 200 bytes of heap per byte. It now copies each chunk into one
// buffer it owns. These tests use a request-shaped emitter, so they see exactly which
// chunk objects reach the reader and every buffer it allocates.

describe('readLimitedBody: memory with tiny chunks (QA F-1)', () => {
  it('F-1: copies each chunk as it arrives and keeps none: 300,000 one-byte chunks through one reused Buffer come back byte for byte', async () => {
    const req = new FakeRequest();
    const pending = readLimitedBody(asRequest(req), DEFAULT_MAX_MESSAGE_BYTES);
    const chunk = Buffer.alloc(1);
    const expected = Buffer.alloc(300_000);
    for (let i = 0; i < expected.length; i++) {
      expected[i] = i % 251;
      chunk[0] = i % 251;
      req.emit('data', chunk);
    }
    // A reader that kept the chunk object would now read 0xff for every byte.
    chunk.fill(0xff);
    req.emit('end');
    const result = await pending;
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.bytes.equals(expected)).toBe(true);
    expect(req.listenerCount('data')).toBe(0);
  });

  it('F-1: with a small Content-Length, one buffer of exactly the declared size is allocated, however many chunks arrive', async () => {
    const req = new FakeRequest({ 'content-length': '10000' });
    const pending = readLimitedBody(asRequest(req), DEFAULT_MAX_MESSAGE_BYTES);
    const chunk = Buffer.from('a');
    const sizes = allocationsDuring(() => {
      for (let i = 0; i < 10_000; i++) req.emit('data', chunk);
      req.emit('end');
    });
    expect(sizes).toEqual([10_000]);
    const result = await pending;
    expect(result.ok && result.bytes.equals(Buffer.alloc(10_000, 'a'))).toBe(true);
  });

  it('F-1: with a large Content-Length, the buffer grows geometrically and ends at exactly the declared size', async () => {
    const declared = 300_000;
    const req = new FakeRequest({ 'content-length': String(declared) });
    const pending = readLimitedBody(asRequest(req), DEFAULT_MAX_MESSAGE_BYTES);
    const chunk = Buffer.from('b');
    const sizes = allocationsDuring(() => {
      for (let i = 0; i < declared; i++) req.emit('data', chunk);
      req.emit('end');
    });
    expectGeometric(sizes, declared);
    expect(sizes.at(-1)).toBe(declared);
    const result = await pending;
    expect(result.ok && result.bytes.length === declared).toBe(true);
  });

  it('F-1: a chunked body of one-byte chunks grows geometrically and never past maxBytes', async () => {
    const maxBytes = 100_000;
    const req = new FakeRequest();
    const pending = readLimitedBody(asRequest(req), maxBytes);
    const chunk = Buffer.from('c');
    const sizes = allocationsDuring(() => {
      for (let i = 0; i < maxBytes; i++) req.emit('data', chunk);
      req.emit('end');
    });
    expectGeometric(sizes, maxBytes);
    expect(sizes.length).toBeLessThanOrEqual(5);
    const result = await pending;
    expect(result.ok && result.bytes.equals(Buffer.alloc(maxBytes, 'c'))).toBe(true);
  });

  it('F-1: one-byte chunks over the limit stop at the first byte past it: too_large, listeners removed, stream paused, nothing more allocated', async () => {
    const maxBytes = 50_000;
    const req = new FakeRequest();
    const pending = readLimitedBody(asRequest(req), maxBytes);
    const chunk = Buffer.from('d');
    const sizes = allocationsDuring(() => {
      for (let i = 0; i < 60_000; i++) req.emit('data', chunk);
    });
    expectGeometric(sizes, maxBytes);
    expect(await pending).toEqual({ ok: false, reason: 'too_large' });
    expect(req.paused).toBe(true);
    for (const event of ['data', 'end', 'error', 'close']) expect(req.listenerCount(event)).toBe(0);
  });

  it('a stream that sends more than its Content-Length is still read up to maxBytes, as before', async () => {
    const req = new FakeRequest({ 'content-length': '10' });
    const pending = readLimitedBody(asRequest(req), 1024);
    for (let i = 0; i < 20; i++) req.emit('data', Buffer.from([0x30 + (i % 10)]));
    req.emit('end');
    const result = await pending;
    expect(result.ok && result.bytes.toString()).toBe('01234567890123456789');
  });

  it('F-1: over real HTTP, a body sent as 100,000 one-byte chunks reaches the reader as that many chunks and is read byte for byte', async () => {
    const total = 100_000;
    let dataEvents = 0;
    let report!: (r: ReadBodyResult) => void;
    const observed = new Promise<ReadBodyResult>((resolve) => (report = resolve));
    const port = await listen(async (req, res) => {
      req.on('data', () => (dataEvents += 1));
      const result = await readLimitedBody(req, DEFAULT_MAX_MESSAGE_BYTES);
      report(result);
      res.end();
    });
    const socket = connect(port, '127.0.0.1');
    socket.on('error', () => {});
    // Hand-built chunked framing, one body byte per HTTP chunk, as any client can send it.
    socket.write('POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: chunked\r\n\r\n');
    socket.write('1\r\nz\r\n'.repeat(total));
    socket.write('0\r\n\r\n');
    const result = await observed;
    socket.destroy();
    expect(dataEvents).toBe(total);
    expect(result.ok && result.bytes.equals(Buffer.alloc(total, 'z'))).toBe(true);
  });
});

// ─── readLimitedBody: a request that is already over (QA L-2) ──────────────────

describe('readLimitedBody: a request that is already over (QA L-2)', () => {
  it('L-2: a request destroyed (and closed) before the call is aborted at once, with no listener attached', async () => {
    const req = Object.assign(new PassThrough(), { headers: {} });
    req.destroy();
    await once(req, 'close');
    expect(await orHung(readLimitedBody(asRequest(req), 1024), 200)).toEqual({ ok: false, reason: 'aborted' });
    expect(req.listenerCount('data')).toBe(0);
  });

  it('L-2: a request that errored before the call is aborted at once', async () => {
    const req = Object.assign(new PassThrough(), { headers: {} });
    req.on('error', () => {});
    req.destroy(new Error('socket hang up'));
    await new Promise((resolve) => req.once('close', resolve));
    expect(req.errored).not.toBeNull();
    expect(await orHung(readLimitedBody(asRequest(req), 1024), 200)).toEqual({ ok: false, reason: 'aborted' });
  });

  it('L-2: an errored request that is not yet destroyed is aborted at once', async () => {
    const req = new FakeRequest();
    req.errored = new Error('parse error');
    expect(await orHung(readLimitedBody(asRequest(req), 1024), 200)).toEqual({ ok: false, reason: 'aborted' });
    expect(req.listenerCount('data')).toBe(0);
  });

  it('L-2: a request whose body was already read to the end is aborted at once', async () => {
    const req = Object.assign(new PassThrough({ autoDestroy: false }), { headers: {} });
    req.end('consumed elsewhere');
    req.resume();
    await once(req, 'end');
    expect(req.destroyed).toBe(false);
    expect(await orHung(readLimitedBody(asRequest(req), 1024), 200)).toEqual({ ok: false, reason: 'aborted' });
  });

  it('L-2: over real HTTP, a client that disconnected before the handler reads gets aborted, not a hang', async () => {
    let arrived!: () => void;
    const requestArrived = new Promise<void>((resolve) => (arrived = resolve));
    let report!: (r: ReadBodyResult | 'hung') => void;
    const outcome = new Promise<ReadBodyResult | 'hung'>((resolve) => (report = resolve));
    const port = await listen(async (req) => {
      arrived();
      // The handler awaits something first; the client is gone before it reads.
      await new Promise((resolve) => req.once('close', resolve));
      report(await orHung(readLimitedBody(req, 1024 * 1024), 500));
    });
    const client = httpRequest({ host: '127.0.0.1', port, method: 'POST', path: '/mcp', headers: { 'content-length': '10000' } });
    client.on('error', () => {});
    client.write(Buffer.alloc(100, 0x61));
    await requestArrived;
    client.destroy();
    expect(await outcome).toEqual({ ok: false, reason: 'aborted' });
  });
});
