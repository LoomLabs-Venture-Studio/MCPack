/**
 * Roadmap success criterion 1 end to end (plan 17-17): two principals with
 * different roles, both protocol eras, both transports, both modes.
 *
 * - IE-1: principals mapped to `alpha` and `beta` run concurrently through
 *   every client kind (SDK 2.x pinned to 2026-07-28, SDK 2.x in legacy mode,
 *   SDK 1.x) over stdio and Streamable HTTP, in build mode and in wrap mode
 *   around an SDK 2.x `McpServer`. Each sees and calls only its own role's
 *   tools; the other role's tools are `Unknown tool: <name>`, directly and
 *   through `call_tool`.
 * - IH-2 (e2e): a handle minted for one principal is answered for another
 *   exactly like an unknown handle (TM-07).
 * - IH-4 (e2e): two clients of one principal each get schemas delivered;
 *   stdio's implicit session elides per connection (TM-08).
 * - IE-2: identity comes from the token (HTTP) or the static principal
 *   (stdio), never from `clientInfo`; no `Mcp-Session-Id` is minted (TM-58).
 * - IE-3 (eras part): a client of any era without a token cannot initialize.
 * - IE-4: `server/discover` is answered over HTTP and over stdio.
 * - IE-5: the index is built once per app, however many requests and
 *   connections it serves (D-17-05).
 * - IE-11: `tools/list` is exactly `search_tools` and `call_tool` for a mapped
 *   principal, an unmapped principal and an `allowAll` app, in both eras.
 * - MT-9 (watch; 21A-21b): every client kind, over stdio and HTTP, direct and
 *   through `call_tool`: the wrapped server receives the caller's extension
 *   key as sent and none of MCPack's own keys the caller forged. These apps
 *   give no `config.enforce`, so they run in watch mode; enforce's half is
 *   `test/meta-wire.test.ts`.
 * - MT-5 (21A-22): a tool's progress (build mode's `ctx.reportProgress`, a wrapped server's notifications) reaches an
 *   SDK 2.x client under the client's own token in both eras, over stdio and HTTP, direct and through `call_tool`.
 *
 * Every client connect asserts its negotiated protocol (test/support/clients.ts),
 * so a silent era fallback fails the test (F-7). Every token is minted per run
 * from in-memory keys; none is recorded.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AddressInfo } from 'node:net';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { McpServer } from '@modelcontextprotocol/server';
import { createOidcVerifier } from '../packages/mcpack-oidc/src/index.js';
import type { StaticPrincipalConfig } from '../src/identity/config.js';
import { buildIndex } from '../src/index-builder.js';
import { createMCPackServer, mcpack } from '../src/index.js';
import type { MCPackConfig, MCPackHttpListener, MCPackServer } from '../src/types.js';
import { CLIENT_KINDS, EXPECTED_PROTOCOL, SDK1_HTTP_AVAILABLE, connectHttp, connectStdio } from './support/clients.js';
import type { ClientKind, ConnectedClient, HttpConnectOptions, SearchResponse, ToolResult } from './support/clients.js';
import { AUDIENCE_MCP, startIssuerServer } from './support/identity-kit.js';
import type { IssuerServer, TestIssuer } from './support/identity-kit.js';
import { notJsonRpcAnswer } from './support/ingress-answers.js';
import { createStdioPair } from './support/line-transport.js';

// IE-5 counts index builds; the real builder still runs.
vi.mock('../src/index-builder.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/index-builder.js')>();
  return { ...actual, buildIndex: vi.fn(actual.buildIndex) };
});

// ─── Fixture ───────────────────────────────────────────────────────────────────

type Mode = 'build' | 'wrap';
type Transport = 'stdio' | 'http';

const MODES: readonly Mode[] = ['build', 'wrap'];
const TRANSPORTS: readonly Transport[] = ['stdio', 'http'];

/** Every tool shares the word "widget", so one query ranks all three. */
const TOOLS = [
  { name: 'a1', description: 'Widget alpha report one' },
  { name: 'a2', description: 'Widget alpha report two' },
  { name: 'b1', description: 'Widget beta ledger' },
] as const;

const ROLES: MCPackConfig['roles'] = {
  alpha: { tools: ['a1', 'a2'] },
  beta: { tools: ['b1'] },
};

/** What each role may see and call, and what it must not. */
const OWN: Readonly<Record<'alpha' | 'beta', readonly string[]>> = { alpha: ['a1', 'a2'], beta: ['b1'] };
const FOREIGN: Readonly<Record<'alpha' | 'beta', readonly string[]>> = { alpha: ['b1'], beta: ['a1', 'a2'] };

const SURFACE = ['search_tools', 'declare_intent', 'call_tool'];
const QUERY = { query: 'widget report ledger', limit: 10 };

function staticPrincipal(subject: string, role: string): StaticPrincipalConfig {
  return { issuer: 'static', subject, tenant: 'local', userKey: JSON.stringify(['static', subject]), role };
}

let issuers: IssuerServer;
let issuer: TestIssuer;
let verifier: Awaited<ReturnType<typeof createOidcVerifier>>;

const destroys: Array<() => void> = [];
const listeners: MCPackHttpListener[] = [];
const openClients: ConnectedClient[] = [];

/** The identity block every HTTP app uses: one kit issuer, person claim `oid`. */
function httpIdentity(): NonNullable<MCPackConfig['identity']> {
  return {
    issuers: [{ issuer: issuer.issuer, namespace: 'kit', tenant: 'single', person: { claim: 'oid' } }],
    resources: { mcp: AUDIENCE_MCP },
    verifier,
  };
}

/** alice → alpha, bob → beta; carol and anyone else get no role. */
function roleMapping(): MCPackConfig['roleMapping'] {
  return [
    { when: { issuer: issuer.issuer, subject: 'alice' }, role: 'alpha' },
    { when: { issuer: issuer.issuer, subject: 'bob' }, role: 'beta' },
  ];
}

