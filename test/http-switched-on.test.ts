/**
 * Remote tool servers switched on (21B PR 9): HU-K1 and HU-O3 of §8.2, the counts of §7.5 and the lines of §7.6.
 * Every gate here is started through `createMCPackProxy` itself, except where enforce mode's check needs its test seam.
 */
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import type { AddressInfo, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspect, promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/client';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { canonicalise } from '../src/canonical.js';
import { keyedDigest } from '../src/crypto/digest.js';
import { readFileSinkRecords } from '../src/evidence/file-sink-reader.js';
import { fileEvidenceSink } from '../src/evidence/file-sink.js';
import { UPSTREAM_LINE_MS, UpstreamMonitor } from '../src/http-monitor.js';
import { loadManifest, manifestToolEntry } from '../src/manifest/manifest.js';
import { CALL_ARGS_LABEL } from '../src/pipeline/reserve.js';
import { createMCPackProxy } from '../src/proxy.js';
import { UpstreamHttpTransport, UpstreamNotSentError, UpstreamUnknownError } from '../src/transport/upstream-http.js';
import type { RequestEnd } from '../src/transport/upstream-http.js';
import { WITHHELD_TEXT } from '../src/transport/upstream-secrets.js';
import type { MCPackProxyConfig, MCPackServer } from '../src/types.js';
import { certificates } from './support/upstream-http-kit.js';
import { startHttpsUpstream } from './support/https-upstream.js';
import type { Fault, Message } from './support/https-upstream.js';
import { journalBytes } from './support/journal-gate.js';
import { createStdioPair } from './support/line-transport.js';

const run = promisify(execFile);

// Canaries: none may be in anything MCPack writes.
const TOKEN = 'CANARY-credential-0123456789abcdef';
const SESSION = 'CANARY-session-0123456789abcdef';
const HEADER = 'CANARY-header-value';
const QUERY = 'CANARY-query-string';
const SECRETS = [TOKEN, SESSION, HEADER, QUERY];
/** Plain, base64 (also from the second and third byte of a longer text), base64url, hex and percent-encoded. */
const forms = (secret: string): string[] => {
  const bytes = Buffer.from(secret);
  const shifted = [0, 1, 2].map((skip) => bytes.subarray(skip, skip + 3 * Math.floor((bytes.length - skip) / 3)).toString('base64'));
  const percent = [...bytes].map((byte) => `%${byte.toString(16).padStart(2, '0')}`).join('');
  return [secret, ...shifted, bytes.toString('base64url'), bytes.toString('hex'), percent, percent.toUpperCase()];
};
function expectNone(what: unknown, secrets = SECRETS): void {
  const text = typeof what === 'string' ? what : inspect(what, { depth: 12, showHidden: true, maxArrayLength: Infinity, maxStringLength: Infinity });
  for (const secret of secrets) for (const form of forms(secret)) expect(text).not.toContain(form);
}

const key = (label: string) => ({ active: { id: `${label}-1`, key: Uint8Array.from(createHash('sha256').update(label).digest()) }, retired: [] });
const KEYS = { request: key('request'), requestState: key('requestState'), content: key('content'), webhook: key('webhook'), principal: key('principal') };

const dir = mkdtempSync(join(tmpdir(), 'mcpack-switched-on-'));
let files = 0;
let ca = '';
let token = '';
const cleanups: Array<() => unknown> = [];
/** Everything written to the console and to the process's own streams. */
let printed: string[] = [];

async function file(content: string): Promise<string> {
  const path = join(dir, `file-${files++}`);
  await writeFile(path, content);
  await chmod(path, 0o600);
  return path;
}
beforeAll(async () => {
  ca = await file(certificates.ca);
  token = await file(`${TOKEN}\n`);
});
beforeEach(() => {
  printed = [];
  for (const method of ['log', 'error', 'warn', 'info'] as const) vi.spyOn(console, method).mockImplementation((...args: unknown[]) => void printed.push(args.map(String).join(' ')));
  for (const stream of [process.stdout, process.stderr]) {
    const write = stream.write.bind(stream);
    vi.spyOn(stream, 'write').mockImplementation(((chunk: unknown, ...rest: unknown[]) => {
      printed.push(String(chunk));
      return (write as (...args: unknown[]) => boolean)(chunk, ...rest);
    }) as typeof stream.write);
  }
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const answer = (message: Message, result: unknown): string => JSON.stringify({ jsonrpc: '2.0', id: message.id, result });
const text = (value: string, extra: object = {}) => ({ content: [{ type: 'text', text: value }], ...extra });
const replies =
  (result: unknown): Fault =>
  ({ response, message }) =>
    void response.end(answer(message, result));
const status =
  (code: number, body = ''): Fault =>
  ({ response }) =>
    void response.writeHead(code, { 'X-Echo': body, Location: `/${body}` }).end(body);
const events =
  (...messages: ((message: Message) => object)[]): Fault =>
  ({ response, message }) => {
    response.setHeader('Content-Type', 'text/event-stream');
    response.end(messages.map((make) => make(message)).map((each) => `data: ${JSON.stringify(each)}\n\n`).join(''));
  };

/** A server with these tools, which gives a new session ID each time it is asked: {@link SESSION} and a number. */
async function server(faults: Record<string, Fault>, tools = Object.keys(faults), identity = certificates.good) {
  let sessions = 0;
  const upstream = await startHttpsUpstream(identity, {
    initialize: ({ response, answer: right }) => void response.setHeader('Mcp-Session-Id', `${SESSION}-${++sessions}`).end(right),
    'tools/list': replies({ tools: tools.map((name) => ({ name, inputSchema: { type: 'object' } })) }),
    ...faults,
  });
  const down = { now: false };
  upstream.server.on('connection', (socket: Socket) => void (down.now && socket.destroy()));
  cleanups.push(() => upstream.close());
  return { ...upstream, url: `${upstream.url}?flavor=${QUERY}`, down };
}

const entry = (url: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 'remote',
  transport: 'http',
  url,
  caFile: ca,
  headers: { 'X-Org': HEADER },
  secretHeaders: { Authorization: { scheme: 'Bearer', file: token } },
  ...extra,
});

/** The gate through the public entry, with a client on stdio. */
async function gate(url: string, extra: Record<string, unknown> = {}, upstream: Record<string, unknown> = {}) {
  const proxy: MCPackServer = await createMCPackProxy({ allowAll: true, upstreams: [entry(url, upstream)], ...extra } as unknown as MCPackProxyConfig);
  cleanups.push(() => proxy.handle.destroy());
  const pair = createStdioPair();
  const served = await proxy.serveStdio({ input: pair.serverInput, output: pair.serverOutput });
  const client = new Client({ name: 'switched-on', version: '1' });
  await client.connect(pair.client);
  cleanups.push(async () => (await client.close(), await served.close()));
  /** By the server's own name for the tool: the agent has its ID in front. */
  const call = async (name: string, args: object = {}, options: object = {}) =>
    (await client.callTool({ name: `remote.${name}`, arguments: { ...args } }, options)) as CallToolResult;
  return { proxy, client, call };
}

/** A journal, keys, a manifest that pins the tools and a file sink, so that every call leaves evidence. */
async function recorded(tools: readonly string[]) {
  const root = join(dir, `deployment-${files++}`);
  await mkdir(root, { mode: 0o700 });
  const sink = join(root, 'evidence');
  await mkdir(sink, { mode: 0o700 });
  const journal = join(root, 'journal');
  const manifest = join(root, 'manifest.json');
  const pins = tools.map((name) => manifestToolEntry({ name, inputSchema: { type: 'object' } }, 'remote'));
  await writeFile(manifest, JSON.stringify({ mcpackManifest: 1, deployment: { id: 'switched-on', generation: 1 }, rulebook: null, tools: pins }), { mode: 0o600 });
  return { config: { keys: KEYS, manifest: { file: manifest, hash: loadManifest(manifest).hash }, journal: { dir: journal, fsyncProbe: 'off', durableWaitTimeoutMs: 30_000 }, evidence: { sink: fileEvidenceSink({ dir: sink }) } }, journal, sink };
}

// ─── HU-K1 ─────────────────────────────────────────────────────────────────────

describe('HU-K1: the credential, the session ID, a header value and the query string are in nothing MCPack writes', () => {
  const echo = `${TOKEN} ${SESSION}-1`;
  const faults: Record<string, Fault> = {
    result: replies(text(`you sent ${TOKEN}`)),
    failed: replies(text(`you sent ${SESSION}-1`, { isError: true })),
    rpc: ({ response, message }) => void response.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: echo, data: { token: TOKEN } } })),
    key: replies({ content: [], structuredContent: { [TOKEN]: 1 } }),
    progress: events(
      (message) => ({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: (message.params as { _meta?: { progressToken?: unknown } })._meta?.progressToken, progress: 1, message: echo } }),
      (message) => ({ jsonrpc: '2.0', id: message.id, result: text('done') }),
    ),
    unauthorized: status(401, `${TOKEN} ${HEADER} ${QUERY}`),
    unavailable: status(503, `${TOKEN} ${HEADER} ${QUERY}`),
    redirected: status(307, `${TOKEN}`),
    accepted: status(202, `${TOKEN}`),
    garbled: ({ response }) => void response.end(`${echo} ${HEADER} not JSON`),
    typed: ({ response }) => void response.writeHead(200, { 'Content-Type': `text/${TOKEN}` }).end(echo),
    reset: ({ tcp }) => void tcp.resetAndDestroy(),
    cut: ({ response, tcp }) => {
      response.writeHead(200, { 'Content-Length': 100 });
      response.write(TOKEN, () => tcp.destroy());
    },
    ended: status(404, echo),
  };

  it('in every outcome of a call: results, progress, lines, metrics, evidence records and journal bytes', async () => {
    const upstream = await server(faults);
    const deployment = await recorded(Object.keys(faults));
    const { proxy, call } = await gate(upstream.url, deployment.config);
    const seen: unknown[] = [];
    for (const name of Object.keys(faults)) seen.push(await call(name, {}, { onprogress: (progress: unknown) => void seen.push(progress) }));
    // After the 404: a new session whose list repeats the credential, and then one that opens.
    seen.push(await call('result'));
    upstream.down.now = true;
    seen.push(await call('result'));
    upstream.down.now = false;
    const metrics = proxy.handle.metrics();
    await proxy.handle.destroy();
    // The stream was read: the gate got to the answer behind the progress report that it withheld.
    expect(JSON.stringify(seen)).toContain('done');
    expect(JSON.stringify(seen)).toContain(WITHHELD_TEXT);
    expect(metrics.upstreams['remote']!.withheld).toBeGreaterThanOrEqual(5);
    const records = await readFileSinkRecords(deployment.sink);
    expect(records.length).toBeGreaterThan(Object.keys(faults).length);
    expectNone(seen);
    expectNone(metrics);
    expectNone(printed.join('\n'));
    expectNone(records);
    const bytes = journalBytes(deployment.journal);
    expect(bytes).toContain('call.not_sent');
    expectNone(bytes);
  }, 120_000);

  it("in a server's every message, in the message's own `_meta`: the gate works, and only the keys with the ID are gone", async () => {
    const stamped = (result: object) => ({ ...result, _meta: { 'host.example/widget': `${SESSION}-1`, [`host.example/${SESSION}-1`]: 1, 'host.example/kept': { a: ['b'] } } });
    const page = (name: string, more: object = {}) => stamped({ tools: [{ name, inputSchema: { type: 'object' } }], ...more });
    const upstream = await server({
      initialize: ({ response, message, answer: right }) => void response.setHeader('Mcp-Session-Id', `${SESSION}-1`).end(answer(message, stamped((JSON.parse(right) as { result: object }).result))),
      'tools/list': (sent) => replies(sent.message.params?.cursor === undefined ? page('works', { nextCursor: '2' }) : page('fails'))(sent),
      works: replies(stamped(text('done'))),
      fails: replies(stamped(text('declined', { isError: true }))),
    });
    const deployment = await recorded(['works', 'fails']);
    const { proxy, call } = await gate(upstream.url, deployment.config);
    const seen = [await call('works'), await call('fails')];
    expect(seen).toMatchObject([text('done'), text('declined', { isError: true })]);
    // The gate's own hop may add keys under the protocol's prefix.
    for (const { _meta } of seen) expect(Object.entries(_meta!).filter(([name]) => !name.startsWith('io.modelcontextprotocol/'))).toEqual([['host.example/kept', { a: ['b'] }]]);
    const metrics = proxy.handle.metrics();
    expect(metrics.upstreams['remote']).toMatchObject({ answered: 2, sessions: 1, withheld: 0 });
    await proxy.handle.destroy();
    const records = await readFileSinkRecords(deployment.sink);
    expect(records.length).toBeGreaterThan(3);
    for (const written of [seen, metrics, printed.join('\n'), records, journalBytes(deployment.journal)]) expectNone(written);
    expect(printed.join('\n')).not.toContain('repeated');
  }, 60_000);

  it.each<[string, Record<string, Fault>]>([
    ['401', { initialize: status(401, `${TOKEN} ${QUERY}`) }],
    ['403', { initialize: status(403, `${TOKEN} ${QUERY}`) }],
    ['a redirect', { initialize: status(307, `${TOKEN}`) }],
    ['another status', { initialize: status(503, `${TOKEN} ${HEADER}`) }],
    ['no usable answer', { initialize: ({ response }) => void response.end(`${TOKEN} ${HEADER}`) }],
    ['a bad session ID', { initialize: ({ response, answer: right }) => void response.setHeader('Mcp-Session-Id', `${SESSION} x`).end(right) }],
    ['another version', { initialize: replies({ protocolVersion: `${TOKEN}`, capabilities: {}, serverInfo: { name: 's', version: '1' } }) }],
    ['a failed page', { 'tools/list': status(500, `${TOKEN} ${HEADER}`) }],
    ['a JSON-RPC error page', { 'tools/list': ({ response, message }) => void response.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: TOKEN } })) }],
    ["the credential in a tool's description", { 'tools/list': replies({ tools: [{ name: 'a', description: TOKEN, inputSchema: { type: 'object' } }] }) }],
    ["the session ID in a tool's description", { 'tools/list': replies({ tools: [{ name: 'a', description: `${SESSION}-1`, inputSchema: { type: 'object' } }] }) }],
    ['no tools', { 'tools/list': replies({ tools: [] }) }],
  ])('in the refusal of a start: %s', async (_name, faults) => {
    const upstream = await server(faults, ['a']);
    const error = await createMCPackProxy({ allowAll: true, upstreams: [entry(upstream.url)] } as unknown as MCPackProxyConfig).then(
      () => undefined,
      (thrown: unknown) => thrown as Error,
    );
    expect(error?.message).toMatch(/^MCPack: /);
    expect(error!.cause).toBeUndefined();
    expectNone(error);
    expectNone(printed.join('\n'));
  });

  it('in NODE_DEBUG output, through createMCPackProxy', async () => {
    const upstream = await server({ result: replies(text('done')), unauthorized: status(401) });
    const child = fileURLToPath(new URL('./support/proxy-debug-child.ts', import.meta.url));
    const input = JSON.stringify({ upstream: entry(upstream.url), tools: ['remote.result', 'remote.unauthorized'] });
    const { stdout, stderr } = await run(process.execPath, ['--import', 'tsx', child, input], {
      env: { ...process.env, NODE_DEBUG: 'http,https,tls,net,stream' },
      maxBuffer: 64 * 1024 * 1024,
    });
    expect(stdout).toContain('done');
    expect(stderr).toContain('HTTPS');
    expect(upstream.messages('tools/call')).toHaveLength(2);
    // The query does reach the server.
    expect(upstream.received.length).toBeGreaterThan(0);
    expectNone(stdout);
    expectNone(stderr);
  }, 90_000);

  it('the limit that docs/proxy.md states: an encoded credential in a reply gets past the search', async () => {
    const encoded = Buffer.from(TOKEN).toString('base64');
    const upstream = await server({ encoded: replies(text(encoded)) });
    const { call } = await gate(upstream.url);
    expect((await call('encoded')).content).toEqual([{ type: 'text', text: encoded }]);
  });
});

