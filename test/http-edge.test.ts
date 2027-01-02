import { describe, it, expect, afterEach, vi } from 'vitest';
import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
import type { IncomingHttpHeaders, Server as HttpServer, ServerResponse } from 'node:http';
import { connect } from 'node:net';
import type { AddressInfo } from 'node:net';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { OAuthError, OAuthErrorCode, Server } from '@modelcontextprotocol/server';
import type { AuthInfo, McpRequestContext, ServerContext } from '@modelcontextprotocol/server';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { Client as Sdk1Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { Principal } from '../src/contracts.js';
import { PRINCIPAL_KEY, REDACTED_TOKEN, principalFromAuthInfo, tokenFreeAuthInfo } from '../src/transport/auth-info.js';
import { createHttpEdge, createHttpServer } from '../src/transport/http-edge.js';
import type {
  EdgeNodeRequest,
  HttpEdge,
  HttpEdgeOptions,
  HttpServerOptions,
  NodeAdapterModule,
} from '../src/transport/http-edge.js';
import {
  BATCH_REFUSED_BODY,
  DEFAULT_MAX_MESSAGE_BYTES,
  FORBIDDEN_BODY,
  PARSE_ERROR_BODY,
  TOO_LARGE_BODY,
} from '../src/transport/ingress.js';
import type { IngressScan } from '../src/transport/ingress.js';
import { deepContains, expectNoCanary, newCanary } from './support/canary.js';
import {
  BATCH_ANSWER,
  DECISION_ID,
  EMPTY_ANSWER,
  FORBIDDEN_ANSWER,
  HOOK_MARK,
  PARSE_ERROR_ANSWER,
  TOO_LARGE_ANSWER as SIGNED_TOO_LARGE,
  UNREADABLE_ANSWER,
  decisionIdOf,
  notJsonRpcAnswer,
  refusedCases,
  scanRefusal,
} from './support/ingress-answers.js';

// SDK 1.0.0 (CI's SDK floor job) has no Streamable HTTP client; later 1.x versions do.
const sdk1Http = await import('@modelcontextprotocol/sdk/client/streamableHttp.js').catch(() => undefined);

// readLimitedBody stays the real reader; the wrapper only counts calls, so a test can
// show that a request was refused without its body ever being read. (Not vi.fn: a mock
// records each settled result, which would keep the body buffer alive.)
const reader = vi.hoisted(() => ({ calls: 0 }));
vi.mock(import('../src/transport/ingress.js'), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    readLimitedBody: (...args: Parameters<typeof actual.readLimitedBody>) => {
      reader.calls++;
      return actual.readLimitedBody(...args);
    },
  };
});

// ─── Test Helpers ──────────────────────────────────────────────────────────────

const cleanups: Array<() => Promise<unknown> | unknown> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});

const ISSUER = 'https://issuer.test.invalid';
const RESOURCE = 'http://127.0.0.1/mcp';
const METADATA_URL = 'http://127.0.0.1/.well-known/oauth-protected-resource/mcp';
const CHALLENGE_HEADER = `Bearer error="invalid_token", error_description="The access token is invalid.", resource_metadata="${METADATA_URL}"`;
const CHALLENGE_BODY = '{"error":"invalid_token","error_description":"The access token is invalid."}';
const NOT_FOUND_BODY = '{"jsonrpc":"2.0","id":null,"error":{"code":-32000,"message":"Not found"}}';
const METHOD_NOT_ALLOWED_BODY = '{"jsonrpc":"2.0","id":null,"error":{"code":-32000,"message":"Method not allowed"}}';
const UNSUPPORTED_MEDIA_TYPE_BODY =
  '{"jsonrpc":"2.0","id":null,"error":{"code":-32000,"message":"Unsupported Media Type: Content-Type must be application/json"}}';
const INTERNAL_ERROR_BODY = '{"jsonrpc":"2.0","id":null,"error":{"code":-32603,"message":"Internal error"}}';
const MISSING_PEER =
  'MCPack: HTTP serving requires the optional peer dependency @modelcontextprotocol/node. Install it with: npm install @modelcontextprotocol/node';

function makePrincipal(subject: string, extra: Partial<Principal> = {}): Principal {
  return Object.freeze({
    kind: 'verified' as const,
    issuer: ISSUER,
    subject,
    clientId: `client:${subject}`,
    tenant: 'ns',
    delegation: Object.freeze([]),
    scopes: Object.freeze(['mcp', 'tools']),
    quotaKey: JSON.stringify([ISSUER, 'ns', subject, `client:${subject}`]),
    userKey: JSON.stringify([ISSUER, subject]),
    tokenExpiresAt: 4_000_000_000,
    ...extra,
  });
}

const ALICE = makePrincipal('user:alice');

/** A legacy-era `tools/call` the stateless fallback answers without a handshake. */
const CALL_BODY = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'whoami', arguments: {} } });

const DEFAULT_HEADERS: Record<string, string> = {
  'content-type': 'application/json',
  accept: 'application/json, text/event-stream',
  authorization: 'Bearer good',
};

/**
 * Node's client sends `Connection: close` without an agent, and the server echoes it.
 * Asking for keep-alive makes a `Connection: close` in the answer the edge's own choice.
 */
const KEEP_ALIVE = { connection: 'keep-alive' };

type Authenticate = (endpoint: 'mcp', authorization: string | undefined) => Promise<Principal>;

/** What the `whoami` tool reports about its own handler context. */
interface WhoAmI {
  era: string;
  authorization: string | null;
  token: string | null;
  subject: string | null;
}

interface Harness {
  edge: HttpEdge;
  server: HttpServer;
  port: number;
  url: string;
  factoryCalls: McpRequestContext[];
  handlerContexts: ServerContext[];
  authenticate: ReturnType<typeof vi.fn<Authenticate>>;
  /** Requests the edge handed to the SDK's Node adapter (only with `spy: true`). */
  edgeRequests: EdgeNodeRequest[];
  /** How many times anything iterated a handed-off request's stream (only with `spy: true`). */
  streamReads: { count: number };
}

/** A factory whose low-level `Server` lists `whoami` and reports what its handler context saw. */
function whoamiFactory(factoryCalls: McpRequestContext[], handlerContexts: ServerContext[]) {
  return (ctx: McpRequestContext): Server => {
    factoryCalls.push(ctx);
    const server = new Server({ name: 'whoami-server', version: '1.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler('tools/list', async () => ({
      tools: [{ name: 'whoami', description: 'Reports the caller', inputSchema: { type: 'object' as const, properties: {} } }],
    }));
    server.setRequestHandler('tools/call', async (_request, handlerCtx) => {
      handlerContexts.push(handlerCtx);
      const seen: WhoAmI = {
        era: ctx.era,
        authorization: handlerCtx.http?.req?.headers.get('authorization') ?? null,
        token: handlerCtx.http?.authInfo?.token ?? null,
        subject: principalFromAuthInfo(handlerCtx.http?.authInfo)?.subject ?? null,
      };
      return { content: [{ type: 'text' as const, text: JSON.stringify(seen) }] };
    });
    return server;
  };
}

/** Wraps the real Node adapter so a test sees every hand-off and counts stream reads. */
function spyingImporter(edgeRequests: EdgeNodeRequest[], streamReads: { count: number }): () => Promise<NodeAdapterModule> {
  return async () => {
    const real = await import('@modelcontextprotocol/node');
    return {
      toNodeHandler(handler, options) {
        const node = real.toNodeHandler(handler, options);
        return (req, res, parsedBody) => {
          edgeRequests.push(req);
          const original = req[Symbol.asyncIterator];
          req[Symbol.asyncIterator] = function (this: EdgeNodeRequest) {
            streamReads.count++;
            return original.call(this);
          };
          return node(req, res, parsedBody);
        };
      },
    };
  };
}

/** Starts a real edge on 127.0.0.1:0 with a stub factory and a stub `authenticate`. */
async function startEdge(
  options: Partial<HttpEdgeOptions> = {},
  extra: { spy?: boolean; server?: HttpServerOptions } = {},
): Promise<Harness> {
  const factoryCalls: McpRequestContext[] = [];
  const handlerContexts: ServerContext[] = [];
  const edgeRequests: EdgeNodeRequest[] = [];
  const streamReads = { count: 0 };
  const authenticate = vi.fn<Authenticate>(async (_endpoint, authorization) => {
    if (authorization === 'Bearer good') return ALICE;
    throw new Error('token refused');
  });
  const edge = await createHttpEdge({
    factory: whoamiFactory(factoryCalls, handlerContexts),
    authenticate,
    resourceUrl: RESOURCE,
    authorizationServers: [ISSUER],
    ...(extra.spy === true ? { importNode: spyingImporter(edgeRequests, streamReads) } : {}),
    ...options,
  });
  const server = createHttpServer(edge, extra.server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  cleanups.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await edge.close();
  });
  return {
    edge,
    server,
    port,
    url: `http://127.0.0.1:${port}/mcp`,
    factoryCalls,
    handlerContexts,
    authenticate,
    edgeRequests,
    streamReads,
  };
}

interface Reply {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

/** One request on its own connection. A header set to `undefined` is left out. */
function send(
  port: number,
  opts: { method?: string; path?: string; headers?: Record<string, string | undefined>; body?: string | Buffer } = {},
): Promise<Reply> {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries({ ...DEFAULT_HEADERS, ...KEEP_ALIVE, ...opts.headers })) {
    if (value !== undefined) headers[name] = value;
  }
  if (opts.body !== undefined) headers['content-length'] = String(Buffer.byteLength(opts.body));
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: '127.0.0.1', port, method: opts.method ?? 'POST', path: opts.path ?? '/mcp', headers, agent: false },
      (res) => {
        const chunks: Buffer[] = [];
        let ended = false;
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          ended = true;
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') });
        });
        res.on('error', reject);
        res.on('close', () => {
          if (!ended) reject(new Error('the connection closed before the answer ended'));
        });
      },
    );
    req.on('error', reject);
    req.end(opts.body);
  });
}

/** Writes raw bytes on a new connection and collects everything until the server closes it. */
function rawExchange(port: number, text: string): Promise<string> {
  return new Promise((resolve) => {
    const socket = connect(port, '127.0.0.1');
    let received = '';
    socket.setEncoding('utf8');
    socket.on('data', (data: string) => (received += data));
    socket.on('error', () => {});
    socket.on('close', () => resolve(received));
    socket.write(text);
  });
}

function statusOf(raw: string): number {
  return Number(/^HTTP\/1\.[01] (\d{3})/.exec(raw)?.[1]);
}

function bodyOf(raw: string): string {
  return raw.slice(raw.indexOf('\r\n\r\n') + 4);
}

/** The JSON-RPC message in a one-event SSE answer. */
function sseMessage(body: string): { result?: { content: Array<{ text: string }> }; error?: unknown } {
  const line = body.split('\n').find((l) => l.startsWith('data: '));
  if (line === undefined) throw new Error(`no SSE data line in ${JSON.stringify(body)}`);
  return JSON.parse(line.slice('data: '.length));
}

function whoamiOf(reply: Reply): WhoAmI {
  const text = sseMessage(reply.body).result?.content[0]?.text;
  if (text === undefined) throw new Error(`no tool result in ${JSON.stringify(reply.body)}`);
  return JSON.parse(text);
}

/** Expects nothing to have reached the factory or `authenticate`. */
function expectUntouched(h: Harness): void {
  expect(h.factoryCalls).toHaveLength(0);
  expect(h.authenticate).not.toHaveBeenCalled();
}

/** A body refusal: the caller was authenticated first (`Bearer good`), and nothing was built. */
function expectAuthenticatedNotBuilt(h: Harness): void {
  expect(h.factoryCalls).toHaveLength(0);
  expect(h.authenticate).toHaveBeenCalled();
  for (const call of h.authenticate.mock.calls) expect(call).toEqual(['mcp', 'Bearer good']);
}

// ─── auth-info ─────────────────────────────────────────────────────────────────

describe('auth-info: the token-free AuthInfo', () => {
  it('auth-info: the key and the marker are fixed strings', () => {
    expect(PRINCIPAL_KEY).toBe('mcpack/principal');
    expect(REDACTED_TOKEN).toBe('mcpack:redacted');
  });

  it('auth-info: tokenFreeAuthInfo redacts the token and carries the principal under PRINCIPAL_KEY', () => {
    const info = tokenFreeAuthInfo(ALICE);
    expect(info).toEqual({
      token: REDACTED_TOKEN,
      clientId: 'client:user:alice',
      scopes: ['mcp', 'tools'],
      expiresAt: 4_000_000_000,
      extra: { [PRINCIPAL_KEY]: ALICE },
    });
    expect(info.extra?.[PRINCIPAL_KEY]).toBe(ALICE);
    expect(Object.isFrozen(info.extra)).toBe(true);
    // A mutable copy of the scopes, never the principal's frozen array.
    expect(info.scopes).not.toBe(ALICE.scopes);
    expect(Object.keys(info.extra ?? {})).toEqual([PRINCIPAL_KEY]);
  });

  it('auth-info: a principal without clientId or expiry gives clientId "" and no expiresAt', () => {
    const { clientId: _c, tokenExpiresAt: _t, ...rest } = ALICE;
    const bare: Principal = Object.freeze({ ...rest, kind: 'static' as const });
    const info = tokenFreeAuthInfo(bare);
    expect(info.clientId).toBe('');
    expect('expiresAt' in info).toBe(false);
    expect(principalFromAuthInfo(info)).toBe(bare);
  });

  it('auth-info: principalFromAuthInfo returns the very principal the edge stored', () => {
    expect(principalFromAuthInfo(tokenFreeAuthInfo(ALICE))).toBe(ALICE);
  });

  it('auth-info: an AuthInfo that still carries a real token never yields a principal', () => {
    const info: AuthInfo = { token: 'eyJ.real.token', clientId: 'c', scopes: [], extra: { [PRINCIPAL_KEY]: ALICE } };
    expect(principalFromAuthInfo(info)).toBeUndefined();
  });

  it.each([
    ['undefined', undefined],
    ['no extra', { token: REDACTED_TOKEN, clientId: '', scopes: [] }],
    ['extra not an object', { token: REDACTED_TOKEN, clientId: '', scopes: [], extra: 'x' as unknown as Record<string, unknown> }],
    ['no principal key', { token: REDACTED_TOKEN, clientId: '', scopes: [], extra: {} }],
    [
      'an inherited principal key',
      { token: REDACTED_TOKEN, clientId: '', scopes: [], extra: Object.create({ [PRINCIPAL_KEY]: ALICE }) as Record<string, unknown> },
    ],
    ['a non-frozen value', { token: REDACTED_TOKEN, clientId: '', scopes: [], extra: { [PRINCIPAL_KEY]: { ...ALICE } } }],
    [
      'a wrong kind',
      { token: REDACTED_TOKEN, clientId: '', scopes: [], extra: { [PRINCIPAL_KEY]: Object.freeze({ ...ALICE, kind: 'admin' }) } },
    ],
    ['a primitive', { token: REDACTED_TOKEN, clientId: '', scopes: [], extra: { [PRINCIPAL_KEY]: 'user:alice' } }],
    ['null', { token: REDACTED_TOKEN, clientId: '', scopes: [], extra: { [PRINCIPAL_KEY]: null } }],
  ])('auth-info: principalFromAuthInfo refuses %s', (_label, info) => {
    expect(principalFromAuthInfo(info as AuthInfo | undefined)).toBeUndefined();
  });
});

// ─── Optional peer ─────────────────────────────────────────────────────────────

describe('peer: @modelcontextprotocol/node is an optional peer', () => {
  const base = (): HttpEdgeOptions => ({
    factory: () => new Server({ name: 's', version: '1' }),
    authenticate: async () => ALICE,
    resourceUrl: RESOURCE,
    authorizationServers: [ISSUER],
  });

  it('peer: when the package cannot be loaded, createHttpEdge rejects with the install instruction', async () => {
    const importNode = vi.fn(() => Promise.reject(new Error("Cannot find package '@modelcontextprotocol/node'")));
    await expect(createHttpEdge({ ...base(), importNode })).rejects.toThrow(MISSING_PEER);
    expect(importNode).toHaveBeenCalledOnce();
  });

  it('peer: a module without toNodeHandler is treated as missing', async () => {
    await expect(createHttpEdge({ ...base(), importNode: async () => ({}) as NodeAdapterModule })).rejects.toThrow(MISSING_PEER);
    await expect(createHttpEdge({ ...base(), importNode: async () => null as unknown as NodeAdapterModule })).rejects.toThrow(
      MISSING_PEER,
    );
  });

  it('peer: the default importer loads the installed package', async () => {
    const edge = await createHttpEdge(base());
    cleanups.push(() => edge.close());
    expect(edge.resourceMetadataUrl).toBe(METADATA_URL);
  });
});