/** The `_meta` each wrapped tool run received (`ctx.mcpReq._meta`), by tool name (MT-9). */
const wrappedMeta: Array<{ tool: string; meta: unknown }> = [];

/** An SDK 2.x `McpServer` with the same three tools, for wrap mode. */
function makeMcpServer(): McpServer {
  const server = new McpServer({ name: 'eras-wrapped', version: '1.0.0' });
  for (const { name, description } of TOOLS) {
    server.registerTool(name, { description }, async (ctx) => {
      wrappedMeta.push({ tool: name, meta: ctx.mcpReq._meta });
      return { content: [{ type: 'text', text: `ran ${name}` }] };
    });
  }
  return server;
}

/** One app in `mode` with `config` (roles, identity, role mapping). */
async function makeApp(mode: Mode, config: MCPackConfig): Promise<MCPackServer> {
  const app =
    mode === 'build'
      ? await createMCPackServer({
          name: 'eras-build',
          version: '1.0.0',
          tools: TOOLS.map(({ name, description }) => ({
            name,
            description,
            inputSchema: { type: 'object' as const, properties: {} },
            handler: () => `ran ${name}`,
          })),
          ...config,
        })
      : await mcpack(makeMcpServer(), config);
  destroys.push(() => app.handle.destroy());
  return app;
}

/** Listen on 127.0.0.1:0 and return the endpoint URL. */
async function listen(app: MCPackServer): Promise<URL> {
  const listener = await app.createHttpListener({ allowedHosts: ['127.0.0.1'] });
  listeners.push(listener);
  await new Promise<void>((resolve) => listener.server.listen(0, '127.0.0.1', () => resolve()));
  return new URL(`http://127.0.0.1:${(listener.server.address() as AddressInfo).port}/mcp`);
}

function mint(subject: string): string {
  return issuer.mint({ sub: subject, oid: `person-${subject}` });
}

interface Apps {
  /** One HTTP app; alice and bob reach it with their own tokens. */
  readonly url: URL;
  readonly http: MCPackServer;
  /** Two stdio apps differing only in `identity.static`. */
  readonly stdio: { readonly alpha: MCPackServer; readonly beta: MCPackServer };
}

const apps = new Map<Mode, Apps>();
let allowAllUrl: URL;
let allowAllStdio: MCPackServer;

beforeAll(async () => {
  issuers = await startIssuerServer();
  issuer = issuers.addIssuer('kit');
  verifier = await createOidcVerifier({
    issuers: [{ issuer: issuer.issuer, audiences: [AUDIENCE_MCP] }],
    allowInsecureLocalhost: true,
  });
  for (const mode of MODES) {
    const http = await makeApp(mode, { roles: ROLES, roleMapping: roleMapping(), identity: httpIdentity() });
    const alpha = await makeApp(mode, { roles: ROLES, identity: { static: staticPrincipal('operator-a', 'alpha') } });
    const beta = await makeApp(mode, { roles: ROLES, identity: { static: staticPrincipal('operator-b', 'beta') } });
    apps.set(mode, { url: await listen(http), http, stdio: { alpha, beta } });
  }
  const allowAllHttp = await makeApp('build', { allowAll: true, identity: httpIdentity() });
  allowAllUrl = await listen(allowAllHttp);
  allowAllStdio = await makeApp('build', { allowAll: true });
});

afterAll(async () => {
  for (const client of openClients.splice(0)) await client.close().catch(() => undefined);
  for (const listener of listeners.splice(0)) await listener.close();
  for (const destroy of destroys.splice(0)) destroy();
  await issuers?.close();
});

// ─── Helpers ───────────────────────────────────────────────────────────────────

function appsFor(mode: Mode): Apps {
  const found = apps.get(mode);
  if (found === undefined) throw new Error(`no apps for ${mode}`);
  return found;
}

/** Connect and remember the client so afterAll closes it if a test fails. */
async function track(connecting: Promise<ConnectedClient>): Promise<ConnectedClient> {
  const client = await connecting;
  openClients.push(client);
  return client;
}

/** An HTTP client that records every response's Mcp-Session-Id header into `sessionIds`. */
function http(kind: ClientKind, url: URL, token: string | undefined, sessionIds: Array<string | null>, opts: HttpConnectOptions = {}) {
  return track(connectHttp(kind, url, token, { ...opts, onResponse: (response) => sessionIds.push(response.headers.get('mcp-session-id')) }));
}

function stdio(kind: ClientKind, app: MCPackServer, opts?: { clientInfo?: { name: string; version: string } }) {
  return track(connectStdio(kind, (io) => app.serveStdio(io), opts));
}

/** Skip the SDK 1.x HTTP cell on SDK 1.x versions without a Streamable HTTP client (CI's 1.0.0 floor). */
function sdk1HttpMissing(kind: ClientKind, transport: Transport): boolean {
  return kind === 'sdk1' && transport === 'http' && !SDK1_HTTP_AVAILABLE;
}

function unknownTool(name: string): ToolResult {
  return { content: [{ type: 'text', text: `Unknown tool: ${name}` }], isError: true };
}

function names(response: SearchResponse): string[] {
  return response.tools.map((tool) => tool.name).sort();
}

/** Every result in full: no `{ loaded: true }` reference. */
function expectFull(response: SearchResponse, expected: readonly string[]): void {
  expect(names(response)).toEqual([...expected].sort());
  for (const tool of response.tools) {
    expect(tool.loaded).toBe(false);
    expect(tool.schema).toMatchObject({ name: tool.name });
  }
}

/**
 * `result` equals `expected` apart from the 2026-07-28 envelope: a
 * 2026-07-28 client's results carry `_meta` with exactly the server info, a
 * 2025-era client's carry none.
 */
