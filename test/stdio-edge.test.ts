import { describe, it, expect, vi, afterEach } from 'vitest';
import { PassThrough, Writable } from 'node:stream';
import type { Readable } from 'node:stream';
import { Server } from '@modelcontextprotocol/server';
import type { JSONRPCMessage } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { Client } from '@modelcontextprotocol/client';
import { Client as Sdk1Client } from '@modelcontextprotocol/sdk/client/index.js';
import { MCPackStdioTransport } from '../src/transport/stdio.js';
import type { MCPackStdioTransportOptions } from '../src/transport/stdio.js';
import {
  BATCH_REFUSED_BODY,
  DEFAULT_MAX_MESSAGE_BYTES,
  PARSE_ERROR_BODY,
  TOO_LARGE_BODY,
} from '../src/transport/ingress.js';
import type { IngressScan } from '../src/transport/ingress.js';
import {
  BATCH_ANSWER,
  DECISION_ID,
  HOOK_MARK,
  PARSE_ERROR_ANSWER,
  TOO_LARGE_ANSWER,
  decisionIdOf,
  notJsonRpcAnswer,
  refusedCases,
  scanRefusal,
} from './support/ingress-answers.js';
import { createStdioPair } from './support/line-transport.js';

// ─── Test Helpers ──────────────────────────────────────────────────────────────

const cleanups: Array<() => Promise<unknown> | unknown> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const ECHO_TOOL = {
  name: 'echo',
  description: 'Returns its text argument',
  inputSchema: { type: 'object' as const, properties: { text: { type: 'string' } }, required: ['text'] },
};

/** A server factory whose low-level `Server` lists one tool, `echo`, and records every call it receives. */
function echoFactory(received: string[] = []): () => Server {
  return () => {
    const server = new Server({ name: 'echo-server', version: '1.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler('tools/list', async () => ({ tools: [ECHO_TOOL] }));
    server.setRequestHandler('tools/call', async (request) => {
      const text = String(request.params.arguments?.text);
      received.push(text);
      return { content: [{ type: 'text' as const, text }] };
    });
    return server;
  };
}

/** Collects the newline-delimited lines a stream emits. */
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

/** Lets queued stream events and promise callbacks run. */
async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 20));
}

/** Writes `total` bytes of `a` as one line body in `chunkBytes` pieces, yielding between pieces. */
async function streamLongLine(
  input: PassThrough,
  total: number,
  chunkBytes: number,
  onChunk: () => void = () => {},
): Promise<void> {
  const chunk = Buffer.alloc(chunkBytes, 0x61);
  for (let sent = 0; sent < total; sent += chunkBytes) {
    if (!input.write(chunk)) await new Promise((resolve) => input.once('drain', resolve));
    await new Promise((resolve) => setImmediate(resolve));
    onChunk();
  }
}

const line = (message: unknown): string => JSON.stringify(message) + '\n';

const INITIALIZE = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'raw-client', version: '1.0.0' } },
};
const INITIALIZED = { jsonrpc: '2.0', method: 'notifications/initialized' };
const echoCall = (id: number, text: string) => ({
  jsonrpc: '2.0',
  id,
  method: 'tools/call',
  params: { name: 'echo', arguments: { text } },
});

/** A transport over PassThrough pipes with recorders on every callback, started. */
async function harness(opts?: MCPackStdioTransportOptions) {
  const input = new PassThrough();
  const output = new PassThrough();
  const transport = new MCPackStdioTransport(input, output, opts);
  const messages: JSONRPCMessage[] = [];
  const errors: Error[] = [];
  let closes = 0;
  transport.onmessage = (message) => {
    messages.push(message);
  };
  transport.onerror = (error) => {
    errors.push(error);
  };
  transport.onclose = () => {
    closes += 1;
  };
  const reader = lineReader(output);
  await transport.start();
  cleanups.push(() => transport.close());
  return { input, output, transport, messages, errors, closes: () => closes, reader };
}

/** `serveStdio` over MCPack's transport, with a raw line reader on the output. */
function serveRaw(opts?: MCPackStdioTransportOptions, received: string[] = []) {
  const input = new PassThrough();
  const output = new PassThrough();
  const transport = new MCPackStdioTransport(input, output, opts);
  const close = vi.spyOn(transport, 'close');
  const reader = lineReader(output);
  const handle = serveStdio(echoFactory(received), { transport });
  cleanups.push(() => handle.close());
  return { input, output, transport, close, reader, received };
}

// ─── IG-7: oversized messages (AV-4 ingress part) ──────────────────────────────