// ─── IG-1 ──────────────────────────────────────────────────────────────────────

describe('IG-1: a Content-Length over the limit (AV-4)', () => {
  it('IG-1 (AV-4): Content-Length 5000000 with a 4 MiB limit gets 413 at once with Connection: close, and nothing is built', async () => {
    const h = await startEdge();
    expect(DEFAULT_MAX_MESSAGE_BYTES).toBe(4 * 1024 * 1024);
    let socketClosed!: Promise<unknown>;
    // Only the headers are sent: the edge must decide from Content-Length alone.
    const reply = await new Promise<Reply>((resolve, reject) => {
      const req = httpRequest(
        {
          host: '127.0.0.1',
          port: h.port,
          method: 'POST',
          path: '/mcp',
          agent: false,
          headers: { ...DEFAULT_HEADERS, ...KEEP_ALIVE, 'content-length': '5000000' },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString() }));
        },
      );
      req.on('socket', (socket) => (socketClosed = once(socket, 'close')));
      req.on('error', reject);
      req.flushHeaders();
    });
    expect(reply.status).toBe(413);
    expect(reply.body).toBe(TOO_LARGE_BODY);
    expect(reply.headers.connection).toBe('close');
    expect(reply.headers['content-type']).toBe('application/json');
    // The server ends the connection.
    await socketClosed;
    expectUntouched(h);
  });

  it('IG-1: a smaller maxBodyBytes applies to Content-Length too', async () => {
    const h = await startEdge({ maxBodyBytes: 64 });
    const reply = await send(h.port, { body: CALL_BODY.padEnd(65, ' ') });
    expect(reply.status).toBe(413);
    expect(reply.body).toBe(TOO_LARGE_BODY);
    expectUntouched(h);
  });
});

// ─── IG-4 ──────────────────────────────────────────────────────────────────────

describe('IG-4: Host and Origin are checked first (TM-09, P-05)', () => {
  it('IG-4: Host evil.example gets 403 with exactly FORBIDDEN_BODY and nothing echoed', async () => {
    const h = await startEdge();
    const reply = await send(h.port, { headers: { host: 'evil.example' }, body: CALL_BODY });
    expect(reply.status).toBe(403);
    expect(reply.body).toBe(FORBIDDEN_BODY);
    expect(JSON.stringify(reply.headers)).not.toContain('evil');
    expect(reply.headers.connection).toBe('close');
    expectUntouched(h);
  });

  it('IG-4: a missing Host (HTTP/1.0) gets 403 with FORBIDDEN_BODY', async () => {
    const h = await startEdge();
    const raw = await rawExchange(
      h.port,
      `POST /mcp HTTP/1.0\r\nContent-Type: application/json\r\nAuthorization: Bearer good\r\nContent-Length: ${CALL_BODY.length}\r\n\r\n${CALL_BODY}`,
    );
    expect(statusOf(raw)).toBe(403);
    expect(bodyOf(raw)).toBe(FORBIDDEN_BODY);
    expectUntouched(h);
  });

  it('IG-4: HTTP/1.1 without Host is refused by Node itself (400) before the edge runs', async () => {
    const h = await startEdge();
    const raw = await rawExchange(
      h.port,
      `POST /mcp HTTP/1.1\r\nContent-Type: application/json\r\nAuthorization: Bearer good\r\nContent-Length: ${CALL_BODY.length}\r\n\r\n${CALL_BODY}`,
    );
    expect(statusOf(raw)).toBe(400);
    expectUntouched(h);
  });

  it.each(['https://evil.example', 'null', 'not a url', 'https://127.0.0.1.evil.example'])(
    'IG-4: Origin %s gets 403 with exactly FORBIDDEN_BODY',
    async (origin) => {
      const h = await startEdge();
      const reply = await send(h.port, { headers: { origin }, body: CALL_BODY });
      expect(reply.status).toBe(403);
      // The fixed constant, byte for byte: no part of the header is echoed.
      expect(reply.body).toBe(FORBIDDEN_BODY);
      expectUntouched(h);
    },
  );

  it('IG-4: an unparseable Host gets 403 and echoes nothing', async () => {
    const h = await startEdge();
    const reply = await send(h.port, { headers: { host: 'bad host value' }, body: CALL_BODY });
    expect(reply.status).toBe(403);
    expect(reply.body).toBe(FORBIDDEN_BODY);
    expectUntouched(h);
  });

  it.each([
    ['both allowed', '127.0.0.1', 'localhost'],
    ['the first allowed', '127.0.0.1', 'evil.example'],
    ['the second allowed', 'evil.example', '127.0.0.1'],
    ['the second empty', '127.0.0.1', ''],
  ])('IG-4: two Host lines (%s) get a bare 400 before authentication', async (_label, first, second) => {
    const h = await startEdge();
    const raw = await rawExchange(
      h.port,
      `POST /mcp HTTP/1.1\r\nHost: ${first}\r\nContent-Type: application/json\r\nhost: ${second}\r\n` +
        `Authorization: Bearer good\r\nContent-Length: ${CALL_BODY.length}\r\n\r\n${CALL_BODY}`,
    );
    expect(statusOf(raw)).toBe(400);
    expect(bodyOf(raw)).toBe('');
    expect(raw.toLowerCase()).toContain('connection: close');
    expectUntouched(h);
  });

  it('IG-4: no Origin is allowed (non-browser clients send none)', async () => {
    const h = await startEdge();
    const reply = await send(h.port, { body: CALL_BODY });
    expect(reply.status).toBe(200);
    expect(whoamiOf(reply).subject).toBe('user:alice');
  });

  it('IG-4: a loopback resource URL allows the loopback names, on any port (hostname allowlist)', async () => {
    const h = await startEdge();
    for (const [host, origin] of [
      [`localhost:${h.port}`, 'http://localhost:3000'],
      [`[::1]:${h.port}`, 'http://[::1]:8080'],
      [`127.0.0.1:${h.port}`, 'https://127.0.0.1'],
    ] as const) {
      const reply = await send(h.port, { headers: { host, origin }, body: CALL_BODY });
      expect(reply.status).toBe(200);
    }
  });

  it('IG-4: a non-loopback resource URL allows only its own hostname by default', async () => {
    const h = await startEdge({ resourceUrl: 'https://gate.test.invalid/mcp' });
    expect((await send(h.port, { headers: { host: 'gate.test.invalid' }, body: CALL_BODY })).status).toBe(200);
    expect(
      (await send(h.port, { headers: { host: 'gate.test.invalid', origin: 'https://gate.test.invalid' }, body: CALL_BODY })).status,
    ).toBe(200);
    expect((await send(h.port, { body: CALL_BODY })).status).toBe(403);
    expect((await send(h.port, { headers: { host: 'localhost' }, body: CALL_BODY })).status).toBe(403);
    expect(
      (await send(h.port, { headers: { host: 'gate.test.invalid', origin: 'http://localhost' }, body: CALL_BODY })).status,
    ).toBe(403);
    expectUntouchedExceptOk(h, 2);
  });

  it('IG-4: allowedHosts and allowedOrigins replace the defaults', async () => {
    const h = await startEdge({ allowedHosts: ['api.test.invalid'], allowedOrigins: ['app.test.invalid'] });
    expect((await send(h.port, { headers: { host: 'api.test.invalid' }, body: CALL_BODY })).status).toBe(200);
    expect(
      (await send(h.port, { headers: { host: 'api.test.invalid', origin: 'https://app.test.invalid' }, body: CALL_BODY })).status,
    ).toBe(200);
    expect((await send(h.port, { body: CALL_BODY })).status).toBe(403);
    expect(
      (await send(h.port, { headers: { host: 'api.test.invalid', origin: 'https://api.test.invalid' }, body: CALL_BODY })).status,
    ).toBe(403);
  });

  it('IG-4: Host and Origin match whatever their case, on every SDK: the SDK reads them through the URL parser, which lowercases the hostname (21A-fix13)', async () => {
    const h = await startEdge({ resourceUrl: 'https://gate.test.invalid/mcp' });
    expect((await send(h.port, { headers: { host: 'GATE.Test.Invalid' }, body: CALL_BODY })).status).toBe(200);
    expect(
      (await send(h.port, { headers: { host: 'gate.test.invalid', origin: 'https://Gate.TEST.invalid' }, body: CALL_BODY })).status,
    ).toBe(200);
    expect((await send(h.port, { headers: { host: 'EVIL.Example' }, body: CALL_BODY })).status).toBe(403);
    expect(
      (await send(h.port, { headers: { host: 'gate.test.invalid', origin: 'https://Evil.EXAMPLE' }, body: CALL_BODY })).status,
    ).toBe(403);
    expectUntouchedExceptOk(h, 2);
  });

  it('IG-4: an allowlist entry with an ASCII capital letter is refused at startup, on every SDK; lower case works (21A-29e)', async () => {
    const refused = (option: 'allowedHosts' | 'allowedOrigins', index: number) =>
      `MCPack: ${option}[${index}] has a capital letter; host names must be in lower case, so write every ${option} entry in lower case.`;
    await expect(startEdge({ allowedHosts: ['API.Test.Invalid'] })).rejects.toThrow(refused('allowedHosts', 0));
    await expect(startEdge({ allowedHosts: ['api.test.invalid', 'apI.test.invalid'] })).rejects.toThrow(refused('allowedHosts', 1));
    await expect(startEdge({ allowedHosts: ['api.test.invalid'], allowedOrigins: ['App.Test.Invalid'] })).rejects.toThrow(
      refused('allowedOrigins', 0),
    );
    // The scheme counts: an entry with a capital anywhere is refused.
    await expect(startEdge({ allowedHosts: ['api.test.invalid'], allowedOrigins: ['HTTPS://app.test.invalid'] })).rejects.toThrow(
      refused('allowedOrigins', 0),
    );
    // The message never carries the value.
    await expect(startEdge({ allowedHosts: ['Secret-Name.Invalid'] })).rejects.not.toThrow(/Secret-Name/);
    const h = await startEdge({ allowedHosts: ['api.test.invalid'], allowedOrigins: ['app.test.invalid'] });
    expect((await send(h.port, { headers: { host: 'API.TEST.INVALID', origin: 'https://app.test.invalid' }, body: CALL_BODY })).status).toBe(200);
    expect((await send(h.port, { headers: { host: 'evil.example' }, body: CALL_BODY })).status).toBe(403);
  });

  it('IG-4: the Host check comes before the path, method and metadata checks', async () => {
    const h = await startEdge();
    for (const [method, path] of [
      ['GET', '/.well-known/oauth-protected-resource/mcp'],
      ['GET', '/mcp'],
      ['POST', '/other'],
    ] as const) {
      const reply = await send(h.port, { method, path, headers: { host: 'evil.example' } });
      expect(reply.status).toBe(403);
      expect(reply.body).toBe(FORBIDDEN_BODY);
    }
  });
});

/** Two requests passed; every other one was refused before the factory. */
function expectUntouchedExceptOk(h: Harness, ok: number): void {
  expect(h.factoryCalls).toHaveLength(ok);
  expect(h.authenticate).toHaveBeenCalledTimes(ok);
}

// ─── Answers before the body ───────────────────────────────────────────────────

type BigClient = 'node http' | 'fetch' | 'raw socket';

/**
 * One request that declares and sends a `bytes`-long body, as fast as the client can,
 * and reports what came back: the status and body, or the error that ended it.
 */
function sendBigBody(
  client: BigClient,
  port: number,
  headers: Record<string, string | undefined>,
  bytes: number,
): Promise<{ status: number; body: string; wwwAuthenticate?: string } | { error: string }> {
  const merged: Record<string, string> = {};
  for (const [name, value] of Object.entries({ ...DEFAULT_HEADERS, ...headers })) if (value !== undefined) merged[name] = value;
  if (client === 'fetch') {
    return fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST', headers: merged, body: Buffer.alloc(bytes, 0x20) })
      .then(async (r) => ({ status: r.status, body: await r.text(), wwwAuthenticate: r.headers.get('www-authenticate') ?? undefined }))
      .catch((e: Error & { cause?: { code?: string } }) => ({ error: e.cause?.code ?? e.message }));
  }
  if (client === 'node http') {
    return new Promise((resolve) => {
      const req = httpRequest(
        { host: '127.0.0.1', port, method: 'POST', path: '/mcp', agent: false, headers: { ...merged, 'content-length': String(bytes) } },
        (res) => {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (text: string) => (body += text));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body, wwwAuthenticate: res.headers['www-authenticate'] }));
          res.on('error', (e) => resolve({ error: e.message }));
        },
      );
      req.on('error', (e: Error & { code?: string }) => resolve({ error: e.code ?? e.message }));
      const chunk = Buffer.alloc(64 * 1024, 0x20);
      let sent = 0;
      const pump = (): void => {
        while (sent < bytes) {
          const piece = chunk.subarray(0, Math.min(chunk.length, bytes - sent));
          sent += piece.length;
          if (!req.write(piece)) {
            req.once('drain', pump);
            return;
          }
        }
        req.end();
      };
      pump();
    });
  }
  return new Promise((resolve) => {
    const socket = connect(port, '127.0.0.1');
    let received = '';
    socket.setEncoding('latin1');
    socket.on('data', (data: string) => (received += data));
    socket.on('error', () => {});
    socket.on('close', () => {
      if (received === '') resolve({ error: 'nothing received' });
      else resolve({ status: statusOf(received), body: bodyOf(received), wwwAuthenticate: /www-authenticate: ([^\r]*)/.exec(received)?.[1] });
    });
    const head = Object.entries(merged)
      .map(([name, value]) => `${name}: ${value}\r\n`)
      .join('');
    socket.write(`POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: ${bytes}\r\n${head}\r\n`);
    const piece = ' '.repeat(64 * 1024);
    let sent = 0;
    const pump = (): void => {
      while (sent < bytes) {
        const part = piece.slice(0, Math.min(piece.length, bytes - sent));
        sent += part.length;
        if (!socket.write(part)) {
          socket.once('drain', pump);
          return;
        }
      }
    };
    pump();
  });
}

describe('answers before the body: a client still sending its body receives the whole answer', () => {
  const ATTEMPTS = 4;
  const BODY_BYTES = DEFAULT_MAX_MESSAGE_BYTES;

  it.each(['node http', 'fetch', 'raw socket'] as const)(
    'IV-14: no token while sending a 4 MiB body: the %s client receives the whole 401, challenge included',
    async (client) => {
      const h = await startEdge();
      reader.calls = 0;
      for (let i = 0; i < ATTEMPTS; i++) {
        const outcome = await sendBigBody(client, h.port, { authorization: undefined }, BODY_BYTES);
        expect(outcome).toEqual({ status: 401, body: CHALLENGE_BODY, wwwAuthenticate: CHALLENGE_HEADER });
      }
      expect(reader.calls).toBe(0);
      expect(h.factoryCalls).toHaveLength(0);
    },
  );

  it.each([
    ['IG-4: a foreign Origin', { origin: 'https://evil.example' }, 403, FORBIDDEN_BODY],
    ['IG-6: text/plain', { 'content-type': 'text/plain' }, 415, UNSUPPORTED_MEDIA_TYPE_BODY],
  ] as const)('%s while sending a 4 MiB body: node http and raw socket clients receive the whole answer', async (_label, headers, status, answer) => {
    const h = await startEdge();
    reader.calls = 0;
    for (const client of ['node http', 'raw socket'] as const) {
      for (let i = 0; i < ATTEMPTS; i++) {
        const outcome = await sendBigBody(client, h.port, headers, BODY_BYTES);
        expect(outcome).toMatchObject({ status, body: answer });
      }
    }
    expect(reader.calls).toBe(0);
    expectUntouched(h);
  });
});

// ─── Requests after an early answer (QA W3-M1) ─────────────────────────────────

