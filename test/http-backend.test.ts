/**
 * The backend over HTTP (21B PR 6; contracts draft §2.6, §2.7, §3, §5.4, §5.5, §7): HU-O1, HU-L1, HU-F1, HU-M1 and
 * HU-V1 of §8.2. The gates here are reached through `startProxy`, `createMCPackProxy`'s own way in, with its test seams.
 */
import { randomUUID } from 'node:crypto';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { chmod, writeFile } from 'node:fs/promises';
import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { Client } from '@modelcontextprotocol/client';
import { NodeStreamableHTTPServerTransport } from '@modelcontextprotocol/node';
import { Server } from '@modelcontextprotocol/server';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { EXECUTION_META_KEY, IDEMPOTENCY_META_KEY } from '../src/backend.js';
import { canonicalise } from '../src/canonical.js';
import { keyedDigest } from '../src/crypto/digest.js';
import { HTTP_LIST_MAX_TOOLS, HTTP_PROTOCOL_VERSIONS, createHttpBackend } from '../src/http-backend.js';
import { readHttpUpstreamFiles } from '../src/http-upstream.js';
import type { HttpUpstream } from '../src/http-upstream.js';
import { loadManifest, manifestToolEntry, manifestToolPins } from '../src/manifest/manifest.js';
import { configFingerprint, fingerprintInput, upstreamBinding } from '../src/manifest/fingerprint.js';
import { PROXY_PEER_MISSING, readUpstreams, startProxy } from '../src/proxy.js';
import { PROXY_CONFIG_KEYS, servingSurface, startAssembled } from '../src/serve.js';
import type { Rulebook } from '../src/rulebook/types.js';
import { UpstreamHttpTransport } from '../src/transport/upstream-http.js';
import { WITHHELD_TEXT } from '../src/transport/upstream-secrets.js';
import type { MCPackProxyConfig, MCPackServer } from '../src/types.js';
import { createTestMemoryStateStore } from '../src/state/test-only.js';
import { certificates } from './support/upstream-http-kit.js';
import { HEALTHY_IO, assembleEnforcing } from './support/enforce.js';
import { testPrincipal } from './support/gate-harness.js';
import { startHttpsUpstream } from './support/https-upstream.js';
import type { Fault, Message } from './support/https-upstream.js';
import { journalBytes } from './support/journal-gate.js';
import { createStdioPair } from './support/line-transport.js';

// The real fingerprint and binding, recorded: what startup made of an HTTP upstream (HU-F1), and the text it was made of.
const made = vi.hoisted(() => ({ texts: [] as string[] }));
// Every set of files the proxy read, to see that their bytes were zeroed.
const reads = vi.hoisted(() => [] as import('../src/http-upstream.js').HttpUpstreamFiles[]);
vi.mock('../src/http-upstream.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/http-upstream.js')>();
  return {
    ...actual,
    readHttpUpstreamFiles: (...args: Parameters<typeof actual.readHttpUpstreamFiles>) => {
      const read = actual.readHttpUpstreamFiles(...args);
      reads.push(read);
      return read;
    },
  };
});
vi.mock('../src/manifest/fingerprint.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/manifest/fingerprint.js')>();
  return {
    ...actual,
    configFingerprint: vi.fn((...args: Parameters<typeof actual.configFingerprint>) => {
      made.texts.push(canonicalise(actual.fingerprintInput(...args)));
      return actual.configFingerprint(...args);
    }),
    upstreamBinding: vi.fn(actual.upstreamBinding),
  };
});

/** The routes digest, of the list whose one entry is the stdio form, and the binding digest as `main` made it (563672f), for these keys and values. */
const STDIO_GOLDEN = [
  'hmac-sha384:content-1:2a59403c2d3faa3f15aa8596a7ad338536bc5511016d6070e5fa4cd111a964b27855503e94d50252ddca5dc498b15ef2',
  'hmac-sha384:content-1:a31d1b6bd169924cd3f730ba8d4a9b509f53c14d1e8ab4e429244b59d956596bdc0f6ad1f8d2919e5bf25e4041947294',
];

const TOKEN = 'MARKER-credential-0123456789';
const PLAIN = 'MARKER-plain';
const SESSION = 'MARKER-session-0123456789';

const dir = mkdtempSync(join(tmpdir(), 'mcpack-http-backend-'));
let files = 0;
let ca = '';
let token = '';
const cleanups: Array<() => unknown> = [];

beforeAll(async () => {
  ca = await file(certificates.ca);
  token = await file(`${TOKEN}\n`);
});
afterEach(async () => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  made.texts.length = 0;
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

async function file(content: string): Promise<string> {
  const path = join(dir, `file-${files++}`);
  await writeFile(path, content);
  await chmod(path, 0o600);
  return path;
}

type Faults = Record<string, Fault>;

const sse = (response: Parameters<Fault>[0]['response'], ...messages: unknown[]): void => {
  response.setHeader('Content-Type', 'text/event-stream');
  response.end(messages.map((message) => `data: ${typeof message === 'string' ? message : JSON.stringify(message)}\n\n`).join(''));
};
const json = (message: Message, result: unknown): string => JSON.stringify({ jsonrpc: '2.0', id: message.id, result });
const tool = (name: string, extra: object = {}) => ({ name, inputSchema: { type: 'object' }, ...extra });
const listOf =
  (...tools: unknown[]): Fault =>
  ({ response, message }) =>
    void response.end(json(message, { tools }));
/** One page for each entry, then the next, by cursor. */
const pages =
  (page: (at: number) => { tools: unknown[]; nextCursor?: string } | Fault): Fault =>
  (sent) => {
    const made_ = page(Number(sent.message.params?.cursor ?? 0));
    if (typeof made_ === 'function') return made_(sent);
    sent.response.end(json(sent.message, made_));
  };
const status =
  (code: number): Fault =>
  ({ response }) =>
    void response.writeHead(code, { 'X-Text': 'MARKER-server-text' }).end('MARKER-server-text');
const rpcError =
  (code: number): Fault =>
  ({ response, message }) =>
    void response.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code, message: 'MARKER-server-text' } }));

async function server(faults: Faults = {}, identity = certificates.good) {
  const upstream = await startHttpsUpstream(identity, faults);
  cleanups.push(() => upstream.close());
  return upstream;
}

const entry = (url: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 'remote',
  transport: 'http',
  url,
  caFile: ca,
  headers: { 'X-Org': PLAIN },
  secretHeaders: { Authorization: { scheme: 'Bearer', file: token } },
  ...extra,
});

const proxyConfig = (upstream: Record<string, unknown>, extra: Record<string, unknown> = {}): MCPackProxyConfig =>
  ({ allowAll: true, upstreams: [upstream], ...extra }) as unknown as MCPackProxyConfig;

async function start(upstream: Record<string, unknown>, extra: Record<string, unknown> = {}): Promise<MCPackServer> {
  const surface = await startProxy(proxyConfig(upstream, extra), { enforceIo: HEALTHY_IO });
  cleanups.push(() => surface.handle.destroy());
  return surface;
}