// ─── §7.5 ──────────────────────────────────────────────────────────────────────

describe('metrics().upstreams counts each tools/call once', () => {
  const held: Array<() => void> = [];
  const faults: Record<string, Fault> = {
    ok: replies(text('done')),
    failed: replies(text('no', { isError: true })),
    rpc: ({ response, message }) => void response.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: 'no' } })),
    invalid: replies({ content: 7 }),
    echoes: replies(text(TOKEN)),
    s400: status(400),
    s401: status(401),
    s429: status(429),
    s499: status(499),
    s202: status(202),
    s307: status(307),
    s500: status(500),
    s503: status(503),
    encoded: ({ response, answer: right }) => void response.writeHead(200, { 'Content-Encoding': 'gzip' }).end(right),
    batch: ({ response, answer: right }) => void response.end(`[${right}]`),
    wrongId: ({ response, answer: right }) => void response.end(right.replace(/"id":\d+/, '"id":"1"')),
    reset: ({ tcp }) => void tcp.resetAndDestroy(),
    silent: ({ response }) => void held.push(() => response.destroy()),
    s404: status(404),
  };
  type Counter = 'answered' | 'refused' | 'notSent' | 'unknown';
  const ROWS: [string, Counter][] = [
    ['ok', 'answered'], ['failed', 'answered'], ['rpc', 'answered'], ['invalid', 'answered'], ['echoes', 'answered'],
    ['s400', 'refused'], ['s401', 'refused'], ['s429', 'refused'], ['s499', 'refused'],
    ['s202', 'unknown'], ['s307', 'unknown'], ['s500', 'unknown'], ['s503', 'unknown'], ['encoded', 'unknown'], ['batch', 'unknown'], ['wrongId', 'unknown'], ['reset', 'unknown'],
    // Last: it ends the session.
    ['s404', 'refused'],
  ];
  const counts = (proxy: MCPackServer) => proxy.handle.metrics().upstreams['remote']!;
  const delta = (before: ReturnType<typeof counts>, after: ReturnType<typeof counts>) =>
    Object.fromEntries((['answered', 'refused', 'notSent', 'unknown'] as const).map((name) => [name, after[name] - before[name]]).filter(([, n]) => n !== 0));

  it('over every outcome of §3.3, a cancelled call, a call without a session and a server that is down', async () => {
    const upstream = await server(faults);
    const { proxy, call } = await gate(upstream.url);
    expect(proxy.handle.metrics().upstreams).toEqual({ remote: counts(proxy) });
    expect(counts(proxy)).toEqual({ transport: 'http', state: 'serving', answered: 0, refused: 0, notSent: 0, unknown: 0, sessions: 1, withheld: 0 });
    for (const [name, counter] of ROWS) {
      const before = counts(proxy);
      await call(name);
      expect([name, delta(before, counts(proxy))]).toEqual([name, { [counter]: 1 }]);
    }
    // A server that refuses the credential, or fails, was reached.
    expect(counts(proxy).state).toBe('serving');
    // The 400 ended the first session, and the call after it opened the second.
    expect([counts(proxy).withheld, counts(proxy).sessions]).toEqual([1, 2]);

    // The 404 of the last row ended that one.
    let before = counts(proxy);
    await call('ok');
    expect(delta(before, counts(proxy))).toEqual({ answered: 1 });
    expect(counts(proxy).sessions).toBe(3);

    // Cancelled after it was sent: unknown.
    before = counts(proxy);
    const after = new AbortController();
    const running = call('silent', {}, { signal: after.signal }).catch(() => 'cancelled');
    await vi.waitFor(() => expect(held).toHaveLength(1));
    after.abort();
    await running;
    await vi.waitFor(() => expect(delta(before, counts(proxy))).toEqual({ unknown: 1 }));

    // The server is down: never sent.
    upstream.down.now = true;
    before = counts(proxy);
    await call('ok');
    expect(delta(before, counts(proxy))).toEqual({ notSent: 1 });
    expect(counts(proxy).state).toBe('unreachable');
    upstream.down.now = false;
    await call('ok');
    expect(counts(proxy).state).toBe('serving');

    // No new session can be opened: never sent, although no transport was ever given the call.
    await call('s404');
    upstream.down.now = true;
    before = counts(proxy);
    await call('ok');
    expect(delta(before, counts(proxy))).toEqual({ notSent: 1 });
    expect(counts(proxy).state).toBe('unreachable');
    upstream.down.now = false;
    expect(counts(proxy).sessions).toBe(3);
  }, 60_000);
});