function expectResult(client: ConnectedClient, result: ToolResult, expected: ToolResult): void {
  const { _meta: meta, ...rest } = result;
  expect(rest).toEqual(expected);
  if (client.kind === 'sdk2-modern') expect(Object.keys(meta ?? {})).toEqual(['io.modelcontextprotocol/serverInfo']);
  else expect(meta).toBeUndefined();
}

/** One principal's whole IE-1 run on an already-connected client. */
async function runPrincipal(client: ConnectedClient, role: 'alpha' | 'beta'): Promise<void> {
  expect(client.protocol).toBe(EXPECTED_PROTOCOL[client.kind]);
  expect(await client.listTools()).toEqual(SURFACE);

  const found = await client.search(QUERY);
  expect(names(found)).toEqual([...OWN[role]].sort());
  expect(found.total_available).toBe(OWN[role].length);

  for (const tool of OWN[role]) {
    const ran = { content: [{ type: 'text', text: `ran ${tool}` }] };
    expectResult(client, await client.call(tool), ran);
    expectResult(client, await client.call('call_tool', { name: tool, arguments: {} }), ran);
  }
  for (const tool of FOREIGN[role]) {
    expectResult(client, await client.call(tool), unknownTool(tool));
    expectResult(client, await client.call('call_tool', { name: tool, arguments: {} }), unknownTool(tool));
  }
  // A name no role has gets the same answer (the denial is opaque).
  expectResult(client, await client.call('z9'), unknownTool('z9'));
}

// ─── IE-1: two principals, four ways, both modes ───────────────────────────────

const MATRIX = TRANSPORTS.flatMap((transport) => CLIENT_KINDS.map((kind) => [transport, kind] as const));

describe.each(MODES)('SC1 in %s mode', (mode) => {
  it.for(MATRIX)(
    'IE-1: over %s with an %s client, alpha and beta run concurrently and each sees and calls only its own tools',
    async ([transport, kind], { skip }) => {
      if (sdk1HttpMissing(kind, transport)) return skip();
      const { url, stdio: stdioApps } = appsFor(mode);
      const sessionIds: Array<string | null> = [];
      const [alpha, beta] = await Promise.all(
        transport === 'http'
          ? [http(kind, url, mint('alice'), sessionIds), http(kind, url, mint('bob'), sessionIds)]
          : [stdio(kind, stdioApps.alpha), stdio(kind, stdioApps.beta)],
      );
      await Promise.all([runPrincipal(alpha, 'alpha'), runPrincipal(beta, 'beta')]);
      await Promise.all([alpha.close(), beta.close()]);
      if (transport === 'http') {
        expect(sessionIds.length).toBeGreaterThan(0);
        expect(sessionIds.every((id) => id === null)).toBe(true);
      }
    },
  );
});

// ─── IH-2 / IH-4: handles end to end ───────────────────────────────────────────

describe('session handles end to end', () => {
  it.for(CLIENT_KINDS)(
    'IH-2 (e2e): over HTTP with an %s client, bob sending alice\'s handle gets exactly what an unknown handle gets',
    async (kind, { skip }) => {
      if (sdk1HttpMissing(kind, 'http')) return skip();
      const { url } = appsFor('build');
      const ids: Array<string | null> = [];
      const [alice, bob] = await Promise.all([http(kind, url, mint('alice'), ids), http(kind, url, mint('bob'), ids)]);

      const minted = await alice.search({ ...QUERY, session_handle: 'new' });
      const aliceHandle = minted.session_handle!;
      expect(aliceHandle).toMatch(/^ses_/);
      expectFull(minted, OWN.alpha);

      const replayed = await bob.search({ ...QUERY, session_handle: aliceHandle });
      const unknown = await bob.search({ ...QUERY, session_handle: `ses_${'A'.repeat(32)}` });
      for (const response of [replayed, unknown]) {
        expectFull(response, OWN.beta);
        expect(response.session_handle).toMatch(/^ses_/);
        expect(response.session_handle).not.toBe(aliceHandle);
      }
      expect(replayed.session_handle).not.toBe(unknown.session_handle);
      const { session_handle: _r, ...replayedRest } = replayed;
      const { session_handle: _u, ...unknownRest } = unknown;
      expect(replayedRest).toEqual(unknownRest);

      // Bob's replay neither used nor disturbed alice's handle: it still elides for her.
      const again = await alice.search({ ...QUERY, session_handle: aliceHandle });
      expect(again.session_handle).toBe(aliceHandle);
      expect([...again.tools].sort((x, y) => x.name.localeCompare(y.name))).toEqual(
        [...OWN.alpha].sort().map((name) => ({ name, loaded: true })),
      );

      await Promise.all([alice.close(), bob.close()]);
    },
  );

  it.for(CLIENT_KINDS)(
    'IH-4 (e2e): two HTTP %s clients sharing one token each get schemas delivered, with or without their own handles',
    async (kind, { skip }) => {
      if (sdk1HttpMissing(kind, 'http')) return skip();
      const { url } = appsFor('build');
      const ids: Array<string | null> = [];
      const token = mint('alice');
      const [one, two] = await Promise.all([http(kind, url, token, ids), http(kind, url, token, ids)]);

      // Without handles: no per-caller state, so every search is in full and carries no handle.
      for (const client of [one, two, one, two]) {
        const response = await client.search(QUERY);
        expectFull(response, OWN.alpha);
        expect(response.session_handle).toBeUndefined();
      }

      // With their own handles: each has its own delivery state.
      const first = await one.search({ ...QUERY, session_handle: 'new' });
      expectFull(first, OWN.alpha);
      const elided = await one.search({ ...QUERY, session_handle: first.session_handle });
      expect(elided.tools.every((tool) => tool.loaded === true && tool.schema === undefined)).toBe(true);

      const second = await two.search({ ...QUERY, session_handle: 'new' });
      expectFull(second, OWN.alpha);
      expect(second.session_handle).not.toBe(first.session_handle);

      await Promise.all([one.close(), two.close()]);
    },
  );

  it.for(CLIENT_KINDS)(
    'IH-4 (e2e): over stdio with an %s client, the implicit session elides per connection, not per principal',
    async (kind) => {
      const app = appsFor('build').stdio.alpha;
      const one = await stdio(kind, app);
      const firstOnOne = await one.search(QUERY);
      expectFull(firstOnOne, OWN.alpha);
      const againOnOne = await one.search(QUERY);
      expect(againOnOne.tools.every((tool) => tool.loaded === true && tool.schema === undefined)).toBe(true);
      expect(againOnOne.session_handle).toBe(firstOnOne.session_handle);

      // A second connection with the same static principal starts with nothing delivered.
      const two = await stdio(kind, app);
      const firstOnTwo = await two.search(QUERY);
      expectFull(firstOnTwo, OWN.alpha);
      expect(firstOnTwo.session_handle).not.toBe(firstOnOne.session_handle);
      await Promise.all([one.close(), two.close()]);
    },
  );
});