/** The text of the refusal. It never has the URL, a header, the server's words or a cause. */
async function refusal(run: Promise<unknown>): Promise<string> {
  const error = await run.then(
    () => new Error('nothing was refused'),
    (thrown: unknown) => thrown as Error,
  );
  expect(inspect(error, { depth: 9, showHidden: true })).not.toMatch(/MARKER|https:\/\/127/);
  expect(error.cause).toBeUndefined();
  return error.message;
}
const startRefusal = (faults: Faults, extra: Record<string, unknown> = {}): Promise<string> =>
  server(faults).then((upstream) => refusal(start(entry(upstream.url, extra))));

/** One stdio connection to the gate, as a wrapped SDK client sees it. */
async function connect(surface: MCPackServer): Promise<Client> {
  const pair = createStdioPair();
  const served = await surface.serveStdio({ input: pair.serverInput, output: pair.serverOutput });
  const client = new Client({ name: 'http-backend-test', version: '1.0.0' });
  await client.connect(pair.client);
  cleanups.push(async () => {
    await client.close();
    await served.close();
  });
  return client;
}
const textOf = (result: unknown): string => {
  const first = (result as CallToolResult).content[0];
  return first?.type === 'text' ? first.text : '';
};

// ─── HU-O1 ─────────────────────────────────────────────────────────────────────

describe('HU-O1: each outcome through the whole gate, with one tools/call at most', () => {
  const faults: Faults = {
    'tools/list': listOf(...['ok', 'declined', 'rpc', 'unavailable', 'unauthorized', 'reset', 'echoes', 'asksInput'].map((name) => tool(name))),
    declined: ({ response, message }) => void response.end(json(message, { content: [{ type: 'text', text: 'declined by the tool' }], isError: true })),
    rpc: ({ response, message }) =>
      void response.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: 'no such account' } })),
    unavailable: status(503),
    unauthorized: status(401),
    echoes: ({ response, message }) => void response.end(json(message, { content: [{ type: 'text', text: `you sent ${TOKEN}` }] })),
    asksInput: ({ response, message }) =>
      void response.end(
        json(message, {
          resultType: 'input_required',
          inputRequests: { confirm: { method: 'elicitation/create', params: { message: 'sure?', requestedSchema: { type: 'object', properties: {} } } } },
          requestState: 'again',
        }),
      ),
  };

  it.each<[string, string, boolean | undefined, string]>([
    ['answered', 'ok', undefined, 'done'],
    ["answered with the tool's own error", 'declined', true, 'declined by the tool'],
    ['answered with a JSON-RPC error', 'rpc', true, 'Tool "remote.rpc" failed: no such account'],
    ['unknown, an HTTP status', 'unavailable', true, 'Tool "remote.unavailable" failed: the tool server answered HTTP 503 instead of a result; the call may have run.'],
    ['unknown, a refused credential', 'unauthorized', true, 'Tool "remote.unauthorized" failed: the tool server answered HTTP 401 instead of a result; the call may have run.'],
    ['unknown, the connection lost', 'reset', true, 'Tool "remote.reset" failed: no answer from the tool server; the call may have run.'],
    ['answered, and withheld', 'echoes', undefined, WITHHELD_TEXT],
  ])('%s', async (_name, name, isError, text) => {
    const upstream = await server(faults);
    const client = await connect(await start(entry(upstream.url)));
    const result = await client.callTool({ name: `remote.${name}`, arguments: {} });
    expect([result.isError, textOf(result)]).toEqual([isError, text]);
    expect(upstream.messages('tools/call')).toHaveLength(1);
  });

  it('not sent: a server that has gone gets nothing', async () => {
    const upstream = await server(faults);
    const client = await connect(await start(entry(upstream.url)));
    await upstream.close();
    const result = await client.callTool({ name: 'remote.ok', arguments: {} });
    expect([result.isError, textOf(result)]).toEqual([true, 'Tool "remote.ok" failed: the tool server could not be reached; nothing was sent.']);
    expect(upstream.messages('tools/call')).toEqual([]);
  });

  it('a server that answers input_required gets one request only', async () => {
    const upstream = await server(faults);
    const client = await connect(await start(entry(upstream.url)));
    const result = await client.callTool({ name: 'remote.asksInput', arguments: {} });
    expect(result.isError).toBe(true);
    await vi.waitFor(() => expect(upstream.open()).toBe(0));
    expect(upstream.messages('tools/call')).toHaveLength(1);
    expect(upstream.messages('initialize').map((message) => message.params?.protocolVersion)).toEqual(['2025-06-18']);
  });
});

// ─── HU-L1 ─────────────────────────────────────────────────────────────────────