/** A raw HTTP/1.1 request; headers set to `undefined` are left out. */
function rawRequest(opts: { method?: string; path?: string; headers?: Record<string, string | undefined>; body?: string } = {}): string {
  const body = opts.body ?? (opts.method === 'GET' ? '' : CALL_BODY);
  const headers: Record<string, string | undefined> = {
    host: '127.0.0.1',
    ...DEFAULT_HEADERS,
    ...(body === '' ? {} : { 'content-length': String(Buffer.byteLength(body)) }),
    ...opts.headers,
  };
  const head = Object.entries(headers)
    .filter((entry): entry is [string, string] => entry[1] !== undefined)
    .map(([name, value]) => `${name}: ${value}\r\n`)
    .join('');
  return `${opts.method ?? 'POST'} ${opts.path ?? '/mcp'} HTTP/1.1\r\n${head}\r\n${body}`;
}

/** Whole HTTP answers (status line, headers and a Content-Length body) in the bytes received so far. */
function wholeAnswers(received: string): Array<{ status: number; body: string }> {
  const answers: Array<{ status: number; body: string }> = [];
  let rest = received;
  for (;;) {
    const end = rest.indexOf('\r\n\r\n');
    if (end === -1) return answers;
    const length = Number(/content-length: (\d+)/i.exec(rest.slice(0, end))?.[1] ?? 0);
    if (rest.length < end + 4 + length) return answers;
    answers.push({ status: statusOf(rest), body: rest.slice(end + 4, end + 4 + length) });
    rest = rest.slice(end + 4 + length);
  }
}

/**
 * Opens a connection that never closes its own side, sends `first`, waits for its whole
 * answer, then sends `then` on the same connection during the linger. `serverClosed`
 * resolves with the time the server's own socket closed (not its FIN, which follows the
 * first answer at once).
 */
async function laterRequestOnClosingSocket(
  server: HttpServer,
  port: number,
  first: string,
  then: string,
): Promise<{ received: string; serverClosed: Promise<number> }> {
  const serverClosed = new Promise<number>((resolve) =>
    server.once('connection', (serverSocket) => serverSocket.once('close', () => resolve(performance.now()))),
  );
  const socket = connect({ port, host: '127.0.0.1', allowHalfOpen: true });
  cleanups.push(() => socket.destroy());
  let received = '';
  socket.setEncoding('latin1');
  socket.on('error', () => {});
  await new Promise<void>((resolve) => {
    socket.on('data', (data: string) => {
      received += data;
      if (wholeAnswers(received).length > 0) resolve();
    });
    socket.write(first);
  });
  socket.write(then);
  await new Promise((resolve) => setTimeout(resolve, 150));
  return { received, serverClosed };
}

/** Every request Node emitted on the server, with what the edge did with it. */
function watchRequests(server: HttpServer): Array<{ req: import('node:http').IncomingMessage; res: ServerResponse }> {
  const seen: Array<{ req: import('node:http').IncomingMessage; res: ServerResponse }> = [];
  server.prependListener('request', (req: import('node:http').IncomingMessage, res: ServerResponse) => seen.push({ req, res }));
  return seen;
}

const EARLY_REFUSALS = [
  ['401 (no token)', rawRequest({ headers: { authorization: undefined } }), 401, CHALLENGE_BODY],
  ['401 (refused token)', rawRequest({ headers: { authorization: 'Bearer wrong' } }), 401, CHALLENGE_BODY],
  ['403 (foreign Host)', rawRequest({ headers: { host: 'evil.example' } }), 403, FORBIDDEN_BODY],
  ['404 (unknown path)', rawRequest({ path: '/other' }), 404, NOT_FOUND_BODY],
  ['405 (GET)', rawRequest({ method: 'GET' }), 405, METHOD_NOT_ALLOWED_BODY],
  ['415 (text/plain)', rawRequest({ headers: { 'content-type': 'text/plain' } }), 415, UNSUPPORTED_MEDIA_TYPE_BODY],
] as const;

describe('linger: no request after an early answer is served (QA W3-M1)', () => {
  it.each(
    EARLY_REFUSALS.flatMap(([label, first, status, answer]) =>
      (['a valid token', 'no token'] as const).map((follow) => [label, follow, first, status, answer] as const),
    ),
  )('W3-M1: after %s, a later request with %s on the same connection reaches neither authenticate nor the factory', async (_label, follow, first, status, answer) => {
    const h = await startEdge();
    const seen = watchRequests(h.server);
    const later = rawRequest({ headers: follow === 'a valid token' ? {} : { authorization: undefined } });
    const { received } = await laterRequestOnClosingSocket(h.server, h.port, first, later);
    // The first answer arrived whole, and nothing else did.
    expect(wholeAnswers(received)).toEqual([{ status, body: answer }]);
    // authenticate ran only for a first request that reached it (the 401 cases); the factory and the tool never ran.
    const firstReachedAuthenticate = status === 401 ? 1 : 0;
    expect(h.authenticate).toHaveBeenCalledTimes(firstReachedAuthenticate);
    expect(h.factoryCalls).toHaveLength(0);
    expect(h.handlerContexts).toHaveLength(0);
    // Node did parse the later request, but the edge left it untouched: never answered, its body never read.
    expect(seen).toHaveLength(2);
    expect(seen[1]!.res.headersSent).toBe(false);
    expect(seen[1]!.req.readableFlowing).toBeNull();
  });

  it('W3-M1: a later request pipelined in the same write as a refused one (404) is not served either', async () => {
    const h = await startEdge();
    const seen = watchRequests(h.server);
    const socket = connect({ port: h.port, host: '127.0.0.1', allowHalfOpen: true });
    cleanups.push(() => socket.destroy());
    let received = '';
    socket.setEncoding('latin1');
    socket.on('data', (data: string) => (received += data));
    socket.write(rawRequest({ path: '/other' }) + rawRequest());
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(wholeAnswers(received)).toEqual([{ status: 404, body: NOT_FOUND_BODY }]);
    expect(seen).toHaveLength(2);
    expectUntouched(h);
    expect(h.handlerContexts).toHaveLength(0);
  });

  it('W3-M1: a flood of later requests is cut off: the connection is destroyed after a few, long before the linger ends', async () => {
    const h = await startEdge();
    const started = performance.now();
    const flood = Array.from({ length: 50 }, () => rawRequest()).join('');
    const { received, serverClosed } = await laterRequestOnClosingSocket(h.server, h.port, rawRequest({ headers: { authorization: undefined } }), flood);
    // Destroyed well before the 2 s linger would have closed it.
    expect((await serverClosed) - started).toBeLessThan(1_500);
    expect(wholeAnswers(received)).toEqual([{ status: 401, body: CHALLENGE_BODY }]);
    expect(h.authenticate).toHaveBeenCalledTimes(1);
    expect(h.factoryCalls).toHaveLength(0);
    expect(h.handlerContexts).toHaveLength(0);
  });

  it('W3-M1: a few later requests are only ignored, so the connection still closes by the linger', async () => {
    const h = await startEdge();
    const started = performance.now();
    const { serverClosed } = await laterRequestOnClosingSocket(h.server, h.port, rawRequest({ path: '/other' }), rawRequest() + rawRequest());
    expect((await serverClosed) - started).toBeGreaterThanOrEqual(1_500);
    expectUntouched(h);
  });

  it.each([
    ['415 (sync)', { 'content-type': 'text/plain' }, 415, UNSUPPORTED_MEDIA_TYPE_BODY],
    ['401 (async)', { authorization: undefined }, 401, CHALLENGE_BODY],
  ] as const)(
    'W3-M1: a pipelining client that sends a second request with a 4 MiB body before reading the first answer still gets the whole first answer after a %s refusal',
    async (_label, headers, status, answer) => {
      const h = await startEdge();
      const second = rawRequest({ body: '' }).replace('\r\n\r\n', `\r\ncontent-length: ${DEFAULT_MAX_MESSAGE_BYTES}\r\n\r\n`);
      const big = Buffer.alloc(DEFAULT_MAX_MESSAGE_BYTES, 0x20);
      // Destroying the socket on the second request would reset the connection and lose the first answer (measured: 5 of 20).
      for (let i = 0; i < 10; i++) {
        // Done as soon as the whole first answer is in; a reset before that ends the attempt too.
        const received = await new Promise<string>((resolve) => {
          const socket = connect(h.port, '127.0.0.1');
          cleanups.push(() => socket.destroy());
          let data = '';
          socket.setEncoding('latin1');
          socket.on('data', (chunk: string) => {
            data += chunk;
            if (wholeAnswers(data).length > 0) {
              resolve(data);
              socket.destroy();
            }
          });
          socket.on('error', () => {});
          socket.on('close', () => resolve(data));
          socket.write(rawRequest({ headers }) + second);
          let sent = 0;
          const pump = (): void => {
            while (sent < big.length) {
              const piece = big.subarray(sent, sent + 64 * 1024);
              sent += piece.length;
              if (!socket.write(piece)) {
                socket.once('drain', pump);
                return;
              }
            }
          };
          pump();
        });
        expect(wholeAnswers(received)).toEqual([{ status, body: answer }]);
      }
      expect(h.factoryCalls).toHaveLength(0);
    },
  );
});

// ─── IG-5 ──────────────────────────────────────────────────────────────────────

describe('IG-5: paths, methods and the protected resource metadata', () => {
  it.each(['GET', 'DELETE', 'PUT', 'PATCH', 'OPTIONS'])('IG-5: %s on the endpoint gets 405 with Allow: POST', async (method) => {
    const h = await startEdge();
    const reply = await send(h.port, { method });
    expect(reply.status).toBe(405);
    expect(reply.headers.allow).toBe('POST');
    expect(reply.body).toBe(METHOD_NOT_ALLOWED_BODY);
    expectUntouched(h);
  });

  it.each(['/other', '/mcp/', '/mcp/x', '/', '/MCP', '//mcp', '/a/../mcp', '/.well-known/oauth-protected-resource'])(
    'IG-5: the path %s gets 404',
    async (path) => {
      const h = await startEdge();
      const reply = await send(h.port, { path, body: CALL_BODY });
      expect(reply.status).toBe(404);
      expect(reply.body).toBe(NOT_FOUND_BODY);
      expectUntouched(h);
    },
  );

  it('IG-5: an absolute-form request target gets 404', async () => {
    const h = await startEdge();
    const raw = await rawExchange(
      h.port,
      `POST http://127.0.0.1:${h.port}/mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\nContent-Type: application/json\r\nAuthorization: Bearer good\r\nContent-Length: ${CALL_BODY.length}\r\n\r\n${CALL_BODY}`,
    );
    expect(statusOf(raw)).toBe(404);
    expectUntouched(h);
  });

  it('IG-5: a query string on the endpoint path is served', async () => {
    const h = await startEdge();
    const reply = await send(h.port, { path: '/mcp?trace=1', body: CALL_BODY });
    expect(reply.status).toBe(200);
  });

  it('IG-5: GET on the metadata path serves the RFC 9728 document without a token', async () => {
    const h = await startEdge();
    const reply = await send(h.port, {
      method: 'GET',
      path: '/.well-known/oauth-protected-resource/mcp',
      headers: { authorization: undefined },
    });
    expect(reply.status).toBe(200);
    expect(reply.headers['content-type']).toBe('application/json');
    expect(JSON.parse(reply.body)).toEqual({
      resource: RESOURCE,
      authorization_servers: [ISSUER],
      bearer_methods_supported: ['header'],
    });
    expect(h.edge.resourceMetadataUrl).toBe(METADATA_URL);
    expectUntouched(h);
  });

  it('IG-5: scopes_supported is listed when configured, and the lists are copies taken at setup', async () => {
    const servers = [ISSUER, 'https://second.test.invalid'];
    const scopes = ['mcp', 'tools'];
    const h = await startEdge({ authorizationServers: servers, scopesSupported: scopes });
    servers.push('https://late.test.invalid');
    scopes.length = 0;
    const reply = await send(h.port, { method: 'GET', path: '/.well-known/oauth-protected-resource/mcp' });
    expect(JSON.parse(reply.body)).toEqual({
      resource: RESOURCE,
      authorization_servers: [ISSUER, 'https://second.test.invalid'],
      bearer_methods_supported: ['header'],
      scopes_supported: ['mcp', 'tools'],
    });
  });

  it('IG-5: a resource URL at the root serves the root metadata path', async () => {
    const h = await startEdge({ resourceUrl: 'http://127.0.0.1/' });
    expect(h.edge.resourceMetadataUrl).toBe('http://127.0.0.1/.well-known/oauth-protected-resource');
    const meta = await send(h.port, { method: 'GET', path: '/.well-known/oauth-protected-resource' });
    expect(meta.status).toBe(200);
    expect((await send(h.port, { path: '/', body: CALL_BODY })).status).toBe(200);
    expect((await send(h.port, { path: '/mcp', body: CALL_BODY })).status).toBe(404);
  });

  it.each(['POST', 'DELETE', 'HEAD', 'PUT'])('IG-5: %s on the metadata path gets 405 with Allow: GET, OPTIONS', async (method) => {
    const h = await startEdge();
    const reply = await send(h.port, { method, path: '/.well-known/oauth-protected-resource/mcp' });
    expect(reply.status).toBe(405);
    expect(reply.headers.allow).toBe('GET, OPTIONS');
    expect(reply.headers['access-control-allow-origin']).toBeUndefined();
    expectUntouched(h);
  });
});

// ─── CORS on the metadata document (17-08 review follow-up) ────────────────────