describe('MCPackStdioTransport: oversized messages', () => {
  it('IG-7: a 64 MiB first line gets exactly one TOO_LARGE_BODY line, buffering stays under the limit, the next request is answered and the connection stays open', async () => {
    const { input, transport, close, reader } = serveRaw();
    let maxBuffered = 0;
    await streamLongLine(input, 64 * 1024 * 1024, 64 * 1024, () => {
      maxBuffered = Math.max(maxBuffered, transport.bufferedBytes);
    });
    input.write('\n');
    input.write(line(INITIALIZE));

    const answer = JSON.parse(await reader.waitFor(withId(1)));
    expect(answer.result.serverInfo.name).toBe('echo-server');
    await settle();

    expect(reader.lines[0]).toBe(TOO_LARGE_BODY);
    expect(reader.lines.filter((l) => l === TOO_LARGE_BODY)).toHaveLength(1);
    expect(reader.lines).toHaveLength(2);
    expect(maxBuffered).toBeGreaterThan(0);
    expect(maxBuffered).toBeLessThanOrEqual(DEFAULT_MAX_MESSAGE_BYTES);
    expect(transport.bufferedBytes).toBe(0);
    // onclose is only ever called from close(), which nothing called.
    expect(close).not.toHaveBeenCalled();
    expect(input.listenerCount('data')).toBeGreaterThan(0);

    // A second request on the same connection is answered too.
    input.write(line({ jsonrpc: '2.0', id: 2, method: 'tools/list' }));
    const listed = JSON.parse(await reader.waitFor(withId(2)));
    expect(listed.result.tools.map((t: { name: string }) => t.name)).toEqual(['echo']);
  });

  it('IG-7: the error is written as soon as the limit is crossed, before the line ends', async () => {
    const { input, reader, messages } = await harness({ maxMessageBytes: 1024 });
    input.write(Buffer.alloc(1025, 0x61));
    expect(await reader.waitFor((l) => l === TOO_LARGE_BODY)).toBe(TOO_LARGE_BODY);
    // The rest of the line is discarded without another error, then the next message is read.
    input.write(Buffer.alloc(5000, 0x62));
    input.write('\n' + line(INITIALIZED));
    await settle();
    expect(reader.lines).toEqual([TOO_LARGE_BODY]);
    expect(messages).toEqual([INITIALIZED]);
  });

  it('IG-7: a message of exactly maxMessageBytes is accepted and one byte more is refused', async () => {
    const base = JSON.stringify({ jsonrpc: '2.0', method: 'notifications/x', params: { pad: '' } });
    const limit = 200;
    const exact = base.replace('"pad":""', `"pad":"${'p'.repeat(limit - base.length)}"`);
    expect(Buffer.byteLength(exact)).toBe(limit);
    const over = exact.replace('"pad":"', '"pad":"p');

    const { input, reader, messages } = await harness({ maxMessageBytes: limit });
    input.write(exact + '\n');
    input.write(over + '\n');
    input.write(exact + '\n');
    await settle();
    expect(messages).toEqual([JSON.parse(exact), JSON.parse(exact)]);
    expect(reader.lines).toEqual([TOO_LARGE_BODY]);
  });

  it('IG-7: two oversized lines in a row get one error each, then the next message is read', async () => {
    const { input, reader, messages } = await harness({ maxMessageBytes: 64 });
    input.write(`${'x'.repeat(100)}\n${'y'.repeat(100)}\n${line(INITIALIZED)}`);
    await settle();
    expect(reader.lines).toEqual([TOO_LARGE_BODY, TOO_LARGE_BODY]);
    expect(messages).toEqual([INITIALIZED]);
  });
});

// ─── IG-7: framing and parsing ─────────────────────────────────────────────────

describe('MCPackStdioTransport: framing and parsing', () => {
  const text = 'é漢😀';
  const message = { jsonrpc: '2.0', method: 'notifications/message', params: { text } };

  it.each([
    ['inside the 2-byte é', 1],
    ['inside the 3-byte 漢', 3],
    ['inside the 4-byte 😀', 7],
  ])('IG-7: a multi-byte UTF-8 character split across two chunks (%s) parses', async (_label, offsetInText) => {
    const bytes = Buffer.from(line(message), 'utf8');
    const split = bytes.indexOf(Buffer.from(text, 'utf8')) + offsetInText;
    const { input, messages, reader } = await harness();
    input.write(bytes.subarray(0, split));
    await settle();
    input.write(bytes.subarray(split));
    await settle();
    expect(messages).toEqual([message]);
    expect(reader.lines).toEqual([]);
  });

  it('IG-7: \\r\\n line endings work, several messages in one chunk', async () => {
    const { input, messages, reader } = await harness();
    input.write(`${JSON.stringify(INITIALIZED)}\r\n${JSON.stringify(message)}\r\n`);
    await settle();
    expect(messages).toEqual([INITIALIZED, message]);
    expect(reader.lines).toEqual([]);
  });

  it('IG-7: one message split over many one-byte chunks parses', async () => {
    const { input, messages } = await harness();
    for (const byte of Buffer.from(line(message), 'utf8')) input.write(Buffer.from([byte]));
    await settle();
    expect(messages).toEqual([message]);
  });

  it('IG-7: empty lines are skipped silently', async () => {
    const { input, messages, reader } = await harness();
    input.write('\n\n\r\n\n');
    input.write(line(INITIALIZED));
    await settle();
    expect(messages).toEqual([INITIALIZED]);
    expect(reader.lines).toEqual([]);
  });

  it.each([
    ['invalid JSON', Buffer.from('{"jsonrpc":"2.0",'), PARSE_ERROR_BODY],
    ['whitespace only', Buffer.from('   '), PARSE_ERROR_BODY],
    ['invalid UTF-8 inside a JSON string', Buffer.from([0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0xff, 0x22, 0x7d]), PARSE_ERROR_BODY],
    ['a leading byte-order mark', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify(INITIALIZED))]), PARSE_ERROR_BODY],
    ['valid JSON that is not JSON-RPC', Buffer.from('{"hello":"world"}'), notJsonRpcAnswer(null)],
    ['a JSON scalar', Buffer.from('42'), notJsonRpcAnswer(null)],
    ['a JSON-RPC message with the wrong version', Buffer.from('{"jsonrpc":"1.0","method":"ping","id":1}'), notJsonRpcAnswer('1')],
    ['a JSON array (batch)', Buffer.from(`[${JSON.stringify(INITIALIZED)}]`), BATCH_REFUSED_BODY],
    ['an empty JSON array', Buffer.from('[]'), BATCH_REFUSED_BODY],
  ])('IG-7: %s gets exactly one fixed error, then the next message is read', async (_label, bad, expected) => {
    const { input, messages, reader, errors } = await harness();
    input.write(Buffer.concat([bad, Buffer.from('\n'), Buffer.from(line(INITIALIZED))]));
    await settle();
    expect(reader.lines).toEqual([expected]);
    expect(messages).toEqual([INITIALIZED]);
    expect(errors).toEqual([]);
  });

  it('IG-7: error lines never echo the input', async () => {
    const { input, reader } = await harness({ maxMessageBytes: 64 });
    const marker = 'CANARY-7f3a';
    input.write(`{"${marker}":\n{"${marker}":1}\n[{"${marker}":1}]\n${marker.repeat(20)}\n`);
    await settle();
    expect(reader.lines).toEqual([PARSE_ERROR_BODY, notJsonRpcAnswer(null), BATCH_REFUSED_BODY, TOO_LARGE_BODY]);
    for (const l of reader.lines) expect(l).not.toContain(marker);
  });

  it('reads string chunks from an input with an encoding set', async () => {
    const input = new PassThrough();
    input.setEncoding('utf8');
    const output = new PassThrough();
    const transport = new MCPackStdioTransport(input, output);
    const messages: JSONRPCMessage[] = [];
    transport.onmessage = (m) => {
      messages.push(m);
    };
    await transport.start();
    cleanups.push(() => transport.close());
    input.write(Buffer.from(line(message), 'utf8'));
    await settle();
    expect(messages).toEqual([message]);
  });
});