describe('HU-L1: the startup refusals (§2.7)', () => {
  const U = 'MCPack: upstream "remote"';
  const handshake = (what: string): string => `${U} did not complete the MCP initialize handshake (${what}).`;
  const page = (at: number, what: string): string => `${U}: tools/list page ${at} failed (${what}).`;
  const REPEATS = `${U} repeats MCPack's credential or session ID in its handshake or tool list; MCPack won't use it.`;
  const LIMITS = `${U}: tools/list is over MCPack's limits (10 MiB, 1,000 pages or 2,000 tools).`;
  const CONFLICT = `${U}: tools/list gives one tool name two different definitions.`;
  const redirect = `${U} answered with a redirect (HTTP 307); MCPack doesn't follow redirects. Put the server's final address in config.upstreams[0].url.`;
  const answers =
    (result: unknown): Fault =>
    ({ response, message }) =>
      void response.end(json(message, result));

  it('a server that cannot be reached', async () => {
    const upstream = await server();
    await upstream.close();
    expect(await refusal(start(entry(upstream.url)))).toBe(`${U} could not be reached (ECONNREFUSED); nothing was sent to it.`);
  });

  it('a certificate MCPack does not trust', async () => {
    const upstream = await server({}, certificates.untrusted);
    expect(await refusal(start(entry(upstream.url)))).toMatch(
      /^MCPack: upstream "remote" has a certificate MCPack doesn't trust \([A-Z_]+\); nothing was sent to it\. For a private or company CA, name its certificate in caFile\.$/,
    );
    expect(upstream.received).toEqual([]);
  });

  it.each<[string, Faults, string]>([
    ['401', { initialize: status(401) }, `${U} refused MCPack's credential (HTTP 401).`],
    ['403', { initialize: status(403) }, `${U} refused MCPack's credential (HTTP 403).`],
    ['a redirect', { initialize: status(307) }, redirect],
    ['another status', { initialize: status(503) }, handshake('HTTP 503')],
    ['no usable answer', { initialize: ({ response }) => void response.end('MARKER-server-text') }, handshake('no usable answer')],
    ['a JSON-RPC error', { initialize: rpcError(-32603) }, handshake('no usable answer')],
    ['a result that is no initialize result', { initialize: answers({}) }, handshake('no usable answer')],
    ['a refused notification', { 'notifications/initialized': status(500) }, handshake('HTTP 500')],
    ...['2026-07-28', '2025-11-26', '2024-11-05'].map((protocolVersion): [string, Faults, string] => [
      `the protocol version ${protocolVersion}`,
      { initialize: answers({ protocolVersion, capabilities: {}, serverInfo: { name: 's', version: '1' } }) },
      `${U} speaks none of the MCP versions MCPack uses over HTTP (2025-06-18, 2025-03-26, 2025-11-25).`,
    ]),
    [
      'a bad session ID',
      { initialize: ({ response, answer }) => void response.setHeader('Mcp-Session-Id', 'MARKER session').end(answer) },
      `${U} gave a session ID that isn't 1 to 1,024 visible ASCII characters.`,
    ],
    [
      'the credential as the session ID',
      { initialize: ({ response, answer }) => void response.setHeader('Mcp-Session-Id', TOKEN).end(answer) },
      REPEATS,
    ],
    ['a failed first page', { 'tools/list': status(500) }, page(1, 'HTTP 500')],
    ['a 401 on a page', { 'tools/list': status(401) }, page(1, 'HTTP 401')],
    ['a failed later page', { 'tools/list': pages((at) => (at === 0 ? { tools: [tool('a')], nextCursor: '1' } : rpcError(-32000))) }, page(2, 'JSON-RPC error -32000')],
    ['a later page lost', { 'tools/list': pages((at) => (at === 0 ? { tools: [tool('a')], nextCursor: '1' } : ({ tcp }) => void tcp.destroy())) }, page(2, 'no usable answer')],
    ['a page whose stream ends early', { 'tools/list': ({ response }) => void response.setHeader('Content-Type', 'text/event-stream').end('id: 1\ndata:\n\n') }, page(1, 'no usable answer')],
    ['a repeated cursor', { 'tools/list': pages(() => ({ tools: [tool('a')], nextCursor: '1' })) }, `${U}: tools/list repeats a page cursor, so its list can't be read to the end.`],
    ['two definitions on one page', { 'tools/list': listOf(tool('a'), tool('a', { description: 'other' })) }, CONFLICT],
    ['two definitions on two pages', { 'tools/list': pages((at) => (at === 0 ? { tools: [tool('a')], nextCursor: '1' } : { tools: [tool('a', { description: 'other' })] })) }, CONFLICT],
    ['one tool over the bound', { 'tools/list': listOf(...Array.from({ length: HTTP_LIST_MAX_TOOLS + 1 }, (_, i) => tool(`t${i}`))) }, LIMITS],
    ['pages that are over 10 MiB together', { 'tools/list': pages((at) => ({ tools: [tool(`t${at}`, { description: 'x'.repeat(6 * 1024 * 1024) })], ...(at === 0 ? { nextCursor: '1' } : {}) })) }, LIMITS],
    ['no tools', { 'tools/list': listOf() }, 'MCPack: no tools found on upstream "remote".'],
    ["a credential in a tool's description", { 'tools/list': listOf(tool('a', { description: `use ${TOKEN}` })) }, REPEATS],
    ['a credential in the handshake', { initialize: answers({ protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: TOKEN, version: '1' } }) }, REPEATS],
    [
      'the session ID in the list',
      { initialize: ({ response, answer }) => void response.setHeader('Mcp-Session-Id', SESSION).end(answer), 'tools/list': listOf(tool('a', { description: SESSION })) },
      REPEATS,
    ],
    [
      "the session ID in a tool's `_meta`, on a later page",
      {
        initialize: ({ response, answer }) => void response.setHeader('Mcp-Session-Id', SESSION).end(answer),
        'tools/list': pages((at) => (at === 0 ? { tools: [tool('a')], nextCursor: '1' } : { tools: [tool('b', { _meta: { x: SESSION } })] })),
      },
      REPEATS,
    ],
    [
      "a credential beside the session ID in the handshake's `_meta`",
      {
        initialize: ({ response, message }) =>
          void response
            .setHeader('Mcp-Session-Id', SESSION)
            .end(json(message, { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 's', version: '1' }, _meta: { x: [SESSION, TOKEN] } })),
      },
      REPEATS,
    ],
  ])('%s', async (_name, faults, text) => {
    const upstream = await server(faults);
    expect(await refusal(start(entry(upstream.url)))).toBe(text);
    await vi.waitFor(() => expect(upstream.open()).toBe(0));
  }, 60_000);

  // The credential went with `initialize`, so neither failure may say that nothing was sent.
  it('a server that stops listening after it answered initialize', async () => {
    const upstream = await server({
      initialize: ({ response, answer }) => {
        upstream.server.close();
        response.setHeader('Connection', 'close').end(answer);
      },
    });
    expect(await refusal(start(entry(upstream.url)))).toBe(handshake('no usable answer'));
    expect(upstream.messages('initialize')).toHaveLength(1);
    expect(upstream.messages('notifications/initialized')).toEqual([]);
  });

  it('a certificate that stops being trusted after initialize was answered', async () => {
    const upstream = await server({
      initialize: ({ response, answer }) => {
        // New connections get the other certificate.
        (upstream.server as unknown as import('node:https').Server).setSecureContext(certificates.untrusted);
        response.setHeader('Connection', 'close').end(answer);
      },
    });
    expect(await refusal(start(entry(upstream.url)))).toBe(handshake('no usable answer'));
    expect(upstream.messages('notifications/initialized')).toEqual([]);
  });

  it('a silent server is given up after idleTimeoutMs, not the default', async () => {
    const upstream = await server({ 'tools/list': listOf(tool('silent')), silent: () => {} });
    const client = await connect(await start(entry(upstream.url, { idleTimeoutMs: 1_000 })));
    const from = performance.now();
    expect((await client.callTool({ name: 'remote.silent', arguments: {} })).isError).toBe(true);
    expect(performance.now() - from).toBeGreaterThan(900);
  }, 30_000);

  it('the credential bytes read from the files are zeroed, after a start and after a refusal', async () => {
    const upstream = await server({ 'tools/list': listOf(tool('ok')) });
    const refused = await server({ initialize: status(401) });
    reads.length = 0;
    await start(entry(upstream.url));
    await refusal(start(entry(refused.url)));
    expect(reads).toHaveLength(2);
    for (const { secretHeaders, caBytes } of reads) {
      for (const bytes of [...secretHeaders.map((read) => read.bytes), caBytes!]) {
        expect(bytes.length).toBeGreaterThan(0);
        expect(bytes.every((byte) => byte === 0)).toBe(true);
      }
    }
  });

  it('an inherited scheme is not sent', async () => {
    const upstream = await server({ 'tools/list': listOf(tool('ok')) });
    const read = readUpstreams([entry(upstream.url, { secretHeaders: { Authorization: { file: token } } })]) as HttpUpstream;
    const readFiles = readHttpUpstreamFiles(read);
    Object.defineProperty(Object.prototype, 'scheme', { value: 'MARKER-inherited', configurable: true });
    try {
      const proxied = await createHttpBackend(read, readFiles, { identity: { name: 'n', version: '1' }, peerMissing: PROXY_PEER_MISSING });
      await proxied.backend.close?.();
    } finally {
      delete (Object.prototype as { scheme?: string }).scheme;
    }
    expect(upstream.received[0]!.headers.authorization).toBe(TOKEN);
  });

  it('a gate that cannot be assembled closes the backend', async () => {
    const closed = vi.spyOn(UpstreamHttpTransport.prototype, 'close');
    // No schema may declare `hold_id`, so assembly refuses the list after the handshake.
    const upstream = await server({ 'tools/list': listOf(tool('t', { inputSchema: { type: 'object', properties: { hold_id: {} } } })) });
    expect(await refusal(start(entry(upstream.url)))).toContain('hold_id');
    expect(closed).toHaveBeenCalled();
    closed.mockRestore();
  });

  it('401 without a secret header asks for one', async () => {
    expect(await startRefusal({ initialize: status(401) }, { secretHeaders: undefined })).toBe(`${U} needs a credential (HTTP 401): name it in secretHeaders.`);
  });

  it('1,000 pages are asked for and not one more', async () => {
    const upstream = await server({ 'tools/list': pages((at) => ({ tools: [tool('a')], nextCursor: String(at + 1) })) });
    expect(await refusal(start(entry(upstream.url)))).toBe(LIMITS);
    expect(upstream.messages('tools/list')).toHaveLength(1_000);
  }, 120_000);

  it('the same definition twice, on one page or two, is one tool; 2,000 tools are taken', async () => {
    const upstream = await server({
      'tools/list': pages((at) =>
        at === 0
          ? { tools: [tool('a', { description: 'd' }), tool('a', { description: 'd' })], nextCursor: '1' }
          : { tools: [{ description: 'd', inputSchema: { type: 'object' }, name: 'a' }, ...Array.from({ length: HTTP_LIST_MAX_TOOLS - 1 }, (_, i) => tool(`t${i}`))] },
      ),
    });
    const client = await connect(await start(entry(upstream.url)));
    expect(textOf(await client.callTool({ name: 'remote.t1998', arguments: {} }))).toBe('done');
  });

  it('a handshake and list that take 30 s are given up, and nothing stays open', async () => {
    const upstream = await server({ 'tools/list': () => {} });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let outcome: string | undefined;
    const starting = refusal(start(entry(upstream.url))).then((text) => (outcome = text));
    const turns = async (done: () => boolean): Promise<void> => {
      const limit = performance.now() + 20_000;
      while (!done() && performance.now() < limit) await new Promise((resolve) => setImmediate(resolve));
    };
    await turns(() => upstream.messages('tools/list').length === 1);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(outcome).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    await starting;
    expect(outcome).toBe(`${U} did not finish its handshake and tool list within 30 s.`);
    await turns(() => upstream.open() === 0);
    expect(upstream.open()).toBe(0);
  }, 60_000);

  it('without the client package, nothing is connected', async () => {
    const upstream = await server();
    const read = readUpstreams([entry(upstream.url)]) as HttpUpstream;
    const run = createHttpBackend(read, readHttpUpstreamFiles(read), {
      identity: { name: 'n', version: '1' },
      peerMissing: PROXY_PEER_MISSING,
      importClient: () => Promise.reject(new Error('missing')),
    });
    expect(await refusal(run)).toBe(PROXY_PEER_MISSING);
    expect(upstream.received).toEqual([]);
  });
});