describe('metadata CORS: browser-based clients can read the public metadata document', () => {
  const METADATA_PATH = '/.well-known/oauth-protected-resource/mcp';

  it('CORS: GET on the metadata path carries Access-Control-Allow-Origin: *', async () => {
    const h = await startEdge();
    const reply = await send(h.port, { method: 'GET', path: METADATA_PATH });
    expect(reply.status).toBe(200);
    expect(reply.headers['access-control-allow-origin']).toBe('*');
    expectUntouched(h);
  });

  it.each(['http://localhost:6274', 'https://inspector.example', 'null'])(
    'CORS: GET on the metadata path from the web origin %s is served (the document is public)',
    async (origin) => {
      const h = await startEdge();
      const reply = await send(h.port, { method: 'GET', path: METADATA_PATH, headers: { origin } });
      expect(reply.status).toBe(200);
      expect(reply.headers['access-control-allow-origin']).toBe('*');
      expect(JSON.parse(reply.body)).toMatchObject({ resource: RESOURCE, authorization_servers: [ISSUER] });
      expectUntouched(h);
    },
  );

  it('CORS: OPTIONS on the metadata path gets a fixed preflight (204, GET, MCP-Protocol-Version) that echoes nothing', async () => {
    const h = await startEdge();
    const reply = await send(h.port, {
      method: 'OPTIONS',
      path: METADATA_PATH,
      headers: {
        origin: 'https://inspector.example',
        'access-control-request-method': 'GET',
        'access-control-request-headers': 'mcp-protocol-version, x-canary-header',
      },
    });
    expect(reply.status).toBe(204);
    expect(reply.body).toBe('');
    expect(reply.headers['access-control-allow-origin']).toBe('*');
    expect(reply.headers['access-control-allow-methods']).toBe('GET');
    expect(reply.headers['access-control-allow-headers']).toBe('mcp-protocol-version');
    expect(reply.headers['access-control-max-age']).toBe('86400');
    expect(JSON.stringify(reply.headers)).not.toContain('x-canary-header');
    expect(JSON.stringify(reply.headers)).not.toContain('inspector.example');
    expectUntouched(h);
  });

  it('CORS: the Host check still applies on the metadata path (GET and OPTIONS)', async () => {
    const h = await startEdge();
    for (const method of ['GET', 'OPTIONS']) {
      const reply = await send(h.port, { method, path: METADATA_PATH, headers: { host: 'evil.example' } });
      expect(reply.status).toBe(403);
      expect(reply.headers['access-control-allow-origin']).toBeUndefined();
    }
    expectUntouched(h);
  });

  it('CORS: every other path keeps today\'s behaviour: no CORS headers, foreign origins refused, OPTIONS on the endpoint 405', async () => {
    const h = await startEdge();
    const options = await send(h.port, { method: 'OPTIONS', path: '/mcp', headers: { origin: 'http://127.0.0.1' } });
    expect(options.status).toBe(405);
    expect(options.headers.allow).toBe('POST');
    const foreign = await send(h.port, { headers: { origin: 'https://inspector.example' }, body: CALL_BODY });
    expect(foreign.status).toBe(403);
    const challenge = await send(h.port, { headers: { authorization: undefined }, body: CALL_BODY });
    expect(challenge.status).toBe(401);
    const notFound = await send(h.port, { method: 'OPTIONS', path: '/other' });
    expect(notFound.status).toBe(404);
    for (const reply of [options, foreign, challenge, notFound]) expect(reply.headers['access-control-allow-origin']).toBeUndefined();
    const ok = await send(h.port, { body: CALL_BODY });
    expect(ok.status).toBe(200);
    expect(ok.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('CORS: fetch face parity: the GET document and the preflight carry the same headers', async () => {
    const h = await startEdge();
    const get = await h.edge.fetch(new Request(`http://127.0.0.1${METADATA_PATH}`, { headers: { origin: 'https://inspector.example' } }));
    expect(get.status).toBe(200);
    expect(get.headers.get('access-control-allow-origin')).toBe('*');
    const preflight = await h.edge.fetch(new Request(`http://127.0.0.1${METADATA_PATH}`, { method: 'OPTIONS' }));
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-headers')).toBe('mcp-protocol-version');
    expect(await preflight.text()).toBe('');
    expectUntouched(h);
  });
});

// ─── IG-6 ──────────────────────────────────────────────────────────────────────

describe('IG-6: content type and body checks, all before the SDK', () => {
  it('IG-6: malformed JSON gets 400 with PARSE_ERROR_BODY', async () => {
    const h = await startEdge();
    const reply = await send(h.port, { body: '{bad json' });
    expect(reply.status).toBe(400);
    expect(reply.body).toBe(PARSE_ERROR_BODY);
    expectAuthenticatedNotBuilt(h);
  });

  it('IG-6: invalid UTF-8 gets 400 with PARSE_ERROR_BODY', async () => {
    const h = await startEdge();
    const reply = await send(h.port, { body: Buffer.from([0x7b, 0xff, 0xfe, 0x7d]) });
    expect(reply.status).toBe(400);
    expect(reply.body).toBe(PARSE_ERROR_BODY);
    expectAuthenticatedNotBuilt(h);
  });

  it.each([
    ['text/plain', 'text/plain'],
    ['a missing content type', undefined],
    ['application/jsonx', 'application/jsonx'],
    ['multipart/form-data', 'multipart/form-data; boundary=x'],
  ])('IG-6: %s gets 415', async (_label, contentType) => {
    const h = await startEdge();
    const reply = await send(h.port, { headers: { 'content-type': contentType }, body: CALL_BODY });
    expect(reply.status).toBe(415);
    expect(reply.body).toBe(UNSUPPORTED_MEDIA_TYPE_BODY);
    expect(reply.headers.connection).toBe('close');
    expectUntouched(h);
  });

  it('IG-6: application/json with parameters is accepted', async () => {
    const h = await startEdge();
    const reply = await send(h.port, { headers: { 'content-type': 'application/json; charset=utf-8' }, body: CALL_BODY });
    expect(reply.status).toBe(200);
  });

  it('IG-6: answers after the body was read keep the connection; answers before it (including 401) close it', async () => {
    const h = await startEdge();
    expect((await send(h.port, { body: '{bad json' })).headers.connection).toBe('keep-alive');
    expect((await send(h.port, { method: 'GET', path: '/.well-known/oauth-protected-resource/mcp' })).headers.connection).toBe(
      'keep-alive',
    );
    for (const refused of [
      // A 401 is always sent before the body is read.
      await send(h.port, { headers: { authorization: 'Bearer wrong' }, body: CALL_BODY }),
      await send(h.port, { headers: { origin: 'null' }, body: CALL_BODY }),
      await send(h.port, { path: '/other', body: CALL_BODY }),
      await send(h.port, { method: 'GET' }),
      await send(h.port, { headers: { 'content-type': 'text/plain' }, body: CALL_BODY }),
    ]) {
      expect(refused.headers.connection).toBe('close');
    }
  });

  it.each([
    ['an empty array', '[]'],
    ['a batch of one', `[${CALL_BODY}]`],
  ])('IG-6: a JSON array (%s) gets 400 with BATCH_REFUSED_BODY', async (_label, body) => {
    const h = await startEdge();
    const reply = await send(h.port, { body });
    expect(reply.status).toBe(400);
    expect(reply.body).toBe(BATCH_REFUSED_BODY);
    expectAuthenticatedNotBuilt(h);
  });

  it('IG-6: an empty body gets 400 with the empty-body refusal (never forwarded without parsedBody)', async () => {
    const h = await startEdge();
    const reply = await send(h.port, { body: '' });
    expect(reply.status).toBe(400);
    expect(reply.body).toBe(EMPTY_ANSWER);
    expectAuthenticatedNotBuilt(h);
  });

  it.each(['null', '42', '"tools/call"', 'true'])('IG-6: the JSON value %s is not a message: 400, not JSON-RPC', async (body) => {
    const h = await startEdge();
    const reply = await send(h.port, { body });
    expect(reply.status).toBe(400);
    expect(reply.body).toBe(notJsonRpcAnswer(null));
    expectAuthenticatedNotBuilt(h);
  });

  it('IG-6: whitespace-only and BOM-prefixed bodies are parse errors', async () => {
    const h = await startEdge();
    expect((await send(h.port, { body: '   ' })).body).toBe(PARSE_ERROR_BODY);
    expect((await send(h.port, { body: `\uFEFF${CALL_BODY}` })).body).toBe(PARSE_ERROR_BODY);
    expectAuthenticatedNotBuilt(h);
  });
});

// ─── IV-14 ─────────────────────────────────────────────────────────────────────

describe('IV-14: every authentication refusal is the same 401 challenge', () => {
  it('IV-14: an authenticate that throws a plain Error gets 401 (never 500) with the fixed challenge', async () => {
    const h = await startEdge();
    const reply = await send(h.port, { headers: { authorization: 'Bearer wrong' }, body: CALL_BODY });
    expect(reply.status).toBe(401);
    expect(reply.headers['www-authenticate']).toBe(CHALLENGE_HEADER);
    expect(reply.headers.connection).toBe('close');
    expect(reply.body).toBe(CHALLENGE_BODY);
    expect(h.authenticate).toHaveBeenCalledExactlyOnceWith('mcp', 'Bearer wrong');
    expect(h.factoryCalls).toHaveLength(0);
  });

  it('IV-14: a request without Authorization reaches authenticate with undefined and gets the challenge', async () => {
    const h = await startEdge();
    const reply = await send(h.port, { headers: { authorization: undefined }, body: CALL_BODY });
    expect(reply.status).toBe(401);
    expect(reply.headers['www-authenticate']).toBe(CHALLENGE_HEADER);
    expect(h.authenticate).toHaveBeenCalledExactlyOnceWith('mcp', undefined);
  });

  it.each([
    ['an OAuthError with its own description', () => new OAuthError(OAuthErrorCode.InvalidToken, 'kid abc unknown for user:alice')],
    ['a server_error OAuthError', () => new OAuthError(OAuthErrorCode.ServerError, 'jwks down')],
    ['a string', () => 'Bearer wrong was refused'],
    ['undefined', () => undefined],
  ])('IV-14: a refusal thrown as %s gives the same 401 and echoes nothing', async (_label, makeError) => {
    const h = await startEdge({
      authenticate: async () => {
        throw makeError();
      },
    });
    const reply = await send(h.port, { headers: { authorization: 'Bearer wrong' }, body: CALL_BODY });
    expect(reply.status).toBe(401);
    expect(reply.headers['www-authenticate']).toBe(CHALLENGE_HEADER);
    expect(reply.body).toBe(CHALLENGE_BODY);
    expect(reply.body + JSON.stringify(reply.headers)).not.toMatch(/wrong|kid abc|jwks/);
  });

  it('IV-14: a synchronous throw from authenticate is also a 401', async () => {
    const h = await startEdge({
      authenticate: (() => {
        throw new Error('sync');
      }) as unknown as Authenticate,
    });
    expect((await send(h.port, { body: CALL_BODY })).status).toBe(401);
  });

  it.each([
    ['undefined', undefined],
    ['null', null],
    ['a non-frozen principal', { ...ALICE }],
    ['a principal of an unknown kind', Object.freeze({ ...ALICE, kind: 'admin' })],
    ['a frozen object without iterable scopes', Object.freeze({ kind: 'verified', scopes: 1 })],
    ['a string', 'user:alice'],
  ])('IV-14: authenticate resolving to %s is refused with 401 and one warning', async (_label, value) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const h = await startEdge({ authenticate: async () => value as unknown as Principal });
    for (let i = 0; i < 2; i++) {
      const reply = await send(h.port, { body: CALL_BODY });
      expect(reply.status).toBe(401);
      expect(reply.headers['www-authenticate']).toBe(CHALLENGE_HEADER);
    }
    expect(h.factoryCalls).toHaveLength(0);
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      'MCPack: authenticate returned a value that is not a frozen Principal; the request was refused.',
    );
  });

  it('IV-14: authenticate is called as a method of the options object', async () => {
    let self: unknown;
    const options = {
      async authenticate(this: unknown): Promise<Principal> {
        self = this;
        return ALICE;
      },
    };
    const h = await startEdge(options);
    expect((await send(h.port, { body: CALL_BODY })).status).toBe(200);
    expect(self).toMatchObject({ resourceUrl: RESOURCE });
  });
});

// ─── Configuration ─────────────────────────────────────────────────────────────

describe('config: createHttpEdge and createHttpServer refuse bad options at setup', () => {
  const base = (): HttpEdgeOptions => ({
    factory: () => new Server({ name: 's', version: '1' }),
    authenticate: async () => ALICE,
    resourceUrl: RESOURCE,
    authorizationServers: [ISSUER],
  });

  it.each([
    ['factory', { factory: 'nope' }, 'MCPack: factory must be a function, got "nope".'],
    ['authenticate', { authenticate: undefined }, 'MCPack: authenticate must be a function, got undefined.'],
    ['resourceUrl (not a URL)', { resourceUrl: 'mcp' }, 'MCPack: resourceUrl must be an absolute http or https URL, got "mcp".'],
    ['resourceUrl (not a string)', { resourceUrl: 7 }, 'MCPack: resourceUrl must be an absolute http or https URL, got number.'],
    [
      'resourceUrl (another scheme)',
      { resourceUrl: 'ftp://127.0.0.1/mcp' },
      'MCPack: resourceUrl must be an absolute http or https URL, got "ftp://127.0.0.1/mcp".',
    ],
    ['authorizationServers (missing)', { authorizationServers: undefined }, 'MCPack: authorizationServers must be an array of strings, got undefined.'],
    ['authorizationServers (empty)', { authorizationServers: [] }, 'MCPack: authorizationServers must list at least one authorization server.'],
    [
      'authorizationServers (not a URL)',
      { authorizationServers: ['issuer'] },
      'MCPack: authorizationServers[0] must be a non-empty URL string, got "issuer".',
    ],
    ['scopesSupported', { scopesSupported: ['mcp', ''] }, 'MCPack: scopesSupported[1] must be a non-empty string, got "".'],
    ['maxBodyBytes (zero)', { maxBodyBytes: 0 }, 'MCPack: maxBodyBytes must be a positive integer, got 0.'],
    ['maxBodyBytes (fraction)', { maxBodyBytes: 1.5 }, 'MCPack: maxBodyBytes must be a positive integer, got 1.5.'],
    ['maxBodyBytes (string)', { maxBodyBytes: '4' }, 'MCPack: maxBodyBytes must be a positive integer, got "4".'],
    ['allowedHosts', { allowedHosts: 'localhost' }, 'MCPack: allowedHosts must be an array of strings, got "localhost".'],
    ['allowedOrigins', { allowedOrigins: [42] }, 'MCPack: allowedOrigins[0] must be a non-empty string, got number.'],
    ['scan', { scan: {} }, 'MCPack: scan must be a function, got object.'],
    ['importNode', { importNode: 'x' }, 'MCPack: importNode must be a function, got "x".'],
  ])('config: a bad %s is refused', async (_label, patch, message) => {
    const importNode = vi.fn();
    await expect(createHttpEdge({ importNode, ...base(), ...(patch as Partial<HttpEdgeOptions>) })).rejects.toThrow(message);
    // Refused before the optional package is even loaded.
    expect(importNode).not.toHaveBeenCalled();
  });

  it('config: createHttpServer defaults to 30 s request and 15 s header timeouts', async () => {
    const edge = await createHttpEdge(base());
    cleanups.push(() => edge.close());
    const server = createHttpServer(edge);
    expect(server.requestTimeout).toBe(30_000);
    expect(server.headersTimeout).toBe(15_000);
    expect(server.listening).toBe(false);
    const custom = createHttpServer(edge, { requestTimeoutMs: 2_000, headersTimeoutMs: 500 });
    expect(custom.requestTimeout).toBe(2_000);
    expect(custom.headersTimeout).toBe(500);
  });

  it.each([
    [{ requestTimeoutMs: 0 }, 'MCPack: requestTimeoutMs must be a positive integer, got 0.'],
    [{ headersTimeoutMs: -1 }, 'MCPack: headersTimeoutMs must be a positive integer, got -1.'],
    [{ requestTimeoutMs: 1_000.5 }, 'MCPack: requestTimeoutMs must be a positive integer, got 1000.5.'],
    [{ requestTimeoutMs: 1_000, headersTimeoutMs: 2_000 }, 'MCPack: headersTimeoutMs (2000) must not exceed requestTimeoutMs (1000).'],
  ])('config: createHttpServer refuses %o', async (opts, message) => {
    const edge = await createHttpEdge(base());
    cleanups.push(() => edge.close());
    expect(() => createHttpServer(edge, opts)).toThrow(message);
  });
});

// ─── Failures inside the edge ──────────────────────────────────────────────────

describe('edge: failures are fixed answers, never hangs', () => {
  it('edge: an adapter that throws before answering gives 500 with a fixed body and one warning', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const h = await startEdge({
      importNode: async () => ({
        toNodeHandler: () => async () => {
          throw new Error('adapter broke: Bearer good');
        },
      }),
    });
    for (let i = 0; i < 2; i++) {
      const reply = await send(h.port, { body: CALL_BODY });
      expect(reply.status).toBe(500);
      expect(reply.body).toBe(INTERNAL_ERROR_BODY);
    }
    expect(warn).toHaveBeenCalledExactlyOnceWith('MCPack: the HTTP edge could not answer a request.');
  });

  it('edge: an adapter that fails after starting its answer gets the connection destroyed', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const h = await startEdge({
      importNode: async () => ({
        toNodeHandler: () => async (_req: EdgeNodeRequest, res: ServerResponse) => {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write('event: message\n');
          throw new Error('mid-stream');
        },
      }),
    });
    await expect(send(h.port, { body: CALL_BODY })).rejects.toThrow();
  });

  it('edge: after close, the SDK adapter answers 500 and the edge warns once', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const h = await startEdge();
    await h.edge.close();
    for (let i = 0; i < 2; i++) expect((await send(h.port, { body: CALL_BODY })).status).toBe(500);
    expect(warn).toHaveBeenCalledExactlyOnceWith('MCPack: the SDK Node adapter failed to serve a request (answered 500).');
  });

  it('edge: createHttpServer destroys the response if a listener rejects', async () => {
    const edge: HttpEdge = {
      listener: () => Promise.reject(new Error('listener failed')),
      fetch: async () => new Response(null),
      resourceMetadataUrl: METADATA_URL,
      close: async () => {},
    };
    const server = createHttpServer(edge);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    await expect(send((server.address() as AddressInfo).port, { body: CALL_BODY })).rejects.toThrow();
  });

  it('edge: an authenticated client that aborts mid-body is dropped before the factory', async () => {
    const h = await startEdge();
    reader.calls = 0;
    const socket = connect(h.port, '127.0.0.1');
    socket.on('error', () => {});
    socket.write(
      `POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nAuthorization: Bearer good\r\nContent-Length: 1000\r\n\r\n{"jsonrpc"`,
    );
    // Wait until the edge, having authenticated the caller, is reading the body.
    while (reader.calls === 0) await new Promise((resolve) => setTimeout(resolve, 5));
    socket.destroy();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expectAuthenticatedNotBuilt(h);
  });
});

// ─── Task 2 helpers ────────────────────────────────────────────────────────────

/**
 * Counts every body byte Node delivers to JavaScript. It wraps `emit` instead of
 * adding a `data` listener, which would start the stream flowing before the edge
 * (now after authentication) attaches its reader.
 */