// ─── IE-2: identity never from handshake data ──────────────────────────────────

interface WhoAmI {
  issuer: string;
  subject: string;
  quotaKey: string;
  userKey: string;
}

const WHOAMI_TOOL = {
  name: 'whoami',
  description: 'Returns the caller principal',
  inputSchema: { type: 'object' as const, properties: {} },
  handler: (_args: Record<string, unknown>, ctx: { principal: WhoAmI }) => {
    const { issuer: iss, subject, quotaKey, userKey } = ctx.principal;
    return JSON.stringify({ issuer: iss, subject, quotaKey, userKey });
  },
};

async function whoami(client: ConnectedClient): Promise<WhoAmI> {
  const result = await client.call('whoami');
  const text = result.content[0]?.text;
  if (result.isError === true || text === undefined) throw new Error(`whoami was refused: ${JSON.stringify(result)}`);
  return JSON.parse(text) as WhoAmI;
}

describe('IE-2: identity comes from the token or the static principal, never from clientInfo', () => {
  let whoamiUrl: URL;
  let whoamiStdio: MCPackServer;

  beforeAll(async () => {
    const app = await createMCPackServer({
      name: 'eras-whoami',
      version: '1.0.0',
      tools: [WHOAMI_TOOL],
      roles: { caller: { tools: ['whoami'] } },
      roleMapping: [{ when: { issuer: issuer.issuer }, role: 'caller' }],
      identity: httpIdentity(),
    });
    destroys.push(() => app.handle.destroy());
    whoamiUrl = await listen(app);
    whoamiStdio = await createMCPackServer({
      name: 'eras-whoami-stdio',
      version: '1.0.0',
      tools: [WHOAMI_TOOL],
      roles: { caller: { tools: ['whoami'] } },
      identity: { static: staticPrincipal('operator', 'caller') },
    });
    destroys.push(() => whoamiStdio.handle.destroy());
  });

  it.for(CLIENT_KINDS)(
    'IE-2: over HTTP with an %s client, one token with two clientInfo values is one principal; two tokens with one forged clientInfo are two',
    async (kind, { skip }) => {
      if (sdk1HttpMissing(kind, 'http')) return skip();
      const ids: Array<string | null> = [];
      const alice = mint('alice');
      const [asCli, asIde] = await Promise.all([
        http(kind, whoamiUrl, alice, ids, { clientInfo: { name: 'cli-client', version: '1.0.0' } }),
        http(kind, whoamiUrl, alice, ids, { clientInfo: { name: 'ide-client', version: '9.9.9' } }),
      ]);
      const [one, two] = await Promise.all([whoami(asCli), whoami(asIde)]);
      expect(one).toEqual(two);
      expect(one).toMatchObject({ issuer: issuer.issuer, subject: 'alice' });

      // Both claim to be the same client (even naming alice); the tokens decide.
      const forged = { name: 'alice', version: '1.0.0' };
      const [fromAlice, fromBob] = await Promise.all([
        http(kind, whoamiUrl, alice, ids, { clientInfo: forged }),
        http(kind, whoamiUrl, mint('bob'), ids, { clientInfo: forged }),
      ]);
      const [p, q] = await Promise.all([whoami(fromAlice), whoami(fromBob)]);
      expect(p).toEqual(one);
      expect(q.subject).toBe('bob');
      expect(q.quotaKey).not.toBe(p.quotaKey);
      expect(q.userKey).not.toBe(p.userKey);

      await Promise.all([asCli, asIde, fromAlice, fromBob].map((client) => client.close()));
      expect(ids.length).toBeGreaterThan(0);
      expect(ids.filter((id) => id !== null)).toEqual([]);
    },
  );

  it.for(CLIENT_KINDS)('IE-2: over stdio with an %s client, any clientInfo is served as the static principal', async (kind) => {
    const [plain, forged] = await Promise.all([
      stdio(kind, whoamiStdio),
      stdio(kind, whoamiStdio, { clientInfo: { name: 'alice', version: '1.0.0' } }),
    ]);
    const [p, q] = await Promise.all([whoami(plain), whoami(forged)]);
    expect(p).toEqual(q);
    expect(p).toMatchObject({ issuer: 'static', subject: 'operator' });
    await Promise.all([plain.close(), forged.close()]);
  });
});

// ─── IE-3: no token, no initialize ─────────────────────────────────────────────