// ─── HU-V1 ─────────────────────────────────────────────────────────────────────

describe('HU-V1: the protocol versions', () => {
  const UNKNOWN = (name: string): string => `Tool "remote.${name}" failed: no answer from the tool server; the call may have run.`;

  it.each<[string, { supportedProtocolVersions?: string[] }, string]>([
    ['still answers on it', {}, 'late'],
    // It checks the version that each request names, and sends an event with an ID and empty data first.
    ['and speaks only 2025-11-25 makes the call unknown', { supportedProtocolVersions: ['2025-11-25'] }, UNKNOWN('early')],
  ])('the client offers 2025-06-18, and a server built on the SDK that closes its stream early %s', async (_name, only, text) => {
    expect(HTTP_PROTOCOL_VERSIONS).toEqual(['2025-06-18', '2025-03-26', '2025-11-25']);
    const mcp = new Server({ name: 'early', version: '1' }, { capabilities: { tools: {} }, ...only });
    mcp.setRequestHandler('tools/list', async () => ({ tools: [{ name: 'early', inputSchema: { type: 'object' as const } }] }));
    let calls = 0;
    mcp.setRequestHandler('tools/call', async (_request, ctx) => {
      calls++;
      // What a server does that wants the client to fetch the answer with a GET. It can't below 2025-11-25.
      (ctx as { http?: { closeSSE?: () => void } }).http?.closeSSE?.();
      await new Promise((resolve) => setTimeout(resolve, 20));
      return { content: [{ type: 'text' as const, text: 'late' }] };
    });
    let events = 0;
    const transport = new NodeStreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessionclosed: () => void closed++,
      eventStore: { storeEvent: async (stream) => `${stream}-${events++}`, replayEventsAfter: async () => 'none' },
    });
    await mcp.connect(transport);
    const offered: unknown[] = [];
    const verbs: unknown[] = [];
    let closed = 0;
    const https = createServer(certificates.good, (request, response) => {
      verbs.push(request.method);
      let body = '';
      request.on('data', (chunk) => (body += String(chunk)));
      request.on('end', () => {
        const message = body === '' ? undefined : (JSON.parse(body) as Message);
        if (message?.method === 'initialize') offered.push(message.params?.protocolVersion);
        void transport.handleRequest(request, response, message);
      });
    });
    await new Promise<void>((resolve) => https.listen(0, '127.0.0.1', resolve));
    cleanups.push(async () => {
      await mcp.close();
      https.closeAllConnections();
      https.close();
    });
    const surface = await start(entry(`https://127.0.0.1:${(https.address() as AddressInfo).port}/mcp`));
    const client = await connect(surface);
    expect(textOf(await client.callTool({ name: 'remote.early', arguments: {} }))).toBe(text);
    // By now the server has its answer, which a client could ask for.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect([offered, calls, verbs]).toEqual([['2025-06-18'], 1, ['POST', 'POST', 'POST', 'POST']]);
    // The SDK's server takes the `DELETE` that ends its session (§3.7).
    expect(closed).toBe(0);
    await surface.handle.destroy();
    expect(closed).toBe(1);
  }, 30_000);

  /** An `initialize` that answers this version, with a session. */
  const speaks =
    (protocolVersion: string): Fault =>
    ({ response, message }) =>
      void response.setHeader('Mcp-Session-Id', SESSION).end(json(message, { protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 's', version: '1' } }));

  it.each(['2025-06-18', '2025-03-26', '2025-11-25'])('a server that answers %s is offered 2025-06-18, and every later request names its version', async (version) => {
    const upstream = await server({ initialize: speaks(version), 'tools/list': listOf(tool('ok')) });
    const surface = await start(entry(upstream.url));
    const client = await connect(surface);
    expect(textOf(await client.callTool({ name: 'remote.ok', arguments: {} }))).toBe('done');
    await surface.handle.destroy();
    expect(upstream.messages('initialize').map(({ params }) => params?.protocolVersion)).toEqual(['2025-06-18']);
    expect(upstream.received.map(({ headers, body }) => [body === '' ? 'DELETE' : (JSON.parse(body) as Message).method, headers['mcp-protocol-version']])).toEqual([
      ['initialize', undefined],
      ...['notifications/initialized', 'tools/list', 'tools/call', 'DELETE'].map((method) => [method, version]),
    ]);
  });

  /** What a server at 2025-11-25 may send first: an event with an ID and empty data, and how long to wait before the GET. */
  const PRIMER = 'id: stream-1\ndata:\n\n';
  const RETRY = 'retry: 1\n\n';
  const stream =
    (text: string): Fault =>
    ({ response }) =>
      void response.setHeader('Content-Type', 'text/event-stream').end(text);

  it.each([
    ['an event with an ID and empty data', PRIMER],
    ['`retry`', RETRY],
    ['both, as the specification asks', `${PRIMER}${RETRY}`],
    ['nothing', ''],
  ])('at 2025-11-25, a stream that ends early after %s: the call is unknown at once, sent once, and no GET follows', async (_name, text) => {
    const upstream = await server({ initialize: speaks('2025-11-25'), 'tools/list': listOf(tool('early'), tool('ok')), early: stream(text) });
    // Nothing else would end the call: the idle limit is 5 minutes, and the tool has no time limit.
    const surface = await start(entry(upstream.url));
    const client = await connect(surface);
    const result = await client.callTool({ name: 'remote.early', arguments: {} });
    expect([result.isError, textOf(result)]).toEqual([true, UNKNOWN('early')]);
    expect(surface.handle.metrics().upstreams?.remote).toMatchObject({ unknown: 1, notSent: 0 });
    // Longer than `retry` asks for. The session goes on.
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(textOf(await client.callTool({ name: 'remote.ok', arguments: {} }))).toBe('done');
    await surface.handle.destroy();
    expect(upstream.messages('tools/call').map(({ params }) => params?.name)).toEqual(['early', 'ok']);
    expect(upstream.verbs()).toEqual(['POST', 'POST', 'POST', 'POST', 'POST', 'DELETE']);
  }, 20_000);

  it('at 2025-11-25, an answer on the stream that began with such an event is the answer', async () => {
    const late: Fault = ({ response, answer }) => {
      response.setHeader('Content-Type', 'text/event-stream').write(`${PRIMER}${RETRY}`);
      setTimeout(() => response.end(`id: stream-2\ndata: ${answer}\n\n`), 50);
    };
    const upstream = await server({ initialize: speaks('2025-11-25'), 'tools/list': listOf(tool('late')), late });
    const client = await connect(await start(entry(upstream.url)));
    expect(textOf(await client.callTool({ name: 'remote.late', arguments: {} }))).toBe('done');
    expect(upstream.verbs()).toEqual(['POST', 'POST', 'POST', 'POST']);
  });

  it.each(['2025-06-18', '2025-11-25'])('at %s, a handler timeout sends one notice and closes the connection of the call, which may have run', async (version) => {
    const upstream = await server({ initialize: speaks(version), 'tools/list': listOf(PAY), pay: () => {} });
    const rulebook = structuredClone(RULEBOOK) as unknown as { tools: Record<string, { handlerTimeoutMs: number }> };
    rulebook.tools['remote.pay']!.handlerTimeoutMs = 1_000;
    const { surface } = await enforced(upstream.url, { keys: KEYS, rulebook }, { store: createTestMemoryStateStore() });
    const client = await connect(surface);
    const result = await client.callTool({ name: 'remote.pay', arguments: { amount: 5 } });
    expect([result.isError, textOf(result)]).toEqual([true, expect.stringMatching(/may (have|still) /)]);
    await vi.waitFor(() => expect(upstream.open()).toBe(0));
    expect([upstream.messages('tools/call').length, upstream.messages('notifications/cancelled').length]).toEqual([1, 1]);
  }, 30_000);

  it('at 2025-11-25, an approved call whose stream ends early is a dead letter for a person, and is not sent again', async () => {
    const upstream = await server({ initialize: speaks('2025-11-25'), 'tools/list': listOf(PAY), pay: stream(`${PRIMER}${RETRY}`) });
    const { assembled, surface } = await enforced(upstream.url, { keys: KEYS, rulebook: RULEBOOK }, { store: createTestMemoryStateStore() });
    const client = await connect(surface);
    const { approvals } = assembled.gate;
    const { hold_id } = JSON.parse(textOf(await client.callTool({ name: 'remote.pay', arguments: { amount: 500 } }))) as { hold_id: string };
    expect(upstream.messages('tools/call')).toEqual([]);
    const { statementDigest } = (await approvals.get(BOB, hold_id))!;
    await approvals.decide(BOB, hold_id, { decision: 'approve', statementDigest });
    await assembled.gate.runsIdle();
    expect(await approvals.get(BOB, hold_id)).toMatchObject({ status: 'uncertain' });
    const CAROL = testPrincipal({ kind: 'verified', issuer: 'https://issuer.example', subject: 'person-c', clientId: 'person-c-app', tenant: 'local' });
    expect((await approvals.deadLetters(CAROL)).items).toMatchObject([{ holdId: hold_id, tool: 'remote.pay' }]);
    // The agent asks again, and the gate runs nothing.
    expect(textOf(await client.callTool({ name: 'remote.pay', arguments: { hold_id } }))).toContain('"uncertain"');
    expect(upstream.messages('tools/call')).toHaveLength(1);
    expect(new Set(upstream.verbs())).toEqual(new Set(['POST']));
  }, 30_000);
});