// ─── IG-8: the scan hook ───────────────────────────────────────────────────────

describe('MCPackStdioTransport: scan hook', () => {
  it('IG-8: the scan sees every message\'s exact bytes with "stdio"; a refused message gets the hook refusal and never reaches the server', async () => {
    const seen: Array<{ raw: Buffer; transport: string }> = [];
    const scan: IngressScan = (raw, transport) => {
      seen.push({ raw: Buffer.from(raw), transport });
      return Buffer.from(raw).includes('blocked') ? { ok: false } : { ok: true };
    };
    const { input, reader, received } = serveRaw({ scan });

    const sentLines = [
      JSON.stringify(INITIALIZE),
      JSON.stringify(INITIALIZED),
      JSON.stringify(echoCall(2, 'blocked')),
      JSON.stringify(echoCall(3, 'allowed')),
    ];
    input.write(sentLines[0] + '\n');
    await reader.waitFor(withId(1));
    input.write(sentLines[1] + '\r\n');
    input.write(sentLines[2] + '\n');
    const refusal = await reader.waitFor((l) => scanRefusal('hook', '2').test(l));
    input.write(sentLines[3] + '\n');
    const answered = JSON.parse(await reader.waitFor(withId(3)));
    expect(answered.result.content).toEqual([{ type: 'text', text: 'allowed' }]);

    // Exact bytes, without the line terminator (\n or \r\n), in order.
    expect(seen.map((s) => s.raw.toString('utf8'))).toEqual(sentLines);
    expect(seen.every((s) => s.transport === 'stdio')).toBe(true);
    // The server's handler never saw the refused call, and only the refusal answered id 2 (draft §6.2).
    expect(received).toEqual(['allowed']);
    expect(reader.lines.filter(withId(2))).toEqual([refusal]);
  });

  it('IG-8: the scan runs before UTF-8 and JSON checks, on the raw bytes', async () => {
    const seen: Buffer[] = [];
    const { input, reader } = await harness({
      scan: (raw) => {
        seen.push(Buffer.from(raw));
        return { ok: true };
      },
    });
    const invalid = Buffer.from([0x7b, 0xff, 0x7d]);
    input.write(Buffer.concat([invalid, Buffer.from('\n')]));
    await settle();
    expect(seen).toEqual([invalid]);
    expect(reader.lines).toEqual([PARSE_ERROR_BODY]);
  });

  it('IG-8: a scan hook that throws fails closed and is reported through onerror', async () => {
    const { input, reader, messages, errors } = await harness({
      scan: () => {
        throw new Error('scan broke');
      },
    });
    input.write(line(INITIALIZED));
    await settle();
    expect(reader.lines).toEqual([expect.stringMatching(scanRefusal('hook'))]);
    expect(messages).toEqual([]);
    expect(errors.map((e) => e.message)).toEqual(['scan broke']);
  });

  it('IG-8: a scan hook that throws a non-Error value is reported as an Error', async () => {
    const { input, errors } = await harness({
      scan: () => {
        throw 'not an error object';
      },
    });
    input.write(line(INITIALIZED));
    await settle();
    expect(errors).toHaveLength(1);
    expect(errors[0]).toBeInstanceOf(Error);
    expect(errors[0]!.message).toBe('not an error object');
  });
});

// ─── IG-11 to IG-15 (stdio): the signed answers (draft §6.1 and §6.2, 20-06) ───

/** Builds a message from ASCII text: what the tests send is exactly these bytes. */
const ascii = (text: string): Buffer => Buffer.from(text, 'latin1');

/** A scan hook that refuses only the messages carrying {@link HOOK_MARK}. */
const markHook: IngressScan = (raw) => (Buffer.from(raw).includes(HOOK_MARK) ? { ok: false } : { ok: true });

/** Writes each message on its own line, then waits for `count` answer lines. */
async function answersTo(
  opts: MCPackStdioTransportOptions,
  messages: readonly Buffer[],
  count = messages.length,
): Promise<{ lines: string[]; errors: Error[]; delivered: JSONRPCMessage[] }> {
  const { input, reader, errors, messages: delivered } = await harness(opts);
  input.write(Buffer.concat(messages.flatMap((m) => [m, Buffer.from('\n')])));
  await vi.waitFor(() => expect(reader.lines.length).toBeGreaterThanOrEqual(count), { timeout: 10_000 });
  await settle();
  return { lines: reader.lines, errors, delivered };
}