describe('IE-3 (eras): every era needs a token to initialize', () => {
  it.for(CLIENT_KINDS)('IE-3: an %s client without a token cannot initialize (401)', async (kind, { skip }) => {
    if (sdk1HttpMissing(kind, 'http')) return skip();
    const statuses: number[] = [];
    const sessionIds: Array<string | null> = [];
    await expect(
      connectHttp(kind, appsFor('build').url, undefined, {
        onResponse: (response) => {
          statuses.push(response.status);
          sessionIds.push(response.headers.get('mcp-session-id'));
        },
      }),
    ).rejects.toThrow();
    expect(statuses.length).toBeGreaterThan(0);
    expect(statuses.every((status) => status === 401)).toBe(true);
    expect(sessionIds.every((id) => id === null)).toBe(true);
  });
});

// ─── IE-4: server/discover on both transports ──────────────────────────────────

/** A raw 2026-07-28 `server/discover` request with its per-request envelope. */
const DISCOVER = {
  jsonrpc: '2.0',
  id: 'discover-1',
  method: 'server/discover',
  params: {
    _meta: {
      'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientInfo': { name: 'raw-client', version: '1.0.0' },
      'io.modelcontextprotocol/clientCapabilities': {},
    },
  },
};

interface DiscoverAnswer {
  id: string;
  result?: { supportedVersions: string[]; capabilities: Record<string, unknown>; _meta?: Record<string, unknown> };
  error?: unknown;
}

/** The JSON-RPC message of an HTTP answer, whether JSON or one SSE event. */
async function readJsonRpc(response: Response): Promise<DiscoverAnswer> {
  const text = await response.text();
  if ((response.headers.get('content-type') ?? '').startsWith('text/event-stream')) {
    const data = text.split('\n').find((line) => line.startsWith('data: '));
    return JSON.parse(data!.slice('data: '.length)) as DiscoverAnswer;
  }
  return JSON.parse(text) as DiscoverAnswer;
}

function expectDiscover(answer: DiscoverAnswer, serverName: string): void {
  expect(answer.error).toBeUndefined();
  expect(answer.id).toBe('discover-1');
  expect(answer.result?.supportedVersions).toContain('2026-07-28');
  expect(answer.result?.capabilities).toHaveProperty('tools');
  expect(answer.result?._meta?.['io.modelcontextprotocol/serverInfo']).toEqual({ name: serverName, version: '1.0.0' });
}

describe.each(MODES)('IE-4 in %s mode', (mode) => {
  const serverName = mode === 'build' ? 'eras-build' : 'eras-wrapped';

  it('IE-4: server/discover is answered over HTTP, through the edge, with a token', async () => {
    const response = await fetch(appsFor(mode).url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2026-07-28',
        'mcp-method': 'server/discover',
        authorization: `Bearer ${mint('alice')}`,
      },
      body: JSON.stringify(DISCOVER),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('mcp-session-id')).toBeNull();
    expectDiscover(await readJsonRpc(response), serverName);
  });

  it('IE-4: server/discover is answered over stdio, through the line transport', async () => {
    const pair = createStdioPair();
    const served = await appsFor(mode).stdio.alpha.serveStdio({ input: pair.serverInput, output: pair.serverOutput });
    try {
      pair.serverOutput.setEncoding('utf8');
      let buffered = '';
      const line = new Promise<string>((resolve) => {
        pair.serverOutput.on('data', (chunk: string) => {
          buffered += chunk;
          const end = buffered.indexOf('\n');
          if (end >= 0) resolve(buffered.slice(0, end));
        });
      });
      pair.serverInput.write(`${JSON.stringify(DISCOVER)}\n`);
      expectDiscover(JSON.parse(await line) as DiscoverAnswer, serverName);
    } finally {
      await served.close();
    }
  });
});

// ─── IE-5: engine and index built once ─────────────────────────────────────────

describe.each(MODES)('IE-5 in %s mode', (mode) => {
  it('IE-5: the index is built once per app across 50 HTTP requests per era and 10 stdio connections', async () => {
    const built = vi.mocked(buildIndex);

    built.mockClear();
    const httpApp = await makeApp(mode, { roles: ROLES, roleMapping: roleMapping(), identity: httpIdentity() });
    expect(built).toHaveBeenCalledTimes(1);
    built.mockClear();
    const stdioApp = await makeApp(mode, { roles: ROLES, identity: { static: staticPrincipal('operator-a', 'alpha') } });
    expect(built).toHaveBeenCalledTimes(1);
    built.mockClear();

    const url = await listen(httpApp);
    const requests: Record<ClientKind, number> = { 'sdk2-modern': 0, 'sdk2-legacy': 0, sdk1: 0 };
    for (const kind of CLIENT_KINDS) {
      if (sdk1HttpMissing(kind, 'http')) continue;
      for (let round = 0; requests[kind] < 50; round++) {
        const client = await track(
          connectHttp(kind, url, mint(round % 2 === 0 ? 'alice' : 'bob'), { onResponse: () => void requests[kind]++ }),
        );
        await client.listTools();
        await client.search(QUERY);
        await client.call(round % 2 === 0 ? 'a1' : 'b1');
        await client.call('call_tool', { name: 'a2', arguments: {} });
        await client.close();
      }
      expect(requests[kind]).toBeGreaterThanOrEqual(50);
    }

    for (let i = 0; i < 10; i++) {
      const client = await stdio(CLIENT_KINDS[i % CLIENT_KINDS.length]!, stdioApp);
      expect(names(await client.search(QUERY))).toEqual([...OWN.alpha].sort());
      await client.close();
    }

    expect(built).not.toHaveBeenCalled();
  });
});

// ─── IE-11: the surface ────────────────────────────────────────────────────────