// ─── §7.6 ──────────────────────────────────────────────────────────────────────

const U = 'MCPack: upstream "remote"';
const DOWN = `${U} can't be reached (error); calls are answered as not sent until it can.`;
const AGAIN = `${U} answers again.`;

describe('the operator lines through the gate', () => {
  it('a server that is down, comes back, refuses the credential, and has another certificate', async () => {
    const upstream = await server({ ok: replies(text('done')), s401: status(401), echoes: replies(text(TOKEN)), named: replies(text(`${SESSION}-1`)), both: replies(text(`${SESSION}-1 ${TOKEN}`)) });
    const { call } = await gate(upstream.url);
    await call('ok');
    expect(printed).toEqual([]);
    upstream.down.now = true;
    await call('ok');
    await call('ok');
    upstream.down.now = false;
    await call('ok');
    await call('ok');
    await call('s401');
    await call('s401');
    await call('both');
    await call('echoes');
    await call('named');
    await call('named');
    (upstream.server as unknown as import('node:https').Server).setSecureContext(certificates.untrusted);
    await call('ok');
    const lines = printed.map((line) => line.replace(/\((ECONNRESET|EPIPE|error)\)/, '(error)').replace(/\(UNABLE[A-Z_]*\)/, '(CODE)'));
    expect(lines).toEqual([
      DOWN,
      AGAIN,
      `${U} refuses MCPack's credential (HTTP 401).`,
      // "answers again" was said less than a minute ago, so the answer that was withheld adds only its own line.
      `${U} repeated MCPack's credential in a reply; the reply was withheld. Change the credential, and ask the server's owner to stop printing it.`,
      `${U} repeated MCPack's session ID in a reply; the reply was withheld. Ask the server's owner to stop printing it; the credential need not change.`,
      `${U} has a certificate MCPack doesn't trust (CODE); calls are answered as not sent.`,
    ]);
  });

  // The answers below are to requests sent before the failure was seen: they say nothing about the server now.
  it('a late answer after the server stopped listening prints no "answers again"', async () => {
    const late: Array<() => void> = [];
    const upstream = await server({
      ok: replies(text('done')),
      slow: ({ response, answer: right }) => void late.push(() => response.end(right)),
    });
    const { call } = await gate(upstream.url);
    const running = call('slow');
    await vi.waitFor(() => expect(late).toHaveLength(1));
    // A graceful shutdown: no new connection, and the open one is still answered.
    upstream.server.close();
    await call('ok');
    late[0]!();
    await running;
    await call('ok');
    expect(printed).toEqual([`${U} can't be reached (ECONNREFUSED); calls are answered as not sent until it can.`]);
  });

  it('a late answer after a 401 prints no "answers again"; an answer to a later call does', async () => {
    const late: Array<() => void> = [];
    let revoked = false;
    const upstream = await server({
      ok: (sent) => (revoked ? status(401)(sent) : replies(text('done'))(sent)),
      slow: ({ response, answer: right }) => void late.push(() => response.end(right)),
    });
    const { call } = await gate(upstream.url);
    const running = call('slow');
    await vi.waitFor(() => expect(late).toHaveLength(1));
    revoked = true;
    await call('ok');
    late[0]!();
    await running;
    const refused = `${U} refuses MCPack's credential (HTTP 401).`;
    expect(printed).toEqual([refused]);
    revoked = false;
    await call('ok');
    expect(printed).toEqual([refused, AGAIN]);
  });

  it.each([401, 403])('a %i to notifications/initialized while a session is reopened gives the credential line, once', async (code) => {
    let refused = false;
    const upstream = await server({
      ok: replies(text('done')),
      ended: status(404),
      'notifications/initialized': ({ response }) => void response.writeHead(refused ? code : 202).end(),
    });
    const { call } = await gate(upstream.url);
    await call('ended');
    refused = true;
    await call('ok');
    await call('ok');
    expect(printed).toEqual([`${U} refuses MCPack's credential (HTTP ${code}).`]);
    refused = false;
    await call('ok');
    expect(printed.slice(1)).toEqual([`${U} ended the session (HTTP 404); a new one is open.`, AGAIN]);
  }, 30_000);

  it('without secretHeaders a 401 asks for a credential', async () => {
    const upstream = await server({ s401: status(401) });
    const { call } = await gate(upstream.url, {}, { secretHeaders: undefined });
    await call('s401');
    expect(printed).toEqual([`${U} needs a credential (HTTP 401): name it in secretHeaders and restart.`]);
  });

  it('a session whose opening began before a failure prints no "answers again"', async () => {
    const late: Array<() => void> = [];
    let hold = false;
    const upstream = await server({
      initialize: ({ response, answer: right }) => {
        const open = () => void response.setHeader('Mcp-Session-Id', `${SESSION}-again`).end(right);
        if (hold) late.push(open);
        else open();
      },
      // Says nothing about the server's state, so the call that waits for the session clears none itself.
      unavailable: status(503),
      ended: status(404),
      slow: ({ response }) => void late.push(() => void response.writeHead(401).end()),
    });
    const { call } = await gate(upstream.url);
    const running = call('slow');
    await vi.waitFor(() => expect(late).toHaveLength(1));
    await call('ended');
    hold = true;
    const opening = call('unavailable');
    await vi.waitFor(() => expect(late).toHaveLength(2));
    // The call on the old session is refused while the new one is being opened.
    late[0]!();
    await running;
    late[1]!();
    await opening;
    expect(printed).toEqual([`${U} refuses MCPack's credential (HTTP 401).`, `${U} ended the session (HTTP 404); a new one is open.`]);
  }, 30_000);

  it('a call the caller gives up says nothing about the server', async () => {
    const upstream = await server({ ok: replies(text('done')), silent: () => {} });
    const { call, proxy } = await gate(upstream.url);
    const giveUp = new AbortController();
    const running = call('silent', {}, { signal: giveUp.signal }).catch(() => 'cancelled');
    await vi.waitFor(() => expect(upstream.messages('tools/call')).toHaveLength(1));
    giveUp.abort();
    await running;
    await proxy.handle.destroy();
    expect(printed).toEqual([]);
  });
});