function countBodyBytes(server: HttpServer): { bytes: number; events: number; largest: number } {
  const counter = { bytes: 0, events: 0, largest: 0 };
  server.prependListener('request', (req: import('node:http').IncomingMessage) => {
    const emit = req.emit;
    req.emit = function (this: typeof req, event: string | symbol, ...args: unknown[]): boolean {
      if (event === 'data') {
        const chunk = args[0] as Buffer;
        counter.bytes += chunk.length;
        counter.events++;
        counter.largest = Math.max(counter.largest, chunk.length);
      }
      return emit.call(this, event, ...args);
    } as typeof req.emit;
  });
  return counter;
}

/**
 * Records the size of every `Buffer.alloc` made from inside `file` (by stack), so
 * allocations elsewhere in the process during an async window are not counted.
 */
function allocationsFrom(file: string): { sizes: number[]; restore(): void } {
  const original = Buffer.alloc;
  const sizes: number[] = [];
  const spy = vi.spyOn(Buffer, 'alloc').mockImplementation(((size: number, ...rest: unknown[]) => {
    if (new Error().stack?.includes(file) === true) sizes.push(size);
    return (original as (...args: unknown[]) => Buffer).call(Buffer, size, ...rest);
  }) as typeof Buffer.alloc);
  return { sizes, restore: () => spy.mockRestore() };
}

/** Each allocation at least doubles the last, except one that stops at `ceiling`; none passes it. */
function expectGeometric(sizes: number[], ceiling: number): void {
  expect(sizes.length).toBeGreaterThan(0);
  expect(Math.max(...sizes)).toBeLessThanOrEqual(ceiling);
  for (let i = 1; i < sizes.length; i++) {
    if (sizes[i] === ceiling) expect(sizes[i]).toBeGreaterThan(sizes[i - 1]!);
    else expect(sizes[i]).toBeGreaterThanOrEqual(2 * sizes[i - 1]!);
  }
  expect(sizes.reduce((sum, size) => sum + size, 0)).toBeLessThan(3 * ceiling);
}

/** A chunked POST of `totalBytes` in `chunkBytes` pieces, until the server answers or cuts the connection. */
function postChunked(port: number, totalBytes: number, chunkBytes: number): Promise<{ status: number | undefined; body: string }> {
  return new Promise((resolve) => {
    let status: number | undefined;
    let body = '';
    let written = 0;
    let done = false;
    const chunk = Buffer.alloc(chunkBytes, 0x61);
    const req = httpRequest({
      host: '127.0.0.1',
      port,
      method: 'POST',
      path: '/mcp',
      agent: false,
      headers: { ...DEFAULT_HEADERS, 'transfer-encoding': 'chunked' },
    });
    const finish = (): void => {
      if (done) return;
      done = true;
      resolve({ status, body });
    };
    req.on('response', (res) => {
      status = res.statusCode;
      res.setEncoding('utf8');
      res.on('data', (text: string) => (body += text));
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

/**
 * Sends `body` on a raw socket as chunked encoding in `chunkBytes`-byte chunks
 * (ASCII body), then the last chunk, and collects the answer until the server closes
 * the connection or a chunked answer ends (SSE answers keep the connection open).
 */
function sendChunks(port: number, body: string, chunkBytes: number, headers: Record<string, string>): Promise<string> {
  return new Promise((resolve) => {
    const socket = connect(port, '127.0.0.1');
    let received = '';
    socket.setEncoding('latin1');
    socket.on('data', (data: string) => {
      received += data;
      if (received.endsWith('\r\n0\r\n\r\n')) socket.destroy();
    });
    socket.on('error', () => {});
    socket.on('close', () => resolve(received));
    const head = Object.entries(headers)
      .map(([name, value]) => `${name}: ${value}\r\n`)
      .join('');
    const frames: string[] = [`POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\nTransfer-Encoding: chunked\r\n${head}\r\n`];
    for (let i = 0; i < body.length; i += chunkBytes) {
      const piece = body.slice(i, i + chunkBytes);
      frames.push(`${piece.length.toString(16)}\r\n${piece}\r\n`);
    }
    frames.push('0\r\n\r\n');
    const pending = frames.join('');
    let offset = 0;
    const pump = (): void => {
      while (offset < pending.length) {
        const slice = pending.slice(offset, offset + 1024 * 1024);
        offset += slice.length;
        if (!socket.write(slice, 'latin1')) {
          socket.once('drain', pump);
          return;
        }
      }
    };
    pump();
  });
}

/** The tool result in a raw HTTP answer that carries one SSE event (possibly chunked). */
function whoamiOfRaw(raw: string): WhoAmI {
  const data = /data: (\{.*\})/.exec(raw)?.[1];
  if (data === undefined) throw new Error(`no SSE data in ${JSON.stringify(raw.slice(0, 500))}`);
  const message = JSON.parse(data) as { result?: { content: Array<{ text: string }> } };
  return JSON.parse(message.result?.content[0]?.text ?? 'null');
}

/** Calls `whoami` through an SDK client and returns what the handler saw. */
async function callWhoami(client: { callTool(params: { name: string; arguments: Record<string, unknown> }): Promise<unknown> }): Promise<WhoAmI> {
  const result = (await client.callTool({ name: 'whoami', arguments: {} })) as { content: Array<{ type: string; text: string }> };
  return JSON.parse(result.content[0]!.text);
}

const AUTH_INIT = { requestInit: { headers: { Authorization: 'Bearer good' } } };

// ─── IG-2 ──────────────────────────────────────────────────────────────────────

describe('IG-2: a chunked body stops at the limit with bounded memory (AV-4, RT-18)', () => {
  it('IG-2 (AV-4): a 64 MiB chunked body gets 413; the edge reads at most limit + 64 KiB and memory stays under the stated bound', async () => {
    // Stated before anything is sent: the most heapUsed + arrayBuffers may grow while the request runs.
    const IG2_MEMORY_BOUND_BYTES = 32 * 1024 * 1024;
    const CHUNK_BYTES = 64 * 1024;
    const h = await startEdge();
    const counter = countBodyBytes(h.server);
    const memory = (): number => {
      const m = process.memoryUsage();
      return m.heapUsed + m.arrayBuffers;
    };
    const before = memory();
    let peak = before;
    const sampler = setInterval(() => (peak = Math.max(peak, memory())), 5);
    const sent = await postChunked(h.port, 64 * 1024 * 1024, CHUNK_BYTES);
    clearInterval(sampler);
    peak = Math.max(peak, memory());
    const readAtAnswer = counter.bytes;
    // Nothing more reaches JavaScript after the edge stopped reading.
    await new Promise((resolve) => setTimeout(resolve, 100));

    // The client sees the 413, or a reset if the server closed while it was still sending.
    expect(sent.status === 413 || sent.status === undefined).toBe(true);
    if (sent.status === 413) expect(sent.body).toBe(TOO_LARGE_BODY);
    expect(counter.bytes).toBeGreaterThan(DEFAULT_MAX_MESSAGE_BYTES);
    expect(counter.bytes).toBeLessThanOrEqual(DEFAULT_MAX_MESSAGE_BYTES + CHUNK_BYTES);
    expect(counter.bytes).toBe(readAtAnswer);
    expect(peak - before).toBeLessThan(IG2_MEMORY_BOUND_BYTES);
    expectAuthenticatedNotBuilt(h);
  });

  it('IG-2: 300,000 one-byte chunks over a 256 KiB limit: refused after exactly limit + 1 bytes, read into one growing buffer', async () => {
    const LIMIT = 256 * 1024;
    const h = await startEdge({ maxBodyBytes: LIMIT });
    const counter = countBodyBytes(h.server);
    const allocations = allocationsFrom('transport/ingress');
    let raw: string;
    try {
      raw = await sendChunks(h.port, 'x'.repeat(300_000), 1, { 'Content-Type': 'application/json', Authorization: 'Bearer good' });
    } finally {
      allocations.restore();
    }
    // Every chunk reached JavaScript as its own one-byte event, and reading stopped at the first byte past the limit.
    expect(counter.largest).toBe(1);
    expect(counter.events).toBe(LIMIT + 1);
    expect(counter.bytes).toBe(LIMIT + 1);
    // The body went into one buffer that doubled from 16 KiB and never passed the limit, however many chunks came.
    expectGeometric(allocations.sizes, LIMIT);
    expect(allocations.sizes).toEqual([16384, 32768, 65536, 131072, 262144]);
    expect([413, 0].includes(statusOf(raw) || 0)).toBe(true);
    if (raw !== '') expect(bodyOf(raw)).toBe(TOO_LARGE_BODY);
    expectAuthenticatedNotBuilt(h);
  });

  it('IG-2: 200,000 one-byte chunks under the limit arrive as one contiguous view the scan sees byte for byte', async () => {
    const LIMIT = 256 * 1024;
    const scanned: Uint8Array[] = [];
    const h = await startEdge({
      maxBodyBytes: LIMIT,
      scan: (raw) => {
        scanned.push(raw);
        return { ok: true };
      },
    });
    const counter = countBodyBytes(h.server);
    const body = CALL_BODY.padEnd(200_000, ' ');
    const raw = await sendChunks(h.port, body, 1, {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: 'Bearer good',
    });
    expect(statusOf(raw)).toBe(200);
    expect(whoamiOfRaw(raw).subject).toBe('user:alice');
    expect(counter.events).toBe(200_000);
    expect(scanned).toHaveLength(1);
    const view = scanned[0]!;
    expect(Buffer.from(view.buffer, view.byteOffset, view.byteLength).equals(Buffer.from(body))).toBe(true);
    // One buffer, owned by the reader, at most twice the body.
    expect(view.byteOffset).toBe(0);
    expect(view.buffer.byteLength).toBeLessThanOrEqual(2 * body.length);
  });

  it('IG-2: headers, one byte of a declared 4 MiB body, then a stall: cut off by requestTimeout (408), holding one 16 KiB buffer', async () => {
    const h = await startEdge({}, { server: { requestTimeoutMs: 300, headersTimeoutMs: 200 } });
    const allocations = allocationsFrom('transport/ingress');
    const started = performance.now();
    let raw: string;
    try {
      raw = await rawExchange(
        h.port,
        `POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nAuthorization: Bearer good\r\nContent-Length: ${DEFAULT_MAX_MESSAGE_BYTES}\r\n\r\n{`,
      );
    } finally {
      allocations.restore();
    }
    const elapsed = performance.now() - started;
    expect(statusOf(raw)).toBe(408);
    expect(elapsed).toBeGreaterThanOrEqual(250);
    expect(elapsed).toBeLessThan(5_000);
    // The declared length is a claim: nothing near 4 MiB was reserved for one byte.
    expect(allocations.sizes).toEqual([16 * 1024]);
    expectAuthenticatedNotBuilt(h);
  });

  it('IG-2: a caller without a valid token never has its body read: Content-Length 4 MiB, one byte, a stall, and an immediate 401 (node face)', async () => {
    const h = await startEdge({}, { server: { requestTimeoutMs: 20_000, headersTimeoutMs: 10_000 } });
    reader.calls = 0;
    const allocations = allocationsFrom('transport/ingress');
    const serverSocketClosed = new Promise<number>((resolve) =>
      h.server.once('connection', (socket) => socket.once('close', () => resolve(performance.now()))),
    );
    const started = performance.now();
    let answeredAt = 0;
    let received = '';
    // allowHalfOpen: this client never closes its side, even after the server's FIN.
    const client = connect({ port: h.port, host: '127.0.0.1', allowHalfOpen: true });
    cleanups.push(() => client.destroy());
    client.setEncoding('latin1');
    client.on('error', () => {});
    let closedAt: number;
    try {
      const answered = new Promise<void>((resolve) =>
        client.on('data', (data: string) => {
          received += data;
          if (answeredAt === 0 && received.endsWith(CHALLENGE_BODY)) {
            answeredAt = performance.now();
            resolve();
          }
        }),
      );
      // No Authorization; declares the whole limit, sends one byte, then never sends more.
      client.write(
        `POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: ${DEFAULT_MAX_MESSAGE_BYTES}\r\n\r\n{`,
      );
      await answered;
      closedAt = await serverSocketClosed;
    } finally {
      allocations.restore();
    }
    const closedAfter = closedAt - started;
    // The whole 401, challenge included, at once: not a 408 after the 20 s request timeout.
    expect(statusOf(received)).toBe(401);
    expect(received).toContain(`www-authenticate: ${CHALLENGE_HEADER}`);
    expect(received.toLowerCase()).toContain('connection: close');
    expect(bodyOf(received)).toBe(CHALLENGE_BODY);
    expect(answeredAt - started).toBeLessThan(1_000);
    // The server closed the connection itself, after lingering, since this client never closes.
    expect(closedAfter).toBeGreaterThanOrEqual(1_500);
    expect(closedAfter).toBeLessThan(8_000);
    // The body was never read: no reader call, no buffer.
    expect(h.authenticate).toHaveBeenCalledExactlyOnceWith('mcp', undefined);
    expect(reader.calls).toBe(0);
    expect(allocations.sizes).toEqual([]);
    expect(h.factoryCalls).toHaveLength(0);
  });

  it('IG-2: a caller without a valid token never has its body read: the stream is never pulled, only cancelled (fetch face)', async () => {
    let pulls = 0;
    let cancelled = false;
    let bodyUsedWhileAuthenticating: boolean | undefined;
    let request!: Request;
    const h = await startEdge({
      authenticate: async () => {
        bodyUsedWhileAuthenticating = request.bodyUsed;
        throw new Error('token refused');
      },
    });
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulls++;
          controller.enqueue(new Uint8Array([0x7b]));
          // Then stall: never another byte.
          return new Promise<void>(() => {});
        },
        cancel() {
          cancelled = true;
        },
      },
      // Nothing is pulled until someone reads.
      { highWaterMark: 0 },
    );
    request = fetchRequest({ headers: { authorization: undefined, 'content-length': String(DEFAULT_MAX_MESSAGE_BYTES) }, body });
    const allocations = allocationsFrom('transport/http-edge');
    let reply: Response;
    try {
      reply = await h.edge.fetch(request);
    } finally {
      allocations.restore();
    }
    expect(reply.status).toBe(401);
    expect(reply.headers.get('www-authenticate')).toBe(CHALLENGE_HEADER);
    expect(await reply.text()).toBe(CHALLENGE_BODY);
    await new Promise((resolve) => setTimeout(resolve, 10));
    // Never read: the body was untouched while authenticate ran, never pulled, and only cancelled.
    // (Cancelling marks a body as used per the Streams spec, so bodyUsed is checked before that.)
    expect(bodyUsedWhileAuthenticating).toBe(false);
    expect(pulls).toBe(0);
    expect(cancelled).toBe(true);
    expect(allocations.sizes).toEqual([]);
    expect(h.factoryCalls).toHaveLength(0);
  });

  it.each(['node', 'fetch'] as const)(
    'IG-2: once the SDK has the request, the edge holds no raw body bytes, only the parsed value (%s face)',
    async (face) => {
      // A full collection on demand, in this worker.
      setFlagsFromString('--expose-gc');
      const gc = runInNewContext('gc') as () => void;
      let rawBody: WeakRef<ArrayBufferLike> | undefined;
      let release!: () => void;
      const finish = new Promise<void>((resolve) => (release = resolve));
      let entered!: () => void;
      const inHandler = new Promise<void>((resolve) => (entered = resolve));
      const h = await startEdge({
        // A tool call that waits, so the request is held by the SDK while the test looks.
        factory: () => {
          const server = new Server({ name: 'slow', version: '1.0.0' }, { capabilities: { tools: {} } });
          server.setRequestHandler('tools/call', async () => {
            entered();
            await finish;
            return { content: [{ type: 'text' as const, text: 'done' }] };
          });
          return server;
        },
        scan: (bytes) => {
          rawBody = new WeakRef(bytes.buffer);
          return { ok: true };
        },
      });
      const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'slow', arguments: { pad: 'x'.repeat(1_000_000) } } });
      const status =
        face === 'node'
          ? send(h.port, { body }).then((reply) => reply.status)
          : h.edge.fetch(fetchRequest({ body })).then((reply) => reply.status);
      await inHandler;
      for (let i = 0; i < 5; i++) {
        await new Promise((resolve) => setTimeout(resolve, 0));
        gc();
      }
      const held = rawBody?.deref() !== undefined;
      release();
      expect(await status).toBe(200);
      expect(rawBody).toBeDefined();
      // The reader's buffer is garbage while the tool runs: the edge kept only what it handed over.
      expect(held).toBe(false);
    },
  );

  it('IG-2: a client that never finishes its headers is cut off by headersTimeout (408)', async () => {
    const h = await startEdge({}, { server: { requestTimeoutMs: 5_000, headersTimeoutMs: 200 } });
    const started = performance.now();
    const raw = await rawExchange(h.port, 'POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: appl');
    expect(statusOf(raw)).toBe(408);
    expect(performance.now() - started).toBeLessThan(3_000);
    expectUntouched(h);
  });
});