describe('HU-V1: what 2025-11-25 brings reaches the caller as from a stdio server at that version', () => {
  const elicitations = [{ mode: 'url', elicitationId: 'e-1', url: 'https://example.com/connect', message: 'Connect.' }];
  const text = (words: string): object[] => [{ type: 'text', text: words }];
  const failed = (name: string, why: string): object => ({ isError: true, content: text(`Tool "remote.${name}" failed: ${why}`) });
  /** Each tool: what 2025-11-25 adds to its definition, the server's answer, and the caller's. */
  const CASES: Array<[string, object, object, object]> = [
    ['task', { execution: { taskSupport: 'required' } }, { error: { code: -32601, message: 'needs a task' } }, failed('task', 'needs a task')],
    // It may not do this: MCPack asked for no task.
    ['unasked', { execution: { taskSupport: 'required' } }, { result: { task: { taskId: 't-1', status: 'working', createdAt: '2025-11-25T10:30:00Z', lastUpdatedAt: '2025-11-25T10:30:00Z', ttl: 1 } } }, failed('unasked', 'the tool returned an invalid result')],
    ['url', {}, { error: { code: -32042, message: 'needs a visit', data: { elicitations } } }, failed('url', 'needs a visit')],
    ['input', {}, { result: { content: text('amount is negative'), isError: true } }, { content: text('amount is negative'), isError: true }],
    ['pretty', { icons: [{ src: 'https://example.com/i.png', mimeType: 'image/png', sizes: ['48x48'] }] }, { result: { content: text('done') } }, { content: text('done') }],
  ];
  const TOOLS = CASES.map(([name, extra]) => tool(name, extra));
  const ANSWERS: Record<string, object> = {
    initialize: { result: { protocolVersion: '2025-11-25', capabilities: { tools: {}, tasks: { requests: { tools: { call: {} } } } }, serverInfo: { name: 's', version: '1' } } },
    'tools/list': { result: { tools: TOOLS } },
    ...Object.fromEntries(CASES.map(([name, , answer]) => [name, answer])),
  };

  it('a tool that needs a task, a URL elicitation error, an input error and icons: the same answers, the same search, the same pins', async () => {
    const upstream = await server(Object.fromEntries(Object.entries(ANSWERS).map(([name, answer]): [string, Fault] => [name, ({ response, message }) => void response.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, ...answer }))])));
    const program = await file(`
      const answers = ${JSON.stringify(ANSWERS)};
      require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
        const { id, method, params } = JSON.parse(line);
        if (id !== undefined) console.log(JSON.stringify({ jsonrpc: '2.0', id, ...answers[method === 'tools/call' ? params.name : method] }));
      });
    `);
    const seen: unknown[] = [];
    for (const from of [entry(upstream.url), { id: 'remote', transport: 'stdio', command: process.execPath, args: [program] }]) {
      const client = await connect(await start(from));
      const found = JSON.parse(textOf(await client.callTool({ name: 'search_tools', arguments: { query: 'task pretty' } }))) as { tools: unknown };
      const results: unknown[] = [];
      for (const [name] of CASES) results.push(await client.callTool({ name: `remote.${name}`, arguments: {} }));
      expect(results).toEqual(CASES.map(([, , , result]) => result));
      seen.push(found.tools);
    }
    expect(seen[0]).toEqual(seen[1]);
    expect(upstream.messages('tools/call')).toHaveLength(CASES.length);
    // A server that starts to say these things changes no pin.
    expect(manifestToolPins(TOOLS, 'remote')).toEqual(manifestToolPins(CASES.map(([name]) => tool(name)), 'remote'));
  }, 30_000);
});