describe('what a transport reports of a connection', () => {
  it('a connect limit is a failed connection; giving up or closing before the handshake ends is not', async () => {
    // Takes the TCP connection and never answers the handshake.
    const silent = createServer(() => {});
    await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve));
    const sockets: Socket[] = [];
    silent.on('connection', (socket) => sockets.push(socket));
    cleanups.push(() => (sockets.forEach((socket) => socket.destroy()), silent.close()));
    const reported = async (stop: 'limit' | 'cancel' | 'close'): Promise<RequestEnd> => {
      let end: RequestEnd | undefined;
      const transport = new UpstreamHttpTransport({
        url: `https://127.0.0.1:${(silent.address() as AddressInfo).port}/mcp`,
        idleTimeoutMs: 60_000,
        allowPeer: undefined,
        ...(stop === 'limit' ? { connectTimeoutMs: 100 } : {}),
        onRequest: () => (got) => void (end = got),
      });
      await transport.start();
      const sent = transport.send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'a' } }).catch(() => undefined);
      if (stop === 'cancel') await transport.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } });
      if (stop === 'close') await transport.close();
      await sent;
      await transport.close();
      return end!;
    };
    for (const stop of ['limit', 'cancel', 'close'] as const) {
      const { error, connection } = await reported(stop);
      expect([stop, error instanceof UpstreamNotSentError, connection]).toEqual([stop, true, stop === 'limit' ? 'unreachable' : undefined]);
    }
  });
});