// ─── IG-3 ──────────────────────────────────────────────────────────────────────

describe('IG-3: three client kinds; the SDK never reads the request stream', () => {
  it('IG-3: an SDK 2.x client pinned to 2026-07-28 calls whoami on the modern path without the stream being read', async () => {
    const h = await startEdge({}, { spy: true });
    const client = new Client({ name: 'sdk2-pinned', version: '1.0.0' }, { versionNegotiation: { mode: { pin: '2026-07-28' } } });
    await client.connect(new StreamableHTTPClientTransport(new URL(h.url), AUTH_INIT));
    cleanups.push(() => client.close());
    expect(client.getNegotiatedProtocolVersion()).toBe('2026-07-28');
    const listed = await client.listTools();
    expect(listed.tools.map((tool) => tool.name)).toEqual(['whoami']);
    expect(await callWhoami(client)).toEqual({ era: 'modern', authorization: null, token: REDACTED_TOKEN, subject: 'user:alice' });
    expect(h.edgeRequests.length).toBeGreaterThan(0);
    expect(h.streamReads.count).toBe(0);
  });

  it('IG-3: a default SDK 2.x client (2025-era handshake) calls whoami without the stream being read', async () => {
    const h = await startEdge({}, { spy: true });
    const client = new Client({ name: 'sdk2-default', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(h.url), AUTH_INIT));
    cleanups.push(() => client.close());
    expect(client.getNegotiatedProtocolVersion()).toBe('2025-11-25');
    expect(await callWhoami(client)).toEqual({ era: 'legacy', authorization: null, token: REDACTED_TOKEN, subject: 'user:alice' });
    expect(h.edgeRequests.length).toBeGreaterThan(0);
    expect(h.streamReads.count).toBe(0);
  });

  it.skipIf(sdk1Http === undefined)('IG-3: an SDK 1.x client calls whoami without the stream being read', async () => {
    const h = await startEdge({}, { spy: true });
    const client = new Sdk1Client({ name: 'sdk1', version: '1.0.0' });
    await client.connect(new sdk1Http!.StreamableHTTPClientTransport(new URL(h.url), AUTH_INIT));
    cleanups.push(() => client.close());
    expect(await callWhoami(client)).toEqual({ era: 'legacy', authorization: null, token: REDACTED_TOKEN, subject: 'user:alice' });
    expect(h.edgeRequests.length).toBeGreaterThan(0);
    expect(h.streamReads.count).toBe(0);
  });

  it('IG-3: every handed-off request has a parsed body, no Authorization, and a stream that throws if read', async () => {
    const h = await startEdge({}, { spy: true });
    expect((await send(h.port, { body: CALL_BODY })).status).toBe(200);
    expect(h.edgeRequests).toHaveLength(1);
    const handedOff = h.edgeRequests[0]!;
    expect(handedOff.method).toBe('POST');
    expect(handedOff.url).toBe('/mcp');
    expect(handedOff.headers.authorization).toBeUndefined();
    expect(handedOff.headers['content-type']).toBe('application/json');
    expect(handedOff.auth?.token).toBe(REDACTED_TOKEN);
    expect(h.streamReads.count).toBe(0);
    expect(() => handedOff[Symbol.asyncIterator]()).toThrow('MCPack: the SDK must not read the request stream');
  });
});

// ─── IG-8 (HTTP) ───────────────────────────────────────────────────────────────

describe('IG-8 (HTTP): the scan hook sees the raw bytes before any parsing', () => {
  it('IG-8 (HTTP): the hook receives the exact body bytes, tagged "http", once per request', async () => {
    const calls: Array<{ raw: Buffer; transport: string }> = [];
    const h = await startEdge({
      scan: (raw, transport) => {
        calls.push({ raw: Buffer.from(raw), transport });
        return { ok: true };
      },
    });
    const body = JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'whoami', arguments: { note: 'é ✓ \u2028' } } });
    const reply = await send(h.port, { body });
    expect(reply.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.transport).toBe('http');
    expect(calls[0]!.raw.equals(Buffer.from(body, 'utf8'))).toBe(true);
  });

  it('IG-8 (HTTP): the hook sees bytes that are not valid UTF-8 or JSON before they are refused', async () => {
    const calls: Buffer[] = [];
    const h = await startEdge({
      scan: (raw) => {
        calls.push(Buffer.from(raw));
        return { ok: true };
      },
    });
    const invalid = Buffer.from([0x7b, 0xc3, 0x28, 0x7d]);
    expect((await send(h.port, { body: invalid })).body).toBe(PARSE_ERROR_BODY);
    expect((await send(h.port, { body: '{bad json' })).body).toBe(PARSE_ERROR_BODY);
    expect(calls.map((raw) => raw.toString('latin1'))).toEqual([invalid.toString('latin1'), '{bad json']);
    // An empty body is refused before the hook runs.
    expect((await send(h.port, { body: '' })).body).toBe(EMPTY_ANSWER);
    expect(calls).toHaveLength(2);
  });

  it('IG-8 (HTTP): { ok: false } gets 400 with the hook refusal before the factory', async () => {
    const h = await startEdge({ scan: () => ({ ok: false }) });
    const reply = await send(h.port, { body: CALL_BODY });
    expect(reply.status).toBe(400);
    expect(reply.body).toMatch(scanRefusal('hook', '1'));
    expectAuthenticatedNotBuilt(h);
  });

  it.each([
    ['{ ok: 1 }', { ok: 1 }],
    ['{ ok: "true" }', { ok: 'true' }],
    ['{}', {}],
    ['null', null],
    ['undefined', undefined],
    ['true', true],
    ['a promise of { ok: true }', Promise.resolve({ ok: true })],
  ])('IG-8 (HTTP): a scan result of %s is a refusal (only ok === true passes)', async (_label, result) => {
    const h = await startEdge({ scan: (() => result) as unknown as IngressScan });
    const reply = await send(h.port, { body: CALL_BODY });
    expect(reply.status).toBe(400);
    expect(reply.body).toMatch(scanRefusal('hook', '1'));
    expectAuthenticatedNotBuilt(h);
  });

  it('IG-8 (HTTP): a scan hook that throws fails closed, with one warning that names nothing from the request', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const h = await startEdge({
      scan: () => {
        throw new Error('scan crashed on Bearer good');
      },
    });
    for (let i = 0; i < 2; i++) expect((await send(h.port, { body: CALL_BODY })).body).toMatch(scanRefusal('hook', '1'));
    expect(warn).toHaveBeenCalledExactlyOnceWith('MCPack: the ingress scan hook threw; the request was refused.');
    expectAuthenticatedNotBuilt(h);
  });
});

// ─── IG-11 to IG-17 (HTTP): the signed answers (draft §6.1 and §6.2, 20-06) ────

/** A scan hook that refuses only the bodies carrying {@link HOOK_MARK}. */
const markHook: IngressScan = (raw) => (Buffer.from(raw).includes(HOOK_MARK) ? { ok: false } : { ok: true });

/** One body through the fetch face: status and exact text. */
async function fetchAnswer(h: Harness, body: BodyInit | null, headers?: Record<string, string | undefined>): Promise<{ status: number; body: string }> {
  const reply = await h.edge.fetch(fetchRequest({ body, headers }));
  return { status: reply.status, body: await reply.text() };
}

/** The body rows of §6.1, with a 4 KiB limit: both faces answer each the same way. */
const BODY_ROWS: Array<[string, string | Buffer, number, string | RegExp]> = [
  ['duplicate_key', '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"a":1,"a":2}}', 400, scanRefusal('duplicate_key', '1')],
  ['forbidden_key', '{"jsonrpc":"2.0","id":"two","method":"x","params":{"constructor":1}}', 400, scanRefusal('forbidden_key', '"two"')],
  ['too_deep', `{"jsonrpc":"2.0","id":3,"method":"x","params":${'['.repeat(70)}${']'.repeat(70)}}`, 400, scanRefusal('too_deep', '3')],
  ['lone_surrogate', '{"jsonrpc":"2.0","id":4,"method":"x","params":{"s":"\\udc00"}}', 400, scanRefusal('lone_surrogate', '4')],
  ['hook', `{"jsonrpc":"2.0","id":5,"method":"${HOOK_MARK}"}`, 400, scanRefusal('hook', '5')],
  ['not JSON-RPC (an object)', '{"jsonrpc":"1.0","id":6,"method":"ping"}', 400, notJsonRpcAnswer('6')],
  ['not JSON-RPC (a response with no id)', '{"jsonrpc":"2.0","result":{}}', 400, notJsonRpcAnswer(null)],
  ['not JSON-RPC (a scalar)', '"text"', 400, notJsonRpcAnswer(null)],
  ['empty body', '', 400, EMPTY_ANSWER],
  ['parse error (never an id)', '{"jsonrpc":"2.0","id":8,"method":"x"', 400, PARSE_ERROR_ANSWER],
  ['parse error: invalid UTF-8 (never an id)', Buffer.concat([Buffer.from('{"jsonrpc":"2.0","id":8,"method":"'), Buffer.from([0xff]), Buffer.from('"}')]), 400, PARSE_ERROR_ANSWER],
  ['batch (never an id)', '[{"jsonrpc":"2.0","id":9,"method":"ping"}]', 400, BATCH_ANSWER],
  ['too large (never an id)', `{"jsonrpc":"2.0","id":10,"method":"x","params":"${'z'.repeat(5_000)}"}`, 413, SIGNED_TOO_LARGE],
];

function expectAnswer(label: string, got: { status: number; body: string }, status: number, expected: string | RegExp): void {
  expect(got.status, label).toBe(status);
  if (typeof expected === 'string') expect(got.body, label).toBe(expected);
  else expect(got.body, label).toMatch(expected);
}

describe('IG-11 (HTTP): every §6.1 row answers its status, code and exact text, with the id and decision ID the row says', () => {
  it.each(BODY_ROWS)('IG-11 (HTTP): %s, on both faces', async (label, body, status, expected) => {
    const h = await startEdge({ scan: markHook, maxBodyBytes: 4096 });
    const node = await send(h.port, { body });
    expectAnswer(`node: ${label}`, node, status, expected);
    expect(node.headers['content-type']).toBe('application/json');
    expectAnswer(`fetch: ${label}`, await fetchAnswer(h, body), status, expected);
    expect(h.factoryCalls).toHaveLength(0);
  });

  it('IG-11 (HTTP): too large from Content-Length alone, a foreign Host and a foreign Origin, on both faces', async () => {
    const h = await startEdge();
    const rows: Array<[string, Record<string, string>, number, string]> = [
      ['Content-Length over the limit', { 'content-length': '5000000' }, 413, SIGNED_TOO_LARGE],
      ['a foreign Host', { host: 'evil.example' }, 403, FORBIDDEN_ANSWER],
      ['a foreign Origin', { origin: 'https://evil.example' }, 403, FORBIDDEN_ANSWER],
    ];
    for (const [label, headers, status, expected] of rows) {
      const node = await send(h.port, { headers, ...(headers['content-length'] === undefined ? { body: CALL_BODY } : {}) });
      expectAnswer(`node: ${label}`, node, status, expected);
      const fetched = await h.edge.fetch(fetchRequest({ headers, ...(label === 'a foreign Host' ? { url: 'http://evil.example/mcp' } : {}) }));
      expectAnswer(`fetch: ${label}`, { status: fetched.status, body: await fetched.text() }, status, expected);
    }
  });

  it('IG-11 (HTTP): a body the fetch face cannot read gets the unreadable-body text, never an id', async () => {
    const h = await startEdge();
    const failing = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new Error('client went away'));
      },
    });
    expectAnswer('unreadable', await fetchAnswer(h, failing), 400, UNREADABLE_ANSWER);
  });

  it('IG-11 (HTTP): each scan or hook refusal carries a fresh decision ID', async () => {
    const h = await startEdge({ scan: markHook });
    const ids = new Set<string>();
    for (const [, body] of BODY_ROWS.slice(0, 5)) {
      for (let i = 0; i < 2; i++) ids.add(decisionIdOf((await fetchAnswer(h, body)).body)!);
    }
    expect(ids.size).toBe(10);
    for (const id of ids) expect(id).toMatch(DECISION_ID);
  });
});

describe('IG-12 (HTTP): the decision ID comes from onScanRefused, or is fresh when it fails', () => {
  const REFUSED = '{"jsonrpc":"2.0","id":1,"method":"x","params":{"a":1,"a":2}}';
  const GIVEN = 'dec_GivenByTheRecord000000';

  it('IG-12 (HTTP): the ID onScanRefused resolves to is the one the answer carries, on both faces', async () => {
    const h = await startEdge({ onScanRefused: async () => GIVEN });
    const node = await send(h.port, { body: REFUSED });
    expect(node.body).toMatch(scanRefusal('duplicate_key', '1'));
    expect(decisionIdOf(node.body)).toBe(GIVEN);
    expect(decisionIdOf((await fetchAnswer(h, REFUSED)).body)).toBe(GIVEN);
  });

  const FAILING: Array<[string, HttpEdgeOptions['onScanRefused'], boolean]> = [
    ['is absent', undefined, false],
    [
      'throws',
      () => {
        throw new Error('record failed');
      },
      true,
    ],
    ['rejects', () => Promise.reject(new Error('record failed')), true],
    ['resolves to no decision ID', async () => 'not a decision id', false],
  ];

  it.each(FAILING)('IG-12 (HTTP): a callback that %s still gets a well-formed, fresh decision ID', async (_label, onScanRefused, warns) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const h = await startEdge({ onScanRefused });
    const answers = [(await send(h.port, { body: REFUSED })).body, (await fetchAnswer(h, REFUSED)).body];
    for (const body of answers) expect(body).toMatch(scanRefusal('duplicate_key', '1'));
    const ids = answers.map((b) => decisionIdOf(b)!);
    for (const id of ids) expect(id).toMatch(DECISION_ID);
    expect(ids[0]).not.toBe(ids[1]);
    expect(warn.mock.calls).toEqual(warns ? [['MCPack: a scan refusal could not be recorded; the request was refused.']] : []);
  });
});

describe('IG-13 (HTTP): signed vectors 1, 5, 29 and 30 end to end', () => {
  it('IG-13 (HTTP): vector 1 echoes 7, vector 5 echoes "abc", vector 29 (the hook) echoes 4, vector 30 (not JSON-RPC) echoes nothing', async () => {
    const h = await startEdge({ scan: (raw) => (Buffer.from(raw).equals(Buffer.from('{"id":4,"method":"x"}')) ? { ok: false } : { ok: true }) });
    const vectors: Array<[string, Buffer, string | RegExp]> = [
      ['1', Buffer.from('{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"a":1,"a":2}}', 'latin1'), scanRefusal('duplicate_key', '7')],
      ['5', Buffer.from(' \n {"method":"x" , "id" : "abc","p":[{"a":1,"a":2}]} \n ', 'latin1'), scanRefusal('duplicate_key', '"abc"')],
      ['29', Buffer.from('{"id":4,"method":"x"}', 'latin1'), scanRefusal('hook', '4')],
      ['30', Buffer.from('{"id":4}', 'latin1'), notJsonRpcAnswer(null)],
    ];
    for (const [n, body, expected] of vectors) {
      expectAnswer(`vector ${n}, node`, await send(h.port, { body }), 400, expected);
      expectAnswer(`vector ${n}, fetch`, await fetchAnswer(h, body), 400, expected);
    }
    expect(h.factoryCalls).toHaveLength(0);
  });
});