// ─── HU-F1 ─────────────────────────────────────────────────────────────────────

const key = (label: string) => ({ active: { id: `${label}-1`, key: Uint8Array.from(createHash('sha256').update(label).digest()) }, retired: [] });
const KEYS = { request: key('request'), requestState: key('requestState'), content: key('content'), webhook: key('webhook'), principal: key('principal') };

describe('HU-F1: the fingerprint and the binding, for each row of §5.4', () => {
  async function started(upstream: Record<string, unknown>) {
    await start(upstream, { keys: KEYS });
    return {
      fingerprint: vi.mocked(configFingerprint).mock.results.at(-1)!.value as string,
      binding: vi.mocked(upstreamBinding).mock.results.at(-1)!.value as ReturnType<typeof upstreamBinding>,
    };
  }

  it('the URL, the headers, a credential, its scheme and the ID end holds; a path, the CA file and the idle time do not', async () => {
    const upstream = await server({ 'tools/list': listOf(tool('ok')) });
    const auth = (extra: object = {}) => ({ Authorization: { scheme: 'Bearer', file: token, ...extra } });
    const base = () => entry(upstream.url);
    /** What a hold made at one start is at a later one. */
    const later = (made: Awaited<ReturnType<typeof started>>, now: typeof made) => now.binding.compare({ tool: 'remote.ok', binding: made.binding.of(['remote.ok']) });
    const first = await started(base());
    const again = await started(base());
    expect(again.fingerprint).toBe(first.fingerprint);
    // Header names are compared without their letter case.
    const cased = await started(entry(upstream.url, { headers: { 'x-org': PLAIN }, secretHeaders: { authorization: { scheme: 'Bearer', file: token } } }));
    expect(cased.fingerprint).toBe(first.fingerprint);

    const rows: [string, Record<string, unknown>, 'changed' | 'same'][] = [
      ['the URL', { url: `${upstream.url}2` }, 'changed'],
      ["a credential's value", { secretHeaders: auth({ file: await file(`${TOKEN}-next\n`) }) }, 'changed'],
      ['a secret header added', { secretHeaders: { ...auth(), 'X-Second': { file: token } } }, 'changed'],
      ['a secret header removed', { secretHeaders: {} }, 'changed'],
      ["a secret header's name", { secretHeaders: { 'X-Auth': { scheme: 'Bearer', file: token } } }, 'changed'],
      ["a secret header's scheme", { secretHeaders: auth({ scheme: 'Token' }) }, 'changed'],
      ['no scheme', { secretHeaders: { Authorization: { file: token } } }, 'changed'],
      ['a plain header added', { headers: { 'X-Org': PLAIN, 'X-Team': 'a' } }, 'changed'],
      ['a plain header removed', { headers: {} }, 'changed'],
      ["a plain header's name", { headers: { 'X-Tenant': PLAIN } }, 'changed'],
      ["a plain header's value", { headers: { 'X-Org': 'other' } }, 'changed'],
      ["a credential file's path", { secretHeaders: auth({ file: await file(`${TOKEN}\n`) }) }, 'same'],
      ["the CA file's path", { caFile: await file(certificates.ca) }, 'same'],
      ["the CA file's content", { caFile: await file(`# a comment\n${certificates.ca}`) }, 'same'],
      ['no CA file beside the same one', { idleTimeoutMs: 300_000 }, 'same'],
      ['idleTimeoutMs', { idleTimeoutMs: 5_000 }, 'same'],
      ["the upstream's id", { id: 'other' }, 'changed'],
    ];
    for (const [name, extra, effect] of rows) {
      const next = await started(entry(upstream.url, extra));
      const unchanged = name === 'no CA file beside the same one';
      expect(next.fingerprint === first.fingerprint, `fingerprint, ${name}`).toBe(unchanged);
      expect(later(first, next), name).toBe(effect);
    }
    // A trailing line break is in the file the fingerprint digests, and not in the value the binding digests.
    const bare = await file(TOKEN);
    const before = await started(entry(upstream.url, { secretHeaders: auth({ file: bare }) }));
    writeFileSync(bare, `${TOKEN}\r\n`);
    const after = await started(entry(upstream.url, { secretHeaders: auth({ file: bare }) }));
    expect(after.fingerprint).not.toBe(before.fingerprint);
    expect(later(before, after)).toBe('same');
    for (const text of made.texts) expect(text).not.toMatch(/MARKER|https:\/\/127|BEGIN CERTIFICATE/);
  }, 60_000);

  it('the HTTP route digests headers sorted by name and the CA file under its own label (§5.4)', () => {
    const route = {
      transport: 'http' as const,
      url: 'https://example.com/mcp',
      headers: [{ name: 'X-B', value: 'b' }, { name: 'X-A', value: 'a' }],
      secretHeaders: [{ name: 'X-Two', path: '/two' }, { name: 'Authorization', path: '/one', scheme: 'Bearer' }],
      caFile: '/ca.pem',
      idleTimeoutMs: 5_000,
    };
    const one = Buffer.from('first-secret\n');
    const two = Buffer.from('second-secret\n');
    const caBytes = Buffer.from('ca-bytes');
    const options = { servers: new Map([['remote', { secretFiles: [{ name: 'X-Two', path: '/two', bytes: two }, { name: 'Authorization', path: '/one', bytes: one }], upstreamCa: caBytes }]]) };
    const assembled = {
      config: {},
      identity: { issuers: new Map(), resources: {}, authorizationServers: [] },
      toolSources: [{ upstream: 'remote', route }],
    } as unknown as Parameters<typeof fingerprintInput>[0];
    const digest = (label: string, bytes: Uint8Array) => keyedDigest(KEYS.content as never, label, bytes);
    const expected = {
      upstream: 'remote',
      transport: 'http',
      url: route.url,
      headers: [{ name: 'x-a', value: 'a' }, { name: 'x-b', value: 'b' }],
      secretHeaders: [
        { name: 'authorization', scheme: 'Bearer', file: '/one', digest: digest('mcpack-secret-file-v1', one) },
        { name: 'x-two', scheme: null, file: '/two', digest: digest('mcpack-secret-file-v1', two) },
      ],
      ca: { path: '/ca.pem', digest: digest('mcpack-upstream-ca-v1', caBytes) },
      idleTimeoutMs: 5_000,
    };
    expect(fingerprintInput(assembled, KEYS as never, options).routes).toEqual(
      digest('mcpack-fingerprint-route-v1', Buffer.from(canonicalise([expected]), 'utf8')),
    );
    const sorted = { ...route, headers: [...route.headers].reverse(), secretHeaders: [...route.secretHeaders].reverse() };
    const binding = (value: typeof route) => upstreamBinding([{ upstream: 'remote', route: value }], [], KEYS as never, options).of(['remote.ok']);
    expect(binding(sorted)).toEqual(binding(route));
  });

  it("the stdio route, a list of one, and the server's own digest inside the binding are unchanged, against stored values", () => {
    const source = {
      upstream: 'local',
      route: { command: '/usr/bin/node', args: ['server.js'], env: ['TOKEN_NAME'], cwd: '/srv' },
    };
    const options = { servers: new Map([['local', { forwardedEnv: { PATH: '/bin', TOKEN_NAME: 'v' }, secretFiles: [{ name: 'S', path: '/p', bytes: Buffer.from('secret-value\n') }] }]]) };
    const assembled = {
      config: {},
      roles: undefined,
      identity: { issuers: new Map(), resources: {}, authorizationServers: [] },
      manifest: undefined,
      policyHash: undefined,
      developer: undefined,
      rulebook: undefined,
      riskEngine: undefined,
      toolSources: [source],
    } as unknown as Parameters<typeof fingerprintInput>[0];
    const input = fingerprintInput(assembled, KEYS as never, options);
    const [routes, inner] = STDIO_GOLDEN;
    const outer = keyedDigest(KEYS.content as never, 'mcpack-upstream-binding-v1', Buffer.from(canonicalise({ v: 2, upstreams: [{ id: 'local', binding: inner }] }), 'utf8'));
    expect([input.routes, upstreamBinding([source], [], KEYS as never, options).of(['local.ok'])]).toEqual([routes, outer]);
  });
});