describe('IG-11 (stdio): every §6.1 row answers its code and exact text, with the id and decision ID the row says', () => {
  it('IG-11 (stdio): the four scan reasons, the hook, not JSON-RPC, parse error, batch and too large, in order on one connection', async () => {
    const rows: Array<[string, Buffer, string | RegExp]> = [
      ['duplicate_key', ascii('{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"a":1,"a":2}}'), scanRefusal('duplicate_key', '1')],
      ['forbidden_key', ascii('{"jsonrpc":"2.0","id":"two","method":"x","params":{"__proto__":1}}'), scanRefusal('forbidden_key', '"two"')],
      ['too_deep', ascii(`{"jsonrpc":"2.0","id":3,"method":"x","params":${'['.repeat(70)}${']'.repeat(70)}}`), scanRefusal('too_deep', '3')],
      ['lone_surrogate', ascii('{"jsonrpc":"2.0","id":4,"method":"x","params":{"s":"\\ud800"}}'), scanRefusal('lone_surrogate', '4')],
      ['hook', ascii(`{"jsonrpc":"2.0","id":5,"method":"${HOOK_MARK}"}`), scanRefusal('hook', '5')],
      ['not JSON-RPC', ascii('{"jsonrpc":"1.0","id":6,"method":"ping"}'), notJsonRpcAnswer('6')],
      ['not JSON-RPC, a scalar', ascii('"text"'), notJsonRpcAnswer(null)],
      ['parse error (never an id)', ascii('{"jsonrpc":"2.0","id":8,"method":"x"'), PARSE_ERROR_ANSWER],
      ['batch (never an id)', ascii('[{"jsonrpc":"2.0","id":9,"method":"ping"}]'), BATCH_ANSWER],
      ['too large (never an id)', ascii(`{"jsonrpc":"2.0","id":10,"method":"x","params":"${'z'.repeat(300)}"}`), TOO_LARGE_ANSWER],
    ];
    const { lines, errors, delivered } = await answersTo({ scan: markHook, maxMessageBytes: 256 }, [...rows.map((r) => r[1]), ascii(JSON.stringify(INITIALIZED))], rows.length);
    expect(lines).toHaveLength(rows.length);
    rows.forEach(([label, , expected], i) => {
      if (typeof expected === 'string') expect(lines[i], label).toBe(expected);
      else expect(lines[i], label).toMatch(expected);
    });
    expect(delivered).toEqual([INITIALIZED]);
    expect(errors).toEqual([]);
    // Each refusal with a decision ID has a fresh one.
    const ids = lines.map(decisionIdOf).filter((id) => id !== undefined);
    expect(ids).toHaveLength(5);
    expect(new Set(ids).size).toBe(5);
  });
});