describe('IG-14 (HTTP): hostile ids are never echoed', () => {
  const withIdBytes = (id: Buffer): Buffer => Buffer.concat([Buffer.from('{"method":"x","id":'), id, Buffer.from(',"p":{"a":1,"a":2}}')]);
  it.each([
    ['a control byte', withIdBytes(Buffer.concat([Buffer.from('"a'), Buffer.from([0x0a]), Buffer.from('b"')]))],
    ['DEL', withIdBytes(Buffer.concat([Buffer.from('"a'), Buffer.from([0x7f]), Buffer.from('"')]))],
    ['a right-to-left override (U+202E as UTF-8)', withIdBytes(Buffer.concat([Buffer.from('"a'), Buffer.from([0xe2, 0x80, 0xae]), Buffer.from('b"')]))],
    ['a zero-width space (U+200B as UTF-8)', withIdBytes(Buffer.concat([Buffer.from('"a'), Buffer.from([0xe2, 0x80, 0x8b]), Buffer.from('b"')]))],
    ['129 bytes', withIdBytes(Buffer.from(`"${'a'.repeat(129)}"`))],
    ['a nested object', withIdBytes(Buffer.from('{"id":1}'))],
  ])('IG-14 (HTTP): an id with %s gives "id":null', async (_label, body) => {
    const h = await startEdge();
    expectAnswer('node', await send(h.port, { body }), 400, scanRefusal('duplicate_key', null));
    expectAnswer('fetch', await fetchAnswer(h, body), 400, scanRefusal('duplicate_key', null));
  });
});

describe('IG-15 (HTTP): no answer holds any input byte outside an echoed id (T-20-06-01)', () => {
  it('IG-15 (HTTP): 300 seeded refused bodies carrying a sentinel, through the fetch face', async () => {
    const SENTINEL = 'Sntl9q';
    const h = await startEdge({ scan: markHook });
    const cases = refusedCases(0x20_06_16, 300, SENTINEL);
    for (const c of cases) {
      const answer = await fetchAnswer(h, c.bytes);
      expect(answer.status, c.bytes.toString('latin1')).toBe(400);
      const parsed = JSON.parse(answer.body) as { id: unknown };
      expect(parsed.id === null ? null : JSON.stringify(parsed.id), c.bytes.toString('latin1')).toBe(c.echo);
      expect(answer.body.replace(`"id":${c.echo ?? 'null'}`, '"id":null'), c.bytes.toString('latin1')).not.toContain(SENTINEL);
    }
    expect(h.factoryCalls).toHaveLength(0);
  }, 60_000);
});

describe('IG-16 (HTTP): a JSON object that is not JSON-RPC gets MCPack\'s answer, not the SDK\'s', () => {
  it.each([
    ['no method', '{"jsonrpc":"2.0","id":11}', null],
    ['a wrong version', '{"jsonrpc":"1.0","id":12,"method":"tools/call"}', '12'],
    ['an unknown member', '{"jsonrpc":"2.0","id":13,"method":"ping","extra":1}', '13'],
    ['a non-integer id', '{"jsonrpc":"2.0","id":1.5,"method":"ping"}', null],
    ['no jsonrpc member', '{"id":"q","method":"ping"}', '"q"'],
  ])('IG-16 (HTTP): %s is refused at the edge, before the factory', async (_label, body, id) => {
    const h = await startEdge();
    expectAnswer('node', await send(h.port, { body }), 400, notJsonRpcAnswer(id));
    expectAnswer('fetch', await fetchAnswer(h, body), 400, notJsonRpcAnswer(id));
    expectAuthenticatedNotBuilt(h);
  });
});

describe('IG-17 (HTTP): the 401, 404, 405, 415 and 500 answers are byte-identical to 576920b', () => {
  it('IG-17 (HTTP): each answer, status, body and its headers', async () => {
    const h = await startEdge();
    const unauthorized = await send(h.port, { headers: { authorization: 'Bearer wrong' }, body: CALL_BODY });
    expect(unauthorized.status).toBe(401);
    expect(unauthorized.body).toBe('{"error":"invalid_token","error_description":"The access token is invalid."}');
    expect(unauthorized.headers['www-authenticate']).toBe(CHALLENGE_HEADER);
    const notFound = await send(h.port, { path: '/other', body: CALL_BODY });
    expect([notFound.status, notFound.body]).toEqual([404, '{"jsonrpc":"2.0","id":null,"error":{"code":-32000,"message":"Not found"}}']);
    const notAllowed = await send(h.port, { method: 'GET' });
    expect([notAllowed.status, notAllowed.body, notAllowed.headers.allow]).toEqual([
      405,
      '{"jsonrpc":"2.0","id":null,"error":{"code":-32000,"message":"Method not allowed"}}',
      'POST',
    ]);
    const media = await send(h.port, { headers: { 'content-type': 'text/plain' }, body: CALL_BODY });
    expect([media.status, media.body]).toEqual([
      415,
      '{"jsonrpc":"2.0","id":null,"error":{"code":-32000,"message":"Unsupported Media Type: Content-Type must be application/json"}}',
    ]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const broken = await startEdge({
      importNode: async () => ({
        toNodeHandler: () => async () => {
          throw new Error('adapter broke');
        },
      }),
    });
    const internal = await send(broken.port, { body: CALL_BODY });
    expect([internal.status, internal.body]).toEqual([500, '{"jsonrpc":"2.0","id":null,"error":{"code":-32603,"message":"Internal error"}}']);
    expect(warn).toHaveBeenCalledOnce();
  });
});

// ─── IG-9 ──────────────────────────────────────────────────────────────────────

describe('IG-9: the caller token never passes the edge (TM-02, D-17-19)', () => {
  const canaryAuthenticate = (canary: string): Authenticate => async (_endpoint, authorization) => {
    if (authorization === `Bearer ${canary}`) return ALICE;
    throw new Error('token refused');
  };

  it('IG-9: in the handler, Authorization is null, the token is the marker, and the principal is the one authenticate returned', async () => {
    const canary = newCanary();
    const h = await startEdge({ authenticate: canaryAuthenticate(canary) }, { spy: true });
    const reply = await send(h.port, { headers: { authorization: `Bearer ${canary}` }, body: CALL_BODY });
    expect(reply.status).toBe(200);
    expect(whoamiOf(reply)).toEqual({ era: 'legacy', authorization: null, token: REDACTED_TOKEN, subject: 'user:alice' });

    const handlerCtx = h.handlerContexts[0]!;
    expect(handlerCtx.http?.req?.headers.get('authorization')).toBeNull();
    expect(handlerCtx.http?.authInfo?.token).toBe(REDACTED_TOKEN);
    expect(principalFromAuthInfo(handlerCtx.http?.authInfo)).toBe(ALICE);

    const factoryCtx = h.factoryCalls[0]!;
    expect(factoryCtx.authInfo?.token).toBe(REDACTED_TOKEN);
    expect(principalFromAuthInfo(factoryCtx.authInfo)).toBe(ALICE);
    expect(factoryCtx.requestInfo?.headers.get('authorization')).toBeNull();

    // The canary is nowhere past the edge: not in what the factory, the handler or the adapter received.
    const pastTheEdge = { handler: handlerCtx.http, factory: factoryCtx, handedOff: h.edgeRequests };
    expect(deepContains(pastTheEdge, 'user:alice')).toBeDefined();
    expectNoCanary(pastTheEdge, canary);
  });

  it('IG-9: the same holds on the 2026-07-28 path, through a pinned SDK 2.x client', async () => {
    const canary = newCanary();
    const h = await startEdge({ authenticate: canaryAuthenticate(canary) }, { spy: true });
    const client = new Client({ name: 'sdk2-pinned', version: '1.0.0' }, { versionNegotiation: { mode: { pin: '2026-07-28' } } });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(h.url), { requestInit: { headers: { Authorization: `Bearer ${canary}` } } }),
    );
    cleanups.push(() => client.close());
    expect(await callWhoami(client)).toEqual({ era: 'modern', authorization: null, token: REDACTED_TOKEN, subject: 'user:alice' });
    const handlerCtx = h.handlerContexts[0]!;
    expect(principalFromAuthInfo(handlerCtx.http?.authInfo)).toBe(ALICE);
    expectNoCanary({ handler: handlerCtx.http, factories: h.factoryCalls, handedOff: h.edgeRequests }, canary);
  });
});

// ─── Fetch face ────────────────────────────────────────────────────────────────

/** A Request to the in-process fetch face; `undefined` header values are left out. */
function fetchRequest(
  opts: { method?: string; url?: string; headers?: Record<string, string | undefined>; body?: BodyInit | null } = {},
): Request {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries({ ...DEFAULT_HEADERS, ...opts.headers })) {
    if (value !== undefined) headers[name] = value;
  }
  const method = opts.method ?? 'POST';
  const body = opts.body === undefined ? (method === 'GET' || method === 'HEAD' ? null : CALL_BODY) : opts.body;
  return new Request(opts.url ?? RESOURCE, {
    method,
    headers,
    body,
    ...(body instanceof ReadableStream ? { duplex: 'half' } : {}),
  } as RequestInit);
}

interface ParityCase {
  label: string;
  method?: string;
  path?: string;
  headers?: Record<string, string | undefined>;
  body?: string;
  status: number;
  answer?: string;
}

const PARITY: ParityCase[] = [
  { label: 'IG-4: Host evil.example', headers: { host: 'evil.example' }, status: 403, answer: FORBIDDEN_BODY },
  { label: 'IG-4: Origin https://evil.example', headers: { origin: 'https://evil.example' }, status: 403, answer: FORBIDDEN_BODY },
  { label: 'IG-4: Origin null', headers: { origin: 'null' }, status: 403, answer: FORBIDDEN_BODY },
  { label: 'IG-5: GET on the endpoint', method: 'GET', status: 405, answer: METHOD_NOT_ALLOWED_BODY },
  { label: 'IG-5: DELETE on the endpoint', method: 'DELETE', status: 405, answer: METHOD_NOT_ALLOWED_BODY },
  { label: 'IG-5: an unknown path', path: '/other', status: 404, answer: NOT_FOUND_BODY },
  { label: 'IG-5: POST on the metadata path', path: '/.well-known/oauth-protected-resource/mcp', status: 405 },
  { label: 'IG-6: malformed JSON', body: '{bad json', status: 400, answer: PARSE_ERROR_BODY },
  { label: 'IG-6: text/plain', headers: { 'content-type': 'text/plain' }, status: 415, answer: UNSUPPORTED_MEDIA_TYPE_BODY },
  { label: 'IG-6: a JSON array', body: `[${CALL_BODY}]`, status: 400, answer: BATCH_REFUSED_BODY },
  { label: 'IG-6: an empty body', body: '', status: 400, answer: EMPTY_ANSWER },
  { label: 'IG-6: a JSON primitive', body: '42', status: 400, answer: notJsonRpcAnswer(null) },
  { label: 'IV-14: a refused token', headers: { authorization: 'Bearer wrong' }, status: 401, answer: CHALLENGE_BODY },
  { label: 'IV-14: no token', headers: { authorization: undefined }, status: 401, answer: CHALLENGE_BODY },
];

describe('fetch face: the same answers as the Node face', () => {
  it.each(PARITY)('fetch face parity: $label → $status', async (c) => {
    const h = await startEdge();
    const node = await send(h.port, { method: c.method, path: c.path ?? '/mcp', headers: c.headers, body: c.body ?? (c.method === undefined ? CALL_BODY : undefined) });
    const fetched = await h.edge.fetch(
      fetchRequest({ method: c.method, url: `http://127.0.0.1${c.path ?? '/mcp'}`, headers: c.headers, body: c.body }),
    );
    const fetchedBody = await fetched.text();
    expect(node.status).toBe(c.status);
    expect(fetched.status).toBe(c.status);
    expect(fetchedBody).toBe(node.body);
    if (c.answer !== undefined) expect(fetchedBody).toBe(c.answer);
    for (const name of ['allow', 'www-authenticate', 'content-type']) {
      expect(fetched.headers.get(name) ?? undefined).toBe(node.headers[name]);
    }
    expect(h.factoryCalls).toHaveLength(0);
  });

  it('fetch face parity: GET on the metadata path serves the same document', async () => {
    const h = await startEdge();
    const node = await send(h.port, { method: 'GET', path: '/.well-known/oauth-protected-resource/mcp' });
    const fetched = await h.edge.fetch(fetchRequest({ method: 'GET', url: METADATA_URL, headers: { authorization: undefined } }));
    expect(fetched.status).toBe(200);
    expect(fetched.headers.get('content-type')).toBe('application/json');
    expect(await fetched.text()).toBe(node.body);
  });

  it('fetch face parity: IG-1 a Content-Length over the limit gets 413 without reading the body', async () => {
    const h = await startEdge();
    let pulled = 0;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulled++;
          controller.enqueue(new Uint8Array(1));
        },
        cancel() {
          cancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    const fetched = await h.edge.fetch(fetchRequest({ headers: { 'content-length': '5000000' }, body }));
    expect(fetched.status).toBe(413);
    expect(fetched.headers.get('connection')).toBe('close');
    expect(await fetched.text()).toBe(TOO_LARGE_BODY);
    await new Promise((resolve) => setTimeout(resolve, 10));
    // Refused from the header: the body was never pulled, only cancelled.
    expect(pulled).toBe(0);
    expect(cancelled).toBe(true);
    expectUntouched(h);
  });

  it.each(['abc', '-1', '1e3'])('fetch face parity: IG-1 a Content-Length of %s is refused as too large', async (value) => {
    const h = await startEdge();
    const fetched = await h.edge.fetch(fetchRequest({ headers: { 'content-length': value } }));
    expect(fetched.status).toBe(413);
  });

  it('fetch face parity: a valid call gets the same 200 and the same handler view as the Node face', async () => {
    const h = await startEdge();
    const node = await send(h.port, { body: CALL_BODY });
    const fetched = await h.edge.fetch(fetchRequest({ headers: { 'content-length': String(CALL_BODY.length) } }));
    expect(node.status).toBe(200);
    expect(fetched.status).toBe(200);
    expect(whoamiOf({ status: 200, headers: {}, body: await fetched.text() })).toEqual(whoamiOf(node));
    const handlerCtx = h.handlerContexts[1]!;
    expect(handlerCtx.http?.req?.headers.get('authorization')).toBeNull();
    expect(principalFromAuthInfo(handlerCtx.http?.authInfo)).toBe(ALICE);
    // The edge passed parsedBody, so the SDK never read the body of the Request it was given.
    expect(handlerCtx.http?.req?.bodyUsed).toBe(false);
  });

  it('fetch face (17-15 F1): the forwarded Request has no body and no content-length, and the SDK still gets the parsed arguments', async () => {
    const seen: Array<{ args: unknown; req: Request | undefined }> = [];
    const h = await startEdge({
      factory: () => {
        const server = new Server({ name: 'args-server', version: '1.0.0' }, { capabilities: { tools: {} } });
        server.setRequestHandler('tools/call', async (request, handlerCtx) => {
          seen.push({ args: request.params.arguments, req: handlerCtx.http?.req });
          return { content: [{ type: 'text' as const, text: 'ok' }] };
        });
        return server;
      },
    });
    const args = { customer_id: 'cus_1', amount: 1001, nested: { list: [1, 'é', null, { deep: true }] } };
    const body = JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'echo', arguments: args } });
    const reply = await h.edge.fetch(fetchRequest({ headers: { 'content-length': String(Buffer.byteLength(body)) }, body }));

    expect(reply.status).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.args).toEqual(args);
    const forwarded = seen[0]!.req!;
    expect(forwarded.method).toBe('POST');
    expect(forwarded.body).toBeNull();
    expect(forwarded.headers.get('content-length')).toBeNull();
    expect(forwarded.headers.get('authorization')).toBeNull();
    expect(forwarded.headers.get('content-type')).toBe('application/json');
  });

  it('fetch face: a POST with no body at all gets 400 with the empty-body refusal (never forwarded without parsedBody)', async () => {
    const h = await startEdge();
    const request = fetchRequest({ body: null });
    expect(request.body).toBeNull();
    const reply = await h.edge.fetch(request);
    expect(reply.status).toBe(400);
    expect(await reply.text()).toBe(EMPTY_ANSWER);
    expectAuthenticatedNotBuilt(h);
  });

  it('fetch face: a Request without a Host header is checked against its URL host', async () => {
    const h = await startEdge();
    expect((await h.edge.fetch(fetchRequest({ url: 'http://evil.example/mcp' }))).status).toBe(403);
    expect((await h.edge.fetch(fetchRequest({ url: 'http://localhost:9/mcp' }))).status).toBe(200);
  });

  it('fetch face: a pinned SDK 2.x client works through the fetch face (2026-07-28)', async () => {
    const h = await startEdge();
    const client = new Client({ name: 'sdk2-pinned', version: '1.0.0' }, { versionNegotiation: { mode: { pin: '2026-07-28' } } });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(RESOURCE), {
        ...AUTH_INIT,
        fetch: (input, init) => h.edge.fetch(new Request(input, init)),
      }),
    );
    cleanups.push(() => client.close());
    expect(client.getNegotiatedProtocolVersion()).toBe('2026-07-28');
    expect(await callWhoami(client)).toEqual({ era: 'modern', authorization: null, token: REDACTED_TOKEN, subject: 'user:alice' });
    expect(h.handlerContexts.at(-1)?.http?.req?.bodyUsed).toBe(false);
  });

  it('fetch face: a streamed body over the limit gets 413 and the stream is cancelled', async () => {
    const LIMIT = 256 * 1024;
    const h = await startEdge({ maxBodyBytes: LIMIT });
    let enqueued = 0;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        enqueued += 64 * 1024;
        controller.enqueue(new Uint8Array(64 * 1024));
      },
      cancel() {
        cancelled = true;
      },
    });
    const fetched = await h.edge.fetch(fetchRequest({ body }));
    expect(fetched.status).toBe(413);
    expect(await fetched.text()).toBe(TOO_LARGE_BODY);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(cancelled).toBe(true);
    expect(enqueued).toBeLessThanOrEqual(LIMIT + 3 * 64 * 1024);
    expectAuthenticatedNotBuilt(h);
  });

  it('fetch face: one-byte chunks are read into one buffer that grows geometrically up to the limit', async () => {
    const LIMIT = 256 * 1024;
    const h = await startEdge({ maxBodyBytes: LIMIT });
    const bytes = Buffer.from(CALL_BODY.padEnd(200_000, ' '));
    let index = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (index === bytes.length) controller.close();
        else controller.enqueue(bytes.subarray(index, ++index));
      },
    });
    const allocations = allocationsFrom('transport/http-edge');
    let fetched: Response;
    try {
      fetched = await h.edge.fetch(fetchRequest({ body }));
    } finally {
      allocations.restore();
    }
    expect(fetched.status).toBe(200);
    expect(allocations.sizes).toEqual([16384, 32768, 65536, 131072, 262144]);
  });

  it('fetch face: a chunk that is not a Uint8Array is refused with 400 and the stream cancelled', async () => {
    const h = await startEdge();
    let cancelled = false;
    const body = new ReadableStream<unknown>({
      start(controller) {
        controller.enqueue('{"jsonrpc":"2.0"}');
      },
      cancel() {
        cancelled = true;
      },
    });
    const fetched = await h.edge.fetch(fetchRequest({ body: body as ReadableStream<Uint8Array> }));
    expect(fetched.status).toBe(400);
    expect(await fetched.text()).toBe(UNREADABLE_ANSWER);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(cancelled).toBe(true);
    expectAuthenticatedNotBuilt(h);
  });

  it('fetch face: a stream that errors, or a body already locked, is refused with 400', async () => {
    const h = await startEdge();
    const failing = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new Error('client went away'));
      },
    });
    expect((await h.edge.fetch(fetchRequest({ body: failing }))).status).toBe(400);
    const locked = fetchRequest();
    locked.body?.getReader();
    const reply = await h.edge.fetch(locked);
    expect(reply.status).toBe(400);
    expect(await reply.text()).toBe(UNREADABLE_ANSWER);
    expectAuthenticatedNotBuilt(h);
  });

  it('fetch face: a cancel that rejects still answers 413 at once', async () => {
    const h = await startEdge({ maxBodyBytes: 8 });
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(16));
      },
      cancel() {
        throw new Error('cannot cancel');
      },
    });
    expect((await h.edge.fetch(fetchRequest({ body }))).status).toBe(413);
  });

  it('fetch face: after close it answers 500 with a fixed body and warns once', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const h = await startEdge();
    await h.edge.close();
    for (let i = 0; i < 2; i++) {
      const reply = await h.edge.fetch(fetchRequest());
      expect(reply.status).toBe(500);
      expect(await reply.text()).toBe(INTERNAL_ERROR_BODY);
    }
    expect(warn).toHaveBeenCalledExactlyOnceWith('MCPack: the HTTP edge could not answer a request.');
  });
});