// ─── Enforce mode: the gate over createHttpBackend ─────────────────────────────

/**
 * The gate as `startProxy` assembles it, but without enforce mode's login test and address rule: this server has no
 * login (test/http-enforce.test.ts has those).
 */
async function enforced(url: string, extra: Record<string, unknown>, internal: Record<string, unknown>) {
  const read = readUpstreams([entry(url)]) as HttpUpstream;
  const readFiles = readHttpUpstreamFiles(read);
  const proxied = await createHttpBackend(read, readFiles, { identity: { name: 'mcpack-proxy', version: '0.0.0' }, peerMissing: PROXY_PEER_MISSING });
  cleanups.push(() => proxied.backend.close?.());
  const config = {
    roles: { agent: { tools: ['remote.pay'] }, finance: { tools: ['remote.other'] }, ops: { tools: ['remote.other'] } },
    defaultRole: 'agent',
    roleMapping: (principal: { subject: string }) => ({ 'person-b': 'finance', 'person-c': 'ops' })[principal.subject],
    ...extra,
  } as unknown as MCPackProxyConfig;
  const assembled = await startAssembled(
    assembleEnforcing(config, {
      backend: proxied.backend,
      toolDefinitions: proxied.toolDefinitions,
      listed: proxied.listed,
      serverInfo: proxied.serverInfo,
      configKeys: PROXY_CONFIG_KEYS,
      upstream: {
        id: 'remote',
        http: proxied.route,
        secrets: readFiles.secretHeaders.map(({ name, path, bytes }) => ({ name, path, bytes })),
        ...(readFiles.caBytes === undefined ? {} : { ca: readFiles.caBytes }),
      },
      ...internal,
    }),
  );
  const surface = servingSurface(assembled);
  cleanups.push(() => surface.handle.destroy());
  return { assembled, surface };
}

/** Approves as finance; the caller is stdio's static principal. */
const BOB = testPrincipal({ kind: 'verified', issuer: 'https://issuer.example', subject: 'person-b', clientId: 'person-b-app', tenant: 'local' });
const PAY_SCHEMA = { type: 'object' as const, properties: { amount: { type: 'integer' as const, minimum: 0 } }, required: ['amount'] };
const RULEBOOK = {
  version: 1,
  planApproverRole: 'finance',
  planCaps: {},
  tools: {
    'remote.pay': {
      needsPlan: false,
      effect: 'pay',
      measure: { arg: '/amount', unit: 'cents' },
      hold: { approvalThreshold: 100_000, when: [{ id: 'pay.large', arg: '/amount', op: 'gt', value: 99 }], approverRole: 'finance' },
      sideEffects: 'once',
      handlerTimeoutMs: 60_000,
      deadLetter: { role: 'ops' },
    },
  },
} as unknown as Rulebook;
const PAY = { name: 'pay', inputSchema: PAY_SCHEMA };