describe('IG-12 (stdio): the decision ID comes from onScanRefused, or is fresh when it fails', () => {
  const REFUSED = ascii('{"jsonrpc":"2.0","id":1,"method":"x","params":{"a":1,"a":2}}');
  const GIVEN = 'dec_GivenByTheRecord000000';

  it('IG-12 (stdio): the ID onScanRefused returns, at once or once its promise settles, is the one the answer carries', async () => {
    const { lines } = await answersTo({ onScanRefused: () => GIVEN }, [REFUSED]);
    expect(decisionIdOf(lines[0]!)).toBe(GIVEN);
    let resolve!: (id: string) => void;
    const { input, reader } = await harness({ onScanRefused: () => new Promise<string>((r) => (resolve = r)) });
    input.write(Buffer.concat([REFUSED, Buffer.from('\n')]));
    await settle();
    expect(reader.lines).toEqual([]);
    resolve(GIVEN);
    await vi.waitFor(() => expect(reader.lines).toHaveLength(1));
    expect(reader.lines[0]).toMatch(scanRefusal('duplicate_key', '1'));
    expect(decisionIdOf(reader.lines[0]!)).toBe(GIVEN);
  });

  it('20-RV-5 (#12): a record that rejects while an earlier refusal still waits raises no unhandled rejection; both answers come in order', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      let resolveFirst!: (id: string) => void;
      const answers: Array<() => Promise<string>> = [
        () => new Promise<string>((resolve) => (resolveFirst = resolve)),
        () => Promise.reject(new Error('record failed')),
      ];
      const { input, reader, errors } = await harness({ onScanRefused: () => answers.shift()!() });
      input.write(Buffer.concat([REFUSED, Buffer.from('\n'), ascii('{"jsonrpc":"2.0","id":2,"method":"x","params":{"b":1,"b":2}}'), Buffer.from('\n')]));
      // The second record rejects at once, while the first still waits: nothing may be left unhandled meanwhile.
      await settle();
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
      expect(reader.lines).toEqual([]);
      resolveFirst(GIVEN);
      await vi.waitFor(() => expect(reader.lines).toHaveLength(2));
      expect(reader.lines[0]).toMatch(scanRefusal('duplicate_key', '1'));
      expect(decisionIdOf(reader.lines[0]!)).toBe(GIVEN);
      expect(reader.lines[1]).toMatch(scanRefusal('duplicate_key', '2'));
      expect(decisionIdOf(reader.lines[1]!)).toMatch(DECISION_ID);
      expect(decisionIdOf(reader.lines[1]!)).not.toBe(GIVEN);
      // The rejection is reported once, in its turn.
      expect(errors.map((error) => error.message)).toEqual(['record failed']);
      await settle();
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('20-RV-5 (#12): an answer whose write throws is reported, and the refusals after it still answer; nothing is left unhandled', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const { input, output, reader, errors } = await harness({ onScanRefused: () => Promise.resolve(GIVEN) });
      const write = output.write.bind(output);
      let failNext = true;
      output.write = ((chunk: unknown, ...rest: unknown[]) => {
        if (failNext) {
          failNext = false;
          throw new Error('write failed');
        }
        return (write as (...args: unknown[]) => boolean)(chunk, ...rest);
      }) as typeof output.write;
      input.write(Buffer.concat([REFUSED, Buffer.from('\n')]));
      await vi.waitFor(() => expect(errors.map((error) => error.message)).toEqual(['write failed']));
      input.write(Buffer.concat([REFUSED, Buffer.from('\n')]));
      await vi.waitFor(() => expect(reader.lines).toHaveLength(1));
      expect(reader.lines[0]).toMatch(scanRefusal('duplicate_key', '1'));
      expect(decisionIdOf(reader.lines[0]!)).toBe(GIVEN);
      await settle();
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  const FAILING: Array<[string, MCPackStdioTransportOptions['onScanRefused'], number]> = [
    ['is absent', undefined, 0],
    [
      'throws',
      () => {
        throw new Error('record failed');
      },
      1,
    ],
    ['rejects', () => Promise.reject(new Error('record failed')), 1],
    ['returns no decision ID', () => 'not a decision id', 0],
    ['resolves to no decision ID', () => Promise.resolve('dec_"quoted"'), 0],
  ];

  it.each(FAILING)('IG-12 (stdio): a callback that %s still gets a well-formed, fresh decision ID', async (_label, onScanRefused, reported) => {
    const { lines, errors } = await answersTo({ onScanRefused }, [REFUSED, REFUSED]);
    expect(lines).toEqual([expect.stringMatching(scanRefusal('duplicate_key', '1')), expect.stringMatching(scanRefusal('duplicate_key', '1'))]);
    const ids = lines.map((l) => decisionIdOf(l)!);
    for (const id of ids) expect(id).toMatch(DECISION_ID);
    expect(ids[0]).not.toBe(ids[1]);
    expect(errors).toHaveLength(2 * reported);
  });
});

describe('IG-13 (stdio): signed vectors 1, 29 and 30 end to end', () => {
  it('IG-13 (stdio): vector 1 echoes 7, vector 29 (refused by the hook) echoes 4, vector 30 (not JSON-RPC) echoes nothing', async () => {
    const { lines } = await answersTo({ scan: (raw) => (Buffer.from(raw).equals(ascii('{"id":4,"method":"x"}')) ? { ok: false } : { ok: true }) }, [
      ascii('{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"a":1,"a":2}}'),
      ascii('{"id":4,"method":"x"}'),
      ascii('{"id":4}'),
    ]);
    expect(lines[0]).toMatch(scanRefusal('duplicate_key', '7'));
    expect(lines[1]).toMatch(scanRefusal('hook', '4'));
    expect(lines[2]).toBe(notJsonRpcAnswer(null));
  });
});

describe('IG-14 (stdio): hostile ids are never echoed', () => {
  const DUP = ascii(',"p":{"a":1,"a":2}}');
  const withIdBytes = (id: Buffer): Buffer => Buffer.concat([ascii('{"method":"x","id":'), id, DUP]);
  it.each([
    ['a control byte', withIdBytes(Buffer.concat([ascii('"a'), Buffer.from([0x01]), ascii('b"')]))],
    ['the unit separator', withIdBytes(Buffer.concat([ascii('"a'), Buffer.from([0x1f]), ascii('"')]))],
    ['DEL', withIdBytes(Buffer.concat([ascii('"a'), Buffer.from([0x7f]), ascii('"')]))],
    ['a right-to-left override (U+202E as UTF-8)', withIdBytes(Buffer.concat([ascii('"a'), Buffer.from([0xe2, 0x80, 0xae]), ascii('b"')]))],
    ['a zero-width space (U+200B as UTF-8)', withIdBytes(Buffer.concat([ascii('"a'), Buffer.from([0xe2, 0x80, 0x8b]), ascii('b"')]))],
    ['129 bytes', withIdBytes(ascii(`"${'a'.repeat(129)}"`))],
    ['a nested object', withIdBytes(ascii('{"id":1}'))],
    ['an array', withIdBytes(ascii('[1]'))],
  ])('IG-14 (stdio): an id with %s gives "id":null', async (_label, message) => {
    const { lines } = await answersTo({}, [message]);
    expect(lines).toEqual([expect.stringMatching(scanRefusal('duplicate_key', null))]);
  });
});

describe('IG-15 (stdio): no answer holds any input byte outside an echoed id (T-20-06-01)', () => {
  it('IG-15 (stdio): 400 seeded refused messages carrying a sentinel', async () => {
    const SENTINEL = 'Sntl9q';
    const cases = refusedCases(0x20_06_15, 400, SENTINEL);
    const { lines } = await answersTo({ scan: markHook }, cases.map((c) => c.bytes));
    expect(lines).toHaveLength(cases.length);
    cases.forEach((c, i) => {
      const answer = lines[i]!;
      const parsed = JSON.parse(answer) as { id: unknown };
      const echoed = parsed.id === null ? null : JSON.stringify(parsed.id);
      expect(echoed, c.bytes.toString('latin1')).toBe(c.echo);
      expect(answer.replace(`"id":${c.echo ?? 'null'}`, '"id":null'), c.bytes.toString('latin1')).not.toContain(SENTINEL);
    });
    // Every row turned up.
    expect(new Set(cases.map((c) => c.row))).toEqual(new Set(['scan', 'hook', 'not_json_rpc', 'parse_error', 'batch']));
  }, 30_000);
});

// ─── AV-4 (stdio) and the three clients through serveStdio ─────────────────────

describe('serveStdio with MCPackStdioTransport', () => {
  type ClientKind = 'sdk2-pinned' | 'sdk2-default' | 'sdk1';

  interface Session {
    pair: ReturnType<typeof createStdioPair>;
    transportClose: { mock: { calls: unknown[] } };
    listToolNames(): Promise<string[]>;
    callEcho(text: string): Promise<unknown>;
    negotiated(): string | undefined;
  }

  /** Connects one client of `kind` over a fresh pipe pair that `serveStdio` serves through MCPack's transport. */
  async function connect(kind: ClientKind, opts?: MCPackStdioTransportOptions): Promise<Session> {
    const pair = createStdioPair();
    const transport = new MCPackStdioTransport(pair.serverInput, pair.serverOutput, opts);
    const transportClose = vi.spyOn(transport, 'close');
    const handle = serveStdio(echoFactory(), { transport });
    cleanups.push(() => handle.close());
    if (kind === 'sdk1') {
      const client = new Sdk1Client({ name: 'sdk1-client', version: '1.0.0' }, { capabilities: {} });
      await client.connect(pair.client);
      cleanups.push(() => client.close());
      return {
        pair,
        transportClose,
        listToolNames: async () => (await client.listTools()).tools.map((t) => t.name),
        callEcho: (text) => client.callTool({ name: 'echo', arguments: { text } }),
        negotiated: () => undefined,
      };
    }
    const client =
      kind === 'sdk2-pinned'
        ? new Client({ name: 'sdk2-pinned', version: '1.0.0' }, { versionNegotiation: { mode: { pin: '2026-07-28' } } })
        : new Client({ name: 'sdk2-default', version: '1.0.0' });
    await client.connect(pair.client);
    cleanups.push(() => client.close());
    return {
      pair,
      transportClose,
      listToolNames: async () => (await client.listTools()).tools.map((t) => t.name),
      callEcho: (text) => client.callTool({ name: 'echo', arguments: { text } }),
      negotiated: () => client.getNegotiatedProtocolVersion(),
    };
  }

  it.each([
    ['an SDK 2.x client pinned to 2026-07-28', 'sdk2-pinned', '2026-07-28'],
    ['a default SDK 2.x client (2025-era)', 'sdk2-default', '2025-11-25'],
    ['an SDK 1.x client', 'sdk1', undefined],
  ] as const)('%s lists tools and calls echo', async (_label, kind, protocol) => {
    const session = await connect(kind);
    if (kind !== 'sdk1') expect(session.negotiated()).toBe(protocol);
    expect(await session.listToolNames()).toEqual(['echo']);
    expect(await session.callEcho('hello')).toMatchObject({ content: [{ type: 'text', text: 'hello' }] });
  });

  it.each([
    ['an SDK 2.x client pinned to 2026-07-28', 'sdk2-pinned'],
    ['a default SDK 2.x client (2025-era)', 'sdk2-default'],
    ['an SDK 1.x client', 'sdk1'],
  ] as const)('AV-4 (stdio): with %s, a message over the limit gets the fixed error, the next call is served and the connection stays open', async (_label, kind) => {
    const session = await connect(kind, { maxMessageBytes: 64 * 1024 });
    expect(await session.callEcho('before')).toMatchObject({ content: [{ type: 'text', text: 'before' }] });

    // Watch the wire for the fixed error, then send 1 MiB in one line, as a broken
    // or hostile client would, on the connection the client is using.
    const wire = lineReader(session.pair.serverOutput);
    await streamLongLine(session.pair.serverInput, 1024 * 1024, 64 * 1024);
    session.pair.serverInput.write('\n');
    expect(await wire.waitFor((l) => l === TOO_LARGE_BODY)).toBe(TOO_LARGE_BODY);

    expect(await session.callEcho('after')).toMatchObject({ content: [{ type: 'text', text: 'after' }] });
    expect(await session.listToolNames()).toEqual(['echo']);
    expect(session.transportClose.mock.calls).toHaveLength(0);
    expect(wire.lines.filter((l) => l === TOO_LARGE_BODY)).toHaveLength(1);
  });
});

// ─── Lifecycle ─────────────────────────────────────────────────────────────────

describe('MCPackStdioTransport: lifecycle', () => {
  it('refuses a limit that is not a positive integer', () => {
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => new MCPackStdioTransport(new PassThrough(), new PassThrough(), { maxMessageBytes: bad })).toThrow(
        'MCPack: maxMessageBytes must be a positive integer',
      );
    }
  });

  it('can be started only once', async () => {
    const { transport } = await harness();
    await expect(transport.start()).rejects.toThrow('MCPack: stdio transport already started');
  });

  it('send writes one newline-terminated JSON-RPC line', async () => {
    const { transport, reader } = await harness();
    await transport.send({ jsonrpc: '2.0', id: 7, result: {} });
    await settle();
    expect(reader.lines).toEqual(['{"jsonrpc":"2.0","id":7,"result":{}}']);
  });

  it('the end of input closes the transport and calls onclose exactly once; send then rejects', async () => {
    const { input, transport, closes } = await harness();
    input.end();
    await settle();
    expect(closes()).toBe(1);
    await transport.close();
    expect(closes()).toBe(1);
    expect(input.isPaused()).toBe(true);
    await expect(transport.send({ jsonrpc: '2.0', method: 'notifications/x' })).rejects.toThrow(
      'MCPack: stdio transport is closed',
    );
  });

  it('close drops a partial message and stops reading', async () => {
    const { input, transport, messages } = await harness();
    input.write('{"jsonrpc":"2.0",');
    await settle();
    expect(transport.bufferedBytes).toBeGreaterThan(0);
    await transport.close();
    expect(transport.bufferedBytes).toBe(0);
    expect(input.listenerCount('data')).toBe(0);
    input.write('"method":"notifications/x"}\n');
    await settle();
    expect(messages).toEqual([]);
  });

  it('close leaves the input flowing when someone else still reads it', async () => {
    const { input, transport } = await harness();
    input.on('data', () => {});
    await transport.close();
    expect(input.isPaused()).toBe(false);
  });

  it('an input that is already destroyed closes the transport after start', async () => {
    const input = new PassThrough();
    input.destroy();
    const transport = new MCPackStdioTransport(input, new PassThrough());
    let closes = 0;
    transport.onclose = () => {
      closes += 1;
    };
    await transport.start();
    await settle();
    expect(closes).toBe(1);
  });

  it('an input error is reported through onerror', async () => {
    const { input, errors, closes } = await harness();
    input.destroy(new Error('read failed'));
    await settle();
    expect(errors.map((e) => e.message)).toEqual(['read failed']);
    // The destroyed input then closes, which closes the transport.
    expect(closes()).toBe(1);
  });

  it('an output error is reported once and closes the transport; later output errors are swallowed', async () => {
    const { output, errors, closes } = await harness();
    output.emit('error', new Error('EPIPE'));
    expect(errors.map((e) => e.message)).toEqual(['EPIPE']);
    expect(closes()).toBe(1);
    expect(() => output.emit('error', new Error('late EPIPE'))).not.toThrow();
    expect(errors).toHaveLength(1);
  });

  it('send rejects when the output fails to write', async () => {
    const failing = new Writable({
      write(_chunk, _encoding, callback) {
        callback(new Error('disk full'));
      },
    });
    const transport = new MCPackStdioTransport(new PassThrough(), failing);
    const errors: Error[] = [];
    transport.onerror = (error) => {
      errors.push(error);
    };
    await transport.start();
    cleanups.push(() => transport.close());
    await expect(transport.send({ jsonrpc: '2.0', method: 'notifications/x' })).rejects.toThrow('disk full');
    await settle();
    expect(errors.map((e) => e.message)).toEqual(['disk full']);
  });

  it('an onmessage handler that throws is reported, and the next message is still delivered', async () => {
    const { input, transport, errors } = await harness();
    const delivered: JSONRPCMessage[] = [];
    transport.onmessage = (message) => {
      delivered.push(message);
      if (delivered.length === 1) throw new Error('handler broke');
    };
    input.write(line(INITIALIZED) + line(INITIALIZED));
    await settle();
    expect(delivered).toHaveLength(2);
    expect(errors.map((e) => e.message)).toEqual(['handler broke']);
  });

  it('messages after a close inside onmessage are not delivered', async () => {
    const { input, transport, closes } = await harness();
    const delivered: JSONRPCMessage[] = [];
    transport.onmessage = (message) => {
      delivered.push(message);
      void transport.close();
    };
    input.write(line(INITIALIZED) + line(INITIALIZED) + '{"partial":');
    await settle();
    expect(delivered).toHaveLength(1);
    expect(closes()).toBe(1);
    expect(transport.bufferedBytes).toBe(0);
  });

  it('does not use the SDK stdio transport (D-17-35)', async () => {
    const { readFileSync } = await import('node:fs');
    const source = readFileSync(new URL('../src/transport/stdio.ts', import.meta.url), 'utf8');
    expect(source).not.toContain('StdioServerTransport');
    expect(source).not.toContain('@modelcontextprotocol/server/stdio');
  });
});