describe('IE-11: tools/list is exactly search_tools and call_tool for every caller', () => {
  it.for(MODES.flatMap((mode) => CLIENT_KINDS.map((kind) => [mode, kind] as const)))(
    'IE-11: in %s mode over HTTP with an %s client, for a mapped and an unmapped principal',
    async ([mode, kind], { skip }) => {
      if (sdk1HttpMissing(kind, 'http')) return skip();
      const ids: Array<string | null> = [];
      const { url } = appsFor(mode);
      const [mapped, unmapped] = await Promise.all([http(kind, url, mint('alice'), ids), http(kind, url, mint('carol'), ids)]);
      expect(await mapped.listTools()).toEqual(SURFACE);
      expect(await unmapped.listTools()).toEqual(SURFACE);

      // The unmapped principal has no role: nothing to find, nothing to call.
      const nothing = await unmapped.search(QUERY);
      expect(nothing.tools).toEqual([]);
      expect(nothing.total_available).toBe(0);
      expectResult(unmapped, await unmapped.call('a1'), unknownTool('a1'));
      expectResult(unmapped, await unmapped.call('call_tool', { name: 'b1', arguments: {} }), unknownTool('b1'));
      await Promise.all([mapped.close(), unmapped.close()]);
    },
  );

  it.for(TRANSPORTS.flatMap((transport) => CLIENT_KINDS.map((kind) => [transport, kind] as const)))(
    'IE-11: on an allowAll app over %s with an %s client',
    async ([transport, kind], { skip }) => {
      if (sdk1HttpMissing(kind, transport)) return skip();
      const ids: Array<string | null> = [];
      const client = transport === 'http' ? await http(kind, allowAllUrl, mint('carol'), ids) : await stdio(kind, allowAllStdio);
      expect(await client.listTools()).toEqual(SURFACE);
      expect(names(await client.search(QUERY))).toEqual(['a1', 'a2', 'b1']);
      await client.close();
    },
  );

  it.for(CLIENT_KINDS)('IE-11: over stdio with an %s client, for a static principal', async (kind) => {
    const client = await stdio(kind, appsFor('wrap').stdio.beta);
    expect(await client.listTools()).toEqual(SURFACE);
    await client.close();
  });
});

// ─── MT-9 (watch): the caller's _meta, every era, both transports (21A-21b) ────

describe('MT-9 (watch): the wrapped server receives the caller\'s keys the rules let through, in every era', () => {
  /** An extension key watch forwards as sent, and MCPack's own keys forged by the caller, which never go on. */
  const CALLER_META = Object.freeze({
    'example.com/run': 'eras-run-7',
    'mcpack/idempotency-key': 'forged-key',
    'mcpack/operation-id': 'forged-op',
    'mcpack/execution-id': 'forged-exe',
  });

  it.for(MATRIX)('MT-9: over %s with an %s client, direct and through call_tool', async ([transport, kind], { skip }) => {
    if (sdk1HttpMissing(kind, transport)) return skip();
    const { url, stdio: stdioApps } = appsFor('wrap');
    const client = transport === 'http' ? await http(kind, url, mint('alice'), []) : await stdio(kind, stdioApps.alpha);
    wrappedMeta.length = 0;
    expectResult(client, await client.call('a1', {}, { ...CALLER_META }), { content: [{ type: 'text', text: 'ran a1' }] });
    expectResult(client, await client.call('call_tool', { name: 'a2', arguments: {} }, { ...CALLER_META }), {
      content: [{ type: 'text', text: 'ran a2' }],
    });
    await client.close();
    expect(wrappedMeta).toEqual([
      { tool: 'a1', meta: { 'example.com/run': 'eras-run-7' } },
      { tool: 'a2', meta: { 'example.com/run': 'eras-run-7' } },
    ]);
  });
});

// ─── MT-5: the progress relay, every era, both transports (21A-22) ─────────────

describe('MT-5: a tool\'s progress reaches the caller in both eras, over stdio and HTTP, direct and through call_tool', () => {
  const ERAS = ['sdk2-modern', 'sdk2-legacy'] as const;
  const CASES = (['stdio', 'http'] as const).flatMap((transport) =>
    MODES.flatMap((mode) => ERAS.map((kind) => [transport, mode, kind] as const)),
  );
  const PROGRESS_TOOL = 'prog';
  const apps = new Map<string, MCPackServer>();
  const urls = new Map<string, URL>();

  /** A wrapped SDK 2.x server whose tool sends two progress notifications, under the token its request carried. */
  function progressServer(): McpServer {
    const server = new McpServer({ name: 'eras-progress', version: '1.0.0' });
    server.registerTool(PROGRESS_TOOL, { description: 'Reports progress' }, async (ctx) => {
      const progressToken = (ctx.mcpReq._meta as { progressToken?: string | number } | undefined)?.progressToken as number;
      await ctx.mcpReq.notify({ method: 'notifications/progress', params: { progressToken, progress: 1, total: 3, message: 'upstream text' } });
      await ctx.mcpReq.notify({ method: 'notifications/progress', params: { progressToken, progress: 2, total: 3 } });
      return { content: [{ type: 'text', text: 'done' }] };
    });
    return server;
  }

  beforeAll(async () => {
    for (const mode of MODES) {
      for (const transport of ['stdio', 'http'] as const) {
        const identity = transport === 'http' ? { identity: httpIdentity() } : {};
        const app =
          mode === 'build'
            ? await createMCPackServer({
                name: 'eras-progress',
                version: '1.0.0',
                allowAll: true,
                ...identity,
                tools: [
                  {
                    name: PROGRESS_TOOL,
                    description: 'Reports progress',
                    inputSchema: { type: 'object' as const, properties: {} },
                    handler: (_args, ctx) => {
                      ctx.reportProgress?.(1, 3);
                      ctx.reportProgress?.(2, 3);
                      return 'done';
                    },
                  },
                ],
              })
            : await mcpack(progressServer(), { allowAll: true, ...identity });
        destroys.push(() => app.handle.destroy());
        apps.set(`${mode}-${transport}`, app);
        if (transport === 'http') urls.set(mode, await listen(app));
      }
    }
  });

  it.for(CASES)('MT-5: over %s, %s mode, %s client', async ([transport, mode, kind]) => {
    const app = apps.get(`${mode}-${transport}`)!;
    const client =
      kind === 'sdk2-modern' ? new Client({ name: 'eras-progress', version: '1' }, { versionNegotiation: { mode: { pin: '2026-07-28' } } }) : new Client({ name: 'eras-progress', version: '1' });
    let served: { close(): Promise<void> } | undefined;
    if (transport === 'stdio') {
      const pair = createStdioPair();
      served = await app.serveStdio({ input: pair.serverInput, output: pair.serverOutput });
      await client.connect(pair.client);
    } else {
      await client.connect(
        new StreamableHTTPClientTransport(urls.get(mode)!, { requestInit: { headers: { Authorization: `Bearer ${mint('alice')}` } } }),
      );
    }
    try {
      expect(client.getNegotiatedProtocolVersion()).toBe(EXPECTED_PROTOCOL[kind]);
      const direct: unknown[] = [];
      await client.callTool({ name: PROGRESS_TOOL, arguments: {} }, { onprogress: (p) => direct.push(p) });
      // The numbers only: the tool's `message` is not relayed in 2.0.
      expect(direct).toEqual([{ progress: 1, total: 3 }, { progress: 2, total: 3 }]);
      const through: unknown[] = [];
      await client.callTool({ name: 'call_tool', arguments: { name: PROGRESS_TOOL, arguments: {} } }, { onprogress: (p) => through.push(p) });
      expect(through).toEqual(direct);
    } finally {
      await client.close();
      await served?.close();
    }
  });
});