describe('HU-F1: a hold ends when the server changes', () => {
  it('a call held for one URL is ended at the next start with another; the journal holds no credential or URL', async () => {
    const upstream = await server({ 'tools/list': listOf(PAY) });
    const journalDir = join(mkdtempSync(join(dir, 'journal-')), 'j');
    const options = async (generation: number) => {
      const manifest = join(dir, `manifest-${files++}.json`);
      writeFileSync(
        manifest,
        JSON.stringify({ mcpackManifest: 1, deployment: { id: 'http-test', generation }, hooks: { roleMapping: '1' }, rulebook: RULEBOOK, tools: [manifestToolEntry(PAY, 'remote')] }),
        { mode: 0o600 },
      );
      return [
        { keys: KEYS, manifest: { file: manifest, hash: loadManifest(manifest).hash }, journal: { dir: journalDir, fsyncProbe: 'off', durableWaitTimeoutMs: 30_000 } },
        { journalIo: { allowTmpfsForTests: true, probe: async () => 'blocked' as const } },
      ] as const;
    };
    const first = await enforced(upstream.url, ...(await options(1)));
    const client = await connect(first.surface);
    const held = JSON.parse(textOf(await client.callTool({ name: 'remote.pay', arguments: { amount: 500 } }))) as { hold_id: string };
    expect((await first.assembled.gate.approvals.get(BOB, held.hold_id))?.status).toBe('pending');
    await client.close();
    await first.surface.handle.destroy();

    const second = await enforced(`${upstream.url}2`, ...(await options(2)));
    expect(await second.assembled.gate.approvals.get(BOB, held.hold_id)).toMatchObject({ status: 'expired', refusal: 'upstream_changed' });
    await second.surface.handle.destroy();
    expect(upstream.messages('tools/call')).toEqual([]);
    const bytes = journalBytes(journalDir);
    expect(bytes).toContain('hold.upstream_changed');
    for (const secret of [TOKEN, PLAIN, `127.0.0.1:${upstream.port}`]) expect(bytes).not.toContain(secret);
  }, 60_000);
});

// ─── HU-M1 ─────────────────────────────────────────────────────────────────────

describe('HU-M1: _meta and progress over HTTP', () => {
  const FORGED = {
    'mcpack/operation-id': 'op-forged',
    [IDEMPOTENCY_META_KEY]: 'mcpack-idk1-forged',
    [EXECUTION_META_KEY]: 'exe_forged',
    'example.com/region': 'eu-1',
    traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
    baggage: 'caller-baggage',
  };
  const sentMeta = (upstream: Awaited<ReturnType<typeof server>>): Record<string, unknown>[] =>
    upstream.messages('tools/call').map((message) => (message.params?._meta ?? {}) as Record<string, unknown>);

  it("watch: the caller's keys but MCPack's own reach the server; progress comes back by the caller's token; the result's own keys are removed", async () => {
    const upstream = await server({
      'tools/list': listOf(tool('slow')),
      slow: ({ response, message }) => {
        const { progressToken } = message.params!._meta as { progressToken: number };
        const step = (progress: number) => ({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken, progress, total: 2, message: 'MARKER-note' } });
        const result = { content: [{ type: 'text', text: 'done' }], _meta: { [EXECUTION_META_KEY]: 'exe_server', 'example.com/page': 'p' } };
        // The result goes in a later read than the progress: SDK 2.4.0 and 2.5.0 can lose progress read with it.
        response.setHeader('Content-Type', 'text/event-stream');
        response.write([step(1), step(2)].map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''));
        setTimeout(() => response.end(`data: ${json(message, result)}\n\n`), 50);
      },
    });
    const client = await connect(await start(entry(upstream.url)));
    const progress: unknown[] = [];
    const result = await client.callTool({ name: 'remote.slow', arguments: {}, _meta: { ...FORGED } }, { onprogress: (update) => void progress.push(update) });
    expect(result._meta).toEqual({ 'example.com/page': 'p' });
    await vi.waitFor(() => expect(progress).toHaveLength(2));
    expect(progress).toEqual([
      { progress: 1, total: 2 },
      { progress: 2, total: 2 },
    ]);
    const [{ progressToken, ...meta } = {}] = sentMeta(upstream);
    expect(typeof progressToken).toBe('number');
    expect(meta).toEqual({ 'example.com/region': 'eu-1', traceparent: FORGED.traceparent, baggage: 'caller-baggage' });
  });

  it("enforce: a call gets only the valid traceparent, and a run on approval only MCPack's two keys", async () => {
    const upstream = await server({ 'tools/list': listOf(PAY) });
    const { assembled, surface } = await enforced(upstream.url, { keys: KEYS, rulebook: RULEBOOK }, { store: createTestMemoryStateStore() });
    const client = await connect(surface);
    await client.callTool({ name: 'remote.pay', arguments: { amount: 5 }, _meta: { ...FORGED } });
    const held = JSON.parse(textOf(await client.callTool({ name: 'remote.pay', arguments: { amount: 500 }, _meta: { ...FORGED } }))) as { hold_id: string };
    expect(held).toMatchObject({ status: 'held' });
    const view = await assembled.gate.approvals.get(BOB, held.hold_id);
    await assembled.gate.approvals.decide(BOB, held.hold_id, { decision: 'approve', statementDigest: view!.statementDigest });
    await assembled.gate.runsIdle();
    const [live, run] = sentMeta(upstream);
    expect(live).toEqual({ traceparent: FORGED.traceparent });
    expect(Object.keys(run!).sort()).toEqual([EXECUTION_META_KEY, IDEMPOTENCY_META_KEY].sort());
    expect(run![IDEMPOTENCY_META_KEY]).toMatch(/^mcpack-idk2-/);
    expect(run![EXECUTION_META_KEY]).toMatch(/^exe_/);
  }, 30_000);
});

// ─── The credential (AC5) ──────────────────────────────────────────────────────

describe('the credential and the session ID (AC5)', () => {
  it('are in no log line, error, metric or fingerprint text', async () => {
    const written: string[] = [];
    for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => void written.push(inspect(args, { depth: 9 })));
    }
    for (const stream of [process.stdout, process.stderr]) {
      const write = stream.write.bind(stream);
      vi.spyOn(stream, 'write').mockImplementation(((chunk: string, ...rest: never[]) => {
        written.push(String(chunk));
        return write(chunk, ...rest);
      }) as typeof stream.write);
    }
    const upstream = await server({
      initialize: ({ response, answer }) => void response.setHeader('Mcp-Session-Id', SESSION).end(answer),
      'tools/list': listOf(tool('echoes'), tool('unavailable'), tool('reset')),
      echoes: ({ response, message }) => void response.end(json(message, { content: [{ type: 'text', text: `${TOKEN} ${SESSION}` }] })),
      unavailable: ({ response }) => void response.writeHead(503).end(`${TOKEN} ${SESSION}`),
    });
    const surface = await start(entry(upstream.url), { keys: KEYS });
    const client = await connect(surface);
    const results = [];
    for (const name of ['echoes', 'unavailable', 'reset']) results.push(await client.callTool({ name: `remote.${name}`, arguments: {} }));
    const metrics = surface.handle.metrics();
    await upstream.close();
    results.push(await client.callTool({ name: 'remote.reset', arguments: {} }));
    const all = inspect([written, results, metrics, made.texts], { depth: 12, maxStringLength: Infinity, maxArrayLength: Infinity });
    expect(made.texts).not.toEqual([]);
    expect(all).not.toContain(TOKEN);
    expect(all).not.toContain(SESSION);
    vi.restoreAllMocks();
  });
});