// ─── F-1: memory with tiny reads ───────────────────────────────────────────────
//
// The transport used to keep every read's Buffer until the line ended, so a message
// written one byte at a time cost about 100 bytes of heap per byte. It now copies each
// read into one pending-line buffer it owns.

describe('MCPackStdioTransport: memory with tiny reads (QA F-1)', () => {
  const pad = (bytes: number) => ({ jsonrpc: '2.0', method: 'notifications/x', params: { pad: 'p'.repeat(bytes) } });

  it('F-1: copies each read and keeps none: a 300,000-byte message fed one byte at a time through one reused Buffer is delivered intact', async () => {
    const { input, messages, reader } = await harness();
    const message = pad(300_000);
    const chunk = Buffer.alloc(1);
    // Emitted straight from the input, so the transport gets this exact object every time.
    for (const byte of Buffer.from(line(message))) {
      chunk[0] = byte;
      input.emit('data', chunk);
    }
    await settle();
    expect(reader.lines).toEqual([]);
    expect(messages).toEqual([message]);
  });

  it('F-1: 300,000 one-byte reads are held in one buffer whose capacity stays within twice the bytes held and the limit', async () => {
    const { input, transport, messages } = await harness();
    // Once the input is flowing, each write reaches the transport as its own read.
    await settle();
    const message = pad(300_000);
    const bytes = Buffer.from(line(message));
    let worst = 0;
    for (let i = 0; i < bytes.length - 1; i++) {
      input.write(Buffer.from([bytes[i]!]));
      worst = Math.max(worst, transport.bufferedCapacity / Math.max(transport.bufferedBytes, 16 * 1024));
    }
    await settle();
    expect(transport.bufferedBytes).toBe(bytes.length - 1);
    expect(transport.bufferedCapacity).toBeLessThanOrEqual(2 * transport.bufferedBytes);
    expect(transport.bufferedCapacity).toBeLessThanOrEqual(DEFAULT_MAX_MESSAGE_BYTES);
    expect(worst).toBeLessThanOrEqual(2);
    input.write('\n');
    await settle();
    expect(messages).toEqual([message]);
    // A buffer grown past its first size is released once the message ends.
    expect(transport.bufferedBytes).toBe(0);
    expect(transport.bufferedCapacity).toBe(0);
  });

  it('F-1: the buffer never grows past maxMessageBytes; one byte more is refused and the buffer released', async () => {
    const { input, transport, reader, messages } = await harness({ maxMessageBytes: 100_000 });
    const chunk = Buffer.from('a');
    for (let i = 0; i < 100_000; i++) input.emit('data', chunk);
    expect(transport.bufferedBytes).toBe(100_000);
    expect(transport.bufferedCapacity).toBe(100_000);
    input.emit('data', chunk);
    expect(transport.bufferedBytes).toBe(0);
    expect(transport.bufferedCapacity).toBe(0);
    input.write('\n' + line(INITIALIZED));
    await settle();
    expect(reader.lines).toEqual([TOO_LARGE_BODY]);
    expect(messages).toEqual([INITIALIZED]);
  });

  it('F-1: small messages reuse one buffer of the first size', async () => {
    const { input, transport, messages } = await harness();
    input.write(line(INITIALIZED) + '{"jsonrpc":"2.0",');
    await settle();
    const capacity = transport.bufferedCapacity;
    expect(capacity).toBeGreaterThan(0);
    expect(capacity).toBeLessThanOrEqual(16 * 1024);
    input.write('"method":"notifications/y"}\n' + line(INITIALIZED));
    await settle();
    expect(messages).toEqual([INITIALIZED, { jsonrpc: '2.0', method: 'notifications/y' }, INITIALIZED]);
    expect(transport.bufferedCapacity).toBe(capacity);
  });
});