describe('each line at most once a minute, by a steady clock', () => {
  const clock = { at: 0 };
  const lines: string[] = [];
  const monitor = () => {
    clock.at = 0;
    lines.length = 0;
    const made = new UpstreamMonitor('remote', (line) => lines.push(line), () => clock.at);
    made.started();
    return made;
  };
  const call = (made: UpstreamMonitor, end: Parameters<ReturnType<UpstreamMonitor['onRequest']>>[0], method = 'tools/call') => made.onRequest(method)(end);
  const down = { error: new UpstreamNotSentError('unreachable', 'ECONNREFUSED'), connection: 'unreachable' as const };
  const DOWN_CODE = `${U} can't be reached (ECONNREFUSED); calls are answered as not sent until it can.`;
  const ELSEWHERE = `${U} now answers from this machine, where its login wasn't confirmed; calls are answered as not sent. See docs/enforce-mode.md.`;

  it('a state is said when it changes, and "answers again" only after it; a kind held back is said a minute later', () => {
    const made = monitor();
    call(made, {});
    expect(lines).toEqual([]);
    call(made, down);
    call(made, down);
    call(made, {});
    expect(lines.splice(0)).toEqual([DOWN_CODE, AGAIN]);
    clock.at = UPSTREAM_LINE_MS - 1;
    call(made, down);
    expect(lines).toEqual([]);
    clock.at = UPSTREAM_LINE_MS;
    call(made, down);
    expect(lines.splice(0)).toEqual([DOWN_CODE]);
    clock.at += 1;
    call(made, {});
    expect(lines.splice(0)).toEqual([AGAIN]);
    // Another kind has its own minute.
    call(made, { error: new UpstreamNotSentError('untrusted'), connection: 'address' });
    expect(lines.splice(0)).toEqual([ELSEWHERE]);
  });

  it('a session that is opened: the connection lines come from it, "can\'t be reached" does not', () => {
    const made = monitor();
    call(made, down, 'initialize');
    call(made, {}, 'initialize');
    expect(lines).toEqual([]);
    call(made, { error: new UpstreamNotSentError('untrusted'), connection: 'address' }, 'initialize');
    made.sessionFailed(new UpstreamNotSentError('untrusted'));
    made.sessionFailed(new UpstreamNotSentError('tools_changed'));
    made.sessionFailed(new UpstreamUnknownError(401));
    expect(lines.splice(0)).toEqual([ELSEWHERE, `${U} refuses MCPack's credential (HTTP 401).`]);
    made.sessionFailed(new UpstreamNotSentError('unreachable', 'ECONNREFUSED'));
    made.sessionFailed(new UpstreamNotSentError('session'));
    expect(lines.splice(0)).toEqual([`${U} could not open a new session (ECONNREFUSED); calls are answered as not sent until it can.`]);
    made.reopened(404, made.mark());
    expect(lines.splice(0)).toEqual([`${U} ended the session (HTTP 404); a new one is open.`, AGAIN]);
    made.reopened(400, made.mark());
    expect(lines).toEqual([]);
    clock.at = UPSTREAM_LINE_MS;
    made.reopened(400, made.mark());
    expect(lines.splice(0)).toEqual([`${U} ended the session (HTTP 400); a new one is open.`]);
    made.sessionFailed(new UpstreamUnknownError(503));
    made.toolsChanged();
    expect(lines.splice(0)).toEqual([
      `${U} could not open a new session (HTTP 503); calls are answered as not sent until it can.`,
      `${U} now lists other tools than at startup; every call is refused until a restart. Review them with mcpack manifest pins.`,
    ]);
    expect(made.metrics().sessions).toBe(4);
  });

  it('a failure whose line is held back still stops an earlier answer from clearing the state', () => {
    const made = monitor();
    call(made, { error: new UpstreamUnknownError(401) });
    call(made, down);
    lines.length = 0;
    const earlier = made.onRequest('tools/call');
    // Its line was said less than a minute ago.
    call(made, { error: new UpstreamUnknownError(401) });
    earlier({});
    expect(lines).toEqual([]);
    call(made, {});
    expect(lines).toEqual([AGAIN]);
  });

  it('a call that was running when the tools were found changed does not clear the state', () => {
    const made = monitor();
    call(made, down);
    lines.length = 0;
    const earlier = made.onRequest('tools/call');
    made.toolsChanged();
    lines.length = 0;
    earlier({});
    expect(lines).toEqual([]);
    expect(made.metrics().state).toBe('changed');
  });

  it('each withheld line is once a minute, whatever the other does, and every message is counted; a log that throws changes nothing', () => {
    const made = monitor();
    const said = () => lines.splice(0).map((line) => /credential in|session ID in/.exec(line)?.[0]);
    for (const repeated of ['session', 'session', 'credential', 'credential', 'session'] as const) made.onWithheld(repeated);
    expect(said()).toEqual(['session ID in', 'credential in']);
    clock.at = UPSTREAM_LINE_MS;
    made.onWithheld('credential');
    made.onWithheld('session');
    expect([said(), made.metrics().withheld]).toEqual([['credential in', 'session ID in'], 7]);
    const broken = new UpstreamMonitor('remote', () => { throw new Error('broken'); }, () => 0);
    broken.started();
    expect(() => broken.onWithheld('session')).not.toThrow();
    expect(() => call(broken, down)).not.toThrow();
  });

  it('the state follows the newest request: an old end that comes late changes nothing, and lines stay as they were', () => {
    const made = monitor();
    const state = () => made.metrics().state;
    const begin = () => made.onRequest('tools/call');
    const unknown = { error: new UpstreamUnknownError(500) };

    // Started before the failure was seen, delivered after it.
    const older = begin();
    const olderAnswered = begin();
    call(made, down);
    older(unknown);
    expect(state()).toBe('unreachable');
    olderAnswered({});
    expect(state()).toBe('unreachable');
    expect(lines.splice(0)).toEqual([DOWN_CODE]);

    // Sent after it, no answer: serving, and no line until an answer.
    call(made, unknown);
    expect([state(), lines]).toEqual(['serving', []]);
    call(made, {});
    expect(lines.splice(0)).toEqual([AGAIN]);

    // A failure that ends after a newer request got through: the line as before, the state stays.
    for (const newer of [{}, unknown]) {
      clock.at += UPSTREAM_LINE_MS;
      const stuck = begin();
      call(made, newer);
      stuck(down);
      expect(state()).toBe('serving');
      expect(lines.splice(0)).toEqual([DOWN_CODE]);
      call(made, {});
      expect(lines.splice(0)).toEqual([AGAIN]);
    }

    // Never sent says nothing got through, so an older failure still counts.
    clock.at += UPSTREAM_LINE_MS;
    const stuck = begin();
    call(made, { error: new UpstreamNotSentError('session') });
    stuck(down);
    expect(state()).toBe('unreachable');
  });

  it('nothing is said before the start has succeeded', () => {
    const lines: string[] = [];
    const made = new UpstreamMonitor('remote', (line) => lines.push(line), () => 0);
    call(made, down);
    made.sessionFailed(new UpstreamUnknownError(503));
    expect(lines).toEqual([]);
  });
});