describe('MT-5: one token per stdio connection; independent HTTP requests each relayed', () => {
  const started = new Set<string>();
  const releases = new Map<string, () => void>();
  const waitTool = {
    name: 'wait',
    description: 'Reports progress, waits, reports again',
    inputSchema: { type: 'object' as const, properties: { id: { type: 'string' } } },
    handler: async (args: Record<string, unknown>, ctx: { reportProgress?: (progress: number, total?: number) => void }) => {
      const id = String(args['id']);
      ctx.reportProgress?.(1);
      const released = new Promise<void>((resolve) => releases.set(id, resolve));
      started.add(id);
      await released;
      ctx.reportProgress?.(2);
      return 'done';
    },
  };
  let stdioApp: MCPackServer;
  let httpApp: MCPackServer;
  let httpUrl: URL;

  beforeAll(async () => {
    stdioApp = await createMCPackServer({ name: 'eras-wait', version: '1.0.0', allowAll: true, tools: [waitTool] });
    httpApp = await createMCPackServer({ name: 'eras-wait', version: '1.0.0', allowAll: true, identity: httpIdentity(), tools: [waitTool] });
    destroys.push(() => stdioApp.handle.destroy(), () => httpApp.handle.destroy());
    httpUrl = await listen(httpApp);
  });

  async function untilStarted(...ids: string[]): Promise<void> {
    for (let i = 0; i < 400 && !ids.every((id) => started.has(id)); i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
    expect(ids.every((id) => started.has(id))).toBe(true);
  }

  /** The progress numbers in a stream of JSON-RPC lines or SSE frames, for one token. */
  function progressIn(text: string, token: string): number[] {
    const out: number[] = [];
    for (const line of text.split('\n')) {
      const json = line.startsWith('data:') ? line.slice(5).trim() : line.trim();
      if (!json.startsWith('{')) continue;
      const message = JSON.parse(json) as { method?: string; params?: { progressToken?: unknown; progress?: number } };
      if (message.method === 'notifications/progress' && message.params?.progressToken === token) out.push(message.params.progress!);
    }
    return out;
  }

  it.for(['sdk2-modern', 'sdk2-legacy'] as const)('over stdio with an %s client, a second call with a token still relaying on the connection is not relayed', async (kind) => {
    const client =
      kind === 'sdk2-modern' ? new Client({ name: 'eras-wait', version: '1' }, { versionNegotiation: { mode: { pin: '2026-07-28' } } }) : new Client({ name: 'eras-wait', version: '1' });
    const pair = createStdioPair();
    let wire = '';
    pair.serverOutput.on('data', (chunk: Buffer) => void (wire += chunk.toString('utf8')));
    const served = await stdioApp.serveStdio({ input: pair.serverInput, output: pair.serverOutput });
    await client.connect(pair.client);
    try {
      const ids = [`${kind}-1`, `${kind}-2`, `${kind}-3`];
      const first = client.callTool({ name: 'wait', arguments: { id: ids[0] }, _meta: { progressToken: 'dup' } });
      await untilStarted(ids[0]!);
      const second = client.callTool({ name: 'wait', arguments: { id: ids[1] }, _meta: { progressToken: 'dup' } });
      await untilStarted(ids[1]!);
      releases.get(ids[0]!)!();
      releases.get(ids[1]!)!();
      await Promise.all([first, second]);
      // Only the first call relayed: its 1 and its 2; the second's are not (and no other token is on the wire).
      expect(progressIn(wire, 'dup')).toEqual([1, 2]);
      // The token is free once the first call settled: a third call on the connection relays.
      const third = client.callTool({ name: 'wait', arguments: { id: ids[2] }, _meta: { progressToken: 'dup' } });
      await untilStarted(ids[2]!);
      releases.get(ids[2]!)!();
      await third;
      expect(progressIn(wire, 'dup')).toEqual([1, 2, 1, 2]);
    } finally {
      await client.close();
      await served.close();
    }
  });

  it.for(['sdk2-modern', 'sdk2-legacy'] as const)('over HTTP with an %s client, two requests with one token at once are each relayed', async (kind) => {
    const bodies: Array<Promise<string>> = [];
    const client =
      kind === 'sdk2-modern' ? new Client({ name: 'eras-wait', version: '1' }, { versionNegotiation: { mode: { pin: '2026-07-28' } } }) : new Client({ name: 'eras-wait', version: '1' });
    await client.connect(
      new StreamableHTTPClientTransport(httpUrl, {
        requestInit: { headers: { Authorization: `Bearer ${mint('alice')}` } },
        // Each response's body, read from a clone, so the SSE frames can be told apart by the request they answer.
        fetch: async (input, init) => {
          const response = await fetch(input, init);
          if (typeof init?.body === 'string' && init.body.includes('"tools/call"')) bodies.push(response.clone().text());
          return response;
        },
      }),
    );
    try {
      const ids = [`${kind}-h1`, `${kind}-h2`];
      const calls = ids.map((id) => client.callTool({ name: 'wait', arguments: { id }, _meta: { progressToken: 'dup' } }));
      await untilStarted(...ids);
      for (const id of ids) releases.get(id)!();
      await Promise.all(calls);
      const texts = await Promise.all(bodies);
      expect(texts).toHaveLength(2);
      for (const text of texts) expect(progressIn(text, 'dup')).toEqual([1, 2]);
    } finally {
      await client.close();
    }
  });
});

// ─── An unsafe-integer progressToken: refused at the edge, holding nothing (21A-29b) ──────────────────────────

describe('MT-5: a progressToken that is not a safe integer is refused at the edge and holds no gate resource', () => {
  // The SDK's wire schema takes a token only as a string or a safe integer (zod `.int()`), so a request whose token is
  // 2 ** 53 or more is "not a message" to it: handed straight to an SDK server over an in-process transport it is dropped
  // with no answer (a call that never returns). MCPack's own stdio and HTTP edges read every message with the same
  // schema first and answer -32600 with the request's id, so the SDK is never handed it.
  const UNSAFE = [2 ** 53, 2 ** 60];
  const PROG = 'prog';
  let ran = 0;
  let stdioApp: MCPackServer;
  let httpApp: MCPackServer;
  let httpUrl: URL;

  beforeAll(async () => {
    const tools = [
      {
        name: PROG,
        description: 'Reports progress',
        inputSchema: { type: 'object' as const, properties: {} },
        handler: (_args: Record<string, unknown>, ctx: { reportProgress?: (progress: number, total?: number) => void }) => {
          ran += 1;
          ctx.reportProgress?.(1, 2);
          ctx.reportProgress?.(2, 2);
          return 'done';
        },
      },
    ];
    stdioApp = await createMCPackServer({ name: 'eras-unsafe', version: '1.0.0', allowAll: true, tools });
    httpApp = await createMCPackServer({ name: 'eras-unsafe', version: '1.0.0', allowAll: true, identity: httpIdentity(), tools });
    destroys.push(() => stdioApp.handle.destroy(), () => httpApp.handle.destroy());
    httpUrl = await listen(httpApp);
  });

  const request = (token: number) => ({ method: 'tools/call', params: { name: PROG, arguments: {}, _meta: { progressToken: token } } });

  it('over stdio: each is answered -32600 at once, the tool never runs, and the connection and the relay are unaffected', async () => {
    const before = ran;
    const client = new Client({ name: 'eras-unsafe', version: '1' });
    const pair = createStdioPair();
    const served = await stdioApp.serveStdio({ input: pair.serverInput, output: pair.serverOutput });
    await client.connect(pair.client);
    try {
      // 17 > 16, the per-principal limit on calls relaying at once: a slot taken and never given back would show.
      for (let i = 0; i < 17; i += 1) {
        const failure = await client.request(request(UNSAFE[i % UNSAFE.length]!) as never).then(
          () => undefined,
          (error: unknown) => error as { code?: number; message: string },
        );
        expect(failure).toMatchObject({ code: -32600, message: expect.stringContaining('not a JSON-RPC 2.0 message') });
      }
      expect(ran).toBe(before);
      const progress: unknown[] = [];
      const result = await client.callTool({ name: PROG, arguments: {} }, { onprogress: (p) => progress.push(p) });
      expect(result.isError).toBeFalsy();
      expect(progress).toEqual([{ progress: 1, total: 2 }, { progress: 2, total: 2 }]);
      expect(ran).toBe(before + 1);
    } finally {
      await client.close();
      await served.close();
    }
  });

  it('over HTTP: each is answered 400 -32600 with its id, as soon as the body is read (the edge timeouts never apply), and the relay is unaffected', async () => {
    const before = ran;
    const auth = { authorization: `Bearer ${mint('alice')}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
    for (let i = 0; i < 17; i += 1) {
      const body = JSON.stringify({ jsonrpc: '2.0', id: 40 + i, ...request(UNSAFE[i % UNSAFE.length]!) });
      const t0 = performance.now();
      const response = await fetch(httpUrl, { method: 'POST', headers: auth, body });
      const text = await response.text();
      const took = performance.now() - t0;
      expect(response.status).toBe(400);
      expect(text).toBe(notJsonRpcAnswer(String(40 + i)));
      // Far under the edge's request timeout (30,000 ms default) and its headers timeout (15,000 ms): nothing waited.
      expect(took).toBeLessThan(15_000);
    }
    expect(ran).toBe(before);
    const client = new Client({ name: 'eras-unsafe', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(httpUrl, { requestInit: { headers: { Authorization: `Bearer ${mint('alice')}` } } }));
    try {
      const progress: unknown[] = [];
      await client.callTool({ name: PROG, arguments: {} }, { onprogress: (p) => progress.push(p) });
      expect(progress).toEqual([{ progress: 1, total: 2 }, { progress: 2, total: 2 }]);
      expect(ran).toBe(before + 1);
    } finally {
      await client.close();
    }
  });
});