// ─── L-3: only ok === true passes the scan ─────────────────────────────────────

describe('MCPackStdioTransport: scan results (QA L-3)', () => {
  it.each([
    ['{ ok: "yes" }', { ok: 'yes' }],
    ['{ ok: 1 }', { ok: 1 }],
    ['{ ok: "false" }', { ok: 'false' }],
    ['{ ok: {} }', { ok: {} }],
    ['{}', {}],
    ['true', true],
  ])('L-3: a scan result of %s is not exactly { ok: true }, so the message is refused', async (_label, verdict) => {
    const { input, reader, messages, errors } = await harness({ scan: () => verdict as unknown as { ok: true } });
    input.write(line(INITIALIZED));
    await settle();
    expect(reader.lines).toEqual([expect.stringMatching(scanRefusal('hook'))]);
    expect(messages).toEqual([]);
    expect(errors).toEqual([]);
  });

  it('L-3: { ok: true } still passes', async () => {
    const { input, reader, messages } = await harness({ scan: () => ({ ok: true }) });
    input.write(line(INITIALIZED));
    await settle();
    expect(reader.lines).toEqual([]);
    expect(messages).toEqual([INITIALIZED]);
  });
});

// ─── L-5: error replies respect backpressure ───────────────────────────────────

describe('MCPackStdioTransport: backpressure on error replies (QA L-5)', () => {
  const ERROR_LINE_BYTES = PARSE_ERROR_BODY.length + 1;
  const LINES_PER_READ = 500;
  const READS = 40;

  /** A started transport whose output nobody reads yet (high-water mark 1 KiB). */
  async function unreadOutput() {
    const input = new PassThrough();
    const output = new PassThrough({ highWaterMark: 1024 });
    const transport = new MCPackStdioTransport(input, output);
    const messages: JSONRPCMessage[] = [];
    transport.onmessage = (message) => {
      messages.push(message);
    };
    await transport.start();
    cleanups.push(() => transport.close());
    await settle();
    return { input, output, transport, messages };
  }

  /** 20,000 one-byte garbage lines, as 40 reads of 500 lines each. */
  function writeGarbage(input: PassThrough): void {
    const read = Buffer.from('x\n'.repeat(LINES_PER_READ));
    for (let i = 0; i < READS; i++) input.write(read);
  }

  async function waitUntil(done: () => boolean): Promise<void> {
    for (let i = 0; i < 250 && !done(); i++) await settle();
    expect(done()).toBe(true);
  }

  it('L-5: when the client stops reading, error replies pause the input and the queued output stays bounded; reading resumes after drain, in order', async () => {
    const { input, output, messages } = await unreadOutput();
    writeGarbage(input);
    input.write(line(INITIALIZED));
    await settle();

    // Queued: the high-water mark on each side of the output, plus at most the rest of
    // the read being framed when it filled. Without backpressure all 20,000 error lines
    // (about 1.5 MB) would be queued.
    const queued = output.writableLength + output.readableLength;
    expect(queued).toBeLessThanOrEqual(2 * (1024 + ERROR_LINE_BYTES) + LINES_PER_READ * ERROR_LINE_BYTES);
    expect(input.isPaused()).toBe(true);
    expect(input.readableLength).toBeGreaterThan(0);
    expect(output.listenerCount('drain')).toBe(1);
    expect(messages).toEqual([]);

    // The client starts reading: the output drains and reading resumes.
    const reader = lineReader(output);
    await waitUntil(() => messages.length === 1);
    expect(reader.lines).toHaveLength(LINES_PER_READ * READS);
    expect(reader.lines.every((l) => l === PARSE_ERROR_BODY)).toBe(true);
    expect(messages).toEqual([INITIALIZED]);
    expect(input.isPaused()).toBe(false);
    expect(output.listenerCount('drain')).toBe(0);
  });

  it('L-5: close while waiting for drain removes the drain listener, and a later drain does not resume the input', async () => {
    const { input, output, transport } = await unreadOutput();
    writeGarbage(input);
    await settle();
    expect(output.listenerCount('drain')).toBe(1);
    await transport.close();
    expect(output.listenerCount('drain')).toBe(0);
    lineReader(output);
    await settle();
    expect(input.isPaused()).toBe(true);
  });
});