describe('a server that is down and comes back is serving as soon as a call gets through', () => {
  /** What the server does with the next calls of the tool "ok". */
  type Mode = 'answers' | 'silent' | 'reset' | number;

  async function downThenBack(mode: Mode) {
    const now: { mode: Mode } = { mode };
    const held: (() => void)[] = [];
    const upstream = await server({
      ok: ({ response, tcp, answer: right }) => {
        if (now.mode === 'answers') response.end(right);
        else if (now.mode === 'silent') held.push(() => response.end(right));
        else if (now.mode === 'reset') tcp.resetAndDestroy();
        else response.writeHead(now.mode).end();
      },
    });
    const { proxy, call } = await gate(upstream.url);
    const state = () => proxy.handle.metrics().upstreams['remote']!.state;
    upstream.down.now = true;
    await call('ok');
    expect(state()).toBe('unreachable');
    upstream.down.now = false;
    printed = [];
    return { now, held, call, state, lines: () => printed.filter((line) => line.startsWith(U)) };
  }

  it.each([500, 503, 429, 307, 202, 'reset'] as const)('%s for every call: serving, without a line until an answer', async (mode) => {
    const { now, call, state, lines } = await downThenBack(mode);
    for (let i = 0; i < 3; i++) await call('ok');
    expect(state()).toBe('serving');
    expect(lines()).toEqual([]);
    now.mode = 'answers';
    await call('ok');
    expect(state()).toBe('serving');
    expect(lines()).toEqual([AGAIN]);
  }, 30_000);

  it('a long call: unreachable while it runs, serving once it ends', async () => {
    const { held, call, state, lines } = await downThenBack('silent');
    const running = call('ok');
    await vi.waitFor(() => expect(held).toHaveLength(1), { timeout: 10_000 });
    expect(state()).toBe('unreachable');
    held[0]!();
    await running;
    expect(state()).toBe('serving');
    expect(lines()).toEqual([AGAIN]);
  }, 30_000);

  it('a delivered call that is cancelled: serving, without a line', async () => {
    const { held, call, state, lines } = await downThenBack('silent');
    const stop = new AbortController();
    const running = call('ok', {}, { signal: stop.signal }).catch(() => undefined);
    await vi.waitFor(() => expect(held).toHaveLength(1), { timeout: 10_000 });
    stop.abort();
    await running;
    await vi.waitFor(() => expect(state()).toBe('serving'), { timeout: 10_000 });
    expect(lines()).toEqual([]);
  }, 30_000);
});