// ─── Expect: 100-continue (17-08 review follow-up) ─────────────────────────────

const CONTINUE_LINE = 'HTTP/1.1 100 Continue\r\n\r\n';

/** The first complete answer in `raw` (a Content-Length or a chunked body), or undefined while it is incomplete. */
function finalAnswer(raw: string): { status: number; body: string } | undefined {
  const end = raw.indexOf('\r\n\r\n');
  if (end === -1) return undefined;
  const head = raw.slice(0, end);
  let rest = raw.slice(end + 4);
  if (!/transfer-encoding: chunked/i.test(head)) {
    const length = Number(/content-length: (\d+)/i.exec(head)?.[1] ?? 0);
    return rest.length < length ? undefined : { status: statusOf(raw), body: rest.slice(0, length) };
  }
  let body = '';
  for (;;) {
    const line = rest.indexOf('\r\n');
    if (line === -1) return undefined;
    const size = parseInt(rest.slice(0, line), 16);
    if (size === 0) return { status: statusOf(raw), body };
    if (rest.length < line + 2 + size + 2) return undefined;
    body += rest.slice(line + 2, line + 2 + size);
    rest = rest.slice(line + 2 + size + 2);
  }
}

/**
 * Sends a request head with `Expect: 100-continue` and no body on a raw socket. When
 * `100 Continue` arrives, `onContinue` runs and `body` (if given) is sent. Resolves
 * once a final answer is complete, or with what came so far after `waitMs`.
 */
function expectContinueExchange(
  port: number,
  opts: { authorization?: string; host?: string; contentType?: string; contentLength?: number; body?: string; onContinue?: () => void },
  waitMs = 3_000,
): Promise<{ received: string; continued: boolean; final?: { status: number; body: string } }> {
  const length = opts.contentLength ?? Buffer.byteLength(opts.body ?? CALL_BODY);
  const head =
    'POST /mcp HTTP/1.1\r\n' +
    `Host: ${opts.host ?? '127.0.0.1'}\r\n` +
    `Content-Type: ${opts.contentType ?? 'application/json'}\r\n` +
    'Accept: application/json, text/event-stream\r\n' +
    (opts.authorization === undefined ? '' : `Authorization: ${opts.authorization}\r\n`) +
    `Content-Length: ${length}\r\n` +
    'Expect: 100-continue\r\n\r\n';
  return new Promise((resolve) => {
    const socket = connect(port, '127.0.0.1');
    cleanups.push(() => socket.destroy());
    let received = '';
    let continued = false;
    const timer = setTimeout(() => resolve({ received, continued }), waitMs);
    socket.setEncoding('latin1');
    socket.on('error', () => {});
    socket.on('data', (data: string) => {
      received += data;
      if (!continued && received.startsWith(CONTINUE_LINE)) {
        continued = true;
        opts.onContinue?.();
        if (opts.body !== undefined) socket.write(opts.body);
      }
      const final = finalAnswer(continued ? received.slice(CONTINUE_LINE.length) : received);
      if (final !== undefined && final.status !== 100) {
        clearTimeout(timer);
        resolve({ received, continued, final });
      }
    });
    socket.write(head);
  });
}

describe('Expect: 100-continue: the body is asked for only after authentication', () => {
  it.each([
    ['no token', undefined],
    ['a refused token', 'Bearer wrong'],
  ])('100-continue: with %s, the 401 comes without any 100 Continue and the body is never read', async (_label, authorization) => {
    const h = await startEdge();
    reader.calls = 0;
    const outcome = await expectContinueExchange(h.port, { authorization, contentLength: 4 * 1024 * 1024 });
    expect(outcome.continued).toBe(false);
    expect(outcome.received.startsWith('HTTP/1.1 401 ')).toBe(true);
    expect(outcome.received).not.toContain(' 100 ');
    expect(outcome.final).toEqual({ status: 401, body: CHALLENGE_BODY });
    expect(reader.calls).toBe(0);
    expect(h.authenticate).toHaveBeenCalledTimes(1);
    expect(h.factoryCalls).toHaveLength(0);
  });

  it('100-continue: with a valid token, 100 Continue comes only after authenticate has finished; then the body is read and answered', async () => {
    let authenticated = false;
    const authenticate = vi.fn<Authenticate>(async (_endpoint, authorization) => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      if (authorization !== 'Bearer good') throw new Error('token refused');
      authenticated = true;
      return ALICE;
    });
    const h = await startEdge({ authenticate });
    reader.calls = 0;
    const atContinue: { authenticated?: boolean; reads?: number } = {};
    const outcome = await expectContinueExchange(h.port, {
      authorization: 'Bearer good',
      body: CALL_BODY,
      onContinue: () => {
        atContinue.authenticated = authenticated;
        atContinue.reads = reader.calls;
      },
    });
    expect(outcome.continued).toBe(true);
    expect(atContinue).toEqual({ authenticated: true, reads: 1 });
    expect(outcome.final?.status).toBe(200);
    expect(sseMessage(outcome.final!.body).result?.content[0]?.text).toContain('user:alice');
    expect(authenticate).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a foreign Host', { host: 'evil.example', authorization: 'Bearer good' }, 403],
    ['text/plain', { contentType: 'text/plain', authorization: 'Bearer good' }, 415],
    ['a declared length over the limit', { contentLength: 8 * 1024 * 1024, authorization: 'Bearer good' }, 413],
  ] as const)('100-continue: %s is refused without any 100 Continue', async (_label, opts, status) => {
    const h = await startEdge();
    reader.calls = 0;
    const outcome = await expectContinueExchange(h.port, opts);
    expect(outcome.continued).toBe(false);
    expect(outcome.final?.status).toBe(status);
    expect(reader.calls).toBe(0);
    expectUntouched(h);
  });

  it('100-continue: a plain node:http server running edge.listener keeps Node\'s automatic 100 Continue', async () => {
    const h = await startEdge();
    const { createServer } = await import('node:http');
    const plain = createServer((req, res) => void h.edge.listener(req, res));
    await new Promise<void>((resolve) => plain.listen(0, '127.0.0.1', () => resolve()));
    cleanups.push(async () => {
      plain.closeAllConnections();
      await new Promise<void>((resolve) => plain.close(() => resolve()));
    });
    const outcome = await expectContinueExchange((plain.address() as AddressInfo).port, { authorization: undefined, contentLength: 1024 });
    // Node answered 100 before the edge ran; the edge still refused without reading.
    expect(outcome.continued).toBe(true);
    expect(outcome.final?.status).toBe(401);
  });
});

// ─── 413: a client still uploading receives the whole answer (17-08 review follow-up) ─

/**
 * A chunked upload of `totalBytes` on a raw socket that resolves with the first whole
 * answer it receives (without waiting for the connection to close), or with what came
 * so far once the connection closes.
 */
function chunkedUploadRaw(port: number, totalBytes: number, headers: Record<string, string>): Promise<{ status: number; body: string } | { error: string }> {
  return new Promise((resolve) => {
    const socket = connect(port, '127.0.0.1');
    cleanups.push(() => socket.destroy());
    let received = '';
    let done = false;
    const finish = (outcome: { status: number; body: string } | { error: string }): void => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(outcome);
    };
    socket.setEncoding('latin1');
    socket.on('data', (data: string) => {
      received += data;
      const answer = finalAnswer(received);
      if (answer !== undefined) finish(answer);
    });
    socket.on('error', () => {});
    socket.on('close', () => finish(received === '' ? { error: 'nothing received' } : { error: `incomplete: ${received.length} bytes` }));
    const head = Object.entries(headers)
      .map(([name, value]) => `${name}: ${value}\r\n`)
      .join('');
    socket.write(`POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: chunked\r\n${head}\r\n`);
    const piece = 'a'.repeat(64 * 1024);
    const frame = `${piece.length.toString(16)}\r\n${piece}\r\n`;
    let sent = 0;
    const pump = (): void => {
      while (!done && sent < totalBytes) {
        sent += piece.length;
        if (!socket.write(frame)) {
          socket.once('drain', pump);
          return;
        }
      }
      if (!done) socket.write('0\r\n\r\n');
    };
    pump();
  });
}

describe('413: a client still uploading its body receives the whole 413', () => {
  const LIMIT = 64 * 1024;
  const UPLOAD = DEFAULT_MAX_MESSAGE_BYTES;
  const TOO_LARGE_ANSWER = { status: 413, body: TOO_LARGE_BODY };

  it('413 (240 of 240): a declared length over the limit and a chunked body that passes it mid-read both reach every client whole', async () => {
    const h = await startEdge({ maxBodyBytes: LIMIT });
    const outcomes: unknown[] = [];
    // 120 uploads that declare 4 MiB: refused from the header, before authentication.
    for (const client of ['node http', 'fetch', 'raw socket'] as const) {
      for (let i = 0; i < 40; i++) outcomes.push(await sendBigBody(client, h.port, { authorization: undefined }, UPLOAD));
    }
    // 120 authenticated chunked uploads of 4 MiB: refused once the edge has read just past the limit.
    for (let i = 0; i < 60; i++) {
      const { status, body } = await postChunked(h.port, UPLOAD, 64 * 1024);
      outcomes.push({ status, body });
    }
    for (let i = 0; i < 60; i++) outcomes.push(await chunkedUploadRaw(h.port, UPLOAD, DEFAULT_HEADERS));
    const whole = outcomes.filter((outcome) => {
      const answer = outcome as { status?: number; body?: string };
      return answer.status === TOO_LARGE_ANSWER.status && answer.body === TOO_LARGE_ANSWER.body;
    }).length;
    expect({ whole, of: outcomes.length }).toEqual({ whole: 240, of: 240 });
    expect(h.factoryCalls).toHaveLength(0);
  }, 120_000);

  it('413: after a mid-read 413 the request stays paused: no more body reaches JavaScript, and the socket closes within the linger', async () => {
    const h = await startEdge({ maxBodyBytes: LIMIT });
    const counter = countBodyBytes(h.server);
    const serverClosed = new Promise<number>((resolve) =>
      h.server.once('connection', (socket) => socket.once('close', () => resolve(performance.now()))),
    );
    const socket = connect(h.port, '127.0.0.1');
    cleanups.push(() => socket.destroy());
    socket.on('error', () => {});
    let received = '';
    socket.setEncoding('latin1');
    const answered = new Promise<number>((resolve) =>
      socket.on('data', (data: string) => {
        received += data;
        if (finalAnswer(received) !== undefined) resolve(performance.now());
      }),
    );
    const head = Object.entries(DEFAULT_HEADERS)
      .map(([name, value]) => `${name}: ${value}\r\n`)
      .join('');
    socket.write(`POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: chunked\r\n${head}\r\n`);
    const piece = 'a'.repeat(64 * 1024);
    // Keep sending, never closing our side, well past the limit.
    for (let i = 0; i < 64; i++) socket.write(`${piece.length.toString(16)}\r\n${piece}\r\n`);
    const answeredAt = await answered;
    expect(finalAnswer(received)).toEqual(TOO_LARGE_ANSWER);
    const readAtAnswer = counter.bytes;
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(counter.bytes).toBe(readAtAnswer);
    expect(counter.bytes).toBeLessThanOrEqual(LIMIT + 64 * 1024);
    // The server destroyed its socket itself, after lingering, since this client never closes.
    const closedAt = await serverClosed;
    expect(closedAt - answeredAt).toBeGreaterThanOrEqual(1_500);
    expect(closedAt - answeredAt).toBeLessThan(5_000);
  }, 15_000);

  it('413: a later request on the closing connection is never served (W3-M1 guard kept)', async () => {
    const h = await startEdge({ maxBodyBytes: 64 });
    const seen = watchRequests(h.server);
    const { received } = await laterRequestOnClosingSocket(
      h.server,
      h.port,
      rawRequest({ body: CALL_BODY.padEnd(65, ' ') }),
      rawRequest({ body: CALL_BODY }),
    );
    const answers = wholeAnswers(received);
    expect(answers).toEqual([TOO_LARGE_ANSWER]);
    expect(h.factoryCalls).toHaveLength(0);
    expect(h.authenticate).not.toHaveBeenCalled();
    // The later request, if Node parsed it at all, got no answer.
    for (const { res } of seen.slice(1)) expect(res.headersSent).toBe(false);
  });
});