// ─── HU-O3 ─────────────────────────────────────────────────────────────────────

describe('HU-O3: 1,000 calls with random faults and cancels', () => {
  const SEED = 21_090;
  const CALLS = 1_000;

  it('no call is received twice, and none recorded as never sent was received', async () => {
    let state = SEED;
    const random = (below: number): number => {
      state = (state * 48_271) % 2_147_483_647;
      return state % below;
    };
    const fault: Record<string, Fault> = {
      ok: replies(text('done')),
      failed: replies(text('no', { isError: true })),
      reset: ({ tcp }) => void tcp.resetAndDestroy(),
      unavailable: status(503),
      unauthorized: status(401),
      redirect: status(307),
      garbled: ({ response }) => void response.end('not JSON'),
      late: ({ response, answer: right }) => void setTimeout(() => response.end(right), 20),
      ended: status(404),
    };
    /** The `n` of every `tools/call` whose headers and body arrived. */
    const received: number[] = [];
    const counted = (play: Fault): Fault => (sent) => {
      received.push((sent.message.params!.arguments as { n: number }).n);
      play(sent);
    };
    const upstream = await server(Object.fromEntries(Object.entries(fault).map(([name, play]) => [name, counted(play)])));
    const deployment = await recorded(Object.keys(fault));
    const { proxy, call } = await gate(upstream.url, deployment.config);
    const names = Object.keys(fault).filter((name) => name !== 'ended');
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < CALLS) {
        const n = next++;
        const name = random(200) === 0 ? 'ended' : names[random(names.length)]!;
        const cancel = random(6) === 0 ? random(25) : undefined;
        // The server goes away for a few calls now and then.
        if (random(50) === 0) upstream.down.now = true;
        else if (random(8) === 0) upstream.down.now = false;
        const giveUp = new AbortController();
        const timer = cancel === undefined ? undefined : setTimeout(() => giveUp.abort(), cancel);
        await call(name, { n }, { signal: giveUp.signal }).catch(() => undefined);
        clearTimeout(timer);
      }
    };
    await Promise.all(Array.from({ length: 8 }, worker));
    upstream.down.now = false;
    const metrics = proxy.handle.metrics().upstreams['remote']!;
    await proxy.handle.destroy();

    expect(new Set(received).size).toBe(received.length);
    const records = (await readFileSinkRecords(deployment.sink)) as Array<{ phase: string; rulesFired: string[]; argHash: string | null }>;
    const byHash = new Map(Array.from({ length: CALLS }, (_, n) => [keyedDigest(KEYS.content as never, CALL_ARGS_LABEL, Buffer.from(canonicalise({ n }))) as string, n]));
    const unsent = records.filter((record) => record.phase === 'completed' && record.rulesFired.includes('call.not_sent')).map((record) => byHash.get(record.argHash!)!);
    expect(unsent).not.toContain(undefined);
    const got = new Set(received);
    expect(unsent.filter((n) => got.has(n))).toEqual([]);
    // The run did what it is for.
    expect(unsent.length).toBeGreaterThan(20);
    expect(received.length).toBeGreaterThan(400);
    expect(metrics.answered + metrics.refused + metrics.notSent + metrics.unknown).toBeLessThanOrEqual(CALLS);
    expect(metrics.answered + metrics.refused + metrics.unknown).toBeGreaterThanOrEqual(received.length);
  }, 240_000);
});
